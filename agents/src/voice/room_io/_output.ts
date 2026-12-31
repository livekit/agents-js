// SPDX-FileCopyrightText: 2025 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { Mutex } from '@livekit/mutex';
import { AgentSession as pb } from '@livekit/protocol';
import type { RemoteParticipant } from '@livekit/rtc-node';
import {
  AudioFrame,
  AudioSource,
  LocalAudioTrack,
  type LocalTrackPublication,
  type Participant,
  ParticipantKind,
  type RemoteTrackPublication,
  type Room,
  RoomEvent,
  type TextStreamWriter,
  TrackPublishOptions,
  TrackSource,
} from '@livekit/rtc-node';
import type { Context } from '@opentelemetry/api';
import {
  ATTRIBUTE_PUBLISH_ON_BEHALF,
  ATTRIBUTE_TRANSCRIPTION_FINAL,
  ATTRIBUTE_TRANSCRIPTION_LANGUAGE,
  ATTRIBUTE_TRANSCRIPTION_SEGMENT_ID,
  ATTRIBUTE_TRANSCRIPTION_TRACK_ID,
  CLIENT_PROTOCOL_TRANSCRIPTION_STREAMS,
  TOPIC_TRANSCRIPTION,
} from '../../constants.js';
import { log } from '../../log.js';
import { traceTypes, tracer } from '../../telemetry/index.js';
import {
  type ExpressiveTag,
  TranscriptMarkupStripper,
  expressionAttribute,
  splitAllMarkup,
  stripAllMarkup,
} from '../../tts/provider_format.js';
import { Future, Task, shortuuid } from '../../utils.js';
import { AudioOutput, TextOutput, type TimedString, isTimedString } from '../io.js';
import { findMicrophoneTrackId } from '../transcription/index.js';

export interface TranscriptionOutputOptions {
  /**
   * Whether expressive markup may be present in the text reaching this sink.
   *
   * Evaluated per chunk, because the session latches it on the first turn that injects
   * the markup guide — after this sink is constructed. Defaults to "never", so a session
   * that doesn't use expressive mode publishes its transcript untouched: the strip works
   * off the union of every provider's tag names, and an agent that legitimately writes
   * `<break time="1s"/>` should not have it silently deleted.
   */
  expressiveEnabled?: () => boolean;
  /** Stamp transcripts with this publication instead of resolving a microphone track. */
  trackSid?: string | null;
  /** Attributes stamped on subsequent transcription segments. */
  attributes?: Record<string, string>;
}

abstract class BaseParticipantTranscriptionOutput extends TextOutput {
  protected room: Room;
  protected isDeltaStream: boolean;
  protected participantIdentity: string | null = null;
  protected trackId?: string;
  protected pinnedTrackId?: string;
  protected capturing: boolean = false;
  protected latestText: string = '';
  protected currentId: string = this.generateCurrentId();
  protected logger = log();
  protected expressiveEnabled: () => boolean;
  protected attributes: Record<string, string>;

  constructor(
    room: Room,
    isDeltaStream: boolean,
    participant: Participant | string | null,
    options: TranscriptionOutputOptions = {},
  ) {
    super();
    this.room = room;
    this.isDeltaStream = isDeltaStream;
    this.expressiveEnabled = options.expressiveEnabled ?? (() => false);
    this.attributes = { ...(options.attributes ?? {}) };
    this.pinnedTrackId = options.trackSid ?? undefined;
    this.trackId = this.pinnedTrackId;

    this.room.on(RoomEvent.TrackPublished, this.onTrackPublished);
    this.room.on(RoomEvent.LocalTrackPublished, this.onLocalTrackPublished);

    this.setParticipant(participant);
  }

  setParticipant(participant: Participant | string | null) {
    const participantIdentity =
      typeof participant === 'string' || participant === null ? participant : participant.identity;

    // Finalization is asynchronous, so snapshot the old link before exposing the new identity.
    this.flush();
    this.participantIdentity = participantIdentity;

    if (!this.participantIdentity) {
      if (this.pinnedTrackId === undefined) this.trackId = undefined;
      this.resetState();
      return;
    }

    if (this.pinnedTrackId === undefined) {
      try {
        this.trackId = findMicrophoneTrackId(this.room, this.participantIdentity);
      } catch (error) {
        // track id is optional for TextStream when audio is not published
        this.trackId = undefined;
      }
    }

    this.resetState();
  }

