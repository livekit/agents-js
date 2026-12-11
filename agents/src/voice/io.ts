// SPDX-FileCopyrightText: 2025 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { AudioFrame } from '@livekit/rtc-node';
import { AsyncLocalStorage } from 'node:async_hooks';
import { EventEmitter } from 'node:events';
import type { ReadableStream } from 'node:stream/web';
import type { ChatContext } from '../llm/chat_context.js';
import type { ChatChunk } from '../llm/llm.js';
import type { ToolContext } from '../llm/tool_context.js';
import { log } from '../log.js';
import { MultiInputStream } from '../stream/multi_input_stream.js';
import type { SpeechEvent } from '../stt/stt.js';
import type { STT, SpeechStream } from '../stt/stt.js';
import type { FlushSentinel } from '../types.js';
import { Future } from '../utils.js';
import type { ModelSettings } from './agent.js';

export type STTNode = (
  audio: ReadableStream<AudioFrame> | AsyncIterable<AudioFrame>,
  modelSettings: ModelSettings,
) => Promise<ReadableStream<SpeechEvent | string> | null>;

/** @internal */
export interface STTStreamRegistration {
  /** `audio` is the input the node gave the stream, so the pipeline can tell it is unwrapped. */
  register(stream: SpeechStream, stt: STT, audio: ReadableStream<AudioFrame>): void;
  unregister(stream: SpeechStream): void;
}

/** @internal */
export const sttStreamRegistration = new AsyncLocalStorage<STTStreamRegistration>();

export type LLMNode = (
  chatCtx: ChatContext,
  toolCtx: ToolContext,
  modelSettings: ModelSettings,
) => Promise<ReadableStream<ChatChunk | string | FlushSentinel> | null>;

export type TTSNode = (
  text: ReadableStream<string> | AsyncIterable<string>,
  modelSettings: ModelSettings,
) => Promise<ReadableStream<AudioFrame> | null>;

/**
 * Symbol used to identify TimedString objects.
 */
export const TIMED_STRING_SYMBOL = Symbol.for('lk.TimedString');

/**
 * A string with optional start and end timestamps for word-level alignment.
 */
export interface TimedString {
  readonly [TIMED_STRING_SYMBOL]: true;
  text: string;
  startTime?: number; // seconds
  endTime?: number; // seconds
  confidence?: number;
  startTimeOffset?: number;
  speakerId?: string | null;
}

/**
 * Factory function to create a TimedString object.
 */
export function createTimedString(opts: {
  text: string;
  startTime?: number;
  endTime?: number;
  confidence?: number;
  startTimeOffset?: number;
  speakerId?: string | null;
}): TimedString {
  return {
    [TIMED_STRING_SYMBOL]: true,
    text: opts.text,
    startTime: opts.startTime,
    endTime: opts.endTime,
    confidence: opts.confidence,
    startTimeOffset: opts.startTimeOffset,
    speakerId: opts.speakerId ?? null,
  };
}

/**
 * Type guard to check if a value is a TimedString.
 */
export function isTimedString(value: unknown): value is TimedString {
  return (
    typeof value === 'object' &&
    value !== null &&
    TIMED_STRING_SYMBOL in value &&
    (value as TimedString)[TIMED_STRING_SYMBOL] === true
  );
}

export interface AudioOutputCapabilities {
  /** Whether this output supports pause/resume functionality */
  pause: boolean;
}

export abstract class AudioInput {
  protected multiStream: MultiInputStream<AudioFrame> = new MultiInputStream<AudioFrame>();

  get stream(): ReadableStream<AudioFrame> {
    return this.multiStream.stream;
  }

  async close(): Promise<void> {
    await this.multiStream.close();
  }

  /**
   * Framework-owned attach-state transition used by {@link AgentInput.setAudioEnabled}.
   * Subclasses that gate frames (or wrap another {@link AudioInput}) should override
   * this — not only {@link onAttached}/{@link onDetached} — so mute still works when
   * lifecycle hooks omit `super`.
   * @internal
   */
  setAttached(_attached: boolean): void {}

  /** Lifecycle hook invoked after {@link setAttached}(true). */
  onAttached(): void {}

  /** Lifecycle hook invoked after {@link setAttached}(false). */
  onDetached(): void {}
}

