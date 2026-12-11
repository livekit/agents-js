// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  type AgentSession,
  AudioOutput,
  AvatarSession as BaseAvatarSession,
  type SpeechHandle,
  getCurrentSpeechHandle,
  log,
} from '@livekit/agents';
import {
  AudioFrame,
  AudioResampler,
  AudioSource,
  LocalAudioTrack,
  type LocalTrackPublication,
  LocalVideoTrack,
  type Room,
  RoomEvent,
  TrackPublishOptions,
  TrackSource,
  VideoFrame,
  VideoSource,
} from '@livekit/rtc-node';
import {
  AVATAR_AUDIO_CHANNELS,
  AVATAR_AUDIO_SAMPLE_RATE,
  AVATAR_VIDEO_FPS,
  isAvatarFrame,
  isSpeech,
  silentLike,
} from './avatar_stream.js';
import type { RealtimeModel } from './realtime_api.js';

const MAX_IDLE_BACKLOG = 4;
const IDLE_LOOP_FRAMES = AVATAR_VIDEO_FPS;
const QUIET_FRAMES = 6;
const PUBLISH_RETRY_MIN = 500;
const PUBLISH_RETRY_MAX = 10000;

type QueuedFrame = { frame: VideoFrame | AudioFrame; idle: boolean; sequence: number };

/** Publishes the continuous Live Avatar stream rendered by Gemini Live. */
/** Publishes Gemini Live's rendered video and audio from the local agent participant. @public */
export class AvatarSession extends BaseAvatarSession {
  private logger = log();
  private frames = new AsyncFrameQueue();
  private forwardTask?: Promise<void>;
  private forwardController?: AbortController;
  private room?: Room;
  private agentSession?: AgentSession;
  private audioSource?: AudioSource;
  private videoSource?: VideoSource;
  private publications: LocalTrackPublication[] = [];
  private audioMuted = false;
  private outputDetached = false;
  private quietVideoFrames = QUIET_FRAMES;
  private quietAudioFrames = QUIET_FRAMES;
  private recentQuiet: VideoFrame[] = [];
  private idleFrames: VideoFrame[] = [];
  private heldFrames?: VideoFrame[];
  private heldIndex = 0;
  private pushSequence = 0;
  private discardBefore = 0;
  private clearPublished = false;
  private localAudio: number[] = [];
  private localResampler?: AudioResampler;
  private localFormat?: string;
  private modelStopped = false;
  private warnedModelStopped = false;
  private streamsStarted = 0;
  private nextVideoAt = 0;
  private videoForward = Promise.resolve();
  private playout?: _AvatarPlayoutOutput;
  private previousAudioTail?: AudioOutput;

  constructor(
    private model: RealtimeModel,
    private options: { videoQueueSizeMs?: number } = {},
  ) {
    super();
    if (!model._options.avatarConfig) {
      throw new Error('the RealtimeModel has no avatarConfig');
    }
  }

  override get avatarIdentity(): string {
    const identity = this.room?.localParticipant?.identity;
    if (!identity) throw new Error('AvatarSession has not been started');
    return identity;
  }

  override get provider(): string {
    return 'google';
  }

  override async start(agentSession: AgentSession, room: Room): Promise<void> {
    if (this.model._avatarSession && this.model._avatarSession !== this) {
      throw new Error('another AvatarSession is already publishing this model');
    }
    if (this.forwardTask) throw new Error('AvatarSession has already been started');

    await super.start(agentSession, room);
    this.room = room;
    this.agentSession = agentSession;
    this.model._avatarSession = this;
    this.previousAudioTail = audioTail(agentSession.output.audio);
    this.playout = new _AvatarPlayoutOutput(this);
    agentSession.output.replaceAudioTail(this.playout);
    this.forwardController = new AbortController();
    this.forwardTask = this.forwardFrames(room, this.forwardController.signal);
  }

  override async aclose(): Promise<void> {
    if (this.model._avatarSession === this) this.model._avatarSession = undefined;
    this.frames.close(true);
    this.forwardController?.abort();
    this.audioSource?.clearQueue();

    const playout = this.playout;
    this.playout = undefined;
    const session = this.agentSession;
    if (playout && session && audioTail(session.output.audio) === playout) {
      const speech = playout.speech ?? session.currentSpeech;
      const ownSpeech = speech && speech === getCurrentSpeechHandle();
      if (playout.startedAt !== undefined) {
        if (ownSpeech && playout.capturing) {
          playout.dropRestOfSegment(() => this.handBackAudio(session, playout));
        } else {
          if (speech && !speech.done()) speech.interrupt(true);
          playout.clearBuffer();
          this.handBackAudio(session, playout);
        }
      } else {
        this.handBackAudio(session, playout);
      }
    }

    if (this.forwardTask) await this.forwardTask;
    await this.videoForward;
    this.forwardController = undefined;
    if (this.room?.isConnected) {
      for (const publication of this.publications) {
        if (publication.sid) await this.room.localParticipant?.unpublishTrack(publication.sid);
      }
    }
    this.publications = [];
    await Promise.all([this.audioSource?.close(), this.videoSource?.close()]);
    this.audioSource = undefined;
    this.videoSource = undefined;
    this.room = undefined;
    this.agentSession = undefined;
    await this._rollbackStart();
  }