  /**
   * Atomically move subsequent transcript segments to a participant and exact publication.
   *
   * The open segment is finalized before either field changes, so its closing packet retains
   * both the old sender and old track.
   */
  setLink(participant: Participant | string | null, trackSid: string | null): void {
    const participantIdentity =
      typeof participant === 'string' || participant === null ? participant : participant.identity;
    this.flush();
    this.participantIdentity = participantIdentity;
    this.pinnedTrackId = trackSid ?? undefined;
    this.trackId = this.pinnedTrackId;
    this.onParticipantSelected(participantIdentity);
    this.resetState();
  }

  /**
   * Stamp subsequent transcript segments with an exact publication.
   *
   * Passing `null` restores microphone-track resolution from the linked participant. Any open
   * segment is finalized with its previous participant and track before the new stamp applies.
   */
  setTrack(trackSid: string | null): void {
    const pinned = trackSid ?? undefined;
    if (this.pinnedTrackId === pinned) return;

    this.flush();
    this.pinnedTrackId = pinned;
    if (pinned === undefined) {
      this.setParticipant(this.participantIdentity);
      return;
    }
    this.trackId = pinned;
    this.resetState();
  }

  /** Finalize the open segment and stamp subsequent segments with these attributes. */
  setAttributes(attributes: Record<string, string>): void {
    this.flush();
    this.attributes = { ...attributes };
  }

  protected onTrackPublished = (track: RemoteTrackPublication, participant: RemoteParticipant) => {
    if (
      !this.participantIdentity ||
      !this.acceptsTrackParticipant(participant) ||
      track.source !== TrackSource.SOURCE_MICROPHONE
    ) {
      return;
    }

    if (this.pinnedTrackId !== undefined) return;

    this.trackId = track.sid;
    this.onTrackSelected(participant);
  };

  /** @internal */
  protected acceptsTrackParticipant(participant: RemoteParticipant): boolean {
    return participant.identity === this.participantIdentity;
  }

  /** @internal */
  protected onTrackSelected(_participant: RemoteParticipant): void {}

  /** @internal */
  protected onParticipantSelected(_participantIdentity: string | null): void {}

  protected onLocalTrackPublished = (track: LocalTrackPublication | undefined) => {
    if (!track) {
      this.logger.warn('LocalTrackPublished event without publication payload');
      return;
    }

    if (
      !this.participantIdentity ||
      this.participantIdentity !== this.room.localParticipant?.identity ||
      track.source !== TrackSource.SOURCE_MICROPHONE
    ) {
      return;
    }

    if (this.pinnedTrackId !== undefined) return;

    this.trackId = track.sid;
  };

  protected generateCurrentId(): string {
    return shortuuid('SG_');
  }

  protected resetState() {
    this.currentId = this.generateCurrentId();
    this.capturing = false;
    this.latestText = '';
  }

  async captureText(text: string | TimedString) {
    if (!this.participantIdentity) {
      return;
    }

    const textStr = isTimedString(text) ? text.text : text;
    this.latestText = textStr;
    await this.handleCaptureText(textStr);
  }

  flush() {
    if (!this.participantIdentity || !this.capturing) {
      return;
    }

    this.capturing = false;
    this.handleFlush();
  }

  protected abstract handleCaptureText(text: string): Promise<void>;
  protected abstract handleFlush(): void;
}

export interface ParticipantTranscriptionOutputOptions extends TranscriptionOutputOptions {
  /** When true, each chunk sent on the `lk.transcription` datastream topic is serialized
   *  as a JSON object with `text`, and `start_time`/`end_time`/`confidence`/
   *  `start_time_offset` when the captured value is a TimedString. Each object is
   *  suffixed with a newline so subscribers can parse the stream line-by-line. */
  jsonFormat?: boolean;
}

export class ParticipantTranscriptionOutput extends BaseParticipantTranscriptionOutput {
  private writer: TextStreamWriter | null = null;
  private flushTask: Task<void> | null = null;
  private jsonFormat: boolean;
  /**
   * Per-segment markup stripping: delta streams strip incrementally (buffering a tag split
   * across chunks); non-delta streams re-strip the full text each time and keep the latest
   * tags in {@link segmentTags} for the expression attribute.
   */
  private stripper = new TranscriptMarkupStripper();
  private segmentTags: ExpressiveTag[] = [];

  constructor(
    room: Room,
    isDeltaStream: boolean,
    participant: Participant | string | null,
    options: ParticipantTranscriptionOutputOptions = {},
  ) {
    super(room, isDeltaStream, participant, options);
    this.jsonFormat = options.jsonFormat ?? false;
  }

