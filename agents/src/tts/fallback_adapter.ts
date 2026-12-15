// SPDX-FileCopyrightText: 2025 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { AudioResampler } from '@livekit/rtc-node';
import { type Throws, ThrowsPromise } from '@livekit/throws-transformer/throws';
import { type Attributes, type Span, trace } from '@opentelemetry/api';
import { AsyncLocalStorage } from 'node:async_hooks';
import { APIConnectionError, APIError } from '../_exceptions.js';
import { log } from '../log.js';
import type { TTSMetrics } from '../metrics/base.js';
import * as traceTypes from '../telemetry/trace_types.js';
import { blingfire } from '../tokenize/index.js';
import { type APIConnectOptions, DEFAULT_API_CONNECT_OPTIONS } from '../types.js';
import { Task, cancelAndWait } from '../utils.js';
import { StreamAdapter } from './stream_adapter.js';
import {
  ChunkedStream,
  type FallbackActivatedEvent,
  SynthesizeStream,
  TTS,
  type TTSCapabilities,
} from './tts.js';

/**
 * Internal status tracking for each TTS instance.
 * @internal
 */
interface TTSStatus {
  available: boolean;
  recoveringTask: Task<void> | null;
  /** User attempts in flight; recovery probes discard their audio, so their notices aren't forwarded. */
  serving: number;
  /**
   * The latest user attempt that selected this instance and has not failed (sticky routing);
   * shared by the synthesize and stream paths. 0 when there is none.
   */
  selectionId: number;
}

/**
 * Options for creating a FallbackAdapter.
 */
export interface FallbackAdapterOptions {
  /** List of TTS instances to use for fallback (in priority order). At least one is required. */
  ttsInstances: TTS[];
  /** Number of internal retries per TTS instance before moving to the next one. Defaults to 2. */
  maxRetryPerTTS?: number;
  /** Delay in milliseconds before attempting to recover a failed TTS instance. Defaults to 1000. */
  recoveryDelayMs?: number;
  /**
   * Keep using the current TTS until it fails, even if a higher-priority TTS recovers. On
   * failure, try the remaining TTS instances in the given order. Defaults to false.
   */
  sticky?: boolean;
}

/**
 * Event emitted when a TTS instance's availability changes.
 */
export interface AvailabilityChangedEvent {
  /** The TTS instance whose availability changed. */
  tts: TTS;
  /** Whether the TTS instance is now available. */
  available: boolean;
}

const DEFAULT_FALLBACK_API_CONNECT_OPTIONS: APIConnectOptions = {
  maxRetry: 0,
  timeoutMs: DEFAULT_API_CONNECT_OPTIONS.timeoutMs,
  retryIntervalMs: DEFAULT_API_CONNECT_OPTIONS.retryIntervalMs,
};

const FORWARD_POLL_MS = 10;

/**
 * Set inside a recovery probe. The probe's streams inherit it, so an event a child emits from
 * one of them (its metrics, a fallback notice) can be told apart from one a user request
 * caused, even while the same instance serves a request. A child's listeners run inside it
 * too, so every request made through the adapter starts outside it (see `startRequest`): one
 * a listener starts from a probe's event is a real request.
 */
const inRecoveryProbe = new AsyncLocalStorage<true>();

/**
 * Above 0 only while an adapter itself calls an instance's `stream()` or `synthesize()`: for a
 * probe, or for a request it is serving.
 */
let ownCallDepth = 0;

/**
 * An adapter's own call to one of its instances, which stays in whatever scope it runs in: a
 * probe's call, or one a request makes from inside a probe of an outer adapter, at any depth.
 */
function ownCall<T>(call: () => T): T {
  ownCallDepth++;
  try {
    return call();
  } finally {
    ownCallDepth--;
  }
}

/**
 * Starts an adapter request outside the probe scope, unless an adapter's own call makes it: an
 * outer adapter calling this one as its instance, whose probe, if any, this request is part of.
 */
function startRequest<T>(create: () => T): T {
  return ownCallDepth > 0 ? create() : inRecoveryProbe.exit(create);
}

