// SPDX-FileCopyrightText: 2024 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { AudioFrame } from '@livekit/rtc-node';
import { ThrowsPromise } from '@livekit/throws-transformer/throws';
import type { TypedEventEmitter as TypedEmitter } from '@livekit/typed-emitter';
import type { Span } from '@opentelemetry/api';
import { EventEmitter } from 'node:events';
import type { ReadableStream } from 'node:stream/web';
import { APIConnectionError, APIError } from '../_exceptions.js';
import { log } from '../log.js';
import type { TTSMetrics } from '../metrics/base.js';
import { DeferredReadableStream } from '../stream/deferred_stream.js';
import { recordException, traceTypes, tracer } from '../telemetry/index.js';
import {
  type APIConnectOptions,
  DEFAULT_API_CONNECT_OPTIONS,
  USERDATA_TTS_STARTED_TIME,
  intervalForRetry,
} from '../types.js';
import { AsyncIterableQueue, delay, mergeFrames, startSoon, toError } from '../utils.js';
import type { TimedString } from '../voice/io.js';
import { emitOutsideProbe, inProbe } from './probe_scope.js';
import {
  type MarkupInfo,
  type SpeechSteeringOptions,
  convertMarkup,
  hasMarkupDialect,
  llmInstructions,
  normalizeMarkup,
  supportedNonverbals,
} from './provider_format.js';

/**
 * SynthesizedAudio is a packet of speech synthesis as returned by the TTS.
 */
export interface SynthesizedAudio {
  /** Request ID (one segment could be made up of multiple requests) */
  requestId: string;
  /** Segment ID, each segment is separated by a flush */
  segmentId: string;
  /** @internal The ID used by the provider when it differs from the logical segment ID. */
  providerRequestId?: string;
  /** Synthesized audio frame */
  frame: AudioFrame;
  /** Current segment of the synthesized audio */
  deltaText?: string;
  /** Whether this is the last frame of the segment (streaming only) */
  final: boolean;
  /**
   * Timed transcripts associated with this audio packet (word-level timestamps).
   */
  timedTranscripts?: TimedString[];
}

/**
 * Describes the capabilities of the TTS provider.
 *
 * @remarks
 * At present, only `streaming` is supplied to this interface, and the framework only supports
 * providers that do have a streaming endpoint.
 */
export interface TTSCapabilities {
  streaming: boolean;
  // Whether this TTS supports aligned transcripts (word-level timestamps).
  alignedTranscript?: boolean;
}

/**
 * Declares TTS markup capabilities for the expressive pipeline.
 *
 * Plugins opt in by overriding {@link TTS.markupProviderKey}: it selects which markup
 * dialect the TTS speaks — what the LLM is taught to write, and how those markers are
 * normalized and lowered to the provider's native syntax before synthesis. Stripping
 * markup back out is not here — the transcript sinks do it provider-agnostically (see
 * `splitAllMarkup`).
 */
export class TTSMarkup {
  #providerKey: () => string;

  /** @internal */
  constructor(providerKey: () => string) {
    this.#providerKey = providerKey;
  }

  /** Key into the shared `provider_format` markup tables, or `''` for none. */
  get providerKey(): string {
    return this.#providerKey();
  }

  /**
   * Whether this voice speaks a markup dialect at all.
   *
   * Allocation-free, unlike testing {@link llmInstructions} for `undefined` — which the
   * expressive gate does once per speech segment.
   */
  get supported(): boolean {
    return hasMarkupDialect(this.providerKey);
  }

  /** The queryable markup matrix for this voice. */
  get info(): MarkupInfo {
    return { nonverbals: supportedNonverbals(this.providerKey) };
  }

  /**
   * Instructions for the LLM describing available markup tags.
   *
   * The framework injects this into the LLM system prompt when expressive mode is active.
   * Returns `undefined` if this TTS has no markup support. When `speechSteering` is given,
   * sounds it disables are omitted from the advertised vocabulary.
   */
  llmInstructions(options: { speechSteering?: SpeechSteeringOptions } = {}): string | undefined {
    return llmInstructions(this.providerKey, options.speechSteering);
  }

  /** Fix common LLM markup mistakes (e.g. unclosed self-closing tags). */
  normalize(text: string): string {
    return normalizeMarkup(this.providerKey, text);
  }

  /**
   * Convert framework-standard markup to the provider's native format.
   *
   * Called before text is sent to the TTS; a no-op when the provider declares no markup.
   * Plugins that use non-XML formats (e.g. square brackets) opt in via
   * {@link TTS.markupProviderKey} so `<expression value="..."/>` becomes native syntax.
   */
  convert(text: string): string {
    return convertMarkup(this.providerKey, text);
  }
}

export interface TTSError {
  type: 'tts_error';
  timestamp: number;
  label: string;
  error: Error;
  recoverable: boolean;
}