  override async captureText(text: string | TimedString) {
    if (!this.participantIdentity) {
      return;
    }

    if (this.flushTask && !this.flushTask.done) {
      await this.flushTask.result;
    }

    if (!this.capturing) {
      this.resetState();
      this.capturing = true;
    }

    // the raw text (expressive markup intact) arrives here; publish only the visible text.
    // Skip a chunk that strips to nothing (a partial tag still buffering, or a markup-only
    // token) so the transcript cadence isn't disturbed. Without expressive there is no
    // markup to remove, so the text is published exactly as it arrives.
    const rawText = isTimedString(text) ? text.text : text;
    let cleanText: string;
    if (!this.expressiveEnabled()) {
      cleanText = rawText;
    } else if (this.isDeltaStream) {
      cleanText = this.stripper.push(rawText);
    } else {
      [cleanText, this.segmentTags] = splitAllMarkup(rawText);
      // a marker opening the segment leaves the space that followed it behind (see
      // TranscriptMarkupStripper); this path re-strips the whole accumulation each time,
      // so trimming the head is idempotent
      cleanText = cleanText.replace(/^\s+/, '');
    }
    if (!cleanText) {
      return;
    }

    // latestText must hold the encoded payload so non-delta flush (FINAL=true) republishes the
    // same newline-delimited JSON format as the interim chunks.
    const payload = this.encode(cleanText, text);
    this.latestText = payload;
    await this.publish(payload);
  }

  private encode(cleanText: string, timingSrc?: string | TimedString): string {
    if (!this.jsonFormat) {
      return cleanText;
    }
    const isTimed = timingSrc !== undefined && isTimedString(timingSrc);
    const message = new pb.TimedString({
      text: cleanText,
      startTime: isTimed ? timingSrc.startTime : undefined,
      endTime: isTimed ? timingSrc.endTime : undefined,
      confidence: isTimed ? timingSrc.confidence : undefined,
      startTimeOffset: isTimed ? timingSrc.startTimeOffset : undefined,
    });
    return message.toJsonString({ useProtoFieldName: true }) + '\n';
  }

  private async publish(payload: string): Promise<void> {
    try {
      if (this.room.isConnected) {
        if (this.isDeltaStream) {
          // reuse the existing writer
          if (this.writer === null) {
            // Whatever markup was stripped ahead of the first visible text goes on the
            // opening header — a frontend can't colour the turn until the agent stops
            // talking otherwise. The instructions ask for a leading expression marker, so
            // this is normally already populated.
            //
            // If the model puts prose before its first expression marker, the tag arrives
            // after this header and the segment carries no lk.expression: rtc-node's
            // `TextStreamWriter.close()` takes no attributes, so unlike Python (which
            // passes them to `aclose()`) there is no trailing header to fall back on. The
            // same limitation is why the delta path can't send lk.transcription_final
            // either. Audio and transcript text are unaffected — only the UI hint.
            this.writer = await this.createTextWriter(
              undefined,
              expressionAttribute(this.stripper.tags),
            );
          }
          await this.writer.write(payload);
        } else {
          const tmpWriter = await this.createTextWriter(
            undefined,
            expressionAttribute(this.segmentTags),
          );
          await tmpWriter.write(payload);
          await tmpWriter.close();
        }
      }
    } catch (error) {
      this.logger.error({ error }, 'failed to publish transcription');
    }
  }

  protected async handleCaptureText(_text: string): Promise<void> {
    // captureText is overridden above; the base implementation is unused here.
  }

  protected handleFlush() {
    const currWriter = this.writer;
    this.writer = null;
    const expressive = this.expressiveEnabled();
    // visible text left in the strip buffer
    const remaining = expressive && this.isDeltaStream ? this.stripper.flush() : '';
    const tags = !expressive ? [] : this.isDeltaStream ? this.stripper.tags : this.segmentTags;
    const pendingText = remaining ? this.encode(remaining) : '';
    const trackId = this.trackId;
    const senderIdentity = this.participantIdentity;
    const segmentId = this.currentId;
    const latestText = this.latestText;
    this.flushTask = Task.from((controller) =>
      this.flushTaskImpl(
        currWriter,
        controller.signal,
        expressionAttribute(tags),
        pendingText,
        trackId,
        senderIdentity,
        segmentId,
        latestText,
        { ...this.attributes },
      ),
    );
  }

  protected override resetState() {
    super.resetState();
    this.stripper = new TranscriptMarkupStripper();
    this.segmentTags = [];
  }

