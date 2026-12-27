// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { getJobContext, type metrics, voice } from '@livekit/agents';
import { type AudioFrame, type RemoteParticipant, type Room, RoomEvent } from '@livekit/rtc-node';
import type { VideoGrant } from 'livekit-server-sdk';
import { AccessToken } from 'livekit-server-sdk';
import type { EventEmitter } from 'node:events';
import { IcosiaAPIClient } from './api.js';
import { Pcm24kMonoResampler } from './audio.js';
import {
  type AvatarError,
  type AvatarErrorReason,
  IcosiaError,
  redactSensitiveText,
} from './errors.js';
import { log } from './log.js';
import { IcosiaRealtimeController, type OpenAudioClipResult } from './realtime.js';
import {
  type AspectRatio,
  type CameraMode,
  type CommandReceipt,
  type ConversationalState,
  DEFAULT_AVATAR_IDENTITY,
  DEFAULT_AVATAR_NAME,
  ICOSIA_SAMPLE_RATE,
  ICOSIA_SAMPLE_WIDTH_BYTES,
  type IdleMode,
  type Intensity,
  type InterruptMode,
  type SessionInfo,
  type SessionProfile,
  type SessionQuality,
  type SessionReadyInfo,
} from './types.js';

/** Options for {@link IcosiaAudioOutput}. @public */
export interface IcosiaAudioOutputOptions {
  /** Interrupt fade duration in milliseconds. Defaults to `120`. */
  interruptFadeMs?: number;
  /** Maximum binary WebSocket chunk size in bytes. Defaults to `4800` (100 ms at 24 kHz PCM16). */
  chunkBytes?: number;
  /** Maximum time in milliseconds to wait for clip completion after `flush()`. Defaults to `30000`. */
  clipDoneTimeoutMs?: number;
}

interface ActiveClip {
  clipId: string;
  startedAtMs: number;
  clip: OpenAudioClipResult;
  bytesSent: number;
  flushed: boolean;
  finished: boolean;
  finishTask?: Promise<void>;
}

/**
 * LiveKit {@link voice.AudioOutput} that resamples and streams agent TTS audio
 * to ICOSIA ICO-1 over the `icosia.v1` control WebSocket.
 * @public
 */
export class IcosiaAudioOutput extends voice.AudioOutput {
  private readonly controller: IcosiaRealtimeController;
  private readonly interruptFadeMs: number;
  private readonly chunkBytes: number;
  private readonly clipDoneTimeoutMs: number;
  private readonly resampler: Pcm24kMonoResampler;
  private activeClip: ActiveClip | null = null;
  private closed = false;
  private closedSegmentActive = false;
  private fallbackOutput: voice.AudioOutput | null = null;
  private fallbackListeners: {
    started: (ev: voice.PlaybackStartedEvent) => void;
    finished: (ev: voice.PlaybackFinishedEvent) => void;
    progressed: (ev: voice.PlaybackProgressedEvent) => void;
  } | null = null;
  private readonly bgTasks = new Set<Promise<void>>();

  constructor(controller: IcosiaRealtimeController, options: IcosiaAudioOutputOptions = {}) {
    super(ICOSIA_SAMPLE_RATE, undefined, { pause: false });
    this.controller = controller;
    this.interruptFadeMs = options.interruptFadeMs ?? 120;
    const rawChunk = options.chunkBytes ?? 4_800;
    this.chunkBytes = Math.max(2, rawChunk - (rawChunk % 2));
    this.clipDoneTimeoutMs = options.clipDoneTimeoutMs ?? 30_000;
    this.resampler = new Pcm24kMonoResampler(ICOSIA_SAMPLE_RATE);
  }

  /**
   * Delegates subsequent audio output to a fallback sink after avatar teardown
   * when this output remains wrapped inside an upstream chain (e.g. RoomIO's
   * transcription synchronizer or recorder wrapper).
   * @internal
   */
  _attachFallbackOutput(fallback: voice.AudioOutput): void {
    if (this.fallbackOutput === fallback) {
      this.bindFallbackListeners();
      return;
    }
    this.unbindFallbackListeners();
    if (this.fallbackOutput !== null) {
      this.fallbackOutput.onDetached();
    }
    this.fallbackOutput = fallback;
    this.bindFallbackListeners();
    fallback.onAttached();
  }