/** An inference fallback produced content-bearing synthesis output. @public */
export interface FallbackActivatedEvent {
  /** Inference gateway session that switched to the fallback. */
  sessionId: string;
  /**
   * `fallback` is a model from the caller's `fallback` list; `system_default` is the gateway's
   * default. Values the SDK does not recognize become `unknown`.
   */
  fallbackType: 'unknown' | 'fallback' | 'system_default';
  /** Provider now serving synthesis. */
  provider: string;
  /** Model now serving synthesis. */
  model: string;
  /** Voice now serving synthesis. */
  voice: string;
  /** Why the previous candidate was abandoned. Values the SDK does not recognize become `unknown`. */
  cause: 'unknown' | 'timeout' | 'provider_error' | 'quota_exceeded';
}

export type TTSCallbacks = {
  ['metrics_collected']: (metrics: TTSMetrics) => void;
  ['error']: (error: TTSError) => void;
  ['fallback_activated']: (event: FallbackActivatedEvent) => void;
};

/** Internal queue hook used to observe output synchronously at the producer boundary. */
class ObservedAsyncIterableQueue<T> extends AsyncIterableQueue<T> {
  constructor(private readonly onPut: (item: T) => void) {
    super();
  }

  override put(item: T): void {
    super.put(item);
    this.onPut(item);
  }
}

/**
 * Time at which text was first sent to the TTS provider, captured on both
 * clocks used for TTFB accounting: `time` on the `performance.now()` scale
 * (seconds, stamped on audio frames) and `hrTime` from
 * `process.hrtime.bigint()` (used for metrics durations).
 * @internal
 */
export interface SynthesizeStreamStartedTime {
  time: number;
  hrTime: bigint;
}

/** The text a TTS `FallbackAdapter` recovery check synthesizes, unless the TTS chooses another. */
const DEFAULT_RECOVERY_TEXT = 'Hello world, this is a recovery test.';

/**
 * An instance of a text-to-speech adapter.
 *
 * @remarks
 * This class is abstract, and as such cannot be used directly. Instead, use a provider plugin that
 * exports its own child TTS class, which inherits this class's methods.
 */
export abstract class TTS extends (EventEmitter as new () => TypedEmitter<TTSCallbacks>) {
  #capabilities: TTSCapabilities;
  #sampleRate: number;
  #numChannels: number;
  #markup: TTSMarkup;
  /**
   * Whether expressive is active for the current turn, set by the framework before each
   * synthesis. TTS implementations that tokenize their own input read this to batch into
   * larger chunks (continuous prosody); `false` (the default) means per-sentence chunking.
   * See {@link TTS._setExpressive}.
   */
  #expressive = false;
  abstract label: string;

  /**
   * Listeners run outside a fallback adapter's recovery probe, so what they start is never
   * part of it (see probe_scope.ts).
   */
  override emit<E extends keyof TTSCallbacks>(
    event: E,
    ...args: Parameters<TTSCallbacks[E]>
  ): boolean {
    return emitOutsideProbe(() => super.emit(event, ...args));
  }

  /**
   * The text a TTS `FallbackAdapter` synthesizes to check whether this TTS has recovered. A TTS
   * that needs a different check sentence overrides it.
   * @internal
   */
  _recoveryText(): string {
    return DEFAULT_RECOVERY_TEXT;
  }

  /**
   * Whether this TTS can do chunked synthesis (`synthesize()`). A TTS that only streams returns
   * false, so a TTS `FallbackAdapter` checks it through its stream.
   * @internal
   */
  get _supportsSynthesize(): boolean {
    return true;
  }

  constructor(sampleRate: number, numChannels: number, capabilities: TTSCapabilities) {
    super();
    this.#capabilities = capabilities;
    this.#sampleRate = sampleRate;
    this.#numChannels = numChannels;
    this.#markup = new TTSMarkup(() => this.markupProviderKey());
  }

  /**
   * Key into the shared markup tables, or `''` for none.
   *
   * Plugins override this to opt into markup support; the default (`''`) means no markup
   * instructions, normalization, or conversion are applied. Every {@link TTS.markup} method
   * delegates through this key, so a plugin only needs to override this one method.
   */
  protected markupProviderKey(): string {
    return '';
  }

  /** Access TTS markup capabilities (instructions for the LLM, text conversion). */
  get markup(): TTSMarkup {
    return this.#markup;
  }

  /**
   * Whether expressive is active for the current turn.
   * @internal
   */
  get expressive(): boolean {
    return this.#expressive;
  }

  /**
   * Framework-internal: mark whether expressive is active for this turn.
   *
   * Called by the voice pipeline before each synthesis. TTS implementations widen their
   * input chunking when enabled; a no-op for TTS that don't tokenize their own input.
   *
   * @internal
   */
  _setExpressive(enabled: boolean): void {
    this.#expressive = enabled;
  }

  /** Returns this TTS's capabilities */
  get capabilities(): TTSCapabilities {
    return this.#capabilities;
  }

  /** Returns the sample rate of audio frames returned by this TTS */
  get sampleRate(): number {
    return this.#sampleRate;
  }

  /** Returns the channel count of audio frames returned by this TTS */
  get numChannels(): number {
    return this.#numChannels;
  }

  /**
   * Get the model name/identifier for this TTS instance.
   *
   * @returns The model name if available, "unknown" otherwise.
   *
   * @remarks
   * Plugins should override this property to provide their model information.
   */
  get model(): string {
    return 'unknown';
  }