  private async createTextWriter(
    attributes?: Record<string, string>,
    extra?: Record<string, string>,
    senderIdentity = this.participantIdentity,
    segmentId = this.currentId,
    trackId = this.trackId,
  ): Promise<TextStreamWriter> {
    if (!senderIdentity) {
      throw new Error('participantIdentity not found');
    }

    if (!this.room.localParticipant) {
      throw new Error('localParticipant not found');
    }

    if (!attributes) {
      attributes = {
        [ATTRIBUTE_TRANSCRIPTION_FINAL]: 'false',
        ...this.attributes,
      };
      if (trackId) {
        attributes[ATTRIBUTE_TRANSCRIPTION_TRACK_ID] = trackId;
      }
    }
    attributes[ATTRIBUTE_TRANSCRIPTION_SEGMENT_ID] = segmentId;
    // overlaid rather than replacing, so the caller can add a key without dropping the
    // transcription attributes the protocol requires
    if (extra) {
      Object.assign(attributes, extra);
    }

    return await this.room.localParticipant.streamText({
      topic: TOPIC_TRANSCRIPTION,
      senderIdentity,
      attributes,
    });
  }

  private async flushTaskImpl(
    writer: TextStreamWriter | null,
    signal: AbortSignal,
    extraAttributes?: Record<string, string>,
    pendingText = '',
    trackId = this.trackId,
    senderIdentity = this.participantIdentity,
    segmentId = this.currentId,
    latestText = this.latestText,
    transcriptionAttributes = this.attributes,
  ): Promise<void> {
    const attributes: Record<string, string> = {
      [ATTRIBUTE_TRANSCRIPTION_FINAL]: 'true',
      ...transcriptionAttributes,
    };
    if (trackId) {
      attributes[ATTRIBUTE_TRANSCRIPTION_TRACK_ID] = trackId;
    }
    for (const [key, value] of Object.entries(extraAttributes ?? {})) {
      attributes[key] ??= value;
    }

    const abortPromise = new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => resolve());
    });

    try {
      if (this.room.isConnected) {
        if (this.isDeltaStream) {
          // a segment whose every chunk was held back by the stripper (a tag-shaped "<"
          // never resolves) reaches flush with text but no writer — open one here rather
          // than dropping the transcript
          let deltaWriter: TextStreamWriter | null = writer;
          if (!deltaWriter && pendingText) {
            const opened = await Promise.race([
              this.createTextWriter(attributes, undefined, senderIdentity, segmentId, trackId),
              abortPromise,
            ]);
            if (signal.aborted || !opened) {
              return;
            }
            deltaWriter = opened;
          }
          if (deltaWriter) {
            if (pendingText) {
              await Promise.race([deltaWriter.write(pendingText), abortPromise]);
            }
            await Promise.race([deltaWriter.close(), abortPromise]);
          }
        } else {
          const tmpWriter = await Promise.race([
            this.createTextWriter(attributes, undefined, senderIdentity, segmentId, trackId),
            abortPromise,
          ]);
          if (signal.aborted || !tmpWriter) {
            return;
          }
          await Promise.race([tmpWriter.write(latestText), abortPromise]);
          if (signal.aborted) {
            return;
          }
          await Promise.race([tmpWriter.close(), abortPromise]);
        }
      }
    } catch (error) {
      this.logger.error({ error }, 'failed to publish transcription');
    }
  }

  /** Stop publishing and release listeners and any open text writer. */
  async close(): Promise<void> {
    this.room.off(RoomEvent.TrackPublished, this.onTrackPublished);
    this.room.off(RoomEvent.LocalTrackPublished, this.onLocalTrackPublished);
    if (this.flushTask) await this.flushTask.result;
    if (this.writer) {
      const writer = this.writer;
      this.writer = null;
      await writer.close();
    }
  }
}

/**
 * True while some remote participant may still rely on the deprecated `Transcription` data
 * packet.
 *
 * `publishTranscription` has no destination parameter, so this is all-or-nothing for the room:
 * the packet is dropped only once every considered participant advertises a client protocol at
 * or above {@link CLIENT_PROTOCOL_TRANSCRIPTION_STREAMS}, meaning it rebuilds transcription
 * events from the `lk.transcription` stream channel instead.
 *
 * An absent `clientProtocol` counts as 0, i.e. a legacy client. The coalesce is load bearing:
 * protobuf-es types the field as optional, and in JavaScript every comparison against
 * `undefined` is false, so omitting it would read a missing field as modern and silently drop
 * the transcripts of a client that still needs them.
 *
 * Only STANDARD participants -- user-created client SDK instances -- are considered. SIP,
 * INGRESS, AGENT (including avatar workers), CONNECTOR and BRIDGE participants never render
 * legacy transcripts, so their client protocol tells us nothing about whether the legacy packet
 * is still necessary. Counting them would also keep legacy publishing alive in every telephony
 * room for good: the Go SDK does not send a client protocol at all, so SIP and INGRESS
 * participants report 0 permanently. EGRESS participants join hidden and never reach
 * `remoteParticipants`.
 */