  private bindFallbackListeners(): void {
    if (this.fallbackOutput === null || this.fallbackListeners !== null) {
      return;
    }
    const started = (ev: voice.PlaybackStartedEvent) => this.onPlaybackStarted(ev.createdAt);
    const finished = (ev: voice.PlaybackFinishedEvent) => this.onPlaybackFinished(ev);
    const progressed = (ev: voice.PlaybackProgressedEvent) => this.onPlaybackProgressed(ev);
    this.fallbackListeners = { started, finished, progressed };
    this.fallbackOutput.on(voice.AudioOutput.EVENT_PLAYBACK_STARTED, started);
    this.fallbackOutput.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, finished);
    this.fallbackOutput.on(voice.AudioOutput.EVENT_PLAYBACK_PROGRESSED, progressed);
  }

  private unbindFallbackListeners(): void {
    if (this.fallbackOutput !== null && this.fallbackListeners !== null) {
      this.fallbackOutput.off(
        voice.AudioOutput.EVENT_PLAYBACK_STARTED,
        this.fallbackListeners.started,
      );
      this.fallbackOutput.off(
        voice.AudioOutput.EVENT_PLAYBACK_FINISHED,
        this.fallbackListeners.finished,
      );
      this.fallbackOutput.off(
        voice.AudioOutput.EVENT_PLAYBACK_PROGRESSED,
        this.fallbackListeners.progressed,
      );
    }
    this.fallbackListeners = null;
  }

  override onAttached(): void {
    if (this.fallbackOutput !== null) {
      this.bindFallbackListeners();
      this.fallbackOutput.onAttached();
    }
    super.onAttached();
  }

  override onDetached(): void {
    if (this.fallbackOutput !== null) {
      this.fallbackOutput.onDetached();
    }
    super.onDetached();
  }

  override pause(): void {
    if (this.closed && this.fallbackOutput !== null) {
      this.fallbackOutput.pause();
      return;
    }
    super.pause();
  }

  override resume(): void {
    if (this.closed && this.fallbackOutput !== null) {
      this.fallbackOutput.resume();
      return;
    }
    super.resume();
  }

  override async captureFrame(frame: AudioFrame): Promise<void> {
    if (this.closed) {
      if (this.fallbackOutput !== null) {
        await super.captureFrame(frame);
        await this.fallbackOutput.captureFrame(frame);
        return;
      }
      await super.captureFrame(frame);
      this.closedSegmentActive = true;
      return;
    }

    if (
      this.activeClip !== null &&
      this.activeClip.flushed &&
      !this.activeClip.finished &&
      this.activeClip.finishTask !== undefined
    ) {
      await this.activeClip.finishTask;
    }

    if (this.activeClip === null) {
      this.resampler.reset();
      const clip = await this.controller.openAudioClip({
        when: 'now',
        waitForDone: true,
      });
      await super.captureFrame(frame);
      const nowMs = Date.now();
      this.activeClip = {
        clipId: clip.clipId,
        startedAtMs: nowMs,
        clip,
        bytesSent: 0,
        flushed: false,
        finished: false,
      };
      this.onPlaybackStarted(nowMs);
    } else {
      await super.captureFrame(frame);
    }

    const pcm = this.resampler.push(frame);
    if (pcm.byteLength > 0) {
      await this.sendChunked(this.activeClip, pcm);
    }
  }

  override flush(): void {
    if (this.closed && this.fallbackOutput !== null) {
      super.flush();
      this.fallbackOutput.flush();
      return;
    }

    if (this.closedSegmentActive || (this.closed && this.pendingPlayoutSegments > 0)) {
      super.flush();
      this.closedSegmentActive = false;
      queueMicrotask(() => this.finishClosedSegments());
      return;
    }

    const clip = this.activeClip;
    if (clip === null || clip.flushed) {
      return;
    }
    super.flush();
    clip.flushed = true;
    const tail = this.resampler.flush();
    clip.finishTask = this.spawn(() => this.finishClip(clip, tail));
  }

  override clearBuffer(): void {
    if (this.closed && this.fallbackOutput !== null) {
      super.flush();
      this.fallbackOutput.clearBuffer();
      return;
    }

    if (this.closedSegmentActive || (this.activeClip === null && this.pendingPlayoutSegments > 0)) {
      super.flush();
      this.closedSegmentActive = false;
      this.finishClosedSegments();
      return;
    }

    const clip = this.activeClip;
    if (clip !== null && !clip.flushed) {
      super.flush();
      clip.flushed = true;
    }

    this.resampler.reset();

    if (clip !== null && !clip.finished) {
      const played = this.estimatedPlayedS(clip);
      clip.clip.cancel('Audio clip interrupted');
      this.completeClip(clip, played, true);
    }

    if (!this.closed) {
      this.spawn(() => this.sendInterrupt());
    }
  }

  async aclose(): Promise<void> {
    this.closed = true;
    const clip = this.activeClip;
    if (clip !== null && !clip.finished) {
      if (!clip.flushed) {
        super.flush();
        clip.flushed = true;
      }
      const played = this.estimatedPlayedS(clip);
      clip.clip.cancel('Audio output closed');
      this.completeClip(clip, played, true);
    }
    this.resampler.reset();
    await Promise.allSettled(Array.from(this.bgTasks));
    this.bgTasks.clear();
  }

  private spawn(fn: () => Promise<void>): Promise<void> {
    const task = fn().finally(() => {
      this.bgTasks.delete(task);
    });
    this.bgTasks.add(task);
    return task;
  }

  private async sendChunked(clip: ActiveClip, pcm: Uint8Array): Promise<void> {
    for (let offset = 0; offset < pcm.byteLength; offset += this.chunkBytes) {
      const chunk = pcm.subarray(offset, Math.min(offset + this.chunkBytes, pcm.byteLength));
      await this.controller.sendAudioBytes(chunk);
      clip.bytesSent += chunk.byteLength;
    }
  }

  private async finishClip(clip: ActiveClip, tail: Uint8Array): Promise<void> {
    try {
      if (tail.byteLength > 0 && !clip.finished) {
        await this.controller.sendAudioBytes(tail);
        clip.bytesSent += tail.byteLength;
      }
      if (!clip.finished) {
        await this.controller.closeAudioClip(clip.clipId);
      }
      if (!clip.finished) {
        await awaitWithTimeout(clip.clip.donePromise, this.clipDoneTimeoutMs);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log().debug(
        { clipId: clip.clipId, error: redactSensitiveText(message) },
        'ICOSIA audio clip completion notice',
      );
      this.completeClip(clip, this.estimatedPlayedS(clip), true);
      return;
    }
    this.completeClip(clip, this.clipDurationS(clip.bytesSent), false);
  }

  private async sendInterrupt(): Promise<void> {
    try {
      await this.controller.sendCommand(
        {
          event: 'intervene.interrupt',
          mode: 'hard',
          fade_ms: this.interruptFadeMs,
        },
        { waitFor: 'accepted' },
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log().debug({ error: redactSensitiveText(message) }, 'ICOSIA interrupt command error');
    }
  }

  private clipDurationS(byteCount: number): number {
    return byteCount / (ICOSIA_SAMPLE_RATE * ICOSIA_SAMPLE_WIDTH_BYTES);
  }

  private estimatedPlayedS(clip: ActiveClip): number {
    const submitted = this.clipDurationS(clip.bytesSent);
    const elapsed = Math.max(0, (Date.now() - clip.startedAtMs) / 1000);
    return Math.min(submitted, elapsed);
  }

  private completeClip(clip: ActiveClip, playbackPosition: number, interrupted: boolean): void {
    if (clip.finished) {
      return;
    }
    clip.finished = true;
    if (this.activeClip === clip) {
      this.activeClip = null;
    }
    this.onPlaybackFinished({ playbackPosition, interrupted });
  }

  private finishClosedSegments(): void {
    while (this.pendingPlayoutSegments > 0) {
      this.onPlaybackFinished({ playbackPosition: 0, interrupted: true });
    }
  }
}

/** Options for configuring an {@link AvatarSession}. @public */
export interface AvatarSessionOptions {
  /** ICOSIA avatar ID (`av_...`). If omitted, selects the first `ready` avatar on the account. */
  avatarId?: string;
  /** ICOSIA API key. Falls back to `ICOSIA_API_KEY`. */
  apiKey?: string;
  /** Base URL for the ICOSIA REST API. Falls back to `ICOSIA_BASE_URL` or `https://api.icosia.ai`. */
  baseUrl?: string;
  /** Output video quality. Defaults to `'720p'`. */
  quality?: SessionQuality;
  /** Session rendering profile. Defaults to `'interactive_stream'`. */
  profile?: SessionProfile;
  /** Idle behavior when not speaking. Defaults to `'silent_listen'`. */
  idleMode?: IdleMode;
  /** Optional output video aspect ratio. */
  aspectRatio?: AspectRatio;
  /** Optional scene prompt describing the background or setting. */
  scenePrompt?: string;
  /** LiveKit participant identity for the avatar. Defaults to `'ico-avatar'`. */
  avatarParticipantIdentity?: string;
  /** LiveKit participant display name for the avatar. Defaults to `'ICOSIA Avatar'`. */
  avatarParticipantName?: string;
  /** Whether to enable the LiveKit data channel on the avatar output. Defaults to `true`. */
  dataChannel?: boolean;
  /** Interval in milliseconds for REST session keepalive calls. Set to `0` to disable. Defaults to `20000`. */
  keepaliveIntervalMs?: number;
  /** Optional server-side idle timeout in seconds. */
  idleTimeoutS?: number;
  /** Optional maximum session duration in seconds. */
  maxDurationS?: number;
  /** Custom `fetch` implementation for the API client (primarily for testing). */
  fetch?: typeof globalThis.fetch;
}

/** Optional LiveKit credentials for {@link AvatarSession.start}. @public */
export interface StartOptions {
  livekitUrl?: string;
  livekitApiKey?: string;
  livekitApiSecret?: string;
}

/** Options for {@link AvatarSession.perform}. @public */
export interface PerformOptions {
  presets?: string[];
  text?: string;
  item?: string;
  holdWindows?: number;
  endKeyframe?: string;
  when?: string;
  camera?: CameraMode;
}

/** Options for {@link AvatarSession.showcaseProduct}. @public */
export interface ShowcaseProductOptions {
  text?: string;
  holdWindows?: number;
}

/** Options for {@link AvatarSession.setState}. @public */
export interface SetStateOptions {
  intensity?: Intensity;
  camera?: CameraMode;
}

/** Options for {@link AvatarSession.setPose}. @public */
export interface SetPoseOptions {
  keyframe?: string;
  item?: string;
  camera?: CameraMode;
}

/** Options for {@link AvatarSession.interrupt}. @public */
export interface InterruptOptions {
  mode?: InterruptMode;
  fadeMs?: number;
}

/**
 * Native LiveKit Agents avatar session backed by ICOSIA ICO-1 BYO LiveKit output.
 * @public
 */
export class AvatarSession extends voice.AvatarSession {
  private readonly avatarId?: string;
  private readonly quality: SessionQuality;
  private readonly profile: SessionProfile;
  private readonly idleMode: IdleMode;
  private readonly aspectRatio?: AspectRatio;
  private readonly scenePrompt?: string;
  private readonly avatarParticipantIdentity: string;
  private readonly avatarParticipantName: string;
  private readonly dataChannel: boolean;
  private readonly keepaliveIntervalMs: number;
  private readonly idleTimeoutS?: number;
  private readonly maxDurationS?: number;

  private readonly client: IcosiaAPIClient;
  private sessionIdValue: string | null = null;
  private controller: IcosiaRealtimeController | null = null;
  private audioOutputValue: IcosiaAudioOutput | null = null;
  private previousAudioOutput: voice.AudioOutput | null = null;
  private agentSessionRef: voice.AgentSession | null = null;
  private roomRef: Room | null = null;
  private roomWasConnected = false;
  private roomDisconnected = false;
  private closeHandler: (() => void) | null = null;
  private participantDisconnectedHandler: ((participant: RemoteParticipant) => void) | null = null;
  private roomDisconnectedHandler: (() => void) | null = null;
  private roomConnectionStateHandler: (() => void) | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private readyInfoValue: SessionReadyInfo | null = null;
  private startAbortController: AbortController | null = null;
  private pendingCreatePromise: Promise<SessionInfo | null> | null = null;
  private readonly deletePromises = new Map<string, Promise<void>>();
  private closePromise: Promise<void> | null = null;
  private closeRequested = false;
  private started = false;
  private errorEmitted = false;
  private closed = false;

  constructor(options: AvatarSessionOptions = {}) {
    super();
    this.avatarId = options.avatarId;
    this.quality = options.quality ?? '720p';
    this.profile = options.profile ?? 'interactive_stream';
    this.idleMode = options.idleMode ?? 'silent_listen';
    this.aspectRatio = options.aspectRatio;
    this.scenePrompt = options.scenePrompt;
    this.avatarParticipantIdentity = options.avatarParticipantIdentity ?? DEFAULT_AVATAR_IDENTITY;
    this.avatarParticipantName = options.avatarParticipantName ?? DEFAULT_AVATAR_NAME;
    this.dataChannel = options.dataChannel ?? true;
    this.keepaliveIntervalMs = options.keepaliveIntervalMs ?? 20_000;
    this.idleTimeoutS = options.idleTimeoutS;
    this.maxDurationS = options.maxDurationS;

    this.client = new IcosiaAPIClient({
      apiKey: options.apiKey,
      baseUrl: options.baseUrl,
      fetch: options.fetch,
    });
  }

  override get avatarIdentity(): string {
    return this.avatarParticipantIdentity;
  }

  override get provider(): string {
    return 'icosia';
  }

  /** ICOSIA session ID once provisioned, otherwise `null`. */
  get sessionId(): string | null {
    return this.sessionIdValue;
  }

  /** Metadata emitted by `session.ready` once started, otherwise `null`. */
  get readyInfo(): SessionReadyInfo | null {
    return this.readyInfoValue;
  }

  /** Attached {@link IcosiaAudioOutput} sink once started, otherwise `null`. */
  get audioOutput(): IcosiaAudioOutput | null {
    return this.audioOutputValue;
  }

  override on(event: 'error', listener: (error: AvatarError) => void): this;
  override on(event: 'metrics_collected', listener: (metrics: metrics.AvatarMetrics) => void): this;
  override on(
    event: 'error' | 'metrics_collected',
    listener: ((error: AvatarError) => void) | ((metrics: metrics.AvatarMetrics) => void),
  ): this {
    return (super.on as (ev: string, fn: (...args: unknown[]) => void) => this)(
      event,
      listener as (...args: unknown[]) => void,
    );
  }

  override once(event: 'error', listener: (error: AvatarError) => void): this;
  override once(
    event: 'metrics_collected',
    listener: (metrics: metrics.AvatarMetrics) => void,
  ): this;
  override once(
    event: 'error' | 'metrics_collected',
    listener: ((error: AvatarError) => void) | ((metrics: metrics.AvatarMetrics) => void),
  ): this {
    return (super.once as (ev: string, fn: (...args: unknown[]) => void) => this)(
      event,
      listener as (...args: unknown[]) => void,
    );
  }

  override off(event: 'error', listener: (error: AvatarError) => void): this;
  override off(
    event: 'metrics_collected',
    listener: (metrics: metrics.AvatarMetrics) => void,
  ): this;
  override off(
    event: 'error' | 'metrics_collected',
    listener: ((error: AvatarError) => void) | ((metrics: metrics.AvatarMetrics) => void),
  ): this {
    return (super.off as (ev: string, fn: (...args: unknown[]) => void) => this)(
      event,
      listener as (...args: unknown[]) => void,
    );
  }

  /**
   * Starts the ICOSIA avatar, connects it directly to the LiveKit room via BYO
   * LiveKit output, and binds the agent session's audio output.
   */
  override async start(
    agentSession: voice.AgentSession,
    room: Room,
    options: StartOptions = {},
  ): Promise<SessionReadyInfo> {
    if (this.closeRequested || this.closed) {
      throw new IcosiaError('AvatarSession is already closed');
    }

    const lkUrl = (options.livekitUrl ?? process.env.LIVEKIT_URL ?? '').trim();
    const lkKey = (options.livekitApiKey ?? process.env.LIVEKIT_API_KEY ?? '').trim();
    const lkSecret = (options.livekitApiSecret ?? process.env.LIVEKIT_API_SECRET ?? '').trim();
    const jobCtx = getJobContext(false);

    if (!lkUrl || (!jobCtx && (!lkKey || !lkSecret))) {
      throw new IcosiaError(
        'LIVEKIT_URL, LIVEKIT_API_KEY, and LIVEKIT_API_SECRET are required to publish ' +
          'the ICOSIA avatar directly into your LiveKit room.',
      );
    }

    const roomName = room.name || jobCtx?.job.room?.name || '';
    if (!roomName) {
      throw new IcosiaError(
        'Room name is required; connect the room before starting AvatarSession.',
      );
    }

    const abortController = new AbortController();
    this.startAbortController = abortController;

    try {
      const lkToken = await this.buildLivekitPublisherToken({
        roomName,
        livekitApiKey: lkKey || undefined,
        livekitApiSecret: lkSecret || undefined,
      });

      if (this.closeRequested || this.closed || this.closePromise !== null) {
        throw new IcosiaError('AvatarSession closed while starting');
      }

      this.agentSessionRef = agentSession;
      const onClose = () => {
        this.closeRequested = true;
        this.startAbortController?.abort();
        if (!this.closed && this.closePromise === null) {
          void this.aclose().catch(() => undefined);
        }
      };
      this.closeHandler = onClose;
      agentSession.on(voice.AgentSessionEventTypes.Close, onClose);

      await super.start(agentSession, room);

      if (this.closeRequested || this.closed || this.closePromise !== null) {
        throw new IcosiaError('AvatarSession closed while starting');
      }

      let resolvedAvatarId = this.avatarId;
      if (!resolvedAvatarId) {
        const avatars = await this.client.listAvatars(abortController.signal);
        const readyAvatar = avatars.find((a) => a.status === 'ready' && typeof a.id === 'string');
        if (!readyAvatar?.id) {
          throw new IcosiaError('No ready avatars found on this ICOSIA account.');
        }
        resolvedAvatarId = readyAvatar.id;
      }

      if (this.closeRequested || this.closed || this.closePromise !== null) {
        throw new IcosiaError('AvatarSession closed while starting');
      }

      // Do not abort the in-flight createSession HTTP request on teardown so that if
      // ICOSIA allocates a session, teardown (or the late continuation) can DELETE it.
      // Pass retrySignal so no new retry attempts start once shutdown begins.
      const createPromise = this.client.createSession({
        quality: this.quality,
        waitS: 2,
        idleTimeoutS: this.idleTimeoutS,
        maxDurationS: this.maxDurationS,
        retrySignal: abortController.signal,
      });
      const trackedCreate = createPromise.then(
        (session) => {
          if (session.id && (this.closed || this.closeRequested)) {
            void this.deleteSessionOnce(session.id);
          }
          return session;
        },
        () => null,
      );
      this.pendingCreatePromise = trackedCreate;

      const created = await raceWithAbort(createPromise, abortController.signal);
      if (this.pendingCreatePromise === trackedCreate) {
        this.pendingCreatePromise = null;
      }
      this.sessionIdValue = created.id;

      if (this.closeRequested || this.closed) {
        throw new IcosiaError('AvatarSession closed while starting');
      }

      if (created.state === 'queued') {
        await this.client.waitForSessionSlot(created.id, {
          signal: abortController.signal,
        });
      }

      if (this.closeRequested || this.closed) {
        throw new IcosiaError('AvatarSession closed while starting');
      }

      const controller = new IcosiaRealtimeController(this.client, created.id, {
        onDisconnect: (err) => this.handleAvatarLost('websocket_disconnected', err),
      });
      this.controller = controller;
      const ready = await controller.startAvatar({
        avatarId: resolvedAvatarId,
        profile: this.profile,
        idleMode: this.idleMode,
        aspectRatio: this.aspectRatio,
        scenePrompt: this.scenePrompt,
        outputs: [
          {
            type: 'livekit',
            id: 'lk-room',
            url: lkUrl,
            token: lkToken,
            identity: this.avatarParticipantIdentity,
            data_channel: this.dataChannel,
          },
        ],
      });

      if (this.closeRequested || this.closed) {
        throw new IcosiaError('AvatarSession closed while starting');
      }

      this.readyInfoValue = ready;
      this.audioOutputValue = new IcosiaAudioOutput(controller);
      this.previousAudioOutput = agentSession.output.audio;
      agentSession.output.audio = this.audioOutputValue;
      this.started = true;
      this.attachRoomListeners(room);

      if (this.keepaliveIntervalMs > 0) {
        this.keepaliveTimer = setInterval(() => {
          const sid = this.sessionIdValue;
          if (!sid || this.closed) return;
          void this.client.keepaliveSession(sid).catch((err) => {
            const message = err instanceof Error ? err.message : String(err);
            log().warn(
              { sessionId: sid, error: redactSensitiveText(message) },
              'ICOSIA keepalive failed',
            );
          });
        }, this.keepaliveIntervalMs);
        this.keepaliveTimer.unref?.();
      }

      return ready;
    } catch (err) {
      await this.aclose().catch(() => undefined);
      throw err;
    } finally {
      this.startAbortController = null;
    }
  }

  /** Triggers a gesture preset, natural-language action, or product showcase. */
  async perform(options: PerformOptions = {}): Promise<CommandReceipt> {
    const ctrl = this.requireController();
    const ev: Record<string, unknown> = { event: 'intervene.perform' };
    if (options.presets && options.presets.length > 0) {
      ev.presets = options.presets;
    }
    if (options.text) {
      ev.text = options.text;
    }
    if (options.item) {
      ev.item = options.item;
    }
    if (options.holdWindows !== undefined) {
      ev.hold_windows = options.holdWindows;
    }
    if (options.endKeyframe) {
      ev.pin = { end: { keyframe: options.endKeyframe } };
    }
    if (options.when) {
      ev.when = options.when;
    }
    if (options.camera) {
      ev.camera = options.camera;
    }
    return ctrl.sendCommand(ev, { waitFor: 'accepted' });
  }

  /** Has the avatar hold up and showcase a registered product (`pr_...`). */
  async showcaseProduct(
    item: string,
    options: ShowcaseProductOptions = {},
  ): Promise<CommandReceipt> {
    return this.perform({
      item,
      text: options.text,
      holdWindows: options.holdWindows ?? 2,
    });
  }

  /** Updates the avatar's conversational listening or reaction state. */
  async setState(
    state: ConversationalState,
    options: SetStateOptions = {},
  ): Promise<CommandReceipt> {
    const ctrl = this.requireController();
    const ev: Record<string, unknown> = { event: 'intervene.state', state };
    if (options.intensity) {
      ev.intensity = options.intensity;
    }
    if (options.camera) {
      ev.camera = options.camera;
    }
    return ctrl.sendCommand(ev, { waitFor: 'accepted' });
  }

  /** Changes the idle anchor pose (`kf_...`) or held item (`pr_...`). */
  async setPose(options: SetPoseOptions = {}): Promise<CommandReceipt> {
    const ctrl = this.requireController();
    const state: Record<string, unknown> = {};
    if (options.keyframe) {
      state.keyframe = options.keyframe;
    }
    if (options.item) {
      state.item = options.item;
    }
    const ev: Record<string, unknown> = { event: 'anchor.set', state };
    if (options.camera) {
      ev.camera = options.camera;
    }
    return ctrl.sendCommand(ev, { waitFor: 'accepted' });
  }

  /** Resets the avatar back to its default idle anchor. */
  async resetAnchor(): Promise<CommandReceipt> {
    const ctrl = this.requireController();
    return ctrl.sendCommand({ event: 'anchor.reset' }, { waitFor: 'accepted' });
  }

  /** Interrupts active avatar speech immediately. */
  async interrupt(options: InterruptOptions = {}): Promise<CommandReceipt> {
    const ctrl = this.requireController();
    return ctrl.sendCommand(
      {
        event: 'intervene.interrupt',
        mode: options.mode ?? 'hard',
        fade_ms: options.fadeMs ?? 120,
      },
      { waitFor: 'accepted' },
    );
  }

  /** Closes the control WebSocket, restores audio output, and ends the ICOSIA session. */
  override async aclose(): Promise<void> {
    this.closeRequested = true;
    this.startAbortController?.abort();
    if (this.closePromise !== null) {
      return this.closePromise;
    }
    this.closePromise = this.closeImpl();
    return this.closePromise;
  }

  private async closeImpl(): Promise<void> {
    this.closed = true;
    this.detachRoomListeners();

    if (this.closeHandler !== null && this.agentSessionRef !== null) {
      try {
        this.agentSessionRef.off(voice.AgentSessionEventTypes.Close, this.closeHandler);
      } catch {
        // Ignore listener detachment errors.
      }
      this.closeHandler = null;
    }

    if (this.keepaliveTimer !== null) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }

    this.restoreAudioOutput();
    this.agentSessionRef = null;

    if (this.audioOutputValue !== null) {
      const audio = this.audioOutputValue;
      this.audioOutputValue = null;
      await audio.aclose().catch(() => undefined);
    }

    if (this.controller !== null) {
      const ctrl = this.controller;
      this.controller = null;
      await ctrl.aclose().catch(() => undefined);
    }

    if (this.pendingCreatePromise !== null && this.sessionIdValue === null) {
      const pendingCreate = this.pendingCreatePromise;
      this.pendingCreatePromise = null;
      const created = await awaitWithTimeout(pendingCreate, 10_000).catch(() => null);
      if (created?.id && this.sessionIdValue === null) {
        this.sessionIdValue = created.id;
      }
    } else {
      this.pendingCreatePromise = null;
    }

    if (this.sessionIdValue !== null) {
      const sid = this.sessionIdValue;
      this.sessionIdValue = null;
      await this.deleteSessionOnce(sid);
    }

    await this.client.aclose().catch(() => undefined);
    await super.aclose().catch(() => undefined);
  }

  private deleteSessionOnce(sessionId: string): Promise<void> {
    const existing = this.deletePromises.get(sessionId);
    if (existing !== undefined) {
      return existing;
    }
    const promise = this.client.endSession(sessionId).then(
      () => undefined,
      () => undefined,
    );
    this.deletePromises.set(sessionId, promise);
    return promise;
  }

  private attachRoomListeners(room: Room): void {
    this.roomRef = room;
    this.roomWasConnected = Boolean(room.isConnected);
    this.roomDisconnected = false;
    if (typeof room.on !== 'function') {
      return;
    }

    const onParticipantDisconnected = (participant: RemoteParticipant) => {
      this.onParticipantDisconnected(participant);
    };
    const onRoomDisconnected = () => {
      this.roomDisconnected = true;
    };
    const onConnectionStateChanged = () => {
      if (room.isConnected) {
        this.roomWasConnected = true;
      }
    };

    this.participantDisconnectedHandler = onParticipantDisconnected;
    this.roomDisconnectedHandler = onRoomDisconnected;
    this.roomConnectionStateHandler = onConnectionStateChanged;
    room.on(RoomEvent.ParticipantDisconnected, onParticipantDisconnected);
    room.on(RoomEvent.Disconnected, onRoomDisconnected);
    room.on(RoomEvent.ConnectionStateChanged, onConnectionStateChanged);
  }

  private detachRoomListeners(): void {
    const room = this.roomRef;
    this.roomRef = null;
    if (room !== null && typeof room.off === 'function') {
      if (this.participantDisconnectedHandler !== null) {
        try {
          room.off(RoomEvent.ParticipantDisconnected, this.participantDisconnectedHandler);
        } catch {
          // Ignore listener detachment errors.
        }
      }
      if (this.roomDisconnectedHandler !== null) {
        try {
          room.off(RoomEvent.Disconnected, this.roomDisconnectedHandler);
        } catch {
          // Ignore listener detachment errors.
        }
      }
      if (this.roomConnectionStateHandler !== null) {
        try {
          room.off(RoomEvent.ConnectionStateChanged, this.roomConnectionStateHandler);
        } catch {
          // Ignore listener detachment errors.
        }
      }
    }
    this.participantDisconnectedHandler = null;
    this.roomDisconnectedHandler = null;
    this.roomConnectionStateHandler = null;
  }

  private onParticipantDisconnected(participant: RemoteParticipant): void {
    if (participant?.identity !== this.avatarParticipantIdentity) {
      return;
    }
    if (this.roomDisconnected) {
      return;
    }
    if (this.roomWasConnected && this.roomRef !== null && !this.roomRef.isConnected) {
      return;
    }
    const remoteParticipants = this.roomRef?.remoteParticipants;
    if (remoteParticipants instanceof Map) {
      const current = remoteParticipants.get(participant.identity);
      if (current !== undefined && current !== participant) {
        return;
      }
    }
    this.handleAvatarLost(
      'participant_disconnected',
      new IcosiaError(
        `ICOSIA avatar participant '${participant.identity}' left the room unexpectedly`,
      ),
    );
  }

  private handleAvatarLost(reason: AvatarErrorReason, error: IcosiaError): void {
    if (!this.started || this.closeRequested || this.closed || this.errorEmitted) {
      return;
    }
    this.errorEmitted = true;
    this.closeRequested = true;

    const agentSession = this.agentSessionRef;
    this.detachRoomListeners();
    const fallbackRestored = this.restoreAudioOutput();

    log().warn(
      {
        reason,
        fallbackRestored,
        error: redactSensitiveText(error.message),
      },
      fallbackRestored
        ? 'ICOSIA avatar lost; fell back to previous audio output'
        : 'ICOSIA avatar lost; detached avatar audio output',
    );

    // Start teardown before emitting error events so audio.aclose() marks the
    // sink closed synchronously (enabling wrapped fallback delegation right
    // away) and remote session cleanup runs even if an error listener throws.
    void this.aclose().catch(() => undefined);

    const now = Date.now();
    const avatarError: AvatarError = {
      type: 'avatar_error',
      timestamp: now,
      label: '@livekit/agents-plugin-icosia.AvatarSession',
      error,
      recoverable: fallbackRestored,
      reason,
    };

    const emitter = this as unknown as EventEmitter;
    if (emitter.listenerCount('error') > 0) {
      try {
        emitter.emit('error', avatarError);
      } catch (err) {
        log().error({ err }, 'error in ICOSIA AvatarSession error listener');
      }
    }

    if (
      agentSession !== null &&
      typeof agentSession.listenerCount === 'function' &&
      agentSession.listenerCount(voice.AgentSessionEventTypes.Error) > 0
    ) {
      try {
        agentSession.emit(voice.AgentSessionEventTypes.Error, {
          type: 'error',
          error: avatarError,
          source: this,
          createdAt: now,
        } as unknown as voice.ErrorEvent);
      } catch (err) {
        log().error({ err }, 'error in AgentSession error listener');
      }
    }
  }

  private restoreAudioOutput(): boolean {
    const output = this.agentSessionRef?.output;
    const audio = this.audioOutputValue;
    const prev = this.previousAudioOutput;
    this.previousAudioOutput = null;
    if (!output || !audio) {
      return false;
    }
    if (output.audio === audio) {
      output.audio = prev;
      return prev !== null;
    }
    if (prev !== null && isAudioOutputInChain(output.audio, audio)) {
      audio._attachFallbackOutput(prev);
      return true;
    }
    return false;
  }

  private requireController(): IcosiaRealtimeController {
    if (this.controller === null) {
      throw new IcosiaError('AvatarSession is not started. Call await avatar.start(...) first.');
    }
    return this.controller;
  }

  private async buildLivekitPublisherToken(params: {
    roomName: string;
    livekitApiKey?: string;
    livekitApiSecret?: string;
  }): Promise<string> {
    const jobCtx = getJobContext(false);
    if (jobCtx) {
      return jobCtx.createParticipantToken({
        identity: this.avatarParticipantIdentity,
        name: this.avatarParticipantName,
        kind: 'agent',
        grant: {
          roomJoin: true,
          room: params.roomName,
          canPublish: true,
          canPublishData: true,
          canSubscribe: false,
        },
        apiKey: params.livekitApiKey,
        apiSecret: params.livekitApiSecret,
      });
    }

    const token = new AccessToken(params.livekitApiKey, params.livekitApiSecret, {
      identity: this.avatarParticipantIdentity,
      name: this.avatarParticipantName,
    });
    token.kind = 'agent';
    token.addGrant({
      roomJoin: true,
      room: params.roomName,
      canPublish: true,
      canPublishData: true,
      canSubscribe: false,
    } as VideoGrant);
    return token.toJwt();
  }
}

function awaitWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new IcosiaError(`Timed out waiting for clip completion after ${timeoutMs}ms`)),
        timeoutMs,
      );
    }),
  ]).finally(() => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  });
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new IcosiaError('AvatarSession closed while starting'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new IcosiaError('AvatarSession closed while starting'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function isAudioOutputInChain(
  head: voice.AudioOutput | null | undefined,
  target: voice.AudioOutput,
): boolean {
  const visited = new Set<object>();
  let current: unknown = head;
  while (current !== null && current !== undefined && typeof current === 'object') {
    if (current === target) {
      return true;
    }
    if (visited.has(current)) {
      return false;
    }
    visited.add(current);
    const record = current as { nextInChain?: unknown; nextInChainAudio?: unknown };
    current = record.nextInChain ?? record.nextInChainAudio ?? null;
  }
  return false;
}
