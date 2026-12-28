// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  getJobContext,
  type metrics,
  voice,
  waitForParticipant,
  waitForTrackPublication,
} from '@livekit/agents';
import {
  AudioFrame,
  AudioResampler,
  type RemoteParticipant,
  type RemoteTrackPublication,
  type Room,
  RoomEvent,
  TrackKind,
} from '@livekit/rtc-node';
import type { VideoGrant } from 'livekit-server-sdk';
import { AccessToken } from 'livekit-server-sdk';
import type { EventEmitter } from 'node:events';
import { IcosiaAPIClient } from './api.js';
import { Pcm24kMonoResampler, downmixInt16ToMono } from './audio.js';
import {
  type AvatarError,
  type AvatarErrorReason,
  IcosiaCommandError,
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
  /** Additional headroom in milliseconds added on top of estimated remaining playout duration when awaiting `command.done` after `flush()`. Defaults to `30000`. */
  clipDoneTimeoutMs?: number;
}

type ReconnectWaitOutcome = 'reconnected' | 'fallback' | 'interrupted' | 'closed';
type TailDrainOutcome = 'drained' | 'interrupted' | 'closed';
type PermanentDrainOutcome = 'drained' | 'participant_disconnected' | 'interrupted' | 'closed';
type FallbackWaitOutcome = 'ready' | 'reconnected' | 'interrupted' | 'closed';
type ClipEndReason = 'completed' | 'external_cancel' | 'failed';

const MIN_RECONNECT_FALLBACK_GRACE_MS = 1_000;
const DEFAULT_ON_AIR_DELAY_MS = 5_000;
const MAX_ON_AIR_DELAY_MS = 30_000;
const RECENT_ON_AIR_DELAY_WINDOW = 5;
const PLAYOUT_END_MARGIN_MS = 500;
// ICOSIA renders speech in ~3 s windows; when audio arrives near real-time before
// drive.speech.audio.end, inter-window pauses can delay actual playout end by up to
// roughly one window beyond (on_air + sent duration). Applied only to unflushed clips
// whose audio.end was not delivered before disconnect.
const UNFLUSHED_WINDOW_MARGIN_MS = 3_000;
const DEFAULT_CLIP_DONE_HEADROOM_MS = 30_000;
const DEFAULT_MAX_OFFLINE_WAIT_MS = 10 * 60_000;
const DEFAULT_JOIN_TIMEOUT_MS = 15_000;

interface PriorClipSegment {
  startAtMs: number;
  durationS: number;
}

interface ActiveClip {
  clipId: string;
  clipOpenedAtMs: number;
  acceptedAtMs: number | null;
  minStartAtMs: number;
  onAirAtMs: number | null;
  segmentStartedEmitted: boolean;
  estimatedStartTimer: ReturnType<typeof setTimeout> | null;
  clip: OpenAudioClipResult;
  connectionGeneration: number;
  clipBytesSent: number;
  priorClips: PriorClipSegment[];
  priorBytesSent: number;
  endSent: boolean;
  flushed: boolean;
  finished: boolean;
  captureFailed: boolean;
  speech: voice.SpeechHandle | null;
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
  private maxOfflineWaitMs = DEFAULT_MAX_OFFLINE_WAIT_MS;
  private readonly resampler: Pcm24kMonoResampler;
  private readonly fallbackAdapter = new FallbackAudioAdapter();
  private activeClip: ActiveClip | null = null;
  private discardUntilFlush = false;
  private closed = false;
  private fallbackCapturing = false;
  private fallbackFlushTask: Promise<void> | null = null;
  private fallbackFlushGeneration = 0;
  private waitingForFlushCount = 0;
  private fallbackOutput: voice.AudioOutput | null = null;
  private fallbackListeners: {
    started: (ev: voice.PlaybackStartedEvent) => void;
    finished: (ev: voice.PlaybackFinishedEvent) => void;
    progressed: (ev: voice.PlaybackProgressedEvent) => void;
  } | null = null;
  private tempFallbackActive = false;
  private pendingReturnToAvatar = false;
  private reconnecting = false;
  private permanentDrainActive = false;
  private permanentDrainAborted = false;
  private permanentDrainTimer: ReturnType<typeof setTimeout> | null = null;
  private permanentDrainCallback: ((outcome: PermanentDrainOutcome) => void) | null = null;
  private sessionClosing = false;
  private tempFallbackLoggedForCycle = false;
  private reconnectWaitDeadlineMs: number | null = null;
  private reconnectWaiter: {
    resolve: (outcome: ReconnectWaitOutcome) => void;
    timer: ReturnType<typeof setTimeout> | null;
  } | null = null;
  private tailDrainWaiter: {
    resolve: (outcome: TailDrainOutcome) => void;
    timer: ReturnType<typeof setTimeout> | null;
  } | null = null;
  private fallbackWaiter: {
    resolve: (outcome: FallbackWaitOutcome) => void;
  } | null = null;
  private readonly recentOpenToOnAirDelaysMs: number[] = [];
  private readonly recentAcceptedToOnAirDelaysMs: number[] = [];
  private lastServerAudioEndAtMs = 0;
  private pendingInterruptUntilMs: number | null = null;
  private pendingInterruptTask: Promise<void> | null = null;
  private suppressNextFallbackStarted = false;
  private fallbackContinuationPriorDurationS = 0;
  private fallbackHooks: {
    canFallback: () => boolean;
    acquireFallback: () => voice.AudioOutput | null;
    getCurrentSpeech?: () => voice.SpeechHandle | null;
  } | null = null;
  private directHandoffCallback: (() => void) | null = null;
  private readonly bgTasks = new Set<Promise<void>>();

  constructor(controller: IcosiaRealtimeController, options: IcosiaAudioOutputOptions = {}) {
    super(ICOSIA_SAMPLE_RATE, undefined, { pause: false });
    this.controller = controller;
    this.interruptFadeMs = options.interruptFadeMs ?? 120;
    const rawChunk = options.chunkBytes ?? 4_800;
    this.chunkBytes = Math.max(2, rawChunk - (rawChunk % 2));
    this.clipDoneTimeoutMs = options.clipDoneTimeoutMs ?? DEFAULT_CLIP_DONE_HEADROOM_MS;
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
    this.fallbackFlushGeneration++;
    this.fallbackAdapter.reset();
    this.unbindFallbackListeners();
    if (this.fallbackOutput !== null) {
      this.fallbackOutput.onDetached();
    }
    this.fallbackOutput = fallback;
    this.bindFallbackListeners();
    fallback.onAttached();
  }

  /** @internal */
  _setFallbackHooks(hooks: {
    canFallback: () => boolean;
    acquireFallback: () => voice.AudioOutput | null;
    getCurrentSpeech?: () => voice.SpeechHandle | null;
  }): void {
    this.fallbackHooks = hooks;
  }

  /** @internal */
  get _hasActiveFallbackSegment(): boolean {
    return (
      (this.fallbackOutput !== null &&
        (this.fallbackCapturing ||
          this.fallbackFlushTask !== null ||
          this.fallbackWaiter !== null ||
          this.pendingPlayoutSegments > 0 ||
          this.fallbackOutput.pendingPlayoutSegments > 0)) ||
      this.waitingForFlushCount > 0
    );
  }

  /** @internal */
  _isDelegatingTo(target: voice.AudioOutput): boolean {
    return this.fallbackOutput === target;
  }

  /** @internal */
  _releaseFallbackForDirectSwap(): void {
    this.fallbackFlushGeneration++;
    this.fallbackAdapter.reset();
    this.unbindFallbackListeners();
    this.fallbackOutput = null;
    this.tempFallbackActive = false;
    this.pendingReturnToAvatar = false;
    this.fallbackCapturing = false;
    this.directHandoffCallback = null;
  }

  /** @internal */
  _scheduleDirectHandoff(cb: () => void): void {
    this.directHandoffCallback = cb;
    this.maybeRunDirectHandoff();
  }

  /** @internal */
  _onSessionClosing(): void {
    this.sessionClosing = true;
    this.permanentDrainAborted = true;
    this.permanentDrainActive = false;
    this.permanentDrainCallback = null;
    this.clearPermanentDrainTimer();
    if (this.activeClip !== null) {
      this.clearEstimatedStartTimer(this.activeClip);
    }
    this.wakeReconnectWait('closed');
    this.wakeTailDrainWait('closed');
    this.wakeFallbackWait('closed');
  }

  /** @internal */
  _getActivePlayoutRemainingMs(): number {
    if (
      this.closed ||
      this.sessionClosing ||
      this.activeClip === null ||
      this.activeClip.finished ||
      this.activeClip.clipBytesSent <= 0
    ) {
      return 0;
    }
    return this.computeOfflineWaitMs(this.activeClip);
  }

  /** @internal */
  _beginPermanentDisconnectDrain(
    onComplete: (
      outcome: 'drained' | 'participant_disconnected' | 'interrupted' | 'closed',
    ) => void,
  ): boolean {
    const clip = this.activeClip;
    if (
      this.closed ||
      this.sessionClosing ||
      clip === null ||
      clip.finished ||
      clip.clipBytesSent <= 0
    ) {
      return false;
    }
    const remainingMs = this.computeOfflineWaitMs(clip);
    if (remainingMs <= 0) {
      return false;
    }

    this.permanentDrainActive = true;
    this.permanentDrainAborted = false;
    this.permanentDrainCallback = onComplete;
    this.reconnecting = false;
    this.scheduleEstimatedStartIfNeeded(clip);

    if (!clip.flushed) {
      this.reconnectWaitDeadlineMs = Date.now() + remainingMs;
      if (this.reconnectWaiter !== null && this.reconnectWaiter.timer !== null) {
        clearTimeout(this.reconnectWaiter.timer);
        this.reconnectWaiter.timer = null;
      }
      this.clearPermanentDrainTimer();
      const timer = setTimeout(() => {
        if (this.permanentDrainTimer === timer) {
          this.permanentDrainTimer = null;
        }
        this.finishPermanentDrain('drained');
      }, remainingMs);
      timer.unref?.();
      this.permanentDrainTimer = timer;
    }
    return true;
  }

  /** @internal */
  _abortPermanentDisconnectDrain(outcome: 'participant_disconnected' | 'closed'): void {
    if (!this.permanentDrainActive) {
      return;
    }
    this.permanentDrainAborted = true;
    this.clearPermanentDrainTimer();

    const clip = this.activeClip;
    if (outcome === 'participant_disconnected' && clip !== null && !clip.finished) {
      if (!clip.flushed) {
        this.handoffOrCompleteActiveClip(clip);
        this.notifyPermanentDrainDone('participant_disconnected');
        return;
      }
      this.wakeTailDrainWait('interrupted');
      if (!clip.finished) {
        this.recordClipAudioEnd(clip);
        this.completeClip(clip, this.estimatedPlayedS(clip), 'failed');
      }
      this.notifyPermanentDrainDone('participant_disconnected');
      return;
    }

    this.wakeReconnectWait('closed');
    this.wakeTailDrainWait('closed');
    this.notifyPermanentDrainDone(outcome);
  }

  /** @internal */
  _onReconnecting(): void {
    if (this.closed || this.sessionClosing || this.permanentDrainActive) {
      return;
    }
    this.reconnecting = true;
    this.pendingReturnToAvatar = false;

    if (this.tempFallbackActive) {
      return;
    }

    this.tempFallbackLoggedForCycle = false;

    if (this.activeClip !== null && !this.activeClip.finished && !this.activeClip.flushed) {
      this.scheduleEstimatedStartIfNeeded(this.activeClip);
      const remainingMs = this.computeOfflineWaitMs(this.activeClip);
      const waitMs = Math.min(
        this.maxOfflineWaitMs,
        Math.max(MIN_RECONNECT_FALLBACK_GRACE_MS, remainingMs),
      );
      this.reconnectWaitDeadlineMs = Date.now() + waitMs;
      return;
    }

    if (this.activeClip !== null && !this.activeClip.finished && this.activeClip.flushed) {
      this.scheduleEstimatedStartIfNeeded(this.activeClip);
      return;
    }

    this.reconnectWaitDeadlineMs = null;
    if (this.activeClip === null || this.activeClip.finished) {
      this.activateTemporaryFallback();
    }
  }