/**
 * Agent Fallback Adapter for TTS. Manages multiple TTS instances, providing automatic fallback between providers.
 *
 * When the primary TTS fails, it automatically switches to the next available provider in the list.
 * Failed providers are monitored in the background and restored when they recover.
 *
 * Features:
 * - Automatic failover to backup TTS providers on failure
 * - Background health checks to restore recovered providers
 * - Automatic audio resampling when TTS providers have different sample rates
 * - Support for both streaming and non-streaming TTS providers
 *
 * @example
 * ```typescript
 * import { FallbackAdapter } from '@livekit/agents';
 * import { TTS as OpenAITTS } from '@livekit/agents-plugin-openai';
 * import { TTS as ElevenLabsTTS } from '@livekit/agents-plugin-elevenlabs';
 *
 * const fallbackTTS = new FallbackAdapter({
 *   ttsInstances: [
 *     new OpenAITTS(),      // Primary
 *     new ElevenLabsTTS(),  // Fallback
 *   ],
 *   maxRetryPerTTS: 2,      // Retry each TTS twice before moving to next
 *   recoveryDelayMs: 1000,  // Check recovery every 1 second
 * });
 *
 * ```
 */
export class FallbackAdapter extends TTS {
  /** The list of TTS instances used for fallback (in priority order). */
  readonly ttsInstances: TTS[];
  /** Number of retries per TTS instance before falling back to the next one. */
  readonly maxRetryPerTTS: number;
  /** Delay in milliseconds before attempting to recover a failed TTS instance. */
  readonly recoveryDelayMs: number;
  /** Keep using the current TTS until it fails, even if a higher-priority TTS recovers. */
  readonly sticky: boolean;

  private _status: TTSStatus[] = [];
  private _logger = log();
  private _recoveryTimeouts: Map<number, NodeJS.Timeout> = new Map();
  private _attemptId = 0;

  label: string = `tts.FallbackAdapter`;

  /**
   * The order a request tries the instances in: the given order, or with `sticky` the most
   * recently selected available instance first, then the rest in the given order.
   * @internal
   */
  ttsOrder(): number[] {
    const order = this.ttsInstances.map((_, i) => i);
    if (!this.sticky) return order;
    const rank = (i: number) => (this._status[i]!.available ? this._status[i]!.selectionId : 0);
    let selected = 0;
    for (const i of order) {
      if (rank(i) > rank(selected)) selected = i;
    }
    order.splice(selected, 1);
    order.unshift(selected);
    return order;
  }

  /**
   * The instance the next request goes to first: the first available one in request order, or
   * the primary once all are down (they are then all retried, primary first). Without `sticky`,
   * a failed instance's recovery task flips it back to available, so a recovered primary is
   * reported again before it has served.
   */
  private nextInstance(): TTS {
    const index = this.ttsOrder().find((i) => this._status[i]!.available);
    return this.ttsInstances[index ?? 0]!;
  }

  /**
   * Stamps a user attempt on the instance it selects (sticky routing) and returns its id.
   * @internal
   */
  beginAttempt(index: number): number {
    this._attemptId++;
    this._status[index]!.selectionId = this._attemptId;
    return this._attemptId;
  }