  private handBackAudio(session: AgentSession, playout: _AvatarPlayoutOutput): void {
    if (audioTail(session.output.audio) !== playout) return;
    if (this.previousAudioTail) session.output.replaceAudioTail(this.previousAudioTail);
    else session.output.audio = null;
  }

  /** @internal */
  _pushFrame(frame: VideoFrame | AudioFrame): void {
    if (this.frames.closed) return;
    const silenced = this.audioMuted || this.outputDetached;
    let idle: boolean;
    if (frame instanceof AudioFrame) {
      if (isSpeech(frame)) {
        this.quietVideoFrames = 0;
        this.quietAudioFrames = 0;
        this.recentQuiet = [];
      } else {
        this.quietAudioFrames++;
      }
      idle = this.quietAudioFrames > QUIET_FRAMES;
      if (silenced) frame = silentLike(frame);
    } else {
      this.quietVideoFrames++;
      idle = this.quietVideoFrames > QUIET_FRAMES;
      if (idle) {
        if (this.recentQuiet.length === QUIET_FRAMES) {
          this.idleFrames.push(this.recentQuiet[0]!);
          if (this.idleFrames.length > IDLE_LOOP_FRAMES) this.idleFrames.shift();
        }
        this.recentQuiet.push(frame);
        if (this.recentQuiet.length > QUIET_FRAMES) this.recentQuiet.shift();
      }
      if (silenced && !idle && this.idleFrames.length) frame = this.nextHeldFrame();
      else this.heldFrames = undefined;
    }
    this.frames.push({ frame, idle, sequence: this.pushSequence++ });
  }

  private nextHeldFrame(): VideoFrame {
    if (!this.heldFrames) {
      this.heldFrames = [...this.idleFrames];
      this.heldIndex = 0;
    }
    const period = Math.max(2 * this.heldFrames.length - 2, 1);
    const position = this.heldIndex++ % period;
    return this.heldFrames[position < this.heldFrames.length ? position : period - position]!;
  }

  /** @internal */
  _setAudioMuted(muted: boolean): void {
    this.audioMuted = muted;
  }

  /** @internal */
  _setOutputDetached(detached: boolean): void {
    this.outputDetached = detached;
  }

  /** @internal */
  _discardQueuedSpeech(): void {
    this.discardBefore = this.pushSequence;
    this.localAudio = [];
    this.closeResampler();
    this.audioSource?.clearQueue();
    this.clearPublished = true;
  }

  /** @internal */
  _pushLocalAudio(frame: AudioFrame): void {
    if (this.frames.closed || this.outputDetached) return;
    if (this.modelStopped) {
      if (!this.warnedModelStopped) {
        this.warnedModelStopped = true;
        this.logger.warn(
          "the Gemini avatar's model has no running session, so this speech is not heard",
        );
      }
      return;
    }
    const format = `${frame.sampleRate}/${frame.channels}`;
    if (frame.sampleRate === AVATAR_AUDIO_SAMPLE_RATE) {
      this._flushLocalResampler();
      this.appendLocalAudio([frame]);
      return;
    }
    if (!this.localResampler || this.localFormat !== format) {
      this._flushLocalResampler();
      this.localResampler = new AudioResampler(
        frame.sampleRate,
        AVATAR_AUDIO_SAMPLE_RATE,
        frame.channels,
      );
      this.localFormat = format;
    }
    this.appendLocalAudio(this.localResampler.push(frame));
  }

  private appendLocalAudio(frames: AudioFrame[]): void {
    for (const frame of frames) {
      if (frame.channels === 1) {
        this.localAudio.push(...frame.data);
      } else {
        for (let i = 0; i < frame.data.length; i += frame.channels) {
          let sum = 0;
          for (let channel = 0; channel < frame.channels; channel++)
            sum += frame.data[i + channel]!;
          this.localAudio.push(Math.round(sum / frame.channels));
        }
      }
    }
  }

  /** @internal */
  _flushLocalResampler(): void {
    if (this.localResampler) this.appendLocalAudio(this.localResampler.flush());
    this.closeResampler();
  }