function legacyTranscriptionNeeded(room: Room): boolean {
  const localIdentity = room.localParticipant?.identity ?? null;

  return [...room.remoteParticipants.values()].some(
    (p) =>
      p.kind === ParticipantKind.STANDARD &&
      (p.info.clientProtocol ?? 0) < CLIENT_PROTOCOL_TRANSCRIPTION_STREAMS &&
      // not our own avatar worker that joined as STANDARD rather than AGENT
      p.attributes[ATTRIBUTE_PUBLISH_ON_BEHALF] !== localIdentity,
  );
}

export class ParticipantLegacyTranscriptionOutput extends BaseParticipantTranscriptionOutput {
  private pushedText: string = '';
  private flushTask: Promise<void> | null = null;
  private representedBy!: string | null;
  /** the last status written to the log, so only transitions are logged. This never takes part
   * in the decision itself. */
  private legacyStatusLogged: boolean | null = null;

  override setParticipant(participant: Participant | string | null): void {
    super.setParticipant(participant);
    this.representedBy =
      typeof participant === 'string' || participant === null ? participant : participant.identity;
  }

  /** @internal */
  protected override acceptsTrackParticipant(participant: RemoteParticipant): boolean {
    return (
      participant.identity === this.participantIdentity ||
      participant.attributes[ATTRIBUTE_PUBLISH_ON_BEHALF] === this.participantIdentity
    );
  }

  /** @internal */
  protected override onTrackSelected(participant: RemoteParticipant): void {
    this.representedBy = participant.identity;
  }

  /** @internal */
  protected override onParticipantSelected(participantIdentity: string | null): void {
    this.representedBy = participantIdentity;
  }

  protected async handleCaptureText(text: string): Promise<void> {
    if (!this.trackId) {
      return;
    }

    if (this.flushTask) {
      await this.flushTask;
    }

    if (!this.capturing) {
      this.resetState();
      this.capturing = true;
    }

    if (this.isDeltaStream) {
      this.pushedText += text;
    } else {
      this.pushedText = text;
    }

    // pushedText keeps the raw text (markup intact); publish the visible text only.
    // Stripping the whole accumulation each time avoids partial-tag edge cases; the
    // expression is dropped here — the deprecated rtc Transcription API has no attribute
    // channel (the stream-based output carries lk.expression instead).
    await this.publishTranscription(this.currentId, this.visibleText(), false);
  }

  /** The raw accumulation, with markup removed only when expressive could have written it. */
  private visibleText(): string {
    if (!this.expressiveEnabled()) return this.pushedText;
    // trimStart: a marker opening the segment leaves the space that followed it behind
    return stripAllMarkup(this.pushedText).replace(/^\s+/, '');
  }

  protected handleFlush() {
    if (!this.trackId) {
      return;
    }

    this.flushTask = this.publishTranscriptionSnapshot(
      this.currentId,
      this.visibleText(),
      true,
      undefined,
      {
        participantIdentity: this.participantIdentity,
        trackId: this.trackId,
        representedBy: this.representedBy,
        attributes: { ...this.attributes },
      },
    );
    this.resetState();
  }

  private shouldPublish(): boolean {
    const needed = legacyTranscriptionNeeded(this.room);
    if (needed !== this.legacyStatusLogged) {
      this.legacyStatusLogged = needed;
      this.logger.debug(
        { 'lk.pii.participant': this.participantIdentity, enabled: needed },
        'updated legacy transcription publishing',
      );
    }

    return needed;
  }

  async publishTranscription(id: string, text: string, final: boolean, signal?: AbortSignal) {
    await this.publishTranscriptionSnapshot(id, text, final, signal, {
      participantIdentity: this.participantIdentity,
      trackId: this.trackId,
      representedBy: this.representedBy,
      attributes: { ...this.attributes },
    });
  }