  /** @internal */
  _onReconnected(): void {
    this.reconnecting = false;
    this.reconnectWaitDeadlineMs = null;
    this.tempFallbackLoggedForCycle = false;
    this.wakeReconnectWait('reconnected');
    this.wakeFallbackWait('reconnected');
    void this.flushPendingInterrupt();

    if (this.closed || !this.tempFallbackActive) {
      return;
    }

    this.pendingReturnToAvatar = true;
    this.maybeReturnToAvatar();
  }

  private bindFallbackListeners(): void {
    if (this.fallbackOutput === null || this.fallbackListeners !== null) {
      return;
    }
    const started = (ev: voice.PlaybackStartedEvent) => {
      if (this.suppressNextFallbackStarted) {
        this.suppressNextFallbackStarted = false;
        return;
      }
      this.onPlaybackStarted(ev.createdAt);
    };
    const finished = (ev: voice.PlaybackFinishedEvent) => {
      const priorS = this.fallbackContinuationPriorDurationS;
      this.fallbackContinuationPriorDurationS = 0;
      this.suppressNextFallbackStarted = false;
      this.finishSegment(
        priorS > 0 ? { ...ev, playbackPosition: ev.playbackPosition + priorS } : ev,
      );
      this.maybeReturnToAvatar();
      this.maybeRunDirectHandoff();
    };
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
    this.discardUntilFlush = false;
    if (this.fallbackOutput !== null) {
      this.bindFallbackListeners();
      this.fallbackOutput.onAttached();
    }
    super.onAttached();
  }

  override onDetached(): void {
    this.discardUntilFlush = false;
    if (this.fallbackOutput !== null) {
      this.fallbackOutput.onDetached();
    }
    super.onDetached();
  }

  override pause(): void {
    if ((this.closed || this.tempFallbackActive) && this.fallbackOutput !== null) {
      this.fallbackOutput.pause();
      return;
    }
    super.pause();
  }

  override resume(): void {
    if ((this.closed || this.tempFallbackActive) && this.fallbackOutput !== null) {
      this.fallbackOutput.resume();
      return;
    }
    super.resume();
  }

  override async captureFrame(frame: AudioFrame): Promise<void> {
    while (this.fallbackFlushTask !== null) {
      await this.fallbackFlushTask;
    }

    if (
      !this.closed &&
      this.activeClip !== null &&
      this.activeClip.flushed &&
      !this.activeClip.finished &&
      this.activeClip.finishTask !== undefined
    ) {
      this.waitingForFlushCount++;
      try {
        await this.activeClip.finishTask;
      } finally {
        this.waitingForFlushCount--;
      }
    }

    // If reconnected while a flushed room-audio reply is still draining, wait for it
    // to finish before starting the next reply so we switch back cleanly without overlap.
    if (
      !this.closed &&
      this.tempFallbackActive &&
      this.pendingReturnToAvatar &&
      !this.fallbackCapturing &&
      this.pendingPlayoutSegments > 0
    ) {
      await this.waitForPlayout();
    }

    if (this.discardUntilFlush) {
      return;
    }

    if (this.closed) {
      await this.captureClosedFrame(frame);
      return;
    }

    if (this.tempFallbackActive && this.fallbackOutput !== null) {
      const handled = await this.captureTemporaryFallbackFrame(frame);
      if (handled) {
        return;
      }
    }

    if (this.discardUntilFlush) {
      return;
    }

    if (this.closed) {
      await this.captureClosedFrame(frame);
      return;
    }

    if (this.activeClip === null) {
      if (this.reconnecting && this.activateTemporaryFallback()) {
        const handled = await this.captureTemporaryFallbackFrame(frame);
        if (handled) {
          return;
        }
        if (this.closed) {
          await this.captureClosedFrame(frame);
          return;
        }
      }
      await this.flushPendingInterrupt();
      if (this.closed) {
        await this.captureClosedFrame(frame);
        return;
      }
      if (this.tempFallbackActive && this.fallbackOutput !== null) {
        const handled = await this.captureTemporaryFallbackFrame(frame);
        if (handled) {
          return;
        }
        if (this.closed) {
          await this.captureClosedFrame(frame);
          return;
        }
      }
      this.resampler.reset();
      const gen = this.controller._connectionGeneration;
      const openedAtMs = Date.now();
      let targetClip: ActiveClip | null = null;
      let boundClipId: string | null = null;
      const earlyAccepted: number[] = [];
      const earlyOnAir: { ev: Record<string, unknown>; atMs: number }[] = [];
      const clip = await this.controller.openAudioClip({
        when: 'now',
        waitForDone: true,
        onAccepted: () => {
          const atMs = Date.now();
          if (targetClip === null || boundClipId === null) {
            earlyAccepted.push(atMs);
            return;
          }
          this.handleClipAccepted(targetClip, boundClipId, atMs);
        },
        onOnAir: (ev) => {
          const atMs = Date.now();
          if (targetClip === null || boundClipId === null) {
            earlyOnAir.push({ ev, atMs });
            return;
          }
          this.handleClipOnAir(targetClip, boundClipId, ev, atMs);
        },
      });
      if (this.closed) {
        clip.cancel('Audio output closed');
        await this.captureClosedFrame(frame);
        return;
      }
      if (this.controller._connectionGeneration !== gen) {
        clip.cancel('Control WebSocket disconnected while opening audio clip');
        throw new IcosiaError('Control WebSocket disconnected while opening audio clip');
      }
      await super.captureFrame(frame);
      const seg: ActiveClip = {
        clipId: clip.clipId,
        clipOpenedAtMs: openedAtMs,
        acceptedAtMs: null,
        minStartAtMs: 0,
        onAirAtMs: null,
        segmentStartedEmitted: false,
        estimatedStartTimer: null,
        clip,
        connectionGeneration: gen,
        clipBytesSent: 0,
        priorClips: [],
        priorBytesSent: 0,
        endSent: false,
        flushed: false,
        finished: false,
        captureFailed: false,
        speech: this.fallbackHooks?.getCurrentSpeech?.() ?? null,
      };
      this.activeClip = seg;
      targetClip = seg;
      boundClipId = clip.clipId;
      for (const acceptedAtMs of earlyAccepted) {
        this.handleClipAccepted(seg, boundClipId, acceptedAtMs);
      }
      for (const pending of earlyOnAir) {
        this.handleClipOnAir(seg, boundClipId, pending.ev, pending.atMs);
      }
    } else if (this.isClipInvalidated(this.activeClip)) {
      const seg = this.activeClip;

      if (
        (this.reconnecting || this.permanentDrainActive) &&
        !this.controller.isConnected &&
        this.canUseTemporaryFallback()
      ) {
        const outcome = await this.waitForReconnectOrGrace();
        if (outcome === 'interrupted' || outcome === 'closed' || this.sessionClosing) {
          return;
        }
        if (outcome === 'fallback' || !this.controller.isConnected) {
          if (seg.finished && this.fallbackOutput !== null) {
            await this.captureFallbackFrame(frame);
            return;
          }
          if (this.closed || seg.finished || this.activeClip !== seg) {
            return;
          }
          if (this.activateTemporaryFallback()) {
            this.handoffActiveClipToFallback(seg);
            await this.captureFallbackFrame(frame);
            return;
          }
        }
      }

      await this.flushPendingInterrupt();
      if (this.closed || seg.finished || this.activeClip !== seg) {
        return;
      }
      this.resampler.reset();
      const gen = this.controller._connectionGeneration;
      const reopenedAtMs = Date.now();
      let boundClipId: string | null = null;
      const earlyAccepted: number[] = [];
      const earlyOnAir: { ev: Record<string, unknown>; atMs: number }[] = [];
      let newClip: OpenAudioClipResult;
      try {
        newClip = await this.controller.openAudioClip({
          when: 'queue',
          waitForDone: true,
          onAccepted: () => {
            const atMs = Date.now();
            if (boundClipId === null) {
              earlyAccepted.push(atMs);
              return;
            }
            this.handleClipAccepted(seg, boundClipId, atMs);
          },
          onOnAir: (ev) => {
            const atMs = Date.now();
            if (boundClipId === null) {
              earlyOnAir.push({ ev, atMs });
              return;
            }
            this.handleClipOnAir(seg, boundClipId, ev, atMs);
          },
        });
      } catch (err) {
        seg.captureFailed = true;
        throw err;
      }
      if (this.closed || seg.finished || this.activeClip !== seg) {
        newClip.cancel('Audio output closed');
        return;
      }
      if (this.controller._connectionGeneration !== gen) {
        newClip.cancel('Control WebSocket disconnected while reopening audio clip');
        seg.captureFailed = true;
        throw new IcosiaError('Control WebSocket disconnected while reopening audio clip');
      }
      const prevStartAtMs = this.estimatedClipStartAtMs(seg);
      const prevEndAtMs = this.estimatedClipEndAtMs(seg);
      this.recordClipAudioEnd(seg);
      seg.clip.cancel('Superseded after reconnect');
      if (seg.clipBytesSent > 0) {
        seg.priorClips.push({
          startAtMs: prevStartAtMs,
          durationS: this.clipDurationS(seg.clipBytesSent),
        });
        seg.priorBytesSent += seg.clipBytesSent;
        seg.minStartAtMs = Math.max(seg.minStartAtMs, prevEndAtMs);
      }
      seg.clipId = newClip.clipId;
      seg.clip = newClip;
      seg.connectionGeneration = gen;
      seg.clipOpenedAtMs = reopenedAtMs;
      seg.acceptedAtMs = null;
      seg.onAirAtMs = null;
      seg.clipBytesSent = 0;
      seg.endSent = false;
      boundClipId = newClip.clipId;
      for (const acceptedAtMs of earlyAccepted) {
        this.handleClipAccepted(seg, boundClipId, acceptedAtMs);
      }
      for (const pending of earlyOnAir) {
        this.handleClipOnAir(seg, boundClipId, pending.ev, pending.atMs);
      }
      await super.captureFrame(frame);
    } else {
      await super.captureFrame(frame);
    }

    const pcm = this.resampler.push(frame);
    if (pcm.byteLength > 0 && this.activeClip !== null && !this.closed) {
      await this.sendChunked(this.activeClip, pcm);
    }
  }

  private async captureTemporaryFallbackFrame(frame: AudioFrame): Promise<boolean> {
    while (this.tempFallbackActive && !this.closed && this.fallbackOutput !== null) {
      if (this.pendingReturnToAvatar) {
        this.maybeReturnToAvatar();
        if (!this.tempFallbackActive) {
          return false;
        }
      }
      if (!this.fallbackCapturing) {
        const unsubscribedLeaf = findUnsubscribedFallbackLeaf(this.fallbackOutput);
        if (unsubscribedLeaf !== null) {
          const outcome = await this.waitForFallbackSubscription(unsubscribedLeaf);
          if (outcome === 'interrupted' || outcome === 'closed' || this.sessionClosing) {
            return true;
          }
          if (outcome === 'reconnected') {
            if (!this.closed && !this.sessionClosing && this.controller.isConnected) {
              this.detachTemporaryFallbackForAvatar();
              return false;
            }
            continue;
          }
          continue;
        }
      }
      await this.captureFallbackFrame(frame);
      return true;
    }
    if (this.closed) {
      await this.captureClosedFrame(frame);
      return true;
    }
    return false;
  }