export abstract class AudioOutput extends EventEmitter {
  static readonly EVENT_PLAYBACK_STARTED = 'playbackStarted';
  static readonly EVENT_PLAYBACK_FINISHED = 'playbackFinished';
  static readonly EVENT_PLAYBACK_PROGRESSED = 'playbackProgressed';

  private playbackFinishedFuture: Future<void> = new Future();
  private _capturing: boolean = false;
  private playbackFinishedCount: number = 0;
  private playbackSegmentsCount: number = 0;
  private attached = false;
  private lastPlaybackEvent: PlaybackFinishedEvent = {
    playbackPosition: 0,
    interrupted: false,
  };
  protected logger = log();
  protected readonly capabilities: AudioOutputCapabilities;
  protected _nextInChain?: AudioOutput;
  private onNextPlaybackStarted = (ev: PlaybackStartedEvent) => this.forwardNextPlaybackStarted(ev);
  private onNextPlaybackFinished = (ev: PlaybackFinishedEvent) =>
    this.forwardNextPlaybackFinished(ev);
  private onNextPlaybackProgressed = (ev: PlaybackProgressedEvent) =>
    this.forwardNextPlaybackProgressed(ev);

  constructor(
    public sampleRate?: number,
    nextInChain?: AudioOutput,
    capabilities: AudioOutputCapabilities = { pause: false },
  ) {
    super();
    this.capabilities = capabilities;

    this._nextInChain = nextInChain;
    this.attachNextListeners(nextInChain);
  }

  get nextInChain(): AudioOutput | undefined {
    return this._nextInChain;
  }

  protected forwardNextPlaybackStarted(ev: PlaybackStartedEvent): void {
    this.onPlaybackStarted(ev.createdAt);
  }

  protected forwardNextPlaybackFinished(ev: PlaybackFinishedEvent): void {
    this.onPlaybackFinished(ev);
  }

  protected forwardNextPlaybackProgressed(ev: PlaybackProgressedEvent): void {
    this.onPlaybackProgressed(ev);
  }

  protected attachNextListeners(next: AudioOutput | undefined): void {
    next?.on(AudioOutput.EVENT_PLAYBACK_STARTED, this.onNextPlaybackStarted);
    next?.on(AudioOutput.EVENT_PLAYBACK_FINISHED, this.onNextPlaybackFinished);
    next?.on(AudioOutput.EVENT_PLAYBACK_PROGRESSED, this.onNextPlaybackProgressed);
  }

  protected detachNextListeners(next: AudioOutput | undefined): void {
    next?.off(AudioOutput.EVENT_PLAYBACK_STARTED, this.onNextPlaybackStarted);
    next?.off(AudioOutput.EVENT_PLAYBACK_FINISHED, this.onNextPlaybackFinished);
    next?.off(AudioOutput.EVENT_PLAYBACK_PROGRESSED, this.onNextPlaybackProgressed);
  }

  /**
   * Whether this output and all outputs in the chain support pause/resume.
   */
  get canPause(): boolean {
    return this.capabilities.pause && (this.nextInChain?.canPause ?? true);
  }

  /** @internal Whether the playback start event can be emitted before playback. */
  get _playbackStartIsEstimated(): boolean {
    return this.nextInChain?._playbackStartIsEstimated ?? false;
  }

  /**
   * Capture an audio frame for playback, frames can be pushed faster than real-time
   */
  async captureFrame(_frame: AudioFrame): Promise<void> {
    if (!this._capturing) {
      this._capturing = true;
      this.playbackSegmentsCount++;
    }
  }

  /**
   * Wait for the past audio segments to finish playing out.
   *
   * @returns The event that was emitted when the audio finished playing out (only the last segment information)
   */
  async waitForPlayout(): Promise<PlaybackFinishedEvent> {
    const target = this.playbackSegmentsCount;

    while (this.playbackFinishedCount < target) {
      await this.playbackFinishedFuture.await;
      this.playbackFinishedFuture = new Future();
    }

    return this.lastPlaybackEvent;
  }

  /**
   * Playback segments captured but not yet finished. Used by chained outputs to detect and
   * reconcile a segment-count drift against the next output in the chain.
   * @internal
   */
  get pendingPlayoutSegments(): number {
    return this.playbackSegmentsCount - this.playbackFinishedCount;
  }