  private async publishTranscriptionSnapshot(
    id: string,
    text: string,
    final: boolean,
    signal: AbortSignal | undefined,
    snapshot: {
      participantIdentity: string | null;
      trackId?: string;
      representedBy?: string | null;
      attributes: Record<string, string>;
    },
  ) {
    const participantIdentity = snapshot.participantIdentity;
    const trackId = snapshot.trackId;
    const representedBy = snapshot.representedBy;
    if (!participantIdentity || !trackId) {
      return;
    }

    // Gate here, not in handleCaptureText: every legacy publish carries the whole accumulated
    // segment under a stable id, so pushedText/currentId must stay warm. A legacy client that
    // joins mid-segment then gets the complete segment on the very next publish, and a client
    // that only ever sees the final=true packet still gets a complete, correctly-closed segment.
    if (!this.shouldPublish()) {
      return;
    }

    try {
      if (this.room.isConnected) {
        if (signal?.aborted) {
          return;
        }

        await this.room.localParticipant?.publishTranscription({
          participantIdentity: representedBy ?? participantIdentity,
          trackSid: trackId,
          segments: [
            {
              id,
              text,
              final,
              startTime: BigInt(0),
              endTime: BigInt(0),
              language: snapshot.attributes[ATTRIBUTE_TRANSCRIPTION_LANGUAGE] ?? '',
            },
          ],
        });
      }
    } catch (error) {
      this.logger.error({ error }, 'failed to publish transcription');
    }
  }

  protected resetState() {
    super.resetState();
    this.pushedText = '';
  }

  /** Stop publishing and release room listeners. */
  async close(): Promise<void> {
    this.room.off(RoomEvent.TrackPublished, this.onTrackPublished);
    this.room.off(RoomEvent.LocalTrackPublished, this.onLocalTrackPublished);
    if (this.flushTask) await this.flushTask;
  }
}

export class ParalellTextOutput extends TextOutput {
  /** @internal */
  _sinks: TextOutput[];

  constructor(sinks: TextOutput[], nextInChain?: TextOutput) {
    super(nextInChain);
    this._sinks = sinks;
  }

  async captureText(text: string | TimedString) {
    await Promise.all(this._sinks.map((sink) => sink.captureText(text)));
    await this.nextInChain?.captureText(text);
  }

  flush() {
    for (const sink of this._sinks) {
      sink.flush();
    }
    this.nextInChain?.flush();
  }

  /** Close child sinks that own room resources. */
  async close(): Promise<void> {
    await Promise.all(
      this._sinks.map((sink) =>
        'close' in sink && typeof sink.close === 'function'
          ? (sink.close as () => Promise<void>)()
          : Promise.resolve(),
      ),
    );
  }
}

export interface AudioOutputOptions {
  sampleRate: number;
  numChannels: number;
  trackPublishOptions: TrackPublishOptions;
  queueSizeMs?: number;
  /** Name of the published audio track. */
  trackName?: string;
}

/** Average the channels of a frame, then write the result to each output channel. */
function remixChannels(frame: AudioFrame, numChannels: number): AudioFrame {
  const data = new Int16Array(frame.samplesPerChannel * numChannels);
  for (let i = 0; i < frame.samplesPerChannel; i++) {
    let sum = 0;
    for (let ch = 0; ch < frame.channels; ch++) {
      sum += frame.data[i * frame.channels + ch]!;
    }
    data.fill(Math.round(sum / frame.channels), i * numChannels, (i + 1) * numChannels);
  }
  return new AudioFrame(data, frame.sampleRate, numChannels, frame.samplesPerChannel);
}

export class ParticipantAudioOutput extends AudioOutput {
  private room: Room;
  private options: AudioOutputOptions;
  private audioSource: AudioSource;
  private publication?: LocalTrackPublication;
  private flushTask?: Task<void>;

  /** Duration of audio pushed to the source, in seconds */
  private pushedDuration: number = 0;
  private sourcePushedDuration: number = 0;
  private sourceDiscardedDuration: number = 0;
  private pauseDiscardedMs = 0;
  private interruptionGeneration: number = 0;
  private forwardingCount: number = 0;
  /** Resolved only while no capture is held or being submitted to AudioSource. */
  private forwardingIdleFuture: Future<void> = new Future();
  private startedFuture: Future<void> = new Future();
  private interruptedFuture: Future<void> = new Future();
  private closedFuture: Future<void> = new Future();
  private closed = false;
  private publicationLock = new Mutex();
  private closeTask?: Promise<void>;
  // playbackStarted fires once per segment; a mid-segment pause/resume does not re-arm this.
  private firstFrameEmitted: boolean = false;
  /** Gate held closed while the output is paused; frame forwarding awaits it. */
  private playbackEnabledFuture: Future<void> = new Future();
  /**
   * The playhead sits at `sourcePushedDuration` minus what the source still holds; `dryAt` is
   * when the source runs out if nothing more is pushed, which dates a run that has ended.
   */
  private runOffset: number = 0;
  private dryAt?: number;

  constructor(room: Room, options: AudioOutputOptions) {
    super(options.sampleRate, undefined, { pause: true });
    this.room = room;
    this.options = options;
    this.audioSource = new AudioSource(
      options.sampleRate,
      options.numChannels,
      options.queueSizeMs,
    );
    this.playbackEnabledFuture.resolve();
    this.forwardingIdleFuture.resolve();
  }