  /**
   * Restores this selection after concurrent failures without outranking a newer selection that
   * has not failed; with `sticky`, an instance that served while marked unavailable is available
   * again.
   * @internal
   */
  attemptSucceeded(index: number, attemptId: number): void {
    const status = this._status[index]!;
    status.selectionId = Math.max(status.selectionId, attemptId);
    if (this.sticky && !status.available) {
      status.available = true;
      // it is healthy: a probe still waiting to retry is no longer needed
      const timeoutId = this._recoveryTimeouts.get(index);
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
        this._recoveryTimeouts.delete(index);
      }
      this.emitAvailabilityChanged(this.ttsInstances[index]!, true);
    }
  }

  /**
   * The model of the instance that serves next (see `nextInstance`). Spans and metrics read
   * this, so a failover shows the model expected to answer rather than the adapter; the instance
   * that actually served is stamped per request by the stream.
   */
  override get model(): string {
    return this.nextInstance().model;
  }

  /** The provider of the instance that serves next (see {@link model}). */
  override get provider(): string {
    return this.nextInstance().provider;
  }

  constructor(opts: FallbackAdapterOptions) {
    if (!opts.ttsInstances || opts.ttsInstances.length < 1) {
      throw new Error('at least one TTS instance must be provided.');
    }
    const numChannels = opts.ttsInstances[0]!.numChannels;
    const allNumChannelsMatch = opts.ttsInstances.every((tts) => tts.numChannels === numChannels);
    if (!allNumChannelsMatch) {
      throw new Error('All TTS instances should have the same number of channels');
    }
    const sampleRate = Math.max(...opts.ttsInstances.map((t) => t.sampleRate));
    const capabilities = FallbackAdapter.aggregateCapabilities(opts.ttsInstances);
    super(sampleRate, numChannels, capabilities);
    this.ttsInstances = opts.ttsInstances;
    this.maxRetryPerTTS = opts.maxRetryPerTTS ?? 2;
    this.recoveryDelayMs = opts.recoveryDelayMs ?? 1000;
    this.sticky = opts.sticky ?? false;
    this._status = opts.ttsInstances.map(() => ({
      available: true,
      recoveringTask: null,
      serving: 0,
      selectionId: 0,
    }));
    this.setupEventForwarding();
  }
  private static aggregateCapabilities(instances: TTS[]): TTSCapabilities {
    const streaming = instances.some((tts) => tts.capabilities.streaming);
    const alignedTranscript = instances.every((tts) => tts.capabilities.alignedTranscript === true);
    return { streaming, alignedTranscript };
  }

  private readonly forwardMetrics = (metrics: TTSMetrics) => {
    // a recovery probe's synthesis is not usage the caller asked for
    if (inRecoveryProbe.getStore()) return;
    this.emit('metrics_collected', metrics);
  };

  /**
   * Child `error` events are absorbed, never re-emitted: an unrecoverable
   * `tts_error` reaching `AgentSession` closes the session, and a child failing
   * is exactly what this adapter exists to survive. Recovery probes make that
   * fatal in practice — they re-fail every `recoveryDelayMs` for as long as a
   * provider is down. A listener is still attached so a child's `emit('error')`
   * never throws `ERR_UNHANDLED_ERROR`; logging is left to the attempt that
   * failed, which alone knows whether it was failing over or probing.
   *
   * What the adapter can't recover from still reaches the session, as this
   * adapter's own error: every instance failing, or a failure after audio went
   * out, which another instance can't take over without replaying it.
   */
  private readonly absorbChildError = () => {};

  private readonly fallbackForwarders: ((event: FallbackActivatedEvent) => void)[] = [];

  private setupEventForwarding(): void {
    this.ttsInstances.forEach((tts, i) => {
      const status = this._status[i]!;
      const forwardFallbackActivated = (event: FallbackActivatedEvent) => {
        if (status.serving > 0 && !inRecoveryProbe.getStore()) {
          this.emit('fallback_activated', event);
        }
      };
      this.fallbackForwarders.push(forwardFallbackActivated);
      tts.on('metrics_collected', this.forwardMetrics);
      tts.on('error', this.absorbChildError);
      tts.on('fallback_activated', forwardFallbackActivated);
    });
  }

  /**
   * Returns the current status of all TTS instances, including availability and recovery state.
   */
  get status(): TTSStatus[] {
    return this._status;
  }

  getStreamingInstance(index: number): TTS {
    const tts = this.ttsInstances[index]!;
    if (tts.capabilities.streaming) {
      return tts;
    }
    // Wrap non-streaming TTS with StreamAdapter
    return new StreamAdapter(tts, new blingfire.SentenceTokenizer({ retainFormat: true }));
  }

  /**
   * Creates a new AudioResampler for the given TTS index if needed.
   * Returns null if the TTS sample rate matches the adapter's output rate.
   * Each stream should create its own resampler to avoid concurrency issues.
   * @internal
   */
  createResamplerForTTS(index: number): AudioResampler | null {
    const tts = this.ttsInstances[index]!;
    if (this.sampleRate !== tts.sampleRate) {
      this._logger.debug(
        { tts: tts.label, inputSampleRateHz: tts.sampleRate, outputSampleRateHz: this.sampleRate },
        'resampling TTS audio',
      );
      return new AudioResampler(tts.sampleRate, this.sampleRate, tts.numChannels);
    }
    return null;
  }

  private emitAvailabilityChanged(tts: TTS, available: boolean): void {
    const event: AvailabilityChangedEvent = { tts, available };
    (this as unknown as { emit: (event: string, data: AvailabilityChangedEvent) => void }).emit(
      'tts_availability_changed',
      event,
    );
  }

  private tryRecovery(index: number): void {
    const status = this._status[index]!;
    const tts = this.ttsInstances[index]!;
    if (status.recoveringTask && !status.recoveringTask.done) {
      return;
    }
    // this probe replaces a failed one's pending retry; if it fails it sets its own
    const pendingRetry = this._recoveryTimeouts.get(index);
    if (pendingRetry !== undefined) {
      clearTimeout(pendingRetry);
      this._recoveryTimeouts.delete(index);
    }
    status.recoveringTask = Task.from((controller) =>
      inRecoveryProbe.run(true, async () => {
        let testStream: ChunkedStream | SynthesizeStream | undefined;
        const closeTestStream = () => testStream?.close();
        try {
          const text = 'Hello world, this is a recovery test.';
          const connOptions: APIConnectOptions = {
            maxRetry: 0,
            timeoutMs: 10000,
            retryIntervalMs: 1000,
          };
          // Probe the way a streaming instance serves: some (the inference TTS) don't
          // implement chunked synthesis at all, and could otherwise never recover.
          if (tts.capabilities.streaming) {
            const stream = ownCall(() => tts.stream({ connOptions }));
            testStream = stream;
            controller.signal.addEventListener('abort', closeTestStream, { once: true });
            stream.pushText(text);
            stream.endInput();
          } else {
            testStream = ownCall(() => tts.synthesize(text, connOptions, controller.signal));
          }
          let audioReceived = false;
          for await (const audio of testStream) {
            if (audio === SynthesizeStream.END_OF_STREAM) break;
            audioReceived = true;
          }
          // closing the adapter ends the probe's stream; audio before that is not a recovery
          if (controller.signal.aborted) {
            status.recoveringTask = null;
            return;
          }
          if (testStream.error) {
            throw testStream.error;
          }
          if (!audioReceived) {
            throw new Error('Recovery test completed but no audio was received');
          }

          status.recoveringTask = null;
          // a sticky success may already have marked it available while the probe ran
          if (!status.available) {
            status.available = true;
            this._logger.info({ tts: tts.label }, 'TTS recovered');
            // listeners run outside the probe: what they start is not part of it
            inRecoveryProbe.exit(() => this.emitAvailabilityChanged(tts, true));
          }
        } catch (error) {
          status.recoveringTask = null;
          // Don't schedule retry if we're shutting down, or if a sticky success marked it
          // available while the probe ran
          if (controller.signal.aborted || status.available) {
            return;
          }
          this._logger.debug({ tts: tts.label, error }, 'TTS recovery failed, will retry');
          // Retry recovery after delay (matches Python's retry behavior)
          const timeoutId = setTimeout(() => {
            this._recoveryTimeouts.delete(index);
            this.tryRecovery(index);
          }, this.recoveryDelayMs);
          this._recoveryTimeouts.set(index, timeoutId);
        } finally {
          controller.signal.removeEventListener('abort', closeTestStream);
          closeTestStream();
        }
      }),
    );
  }

  markUnAvailable(index: number): void {
    const status = this._status[index]!;
    // before the probe check: a sticky success may have marked it available while its probe runs
    if (status.available) {
      status.available = false;
      this.emitAvailabilityChanged(this.ttsInstances[index]!, false);
    }
    // a probe already running decides recovery; don't start a second one
    if (status.recoveringTask && !status.recoveringTask.done) {
      return;
    }
    this.tryRecovery(index);
  }

  /**
   * Receives text and returns synthesis in the form of a {@link ChunkedStream}
   */
  synthesize(
    text: string,
    connOptions?: APIConnectOptions,
    abortSignal?: AbortSignal,
  ): ChunkedStream {
    return startRequest(
      () =>
        new FallbackChunkedStream(
          this,
          text,
          connOptions ?? DEFAULT_FALLBACK_API_CONNECT_OPTIONS,
          abortSignal,
        ),
    );
  }

  /**
   * Returns a {@link SynthesizeStream} that can be used to push text and receive audio data
   *
   * @param options - Optional configuration including connection options
   */
  stream(options?: { connOptions?: APIConnectOptions }): SynthesizeStream {
    return startRequest(
      () =>
        new FallbackSynthesizeStream(
          this,
          options?.connOptions ?? DEFAULT_FALLBACK_API_CONNECT_OPTIONS,
        ),
    );
  }

  /**
   * Close the FallbackAdapter and all underlying TTS instances.
   * This cancels any ongoing recovery tasks and cleans up resources.
   */
  async close(): Promise<void> {
    // clear all recovery timeouts so that it does not cause issue
    this._recoveryTimeouts.forEach((timeoutId) => {
      clearTimeout(timeoutId);
    });
    this._recoveryTimeouts.clear();

    // Cancel all recovery tasks
    const recoveryTasks = this._status
      .map((s) => s.recoveringTask)
      .filter((t): t is Task<void> => t !== null);

    if (recoveryTasks.length > 0) {
      await cancelAndWait(recoveryTasks, 1000);
    }

    // Remove only our own listeners: the instances belong to the caller, who
    // may have subscribed to them directly.
    this.ttsInstances.forEach((tts, i) => {
      tts.off('metrics_collected', this.forwardMetrics);
      tts.off('error', this.absorbChildError);
      tts.off('fallback_activated', this.fallbackForwarders[i]!);
    });

    // Close all TTS instances
    await ThrowsPromise.all(this.ttsInstances.map((tts) => tts.close()));
  }

  override get _wrappedTts(): readonly TTS[] {
    return this.ttsInstances;
  }

  /** Every provider gets its release attempt; one failure surfaces after the others ran. */
  override async releaseIdleConnections(): Promise<void> {
    const results = await Promise.allSettled(
      this.ttsInstances.map((tts) => tts.releaseIdleConnections()),
    );
    const failure = results.find((r) => r.status === 'rejected');
    if (failure) throw failure.reason;
  }
}