  /**
   * Monotonic count of playback segments ever captured. Lets chained outputs detect — free of
   * races with concurrent finishes — whether this output accepted a segment they forwarded.
   * @internal
   */
  get capturedPlayoutSegments(): number {
    return this.playbackSegmentsCount;
  }

  /**
   * Called when playback actually starts (first frame is sent to output).
   * Developers building audio sinks should call this when the first frame is captured.
   */
  onPlaybackStarted(createdAt: number): void {
    this.emit(AudioOutput.EVENT_PLAYBACK_STARTED, { createdAt } as PlaybackStartedEvent);
  }

  /**
   * Report a stretch of the current segment that has played.
   *
   * Sinks that own their playback device report one run at a time; one that reports nothing is
   * described by its segment endpoints instead.
   */
  onPlaybackProgressed(ev: PlaybackProgressedEvent): void {
    this.emit(AudioOutput.EVENT_PLAYBACK_PROGRESSED, ev);
  }

  /**
   * Developers building audio sinks must call this method when a playback/segment is finished.
   * Segments are segmented by calls to flush() or clearBuffer()
   */
  onPlaybackFinished(options: PlaybackFinishedEvent) {
    if (this.playbackFinishedCount >= this.playbackSegmentsCount) {
      this.logger.warn('playback_finished called more times than playback segments were captured');
      return;
    }

    this.lastPlaybackEvent = options;
    this.playbackFinishedCount++;
    this.playbackFinishedFuture.resolve();
    this.emit(AudioOutput.EVENT_PLAYBACK_FINISHED, options);
  }

  flush(): void {
    this._capturing = false;
  }

  /** @internal */
  _markInputTruncated(): void {
    this.nextInChain?._markInputTruncated();
  }

  /**
   * Forget the segment currently being captured, without treating it as a flush boundary.
   *
   * For an output whose open segment was abandoned rather than flushed — e.g. a capture threw and
   * the segment has already been reported finished. Without this the output keeps believing a
   * segment is open, so the next `captureFrame` silently joins a segment that no longer exists
   * instead of counting a new one.
   * @internal
   */
  abandonOpenSegment(): void {
    this._capturing = false;
  }

  /**
   * Clear the buffer, stopping playback immediately
   */
  abstract clearBuffer(): void;

  onAttached(): void {
    this.attached = true;
    if (this.nextInChain) {
      this.nextInChain.onAttached();
    }
  }

  onDetached(): void {
    this.attached = false;
    if (this.nextInChain) {
      this.nextInChain.onDetached();
    }
  }

  /**
   * Pause the audio playback
   */
  pause(): void {
    if (this.nextInChain) {
      this.nextInChain.pause();
    }
  }

  /**
   * Resume the audio playback
   */
  resume(): void {
    if (this.nextInChain) {
      this.nextInChain.resume();
    }
  }

  /** Replace the leaf below this wrapper, preserving the wrapper itself. @internal */
  _replaceAudioTail(sink: AudioOutput): boolean {
    const next = this._nextInChain;
    if (!next) return false;
    if (next._replaceAudioTail(sink)) return true;

    if (next.pendingPlayoutSegments > 0) {
      if (this.pendingPlayoutSegments > 0) this.flush();
      next.clearBuffer();
      // Some sinks report their interrupted finish asynchronously. Detaching them below means
      // that late event can no longer settle this wrapper, so close its open segment here.
      if (this.pendingPlayoutSegments > 0) {
        this.onPlaybackFinished({ playbackPosition: 0, interrupted: true });
      }
      this.abandonOpenSegment();
    }
    this.detachNextListeners(next);
    if (this.attached) next.onDetached();
    this._nextInChain = sink;
    this.attachNextListeners(sink);
    if (this.attached) sink.onAttached();
    return true;
  }
}

export interface PlaybackFinishedEvent {
  /** How much of the audio was played back, in seconds */
  playbackPosition: number;
  /** True if playback was interrupted (clearBuffer() was called) */
  interrupted: boolean;
  /**
   * Transcript synced with playback; may be partial if the audio was interrupted.
   * When undefined, the transcript is not synchronized with the playback.
   */
  synchronizedTranscript?: string;
}

export interface PlaybackStartedEvent {
  /** The timestamp (Date.now()) when the playback started */
  createdAt: number;
}

/**
 * A stretch of the current segment that has played.
 *
 * Reported once the audio can no longer be discarded, so it is never revised.
 */