  /** @internal */
  override get _pauseDiscardedMs(): number {
    return this.pauseDiscardedMs;
  }

  pause(): void {
    if (this.playbackEnabledFuture.done) {
      this.pauseDiscardedMs = 0;
      this.playbackEnabledFuture = new Future();
    }
    super.pause();
  }

  resume(): void {
    if (!this.playbackEnabledFuture.done) {
      this.playbackEnabledFuture.resolve();
    }
    super.resume();
  }

  get subscribed(): boolean {
    return this.startedFuture.done;
  }

  /** Publish subsequent audio under another track name. */
  async setTrackName(trackName: string): Promise<void> {
    if (trackName === this.options.trackName) return;
    this.options.trackName = trackName;
    const unlock = await this.publicationLock.lock();
    try {
      if (!this.publication || this.closed) return;
      if (this.publication.sid) {
        await this.room.localParticipant?.unpublishTrack(this.publication.sid);
      }
      this.publication = undefined;
      await this.publishTrack(new AbortController().signal, false);
    } finally {
      unlock();
    }
  }

  /** Report the open run, and begin the next past any audio that never played. */
  private reportRun(opts: { offset: number; endedAt: number; resumesAt?: number }): void {
    const { offset, resumesAt } = opts;
    // a run cannot outlast the audio the source held, however late the caller noticed
    const endedAt = this.dryAt !== undefined ? Math.min(opts.endedAt, this.dryAt) : opts.endedAt;

    const duration = offset - this.runOffset;
    if (duration > 0) {
      this.onPlaybackProgressed({
        startedAt: endedAt - duration,
        offset: this.runOffset,
        duration,
      });
    }
    this.runOffset = resumesAt ?? offset;
    this.dryAt = undefined;
  }

  async start(signal: AbortSignal, traceContext?: Context): Promise<void> {
    // detached: publishing spawns the track's tasks, which must not inherit this span
    await tracer.detachedSpan(
      async (span) => {
        const unlock = await this.publicationLock.lock();
        try {
          await this.publishTrack(signal, true);
        } finally {
          unlock();
        }
        if (this.publication?.sid) {
          span.setAttribute(traceTypes.ATTR_TRACK_SID, this.publication.sid);
        }
      },
      { name: 'publish_audio_output', context: traceContext },
    );
  }

  async captureFrame(frame: AudioFrame): Promise<void> {
    if (this.closed) return;
    const interruptionGeneration = this.interruptionGeneration;
    if (!this.startedFuture.done) {
      await Promise.race([
        this.startedFuture.await,
        this.closedFuture?.await ?? new Promise<void>(() => {}),
      ]);
      if (this.closed || interruptionGeneration !== this.interruptionGeneration) {
        return;
      }
    }

    if (this.flushTask && !this.flushTask.done) {
      this.logger.error('captureFrame called while flush is in progress');
      await this.flushTask.result;
    }
    if (interruptionGeneration !== this.interruptionGeneration) {
      return;
    }

    const segmentCapture = super.captureFrame(frame);
    const frameDuration = frame.samplesPerChannel / frame.sampleRate;
    this.pushedDuration += frameDuration;
    const interruptionFuture = this.interruptedFuture;
    this.forwardingCount++;
    if (this.forwardingCount === 1 && this.forwardingIdleFuture.done) {
      this.forwardingIdleFuture = new Future();
    }

    try {
      await segmentCapture;
      if (interruptionGeneration !== this.interruptionGeneration || interruptionFuture.done) {
        return;
      }
      while (!this.playbackEnabledFuture.done) {
        const queuedDuration = this.audioSource.queuedDuration;
        this.sourceDiscardedDuration += queuedDuration / 1000;
        this.pauseDiscardedMs += queuedDuration;
        // the dropped queue never plays, so the next run resumes past it
        this.reportRun({
          offset: this.sourcePushedDuration * 1000 - queuedDuration,
          endedAt: Date.now(),
          resumesAt: this.sourcePushedDuration * 1000,
        });
        this.audioSource.clearQueue();
        await Promise.race([this.playbackEnabledFuture.await, interruptionFuture.await]);
        if (interruptionGeneration !== this.interruptionGeneration || interruptionFuture.done) {
          return;
        }
      }

      if (!this.firstFrameEmitted) {
        this.firstFrameEmitted = true;
        this.onPlaybackStarted(Date.now());
      }

      if (this.dryAt !== undefined && Date.now() >= this.dryAt) {
        // the source ran out before this frame arrived
        this.reportRun({ offset: this.sourcePushedDuration * 1000, endedAt: this.dryAt });
      }

      this.sourcePushedDuration += frameDuration;
      // the source rejects frames whose channel count differs from its own
      const { numChannels } = this.options;
      await this.audioSource.captureFrame(
        frame.channels === numChannels ? frame : remixChannels(frame, numChannels),
      );
      this.dryAt = Date.now() + this.audioSource.queuedDuration;
    } finally {
      this.forwardingCount--;
      if (this.forwardingCount === 0) {
        this.forwardingIdleFuture.resolve();
      }
    }
  }