/** The instance that served: its label, position, model and provider. */
function fallbackAttrs(tts: TTS, index: number): Attributes {
  const attrs: Attributes = {
    [traceTypes.ATTR_FALLBACK_LABEL]: tts.label,
    [traceTypes.ATTR_FALLBACK_INDEX]: index,
    [traceTypes.ATTR_GEN_AI_REQUEST_MODEL]: tts.model,
  };
  const normalized = traceTypes.genAIProviderName(tts.provider);
  if (normalized !== undefined) {
    attrs[traceTypes.ATTR_GEN_AI_PROVIDER_NAME] = normalized;
  }
  return attrs;
}

/**
 * The instance that served: on the current (attempt) span, and as the response side of `spans`
 * (the adapter's request span and the caller's, tts_node). From `tts`, not the adapter:
 * concurrent requests may be served by different instances.
 */
function recordFallbackServed(tts: TTS, index: number, ...spans: (Span | undefined)[]): void {
  const attrs = fallbackAttrs(tts, index);
  trace.getActiveSpan()?.setAttributes(attrs);
  const responseAttrs: Attributes = { [traceTypes.ATTR_GEN_AI_RESPONSE_MODEL]: tts.model };
  const provider = attrs[traceTypes.ATTR_GEN_AI_PROVIDER_NAME];
  if (provider !== undefined) {
    responseAttrs[traceTypes.ATTR_GEN_AI_PROVIDER_NAME] = provider;
  }
  for (const span of spans) {
    span?.setAttributes(responseAttrs);
  }
}

