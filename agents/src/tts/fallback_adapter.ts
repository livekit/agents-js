// SPDX-FileCopyrightText: 2025 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { AudioResampler } from '@livekit/rtc-node';
import { type Throws, ThrowsPromise } from '@livekit/throws-transformer/throws';
import { type Attributes, type Span, trace } from '@opentelemetry/api';
import { APIConnectionError } from '../_exceptions.js';
import { log } from '../log.js';
import type { TTSMetrics } from '../metrics/base.js';
import * as traceTypes from '../telemetry/trace_types.js';
import { blingfire } from '../tokenize/index.js';
import { type APIConnectOptions, DEFAULT_API_CONNECT_OPTIONS } from '../types.js';
import { Task, cancelAndWait } from '../utils.js';
import { inProbe, inRecoveryProbe, isProbeEvent } from './probe_scope.js';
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
  /** Consecutive failed recovery checks since the instance was last available. */
  failedChecks: number;
  /** When (`performance.now()`, ms) a request may next start a recovery check; 0: at once. */
  nextCheckAt: number;
  /** Counts restorations: a check started before the latest one has no say in the backoff. */
  recoveryGeneration: number;
  /**
   * Whether a chunked synthesis (`synthesize()`) request has failed on the instance since it was
   * last available: its recovery checks then use chunked synthesis.
   */
  synthesizeFailed: boolean;
}

/**
 * Options for creating a FallbackAdapter.
 */