  private async waitForPlayoutTask(): Promise<void> {
    const interruptionFuture = this.interruptedFuture;

    const waitForForwardingAndPlayout = async () => {
      await this.forwardingIdleFuture.await;
      await this.audioSource.waitForPlayout();
    };

    await Promise.race([waitForForwardingAndPlayout(), interruptionFuture.await]);
    const interrupted = interruptionFuture.done;
    let pushedDuration = Math.max(this.sourcePushedDuration - this.sourceDiscardedDuration, 0);

    if (interrupted) {
      const queuedDuration = this.audioSource.queuedDuration;
      pushedDuration = Math.max(pushedDuration - queuedDuration / 1000, 0);
      // the playhead stops where the cleared queue begins
      this.reportRun({
        offset: this.sourcePushedDuration * 1000 - queuedDuration,
        endedAt: Date.now(),
      });
      this.audioSource.clearQueue();
    } else {
      // the source drained, so everything pushed has played
      this.reportRun({ offset: this.sourcePushedDuration * 1000, endedAt: Date.now() });
    }

    this.runOffset = 0;
    this.pushedDuration = 0;
    this.sourcePushedDuration = 0;
    this.sourceDiscardedDuration = 0;
    this.firstFrameEmitted = false;
    if (this.interruptedFuture === interruptionFuture) {
      this.interruptedFuture = new Future();
    }

    this.onPlaybackFinished({ playbackPosition: pushedDuration, interrupted });
  }

  /**
   * Flush any buffered audio, marking the current playback/segment as complete
   */
  flush(): void {
    super.flush();

    if (!this.pushedDuration) {
      return;
    }

    if (this.flushTask && !this.flushTask.done) {
      return;
    }

    const flushTask = Task.from(() => this.waitForPlayoutTask());
    this.flushTask = flushTask;
    void flushTask.result.catch(() => {});
  }

  clearBuffer(): void {
    this.interruptionGeneration++;
    if (
      this.interruptedFuture.done ||
      (this.pushedDuration === 0 && this.pendingPlayoutSegments === 0)
    ) {
      return;
    }
    if (
      (this.pushedDuration > 0 || this.pendingPlayoutSegments > 0) &&
      (!this.flushTask || this.flushTask.done)
    ) {
      this.flush();
    }
    if (!this.interruptedFuture.done) {
      this.interruptedFuture.resolve();
    }
  }

  private async publishTrack(signal: AbortSignal, waitForSubscription = true) {
    const track = LocalAudioTrack.createAudioTrack(
      this.options.trackName ?? 'roomio_audio',
      this.audioSource,
    );
    this.publication = await this.room.localParticipant?.publishTrack(
      track,
      this.options.trackPublishOptions ??
        new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }),
    );

    if (signal.aborted) {
      return;
    }

    if (this.publication && waitForSubscription) {
      await Promise.race([
        this.publication.waitForSubscription(),
        new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener('abort', () => resolve(), { once: true });
        }),
        this.closedFuture?.await ?? new Promise<void>(() => {}),
      ]);
    }

    if (signal.aborted || this.closed) return;

    if (!this.startedFuture.done) {
      this.startedFuture.resolve();
    }
  }

  close(): Promise<void> {
    if (this.closeTask) return this.closeTask;
    // Wake blocked captures right away; the awaitable cleanup below can take longer.
    this.closed = true;
    this.closedFuture.resolve();
    this.clearBuffer();
    this.closeTask = this.releaseTrack();
    return this.closeTask;
  }

  /** Unpublish the owned track (after any in-flight publish settles) and dispose the source. */
  private async releaseTrack(): Promise<void> {
    const unlock = await this.publicationLock.lock();
    try {
      const sid = this.publication?.sid;
      this.publication = undefined;
      if (sid) {
        try {
          await this.room.localParticipant?.unpublishTrack(sid);
        } catch (error) {
          this.logger.debug({ error }, 'failed to unpublish participant audio output track');
        }
      }
      await this.audioSource.close();
    } finally {
      unlock();
    }
  }
}