  /**
   * Get the provider name for this TTS instance.
   *
   * @returns The provider name if available, "unknown" otherwise.
   *
   * @remarks
   * Plugins should override this property to provide their provider information.
   */
  get provider(): string {
    return 'unknown';
  }

  /**
   * Receives text and returns synthesis in the form of a {@link ChunkedStream}
   */
  abstract synthesize(
    text: string,
    connOptions?: APIConnectOptions,
    abortSignal?: AbortSignal,
  ): ChunkedStream;

  /**
   * Returns a {@link SynthesizeStream} that can be used to push text and receive audio data
   *
   * @param options - Optional configuration including connection options
   */
  abstract stream(options?: { connOptions?: APIConnectOptions }): SynthesizeStream;

  /**
   * Open the provider connection ahead of the first synthesis, so it does not pay for the
   * handshake. Best effort and non-blocking. Called by the framework when an agent starts or
   * resumes. Providers without a persistent connection need not override this.
   */
  prewarm(): void {
    return;
  }

  async close(): Promise<void> {
    return;
  }

  /**
   * The providers this TTS delegates to, for an adapter that wraps others. The framework counts
   * its users on the wrapped providers as well, so a provider shared between an adapter and a
   * direct user is released only when both are done.
   *
   * @internal
   */
  get _wrappedTts(): readonly TTS[] {
    return [];
  }

  /**
   * Release idle pooled provider connections without closing the TTS.
   *
   * The framework calls this once nothing uses the TTS any more: every activity and session that
   * uses an instance counts as a user, and the last one to close, or an `Agent.updateOptions`
   * that swaps the instance out, triggers the release. Those connections would otherwise sit idle
   * until the process exits.
   * Nothing in flight is interrupted: an in-flight synthesis keeps its connection, which then
   * closes when it finishes instead of rejoining the pool. The TTS stays usable and reconnects
   * on the next synthesis.
   * Providers without a connection pool need not override this.
   */
  async releaseIdleConnections(): Promise<void> {
    return;
  }
}

/**
 * An instance of a text-to-speech stream, as an asynchronous iterable iterator.
 *
 * @example Looping through frames
 * ```ts
 * for await (const event of stream) {
 *   await source.captureFrame(event.frame);
 * }
 * ```
 *
 * @remarks
 * This class is abstract, and as such cannot be used directly. Instead, use a provider plugin that
 * exports its own child SynthesizeStream class, which inherits this class's methods.
 */