export interface FallbackAdapterOptions {
  /** List of TTS instances to use for fallback (in priority order). At least one is required. */
  ttsInstances: TTS[];
  /** Number of internal retries per TTS instance before moving to the next one. Defaults to 2. */
  maxRetryPerTTS?: number;
  /**
   * Base delay in milliseconds of the backoff between recovery checks of an unavailable TTS
   * instance. Defaults to 1000; 0 means no backoff. Must be a finite number, 0 or more.
   *
   * Recovery checks are started by requests: when a request fails on an instance, or skips it
   * because it is unavailable (with `sticky`, also when a request ends before reaching it), the
   * adapter sends that instance a short test synthesis in the background to see whether it has
   * recovered. That includes the attempts an outer adapter's recovery check makes through this
   * adapter when it is nested. An idle adapter sends none. Since a provider's chunked and
   * streamed synthesis can fail independently, a check uses chunked synthesis (`synthesize()`)
   * once a chunked request has failed on the instance since it became unavailable (unless it
   * cannot do chunked synthesis), and otherwise its stream if it streams, whichever request
   * starts the check.
   *
   * The first check after a failure runs at once. After the n-th failed check in a row, a
   * request may start the next check only once a backoff window has passed: `recoveryDelayMs`
   * doubled for each failed check after the first (1, 2, 4, 8, ... times `recoveryDelayMs`),
   * capped at `maxRecoveryDelayMs`, with equal jitter (a random 50-100% of that). With the
   * defaults the windows are 1, 2, 4, 8, 16, 30, 30, ... seconds before jitter. One check runs
   * at a time per instance, without retries, and is abandoned after 10 seconds without a
   * complete answer. The backoff starts over once the instance recovers. Checks are real
   * requests to the provider, which may bill them.
   */
  recoveryDelayMs?: number;
  /**
   * Maximum backoff window in milliseconds between recovery checks of an unavailable TTS
   * instance (see `recoveryDelayMs`). Defaults to 30000. Must be a finite number, 0 or more.
   */
  maxRecoveryDelayMs?: number;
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

/** A recovery check is abandoned after this long without a complete answer. */
const RECOVERY_CHECK_TIMEOUT_MS = 10_000;

/** Doubling stops growing here: past it, the window is at its cap for any sane delays. */
const MAX_BACKOFF_DOUBLINGS = 30;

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
 *   recoveryDelayMs: 1000,  // Backoff between recovery checks: 1 s, doubling up to 30 s
 * });
 *
 * ```
 */
export class FallbackAdapter extends TTS {
  /** The list of TTS instances used for fallback (in priority order). */
  readonly ttsInstances: TTS[];
  /** Number of retries per TTS instance before falling back to the next one. */
  readonly maxRetryPerTTS: number;
  /**
   * Base delay in milliseconds of the backoff between recovery checks of an unavailable TTS
   * instance; each check is a short test synthesis the provider may bill (see
   * `FallbackAdapterOptions.recoveryDelayMs`).
   */
  readonly recoveryDelayMs: number;
  /** Maximum backoff window in milliseconds between recovery checks of an unavailable instance. */
  readonly maxRecoveryDelayMs: number;
  /** Keep using the current TTS until it fails, even if a higher-priority TTS recovers. */
  readonly sticky: boolean;

  private _status: TTSStatus[] = [];
  private _logger = log();
  private _attemptId = 0;
  private _closed = false;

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
    // a closed adapter restores nothing
    if (this.sticky && !status.available && !this._closed) {
      this.markAvailable(index);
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
    this.maxRecoveryDelayMs = opts.maxRecoveryDelayMs ?? 30_000;
    for (const [name, value] of [
      ['recoveryDelayMs', this.recoveryDelayMs],
      ['maxRecoveryDelayMs', this.maxRecoveryDelayMs],
    ] as const) {
      if (!Number.isFinite(value) || value < 0) {
        throw new Error(`${name} must be a finite number of milliseconds, 0 or more`);
      }
    }
    this.sticky = opts.sticky ?? false;
    this._status = opts.ttsInstances.map(() => ({
      available: true,
      recoveringTask: null,
      serving: 0,
      selectionId: 0,
      failedChecks: 0,
      nextCheckAt: 0,
      recoveryGeneration: 0,
      synthesizeFailed: false,
    }));
    this.setupEventForwarding();
  }
  private static aggregateCapabilities(instances: TTS[]): TTSCapabilities {
    const streaming = instances.some((tts) => tts.capabilities.streaming);
    const alignedTranscript = instances.every((tts) => tts.capabilities.alignedTranscript === true);
    return { streaming, alignedTranscript };
  }

  /**
   * Every child's metrics are forwarded, a recovery probe's included: a probe is a real synthesis
   * request, which the provider may bill, so reported usage includes it.
   */
  private readonly forwardMetrics = (metrics: TTSMetrics) => {
    if (!isProbeEvent()) {
      this.emit('metrics_collected', metrics);
      return;
    }
    // marked, so consumers can tell a recovery check from speech; without the speech id a
    // listener on the instance itself may already have stamped on the shared object
    const { speechId: _speechId, ...check } = metrics;
    this.emit('metrics_collected', { ...check, recovery: true });
  };

  /**
   * Child `error` events are absorbed, never re-emitted: an unrecoverable
   * `tts_error` reaching `AgentSession` closes the session, and a child failing
   * is exactly what this adapter exists to survive. A listener is still attached so a child's `emit('error')`
   * never throws `ERR_UNHANDLED_ERROR`; logging is left to the attempt that
   * failed, which alone knows whether it was failing over or probing.
   *
   * What the adapter can't recover from still reaches the session, as this
   * adapter's own error: every instance failing. A failure after audio went out,
   * which another instance can't take over without replaying it, ends the reply
   * quietly with the audio already produced.
   */
  private readonly absorbChildError = () => {};

  private readonly fallbackForwarders: ((event: FallbackActivatedEvent) => void)[] = [];

  private setupEventForwarding(): void {
    this.ttsInstances.forEach((tts, i) => {
      const status = this._status[i]!;
      const forwardFallbackActivated = (event: FallbackActivatedEvent) => {
        if (status.serving > 0 && !isProbeEvent()) {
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

  /** The instance is available again: the recovery backoff starts over. */
  private markAvailable(index: number): void {
    const status = this._status[index]!;
    status.failedChecks = 0;
    status.nextCheckAt = 0;
    status.recoveryGeneration++;
    status.synthesizeFailed = false;
    if (!status.available) {
      status.available = true;
      this.emitAvailabilityChanged(this.ttsInstances[index]!, true);
    }
  }

  /**
   * How long after the n-th failed recovery check in a row a request may start the next one:
   * `recoveryDelayMs` × 2^(n-1), capped at `maxRecoveryDelayMs`, with equal jitter (a random
   * 50-100% of that). The exponent is bounded, so a long outage cannot overflow it.
   * @internal
   */
  recoveryBackoffMs(failedChecks: number): number {
    const window = Math.min(
      this.maxRecoveryDelayMs,
      this.recoveryDelayMs * 2 ** Math.min(Math.max(failedChecks - 1, 0), MAX_BACKOFF_DOUBLINGS),
    );
    return window * (0.5 + Math.random() / 2);
  }

  /** Starts a recovery check of an unavailable instance unless one runs or its backoff holds. */
  private tryRecovery(index: number): void {
    const status = this._status[index]!;
    const tts = this.ttsInstances[index]!;
    if (this._closed) return;
    // a request (or a sticky success) may have restored it already
    if (status.available) return;
    if (status.recoveringTask && !status.recoveringTask.done) return;
    if (performance.now() < status.nextCheckAt) return;
    const generation = status.recoveryGeneration;
    status.recoveringTask = Task.from((controller) =>
      inRecoveryProbe.run(true, async () => {
        let testStream: ChunkedStream | SynthesizeStream | undefined;
        const closeTestStream = () => testStream?.close();
        let deadline: NodeJS.Timeout | undefined;
        let timedOut = false;
        try {
          const text = tts._recoveryText();
          const connOptions: APIConnectOptions = {
            maxRetry: 0,
            timeoutMs: RECOVERY_CHECK_TIMEOUT_MS,
            retryIntervalMs: 1000,
          };
          // A provider's chunked and streamed synthesis can fail independently (separate
          // endpoints): once a synthesize() request has failed on the instance, its checks use
          // chunked synthesis until it recovers, whichever request starts them. Otherwise it is
          // checked through its stream if it streams (always, if it cannot synthesize at all).
          const useStream =
            tts.capabilities.streaming && !(status.synthesizeFailed && tts._supportsSynthesize);
          if (useStream) {
            const stream = tts.stream({ connOptions });
            testStream = stream;
            stream.pushText(text);
            stream.endInput();
          } else {
            testStream = tts.synthesize(text, connOptions, controller.signal);
          }
          // closing the adapter ends the check's stream, whichever kind, even one stuck waiting
          controller.signal.addEventListener('abort', closeTestStream, { once: true });
          // a provider can connect and then never answer; give up (a later request may check again)
          deadline = setTimeout(() => {
            timedOut = true;
            closeTestStream();
          }, connOptions.timeoutMs);
          let audioReceived = false;
          // read to the end: a stream can still fail after its end-of-stream marker
          for await (const audio of testStream) {
            if (audio !== SynthesizeStream.END_OF_STREAM) audioReceived = true;
          }
          // closing the adapter ends the probe's stream; audio before that is not a recovery
          if (controller.signal.aborted) {
            status.recoveringTask = null;
            return;
          }
          if (timedOut) {
            throw new Error(`Recovery test got no complete answer in ${connOptions.timeoutMs} ms`);
          }
          if (testStream.error) {
            throw testStream.error;
          }
          if (!audioReceived) {
            throw new Error('Recovery test completed but no audio was received');
          }

          status.recoveringTask = null;
          // restored and then failed again while this check ran: the newer failure stands
          if (status.recoveryGeneration !== generation && !status.available) return;
          // a sticky success may already have marked it available while the probe ran
          if (!status.available) this._logger.info({ tts: tts.label }, 'TTS recovered');
          this.markAvailable(index);
        } catch (error) {
          status.recoveringTask = null;
          // closing the adapter is not a failed check; nor is one a sticky success outran: if
          // the instance has failed again since, that is a new episode this result says
          // nothing about
          if (
            controller.signal.aborted ||
            status.available ||
            status.recoveryGeneration !== generation
          ) {
            return;
          }
          status.failedChecks++;
          const backoffMs = this.recoveryBackoffMs(status.failedChecks);
          status.nextCheckAt = performance.now() + backoffMs;
          this._logger.warn(
            { tts: tts.label, error, failedChecks: status.failedChecks, backoffMs },
            'TTS recovery check failed',
          );
        } finally {
          clearTimeout(deadline);
          controller.signal.removeEventListener('abort', closeTestStream);
          closeTestStream();
        }
      }),
    );
  }

  /**
   * With `sticky`, the unavailable instances a request did not reach (it ended at `reached` in
   * `order`, served, failed after audio or closed early) are checked too: they come after the
   * sticky instance, so no request would otherwise reach them, and a recovered higher-priority
   * instance could be passed over for a lower one when the sticky instance fails. The usual
   * backoff applies.
   * @internal
   */
  checkUnreached(order: number[], reached: number): void {
    if (!this.sticky) return;
    for (const i of order.slice(reached + 1)) {
      if (!this._status[i]!.available) this.tryRecovery(i);
    }
  }

  /** Marks an instance unavailable and starts its recovery check. */
  markUnAvailable(index: number): void {
    this.setUnavailable(index);
    this.startRecovery(index);
  }

  /**
   * A chunked synthesis (`synthesize()`) request failed on an instance: its recovery checks use
   * chunked synthesis until it is available again.
   * @internal
   */
  recordSynthesizeFailure(index: number): void {
    this._status[index]!.synthesizeFailed = true;
  }

  /**
   * Marks an instance unavailable without starting its recovery check (a streamed request starts
   * its checks when it ends).
   * @internal
   */
  setUnavailable(index: number): void {
    const status = this._status[index]!;
    // even while its check runs: a sticky success may have marked it available meanwhile
    if (status.available) {
      status.available = false;
      this.emitAvailabilityChanged(this.ttsInstances[index]!, false);
    }
  }

  /**
   * Starts a recovery check of an unavailable instance, unless one runs or its backoff holds.
   * @internal
   */
  startRecovery(index: number): void {
    this.tryRecovery(index);
  }

  /** Chunked synthesis works if any instance can do it. @internal */
  override get _supportsSynthesize(): boolean {
    return this.ttsInstances.some((tts) => tts._supportsSynthesize);
  }

  /**
   * Receives text and returns synthesis in the form of a {@link ChunkedStream}
   */
  synthesize(
    text: string,
    connOptions?: APIConnectOptions,
    abortSignal?: AbortSignal,
  ): ChunkedStream {
    return new FallbackChunkedStream(
      this,
      text,
      connOptions ?? DEFAULT_FALLBACK_API_CONNECT_OPTIONS,
      abortSignal,
    );
  }

  /**
   * Returns a {@link SynthesizeStream} that can be used to push text and receive audio data
   *
   * @param options - Optional configuration including connection options
   */
  stream(options?: { connOptions?: APIConnectOptions }): SynthesizeStream {
    return new FallbackSynthesizeStream(
      this,
      options?.connOptions ?? DEFAULT_FALLBACK_API_CONNECT_OPTIONS,
    );
  }

  /**
   * Close the FallbackAdapter and all underlying TTS instances.
   * This cancels any ongoing recovery tasks and cleans up resources.
   */
  async close(): Promise<void> {
    // no further recovery checks start
    this._closed = true;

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
  /** An outer adapter's recovery check: each instance tried gets its own check text. */
  private readonly recoveryCheck = inProbe();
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
      this._logger.error('all fallback TTS instances failed, retrying from first');
    }
    const order = this.adapter.ttsOrder();
    let reached = -1; // the last position in `order` this request reached
    try {
      for (const [pos, i] of order.entries()) {
        reached = pos;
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
            // a recovery check (of an outer adapter) retries nothing, at any depth
            maxRetry: this.recoveryCheck ? 0 : this.adapter.maxRetryPerTTS,
          };
          const text = this.recoveryCheck ? tts._recoveryText() : this.inputText;
          const stream = tts.synthesize(text, connOptions, this.abortSignal);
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

          // Audio already went out, so another instance would replay it: a
          // failure after audio, handled below (the request ends quietly).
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
          // any failure, not only an API error (an unsupported method throws a plain one)
          this._logger.warn(
            { tts: tts.label, error: providerError ?? error },
            'TTS failed, switching to next instance',
          );
          if (sawRawAudio) {
            // it failed: no longer offered to the next request, and checked like any failure
            this.adapter.recordSynthesizeFailure(i);
            this.adapter.markUnAvailable(i);
            // another instance would replay what the caller already heard: the request ends
            // quietly with the audio it got
            this._logger.warn(
              { tts: tts.label, error: providerError ?? error },
              'TTS produced audio before failing; skipping fallback',
            );
            // the caller heard this instance's audio: it served, partially
            this.servedTts = tts;
            recordFallbackServed(tts, i, this.ttsRequestSpan, this.callerSpan);
            return;
          }
          this.adapter.recordSynthesizeFailure(i);
          this.adapter.markUnAvailable(i);
        } finally {
          if (this.abortSignal.aborted && audioPushed) {
            this.servedTts = tts;
            recordFallbackServed(tts, i, this.ttsRequestSpan, this.callerSpan);
            this.adapter.attemptSucceeded(i, attemptId);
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
    } finally {
      this.adapter.checkUnreached(order, reached);
    }
  }
}

class FallbackSynthesizeStream extends SynthesizeStream {
  protected override emitMetrics = false;
  /** An outer adapter's recovery check: each instance tried gets its own check text. */
  private readonly recoveryCheck = inProbe();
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
    // an outer retry runs this again: start from the replayed input, with no audio sent
    this.tokenBuffer = [];
    this.audioPushed = false;
    const allTTSFailed = this.adapter.status.every((s) => !s.available);
    if (allTTSFailed) {
      this._logger.error('all fallback TTS instances failed, retrying from first');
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
    // this attempt is done with its input: stop its reader and let it finish. The stream's
    // input itself stays open, so an outer retry still gets text pushed meanwhile; it ends when
    // the stream completes (see onStreamDone)
    const stopInput = async () => {
      if (!this.input.closed) this.input.close();
      await readInputLLMStream.catch(() => {});
    };
    // instances this request found or made unavailable: checked when it ends, as Python does
    const pendingRecovery: number[] = [];
    const setUnavailable = (index: number) => {
      this.adapter.setUnavailable(index);
      pendingRecovery.push(index);
    };

    const order = this.adapter.ttsOrder();
    let reached = -1; // the last position in `order` this request reached
    try {
      for (const [pos, i] of order.entries()) {
        reached = pos;
        if (this.abortSignal.aborted) return;
        const originalTts = this.adapter.ttsInstances[i]!;
        const status = this.adapter.status[i]!;
        let lastRequestId: string = '';
        let lastSegmentId: string = '';

        if (!status.available && !allTTSFailed) {
          setUnavailable(i);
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
            // a recovery check (of an outer adapter) retries nothing, at any depth
            maxRetry: this.recoveryCheck ? 0 : this.adapter.maxRetryPerTTS,
          };

          stream = tts.stream({ connOptions });
          if (this.abortSignal.aborted) return;
          if (this.recoveryCheck) {
            stream.pushText(originalTts._recoveryText());
            stream.endInput();
          }
          let bufferIndex = 0;
          let streamOutputCompleted = false;

          captureStartedTime = () => {
            const startedTime = stream.startedTime;
            if (startedTime !== undefined) {
              this.markStarted(startedTime);
            }
          };
          const forwardBufferToTTS = async () => {
            // a recovery check's text was already sent, in the instance's own format
            if (this.recoveryCheck) return;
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
              await new ThrowsPromise<void, never>((resolve) =>
                setTimeout(resolve, FORWARD_POLL_MS),
              );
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

          // Audio already went out, so another instance would replay it: a
          // failure after audio, handled below (the request ends quietly).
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
          await stopInput();
          return;
        } catch (error) {
          if (this.abortSignal.aborted) return;
          // a failed attempt, even after audio, is no longer the sticky choice
          status.selectionId = 0;
          // any failure, not only an API error (an unsupported method throws a plain one); a
          // streamed attempt's failure is logged as an error, a chunked one's as a warning
          this._logger.error(
            { tts: originalTts.label, error: providerError ?? error },
            'TTS failed, switching to next instance',
          );
          if (this.audioPushed) {
            // it failed: no longer offered to the next request, and checked like any failure
            setUnavailable(i);
            // another instance would replay what the caller already heard: the stream ends
            // quietly with the audio it got, and the rest of its input is not synthesized
            this._logger.warn(
              { tts: originalTts.label, error: providerError ?? error },
              'TTS produced audio before failing; skipping fallback for this segment',
            );
            // the caller heard this instance's audio: it served, partially
            this.servedTts = originalTts;
            recordFallbackServed(originalTts, i, this.ttsRequestSpan, this.callerSpan);
            this.queue.put(SynthesizeStream.END_OF_STREAM);
            await stopInput();
            return;
          }
          setUnavailable(i);
        } finally {
          status.serving--;
          // closed by the caller after this instance spoke: it worked
          if (this.abortSignal.aborted && this.audioPushed) {
            this.adapter.attemptSucceeded(i, attemptId);
          }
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
      // every instance failed: report it now rather than once the input ends
      await stopInput();
      if (this.abortSignal.aborted) return;
      const labels = this.adapter.ttsInstances.map((t) => t.label).join(', ');
      throw new APIConnectionError({
        message: `all TTS instances failed (${labels})`,
      });
    } finally {
      for (const index of pendingRecovery) this.adapter.startRecovery(index);
      this.adapter.checkUnreached(order, reached);
    }
  }

  /** The stream is complete, after any outer retries: it takes no more input. */
  protected override onStreamDone(): void {
    this.closeInput();
  }
}