  private async captureFallbackFrame(frame: AudioFrame): Promise<void> {
    const fallback = this.fallbackOutput;
    if (fallback === null) {
      await super.captureFrame(frame);
      return;
    }
    this.fallbackCapturing = true;
    await super.captureFrame(frame);
    const targetChannels = resolveFallbackNumChannels(fallback);
    try {
      const adaptedFrames = this.fallbackAdapter.push(frame, fallback.sampleRate, targetChannels);
      for (const adapted of adaptedFrames) {
        if (this.fallbackOutput !== fallback) {
          return;
        }
        await fallback.captureFrame(adapted);
      }
    } catch (err) {
      this.fallbackAdapter.reset();
      throw err;
    }
  }

  private async captureClosedFrame(frame: AudioFrame): Promise<void> {
    if (this.fallbackOutput !== null) {
      await this.captureFallbackFrame(frame);
      return;
    }
    await super.captureFrame(frame);
    if (!this.sessionClosing) {
      this.interruptSpeech(this.fallbackHooks?.getCurrentSpeech?.() ?? null);
    }
  }

  override flush(): void {
    if (this.discardUntilFlush) {
      this.discardUntilFlush = false;
      super.flush();
      return;
    }
    if ((this.closed || this.tempFallbackActive) && this.fallbackOutput !== null) {
      super.flush();
      const fallback = this.fallbackOutput;
      if (this.fallbackCapturing) {
        this.fallbackCapturing = false;
        let tailFrames: AudioFrame[] = [];
        try {
          tailFrames = this.fallbackAdapter.flush();
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          log().debug(
            { error: redactSensitiveText(message) },
            'ICOSIA fallback resampler flush error',
          );
        }
        if (tailFrames.length === 0) {
          fallback.flush();
        } else {
          const flushGen = ++this.fallbackFlushGeneration;
          const task = this.spawn(async () => {
            let fallbackFlushed = false;
            try {
              for (const tailFrame of tailFrames) {
                if (this.fallbackFlushGeneration !== flushGen || this.fallbackOutput !== fallback) {
                  return;
                }
                await fallback.captureFrame(tailFrame);
              }
              if (this.fallbackFlushGeneration !== flushGen || this.fallbackOutput !== fallback) {
                return;
              }
              fallbackFlushed = true;
              fallback.flush();
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              log().debug(
                { error: redactSensitiveText(message) },
                'ICOSIA fallback resampler tail flush error',
              );
              if (
                !fallbackFlushed &&
                this.fallbackFlushGeneration === flushGen &&
                this.fallbackOutput === fallback
              ) {
                try {
                  fallbackFlushed = true;
                  fallback.flush();
                } catch (flushErr) {
                  const flushMessage =
                    flushErr instanceof Error ? flushErr.message : String(flushErr);
                  log().debug(
                    { error: redactSensitiveText(flushMessage) },
                    'ICOSIA fallback flush error after tail capture failure',
                  );
                  try {
                    fallback.clearBuffer();
                  } catch {
                    // Ignore fallback clearBuffer errors during tail error recovery.
                  }
                }
              }
            } finally {
              if (this.fallbackFlushTask === task) {
                this.fallbackFlushTask = null;
              }
              if (this.fallbackOutput === fallback) {
                if (this.pendingPlayoutSegments > fallback.pendingPlayoutSegments) {
                  this.reconcileFallbackSegments(fallback);
                } else {
                  this.maybeReturnToAvatar();
                  this.maybeRunDirectHandoff();
                }
              } else {
                this.maybeReturnToAvatar();
                this.maybeRunDirectHandoff();
              }
            }
          });
          this.fallbackFlushTask = task;
          return;
        }
      }
      if (this.fallbackFlushTask !== null) {
        return;
      }
      if (this.pendingPlayoutSegments > fallback.pendingPlayoutSegments) {
        queueMicrotask(() => this.reconcileFallbackSegments(fallback));
      } else {
        this.maybeReturnToAvatar();
        this.maybeRunDirectHandoff();
      }
      return;
    }

    if (this.activeClip === null && this.pendingPlayoutSegments > 0) {
      super.flush();
      queueMicrotask(() => this.finishClosedSegments());
      return;
    }

    const clip = this.activeClip;
    if (clip === null || clip.flushed) {
      return;
    }
    super.flush();
    clip.flushed = true;
    if (this.isClipInvalidated(clip)) {
      this.resampler.reset();
      clip.finishTask = this.spawn(async () => {
        await Promise.resolve();
        await this.drainAndCompleteInvalidatedClip(clip);
      });
      return;
    }
    const tail = this.resampler.flush();
    clip.finishTask = this.spawn(() => this.finishClip(clip, tail));
  }

  override clearBuffer(): void {
    this.discardUntilFlush = false;
    this.wakeReconnectWait('interrupted');
    this.wakeTailDrainWait('interrupted');
    this.wakeFallbackWait('interrupted');
    this.fallbackFlushGeneration++;
    this.fallbackAdapter.reset();

    if ((this.closed || this.tempFallbackActive) && this.fallbackOutput !== null) {
      super.flush();
      const fallback = this.fallbackOutput;
      if (
        this.fallbackCapturing ||
        this.fallbackFlushTask !== null ||
        fallback.pendingPlayoutSegments > 0
      ) {
        this.fallbackCapturing = false;
        fallback.clearBuffer();
      }
      this.reconcileFallbackSegments(fallback);
      if (!this.closed && this.lastServerAudioEndAtMs > Date.now()) {
        if (this.controller.isConnected) {
          this.spawn(() => this.sendInterrupt());
        } else {
          this.recordUndeliveredInterrupt();
        }
      }
      return;
    }

    if (this.activeClip === null && this.pendingPlayoutSegments > 0) {
      super.flush();
      this.finishClosedSegments();
      return;
    }

    const clip = this.activeClip;
    this.resampler.reset();
    const hadActiveClip = clip !== null && !clip.finished;

    if (hadActiveClip) {
      this.recordClipAudioEnd(clip);
      const played = this.estimatedPlayedS(clip);
      clip.clip.cancel('Audio clip interrupted');
      this.completeClip(clip, played, 'external_cancel', false);
    }

    if (!this.closed && (hadActiveClip || this.lastServerAudioEndAtMs > Date.now())) {
      if (this.controller.isConnected) {
        this.spawn(() => this.sendInterrupt());
      } else {
        this.recordUndeliveredInterrupt();
      }
    }
  }