export abstract class SynthesizeStream
  implements AsyncIterableIterator<SynthesizedAudio | typeof SynthesizeStream.END_OF_STREAM>
{
  protected static readonly FLUSH_SENTINEL = Symbol('FLUSH_SENTINEL');
  static readonly END_OF_STREAM = Symbol('END_OF_STREAM');
  protected input = new AsyncIterableQueue<string | typeof SynthesizeStream.FLUSH_SENTINEL>();
  protected queue: AsyncIterableQueue<SynthesizedAudio | typeof SynthesizeStream.END_OF_STREAM> =
    new ObservedAsyncIterableQueue((item) => {
      if (item === SynthesizeStream.END_OF_STREAM) return;
      if (!this.#attemptAudioPushed) {
        this.#attemptAudioPushed = true;
        this.#inputBuffer.length = 0;
      }
      // The attempt span can end before the metrics consumer reads the frame.
      if (item.providerRequestId) this.noteProviderRequestId(item.providerRequestId);
    });
  protected output = new AsyncIterableQueue<
    SynthesizedAudio | typeof SynthesizeStream.END_OF_STREAM
  >();
  protected closed = false;
  /** Wrappers forward provider metrics instead of emitting their own usage. */
  protected emitMetrics = true;
  /**
   * How a retry after a retryable failure gets the caller's input back.
   *
   * - `'replay'` (default): every retry gets a fresh `input` queue holding all text, flushes, and
   *   end of input accepted so far, and later input follows it. `run` must read `this.input`
   *   again for each attempt. No retry happens once the failed attempt emitted audio, since the
   *   replay would speak that audio twice.
   * - `'stream'`: the subclass reads `input` once for the whole stream and replays it to each
   *   attempt itself. `input` is left alone between attempts, and no retry happens once the failed
   *   attempt emitted audio.
   * - `'resume'`: the subclass reads `input` once for the whole stream and resumes after the audio
   *   it already delivered. `input` is left alone, and a retry may follow audio; the subclass must
   *   raise a non-retryable error when a resume would repeat audio.
   */
  protected readonly inputRetryMode: 'replay' | 'stream' | 'resume' = 'replay';
  protected connOptions: APIConnectOptions;
  protected abortController = new AbortController();

  private deferredInputStream: DeferredReadableStream<
    string | typeof SynthesizeStream.FLUSH_SENTINEL
  >;
  private logger = log();

  abstract label: string;

  #tts: TTS;
  #metricsPendingTexts: string[] = [];
  #metricsText = '';
  #monitorMetricsTask?: Promise<void>;
  #ttsRequestSpan?: Span;
  #inputTokens = 0;
  #outputTokens = 0;
  // Deduped provider-known segment ids for the current attempt.
  #providerRequestIds: string[] = [];
  // Current `tts_request_run` span – noteProviderRequestId() updates the
  // attribute on this span as new provider ids become known.
  #currentAttemptSpan?: Span;
  #startedTime?: number;
  #startedHrTime?: bigint;
  #error?: Error;
  /** Created inside a fallback adapter's recovery probe (see probe_scope.ts); decided once, here. */
  #probe = inProbe();
  #attemptAudioPushed = false;
  #inputBuffer: Array<string | typeof SynthesizeStream.FLUSH_SENTINEL> = [];
  #inputEnded = false;

  constructor(tts: TTS, connOptions: APIConnectOptions = DEFAULT_API_CONNECT_OPTIONS) {
    this.#tts = tts;
    // a recovery check retries nothing, whatever retries the TTS asked for
    this.connOptions = this.#probe ? { ...connOptions, maxRetry: 0 } : connOptions;
    this.deferredInputStream = new DeferredReadableStream();
    this.pumpInput();

    this.abortController.signal.addEventListener('abort', () => {
      this.deferredInputStream.detachSource();
      // TODO (AJS-36) clean this up when we refactor with streams
      if (!this.input.closed) this.input.close();
      if (!this.output.closed) this.output.close();
      this.closed = true;
    });

    // this is a hack to immitate asyncio.create_task so that mainTask
    // is run **after** the constructor has finished. Otherwise we get
    // runtime error when trying to access class variables in the
    // `run` method.
    // Ensure `this.output` is closed once mainTask settles, even when
    // `monitorMetrics` never started (no `pushText` was ever called).
    // Without this, consumers iterating the stream hang forever.
    const runMainTask = async () => {
      try {
        await this.mainTask();
      } catch {
        // already surfaced via emitError; swallow to avoid unhandled rejection.
      } finally {
        this.#inputBuffer.length = 0;
        this.queue.close();
        try {
          this.onStreamDone();
        } catch (error) {
          this.logger.error({ error }, 'error in TTS stream completion hook');
        }
        if (this.#monitorMetricsTask) {
          await this.#monitorMetricsTask.catch(() => {});
        }
        if (!this.output.closed) {
          this.output.close();
        }
      }
    };
    startSoon(() => {
      void runMainTask();
    });
  }

  /** The `tts_request` span of this stream, once the main task has opened it. */
  /**
   * The model named in the usage metrics: the TTS's own by default; a fallback adapter's stream
   * reports the instance that actually served, which the adapter's own getters cannot tell once
   * a failed instance recovered while the request was still running.
   */
  protected get responseModel(): string {
    return this.#tts.model;
  }

  /** The provider named in the usage metrics; see `responseModel`. */
  protected get responseProvider(): string {
    return this.#tts.provider;
  }

  protected get ttsRequestSpan(): Span | undefined {
    return this.#ttsRequestSpan;
  }

  private _mainTaskImpl = async (span: Span) => {
    this.#ttsRequestSpan = span;
    span.setAttributes({
      [traceTypes.ATTR_TTS_STREAMING]: true,
      [traceTypes.ATTR_TTS_LABEL]: this.#tts.label,
    });

    for (let i = 0; i < this.connOptions.maxRetry + 1; i++) {
      this.#attemptAudioPushed = false;
      try {
        return await tracer.startActiveSpan(
          async (attemptSpan) => {
            attemptSpan.setAttribute(traceTypes.ATTR_RETRY_COUNT, i);
            this.#providerRequestIds = [];
            this.#currentAttemptSpan = attemptSpan;
            try {
              return await this.run();
            } catch (error) {
              recordException(attemptSpan, toError(error));
              throw error;
            } finally {
              this.#currentAttemptSpan = undefined;
            }
          },
          { name: 'tts_request_run' },
        );
      } catch (error) {
        // A closed stream wants no more audio, so its failed attempt is not retried or reported.
        if (this.abortSignal.aborted) return;
        if (error instanceof APIError) {
          const retryInterval = intervalForRetry(this.connOptions, i);

          if (this.connOptions.maxRetry === 0 || !error.retryable) {
            this.emitError({ error, recoverable: false });
            throw error;
          } else if (i === this.connOptions.maxRetry) {
            this.emitError({ error, recoverable: false });
            throw new APIConnectionError({
              message: `failed to generate TTS completion after ${this.connOptions.maxRetry + 1} attempts`,
              options: { retryable: false },
            });
          } else if (this.#attemptAudioPushed && this.inputRetryMode !== 'resume') {
            this.emitError({ error, recoverable: false });
            this.logger.warn(
              { tts: this.#tts.label, attempt: i + 1, error },
              'failed to synthesize speech after emitting audio, not retrying',
            );
            throw error;
          } else {
            // Don't emit error event for recoverable errors during retry loop
            // to avoid ERR_UNHANDLED_ERROR or premature session termination
            this.resetInputForRetry();
            this.logger.warn(
              { tts: this.#tts.label, attempt: i + 1, error, retryIntervalMs: retryInterval },
              'failed to synthesize speech; retrying',
            );
          }

          if (retryInterval > 0) {
            await delay(retryInterval, { signal: this.abortSignal }).catch(() => {});
          }
          if (this.abortSignal.aborted) return;
        } else {
          this.emitError({ error: toError(error), recoverable: false });
          throw error;
        }
      }
    }
  };

  private mainTask = async () =>
    tracer.startActiveSpan(async (span) => this._mainTaskImpl(span), {
      name: 'tts_request',
      endOnExit: false,
    });

  private emitError({ error, recoverable }: { error: Error; recoverable: boolean }) {
    this.#error = error;
    // a fallback adapter's recovery probe is not the instance's caller's request: its failure
    // stays on the stream, and the adapter decides what it means
    if (this.#probe) return;
    this.#tts.emit('error', {
      type: 'tts_error',
      timestamp: Date.now(),
      label: this.#tts.label,
      error,
      recoverable,
    });
  }

  private resetInputForRetry() {
    if (this.closed || this.inputRetryMode !== 'replay') {
      return;
    }

    // Release any provider task that is still waiting on the failed attempt's
    // input before installing the replay queue. Provider implementations keep
    // the iterator they started with, so replacing this.input alone would
    // strand that task on the old queue.
    if (!this.input.closed) {
      this.input.close();
    }
    this.input = new AsyncIterableQueue<string | typeof SynthesizeStream.FLUSH_SENTINEL>();
    for (const item of this.#inputBuffer) {
      this.input.put(item);
    }
    if (this.#inputEnded) {
      this.input.close();
    }
  }

  /**
   * Record a provider-known id for this stream on the current `tts_request_run`
   * span.
   *
   * Exposed on the span as `lk.provider_request_ids` so users can correlate
   * traces with the provider's server-side logs for debugging. Plugins should
   * call this when the provider-known id becomes available – either the
   * outbound `context_id`/`segment_id` (echoed back by the provider) or a
   * `request_id` / `session_id` returned in a response message. Deduped
   * internally, so calling on every message is fine.
   */
  protected noteProviderRequestId(contextId: string): void {
    if (!contextId || this.#providerRequestIds.includes(contextId)) {
      return;
    }
    this.#providerRequestIds.push(contextId);
    if (this.#currentAttemptSpan && this.#currentAttemptSpan.isRecording()) {
      this.#currentAttemptSpan.setAttribute(
        traceTypes.ATTR_PROVIDER_REQUEST_IDS,
        this.#providerRequestIds,
      );
    }
  }

  /**
   * Mark the time at which text was first sent to the TTS provider for the
   * current segment. Used as the anchor for TTFB so upstream latency (LLM
   * streaming, sentence tokenization) is not attributed to the TTS. Only the
   * first call takes effect; the mark is reset after metrics are emitted for
   * the segment.
   *
   * Plugins should call this right before sending text to the provider.
   * Adapters wrapping another stream may pass that stream's
   * {@link SynthesizeStream.startedTime} to anchor on the wrapped provider.
   */
  protected markStarted(startedTime?: SynthesizeStreamStartedTime): void {
    if (this.#startedTime === undefined) {
      this.#startedTime = startedTime?.time ?? performance.now() / 1000;
      this.#startedHrTime = startedTime?.hrTime ?? process.hrtime.bigint();
    }
  }

  /**
   * Time at which text was first sent to the provider for the current
   * segment, or `undefined` if nothing has been sent (or metrics for the
   * segment were already emitted).
   * @internal
   */
  get startedTime(): SynthesizeStreamStartedTime | undefined {
    if (this.#startedTime === undefined || this.#startedHrTime === undefined) {
      return undefined;
    }
    return { time: this.#startedTime, hrTime: this.#startedHrTime };
  }

  /**
   * The error this stream failed with, if it failed. Iterating a failed stream
   * just ends, and the TTS `error` event doesn't say which stream failed —
   * this does.
   * @internal
   */
  get error(): Error | undefined {
    return this.#error;
  }

  // NOTE(AJS-37): The implementation below uses an AsyncIterableQueue (`this.input`)
  // bridged from a DeferredReadableStream (`this.deferredInputStream`) rather than
  // consuming the stream directly.
  //
  // A full refactor to native Web Streams was considered but is currently deferred.
  //
  // For more context, see the discussion in GitHub issue # 844.
  protected async pumpInput() {
    const reader = this.deferredInputStream.stream.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done || value === SynthesizeStream.FLUSH_SENTINEL) {
          break;
        }
        this.pushText(value);
      }
      this.endInput();
    } catch (error) {
      this.logger.error({ error }, 'error reading deferred input stream');
    } finally {
      reader.releaseLock();
      // Ensure output is closed when the stream ends
      if (!this.#monitorMetricsTask) {
        // No text was received, close the output directly
        this.output.close();
      }
    }
  }

  /**
   * Set token usage for token-based TTS billing (e.g., OpenAI TTS).
   * Plugins should call this method to report token usage.
   */
  protected setTokenUsage({
    inputTokens = 0,
    outputTokens = 0,
  }: { inputTokens?: number; outputTokens?: number } = {}): void {
    this.#inputTokens = inputTokens;
    this.#outputTokens = outputTokens;
  }

  protected async monitorMetrics() {
    let audioDurationMs = 0;
    let ttfb: bigint = BigInt(-1);
    let requestId = '';

    const emit = () => {
      if (this.#startedHrTime === undefined) {
        return;
      }
      if (this.#metricsPendingTexts.length) {
        const text = this.#metricsPendingTexts.shift()!;
        const duration = process.hrtime.bigint() - this.#startedHrTime;
        const roundedAudioDurationMs = Math.round(audioDurationMs);
        const metrics: TTSMetrics = {
          type: 'tts_metrics',
          timestamp: Date.now(),
          requestId,
          ttfbMs: ttfb === BigInt(-1) ? -1 : Math.trunc(Number(ttfb / BigInt(1000000))),
          durationMs: Math.trunc(Number(duration / BigInt(1000000))),
          charactersCount: text.length,
          audioDurationMs: roundedAudioDurationMs,
          cancelled: this.abortController.signal.aborted,
          label: this.#tts.label,
          inputTokens: this.#inputTokens,
          outputTokens: this.#outputTokens,
          streamed: true,
          metadata: {
            modelProvider: this.responseProvider,
            modelName: this.responseModel,
          },
        };
        if (this.emitMetrics) {
          this.#ttsRequestSpan?.setAttribute(traceTypes.ATTR_TTS_METRICS, JSON.stringify(metrics));
          this.#tts.emit('metrics_collected', metrics);
        }

        // Reset token usage after emitting metrics for the next segment
        this.#inputTokens = 0;
        this.#outputTokens = 0;
        this.#startedTime = undefined;
        this.#startedHrTime = undefined;
        ttfb = BigInt(-1);
        audioDurationMs = 0;
      }
    };

    for await (const audio of this.queue) {
      if (this.abortController.signal.aborted) {
        break;
      }
      if (audio === SynthesizeStream.END_OF_STREAM) {
        this.output.put(audio);
        continue;
      }
      if (this.#startedTime !== undefined) {
        audio.frame.userdata[USERDATA_TTS_STARTED_TIME] = this.#startedTime;
      }
      this.output.put(audio);
      requestId = audio.requestId;
      // For providers without an explicit wire ID, use the segment ID as before.
      if (!audio.providerRequestId && audio.segmentId) {
        this.noteProviderRequestId(audio.segmentId);
      }
      if (ttfb === BigInt(-1) && this.#startedHrTime !== undefined) {
        ttfb = process.hrtime.bigint() - this.#startedHrTime;
      }
      // TODO(AJS-102): use frame.durationMs once available in rtc-node
      audioDurationMs += (audio.frame.samplesPerChannel / audio.frame.sampleRate) * 1000;
      if (audio.final) {
        emit();
      }
    }

    if (requestId) {
      emit();
    }

    if (this.#ttsRequestSpan) {
      this.#ttsRequestSpan.end();
      this.#ttsRequestSpan = undefined;
    }
  }

  /**
   * Called exactly once after the entire logical stream retry loop terminates.
   *
   * This runs after success, explicit close or abort, nonretryable failure, or exhausted retries,
   * but never between provider attempts. Subclasses may override it for whole-stream cleanup.
   */
  protected onStreamDone(): void {}

  protected abstract run(): Promise<void>;

  updateInputStream(text: ReadableStream<string>) {
    this.deferredInputStream.setSource(text);
  }

  /** Push a string of text to the TTS */
  /** @deprecated Use `updateInputStream` instead */
  pushText(text: string) {
    if (!this.#monitorMetricsTask) {
      this.#monitorMetricsTask = this.monitorMetrics();
      // Close output when metrics task completes
      this.#monitorMetricsTask.finally(() => this.output.close());
    }
    this.#metricsText += text;
    this.writeInput(text);
  }

  /** Flush the TTS, causing it to process all pending text */
  flush() {
    if (this.#metricsText) {
      this.#metricsPendingTexts.push(this.#metricsText);
      this.#metricsText = '';
    }

    this.writeInput(SynthesizeStream.FLUSH_SENTINEL);
  }

  /** Mark the input as ended and forbid additional pushes */
  endInput() {
    if (this.#inputEnded || this.closed) {
      return;
    }

    this.flush();
    this.closeInput();
  }

  /**
   * Send text or a flush marker to the current attempt and buffer it while replay is possible.
   * Subclasses that override `flush` or `endInput` use this instead of writing to `input` directly.
   */
  protected writeInput(item: string | typeof SynthesizeStream.FLUSH_SENTINEL): void {
    if (this.#inputEnded || this.closed) {
      // Stream was aborted/closed, silently skip
      return;
    }

    if (
      this.inputRetryMode === 'replay' &&
      !this.#attemptAudioPushed &&
      this.connOptions.maxRetry > 0
    ) {
      this.#inputBuffer.push(item);
    }
    // An attempt may have closed its queue while it tears down after a
    // retryable failure. Keep accepting logical stream input into the replay
    // buffer; resetInputForRetry() will place it on the next attempt's queue.
    if (!this.input.closed) {
      this.input.put(item);
    }
  }

  /**
   * End the input of the current attempt and of any retry. Subclasses that override `endInput`
   * use this instead of closing `input` directly.
   */
  protected closeInput(): void {
    if (this.#inputEnded || this.closed) {
      return;
    }

    this.#inputEnded = true;
    if (!this.input.closed) {
      this.input.close();
    }
  }

  next(): Promise<IteratorResult<SynthesizedAudio | typeof SynthesizeStream.END_OF_STREAM>> {
    return this.output.next();
  }

  get abortSignal(): AbortSignal {
    return this.abortController.signal;
  }

  /** Close both the input and output of the TTS stream */
  close() {
    this.abortController.abort();
  }

  [Symbol.asyncIterator](): SynthesizeStream {
    return this;
  }
}