  private closeResampler(): void {
    this.localResampler?.close();
    this.localResampler = undefined;
    this.localFormat = undefined;
  }

  private mixLocalAudio(frame: AudioFrame): AudioFrame {
    const samples = new Int16Array(frame.data);
    const count = Math.min(samples.length, this.localAudio.length);
    for (let i = 0; i < count; i++) {
      samples[i] = Math.max(-32768, Math.min(32767, samples[i]! + this.localAudio[i]!));
    }
    this.localAudio.splice(0, count);
    return new AudioFrame(samples, frame.sampleRate, frame.channels, frame.samplesPerChannel);
  }

  /** @internal */
  _onStreamStarted(): void {
    this.streamsStarted++;
    this.quietVideoFrames = QUIET_FRAMES;
    this.quietAudioFrames = QUIET_FRAMES;
    this.recentQuiet = [];
    this.heldFrames = undefined;
    this.nextVideoAt = 0;
    if (this.streamsStarted > 1) {
      const keep = Math.floor((this.playout?.remaining() ?? 0) * AVATAR_AUDIO_SAMPLE_RATE);
      if (keep < this.localAudio.length) this.localAudio.splice(0, this.localAudio.length - keep);
    }
  }

  /** @internal */
  _onModelSessionOpened(): void {
    this.modelStopped = false;
    this.warnedModelStopped = false;
  }

  /** @internal */
  _onModelSessionsClosed(): void {
    this.modelStopped = true;
    this.localAudio = [];
    this.closeResampler();
  }

  private async forwardFrames(room: Room, signal: AbortSignal): Promise<void> {
    let retry = 0;
    let publishAt = 0;
    for await (const queued of this.frames) {
      if (signal.aborted) break;
      let { frame, idle } = queued;
      if (this.clearPublished) {
        this.clearPublished = false;
        this.audioSource?.clearQueue();
      }
      if (queued.sequence < this.discardBefore && !idle) {
        frame =
          frame instanceof AudioFrame
            ? silentLike(frame)
            : this.idleFrames.length
              ? this.nextHeldFrame()
              : frame;
        idle = true;
      }
      const localSpeech = this.localAudio.length > 0;
      if (!this.audioSource || !this.videoSource) {
        if (!(frame instanceof VideoFrame) || Date.now() < publishAt) continue;
        if (!room.isConnected) await waitUntilConnected(room, signal);
        if (signal.aborted) break;
        try {
          await this.publishTracks(room, frame.width, frame.height);
          retry = 0;
        } catch (error) {
          this.logger.error({ error }, 'failed to publish the Gemini avatar, retrying');
          retry = Math.min(Math.max(retry * 2, PUBLISH_RETRY_MIN), PUBLISH_RETRY_MAX);
          publishAt = Date.now() + retry;
          continue;
        }
      } else if (idle && !localSpeech && this.frames.size > MAX_IDLE_BACKLOG) {
        continue;
      }

      if (localSpeech && frame instanceof AudioFrame) frame = this.mixLocalAudio(frame);
      const audioSource = this.audioSource;
      const videoSource = this.videoSource;
      if (!audioSource || !videoSource) continue;
      try {
        if (frame instanceof AudioFrame) await audioSource.captureFrame(frame);
        else {
          this.videoForward = this.videoForward
            .then(async () => {
              const now = performance.now();
              this.nextVideoAt = Math.max(this.nextVideoAt, now);
              const wait = this.nextVideoAt - now;
              if (wait > 0) await abortableDelay(wait, signal);
              if (!signal.aborted) videoSource.captureFrame(frame);
              this.nextVideoAt += 1000 / AVATAR_VIDEO_FPS;
            })
            .catch((error: unknown) => {
              this.logger.error({ error }, 'failed to push a Gemini avatar video frame');
            });
        }
      } catch (error) {
        this.logger.error({ error }, 'failed to push a Gemini avatar frame');
      }
    }
  }

  private async publishTracks(room: Room, width: number, height: number): Promise<void> {
    const participant = room.localParticipant;
    if (!participant) throw new Error('local participant is not available');
    const audio = new AudioSource(
      AVATAR_AUDIO_SAMPLE_RATE,
      AVATAR_AUDIO_CHANNELS,
      this.options.videoQueueSizeMs ?? 100,
    );
    const video = new VideoSource(width, height);
    const publications: LocalTrackPublication[] = [];
    try {
      publications.push(
        await participant.publishTrack(
          LocalAudioTrack.createAudioTrack('avatar_audio', audio),
          new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }),
        ),
      );
      publications.push(
        await participant.publishTrack(
          LocalVideoTrack.createVideoTrack('avatar_video', video),
          new TrackPublishOptions({ source: TrackSource.SOURCE_CAMERA }),
        ),
      );
    } catch (error) {
      for (const publication of publications) {
        if (publication.sid) await participant.unpublishTrack(publication.sid);
      }
      await Promise.all([audio.close(), video.close()]);
      throw error;
    }
    this.audioSource = audio;
    this.videoSource = video;
    this.publications.push(...publications);
  }
}