  async aclose(): Promise<void> {
    this.closed = true;
    this.reconnecting = false;
    this.permanentDrainAborted = true;
    this.permanentDrainActive = false;
    this.permanentDrainCallback = null;
    this.clearPermanentDrainTimer();
    this.tempFallbackActive = false;
    this.pendingReturnToAvatar = false;
    this.reconnectWaitDeadlineMs = null;
    this.pendingInterruptUntilMs = null;
    this.lastServerAudioEndAtMs = 0;
    this.wakeReconnectWait('closed');
    this.wakeTailDrainWait('closed');
    this.wakeFallbackWait(
      this.fallbackOutput !== null && !this.sessionClosing ? 'ready' : 'closed',
    );
    const clip = this.activeClip;
    if (clip !== null && !clip.finished) {
      const played = this.estimatedPlayedS(clip);
      clip.clip.cancel('Audio output closed');
      this.completeClip(clip, played, this.sessionClosing ? 'external_cancel' : 'failed');
    }

    if (this.fallbackOutput === null || this.sessionClosing) {
      this.fallbackFlushGeneration++;
      this.fallbackAdapter.reset();
      if (
        this.sessionClosing &&
        this.fallbackOutput !== null &&
        (this.fallbackCapturing ||
          this.fallbackFlushTask !== null ||
          this.fallbackOutput.pendingPlayoutSegments > 0)
      ) {
        const fallback = this.fallbackOutput;
        this.fallbackCapturing = false;
        try {
          fallback.clearBuffer();
        } catch {
          // Ignore fallback clearBuffer errors during session close.
        }
        this.reconcileFallbackSegments(fallback);
      } else if (this.fallbackOutput === null && this.pendingPlayoutSegments > 0) {
        this.finishClosedSegments();
      }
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

  private isClipInvalidated(clip: ActiveClip): boolean {
    return (
      !this.controller.isConnected ||
      this.controller._connectionGeneration !== clip.connectionGeneration
    );
  }

  private pushRecentDelay(samples: number[], delayMs: number): void {
    const clamped = Math.min(MAX_ON_AIR_DELAY_MS, Math.max(0, delayMs));
    samples.push(clamped);
    if (samples.length > RECENT_ON_AIR_DELAY_WINDOW) {
      samples.shift();
    }
  }

  private estimatedClipStartAtMs(clip: ActiveClip): number {
    if (clip.onAirAtMs !== null) {
      return clip.onAirAtMs;
    }
    let estimated: number;
    if (clip.acceptedAtMs !== null && this.recentAcceptedToOnAirDelaysMs.length > 0) {
      const maxAcceptedDelayMs = Math.max(...this.recentAcceptedToOnAirDelaysMs);
      estimated = clip.acceptedAtMs + maxAcceptedDelayMs;
    } else if (this.recentOpenToOnAirDelaysMs.length > 0) {
      const maxOpenDelayMs = Math.max(...this.recentOpenToOnAirDelaysMs);
      estimated = clip.clipOpenedAtMs + maxOpenDelayMs;
    } else {
      estimated = clip.clipOpenedAtMs + DEFAULT_ON_AIR_DELAY_MS;
    }
    return Math.max(estimated, clip.minStartAtMs);
  }

  private estimatedSegmentStartAtMs(clip: ActiveClip): number {
    if (clip.priorClips.length > 0) {
      return clip.priorClips[0]!.startAtMs;
    }
    return this.estimatedClipStartAtMs(clip);
  }

  private estimatedClipEndAtMs(clip: ActiveClip): number {
    const durationMs = Math.ceil(this.clipDurationS(clip.clipBytesSent) * 1000);
    const unflushedMarginMs = clip.endSent ? 0 : UNFLUSHED_WINDOW_MARGIN_MS;
    return (
      this.estimatedClipStartAtMs(clip) + durationMs + PLAYOUT_END_MARGIN_MS + unflushedMarginMs
    );
  }

  private getEffectiveServerAudioEndAtMs(): number {
    const activeEnd =
      this.activeClip !== null && !this.activeClip.finished && this.activeClip.clipBytesSent > 0
        ? this.estimatedClipEndAtMs(this.activeClip)
        : 0;
    return Math.max(this.lastServerAudioEndAtMs, activeEnd);
  }

  private handleClipAccepted(clip: ActiveClip, clipId: string, acceptedAtMs: number): void {
    if (this.closed || clip.finished || this.activeClip !== clip || clip.clipId !== clipId) {
      return;
    }
    if (clip.acceptedAtMs === null) {
      clip.acceptedAtMs = acceptedAtMs;
    }
  }

  private handleClipOnAir(
    clip: ActiveClip,
    clipId: string,
    ev: Record<string, unknown>,
    onAirAtMs: number,
  ): void {
    if (this.closed || clip.finished || this.activeClip !== clip || clip.clipId !== clipId) {
      return;
    }
    this.pushRecentDelay(this.recentOpenToOnAirDelaysMs, onAirAtMs - clip.clipOpenedAtMs);

    const rawLatencyS = ev.latency_s;
    if (typeof rawLatencyS === 'number' && Number.isFinite(rawLatencyS) && rawLatencyS >= 0) {
      this.pushRecentDelay(this.recentAcceptedToOnAirDelaysMs, rawLatencyS * 1000);
    } else if (clip.acceptedAtMs !== null) {
      this.pushRecentDelay(this.recentAcceptedToOnAirDelaysMs, onAirAtMs - clip.acceptedAtMs);
    }

    if (clip.onAirAtMs === null) {
      clip.onAirAtMs = onAirAtMs;
    }
    this.clearEstimatedStartTimer(clip);
    if (!clip.segmentStartedEmitted) {
      clip.segmentStartedEmitted = true;
      this.onPlaybackStarted(onAirAtMs);
    }
  }

  private scheduleEstimatedStartIfNeeded(clip: ActiveClip): void {
    if (
      this.closed ||
      this.sessionClosing ||
      clip.finished ||
      clip.segmentStartedEmitted ||
      clip.estimatedStartTimer !== null
    ) {
      return;
    }
    const startAtMs = this.estimatedSegmentStartAtMs(clip);
    const delayMs = Math.max(0, startAtMs - Date.now());
    if (delayMs === 0) {
      clip.segmentStartedEmitted = true;
      this.onPlaybackStarted(startAtMs);
      return;
    }
    const timer = setTimeout(() => {
      if (clip.estimatedStartTimer === timer) {
        clip.estimatedStartTimer = null;
      }
      if (this.closed || this.sessionClosing || clip.finished || clip.segmentStartedEmitted) {
        return;
      }
      clip.segmentStartedEmitted = true;
      this.onPlaybackStarted(startAtMs);
    }, delayMs);
    timer.unref?.();
    clip.estimatedStartTimer = timer;
  }

  private clearEstimatedStartTimer(clip: ActiveClip): void {
    if (clip.estimatedStartTimer !== null) {
      clearTimeout(clip.estimatedStartTimer);
      clip.estimatedStartTimer = null;
    }
  }

  private recordClipAudioEnd(clip: ActiveClip): void {
    if (clip.clipBytesSent <= 0) {
      return;
    }
    const endAtMs = this.estimatedClipEndAtMs(clip);
    if (endAtMs > this.lastServerAudioEndAtMs) {
      this.lastServerAudioEndAtMs = endAtMs;
    }
  }

  private async sendChunked(clip: ActiveClip, pcm: Uint8Array): Promise<void> {
    for (let offset = 0; offset < pcm.byteLength; offset += this.chunkBytes) {
      if (this.closed || clip.finished) {
        return;
      }
      if (this.isClipInvalidated(clip)) {
        clip.captureFailed = true;
        throw new IcosiaError('Control WebSocket disconnected during audio clip');
      }
      const chunk = pcm.subarray(offset, Math.min(offset + this.chunkBytes, pcm.byteLength));
      await this.controller.sendAudioBytes(chunk);
      clip.clipBytesSent += chunk.byteLength;
    }
  }

  private computeClipDoneTimeoutMs(clip: ActiveClip): number {
    const estimatedRemainingMs = Math.max(0, this.estimatedClipEndAtMs(clip) - Date.now());
    return Math.min(
      this.maxOfflineWaitMs + this.clipDoneTimeoutMs,
      estimatedRemainingMs + this.clipDoneTimeoutMs,
    );
  }

  private computeOfflineWaitMs(clip: ActiveClip): number {
    const rawRemainingMs = Math.max(0, this.estimatedClipEndAtMs(clip) - Date.now());
    return Math.min(this.maxOfflineWaitMs, rawRemainingMs);
  }

  private clearPermanentDrainTimer(): void {
    if (this.permanentDrainTimer !== null) {
      clearTimeout(this.permanentDrainTimer);
      this.permanentDrainTimer = null;
    }
  }

  private notifyPermanentDrainDone(outcome: PermanentDrainOutcome): void {
    this.clearPermanentDrainTimer();
    this.permanentDrainActive = false;
    const cb = this.permanentDrainCallback;
    this.permanentDrainCallback = null;
    if (cb !== null) {
      cb(outcome);
    }
  }

  private handoffActiveClipToFallback(seg: ActiveClip): void {
    const nowMs = Date.now();
    const priorS = this.estimatedPlayedS(seg, nowMs);
    this.recordClipAudioEnd(seg);
    this.clearEstimatedStartTimer(seg);
    if (!seg.segmentStartedEmitted && priorS > 0) {
      seg.segmentStartedEmitted = true;
      this.onPlaybackStarted(Math.min(nowMs, this.estimatedSegmentStartAtMs(seg)));
    }
    seg.clip.cancel('Switched to fallback audio output');
    seg.finished = true;
    if (this.activeClip === seg) {
      this.activeClip = null;
    }
    this.resampler.reset();
    this.suppressNextFallbackStarted = seg.segmentStartedEmitted;
    this.fallbackContinuationPriorDurationS = priorS;
  }

  private handoffOrCompleteActiveClip(seg: ActiveClip): void {
    if (this.activateTemporaryFallback()) {
      this.handoffActiveClipToFallback(seg);
      this.wakeReconnectWait('fallback');
    } else {
      this.recordClipAudioEnd(seg);
      this.completeClip(seg, this.estimatedPlayedS(seg), 'failed');
      this.wakeReconnectWait('closed');
    }
  }

  private finishPermanentDrain(outcome: PermanentDrainOutcome): void {
    if (!this.permanentDrainActive) {
      return;
    }
    this.clearPermanentDrainTimer();
    const clip = this.activeClip;
    if (clip !== null && !clip.finished && !clip.flushed) {
      this.handoffOrCompleteActiveClip(clip);
    }
    this.notifyPermanentDrainDone(outcome);
  }

  private async drainAndCompleteInvalidatedClip(clip: ActiveClip): Promise<void> {
    if (clip.finished) {
      return;
    }
    this.recordClipAudioEnd(clip);
    const currentSpeech = this.fallbackHooks?.getCurrentSpeech?.() ?? null;
    let outcome: TailDrainOutcome | null = null;
    if (
      !clip.captureFailed &&
      !this.closed &&
      !this.sessionClosing &&
      !this.permanentDrainAborted &&
      clip.clipBytesSent > 0 &&
      !currentSpeech?.interrupted
    ) {
      this.clearPermanentDrainTimer();
      this.scheduleEstimatedStartIfNeeded(clip);
      const remainingMs = this.computeOfflineWaitMs(clip);
      outcome = remainingMs > 0 ? await this.waitForTailDrain(remainingMs) : 'drained';
      if (
        outcome === 'drained' &&
        !this.closed &&
        !this.sessionClosing &&
        !this.permanentDrainAborted &&
        !clip.finished
      ) {
        this.completeClip(
          clip,
          this.clipDurationS(clip.priorBytesSent + clip.clipBytesSent),
          'completed',
        );
        return;
      }
    }
    const reason: ClipEndReason =
      this.sessionClosing || currentSpeech?.interrupted || outcome === 'interrupted'
        ? 'external_cancel'
        : 'failed';
    this.completeClip(clip, this.estimatedPlayedS(clip), reason);
  }

  private async finishClip(clip: ActiveClip, tail: Uint8Array): Promise<void> {
    if (this.isClipInvalidated(clip)) {
      await this.drainAndCompleteInvalidatedClip(clip);
      return;
    }
    let receipt: CommandReceipt | undefined;
    try {
      if (tail.byteLength > 0 && !clip.finished) {
        if (this.isClipInvalidated(clip)) {
          await this.drainAndCompleteInvalidatedClip(clip);
          return;
        }
        await this.controller.sendAudioBytes(tail);
        clip.clipBytesSent += tail.byteLength;
      }
      if (!clip.finished) {
        if (this.isClipInvalidated(clip)) {
          await this.drainAndCompleteInvalidatedClip(clip);
          return;
        }
        await this.controller.closeAudioClip(clip.clipId);
        clip.endSent = true;
      }
      if (!clip.finished) {
        receipt = await awaitWithTimeout(
          clip.clip.donePromise,
          this.computeClipDoneTimeoutMs(clip),
        );
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log().debug(
        { clipId: clip.clipId, error: redactSensitiveText(message) },
        'ICOSIA audio clip completion notice',
      );
      if (err instanceof IcosiaCommandError) {
        this.lastServerAudioEndAtMs = 0;
        this.completeClip(clip, this.estimatedPlayedS(clip), 'failed');
        return;
      }
      if (this.isClipInvalidated(clip)) {
        await this.drainAndCompleteInvalidatedClip(clip);
        return;
      }
      this.recordClipAudioEnd(clip);
      if (clip.clipBytesSent > 0) {
        const minUnconfirmedEndMs =
          Date.now() +
          Math.ceil(this.clipDurationS(clip.clipBytesSent) * 1000) +
          PLAYOUT_END_MARGIN_MS;
        if (minUnconfirmedEndMs > this.lastServerAudioEndAtMs) {
          this.lastServerAudioEndAtMs = minUnconfirmedEndMs;
        }
      }
      this.completeClip(clip, this.estimatedPlayedS(clip), 'failed');
      return;
    }
    this.lastServerAudioEndAtMs = 0;
    if (isDoneEventInterrupted(receipt?.done)) {
      const code = typeof receipt?.done?.code === 'string' ? receipt.done.code : undefined;
      const msg = typeof receipt?.done?.message === 'string' ? receipt.done.message : undefined;
      log().debug(
        { clipId: clip.clipId, code, message: msg ? redactSensitiveText(msg) : undefined },
        'ICOSIA audio clip finished with interrupted or unsuccessful status',
      );
      this.completeClip(clip, this.estimatedPlayedS(clip), 'failed');
      return;
    }
    this.completeClip(
      clip,
      this.clipDurationS(clip.priorBytesSent + clip.clipBytesSent),
      'completed',
    );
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
      this.lastServerAudioEndAtMs = 0;
    } catch (err) {
      if (!this.closed && !this.controller.isConnected) {
        this.recordUndeliveredInterrupt();
      }
      const message = err instanceof Error ? err.message : String(err);
      log().debug({ error: redactSensitiveText(message) }, 'ICOSIA interrupt command error');
    }
  }

  private recordUndeliveredInterrupt(): void {
    if (this.closed) {
      return;
    }
    const untilMs = this.getEffectiveServerAudioEndAtMs();
    if (untilMs > Date.now()) {
      this.pendingInterruptUntilMs = Math.max(this.pendingInterruptUntilMs ?? 0, untilMs);
    }
  }

  private flushPendingInterrupt(): Promise<void> {
    if (this.pendingInterruptTask !== null) {
      return this.pendingInterruptTask;
    }
    const untilMs = this.pendingInterruptUntilMs;
    if (untilMs === null) {
      return Promise.resolve();
    }
    this.pendingInterruptUntilMs = null;
    if (this.closed || Date.now() >= untilMs) {
      return Promise.resolve();
    }
    if (!this.controller.isConnected) {
      this.pendingInterruptUntilMs = Math.max(this.pendingInterruptUntilMs ?? 0, untilMs);
      return Promise.resolve();
    }

    const task = this.spawn(async () => {
      try {
        await this.controller.sendCommand(
          {
            event: 'intervene.interrupt',
            mode: 'hard',
            fade_ms: this.interruptFadeMs,
          },
          { waitFor: 'accepted' },
        );
        this.lastServerAudioEndAtMs = 0;
      } catch (err) {
        if (!this.closed && !this.controller.isConnected && Date.now() < untilMs) {
          this.pendingInterruptUntilMs = Math.max(this.pendingInterruptUntilMs ?? 0, untilMs);
        }
        const message = err instanceof Error ? err.message : String(err);
        log().debug(
          { error: redactSensitiveText(message) },
          'ICOSIA deferred interrupt command error',
        );
      } finally {
        if (this.pendingInterruptTask === task) {
          this.pendingInterruptTask = null;
        }
      }
    });
    this.pendingInterruptTask = task;
    return task;
  }

  private waitForTailDrain(remainingMs: number): Promise<TailDrainOutcome> {
    if (this.closed || this.sessionClosing) {
      return Promise.resolve('closed');
    }
    const currentSpeech = this.fallbackHooks?.getCurrentSpeech?.() ?? null;
    if (currentSpeech?.interrupted) {
      return Promise.resolve('interrupted');
    }
    if (remainingMs <= 0) {
      return Promise.resolve('drained');
    }
    const waitPromise = new Promise<TailDrainOutcome>((resolve) => {
      const settle = (outcome: TailDrainOutcome) => {
        if (this.tailDrainWaiter?.resolve === settle) {
          if (this.tailDrainWaiter.timer !== null) {
            clearTimeout(this.tailDrainWaiter.timer);
          }
          this.tailDrainWaiter = null;
        }
        resolve(outcome);
      };
      const timer = setTimeout(() => settle('drained'), remainingMs);
      timer.unref?.();
      this.tailDrainWaiter = { resolve: settle, timer };
    });

    if (currentSpeech !== null) {
      void currentSpeech
        .waitIfNotInterrupted([waitPromise])
        .then(() => {
          if (currentSpeech.interrupted) {
            this.wakeTailDrainWait('interrupted');
          }
        })
        .catch(() => undefined);
    }

    return waitPromise;
  }

  private wakeTailDrainWait(outcome: TailDrainOutcome): void {
    if (this.tailDrainWaiter !== null) {
      const { resolve, timer } = this.tailDrainWaiter;
      this.tailDrainWaiter = null;
      if (timer !== null) {
        clearTimeout(timer);
      }
      resolve(outcome);
    }
  }

  private clipDurationS(byteCount: number): number {
    return byteCount / (ICOSIA_SAMPLE_RATE * ICOSIA_SAMPLE_WIDTH_BYTES);
  }

  private estimatedClipPlayedS(clip: ActiveClip, nowMs: number = Date.now()): number {
    const submitted = this.clipDurationS(clip.clipBytesSent);
    if (submitted <= 0) {
      return 0;
    }
    if (clip.onAirAtMs !== null) {
      const elapsed = Math.max(0, (nowMs - clip.onAirAtMs) / 1000);
      return Math.min(submitted, elapsed);
    }
    // While the clip's control WebSocket is still live and command.on_air has not arrived,
    // the avatar has not started speaking this clip yet.
    if (!this.isClipInvalidated(clip)) {
      return 0;
    }
    const startAtMs = this.estimatedClipStartAtMs(clip);
    if (nowMs <= startAtMs) {
      return 0;
    }
    return Math.min(submitted, (nowMs - startAtMs) / 1000);
  }

  private estimatedPriorPlayedS(clip: ActiveClip, nowMs: number = Date.now()): number {
    let total = 0;
    for (const prior of clip.priorClips) {
      if (nowMs > prior.startAtMs) {
        total += Math.min(prior.durationS, (nowMs - prior.startAtMs) / 1000);
      }
    }
    return total;
  }

  private estimatedPlayedS(clip: ActiveClip, nowMs: number = Date.now()): number {
    return this.estimatedPriorPlayedS(clip, nowMs) + this.estimatedClipPlayedS(clip, nowMs);
  }

  private finishSegment(options: voice.PlaybackFinishedEvent): void {
    this.onPlaybackFinished(options);
    if (this.pendingPlayoutSegments === 0) {
      this.abandonOpenSegment();
      if (this.fallbackCapturing) {
        this.fallbackCapturing = false;
        this.fallbackAdapter.reset();
      }
    }
  }

  private interruptSpeech(speech: voice.SpeechHandle | null): boolean {
    if (this.sessionClosing || speech === null || speech.done() || speech.interrupted) {
      return false;
    }
    try {
      speech.interrupt(true);
    } catch {
      // Ignore if speech cannot be interrupted.
    }
    return speech.interrupted;
  }

  private completeClip(
    clip: ActiveClip,
    playbackPosition: number,
    reason: ClipEndReason,
    discardRemainingFrames?: boolean,
  ): void {
    if (clip.finished) {
      return;
    }
    const interrupted = reason !== 'completed';
    const completedBeforeFlush = !clip.flushed;
    this.clearEstimatedStartTimer(clip);
    clip.flushed = true;
    clip.finished = true;
    if (this.activeClip === clip) {
      this.activeClip = null;
      const shouldDiscard = discardRemainingFrames ?? completedBeforeFlush;
      if (shouldDiscard) {
        this.discardUntilFlush = true;
      }
    }
    if (reason === 'failed') {
      this.interruptSpeech(clip.speech ?? this.fallbackHooks?.getCurrentSpeech?.() ?? null);
    }
    if (!clip.segmentStartedEmitted && (!interrupted || playbackPosition > 0)) {
      clip.segmentStartedEmitted = true;
      const startedAtMs = Math.min(Date.now(), this.estimatedSegmentStartAtMs(clip));
      this.onPlaybackStarted(startedAtMs);
    }
    this.finishSegment({ playbackPosition, interrupted });
    if (this.permanentDrainActive) {
      this.notifyPermanentDrainDone(interrupted ? 'interrupted' : 'drained');
      return;
    }
    if (!this.closed && !this.sessionClosing && this.reconnecting && !this.tempFallbackActive) {
      this.activateTemporaryFallback();
    }
  }

  private finishClosedSegments(): void {
    if (this.closed && this.fallbackOutput === null && !this.sessionClosing) {
      this.interruptSpeech(this.fallbackHooks?.getCurrentSpeech?.() ?? null);
    }
    while (this.pendingPlayoutSegments > 0) {
      this.finishSegment({ playbackPosition: 0, interrupted: true });
    }
  }

  private reconcileFallbackSegments(fallback: voice.AudioOutput): void {
    while (this.pendingPlayoutSegments > fallback.pendingPlayoutSegments) {
      const priorS = this.fallbackContinuationPriorDurationS;
      this.fallbackContinuationPriorDurationS = 0;
      this.suppressNextFallbackStarted = false;
      this.finishSegment({ playbackPosition: priorS, interrupted: true });
    }
    this.maybeReturnToAvatar();
    this.maybeRunDirectHandoff();
  }

  private canUseTemporaryFallback(): boolean {
    if (this.closed || this.sessionClosing) {
      return false;
    }
    return this.fallbackHooks?.canFallback() ?? false;
  }

  private activateTemporaryFallback(): boolean {
    if (this.closed || this.sessionClosing) {
      return false;
    }
    if (this.tempFallbackActive && this.fallbackOutput !== null) {
      return true;
    }
    const fallback = this.fallbackHooks?.acquireFallback() ?? null;
    if (fallback === null) {
      return false;
    }
    this._attachFallbackOutput(fallback);
    this.tempFallbackActive = true;
    if (!this.tempFallbackLoggedForCycle) {
      this.tempFallbackLoggedForCycle = true;
      log().warn(
        { sessionId: this.controller.sessionId },
        'ICOSIA control WebSocket reconnecting; temporarily routing audio to room output',
      );
    }
    return true;
  }

  private detachTemporaryFallbackForAvatar(): void {
    this.fallbackFlushGeneration++;
    this.fallbackAdapter.reset();
    this.tempFallbackActive = false;
    this.pendingReturnToAvatar = false;
    this.suppressNextFallbackStarted = false;
    this.fallbackContinuationPriorDurationS = 0;
    const prev = this.fallbackOutput;
    this.unbindFallbackListeners();
    this.fallbackOutput = null;
    if (prev !== null) {
      prev.onDetached();
    }
  }

  private maybeReturnToAvatar(): void {
    if (this.closed || !this.tempFallbackActive || !this.pendingReturnToAvatar) {
      return;
    }
    if (!this.controller.isConnected) {
      this.pendingReturnToAvatar = false;
      return;
    }
    if (
      this.fallbackCapturing ||
      this.fallbackFlushTask !== null ||
      this.pendingPlayoutSegments > 0 ||
      (this.fallbackOutput !== null && this.fallbackOutput.pendingPlayoutSegments > 0)
    ) {
      return;
    }
    this.detachTemporaryFallbackForAvatar();
  }

  private maybeRunDirectHandoff(): void {
    if (
      this.directHandoffCallback !== null &&
      !this.fallbackCapturing &&
      this.fallbackFlushTask === null &&
      this.fallbackWaiter === null &&
      this.pendingPlayoutSegments === 0 &&
      (this.fallbackOutput === null || this.fallbackOutput.pendingPlayoutSegments === 0)
    ) {
      const cb = this.directHandoffCallback;
      this.directHandoffCallback = null;
      cb();
    }
  }

  private waitForFallbackSubscription(
    leaf: UnsubscribedFallbackLeaf,
  ): Promise<FallbackWaitOutcome> {
    if (this.closed) {
      return Promise.resolve(
        this.fallbackOutput !== null && !this.sessionClosing ? 'ready' : 'closed',
      );
    }
    if (this.sessionClosing) {
      return Promise.resolve('closed');
    }
    const currentSpeech = this.fallbackHooks?.getCurrentSpeech?.() ?? null;
    if (currentSpeech?.interrupted) {
      return Promise.resolve('interrupted');
    }
    if (!this.tempFallbackActive || this.controller.isConnected) {
      return Promise.resolve('reconnected');
    }
    if (leaf.subscribed || leaf.closed) {
      return Promise.resolve('ready');
    }

    const waitPromise = new Promise<FallbackWaitOutcome>((resolve) => {
      let settled = false;
      const settle = (outcome: FallbackWaitOutcome) => {
        if (settled) {
          return;
        }
        settled = true;
        if (this.fallbackWaiter?.resolve === settle) {
          this.fallbackWaiter = null;
        }
        resolve(outcome);
      };
      this.fallbackWaiter = { resolve: settle };
      void leaf.startedFuture.await.then(
        () => settle('ready'),
        () => settle('ready'),
      );
      void leaf.closedFuture.await.then(
        () => settle('ready'),
        () => settle('ready'),
      );
    });

    if (currentSpeech !== null) {
      void currentSpeech
        .waitIfNotInterrupted([waitPromise])
        .then(() => {
          if (currentSpeech.interrupted) {
            this.wakeFallbackWait('interrupted');
          }
        })
        .catch(() => undefined);
    }

    return waitPromise;
  }

  private wakeFallbackWait(outcome: FallbackWaitOutcome): void {
    if (this.fallbackWaiter !== null) {
      const { resolve } = this.fallbackWaiter;
      this.fallbackWaiter = null;
      resolve(outcome);
    }
  }

  private waitForReconnectOrGrace(): Promise<ReconnectWaitOutcome> {
    if (this.closed || this.sessionClosing) {
      return Promise.resolve('closed');
    }
    const currentSpeech = this.fallbackHooks?.getCurrentSpeech?.() ?? null;
    if (currentSpeech?.interrupted) {
      return Promise.resolve('interrupted');
    }
    if (this.controller.isConnected) {
      return Promise.resolve('reconnected');
    }
    const deadline = this.reconnectWaitDeadlineMs ?? Date.now() + MIN_RECONNECT_FALLBACK_GRACE_MS;
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      return Promise.resolve('fallback');
    }

    const waitPromise = new Promise<ReconnectWaitOutcome>((resolve) => {
      const settle = (outcome: ReconnectWaitOutcome) => {
        if (this.reconnectWaiter?.resolve === settle) {
          if (this.reconnectWaiter.timer !== null) {
            clearTimeout(this.reconnectWaiter.timer);
          }
          this.reconnectWaiter = null;
        }
        resolve(outcome);
      };
      if (this.permanentDrainActive && this.permanentDrainTimer !== null) {
        this.reconnectWaiter = { resolve: settle, timer: null };
        return;
      }
      const timer = setTimeout(() => settle('fallback'), remainingMs);
      timer.unref?.();
      this.reconnectWaiter = { resolve: settle, timer };
    });

    if (currentSpeech !== null) {
      void currentSpeech
        .waitIfNotInterrupted([waitPromise])
        .then(() => {
          if (currentSpeech.interrupted) {
            this.wakeReconnectWait('interrupted');
          }
        })
        .catch(() => undefined);
    }

    return waitPromise;
  }

  private wakeReconnectWait(outcome: ReconnectWaitOutcome): void {
    if (this.reconnectWaiter !== null) {
      const { resolve, timer } = this.reconnectWaiter;
      this.reconnectWaiter = null;
      if (timer !== null) {
        clearTimeout(timer);
      }
      resolve(outcome);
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
  /** Maximum time in milliseconds to wait for the avatar participant to join the LiveKit room and publish video after `session.ready`. Defaults to `15000`. */
  joinTimeoutMs?: number;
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
  private readonly joinTimeoutMs: number;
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
  private speechCreatedHandler: ((ev: voice.SpeechCreatedEvent) => void) | null = null;
  private readonly activeSpeechHandles = new Set<voice.SpeechHandle>();
  private closingSignalRef: AbortSignal | null = null;
  private sessionClosingHandler: (() => void) | null = null;
  private participantConnectedHandler: ((participant: RemoteParticipant) => void) | null = null;
  private trackPublishedHandler:
    | ((publication: RemoteTrackPublication, participant: RemoteParticipant) => void)
    | null = null;
  private participantDisconnectedHandler: ((participant: RemoteParticipant) => void) | null = null;
  private roomDisconnectedHandler: (() => void) | null = null;
  private roomConnectionStateHandler: (() => void) | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private readyInfoValue: SessionReadyInfo | null = null;
  private startAbortController: AbortController | null = null;
  private joinWaitAbortController: AbortController | null = null;
  private joinWaitReason: IcosiaError | null = null;
  private deferredJoinTimer: ReturnType<typeof setTimeout> | null = null;
  private deferredJoinPending = false;
  private joinedAvatarParticipant: RemoteParticipant | null = null;
  private joinedAvatarVideoPublished = false;
  private pendingCreatePromise: Promise<SessionInfo | null> | null = null;
  private readonly deletePromises = new Map<string, Promise<void>>();
  private closePromise: Promise<void> | null = null;
  private closeRequested = false;
  private started = false;
  private errorEmitted = false;
  private permanentDisconnectDrainActive = false;
  private closed = false;
  private audioOutputRestored = false;
  private startupControlLostError: IcosiaError | null = null;
  private startupParticipantLostError: IcosiaError | null = null;
  private startupLostParticipant: RemoteParticipant | null = null;
  private ignoredAvatarParticipant: RemoteParticipant | null = null;
  private ignoredAvatarSid: string | null = null;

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
    this.joinTimeoutMs = options.joinTimeoutMs ?? DEFAULT_JOIN_TIMEOUT_MS;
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

      const onSpeechCreated = (ev: voice.SpeechCreatedEvent) => {
        const handle = ev?.speechHandle;
        if (handle === undefined || handle.done()) {
          return;
        }
        this.activeSpeechHandles.add(handle);
        handle.addDoneCallback((sh) => {
          this.activeSpeechHandles.delete(sh);
        });
      };
      this.speechCreatedHandler = onSpeechCreated;
      agentSession.on(voice.AgentSessionEventTypes.SpeechCreated, onSpeechCreated);

      const closingSignal = agentSession._closingSignal;
      if (closingSignal) {
        const onSessionClosing = () => {
          this.permanentDisconnectDrainActive = false;
          this.audioOutputValue?._onSessionClosing();
          this.clearDeferredJoinWatch();
          this.abortJoinWait(new IcosiaError('AgentSession closed while starting avatar'));
          if (this.errorEmitted && !this.closed && this.closePromise === null) {
            void this.aclose().catch(() => undefined);
          }
        };
        this.closingSignalRef = closingSignal;
        this.sessionClosingHandler = onSessionClosing;
        if (closingSignal.aborted) {
          onSessionClosing();
        } else {
          closingSignal.addEventListener('abort', onSessionClosing, { once: true });
        }
      }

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

      this.startupControlLostError = null;
      this.startupParticipantLostError = null;
      this.startupLostParticipant = null;
      this.audioOutputRestored = false;

      const controller = new IcosiaRealtimeController(this.client, created.id, {
        onReconnecting: () => this.audioOutputValue?._onReconnecting(),
        onReconnected: () => this.audioOutputValue?._onReconnected(),
        onDisconnect: (err) => this.handleAvatarLost('websocket_disconnected', err),
      });
      this.controller = controller;
      this.attachRoomListeners(room);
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

      this.assertStartupHealthy(room, controller);

      if (room.isConnected) {
        await this.waitForAvatarInRoom(room);
      } else {
        this.deferredJoinPending = true;
        log().warn(
          { avatarIdentity: this.avatarParticipantIdentity },
          'Room is not connected yet; deferring ICOSIA avatar room-join verification until room connects',
        );
      }

      this.assertStartupHealthy(room, controller);

      this.readyInfoValue = ready;
      this.audioOutputValue = new IcosiaAudioOutput(controller);
      this.audioOutputValue._setFallbackHooks({
        canFallback: () => this.canUseRoomFallback(),
        acquireFallback: () => this.resolveRoomFallback(),
        getCurrentSpeech: () => this.getActiveSpeechHandle(agentSession),
      });
      this.previousAudioOutput = agentSession.output.audio;
      agentSession.output.audio = this.audioOutputValue;
      this.started = true;

      if (this.deferredJoinPending && room.isConnected) {
        this.startDeferredJoinWatch(room);
      }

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
    this.clearDeferredJoinWatch();
    this.abortJoinWait(new IcosiaError('AvatarSession closed while starting'));
    if (this.closePromise !== null) {
      return this.closePromise;
    }
    this.closePromise = this.closeImpl();
    return this.closePromise;
  }

  private async closeImpl(): Promise<void> {
    this.closed = true;
    this.permanentDisconnectDrainActive = false;
    const skipBaseParticipantRemoval =
      (!this.started && this.joinedAvatarParticipant === null) ||
      this.isPreexistingAvatarStillCurrent();
    this.detachRoomListeners();

    this.restoreAudioOutput();

    if (this.closeHandler !== null && this.agentSessionRef !== null) {
      try {
        this.agentSessionRef.off(voice.AgentSessionEventTypes.Close, this.closeHandler);
      } catch {
        // Ignore listener detachment errors.
      }
      this.closeHandler = null;
    }

    if (this.speechCreatedHandler !== null && this.agentSessionRef !== null) {
      try {
        this.agentSessionRef.off(
          voice.AgentSessionEventTypes.SpeechCreated,
          this.speechCreatedHandler,
        );
      } catch {
        // Ignore listener detachment errors.
      }
      this.speechCreatedHandler = null;
    }
    this.activeSpeechHandles.clear();

    if (this.closingSignalRef !== null && this.sessionClosingHandler !== null) {
      try {
        this.closingSignalRef.removeEventListener('abort', this.sessionClosingHandler);
      } catch {
        // Ignore listener detachment errors.
      }
      this.closingSignalRef = null;
      this.sessionClosingHandler = null;
    }

    if (this.keepaliveTimer !== null) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }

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
    if (skipBaseParticipantRemoval) {
      await this._rollbackStart().catch(() => undefined);
    } else {
      await super.aclose().catch(() => undefined);
    }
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
    this.deferredJoinPending = false;
    this.joinedAvatarParticipant = null;
    this.joinedAvatarVideoPublished = false;
    const preexisting =
      room.remoteParticipants instanceof Map
        ? room.remoteParticipants.get(this.avatarParticipantIdentity) ?? null
        : null;
    this.ignoredAvatarParticipant = preexisting;
    this.ignoredAvatarSid =
      preexisting !== null && typeof preexisting.sid === 'string' && preexisting.sid.length > 0
        ? preexisting.sid
        : null;
    if (typeof room.on !== 'function') {
      return;
    }

    const onParticipantConnected = (participant: RemoteParticipant) => {
      if (
        participant?.identity === this.avatarParticipantIdentity &&
        !this.isIgnoredPreexistingParticipant(participant)
      ) {
        this.joinedAvatarParticipant = participant;
        if (hasVideoTrackPublication(participant)) {
          this.joinedAvatarVideoPublished = true;
          this.clearDeferredJoinWatch();
        }
      }
    };
    const onTrackPublished = (
      publication: RemoteTrackPublication,
      participant: RemoteParticipant,
    ) => {
      if (
        participant?.identity === this.avatarParticipantIdentity &&
        !this.isIgnoredPreexistingParticipant(participant) &&
        publication?.kind === TrackKind.KIND_VIDEO
      ) {
        this.joinedAvatarParticipant = participant;
        this.joinedAvatarVideoPublished = true;
        this.clearDeferredJoinWatch();
      }
    };
    const onParticipantDisconnected = (participant: RemoteParticipant) => {
      this.onParticipantDisconnected(participant);
    };
    const onRoomDisconnected = () => {
      this.roomDisconnected = true;
      this.clearDeferredJoinWatch();
      this.abortJoinWait(
        new IcosiaError('Room disconnected while waiting for ICOSIA avatar to join'),
      );
      if (this.permanentDisconnectDrainActive) {
        this.permanentDisconnectDrainActive = false;
        this.audioOutputValue?._abortPermanentDisconnectDrain('closed');
      }
    };
    const onConnectionStateChanged = () => {
      if (room.isConnected) {
        this.roomWasConnected = true;
        if (this.deferredJoinPending && this.started && !this.closed && !this.closeRequested) {
          this.startDeferredJoinWatch(room);
        }
      }
    };

    this.participantConnectedHandler = onParticipantConnected;
    this.trackPublishedHandler = onTrackPublished;
    this.participantDisconnectedHandler = onParticipantDisconnected;
    this.roomDisconnectedHandler = onRoomDisconnected;
    this.roomConnectionStateHandler = onConnectionStateChanged;
    room.on(RoomEvent.ParticipantConnected, onParticipantConnected);
    room.on(RoomEvent.TrackPublished, onTrackPublished);
    room.on(RoomEvent.ParticipantDisconnected, onParticipantDisconnected);
    room.on(RoomEvent.Disconnected, onRoomDisconnected);
    room.on(RoomEvent.ConnectionStateChanged, onConnectionStateChanged);
  }

  private detachRoomListeners(): void {
    this.clearDeferredJoinWatch();
    const room = this.roomRef;
    this.roomRef = null;
    if (room !== null && typeof room.off === 'function') {
      if (this.participantConnectedHandler !== null) {
        try {
          room.off(RoomEvent.ParticipantConnected, this.participantConnectedHandler);
        } catch {
          // Ignore listener detachment errors.
        }
      }
      if (this.trackPublishedHandler !== null) {
        try {
          room.off(RoomEvent.TrackPublished, this.trackPublishedHandler);
        } catch {
          // Ignore listener detachment errors.
        }
      }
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
    this.participantConnectedHandler = null;
    this.trackPublishedHandler = null;
    this.participantDisconnectedHandler = null;
    this.roomDisconnectedHandler = null;
    this.roomConnectionStateHandler = null;
    this.ignoredAvatarParticipant = null;
    this.ignoredAvatarSid = null;
    this.joinedAvatarParticipant = null;
    this.joinedAvatarVideoPublished = false;
  }

  private assertStartupHealthy(room: Room, controller: IcosiaRealtimeController): void {
    if (this.closeRequested || this.closed) {
      throw new IcosiaError('AvatarSession closed while starting');
    }
    if (this.closingSignalRef?.aborted) {
      throw new IcosiaError('AgentSession closed while starting avatar');
    }
    if (this.startupControlLostError !== null) {
      throw this.startupControlLostError;
    }
    if (!controller.isConnected) {
      throw new IcosiaError('ICOSIA control WebSocket disconnected before avatar start completed');
    }
    if (this.startupParticipantLostError !== null && !this.hasActiveReplacementAvatar(room)) {
      throw this.startupParticipantLostError;
    }
  }

  private abortJoinWait(reason: IcosiaError): void {
    if (this.joinWaitReason === null) {
      this.joinWaitReason = reason;
    }
    if (this.joinWaitAbortController !== null && !this.joinWaitAbortController.signal.aborted) {
      this.joinWaitAbortController.abort(reason);
    }
  }

  private hasActiveJoinedAvatarVideo(room: Room): boolean {
    if (room.remoteParticipants instanceof Map) {
      const current = room.remoteParticipants.get(this.avatarParticipantIdentity);
      if (
        current !== undefined &&
        !this.isIgnoredPreexistingParticipant(current) &&
        (hasVideoTrackPublication(current) ||
          (this.joinedAvatarVideoPublished && this.joinedAvatarParticipant === current))
      ) {
        return true;
      }
    }
    return false;
  }

  private async waitForAvatarInRoom(room: Room): Promise<void> {
    if (this.hasActiveJoinedAvatarVideo(room)) {
      return;
    }

    const joinAbort = new AbortController();
    this.joinWaitAbortController = joinAbort;
    this.joinWaitReason = null;

    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    if (this.joinTimeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        this.abortJoinWait(
          new IcosiaError(
            `Timed out waiting for ICOSIA avatar '${this.avatarParticipantIdentity}' to join the room and publish video after ${this.joinTimeoutMs}ms`,
          ),
        );
      }, this.joinTimeoutMs);
      timeoutTimer.unref?.();
    }

    try {
      if (this.ignoredAvatarParticipant === null) {
        await waitForParticipant({
          room,
          identity: this.avatarParticipantIdentity,
          signal: joinAbort.signal,
        });
        if (!this.hasActiveJoinedAvatarVideo(room)) {
          await waitForTrackPublication({
            room,
            identity: this.avatarParticipantIdentity,
            kind: TrackKind.KIND_VIDEO,
            signal: joinAbort.signal,
          });
        }
      } else {
        await this.waitForNonIgnoredAvatarAndVideo(room, joinAbort.signal);
      }
    } catch (err) {
      if (this.joinWaitReason !== null) {
        throw this.joinWaitReason;
      }
      if (err instanceof IcosiaError) {
        throw err;
      }
      throw new IcosiaError(err instanceof Error ? err.message : String(err), { cause: err });
    } finally {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
      }
      if (this.joinWaitAbortController === joinAbort) {
        this.joinWaitAbortController = null;
      }
      this.joinWaitReason = null;
    }
  }

  private waitForNonIgnoredAvatarAndVideo(room: Room, signal: AbortSignal): Promise<void> {
    if (this.hasActiveJoinedAvatarVideo(room)) {
      return Promise.resolve();
    }
    if (signal.aborted) {
      return Promise.reject(
        this.joinWaitReason ?? new IcosiaError('Aborted waiting for ICOSIA avatar to join room'),
      );
    }

    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        room.off(RoomEvent.ParticipantConnected, onParticipantConnected);
        room.off(RoomEvent.TrackPublished, onTrackPublished);
        signal.removeEventListener('abort', onAbort);
      };
      const done = () => {
        cleanup();
        resolve();
      };
      const onParticipantConnected = (participant: RemoteParticipant) => {
        if (
          participant?.identity === this.avatarParticipantIdentity &&
          !this.isIgnoredPreexistingParticipant(participant) &&
          hasVideoTrackPublication(participant)
        ) {
          done();
        }
      };
      const onTrackPublished = (
        publication: RemoteTrackPublication,
        participant: RemoteParticipant,
      ) => {
        if (
          participant?.identity === this.avatarParticipantIdentity &&
          !this.isIgnoredPreexistingParticipant(participant) &&
          publication?.kind === TrackKind.KIND_VIDEO
        ) {
          done();
        }
      };
      const onAbort = () => {
        cleanup();
        reject(
          this.joinWaitReason ?? new IcosiaError('Aborted waiting for ICOSIA avatar to join room'),
        );
      };

      room.on(RoomEvent.ParticipantConnected, onParticipantConnected);
      room.on(RoomEvent.TrackPublished, onTrackPublished);
      signal.addEventListener('abort', onAbort, { once: true });

      if (this.hasActiveJoinedAvatarVideo(room)) {
        done();
      }
    });
  }

  private startDeferredJoinWatch(room: Room): void {
    this.deferredJoinPending = false;
    if (this.deferredJoinTimer !== null || this.joinTimeoutMs <= 0) {
      return;
    }
    if (this.hasActiveJoinedAvatarVideo(room)) {
      return;
    }
    this.deferredJoinTimer = setTimeout(() => {
      this.deferredJoinTimer = null;
      if (
        this.closed ||
        this.closeRequested ||
        this.roomDisconnected ||
        !room.isConnected ||
        this.hasActiveJoinedAvatarVideo(room)
      ) {
        return;
      }
      this.handleAvatarLost(
        'participant_disconnected',
        new IcosiaError(
          `ICOSIA avatar '${this.avatarParticipantIdentity}' did not join the room and publish video within ${this.joinTimeoutMs}ms`,
        ),
      );
    }, this.joinTimeoutMs);
    this.deferredJoinTimer.unref?.();
  }

  private clearDeferredJoinWatch(): void {
    this.deferredJoinPending = false;
    if (this.deferredJoinTimer !== null) {
      clearTimeout(this.deferredJoinTimer);
      this.deferredJoinTimer = null;
    }
  }

  private isPreexistingAvatarStillCurrent(): boolean {
    const room = this.roomRef;
    if (room === null || !(room.remoteParticipants instanceof Map)) {
      return false;
    }
    const current = room.remoteParticipants.get(this.avatarParticipantIdentity);
    return current !== undefined && this.isIgnoredPreexistingParticipant(current);
  }

  private isIgnoredPreexistingParticipant(participant: RemoteParticipant): boolean {
    if (this.ignoredAvatarParticipant !== null && participant === this.ignoredAvatarParticipant) {
      return true;
    }
    if (
      this.ignoredAvatarSid !== null &&
      typeof participant.sid === 'string' &&
      participant.sid.length > 0 &&
      participant.sid === this.ignoredAvatarSid
    ) {
      return true;
    }
    return false;
  }

  private hasActiveReplacementAvatar(room: Room): boolean {
    if (!(room.remoteParticipants instanceof Map)) {
      return false;
    }
    const current = room.remoteParticipants.get(this.avatarParticipantIdentity);
    if (current === undefined || this.isIgnoredPreexistingParticipant(current)) {
      return false;
    }
    if (this.startupLostParticipant !== null) {
      if (current === this.startupLostParticipant) {
        return false;
      }
      const lostSid = this.startupLostParticipant.sid;
      if (typeof lostSid === 'string' && lostSid.length > 0 && current.sid === lostSid) {
        return false;
      }
    }
    return true;
  }

  private onParticipantDisconnected(participant: RemoteParticipant): void {
    if (participant?.identity !== this.avatarParticipantIdentity) {
      return;
    }
    if (this.isIgnoredPreexistingParticipant(participant)) {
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
      if (
        current !== undefined &&
        current !== participant &&
        !this.isIgnoredPreexistingParticipant(current)
      ) {
        return;
      }
    }
    if (this.joinedAvatarParticipant === participant) {
      this.joinedAvatarParticipant = null;
      this.joinedAvatarVideoPublished = false;
    }
    if (this.permanentDisconnectDrainActive) {
      this.permanentDisconnectDrainActive = false;
      this.audioOutputValue?._abortPermanentDisconnectDrain('participant_disconnected');
      return;
    }
    this.handleAvatarLost(
      'participant_disconnected',
      new IcosiaError(
        `ICOSIA avatar participant '${participant.identity}' left the room unexpectedly`,
      ),
      participant,
    );
  }

  private getActiveSpeechHandle(
    sessionRef: voice.AgentSession | null = this.agentSessionRef,
  ): voice.SpeechHandle | null {
    const current = sessionRef?._activity?.currentSpeech;
    if (current !== undefined && !current.done()) {
      return current;
    }
    for (const handle of this.activeSpeechHandles) {
      if (!handle.done()) {
        return handle;
      }
    }
    return null;
  }

  private getPendingSpeechHandles(): voice.SpeechHandle[] {
    const handles = new Set<voice.SpeechHandle>();
    const current = this.agentSessionRef?._activity?.currentSpeech;
    if (current !== undefined && !current.done()) {
      handles.add(current);
    }
    for (const handle of this.activeSpeechHandles) {
      if (!handle.done()) {
        handles.add(handle);
      }
    }
    return Array.from(handles);
  }

  private isAvatarParticipantInRoom(): boolean {
    const room = this.roomRef;
    if (room === null || this.roomDisconnected) {
      return false;
    }
    if (this.roomWasConnected && !room.isConnected) {
      return false;
    }
    if (!(room.remoteParticipants instanceof Map)) {
      return false;
    }
    const current = room.remoteParticipants.get(this.avatarParticipantIdentity);
    return current !== undefined && !this.isIgnoredPreexistingParticipant(current);
  }

  private emitAvatarErrorEvents(
    agentSession: voice.AgentSession | null,
    reason: AvatarErrorReason,
    error: IcosiaError,
    recoverable: boolean,
  ): void {
    const now = Date.now();
    const avatarError: AvatarError = {
      type: 'avatar_error',
      timestamp: now,
      label: '@livekit/agents-plugin-icosia.AvatarSession',
      error,
      recoverable,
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

  private handleAvatarLost(
    reason: AvatarErrorReason,
    error: IcosiaError,
    participant?: RemoteParticipant,
  ): void {
    if (!this.started) {
      if (this.closeRequested || this.closed) {
        return;
      }
      if (reason === 'websocket_disconnected') {
        if (this.startupControlLostError === null) {
          this.startupControlLostError = error;
        }
      } else {
        this.startupParticipantLostError = error;
        this.startupLostParticipant = participant ?? null;
      }
      this.abortJoinWait(error);
      return;
    }
    if (this.closeRequested || this.closed || this.errorEmitted) {
      return;
    }
    this.errorEmitted = true;

    const agentSession = this.agentSessionRef;
    const shouldDrainBeforeTeardown =
      reason === 'websocket_disconnected' &&
      this.isAvatarParticipantInRoom() &&
      this.audioOutputValue !== null &&
      this.audioOutputValue._getActivePlayoutRemainingMs() > 0;

    if (shouldDrainBeforeTeardown && this.audioOutputValue !== null) {
      const canRecover = this.canUseRoomFallback();
      const startedDrain = this.audioOutputValue._beginPermanentDisconnectDrain(() => {
        this.permanentDisconnectDrainActive = false;
        if (this.closed || this.closePromise !== null) {
          return;
        }
        this.closeRequested = true;
        this.detachRoomListeners();
        const fallbackRestored = this.restoreAudioOutput();
        log().warn(
          {
            reason,
            fallbackRestored,
            error: redactSensitiveText(error.message),
          },
          fallbackRestored
            ? 'ICOSIA avatar lost; restored audio output'
            : 'ICOSIA avatar lost; detached avatar audio output',
        );
        void this.aclose().catch(() => undefined);
      });

      if (startedDrain) {
        this.permanentDisconnectDrainActive = true;
        log().warn(
          {
            reason,
            recoverable: canRecover,
            error: redactSensitiveText(error.message),
          },
          'ICOSIA control WebSocket lost while avatar is still speaking; waiting for estimated playout before switching to room audio',
        );
        this.emitAvatarErrorEvents(agentSession, reason, error, canRecover);
        return;
      }
    }

    this.closeRequested = true;
    this.detachRoomListeners();
    const fallbackRestored = this.restoreAudioOutput();

    log().warn(
      {
        reason,
        fallbackRestored,
        error: redactSensitiveText(error.message),
      },
      fallbackRestored
        ? 'ICOSIA avatar lost; restored audio output'
        : 'ICOSIA avatar lost; detached avatar audio output',
    );

    // Start teardown before emitting error events so audio.aclose() marks the
    // sink closed synchronously (enabling wrapped fallback delegation right
    // away) and remote session cleanup runs even if an error listener throws.
    void this.aclose().catch(() => undefined);

    this.emitAvatarErrorEvents(agentSession, reason, error, fallbackRestored);
  }

  private canUseRoomFallback(): boolean {
    const agentSession = this.agentSessionRef;
    const output = agentSession?.output;
    const audio = this.audioOutputValue;
    if (!output || !audio) {
      return false;
    }
    const isDirect = output.audio === audio;
    const isWrapped = !isDirect && isAudioOutputInChain(output.audio, audio);
    if (!isDirect && !isWrapped) {
      return false;
    }
    if (this.previousAudioOutput !== null) {
      return true;
    }
    if (!agentSession._started || agentSession._closing || agentSession._roomIO === undefined) {
      return false;
    }
    const roomIOState = agentSession._roomIO as unknown as {
      closing?: boolean;
      outputOptions?: { audioEnabled?: boolean };
    };
    if (roomIOState.closing) {
      return false;
    }
    return roomIOState.outputOptions?.audioEnabled !== false;
  }

  private resolveRoomFallback(): voice.AudioOutput | null {
    const agentSession = this.agentSessionRef;
    const output = agentSession?.output;
    const audio = this.audioOutputValue;
    if (!output || !audio) {
      return null;
    }
    const isDirect = output.audio === audio;
    const isWrapped = !isDirect && isAudioOutputInChain(output.audio, audio);
    if (!isDirect && !isWrapped) {
      return null;
    }
    if (this.previousAudioOutput !== null) {
      return this.previousAudioOutput;
    }
    if (agentSession._started && !agentSession._closing && agentSession._roomIO !== undefined) {
      return agentSession._roomIO._ensureParticipantAudioOutput() ?? null;
    }
    return null;
  }

  private restoreAudioOutput(): boolean {
    if (this.audioOutputRestored) {
      return false;
    }
    this.audioOutputRestored = true;

    const agentSession = this.agentSessionRef;
    const output = agentSession?.output;
    const audio = this.audioOutputValue;
    const prev = this.previousAudioOutput;
    this.previousAudioOutput = null;
    if (!output || !audio) {
      return false;
    }

    const isDirect = output.audio === audio;
    const isWrapped = !isDirect && isAudioOutputInChain(output.audio, audio);
    if (!isDirect && !isWrapped) {
      return false;
    }

    let target: voice.AudioOutput | null = prev;
    if (
      target === null &&
      agentSession._started &&
      !agentSession._closing &&
      agentSession._roomIO !== undefined
    ) {
      target = agentSession._roomIO._ensureParticipantAudioOutput() ?? null;
    }

    if (isDirect) {
      const pendingSpeeches = agentSession._closing ? [] : this.getPendingSpeechHandles();
      if (target !== null && (audio._hasActiveFallbackSegment || pendingSpeeches.length > 0)) {
        audio._attachFallbackOutput(target);
        const trackedSpeeches = new Set<voice.SpeechHandle>();
        let handoffCompleted = false;

        const cleanupHandoffListeners = () => {
          try {
            agentSession.off(voice.AgentSessionEventTypes.SpeechCreated, onHandoffSpeechCreated);
          } catch {
            // Ignore listener detachment errors.
          }
          try {
            agentSession.off(voice.AgentSessionEventTypes.Close, onHandoffSessionClose);
          } catch {
            // Ignore listener detachment errors.
          }
        };

        const tryCompleteHandoff = () => {
          if (handoffCompleted || trackedSpeeches.size > 0) {
            return;
          }
          audio._scheduleDirectHandoff(() => {
            if (handoffCompleted || trackedSpeeches.size > 0) {
              return;
            }
            handoffCompleted = true;
            cleanupHandoffListeners();
            if (output.audio === audio) {
              audio._releaseFallbackForDirectSwap();
              output.audio = target;
            }
          });
        };

        const trackSpeech = (handle: voice.SpeechHandle | undefined) => {
          if (handoffCompleted || handle === undefined || handle.done()) {
            return;
          }
          if (trackedSpeeches.has(handle)) {
            return;
          }
          trackedSpeeches.add(handle);
          handle.addDoneCallback((sh) => {
            trackedSpeeches.delete(sh);
            tryCompleteHandoff();
          });
        };

        const onHandoffSpeechCreated = (ev: voice.SpeechCreatedEvent) => {
          if (output.audio === audio) {
            trackSpeech(ev?.speechHandle);
          }
        };

        const onHandoffSessionClose = () => {
          if (handoffCompleted) {
            return;
          }
          handoffCompleted = true;
          trackedSpeeches.clear();
          cleanupHandoffListeners();
        };

        agentSession.on(voice.AgentSessionEventTypes.SpeechCreated, onHandoffSpeechCreated);
        agentSession.on(voice.AgentSessionEventTypes.Close, onHandoffSessionClose);
        for (const handle of pendingSpeeches) {
          trackSpeech(handle);
        }
        tryCompleteHandoff();
        return true;
      }
      if (target !== null && audio._isDelegatingTo(target)) {
        audio._releaseFallbackForDirectSwap();
      }
      output.audio = target;
      return target !== null;
    }

    if (target !== null) {
      audio._attachFallbackOutput(target);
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

function isDoneEventInterrupted(done: Record<string, unknown> | undefined): boolean {
  if (!done) {
    return false;
  }
  if (done.interrupted === true || done.success === false) {
    return true;
  }
  if (typeof done.code === 'string' && done.code.trim().length > 0) {
    return true;
  }
  return false;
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

function hasVideoTrackPublication(participant: RemoteParticipant | undefined): boolean {
  if (!participant || !(participant.trackPublications instanceof Map)) {
    return false;
  }
  for (const pub of participant.trackPublications.values()) {
    if (pub?.kind === TrackKind.KIND_VIDEO) {
      return true;
    }
  }
  return false;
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

interface UnsubscribedFallbackLeaf {
  subscribed: boolean;
  closed?: boolean;
  startedFuture: { await: Promise<void> };
  closedFuture: { await: Promise<void> };
}

function findUnsubscribedFallbackLeaf(
  head: voice.AudioOutput | null | undefined,
): UnsubscribedFallbackLeaf | null {
  const visited = new Set<object>();
  let current: unknown = head;
  while (current !== null && current !== undefined && typeof current === 'object') {
    if (visited.has(current)) {
      return null;
    }
    visited.add(current);
    const record = current as {
      subscribed?: unknown;
      closed?: unknown;
      startedFuture?: { await?: unknown };
      closedFuture?: { await?: unknown };
      nextInChain?: unknown;
      nextInChainAudio?: unknown;
    };
    if (
      record.subscribed === false &&
      record.closed !== true &&
      typeof record.startedFuture?.await === 'object' &&
      record.startedFuture.await !== null &&
      typeof record.closedFuture?.await === 'object' &&
      record.closedFuture.await !== null
    ) {
      return record as unknown as UnsubscribedFallbackLeaf;
    }
    current = record.nextInChain ?? record.nextInChainAudio ?? null;
  }
  return null;
}

function resolveFallbackNumChannels(
  head: voice.AudioOutput | null | undefined,
): number | undefined {
  const visited = new Set<object>();
  let current: unknown = head;
  while (current !== null && current !== undefined && typeof current === 'object') {
    if (visited.has(current)) {
      return undefined;
    }
    visited.add(current);
    const record = current as {
      options?: { numChannels?: unknown };
      nextInChain?: unknown;
      nextInChainAudio?: unknown;
    };
    const numChannels = record.options?.numChannels;
    if (typeof numChannels === 'number' && Number.isFinite(numChannels) && numChannels > 0) {
      return Math.floor(numChannels);
    }
    current = record.nextInChain ?? record.nextInChainAudio ?? null;
  }
  return undefined;
}

function adaptFrameChannels(frame: AudioFrame, targetChannels: number): AudioFrame {
  if (targetChannels <= 0 || frame.channels === targetChannels) {
    return frame;
  }

  let monoSamples: Int16Array;
  if (frame.channels === 1) {
    monoSamples = frame.data;
  } else {
    const rawBytes = new Uint8Array(
      frame.data.buffer,
      frame.data.byteOffset,
      frame.data.byteLength,
    );
    const monoBytes = downmixInt16ToMono(rawBytes, frame.channels);
    monoSamples = new Int16Array(
      monoBytes.buffer,
      monoBytes.byteOffset,
      monoBytes.byteLength / ICOSIA_SAMPLE_WIDTH_BYTES,
    );
  }

  if (targetChannels === 1) {
    return new AudioFrame(monoSamples, frame.sampleRate, 1, monoSamples.length);
  }

  const samplesPerChannel = monoSamples.length;
  const out = new Int16Array(samplesPerChannel * targetChannels);
  for (let i = 0; i < samplesPerChannel; i++) {
    const sample = monoSamples[i] ?? 0;
    const base = i * targetChannels;
    for (let ch = 0; ch < targetChannels; ch++) {
      out[base + ch] = sample;
    }
  }
  return new AudioFrame(out, frame.sampleRate, targetChannels, samplesPerChannel);
}

class FallbackAudioAdapter {
  private inputRate: number | null = null;
  private inputChannels: number | null = null;
  private targetRate: number | null = null;
  private targetChannels: number | null = null;
  private resampler: AudioResampler | null = null;

  push(
    frame: AudioFrame,
    targetRate: number | undefined,
    targetChannels: number | undefined,
  ): AudioFrame[] {
    if (frame.samplesPerChannel <= 0) {
      return [];
    }

    const wantRate =
      typeof targetRate === 'number' && Number.isFinite(targetRate) && targetRate > 0
        ? targetRate
        : frame.sampleRate;
    const wantChannels =
      typeof targetChannels === 'number' && Number.isFinite(targetChannels) && targetChannels > 0
        ? Math.floor(targetChannels)
        : frame.channels;

    if (frame.sampleRate === wantRate && frame.channels === wantChannels) {
      if (this.resampler !== null) {
        this.reset();
      }
      return [frame];
    }

    const channelAdapted = adaptFrameChannels(frame, wantChannels);
    if (channelAdapted.sampleRate === wantRate) {
      if (this.resampler !== null) {
        this.reset();
      }
      return [channelAdapted];
    }

    if (
      this.resampler === null ||
      this.inputRate !== channelAdapted.sampleRate ||
      this.inputChannels !== channelAdapted.channels ||
      this.targetRate !== wantRate ||
      this.targetChannels !== wantChannels
    ) {
      this.reset();
      this.inputRate = channelAdapted.sampleRate;
      this.inputChannels = channelAdapted.channels;
      this.targetRate = wantRate;
      this.targetChannels = wantChannels;
      this.resampler = new AudioResampler(channelAdapted.sampleRate, wantRate, wantChannels);
    }

    return this.resampler.push(channelAdapted).filter((f) => f.samplesPerChannel > 0);
  }

  flush(): AudioFrame[] {
    if (this.resampler === null) {
      return [];
    }
    try {
      return this.resampler.flush().filter((f) => f.samplesPerChannel > 0);
    } finally {
      this.reset();
    }
  }

  reset(): void {
    if (this.resampler !== null) {
      try {
        this.resampler.close();
      } catch {
        // Ignore already-closed native resampler errors.
      }
      this.resampler = null;
    }
    this.inputRate = null;
    this.inputChannels = null;
    this.targetRate = null;
    this.targetChannels = null;
  }
}