/**
 * An instance of a text-to-speech response, as an asynchronous iterable iterator.
 *
 * @example Looping through frames
 * ```ts
 * for await (const event of stream) {
 *   await source.captureFrame(event.frame);
 * }
 * ```
 *
 * @remarks
 * This class is abstract, and as such cannot be used directly. Instead, use a provider plugin that
 * exports its own child ChunkedStream class, which inherits this class's methods.
 */
export abstract class ChunkedStream implements AsyncIterableIterator<SynthesizedAudio> {
  protected queue = new AsyncIterableQueue<SynthesizedAudio>();
  protected output = new AsyncIterableQueue<SynthesizedAudio>();
  protected closed = false;
  /** Wrappers forward provider metrics instead of emitting their own usage. */
  protected emitMetrics = true;
  abstract label: string;
  #text: string;
  #tts: TTS;
  #ttsRequestSpan?: Span;
  private _connOptions: APIConnectOptions;
  private logger = log();
  #inputTokens = 0;
  #outputTokens = 0;
  #startedTime: number;
  #error?: Error;
  /** Created inside a fallback adapter's recovery probe (see probe_scope.ts); decided once, here. */
  #probe = inProbe();
  #metricsQueue = new AsyncIterableQueue<SynthesizedAudio>();

  protected abortController = new AbortController();