class FallbackChunkedStream extends ChunkedStream {
  protected override emitMetrics = false;
  private adapter: FallbackAdapter;
  private connOptions: APIConnectOptions;
  private _logger = log();
  // the span this request was made under (tts_node); see recordFallbackServed
  private callerSpan: Span | undefined = trace.getActiveSpan();
  /** The instance whose audio reached the caller (see recordFallbackServed). */
  private servedTts?: TTS;

  label: string = 'tts.FallbackChunkedStream';

  protected override get responseModel(): string {
    return this.servedTts?.model ?? this.adapter.model;
  }

  protected override get responseProvider(): string {
    return this.servedTts?.provider ?? this.adapter.provider;
  }

  constructor(
    adapter: FallbackAdapter,
    text: string,
    connOptions: APIConnectOptions,
    abortSignal?: AbortSignal,
  ) {
    super(text, adapter, connOptions, abortSignal);
    this.adapter = adapter;
    this.connOptions = connOptions;
    if (abortSignal?.aborted) this.close();
  }

  /**
   * @throws {APIConnectionError} When all TTS providers have been exhausted
   */
  protected async run(): Promise<Throws<void, APIConnectionError>> {
    if (this.abortSignal.aborted || this.inputText.trim().length === 0) return;

    const allTTSFailed = this.adapter.status.every((s) => !s.available);
    let lastRequestId: string = '';
    let lastSegmentId: string = '';
    if (allTTSFailed) {
      this._logger.warn('all fallback TTS instances failed, retrying from first');
    }
    for (const i of this.adapter.ttsOrder()) {
      if (this.abortSignal.aborted) return;
      const tts = this.adapter.ttsInstances[i]!;
      const status = this.adapter.status[i]!;
      if (!status.available && !allTTSFailed) {
        this.adapter.markUnAvailable(i);
        continue;
      }
      const resampler = this.adapter.createResamplerForTTS(i);
      // why the stream failed, if its provider reported it
      let providerError: Error | undefined;
      // Tracks whether the inner stream yielded any real audio frames.
      // A phantom `AudioResampler.flush()` frame (observed on rtc-node
      // 0.13.25) could otherwise mask a silent failure as a success.
      let sawRawAudio = false;
      let audioPushed = false;
      let closeStream: () => void = () => {};

      status.serving++;
      const attemptId = this.adapter.beginAttempt(i);
      try {
        this._logger.debug({ tts: tts.label }, 'attempting TTS synthesis');
        const connOptions: APIConnectOptions = {
          ...this.connOptions,
          maxRetry: this.adapter.maxRetryPerTTS,
        };
        const stream = ownCall(() => tts.synthesize(this.inputText, connOptions, this.abortSignal));
        closeStream = () => stream.close();
        this.abortSignal.addEventListener('abort', closeStream, { once: true });
        if (this.abortSignal.aborted) return;
        for await (const audio of stream) {
          if (this.abortController.signal.aborted) {
            stream.close();
            return;
          }

          sawRawAudio = true;

          if (resampler) {
            for (const frame of resampler.push(audio.frame)) {
              this.queue.put({
                ...audio,
                frame,
              });
              audioPushed = true;
            }
          } else {
            this.queue.put(audio);
            audioPushed = true;
          }
          lastRequestId = audio.requestId;
          lastSegmentId = audio.segmentId;
        }

        if (this.abortSignal.aborted) return;

        // Only flush the resampler if real audio actually went in — otherwise
        // flush() can return phantom frames that would mask a silent failure
        // from the primary provider.
        if (resampler && sawRawAudio) {
          for (const frame of resampler.flush()) {
            this.queue.put({
              requestId: lastRequestId || '',
              segmentId: lastSegmentId || '',
              frame,
              final: true,
            });
            audioPushed = true;
          }
        }

        // Silent failures must trigger fallback.
        if (!sawRawAudio) {
          providerError = stream.error;
          throw new APIConnectionError({
            message: 'TTS synthesis completed but no audio was received',
          });
        }

        // Audio already went out, so another instance would replay it: fail
        // without retrying instead, so the session learns speech was lost.
        if (stream.error) {
          providerError = stream.error;
          throw new APIConnectionError({
            message: 'TTS synthesis failed after audio was received',
            options: { retryable: false },
          });
        }

        this._logger.debug({ tts: tts.label }, 'TTS synthesis succeeded');
        this.adapter.attemptSucceeded(i, attemptId);
        this.servedTts = tts;
        recordFallbackServed(tts, i, this.ttsRequestSpan, this.callerSpan);
        return;
      } catch (error) {
        if (this.abortSignal.aborted) return;
        // a failed attempt, even after audio, is no longer the sticky choice
        status.selectionId = 0;
        if (sawRawAudio) {
          this._logger.error(
            { tts: tts.label, error: providerError ?? error },
            'TTS failed after audio pushed, cannot fallback mid-utterance',
          );
          // the caller heard this instance's audio: it served, partially
          this.servedTts = tts;
          recordFallbackServed(tts, i, this.ttsRequestSpan, this.callerSpan);
          throw error;
        }

        if (error instanceof APIError || error instanceof APIConnectionError) {
          this._logger.warn(
            { tts: tts.label, error: providerError ?? error },
            'TTS failed, switching to next instance',
          );
          this.adapter.markUnAvailable(i);
        } else {
          throw error;
        }
      } finally {
        if (this.abortSignal.aborted && audioPushed) {
          this.servedTts = tts;
          recordFallbackServed(tts, i, this.ttsRequestSpan, this.callerSpan);
        }
        this.abortSignal.removeEventListener('abort', closeStream);
        closeStream();
        status.serving--;
        resampler?.close();
      }
    }
    if (this.abortSignal.aborted) return;
    const labels = this.adapter.ttsInstances.map((t) => t.label).join(', ');
    throw new APIConnectionError({
      message: `all TTS instances failed (${labels})`,
    });
  }
}