export interface PlaybackProgressedEvent {
  /** The timestamp (Date.now()) at which this stretch began to play */
  startedAt: number;
  /** Where it starts in the audio captured for the current segment, in milliseconds */
  offset: number;
  /** How much of it played, in milliseconds */
  duration: number;
}

export abstract class TextOutput {
  constructor(protected readonly nextInChain?: TextOutput) {}

  abstract captureText(text: string | TimedString): Promise<void>;

  /**
   * Mark the current text segment as complete (e.g LLM generation is complete)
   */
  abstract flush(): void;

  onAttached(): void {
    if (this.nextInChain) {
      this.nextInChain.onAttached();
    }
  }

  onDetached(): void {
    if (this.nextInChain) {
      this.nextInChain.onDetached();
    }
  }
}

export class AgentInput {
  private _audioStream: AudioInput | null = null;
  // enabled by default
  private _audioEnabled: boolean = true;

  constructor(
    private readonly audioChanged: () => void,
    private readonly audioEnabledChanged?: (enabled: boolean) => void,
  ) {}

  setAudioEnabled(enable: boolean): void {
    if (enable === this._audioEnabled) {
      return;
    }

    this._audioEnabled = enable;
    this.audioEnabledChanged?.(enable);

    if (!this._audioStream) {
      return;
    }

    this.applyAudioAttachState(this._audioStream, enable);
  }

  get audioEnabled(): boolean {
    return this._audioEnabled;
  }

  get audio(): AudioInput | null {
    return this._audioStream;
  }

  set audio(stream: AudioInput | null) {
    if (stream === this._audioStream) {
      return;
    }

    if (this._audioStream) {
      this.applyAudioAttachState(this._audioStream, false);
    }

    this._audioStream = stream;
    this.audioChanged();

    if (this._audioStream) {
      this.applyAudioAttachState(this._audioStream, this._audioEnabled);
    }
  }

  private applyAudioAttachState(stream: AudioInput, attached: boolean): void {
    stream.setAttached(attached);
    if (attached) {
      stream.onAttached();
    } else {
      stream.onDetached();
    }
  }
}

export class AgentOutput {
  private _audioSink: AudioOutput | null = null;
  private _transcriptionSink: TextOutput | null = null;
  private _audioEnabled: boolean = true;
  private _transcriptionEnabled: boolean = true;

  constructor(
    private readonly audioChanged: () => void,
    private readonly transcriptionChanged: () => void,
  ) {}

  setAudioEnabled(enabled: boolean): void {
    if (enabled === this._audioEnabled) {
      return;
    }

    this._audioEnabled = enabled;

    if (!this._audioSink) {
      return;
    }

    if (enabled) {
      this._audioSink.onAttached();
    } else {
      this._audioSink.onDetached();
    }
  }

  setTranscriptionEnabled(enabled: boolean): void {
    if (enabled === this._transcriptionEnabled) {
      return;
    }

    this._transcriptionEnabled = enabled;

    if (!this._transcriptionSink) {
      return;
    }

    if (enabled) {
      this._transcriptionSink.onAttached();
    } else {
      this._transcriptionSink.onDetached();
    }
  }

  get audioEnabled(): boolean {
    return this._audioEnabled;
  }

  get transcriptionEnabled(): boolean {
    return this._transcriptionEnabled;
  }

  get audio(): AudioOutput | null {
    return this._audioSink;
  }

  set audio(sink: AudioOutput | null) {
    if (sink === this._audioSink) {
      return;
    }

    if (this._audioSink) {
      this._audioSink.onDetached();
    }

    this._audioSink = sink;
    this.audioChanged();

    if (this._audioSink) {
      this._audioSink.onAttached();
    }
  }

  /** Replace the leaf audio sink while preserving wrappers such as recorders. */
  replaceAudioTail(sink: AudioOutput): void {
    if (!this._audioSink?._replaceAudioTail(sink)) this.audio = sink;
  }

  get transcription(): TextOutput | null {
    return this._transcriptionSink;
  }

  set transcription(sink: TextOutput | null) {
    if (sink === this._transcriptionSink) {
      return;
    }

    if (this._transcriptionSink) {
      this._transcriptionSink.onDetached();
    }

    this._transcriptionSink = sink;
    this.transcriptionChanged();

    if (this._transcriptionSink) {
      this._transcriptionSink.onAttached();
    }
  }
}