  constructor(
    text: string,
    tts: TTS,
    connOptions: APIConnectOptions = DEFAULT_API_CONNECT_OPTIONS,
    abortSignal?: AbortSignal,
  ) {
    this.#text = text;
    this.#tts = tts;
    // a recovery check retries nothing, whatever retries the TTS asked for
    this._connOptions = this.#probe ? { ...connOptions, maxRetry: 0 } : connOptions;
    this.#startedTime = performance.now() / 1000;

    if (abortSignal) {
      abortSignal.addEventListener('abort', () => this.abortController.abort(), { once: true });
    }

    this.monitorMetrics();

    // this is a hack to immitate asyncio.create_task so that mainTask
    // is run **after** the constructor has finished. Otherwise we get
    // runtime error when trying to access class variables in the
    // `run` method.
    ThrowsPromise.resolve().then(() =>
      this.mainTask()
        .finally(() => this.#metricsQueue.close())
        // already surfaced via emitError; swallow to avoid unhandled rejection.
        .catch(() => {}),
    );
  }

  private drainAttemptQueue(attemptQueue: AsyncIterableQueue<SynthesizedAudio>): Promise<void> {
    return ThrowsPromise.resolve().then(async () => {
      for await (const audio of attemptQueue) {
        if (!this.#metricsQueue.closed) {
          this.#metricsQueue.put(audio);
        }
      }
    });
  }

  /** The `tts_request` span of this stream, once the main task has opened it. */
  /**
   * The model named in the usage metrics: the TTS's own by default; a fallback adapter's stream
   * reports the instance that actually served, which the adapter's own getters cannot tell once
   * a failed instance recovered while the request was still running.
   */
  protected get responseModel(): string {
    return this.#tts.model;
  }

  /** The provider named in the usage metrics; see `responseModel`. */
  protected get responseProvider(): string {
    return this.#tts.provider;
  }

  protected get ttsRequestSpan(): Span | undefined {
    return this.#ttsRequestSpan;
  }

  private _mainTaskImpl = async (span: Span) => {
    this.#ttsRequestSpan = span;
    span.setAttributes({
      [traceTypes.ATTR_TTS_STREAMING]: false,
      [traceTypes.ATTR_TTS_LABEL]: this.#tts.label,
    });

    for (let i = 0; i < this._connOptions.maxRetry + 1; i++) {
      const attemptQueue = new AsyncIterableQueue<SynthesizedAudio>();
      this.queue = attemptQueue;
      const drainAttemptQueue = this.drainAttemptQueue(attemptQueue);

      try {
        const result = await tracer.startActiveSpan(
          async (attemptSpan) => {
            attemptSpan.setAttribute(traceTypes.ATTR_RETRY_COUNT, i);
            try {
              return await this.run();
            } catch (error) {
              recordException(attemptSpan, toError(error));
              throw error;
            }
          },
          { name: 'tts_request_run' },
        );
        if (!attemptQueue.closed) {
          attemptQueue.close();
        }
        await drainAttemptQueue;
        return result;
      } catch (error) {
        if (!attemptQueue.closed) {
          attemptQueue.close();
        }
        await drainAttemptQueue;

        if (error instanceof APIError) {
          const shouldRetry =
            error.retryable && this._connOptions.maxRetry > 0 && i < this._connOptions.maxRetry;

          if (!shouldRetry) {
            this.emitError({ error, recoverable: false });
            throw error;
          }

          const retryInterval = intervalForRetry(this._connOptions, i);
          // Don't emit error event for recoverable errors during retry loop
          // to avoid ERR_UNHANDLED_ERROR or premature session termination
          this.logger.warn(
            { tts: this.#tts.label, attempt: i + 1, error, retryIntervalMs: retryInterval },
            'failed to generate TTS completion; retrying',
          );

          if (retryInterval > 0) {
            await delay(retryInterval);
          }
        } else {
          this.emitError({ error: toError(error), recoverable: false });
          throw error;
        }
      }
    }
  };

  private async mainTask() {
    return tracer.startActiveSpan(async (span) => this._mainTaskImpl(span), {
      name: 'tts_request',
      endOnExit: false,
    });
  }

  private emitError({ error, recoverable }: { error: Error; recoverable: boolean }) {
    this.#error = error;
    // a fallback adapter's recovery probe is not the instance's caller's request: its failure
    // stays on the stream, and the adapter decides what it means
    if (this.#probe) return;
    this.#tts.emit('error', {
      type: 'tts_error',
      timestamp: Date.now(),
      label: this.#tts.label,
      error,
      recoverable,
    });
  }

  protected abstract run(): Promise<void>;

  get inputText(): string {
    return this.#text;
  }

  get abortSignal(): AbortSignal {
    return this.abortController.signal;
  }

  /**
   * The error this stream failed with, if it failed. Iterating a failed stream
   * just ends, and the TTS `error` event doesn't say which stream failed —
   * this does.
   * @internal
   */
  get error(): Error | undefined {
    return this.#error;
  }

  /**
   * Set token usage for token-based TTS billing (e.g., OpenAI TTS).
   * Plugins should call this method to report token usage.
   */
  protected setTokenUsage({
    inputTokens = 0,
    outputTokens = 0,
  }: { inputTokens?: number; outputTokens?: number } = {}): void {
    this.#inputTokens = inputTokens;
    this.#outputTokens = outputTokens;
  }

  protected async monitorMetrics() {
    const startTime = process.hrtime.bigint();
    let audioDurationMs = 0;
    let ttfb: bigint = BigInt(-1);
    let requestId = '';

    for await (const audio of this.#metricsQueue) {
      audio.frame.userdata[USERDATA_TTS_STARTED_TIME] = this.#startedTime;
      this.output.put(audio);
      requestId = audio.requestId;
      if (ttfb === BigInt(-1)) {
        ttfb = process.hrtime.bigint() - startTime;
      }
      audioDurationMs += (audio.frame.samplesPerChannel / audio.frame.sampleRate) * 1000;
    }
    this.output.close();

    const duration = process.hrtime.bigint() - startTime;
    const metrics: TTSMetrics = {
      type: 'tts_metrics',
      timestamp: Date.now(),
      requestId,
      ttfbMs: ttfb === BigInt(-1) ? -1 : Math.trunc(Number(ttfb / BigInt(1000000))),
      durationMs: Math.trunc(Number(duration / BigInt(1000000))),
      charactersCount: this.#text.length,
      audioDurationMs: Math.round(audioDurationMs),
      cancelled: false, // TODO(AJS-186): support ChunkedStream with 1.0 - add this.abortController.signal.aborted here
      label: this.#tts.label,
      inputTokens: this.#inputTokens,
      outputTokens: this.#outputTokens,
      streamed: false,
      metadata: {
        modelProvider: this.responseProvider,
        modelName: this.responseModel,
      },
    };

    if (this.#ttsRequestSpan) {
      if (this.emitMetrics) {
        this.#ttsRequestSpan.setAttribute(traceTypes.ATTR_TTS_METRICS, JSON.stringify(metrics));
      }
      this.#ttsRequestSpan.end();
      this.#ttsRequestSpan = undefined;
    }

    if (this.emitMetrics) {
      this.#tts.emit('metrics_collected', metrics);
    }
  }

  /** Collect every frame into one in a single call */
  async collect(): Promise<AudioFrame> {
    const frames = [];
    for await (const event of this) {
      frames.push(event.frame);
    }
    return mergeFrames(frames);
  }

  next(): Promise<IteratorResult<SynthesizedAudio>> {
    return this.output.next();
  }

  /** Close both the input and output of the TTS stream */
  close() {
    if (!this.queue.closed) this.queue.close();
    if (!this.#metricsQueue.closed) this.#metricsQueue.close();
    if (!this.abortController.signal.aborted) this.abortController.abort();
    this.closed = true;
  }

  [Symbol.asyncIterator](): ChunkedStream {
    return this;
  }
}