class FallbackSynthesizeStream extends SynthesizeStream {
  protected override emitMetrics = false;
  private adapter: FallbackAdapter;
  private tokenBuffer: (
    | string
    | typeof SynthesizeStream.FLUSH_SENTINEL
    | typeof SynthesizeStream.END_OF_STREAM
  )[] = [];
  private audioPushed = false;
  private _logger = log();
  // the span this request was made under (tts_node); see recordFallbackServed
  private callerSpan: Span | undefined = trace.getActiveSpan();
  /** The instance whose audio reached the caller (see recordFallbackServed). */
  private servedTts?: TTS;

  label: string = 'tts.FallbackSynthesizeStream';

  protected override get responseModel(): string {
    return this.servedTts?.model ?? this.adapter.model;
  }

  protected override get responseProvider(): string {
    return this.servedTts?.provider ?? this.adapter.provider;
  }

  constructor(adapter: FallbackAdapter, connOptions: APIConnectOptions) {
    super(adapter, connOptions);
    this.adapter = adapter;
  }

  /**
   * @throws {APIConnectionError} When all TTS providers have been exhausted
   */
  protected async run(): Promise<Throws<void, APIConnectionError>> {
    if (this.abortSignal.aborted) return;
    const allTTSFailed = this.adapter.status.every((s) => !s.available);
    if (allTTSFailed) {
      this._logger.warn('all fallback TTS instances failed, retrying from first');
    }
    let textReceived = false;
    let inputEnded = false;
    const readInputLLMStream = (async () => {
      try {
        for await (const input of this.input) {
          if (this.abortController.signal.aborted) break;
          this.tokenBuffer.push(input);
          if (typeof input === 'string' && input.trim().length > 0) textReceived = true;
        }
      } catch (error) {
        this._logger.debug({ error }, 'error reading input LLM stream');
        throw error;
      } finally {
        this.tokenBuffer.push(SynthesizeStream.END_OF_STREAM);
        inputEnded = true;
      }
    })();

    for (const i of this.adapter.ttsOrder()) {
      if (this.abortSignal.aborted) return;
      const originalTts = this.adapter.ttsInstances[i]!;
      const status = this.adapter.status[i]!;
      let lastRequestId: string = '';
      let lastSegmentId: string = '';

      if (!status.available && !allTTSFailed) {
        this.adapter.markUnAvailable(i);
        continue;
      }
      const tts = this.adapter.getStreamingInstance(i);
      let stream!: SynthesizeStream;
      let resampler: AudioResampler | null = null;
      const closeStream = () => stream?.close();
      this.abortSignal.addEventListener('abort', closeStream, { once: true });
      // why the stream failed, if its provider reported it
      let providerError: Error | undefined;

      // ttfb measures the fallback adapter as a whole: anchor on the first
      // time a sentence was handed to any underlying TTS — even one that
      // failed before emitting audio — and never overwrite it when falling
      // back to another TTS (markStarted only takes effect once).
      let captureStartedTime: () => void = () => {};

      status.serving++;
      const attemptId = this.adapter.beginAttempt(i);
      try {
        resampler = this.adapter.createResamplerForTTS(i);
        this._logger.debug({ tts: originalTts.label }, 'attempting TTS stream');

        const connOptions: APIConnectOptions = {
          ...this.connOptions,
          maxRetry: this.adapter.maxRetryPerTTS,
        };

        stream = ownCall(() => tts.stream({ connOptions }));
        if (this.abortSignal.aborted) return;
        let bufferIndex = 0;
        let streamOutputCompleted = false;

        captureStartedTime = () => {
          const startedTime = stream.startedTime;
          if (startedTime !== undefined) {
            this.markStarted(startedTime);
          }
        };
        const forwardBufferToTTS = async () => {
          while (true) {
            while (bufferIndex < this.tokenBuffer.length) {
              const token = this.tokenBuffer[bufferIndex++]!;
              if (token === SynthesizeStream.FLUSH_SENTINEL) {
                stream.flush();
              } else if (token === SynthesizeStream.END_OF_STREAM) {
                stream.endInput();
                return;
              } else {
                stream.pushText(token);
              }
            }
            await new ThrowsPromise<void, never>((resolve) => setTimeout(resolve, FORWARD_POLL_MS));
            if (this.abortController.signal.aborted || streamOutputCompleted) {
              stream.endInput();
              return;
            }
          }
        };

        // Tracks whether the inner stream yielded any real audio frames.
        // `audioPushed` can be flipped on by a phantom `AudioResampler.flush()`
        // frame even when nothing was pushed in (rtc-node 0.13.25), so we
        // cannot use it to detect silent failures.
        let sawRawAudio = false;
        const processOutput = async () => {
          try {
            for await (const audio of stream) {
              if (this.abortController.signal.aborted) {
                stream.close();
                return;
              }

              if (audio === SynthesizeStream.END_OF_STREAM) {
                // Don't forward END_OF_STREAM yet — only emit after we verify audio
                // was received. Otherwise a silent failure would signal completion
                // to consumers before fallback can try the next TTS.
                continue;
              }

              sawRawAudio = true;
              captureStartedTime();

              if (resampler) {
                for (const frame of resampler.push(audio.frame)) {
                  this.queue.put({
                    ...audio,
                    frame,
                  });
                  this.audioPushed = true;
                }
              } else {
                this.queue.put(audio);
                this.audioPushed = true;
              }
              lastRequestId = audio.requestId;
              lastSegmentId = audio.segmentId;
            }

            if (this.abortSignal.aborted) return;

            // Only flush the resampler if real audio actually went in —
            // otherwise flush() can return phantom frames that would mask a
            // silent failure from the primary provider.
            if (resampler && sawRawAudio) {
              for (const frame of resampler.flush()) {
                this.queue.put({
                  requestId: lastRequestId || '',
                  segmentId: lastSegmentId || '',
                  frame,
                  final: true,
                });
                this.audioPushed = true;
              }
            }
          } finally {
            // processOutput and forwardBufferToTTS run in parallel.
            // forwardBufferToTTS polls tokenBuffer and only exits when it sees END_OF_STREAM.
            // But END_OF_STREAM is only added when the LLM finishes streaming (line 417).
            // If the TTS fails while the LLM is still streaming, forwardBufferToTTS would
            // keep polling indefinitely, blocking fallback to the next TTS.
            // This flag tells it to exit early.
            streamOutputCompleted = true;
          }
        };
        const [outputResult, forwardBufferResult] = await ThrowsPromise.allSettled([
          processOutput(),
          forwardBufferToTTS().catch((err) => {
            stream.close(); // Close stream so processOutput can exit
            throw err;
          }),
        ]);
        if (this.abortSignal.aborted) {
          if (this.audioPushed) {
            this.servedTts = originalTts;
            recordFallbackServed(originalTts, i, this.ttsRequestSpan, this.callerSpan);
          }
          return;
        }
        if (outputResult.status === 'rejected') {
          stream.close();
          throw outputResult.reason;
        }
        if (forwardBufferResult.status === 'rejected') {
          stream.close();
          throw forwardBufferResult.reason;
        }

        // Silent failures must trigger fallback. See `sawRawAudio` above for
        // why we don't check `audioPushed` here.
        if (!sawRawAudio) {
          providerError = stream.error;
          // Do not wait for EOF here: a failed provider must fall back while text is arriving.
          if (inputEnded && !textReceived && !providerError) {
            this.queue.put(SynthesizeStream.END_OF_STREAM);
            await readInputLLMStream;
            return;
          }
          throw new APIConnectionError({
            message: 'TTS stream completed but no audio was received',
          });
        }

        // Audio already went out, so another instance would replay it: fail
        // without retrying instead, so the session learns speech was lost.
        if (stream.error) {
          providerError = stream.error;
          throw new APIConnectionError({
            message: 'TTS stream failed after audio was received',
            options: { retryable: false },
          });
        }

        this.queue.put(SynthesizeStream.END_OF_STREAM);
        this._logger.debug({ tts: originalTts.label }, 'TTS stream succeeded');
        this.adapter.attemptSucceeded(i, attemptId);
        this.servedTts = originalTts;
        recordFallbackServed(originalTts, i, this.ttsRequestSpan, this.callerSpan);
        await readInputLLMStream.catch(() => {});
        return;
      } catch (error) {
        if (this.abortSignal.aborted) return;
        // a failed attempt, even after audio, is no longer the sticky choice
        status.selectionId = 0;
        if (this.audioPushed) {
          this._logger.error(
            { tts: originalTts.label, error: providerError ?? error },
            'TTS failed after audio pushed, cannot fallback mid-utterance',
          );
          // the caller heard this instance's audio: it served, partially
          this.servedTts = originalTts;
          recordFallbackServed(originalTts, i, this.ttsRequestSpan, this.callerSpan);
          throw error;
        }

        if (error instanceof APIError || error instanceof APIConnectionError) {
          this._logger.warn(
            { tts: originalTts.label, error: providerError ?? error },
            'TTS failed, switching to next instance',
          );
          this.adapter.markUnAvailable(i);
        } else {
          throw error;
        }
      } finally {
        status.serving--;
        // the stream may have received text and failed before emitting audio;
        // its started time must still anchor the fallback's ttfb
        captureStartedTime();
        this.abortSignal.removeEventListener('abort', closeStream);
        stream?.close();
        resampler?.close();
        // a non-streaming instance gets a StreamAdapter for this attempt only
        if (tts !== originalTts) {
          await tts.close();
        }
      }
    }
    await readInputLLMStream.catch(() => {});
    if (this.abortSignal.aborted) return;
    const labels = this.adapter.ttsInstances.map((t) => t.label).join(', ');
    throw new APIConnectionError({
      message: `all TTS instances failed (${labels})`,
    });
  }
}