/** @internal */
export class _AvatarPlayoutOutput extends AudioOutput {
  startedAt?: number;
  pushedDuration = 0;
  finishTimer?: ReturnType<typeof setTimeout>;
  speech?: SpeechHandle;
  capturing = false;
  private onDropped?: () => void;

  constructor(private avatar: AvatarSession) {
    super(AVATAR_AUDIO_SAMPLE_RATE, undefined, { pause: false });
  }

  override async captureFrame(frame: AudioFrame): Promise<void> {
    await super.captureFrame(frame);
    this.capturing = true;
    if (this.onDropped) return;
    const fromAvatar = isAvatarFrame(frame);
    if (!fromAvatar) this.avatar._pushLocalAudio(frame);
    if (this.startedAt === undefined) {
      if (fromAvatar) this.avatar._setAudioMuted(false);
      this.startedAt = Date.now();
      this.speech = getCurrentSpeechHandle();
      this.onPlaybackStarted(this.startedAt);
    }
    this.pushedDuration += frame.samplesPerChannel / frame.sampleRate;
  }

  override flush(): void {
    super.flush();
    this.capturing = false;
    if (this.endDrop()) return;
    this.avatar._flushLocalResampler();
    if (this.startedAt === undefined) return;
    const remaining = this.startedAt + this.pushedDuration * 1000 - Date.now();
    clearTimeout(this.finishTimer);
    this.finishTimer = setTimeout(
      () => this.finish(this.pushedDuration, false),
      Math.max(remaining, 0),
    );
  }

  override clearBuffer(): void {
    this.avatar._setAudioMuted(true);
    this.avatar._discardQueuedSpeech();
    if (this.startedAt !== undefined) {
      this.finish(Math.min((Date.now() - this.startedAt) / 1000, this.pushedDuration), true);
    }
    this.endDrop();
  }

  dropRestOfSegment(onDropped: () => void): void {
    this.clearBuffer();
    this.onDropped = onDropped;
  }

  private endDrop(): boolean {
    if (!this.onDropped) return false;
    const callback = this.onDropped;
    this.onDropped = undefined;
    callback();
    return true;
  }

  override onAttached(): void {
    super.onAttached();
    this.avatar._setOutputDetached(false);
  }

  override onDetached(): void {
    super.onDetached();
    this.avatar._setOutputDetached(true);
    this.avatar._discardQueuedSpeech();
  }

  remaining(): number {
    if (this.startedAt === undefined) return 0;
    return Math.max(this.startedAt / 1000 + this.pushedDuration - Date.now() / 1000, 0);
  }

  private finish(position: number, interrupted: boolean): void {
    clearTimeout(this.finishTimer);
    this.finishTimer = undefined;
    this.startedAt = undefined;
    this.pushedDuration = 0;
    this.speech = undefined;
    this.onPlaybackFinished({ playbackPosition: position, interrupted });
  }
}

class AsyncFrameQueue implements AsyncIterable<QueuedFrame> {
  private values: QueuedFrame[] = [];
  private resolve?: () => void;
  closed = false;

  get size(): number {
    return this.values.length;
  }

  push(value: QueuedFrame): void {
    if (this.closed) return;
    this.values.push(value);
    this.resolve?.();
    this.resolve = undefined;
  }

  close(discard = false): void {
    this.closed = true;
    if (discard) this.values = [];
    this.resolve?.();
    this.resolve = undefined;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<QueuedFrame> {
    while (!this.closed || this.values.length) {
      if (this.values.length === 0) await new Promise<void>((resolve) => (this.resolve = resolve));
      const value = this.values.shift();
      if (value) yield value;
    }
  }
}

function audioTail(output: AudioOutput | null): AudioOutput | undefined {
  let tail = output ?? undefined;
  while (tail?.nextInChain) tail = tail.nextInChain;
  return tail;
}

async function waitUntilConnected(room: Room, signal: AbortSignal): Promise<void> {
  if (room.isConnected) return;
  await new Promise<void>((resolve) => {
    const finish = () => {
      room.off(RoomEvent.ConnectionStateChanged, listener);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const listener = () => {
      if (!room.isConnected) return;
      finish();
    };
    room.on(RoomEvent.ConnectionStateChanged, listener);
    signal.addEventListener('abort', finish, { once: true });
  });
}

async function abortableDelay(delay: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, delay);
    signal.addEventListener('abort', finish, { once: true });
  });
}
