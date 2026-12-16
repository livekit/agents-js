// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { AudioFrame } from '@livekit/rtc-node';
import { context as otelContext, trace } from '@opentelemetry/api';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { ReadableStream } from 'node:stream/web';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { APIConnectionError, APIError, APIStatusError } from '../_exceptions.js';
import { initializeLogger, log } from '../log.js';
import type { TTSMetrics } from '../metrics/base.js';
import { ModelUsageCollector } from '../metrics/model_usage.js';
import { setTracerProvider, traceTypes, tracer } from '../telemetry/index.js';
import { basic } from '../tokenize/index.js';
import type { APIConnectOptions } from '../types.js';
import { USERDATA_TTS_STARTED_TIME } from '../types.js';
import { Future, delay } from '../utils.js';
import { type AvailabilityChangedEvent, FallbackAdapter } from './fallback_adapter.js';
import { StreamAdapter } from './stream_adapter.js';
import {
  ChunkedStream,
  type FallbackActivatedEvent,
  SynthesizeStream,
  TTS,
  type TTSError,
} from './tts.js';

const SAMPLE_RATE = 24000;
const FALLBACK_ACTIVATED_EVENT: FallbackActivatedEvent = {
  sessionId: 'session-1',
  fallbackType: 'fallback',
  provider: 'deepgram',
  model: 'deepgram/aura-2',
  voice: 'asteria',
  cause: 'provider_error',
};

class MockSynthesizeStream extends SynthesizeStream {
  label = 'mock.SynthesizeStream';

  constructor(
    private mockTts: MockTTS,
    private shouldFail: boolean,
    private blocked: boolean,
    connOptions?: APIConnectOptions,
  ) {
    super(mockTts, connOptions);
  }

  // Simulate sending text to the provider, like a real plugin does right
  // before ws.send(): optionally delay (sentence buffering / connection
  // setup), then mark the started time and record it for assertions.
  private async sendToProvider(): Promise<void> {
    if (this.mockTts.sendDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.mockTts.sendDelayMs));
    }
    this.markStarted();
    this.mockTts.lastMarkedTime = this.startedTime?.time;
    this.mockTts.firstMarkedTime ??= this.startedTime?.time;
  }

  protected async run(): Promise<void> {
    this.mockTts.started.resolve();
    if (this.blocked) {
      if (this.abortSignal.aborted) return;
      await new Promise<void>((resolve) => {
        this.abortSignal.addEventListener('abort', () => resolve(), { once: true });
      });
      return;
    }
    if (this.shouldFail) {
      if (this.mockTts.failAfterInput) {
        // Simulate a provider that receives text but dies before emitting
        // any audio: the started time it recorded must still anchor the
        // fallback adapter's TTFB.
        for await (const data of this.input) {
          if (this.abortController.signal.aborted) break;
          if (data === SynthesizeStream.FLUSH_SENTINEL) continue;
          await this.sendToProvider();
          break;
        }
        throw this.mockTts.failWith ?? new APIError('mock TTS failed after receiving input');
      }
      if (this.mockTts.failAfterAudio) {
        for await (const data of this.input) {
          if (this.abortController.signal.aborted) break;
          if (data === SynthesizeStream.FLUSH_SENTINEL) continue;
          this.queue.put({
            requestId: 'mock-req',
            segmentId: 'mock-seg',
            frame: new AudioFrame(new Int16Array(160), this.mockTts.sampleRate, 1, 160),
            final: false,
          });
          break;
        }
        throw this.mockTts.failWith ?? new APIError('mock TTS failed after emitting audio');
      }
      // Throw immediately, before any pushText has been called.
      // This is the scenario that previously deadlocked the FallbackAdapter:
      // the inner stream's mainTask finishes before forwardBufferToTTS gets
      // a chance to call pushText, so #monitorMetricsTask never starts and
      // this.output is never closed.
      throw this.mockTts.failWith ?? new APIError('mock TTS failed immediately');
    }

    // Happy path: read text from this.input and emit a single audio frame per token.
    for await (const data of this.input) {
      if (this.abortController.signal.aborted) break;
      if (data === SynthesizeStream.FLUSH_SENTINEL) continue;
      await this.sendToProvider();
      this.queue.put({
        requestId: 'mock-req',
        segmentId: 'mock-seg',
        frame: new AudioFrame(new Int16Array(160), this.mockTts.sampleRate, 1, 160),
        final: false,
      });
    }
  }
}

class MockChunkedStream extends ChunkedStream {
  label = 'mock.ChunkedStream';
  constructor(
    private mockTts: MockTTS,
    text: string,
    private shouldFail: boolean,
    private blocked: boolean,
    connOptions?: APIConnectOptions,
    abortSignal?: AbortSignal,
  ) {
    super(text, mockTts, connOptions, abortSignal);
  }
  protected async run(): Promise<void> {
    this.mockTts.started.resolve();
    if (this.blocked) {
      if (this.abortSignal.aborted) return;
      await new Promise<void>((resolve) => {
        this.abortSignal.addEventListener('abort', () => resolve(), { once: true });
      });
      return;
    }
    if (this.shouldFail && !this.mockTts.failAfterAudio) {
      throw this.mockTts.failWith ?? new APIError('mock TTS failed immediately');
    }
    this.queue.put({
      requestId: 'mock-req',
      segmentId: 'mock-seg',
      frame: new AudioFrame(new Int16Array(160), this.mockTts.sampleRate, 1, 160),
      final: true,
    });
    if (this.shouldFail) {
      throw this.mockTts.failWith ?? new APIError('mock TTS failed after emitting audio');
    }
  }
}

/** A chunked stream that runs `script` and never produces audio. */
class ScriptedChunkedStream extends ChunkedStream {
  label = 'scripted.ChunkedStream';
  constructor(
    tts: TTS,
    text: string,
    connOptions: APIConnectOptions | undefined,
    private script: () => Promise<void>,
  ) {
    super(text, tts, connOptions);
  }
  protected async run(): Promise<void> {
    await this.script();
  }
}

class MockTTS extends TTS {
  label: string;
  shouldFail = false;
  blocked = false;
  started = new Future();
  /** When failing, first consume a token (and mark started) before throwing. */
  failAfterInput = false;
  /** When failing, first emit one frame of audio before throwing. */
  failAfterAudio = false;
  /** The error raised when failing; defaults to a generic retryable APIError. */
  failWith?: APIError;
  /** Simulated latency between receiving text and sending it to the provider. */
  sendDelayMs = 0;
  /** The started time the stream recorded when it "sent" text to the provider. */
  lastMarkedTime?: number;
  /** The started time the first stream recorded (a later recovery probe records its own). */
  firstMarkedTime?: number;

  closeCount = 0;

  constructor(label: string, sampleRate: number = SAMPLE_RATE, streaming = true) {
    super(sampleRate, 1, { streaming });
    this.label = label;
  }

  synthesize(
    text: string,
    connOptions?: APIConnectOptions,
    abortSignal?: AbortSignal,
  ): ChunkedStream {
    return new MockChunkedStream(
      this,
      text,
      this.shouldFail,
      this.blocked,
      connOptions,
      abortSignal,
    );
  }

  stream(options?: { connOptions?: APIConnectOptions }): SynthesizeStream {
    return new MockSynthesizeStream(this, this.shouldFail, this.blocked, options?.connOptions);
  }

  override async close(): Promise<void> {
    this.closeCount++;
  }
}

function textInput(text = 'hello test'): ReadableStream<string> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(text);
      controller.close();
    },
  });
}

async function consume(stream: SynthesizeStream): Promise<number> {
  stream.updateInputStream(textInput());
  let frames = 0;
  for await (const event of stream) {
    if (event !== SynthesizeStream.END_OF_STREAM) frames++;
  }
  return frames;
}

/** Emits a notice per request, after the call returns, as an inference TTS does on gateway fallback. */
class NotifyingTTS extends MockTTS {
  private notify(voice: string): void {
    queueMicrotask(() => this.emit('fallback_activated', { ...FALLBACK_ACTIVATED_EVENT, voice }));
  }

  override synthesize(text: string, connOptions?: APIConnectOptions): ChunkedStream {
    this.notify(text);
    return super.synthesize(text, connOptions);
  }

  override stream(options?: { connOptions?: APIConnectOptions }): SynthesizeStream {
    this.notify('served');
    return super.stream(options);
  }
}

function streamText(tts: TTS, text: string): SynthesizeStream {
  const stream = tts.stream();
  stream.updateInputStream(
    new ReadableStream<string>({
      start(controller) {
        controller.enqueue(text);
        controller.close();
      },
    }),
  );
  return stream;
}

async function drain(stream: ChunkedStream | SynthesizeStream): Promise<void> {
  try {
    for await (const event of stream) {
      if (event === SynthesizeStream.END_OF_STREAM) break;
    }
  } finally {
    stream.close();
  }
}

describe('TTS FallbackAdapter', () => {
  const unhandledRejections: unknown[] = [];

  beforeAll(() => {
    initializeLogger({ pretty: false });
    process.on('unhandledRejection', (reason) => unhandledRejections.push(reason));
  });

  beforeEach(() => {
    unhandledRejections.length = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('closes temporary stream adapters after each request', async () => {
    const nonStreaming = new MockTTS('non-streaming', SAMPLE_RATE, false);
    const adapter = new FallbackAdapter({ ttsInstances: [nonStreaming] });
    const baseline = nonStreaming.listenerCount('metrics_collected');

    try {
      for (let i = 0; i < 3; i++) {
        expect(await consume(adapter.stream())).toBeGreaterThan(0);
        expect(nonStreaming.listenerCount('metrics_collected')).toBe(baseline);
      }
      expect(nonStreaming.closeCount).toBe(0);
    } finally {
      await adapter.close();
    }
  });

  it('closes a temporary stream adapter after failure and fallback', async () => {
    const nonStreaming = new MockTTS('non-streaming', SAMPLE_RATE, false);
    nonStreaming.shouldFail = true;
    const adapter = new FallbackAdapter({
      ttsInstances: [nonStreaming, new MockTTS('fallback')],
      maxRetryPerTTS: 0,
      recoveryDelayMs: 60_000,
    });
    const baseline = nonStreaming.listenerCount('metrics_collected');

    try {
      expect(await consume(adapter.stream())).toBeGreaterThan(0);
      expect(nonStreaming.listenerCount('metrics_collected')).toBe(baseline);
      expect(nonStreaming.closeCount).toBe(0);
    } finally {
      await adapter.close();
    }
  });

  describe.each([true, false])('cancellation with streaming=%s', (streaming) => {
    it.each(['before synthesis', 'during synthesis'] as const)(
      'preserves provider health when cancelled %s',
      async (when) => {
        const primary = new MockTTS('primary', SAMPLE_RATE, streaming);
        primary.blocked = true;
        const secondary = new MockTTS('secondary', SAMPLE_RATE, streaming);
        const adapter = new FallbackAdapter({
          ttsInstances: [primary, secondary],
          maxRetryPerTTS: 0,
        });
        const errors: TTSError[] = [];
        adapter.on('error', (error) => errors.push(error));
        const primaryStream = vi.spyOn(primary, 'stream');
        const primarySynthesize = vi.spyOn(primary, 'synthesize');
        const secondaryStream = vi.spyOn(secondary, 'stream');
        const secondarySynthesize = vi.spyOn(secondary, 'synthesize');
        const metricsBaseline = primary.listenerCount('metrics_collected');
        const errorBaseline = primary.listenerCount('error');
        const stream = adapter.stream();
        stream.updateInputStream(textInput());

        try {
          if (when === 'during synthesis') {
            await primary.started.await;
          }
          stream.close();
          await delay(50);

          expect(adapter.status.map((status) => status.available)).toEqual([true, true]);
          expect(adapter.status.every((status) => status.recoveringTask === null)).toBe(true);
          expect(primaryStream).toHaveBeenCalledTimes(
            when === 'during synthesis' && streaming ? 1 : 0,
          );
          expect(primarySynthesize).toHaveBeenCalledTimes(
            when === 'during synthesis' && !streaming ? 1 : 0,
          );
          expect(secondaryStream).not.toHaveBeenCalled();
          expect(secondarySynthesize).not.toHaveBeenCalled();
          expect(errors).toEqual([]);
          expect(stream.error).toBeUndefined();
          expect(primary.listenerCount('metrics_collected')).toBe(metricsBaseline);
          expect(primary.listenerCount('error')).toBe(errorBaseline);
          expect(primary.closeCount).toBe(0);
          expect(unhandledRejections).toEqual([]);
        } finally {
          stream.close();
          await adapter.close();
        }
      },
    );
  });

  it('reports exhaustion at once while input is still open', async () => {
    const primary = new MockTTS('primary');
    primary.shouldFail = true;
    const adapter = new FallbackAdapter({
      ttsInstances: [primary],
      maxRetryPerTTS: 0,
      recoveryDelayMs: 60_000,
    });
    const errors: TTSError[] = [];
    adapter.on('error', (error) => errors.push(error));
    const stream = adapter.stream();
    stream.updateInputStream(
      new ReadableStream({
        start(controller) {
          controller.enqueue('hello test');
        },
      }),
    );

    try {
      // every instance failed: the error comes now, not once the input ends
      await vi.waitFor(() => expect(errors).toHaveLength(1));
      expect(errors[0]!.recoverable).toBe(false);
      expect(stream.error).toBeInstanceOf(APIConnectionError);
      expect(stream.error!.message).toContain('all TTS instances failed');
    } finally {
      stream.close();
      await adapter.close();
    }
  });

  it.each(['chunked', 'streaming', 'non-streaming provider', 'stream adapter'] as const)(
    'counts provider usage once for %s synthesis',
    async (mode) => {
      const exporter = new InMemorySpanExporter();
      const tracerProvider = new NodeTracerProvider({
        spanProcessors: [new SimpleSpanProcessor(exporter)],
      });
      tracerProvider.register();
      const previous = tracer.getProvider();
      setTracerProvider(tracerProvider);
      const primary = new MockTTS('primary', SAMPLE_RATE, mode === 'streaming');
      vi.spyOn(primary, 'model', 'get').mockReturnValue('sonic-3.6');
      vi.spyOn(primary, 'provider', 'get').mockReturnValue('cartesia');
      const adapter =
        mode === 'stream adapter'
          ? new StreamAdapter(primary)
          : new FallbackAdapter({ ttsInstances: [primary] });
      const metrics: TTSMetrics[] = [];
      const usage = new ModelUsageCollector();
      adapter.on('metrics_collected', (metric) => {
        metrics.push(metric);
        usage.collect(metric);
      });

      const text = 'hello world';
      const stream = mode === 'chunked' ? adapter.synthesize(text) : adapter.stream();
      try {
        if (stream instanceof SynthesizeStream) {
          stream.updateInputStream(
            new ReadableStream<string>({
              start(controller) {
                controller.enqueue(text);
                controller.close();
              },
            }),
          );
        }
        let frames = 0;
        for await (const event of stream) {
          if (event !== SynthesizeStream.END_OF_STREAM) frames++;
        }

        expect(frames).toBe(1);
        expect(metrics.map((metric) => metric.label)).toEqual([primary.label]);
        expect(usage.flatten()).toEqual([
          {
            type: 'tts_usage',
            provider: 'cartesia',
            model: 'sonic-3.6',
            inputTokens: 0,
            outputTokens: 0,
            charactersCount: text.length,
            audioDurationMs: Math.round((160 / SAMPLE_RATE) * 1000),
          },
        ]);
        const tracedMetrics = exporter
          .getFinishedSpans()
          .filter((span) => traceTypes.ATTR_TTS_METRICS in span.attributes)
          .map((span) => JSON.parse(span.attributes[traceTypes.ATTR_TTS_METRICS] as string));
        expect(tracedMetrics).toEqual(metrics);
      } finally {
        stream.close();
        await adapter.close();
        setTracerProvider(previous);
        await tracerProvider.shutdown();
        trace.disable();
        otelContext.disable();
      }
    },
  );

  it.each(
    (['chunked', 'streaming', 'non-streaming provider'] as const).flatMap((mode) =>
      [false, true].map((sticky) => [mode, sticky] as const),
    ),
  )(
    'forwards fallback activation events only while serving a %s request (sticky: %s)',
    async (mode, sticky) => {
      const source = new NotifyingTTS('source', SAMPLE_RATE, mode === 'streaming');
      const adapter = new FallbackAdapter({ ttsInstances: [source], sticky });
      const voices: string[] = [];
      adapter.on('fallback_activated', (event) => voices.push(event.voice));

      await drain(
        mode === 'chunked' ? adapter.synthesize('served') : streamText(adapter, 'served'),
      );
      // a recovery probe runs with no user attempt in flight
      source.emit('fallback_activated', { ...FALLBACK_ACTIVATED_EVENT, voice: 'idle' });
      await adapter.close();
      source.emit('fallback_activated', { ...FALLBACK_ACTIVATED_EVENT, voice: 'after-close' });

      expect(voices).toEqual(['served']);
    },
  );

  it('does not forward fallback activation events from recovery probes', async () => {
    const primary = new NotifyingTTS('primary');
    primary.shouldFail = true;
    // the probe repeats the failed chunked request, which notifies like a served one
    const synthesize = vi.spyOn(primary, 'synthesize');
    const adapter = new FallbackAdapter({
      ttsInstances: [primary, new MockTTS('secondary')],
      maxRetryPerTTS: 0,
      recoveryDelayMs: 60_000,
    });
    const voices: string[] = [];
    adapter.on('fallback_activated', (event) => voices.push(event.voice));

    await drain(adapter.synthesize('served'));
    await vi.waitFor(() => expect(synthesize).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(adapter.status[0]!.recoveringTask).toBeNull());
    await delay(0);

    expect(synthesize.mock.calls[1]![0]).toContain('recovery test');
    expect(voices).toEqual(['served']);
    await adapter.close();
  });

  it('forwards fallback activation events through StreamAdapter', async () => {
    const source = new MockTTS('source');
    const adapter = new StreamAdapter(source, new basic.SentenceTokenizer());
    const events: FallbackActivatedEvent[] = [];
    adapter.on('fallback_activated', (event) => events.push(event));

    source.emit('fallback_activated', FALLBACK_ACTIVATED_EVENT);

    expect(events).toEqual([FALLBACK_ACTIVATED_EVENT]);
    await adapter.close();
  });

  it('should fall back to the next TTS when the primary stream fails before any pushText', async () => {
    const primary = new MockTTS('primary');
    primary.shouldFail = true;
    const secondary = new MockTTS('secondary');
    const adapter = new FallbackAdapter({
      ttsInstances: [primary, secondary],
      maxRetryPerTTS: 0,
      recoveryDelayMs: 60_000,
    });

    const stream = adapter.stream();
    stream.updateInputStream(
      new ReadableStream<string>({
        start(controller) {
          controller.enqueue('hello world');
          controller.close();
        },
      }),
    );

    // With the deadlock bug, this loop hangs forever because the inner
    // primary stream's this.output is never closed. Use a hard timeout to
    // turn the deadlock into a test failure.
    const iterate = (async () => {
      let frameCount = 0;
      for await (const event of stream) {
        if (event === SynthesizeStream.END_OF_STREAM) break;
        frameCount++;
      }
      return frameCount;
    })();

    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('fallback adapter deadlocked')), 3000),
    );

    const frameCount = await Promise.race([iterate, timeout]);

    expect(frameCount).toBeGreaterThan(0);
    expect(adapter.status[0]!.available).toBe(false);
    expect(adapter.status[1]!.available).toBe(true);

    stream.close();
    await adapter.close();
  });

  it('should fall back when the primary has a mismatched sample rate and emits no audio', async () => {
    // Primary runs at 22050Hz, adapter aggregates at 24000Hz → a resampler is
    // created for the primary. The primary throws with no frames ever pushed,
    // so `resampler.push()` is never called. Regression test for a bug where
    // `resampler.flush()` on an unused resampler returned a phantom frame,
    // flipping `audioPushed` to true and making the adapter incorrectly
    // treat a silent failure as a success.
    const primary = new MockTTS('primary', 22050);
    primary.shouldFail = true;
    const secondary = new MockTTS('secondary', 24000);
    const adapter = new FallbackAdapter({
      ttsInstances: [primary, secondary],
      maxRetryPerTTS: 0,
      recoveryDelayMs: 60_000,
    });

    const stream = adapter.stream();
    stream.updateInputStream(
      new ReadableStream<string>({
        start(controller) {
          controller.enqueue('hello world');
          controller.close();
        },
      }),
    );

    const iterate = (async () => {
      let frameCount = 0;
      for await (const event of stream) {
        if (event === SynthesizeStream.END_OF_STREAM) break;
        frameCount++;
      }
      return frameCount;
    })();

    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('fallback adapter deadlocked')), 3000),
    );

    const frameCount = await Promise.race([iterate, timeout]);

    expect(frameCount).toBeGreaterThan(0);
    expect(adapter.status[0]!.available).toBe(false);
    expect(adapter.status[1]!.available).toBe(true);

    stream.close();
    await adapter.close();
  });

  it('should fall back in the non-streaming (synthesize) path with mismatched sample rates', async () => {
    // FallbackChunkedStream has the same phantom-flush vulnerability as
    // FallbackSynthesizeStream: when the primary's sample rate differs from
    // the adapter's output rate a resampler is created, and flushing an
    // unused resampler can return a ghost frame that masks a silent
    // failure. Exercise the non-streaming adapter.synthesize() path.
    const primary = new MockTTS('primary', 22050);
    primary.shouldFail = true;
    const secondary = new MockTTS('secondary', 24000);
    const adapter = new FallbackAdapter({
      ttsInstances: [primary, secondary],
      maxRetryPerTTS: 0,
      recoveryDelayMs: 60_000,
    });

    const chunked = adapter.synthesize('hello world');

    const iterate = (async () => {
      let frameCount = 0;
      for await (const _event of chunked) {
        frameCount++;
      }
      return frameCount;
    })();

    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('fallback adapter deadlocked')), 3000),
    );

    const frameCount = await Promise.race([iterate, timeout]);

    expect(frameCount).toBeGreaterThan(0);
    expect(adapter.status[0]!.available).toBe(false);
    expect(adapter.status[1]!.available).toBe(true);

    await adapter.close();
  });

  it('anchors ttfb on the time text was sent to the provider, not when it was pushed', async () => {
    const primary = new MockTTS('primary');
    // Simulate sentence buffering / connection latency between the text being
    // pushed to the TTS node and it actually being sent to the provider.
    primary.sendDelayMs = 120;
    const adapter = new FallbackAdapter({
      ttsInstances: [primary],
      maxRetryPerTTS: 0,
      recoveryDelayMs: 60_000,
    });

    const stream = adapter.stream();
    const pushTime = performance.now() / 1000;
    stream.updateInputStream(
      new ReadableStream<string>({
        start(controller) {
          controller.enqueue('hello world');
          controller.close();
        },
      }),
    );

    const startedTimes = new Set<unknown>();
    for await (const event of stream) {
      if (event === SynthesizeStream.END_OF_STREAM) break;
      startedTimes.add(event.frame.userdata[USERDATA_TTS_STARTED_TIME]);
    }

    expect(startedTimes.size).toBe(1);
    const startedTime = [...startedTimes][0];
    // the stamp must be the exact time the underlying stream sent the text to
    // the provider, so the send delay is excluded from downstream TTFB
    expect(startedTime).toBe(primary.lastMarkedTime);
    expect(startedTime as number).toBeGreaterThanOrEqual(pushTime + 0.1);

    stream.close();
    await adapter.close();
  });

  it('keeps the ttfb anchor from a provider that failed after receiving text', async () => {
    const primary = new MockTTS('primary');
    primary.shouldFail = true;
    primary.failAfterInput = true;
    const secondary = new MockTTS('secondary');
    secondary.sendDelayMs = 50;
    const adapter = new FallbackAdapter({
      ttsInstances: [primary, secondary],
      maxRetryPerTTS: 0,
      recoveryDelayMs: 60_000,
    });

    const stream = adapter.stream();
    stream.updateInputStream(
      new ReadableStream<string>({
        start(controller) {
          controller.enqueue('hello world');
          controller.close();
        },
      }),
    );

    const startedTimes = new Set<unknown>();
    for await (const event of stream) {
      if (event === SynthesizeStream.END_OF_STREAM) break;
      startedTimes.add(event.frame.userdata[USERDATA_TTS_STARTED_TIME]);
    }

    // the fallback adapter is measured as a single TTS node: the anchor stays
    // on the first provider that received the text — even though it failed
    // before emitting audio — so failover time counts towards TTFB. (The primary's recovery
    // probe streams too and records its own started time later.)
    expect(primary.firstMarkedTime).toBeDefined();
    expect(secondary.lastMarkedTime).toBeDefined();
    expect(startedTimes.size).toBe(1);
    const startedTime = [...startedTimes][0];
    expect(startedTime).toBe(primary.firstMarkedTime);
    expect(startedTime as number).toBeLessThan(secondary.lastMarkedTime!);

    stream.close();
    await adapter.close();
  });

  it('stamps chunked synthesis with the submission time, kept across failover', async () => {
    const primary = new MockTTS('primary');
    primary.shouldFail = true;
    const secondary = new MockTTS('secondary');
    const adapter = new FallbackAdapter({
      ttsInstances: [primary, secondary],
      maxRetryPerTTS: 0,
      recoveryDelayMs: 60_000,
    });

    const submitTime = performance.now() / 1000;
    const chunked = adapter.synthesize('hello world');

    const startedTimes = new Set<unknown>();
    for await (const event of chunked) {
      startedTimes.add(event.frame.userdata[USERDATA_TTS_STARTED_TIME]);
    }

    // the full text is submitted at creation time; failing over to the
    // secondary must not move the anchor
    expect(startedTimes.size).toBe(1);
    const startedTime = [...startedTimes][0] as number;
    expect(typeof startedTime).toBe('number');
    expect(startedTime).toBeGreaterThanOrEqual(submitTime);
    expect(startedTime).toBeLessThan(submitTime + 0.1);

    await adapter.close();
  });

  it('keeps a child failure off the adapter while another instance can serve', async () => {
    // A non-retryable child error (ElevenLabs 401 in the field report) used to
    // be re-emitted verbatim, so AgentSession closed the session as
    // unrecoverable while this adapter was busy failing over successfully.
    const primary = new MockTTS('primary');
    primary.shouldFail = true;
    primary.failWith = new APIStatusError({
      message: 'payment required',
      options: { statusCode: 401 },
    });
    const secondary = new MockTTS('secondary');
    const adapter = new FallbackAdapter({
      ttsInstances: [primary, secondary],
      maxRetryPerTTS: 0,
      recoveryDelayMs: 60_000,
    });

    const adapterErrors: TTSError[] = [];
    adapter.on('error', (error) => adapterErrors.push(error));

    // the failed instance is probed for recovery immediately and the probe fails too; the
    // probe's failure stays on its stream, so only the utterance's failure is a child error
    const childErrors: TTSError[] = [];
    primary.on('error', (error) => childErrors.push(error));

    const stream = adapter.stream();
    stream.updateInputStream(
      new ReadableStream<string>({
        start(controller) {
          controller.enqueue('hello world');
          controller.close();
        },
      }),
    );

    let frameCount = 0;
    for await (const event of stream) {
      if (event === SynthesizeStream.END_OF_STREAM) break;
      frameCount++;
    }
    await adapter.status[0]!.recoveringTask?.result;

    expect(frameCount).toBeGreaterThan(0);
    expect(childErrors.map((e) => e.recoverable)).toEqual([false]);
    expect(adapterErrors).toEqual([]);

    stream.close();
    await adapter.close();
  });

  it('reports an unrecoverable error once every instance has failed', async () => {
    const primary = new MockTTS('primary');
    primary.shouldFail = true;
    const secondary = new MockTTS('secondary');
    secondary.shouldFail = true;
    const adapter = new FallbackAdapter({
      ttsInstances: [primary, secondary],
      maxRetryPerTTS: 0,
      recoveryDelayMs: 60_000,
    });

    const adapterErrors: TTSError[] = [];
    adapter.on('error', (error) => adapterErrors.push(error));

    const stream = adapter.stream();
    stream.updateInputStream(
      new ReadableStream<string>({
        start(controller) {
          controller.enqueue('hello world');
          controller.close();
        },
      }),
    );

    for await (const event of stream) {
      if (event === SynthesizeStream.END_OF_STREAM) break;
    }

    expect(adapterErrors).toHaveLength(1);
    expect(adapterErrors[0]!.label).toBe(adapter.label);
    expect(adapterErrors[0]!.recoverable).toBe(false);
    expect(adapterErrors[0]!.error.message).toContain('all TTS instances failed');

    stream.close();
    await adapter.close();
  });

  it('leaves listeners the caller registered on its own instances intact on close', async () => {
    const tts = new MockTTS('primary');
    const onError = () => {};
    const onMetrics = () => {};
    const onFallbackActivated = () => {};
    tts.on('error', onError);
    tts.on('metrics_collected', onMetrics);
    tts.on('fallback_activated', onFallbackActivated);

    const adapter = new FallbackAdapter({ ttsInstances: [tts], recoveryDelayMs: 60_000 });
    await adapter.close();

    expect(tts.listeners('error')).toEqual([onError]);
    expect(tts.listeners('metrics_collected')).toEqual([onMetrics]);
    expect(tts.listeners('fallback_activated')).toEqual([onFallbackActivated]);
  });

  it('falls back from a failing non-streaming instance without leaking a rejection', async () => {
    // A non-streaming instance is synthesized through a StreamAdapter, which
    // re-emits the instance's errors onto itself with nothing listening —
    // Node turns that into a synchronous throw inside the child's emitError.
    // Both that throw and the APIError it displaces come from ChunkedStream's
    // detached main task, so neither may escape as an unhandled rejection.
    const primary = new MockTTS('primary', SAMPLE_RATE, false);
    primary.shouldFail = true;
    const secondary = new MockTTS('secondary');
    const adapter = new FallbackAdapter({
      ttsInstances: [primary, secondary],
      maxRetryPerTTS: 0,
      recoveryDelayMs: 60_000,
    });

    const adapterErrors: TTSError[] = [];
    adapter.on('error', (error) => adapterErrors.push(error));
    const probeFailed = new Promise<void>((resolve) => primary.once('error', () => resolve()));

    const stream = adapter.stream();
    stream.updateInputStream(
      new ReadableStream<string>({
        start(controller) {
          controller.enqueue('hello world.');
          controller.close();
        },
      }),
    );

    let frameCount = 0;
    for await (const event of stream) {
      if (event === SynthesizeStream.END_OF_STREAM) break;
      frameCount++;
    }
    await probeFailed;

    expect(frameCount).toBeGreaterThan(0);
    expect(adapterErrors).toEqual([]);
    expect(unhandledRejections).toEqual([]);

    stream.close();
    await adapter.close();
  });

  it.each([true, false])(
    "logs the provider's own error when a stream fails over and when recovery fails (streaming: %s)",
    async (streaming) => {
      // a streamed attempt's failure is logged as an error (a chunked one's as a warning)
      const logError = vi.spyOn(log(), 'error');
      const warn = vi.spyOn(log(), 'warn');
      const unauthorized = new APIStatusError({
        message: 'payment required',
        options: { statusCode: 401 },
      });
      const primary = new MockTTS('primary', SAMPLE_RATE, streaming);
      primary.shouldFail = true;
      primary.failWith = unauthorized;
      const adapter = new FallbackAdapter({
        ttsInstances: [primary, new MockTTS('secondary')],
        maxRetryPerTTS: 0,
        recoveryDelayMs: 60_000,
      });

      const stream = adapter.stream();
      stream.updateInputStream(
        new ReadableStream<string>({
          start(controller) {
            controller.enqueue('hello world.');
            controller.close();
          },
        }),
      );
      for await (const event of stream) {
        if (event === SynthesizeStream.END_OF_STREAM) break;
      }

      const logged = { tts: 'primary', error: unauthorized };
      expect(logError).toHaveBeenCalledWith(logged, 'TTS failed, switching to next instance');
      await vi.waitFor(() =>
        expect(warn).toHaveBeenCalledWith(
          expect.objectContaining(logged),
          'TTS recovery check failed',
        ),
      );

      stream.close();
      await adapter.close();
    },
  );

  it("logs the provider's own error when chunked synthesis fails over", async () => {
    const warn = vi.spyOn(log(), 'warn');
    const unauthorized = new APIStatusError({
      message: 'payment required',
      options: { statusCode: 401 },
    });
    const primary = new MockTTS('primary');
    primary.shouldFail = true;
    primary.failWith = unauthorized;
    const adapter = new FallbackAdapter({
      ttsInstances: [primary, new MockTTS('secondary')],
      maxRetryPerTTS: 0,
      recoveryDelayMs: 60_000,
    });

    let frameCount = 0;
    for await (const _event of adapter.synthesize('hello world')) {
      frameCount++;
    }

    expect(frameCount).toBeGreaterThan(0);
    expect(warn).toHaveBeenCalledWith(
      { tts: 'primary', error: unauthorized },
      'TTS failed, switching to next instance',
    );

    await adapter.close();
  });

  it("does not log another request's provider error for a silent failure", async () => {
    // Two requests share the primary: B's attempt fails with a 401 while A's
    // produces no audio and reports nothing. The TTS `error` event is shared,
    // so A must be logged with its own no-audio failure, not B's 401.
    const warn = vi.spyOn(log(), 'warn');
    const unauthorized = new APIStatusError({
      message: 'payment required',
      options: { statusCode: 401 },
    });
    const primary = new MockTTS('primary');
    const bFailed = new Promise<void>((resolve) => primary.once('error', () => resolve()));
    primary.synthesize = (text, connOptions) =>
      new ScriptedChunkedStream(primary, text, connOptions, async () => {
        if (text === 'b') throw unauthorized;
        await bFailed;
      });
    const adapter = new FallbackAdapter({
      ttsInstances: [primary, new MockTTS('secondary')],
      maxRetryPerTTS: 0,
      recoveryDelayMs: 60_000,
    });

    const drain = async (text: string) => {
      for await (const _event of adapter.synthesize(text)) {
        // served by the secondary
      }
    };
    await Promise.all([drain('a'), drain('b')]);

    const loggedErrors = warn.mock.calls
      .filter(([, msg]) => msg === 'TTS failed, switching to next instance')
      .map(([fields]) => (fields as { error: Error }).error.message);
    expect(loggedErrors.sort()).toEqual([
      'TTS synthesis completed but no audio was received',
      'payment required',
    ]);

    await adapter.close();
  });

  it("reports a skipped sentence's error even when other sentences delivered audio", async () => {
    const tts = new MockTTS('primary', SAMPLE_RATE, false);
    tts.failWith = new APIStatusError({
      message: 'payment required',
      options: { statusCode: 401 },
    });
    tts.synthesize = (text, connOptions) =>
      new MockChunkedStream(tts, text, text.includes('first'), false, connOptions);
    const adapter = new StreamAdapter(tts, new basic.SentenceTokenizer());
    adapter.on('error', () => {});

    const stream = adapter.stream();
    stream.updateInputStream(
      new ReadableStream<string>({
        start(controller) {
          controller.enqueue('The first sentence fails to synthesize. ');
          controller.enqueue('The second sentence comes through fine.');
          controller.close();
        },
      }),
    );
    let frameCount = 0;
    for await (const event of stream) {
      if (event === SynthesizeStream.END_OF_STREAM) break;
      frameCount++;
    }

    expect(frameCount).toBeGreaterThan(0);
    expect(stream.error).toBe(tts.failWith);

    await adapter.close();
  });

  it.each([
    ['stream', true],
    ['stream', false],
    ['synthesize', true],
  ] as const)(
    'ends quietly when a provider failure cuts off delivered audio, without replaying it (%s, streaming: %s)',
    async (mode, streaming) => {
      const logWarn = vi.spyOn(log(), 'warn');
      const logError = vi.spyOn(log(), 'error');
      const dropped = new APIConnectionError({ message: 'socket closed mid-utterance' });
      const primary = new MockTTS('primary', SAMPLE_RATE, streaming);
      primary.shouldFail = true;
      primary.failAfterAudio = true;
      primary.failWith = dropped;
      const adapter = new FallbackAdapter({
        ttsInstances: [primary, new MockTTS('secondary')],
        maxRetryPerTTS: 0,
        recoveryDelayMs: 60_000,
      });
      const adapterErrors: TTSError[] = [];
      adapter.on('error', (error) => adapterErrors.push(error));

      let frameCount = 0;
      let ended = false;
      let failure: Error | undefined;
      if (mode === 'stream') {
        const stream = adapter.stream();
        stream.updateInputStream(
          new ReadableStream<string>({
            start(controller) {
              controller.enqueue('hello world.');
              controller.close();
            },
          }),
        );
        for await (const event of stream) {
          if (event === SynthesizeStream.END_OF_STREAM) {
            ended = true;
            break;
          }
          frameCount++;
        }
        failure = stream.error;
      } else {
        const stream = adapter.synthesize('hello world.');
        for await (const _event of stream) {
          frameCount++;
        }
        ended = true;
        failure = stream.error;
      }

      // only the primary's frame: the secondary must not replay the utterance, and the
      // request ends normally, with no error for the caller or the session
      expect(frameCount).toBe(1);
      expect(ended).toBe(true);
      expect(failure).toBeUndefined();
      expect(adapterErrors).toEqual([]);
      expect(logWarn).toHaveBeenCalledWith(
        { tts: 'primary', error: dropped },
        mode === 'stream'
          ? 'TTS produced audio before failing; skipping fallback for this segment'
          : 'TTS produced audio before failing; skipping fallback',
      );
      // the failure itself is logged first, as an error for a streamed attempt and a warning
      // for a chunked one, then the partial-audio warning
      const failureLog = mode === 'stream' ? logError : logWarn;
      expect(failureLog).toHaveBeenCalledWith(
        { tts: 'primary', error: dropped },
        'TTS failed, switching to next instance',
      );
      const order = (spy: typeof logWarn, message: string) =>
        spy.mock.invocationCallOrder[spy.mock.calls.findIndex((call) => call[1] === message)]!;
      expect(order(failureLog, 'TTS failed, switching to next instance')).toBeLessThan(
        order(
          logWarn,
          mode === 'stream'
            ? 'TTS produced audio before failing; skipping fallback for this segment'
            : 'TTS produced audio before failing; skipping fallback',
        ),
      );
      // it failed, so the next request goes to the secondary
      expect(adapter.status[0]!.available).toBe(false);

      await adapter.close();
    },
  );

  it('does not count a recovery probe that errors after some audio as recovered', async () => {
    const warn = vi.spyOn(log(), 'warn');
    const dropped = new APIConnectionError({ message: 'socket closed mid-utterance' });
    const primary = new MockTTS('primary');
    primary.shouldFail = true;
    primary.failAfterAudio = true;
    primary.failWith = dropped;
    const adapter = new FallbackAdapter({
      ttsInstances: [primary, new MockTTS('secondary')],
      recoveryDelayMs: 60_000,
    });

    adapter.markUnAvailable(0);
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ tts: 'primary', error: dropped, failedChecks: 1 }),
        'TTS recovery check failed',
      ),
    );
    expect(adapter.status[0]!.available).toBe(false);

    await adapter.close();
  });

  it('unsubscribes the StreamAdapter around a non-streaming instance after each attempt', async () => {
    // one failover, then two utterances that skip the downed primary
    const primary = new MockTTS('primary', SAMPLE_RATE, false);
    primary.shouldFail = true;
    const adapter = new FallbackAdapter({
      ttsInstances: [primary, new MockTTS('secondary')],
      maxRetryPerTTS: 0,
      recoveryDelayMs: 60_000,
    });

    for (let i = 0; i < 3; i++) {
      const stream = adapter.stream();
      stream.updateInputStream(
        new ReadableStream<string>({
          start(controller) {
            controller.enqueue('hello world.');
            controller.close();
          },
        }),
      );
      for await (const event of stream) {
        if (event === SynthesizeStream.END_OF_STREAM) break;
      }
      stream.close();
    }
    await adapter.close();

    await vi.waitFor(() => {
      expect(primary.listenerCount('error')).toBe(0);
      expect(primary.listenerCount('metrics_collected')).toBe(0);
      expect(primary.listenerCount('fallback_activated')).toBe(0);
    });
  });

  it('names the instance that served in the usage metrics, not the one preferred next', async () => {
    class IdentifiedTTS extends MockTTS {
      constructor(
        label: string,
        private readonly _model: string,
        private readonly _provider: string,
      ) {
        super(label);
      }
      override get model(): string {
        return this._model;
      }
      override get provider(): string {
        return this._provider;
      }
    }
    const primary = new IdentifiedTTS('primary', 'primary-model', 'primary');
    primary.shouldFail = true;
    const secondary = new IdentifiedTTS('secondary', 'secondary-model', 'secondary');
    const adapter = new FallbackAdapter({
      ttsInstances: [primary, secondary],
      maxRetryPerTTS: 0,
      recoveryDelayMs: 60_000,
    });
    const metrics: Array<{
      label: string;
      metadata?: { modelName?: string; modelProvider?: string };
    }> = [];
    adapter.on('metrics_collected', (m) => metrics.push(m));

    const stream = adapter.stream();
    stream.updateInputStream(
      new ReadableStream<string>({
        start(controller) {
          controller.enqueue('hello world');
          controller.close();
        },
      }),
    );
    for await (const event of stream) {
      if (event === SynthesizeStream.END_OF_STREAM) break;
    }
    // the primary is preferred again as soon as its probe succeeds; the request the secondary
    // served must still say so
    adapter.status[0]!.available = true;
    await delay(20);

    expect(metrics.some((metric) => metric.label === adapter.label)).toBe(false);
    expect(metrics.filter((metric) => metric.label === secondary.label)).toEqual([
      expect.objectContaining({
        label: secondary.label,
        metadata: { modelName: 'secondary-model', modelProvider: 'secondary' },
      }),
    ]);
    stream.close();
    await adapter.close();
  });

  it('attributes partial chunked audio to the instance the caller heard', async () => {
    // chunked synthesis that fails after emitting audio cannot fall back (the audio was heard);
    // the request and caller spans still name the instance that produced it
    const exporter = new InMemorySpanExporter();
    const provider = new NodeTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    provider.register();
    const previous = tracer.getProvider();
    setTracerProvider(provider);
    try {
      const primary = new MockTTS('primary');
      primary.shouldFail = true;
      primary.failAfterAudio = true;
      const adapter = new FallbackAdapter({
        ttsInstances: [primary, new MockTTS('secondary')],
        maxRetryPerTTS: 0,
        recoveryDelayMs: 60_000,
      });
      await tracer.startActiveSpan(
        async () => {
          const stream = adapter.synthesize('hello world');
          try {
            for await (const _frame of stream) {
              // drain
            }
          } catch {
            // the partial failure is reported to the caller
          }
        },
        { name: 'caller' },
      );
      await adapter.close();
      const caller = exporter.getFinishedSpans().find((span) => span.name === 'caller');
      expect(caller?.attributes[traceTypes.ATTR_GEN_AI_RESPONSE_MODEL]).toBe(primary.model);
    } finally {
      setTracerProvider(previous);
      await provider.shutdown();
      trace.disable();
      otelContext.disable();
    }
  });

  it('reports the model and provider of the instance that serves next', () => {
    class IdentifiedTTS extends MockTTS {
      constructor(
        label: string,
        private readonly _model: string,
        private readonly _provider: string,
      ) {
        super(label);
      }
      override get model(): string {
        return this._model;
      }
      override get provider(): string {
        return this._provider;
      }
    }
    const primary = new IdentifiedTTS('primary', 'primary-model', 'primary');
    const fallback = new IdentifiedTTS('fallback', 'fallback-model', 'fallback');
    const adapter = new FallbackAdapter({ ttsInstances: [primary, fallback] });
    expect(adapter.model).toBe('primary-model');
    expect(adapter.provider).toBe('primary');
    expect(adapter.label).toContain('FallbackAdapter');
    adapter.status[0]!.available = false;
    expect(adapter.model).toBe('fallback-model');
    expect(adapter.provider).toBe('fallback');
    // once the primary recovers (its recovery task flips it back to available) the next request
    // goes to it first, so that is what model and provider report
    adapter.status[0]!.available = true;
    expect(adapter.model).toBe('primary-model');
  });
});

// Sticky routing: each scripted instance answers request n (user attempts and recovery probes
// alike, in arrival order) with responses[n]: 'ok' (audio tagged with the instance), 'partial'
// (some audio, then a failure), 'down' (a failure before any audio) or 'held-down' (a failure
// before any audio, once the request's finish gate opens); once the script runs out it answers
// `rest` ('ok' unless given).

type Response = 'ok' | 'partial' | 'down' | 'held-down';

const TAGS = { primary: 1000, fallback: 2000, middle: 3000, last: 4000 } as const;
type Name = keyof typeof TAGS;

/** Holds a request after its audio until opened. */
class Gate {
  private openFn!: () => void;
  private heldFn!: () => void;
  readonly opened = new Promise<void>((resolve) => (this.openFn = resolve));
  /** Resolves once a request starts holding at this gate. */
  readonly held = new Promise<void>((resolve) => (this.heldFn = resolve));
  open(): void {
    this.openFn();
  }
  markHeld(): void {
    this.heldFn();
  }
}

class ScriptedTTS extends TTS {
  label: string;
  /** The sample value of this instance's audio, so a test can tell who spoke. */
  readonly tag: number;
  responses: Response[];
  requests = 0;
  /** Set: each stream emits a fallback notice naming the text it received, as the inference TTS does. */
  notify = false;
  /** Set: the next request holds after its audio (or, if 'held-down', before failing) until the gate opens. */
  finish?: Gate;

  constructor(
    readonly name: Name,
    responses: Response[],
    private readonly rest: Response = 'ok',
  ) {
    super(SAMPLE_RATE, 1, { streaming: true });
    this.label = name;
    this.tag = TAGS[name];
    this.responses = [...responses];
  }

  override get model(): string {
    return this.name;
  }

  override get provider(): string {
    return `${this.name}-provider`;
  }

  nextResponse(): [Response, Gate | undefined] {
    this.requests++;
    return [this.responses.shift() ?? this.rest, this.finish];
  }

  synthesize(text: string, connOptions?: APIConnectOptions, abortSignal?: AbortSignal) {
    const [response, finish] = this.nextResponse();
    return new ScriptedTTSChunkedStream(this, text, response, finish, connOptions, abortSignal);
  }

  stream(options?: { connOptions?: APIConnectOptions }) {
    const [response, finish] = this.nextResponse();
    return new ScriptedTTSStream(this, response, finish, options?.connOptions);
  }
}

async function playScript(
  tts: ScriptedTTS,
  put: (frame: AudioFrame) => void,
  response: Response,
  finish: Gate | undefined,
  abortSignal: AbortSignal,
): Promise<void> {
  const hold = async () => {
    if (finish && !abortSignal.aborted) {
      finish.markHeld();
      await Promise.race([
        finish.opened,
        new Promise((resolve) => abortSignal.addEventListener('abort', resolve, { once: true })),
      ]);
    }
  };
  if (response === 'held-down') {
    await hold();
    throw new APIConnectionError({ message: `${tts.name} down` });
  }
  if (response === 'down') {
    throw new APIConnectionError({ message: `${tts.name} down` });
  }
  const samplesPerChunk = SAMPLE_RATE / 100;
  for (let i = 0; i < 10; i++) {
    // 100 ms, in 10 ms chunks
    put(
      new AudioFrame(
        new Int16Array(samplesPerChunk).fill(tts.tag),
        SAMPLE_RATE,
        1,
        samplesPerChunk,
      ),
    );
    await delay(0);
  }
  if (response === 'partial') {
    throw new APIConnectionError({ message: `${tts.name} failed after audio` });
  }
  await hold();
}

class ScriptedTTSChunkedStream extends ChunkedStream {
  label = 'scripted.ChunkedStream';
  constructor(
    private scripted: ScriptedTTS,
    text: string,
    private response: Response,
    private finish: Gate | undefined,
    connOptions?: APIConnectOptions,
    abortSignal?: AbortSignal,
  ) {
    super(text, scripted, connOptions, abortSignal);
  }
  protected async run(): Promise<void> {
    await playScript(
      this.scripted,
      (frame) => this.queue.put({ requestId: 'req', segmentId: 'seg', frame, final: false }),
      this.response,
      this.finish,
      this.abortSignal,
    );
  }
}

class ScriptedTTSStream extends SynthesizeStream {
  label = 'scripted.SynthesizeStream';
  constructor(
    private scripted: ScriptedTTS,
    private response: Response,
    private finish: Gate | undefined,
    connOptions?: APIConnectOptions,
  ) {
    super(scripted, connOptions);
  }
  protected async run(): Promise<void> {
    let text = '';
    for await (const input of this.input) {
      if (this.abortController.signal.aborted) return;
      if (typeof input === 'string') text += input;
    }
    if (this.scripted.notify) {
      this.scripted.emit('fallback_activated', { ...FALLBACK_ACTIVATED_EVENT, voice: text });
    }
    this.markStarted();
    await playScript(
      this.scripted,
      (frame) => this.queue.put({ requestId: 'req', segmentId: 'seg', frame, final: false }),
      this.response,
      this.finish,
      this.abortSignal,
    );
  }
}

function request(adapter: FallbackAdapter, streamed: boolean): ChunkedStream | SynthesizeStream {
  if (!streamed) return adapter.synthesize('hello');
  const stream = adapter.stream();
  stream.pushText('hello');
  stream.endInput();
  return stream;
}

function servedBy(frames: AudioFrame[], ...instances: ScriptedTTS[]): Name {
  const tags = new Set<number>();
  for (const frame of frames) {
    for (const v of frame.data) if (v !== 0) tags.add(v);
  }
  const served = instances.filter((t) => tags.has(t.tag)).map((t) => t.name);
  expect(served, `audio from ${served.join(', ') || 'no instance'}`).toHaveLength(1);
  return served[0]!;
}

/** Reads a request to its end: the audio frames, and the error it failed with, if any. */
async function collect(
  stream: ChunkedStream | SynthesizeStream,
): Promise<{ frames: AudioFrame[]; error?: unknown }> {
  const frames: AudioFrame[] = [];
  let error: unknown;
  try {
    for await (const event of stream) {
      if (event === SynthesizeStream.END_OF_STREAM) break;
      frames.push(event.frame);
    }
  } catch (e) {
    error = e;
  } finally {
    stream.close();
  }
  return { frames, error: error ?? stream.error };
}

async function speak(
  adapter: FallbackAdapter,
  streamed: boolean,
  ...instances: ScriptedTTS[]
): Promise<Name> {
  const { frames, error } = await collect(request(adapter, streamed));
  if (error) throw error;
  return servedBy(frames, ...instances);
}

async function firstAudio(
  stream: ChunkedStream | SynthesizeStream,
  ...instances: ScriptedTTS[]
): Promise<Name> {
  const { value } = await stream[Symbol.asyncIterator]().next();
  expect(value).not.toBe(SynthesizeStream.END_OF_STREAM);
  return servedBy([(value as { frame: AudioFrame }).frame], ...instances);
}

async function finishSpeaking(stream: ChunkedStream | SynthesizeStream): Promise<void> {
  const { error } = await collect(stream);
  expect(error).toBeUndefined();
}

/** Waits for the recovery probes in flight; a failed probe's retry timer is not waited for. */
async function waitForRecovery(adapter: FallbackAdapter): Promise<void> {
  const tasks = adapter.status.flatMap((s) => (s.recoveringTask ? [s.recoveringTask] : []));
  await Promise.all(tasks.map((task) => task.result.catch(() => {})));
}

function recordAvailability(adapter: FallbackAdapter): [string, boolean][] {
  const events: [string, boolean][] = [];
  (adapter as unknown as NodeJS.EventEmitter).on(
    'tts_availability_changed',
    (ev: AvailabilityChangedEvent) => events.push([ev.tts.model, ev.available]),
  );
  return events;
}

/** Each instance's consecutive failed recovery checks. */
function failedChecks(adapter: FallbackAdapter): number[] {
  return adapter.status.map((s) => s.failedChecks);
}

function availability(adapter: FallbackAdapter): boolean[] {
  return adapter.status.map((s) => s.available);
}

const PATHS = [
  ['synthesize', false],
  ['stream', true],
] as const;

// no recovery backoff: every request that fails on or skips an unavailable instance may start a
// recovery check of it (a test that checks the backoff sets its own delays)
const NO_RETRY = { maxRetryPerTTS: 0, recoveryDelayMs: 0, maxRecoveryDelayMs: 0 };

describe('TTS FallbackAdapter sticky routing', () => {
  beforeAll(() => {
    initializeLogger({ pretty: false, level: 'silent' });
  });

  describe.each(PATHS)('%s', (_path, streamed) => {
    it.each([
      ['default', undefined],
      ['priority', false],
      ['sticky', true],
    ] as const)('routes after the primary recovers (%s)', async (_mode, sticky) => {
      const primary = new ScriptedTTS('primary', ['down', 'ok']);
      const fallback = new ScriptedTTS('fallback', []);
      const adapter = new FallbackAdapter({
        ttsInstances: [primary, fallback],
        ...NO_RETRY,
        ...(sticky !== undefined ? { sticky } : {}),
      });
      const events = recordAvailability(adapter);
      try {
        expect(await speak(adapter, streamed, primary, fallback)).toBe('fallback');
        await waitForRecovery(adapter);
        expect(adapter.status[0]!.available).toBe(true);
        expect(primary.requests).toBe(2);

        const expected = sticky ? fallback : primary;
        expect(adapter.model).toBe(expected.model);
        expect(adapter.provider).toBe(expected.provider);
        for (let i = 0; i < 2; i++) {
          expect(await speak(adapter, streamed, primary, fallback)).toBe(expected.name);
        }
        expect(primary.requests).toBe(sticky ? 2 : 4);
        expect(fallback.requests).toBe(sticky ? 3 : 1);
        // sticky routing adds no availability events when nothing serves while unavailable
        expect(events).toEqual([
          ['primary', false],
          ['primary', true],
        ]);
      } finally {
        await adapter.close();
      }
    });

    it.each([false, true])(
      'on a sticky failure tries the remaining instances in order (primary recovers: %s)',
      async (primaryRecovers) => {
        const primary = new ScriptedTTS(
          'primary',
          primaryRecovers ? ['down'] : ['down', 'down', 'down', 'down'],
        );
        const fallback = new ScriptedTTS('fallback', ['ok', 'down']);
        const last = new ScriptedTTS('last', []);
        const instances = [primary, fallback, last];
        const adapter = new FallbackAdapter({ ttsInstances: instances, ...NO_RETRY, sticky: true });
        try {
          expect(await speak(adapter, streamed, ...instances)).toBe('fallback');
          await waitForRecovery(adapter);
          expect(adapter.status[0]!.available).toBe(primaryRecovers);

          const expected = primaryRecovers ? primary : last;
          expect(await speak(adapter, streamed, ...instances)).toBe(expected.name);
          await waitForRecovery(adapter);
          expect(fallback.requests).toBe(3); // served, failed, recovered
          expect(last.requests).toBe(primaryRecovers ? 0 : 1);
          // a recovered primary serves; one still down is skipped, and skipping it starts
          // another probe (its earlier probe failed and is waiting on its retry timer)
          expect(primary.requests).toBe(3);
          expect(adapter.model).toBe(expected.model);
          expect(adapter.provider).toBe(expected.provider);

          expect(await speak(adapter, streamed, ...instances)).toBe(expected.name);
        } finally {
          await adapter.close();
        }
      },
    );

    it.each([false, true])(
      'only requests check a downed primary again (sticky: %s)',
      async (sticky) => {
        // the user attempt and its check fail; the next check recovers it
        const primary = new ScriptedTTS('primary', ['down', 'down']);
        const fallback = new ScriptedTTS('fallback', []);
        const last = new ScriptedTTS('last', []);
        const instances = [primary, fallback, last];
        const adapter = new FallbackAdapter({ ttsInstances: instances, ...NO_RETRY, sticky });
        const events = recordAvailability(adapter);
        try {
          expect(await speak(adapter, streamed, ...instances)).toBe('fallback');
          await waitForRecovery(adapter);
          expect(adapter.status[0]!.available).toBe(false);
          expect(primary.requests).toBe(2);

          // an idle adapter sends nothing
          await delay(50);
          expect(primary.requests).toBe(2);

          // the next request checks the primary: without sticky it tries the primary first and
          // skips it; with sticky the fallback serves it first, and the request then checks the
          // unavailable primary it did not reach
          expect(await speak(adapter, streamed, ...instances)).toBe('fallback');
          await waitForRecovery(adapter);
          expect(primary.requests).toBe(3);
          expect(adapter.status[0]!.available).toBe(true);

          if (sticky) {
            // the recovered primary is available but not preferred over the sticky fallback;
            // when the fallback fails, it is tried before the last instance
            expect(await speak(adapter, streamed, ...instances)).toBe('fallback');
            fallback.responses.push('down');
          }
          expect(await speak(adapter, streamed, ...instances)).toBe('primary');
          expect(last.requests).toBe(0);
          expect(events.filter(([name]) => name === 'primary')).toEqual([
            ['primary', false],
            ['primary', true],
          ]);
        } finally {
          await adapter.close();
        }
      },
    );

    it('with sticky, retries from the primary when all instances are unavailable', async () => {
      const primary = new ScriptedTTS('primary', Array(5).fill('down'));
      const fallback = new ScriptedTTS('fallback', ['ok', ...Array(5).fill('down')]);
      const adapter = new FallbackAdapter({
        ttsInstances: [primary, fallback],
        ...NO_RETRY,
        sticky: true,
      });
      try {
        expect(await speak(adapter, streamed, primary, fallback)).toBe('fallback');
        await waitForRecovery(adapter);

        await expect(speak(adapter, streamed, primary, fallback)).rejects.toBeInstanceOf(
          APIConnectionError,
        );
        await waitForRecovery(adapter);
        expect(availability(adapter)).toEqual([false, false]);

        primary.responses.length = 0;
        fallback.responses.length = 0;
        const fallbackRequests = fallback.requests;
        expect(adapter.model).toBe('primary');
        expect(await speak(adapter, streamed, primary, fallback)).toBe('primary');
        // the request did not try the fallback; it checked the unavailable fallback it did not
        // reach, which recovered
        await waitForRecovery(adapter);
        expect(fallback.requests).toBe(fallbackRequests + 1);
        expect(availability(adapter)).toEqual([true, true]);
      } finally {
        await adapter.close();
      }
    });

    it.each([false, true])(
      'keeps the instance that succeeds after all failed (sticky: %s)',
      async (sticky) => {
        const primary = new ScriptedTTS('primary', ['down', 'down', 'down', 'ok']);
        const fallback = new ScriptedTTS('fallback', ['down', 'down']);
        const adapter = new FallbackAdapter({
          ttsInstances: [primary, fallback],
          ...NO_RETRY,
          sticky,
        });
        const events = recordAvailability(adapter);
        try {
          await expect(speak(adapter, streamed, primary, fallback)).rejects.toBeInstanceOf(
            APIConnectionError,
          );
          await waitForRecovery(adapter);
          expect(availability(adapter)).toEqual([false, false]);

          // every instance is retried, primary first; the fallback serves
          expect(await speak(adapter, streamed, primary, fallback)).toBe('fallback');
          await waitForRecovery(adapter);
          expect(adapter.status[0]!.available).toBe(true);
          // sticky marks the instance that served available again; the default leaves that to
          // its recovery probe, and the recovered primary takes the next request
          expect(adapter.status[1]!.available).toBe(sticky);

          const expected = sticky ? fallback : primary;
          expect(await speak(adapter, streamed, primary, fallback)).toBe(expected.name);
          expect(primary.requests).toBe(sticky ? 4 : 5);

          const of = (name: string) => events.filter(([n]) => n === name).map(([, a]) => a);
          expect(of('primary')).toEqual([false, true]);
          // the one extra event with sticky: the fallback served while marked unavailable
          expect(of('fallback')).toEqual(sticky ? [false, true] : [false]);
        } finally {
          await adapter.close();
        }
      },
    );

    it.each([false, true])(
      'with sticky, an older success keeps a newer successful failover (older finishes first: %s)',
      async (olderFinishesFirst) => {
        const primary = new ScriptedTTS('primary', ['down', 'ok', 'ok']);
        const fallback = new ScriptedTTS('fallback', ['ok', 'ok', 'down', 'ok']);
        const adapter = new FallbackAdapter({
          ttsInstances: [primary, fallback],
          ...NO_RETRY,
          sticky: true,
        });
        const fallbackFinish = new Gate();
        const primaryFinish = new Gate();
        try {
          expect(await speak(adapter, streamed, primary, fallback)).toBe('fallback');
          await waitForRecovery(adapter);

          fallback.finish = fallbackFinish;
          const older = request(adapter, streamed);
          expect(await firstAudio(older, primary, fallback)).toBe('fallback');
          fallback.finish = undefined;
          primary.finish = primaryFinish;

          const newer = request(adapter, streamed);
          expect(await firstAudio(newer, primary, fallback)).toBe('primary');
          await waitForRecovery(adapter);

          if (olderFinishesFirst) {
            fallbackFinish.open();
            await finishSpeaking(older);
          }
          primaryFinish.open();
          await finishSpeaking(newer);
          if (!olderFinishesFirst) {
            fallbackFinish.open();
            await finishSpeaking(older);
          }

          await waitForRecovery(adapter);
          expect(adapter.model).toBe('primary');
          expect(await speak(adapter, streamed, primary, fallback)).toBe('primary');
          expect(primary.requests).toBe(4);
          // a chunked request checks the failed fallback at once; a streamed one when it ends,
          // and if the older request has restored the fallback by then, there is nothing to check
          expect(fallback.requests).toBe(streamed && olderFinishesFirst ? 3 : 4);
        } finally {
          fallbackFinish.open();
          primaryFinish.open();
          await adapter.close();
        }
      },
    );

    it.each([false, true])(
      'with sticky, an older success replaces a failed newer selection (newer recovers: %s)',
      async (newerRecovers) => {
        const primary = new ScriptedTTS('primary', ['down', 'down', 'down', 'ok']);
        const middle = new ScriptedTTS('middle', ['ok', 'ok', 'down', 'down', 'down']);
        const last = new ScriptedTTS('last', ['ok', 'down', newerRecovers ? 'ok' : 'down']);
        const instances = [primary, middle, last];
        const adapter = new FallbackAdapter({ ttsInstances: instances, ...NO_RETRY, sticky: true });
        const finish = new Gate();
        try {
          expect(await speak(adapter, streamed, ...instances)).toBe('middle');
          await waitForRecovery(adapter);

          middle.finish = finish;
          const older = request(adapter, streamed);
          expect(await firstAudio(older, ...instances)).toBe('middle');
          middle.finish = undefined;

          expect(await speak(adapter, streamed, ...instances)).toBe('last');
          await waitForRecovery(adapter);

          await expect(speak(adapter, streamed, ...instances)).rejects.toBeInstanceOf(
            APIConnectionError,
          );
          await waitForRecovery(adapter);
          expect(availability(adapter)).toEqual([true, false, newerRecovers]);

          finish.open();
          await finishSpeaking(older);

          expect(adapter.model).toBe('middle');
          expect(await speak(adapter, streamed, ...instances)).toBe('middle');
        } finally {
          finish.open();
          await adapter.close();
        }
      },
    );

    it('with sticky, keeps the instance when the caller closes the request early', async () => {
      const primary = new ScriptedTTS('primary', ['down']);
      const fallback = new ScriptedTTS('fallback', []);
      const finish = new Gate();
      fallback.finish = finish;
      const adapter = new FallbackAdapter({
        ttsInstances: [primary, fallback],
        ...NO_RETRY,
        sticky: true,
      });
      try {
        // the caller stops listening mid-reply (barge-in) and closes the request
        const stream = request(adapter, streamed);
        expect(await firstAudio(stream, primary, fallback)).toBe('fallback');
        stream.close();
        fallback.finish = undefined;
        // a streamed request checks the instances it found unavailable when it ends
        await vi.waitFor(() => expect(primary.requests).toBe(2));
        await waitForRecovery(adapter);
        await vi.waitFor(() => expect(adapter.status[0]!.available).toBe(true));

        expect(adapter.model).toBe('fallback');
        expect(adapter.provider).toBe('fallback-provider');
        expect(await speak(adapter, streamed, primary, fallback)).toBe('fallback');
        expect(primary.requests).toBe(2);
      } finally {
        finish.open();
        await adapter.close();
      }
    });

    // The fallback's own recovery probe is still running when an older request succeeds on it
    // (sticky restores it) and a newer request then fails on it: the newer failure marks it
    // unavailable again without starting a second probe, and the probe's outcome decides.
    it.each([
      ['succeeds', 'ok'],
      ['fails', 'held-down'],
    ] as const)(
      'with sticky, a failure during a held recovery probe marks the instance unavailable (probe %s)',
      async (_outcome, probe) => {
        const primary = new ScriptedTTS('primary', [], 'down');
        // served, older (held), concurrent failure, its probe (held), newer failure
        const fallback = new ScriptedTTS('fallback', ['ok', 'ok', 'down', probe, 'down']);
        const adapter = new FallbackAdapter({
          ttsInstances: [primary, fallback],
          ...NO_RETRY,
          sticky: true,
        });
        const events = recordAvailability(adapter);
        const fallbackEvents = () => events.filter(([n]) => n === 'fallback').map(([, a]) => a);
        const olderFinish = new Gate();
        const probeFinish = new Gate();
        try {
          expect(await speak(adapter, streamed, primary, fallback)).toBe('fallback');
          await waitForRecovery(adapter);

          fallback.finish = olderFinish;
          const older = request(adapter, streamed);
          expect(await firstAudio(older, primary, fallback)).toBe('fallback');
          fallback.finish = probeFinish;

          await expect(speak(adapter, streamed, primary, fallback)).rejects.toBeInstanceOf(
            APIConnectionError,
          );
          fallback.finish = undefined;
          await adapter.status[0]!.recoveringTask?.result;
          const probeTask = adapter.status[1]!.recoveringTask;
          expect(probeTask?.done).toBe(false);

          olderFinish.open();
          await finishSpeaking(older);
          expect(adapter.status[1]!.available).toBe(true);
          expect(fallbackEvents()).toEqual([false, true]);
          expect(adapter.status[1]!.recoveringTask).toBe(probeTask);

          await expect(speak(adapter, streamed, primary, fallback)).rejects.toBeInstanceOf(
            APIConnectionError,
          );
          expect(adapter.status[1]!.available).toBe(false);
          expect(fallbackEvents()).toEqual([false, true, false]);
          // no second probe while the first one runs
          expect(adapter.status[1]!.recoveringTask).toBe(probeTask);
          expect(fallback.requests).toBe(5);

          probeFinish.open();
          await waitForRecovery(adapter);
          // the check began before the sticky restoration, and the instance has failed again
          // since: its result, success or failure, says nothing about this episode. The newer
          // failure stands, and no backoff is imposed
          expect(adapter.status[1]!.available).toBe(false);
          expect(fallbackEvents()).toEqual([false, true, false]);
          expect(adapter.status[1]!.failedChecks).toBe(0);
          expect(adapter.status[1]!.nextCheckAt).toBe(0);
          expect(fallback.requests).toBe(5);

          // so the next request that finds it unavailable checks it at once, and that decides
          adapter.markUnAvailable(1);
          expect(adapter.status[1]!.recoveringTask).not.toBe(probeTask);
          await waitForRecovery(adapter);
          expect(fallback.requests).toBe(6);
          expect(adapter.status[1]!.available).toBe(true);
          expect(fallbackEvents()).toEqual([false, true, false, true]);
        } finally {
          olderFinish.open();
          probeFinish.open();
          await adapter.close();
        }
      },
    );

    it('with sticky, a restoration starts the recovery backoff over and a later failure checks again at once', async () => {
      const primary = new ScriptedTTS('primary', [], 'down');
      // served, older (held), concurrent failure, its check, later failure, a new check
      const fallback = new ScriptedTTS('fallback', ['ok', 'ok', 'down', 'down', 'down', 'ok']);
      const adapter = new FallbackAdapter({
        ttsInstances: [primary, fallback],
        maxRetryPerTTS: 0,
        // a failed check holds off the next for 30-60 s
        recoveryDelayMs: 60_000,
        maxRecoveryDelayMs: 60_000,
        sticky: true,
      });
      const events = recordAvailability(adapter);
      const fallbackEvents = () => events.filter(([n]) => n === 'fallback').map(([, a]) => a);
      const olderFinish = new Gate();
      try {
        expect(await speak(adapter, streamed, primary, fallback)).toBe('fallback');
        await waitForRecovery(adapter);

        fallback.finish = olderFinish;
        const older = request(adapter, streamed);
        expect(await firstAudio(older, primary, fallback)).toBe('fallback');
        fallback.finish = undefined;

        await expect(speak(adapter, streamed, primary, fallback)).rejects.toBeInstanceOf(
          APIConnectionError,
        );
        await waitForRecovery(adapter);
        expect(failedChecks(adapter)).toEqual([1, 1]);
        expect(adapter.status[1]!.nextCheckAt).toBeGreaterThan(performance.now());

        olderFinish.open();
        await finishSpeaking(older);
        expect(adapter.status[1]!.available).toBe(true);
        expect(fallbackEvents()).toEqual([false, true]);
        expect(failedChecks(adapter)).toEqual([1, 0]);
        expect(adapter.status[1]!.nextCheckAt).toBe(0);
        expect(fallback.requests).toBe(4);

        await expect(speak(adapter, streamed, primary, fallback)).rejects.toBeInstanceOf(
          APIConnectionError,
        );
        expect(fallbackEvents()).toEqual([false, true, false]);
        await waitForRecovery(adapter);
        // the later failure started a new check at once, which recovered the fallback; the
        // primary, still in its backoff, was not checked again
        expect(fallback.requests).toBe(6);
        expect(adapter.status[1]!.available).toBe(true);
        expect(fallbackEvents()).toEqual([false, true, false, true]);
        expect(failedChecks(adapter)).toEqual([1, 0]);
        expect(primary.requests).toBe(2);
      } finally {
        olderFinish.open();
        await adapter.close();
      }
    });

    it.each([
      'the request is closed',
      'the adapter is closed first',
      'the adapter is closed before the reply completes',
    ] as const)(
      'with sticky, an instance that spoke during the all-down retry is restored only while the adapter is open (%s)',
      async (how) => {
        // every instance fails; the next request retries them all and the fallback speaks,
        // then the caller stops listening (barge-in) and closes the request
        const primary = new ScriptedTTS('primary', [], 'down');
        const fallback = new ScriptedTTS('fallback', ['down', 'down']);
        const adapter = new FallbackAdapter({
          ttsInstances: [primary, fallback],
          ...NO_RETRY,
          sticky: true,
        });
        const events = recordAvailability(adapter);
        const finish = new Gate();
        try {
          await expect(speak(adapter, streamed, primary, fallback)).rejects.toBeInstanceOf(
            APIConnectionError,
          );
          await waitForRecovery(adapter);
          expect(availability(adapter)).toEqual([false, false]);

          fallback.finish = finish;
          const stream = request(adapter, streamed);
          expect(await firstAudio(stream, primary, fallback)).toBe('fallback');
          fallback.finish = undefined;
          if (how === 'the adapter is closed before the reply completes') {
            // the reply then completes normally, after the adapter closed
            await adapter.close();
            finish.open();
            await finishSpeaking(stream);
          } else {
            if (how === 'the adapter is closed first') await adapter.close();
            stream.close();
          }
          await vi.waitFor(() => expect(adapter.status[1]!.serving).toBe(0));

          const fallbackEvents = events.filter(([n]) => n === 'fallback').map(([, a]) => a);
          if (how === 'the request is closed') {
            // the fallback worked: it is available again and the sticky choice
            expect(adapter.status[1]!.available).toBe(true);
            expect(fallbackEvents).toEqual([false, true]);
            expect(adapter.model).toBe('fallback');
          } else {
            // a closed adapter marks nothing available
            expect(adapter.status[1]!.available).toBe(false);
            expect(fallbackEvents).toEqual([false]);
          }
        } finally {
          finish.open();
          await adapter.close();
        }
      },
    );

    it.each([false, true])(
      'moves the next reply away from an instance that failed after audio (sticky: %s)',
      async (sticky) => {
        // the primary speaks the opening of every reply and then drops; the backup is healthy
        const primary = new ScriptedTTS('primary', [], 'partial');
        const fallback = new ScriptedTTS('fallback', []);
        const adapter = new FallbackAdapter({
          ttsInstances: [primary, fallback],
          ...NO_RETRY,
          sticky,
        });
        const events = recordAvailability(adapter);
        try {
          // the first reply ends quietly with the primary's partial audio
          const first = await collect(request(adapter, streamed));
          expect(servedBy(first.frames, primary, fallback)).toBe('primary');
          expect(first.error).toBeUndefined();
          expect(adapter.status[0]!.available).toBe(false);
          await waitForRecovery(adapter);

          // the next replies go to the backup instead of being cut short again
          for (let i = 0; i < 2; i++) {
            expect(await speak(adapter, streamed, primary, fallback)).toBe('fallback');
            await waitForRecovery(adapter);
          }
          expect(events.filter(([n]) => n === 'primary')).toEqual([['primary', false]]);
        } finally {
          await adapter.close();
        }
      },
    );

    it('with sticky, a failure after partial audio clears the selection', async () => {
      const primary = new ScriptedTTS('primary', ['down', 'ok']);
      const fallback = new ScriptedTTS('fallback', ['ok', 'partial']);
      const last = new ScriptedTTS('last', []);
      const instances = [primary, fallback, last];
      const adapter = new FallbackAdapter({ ttsInstances: instances, ...NO_RETRY, sticky: true });
      try {
        expect(await speak(adapter, streamed, ...instances)).toBe('fallback');
        await waitForRecovery(adapter);
        expect(adapter.status[0]!.available).toBe(true);

        // the caller already heard the fallback, so the request ends quietly with its partial
        // audio rather than switching voices mid-reply; the fallback is marked unavailable and
        // is no longer the sticky choice
        const { frames, error } = await collect(request(adapter, streamed));
        expect(servedBy(frames, ...instances)).toBe('fallback');
        expect(error).toBeUndefined();
        expect(adapter.status[1]!.available).toBe(false);
        expect(adapter.status[1]!.selectionId).toBe(0);

        expect(adapter.model).toBe('primary');
        expect(await speak(adapter, streamed, ...instances)).toBe('primary');
        expect(last.requests).toBe(0);
      } finally {
        await adapter.close();
      }
    });
  });

  describe.each([false, true])('older-stream %s', (olderStreamed) => {
    describe.each([false, true])('newer-stream %s', (newerStreamed) => {
      it.each([false, true])(
        'with sticky, a success overrides a concurrent failed attempt (primary recovers first: %s)',
        async (primaryRecoversFirst) => {
          const primary = new ScriptedTTS('primary', ['down', 'ok', 'down', 'ok']);
          const fallback = new ScriptedTTS('fallback', ['ok', 'ok', 'down', 'down']);
          const adapter = new FallbackAdapter({
            ttsInstances: [primary, fallback],
            ...NO_RETRY,
            sticky: true,
          });
          const fallbackFinish = new Gate();
          const primaryRecoveryFinish = new Gate();
          try {
            expect(await speak(adapter, olderStreamed, primary, fallback)).toBe('fallback');
            await waitForRecovery(adapter);

            fallback.finish = fallbackFinish;
            const older = request(adapter, olderStreamed);
            expect(await firstAudio(older, primary, fallback)).toBe('fallback');
            fallback.finish = undefined;
            primary.finish = primaryRecoveryFinish;

            // a concurrent request fails on both instances while the older one still plays
            await expect(speak(adapter, newerStreamed, primary, fallback)).rejects.toBeInstanceOf(
              APIConnectionError,
            );

            if (primaryRecoversFirst) {
              primaryRecoveryFinish.open();
              await waitForRecovery(adapter);
            }

            fallbackFinish.open();
            await finishSpeaking(older);

            primaryRecoveryFinish.open();
            await waitForRecovery(adapter);
            expect(adapter.status[1]!.available).toBe(true);
            expect(adapter.model).toBe('fallback');
            expect(adapter.provider).toBe('fallback-provider');

            expect(await speak(adapter, newerStreamed, primary, fallback)).toBe('fallback');
            expect(primary.requests).toBe(4);
            expect(fallback.requests).toBe(5);
          } finally {
            fallbackFinish.open();
            primaryRecoveryFinish.open();
            await adapter.close();
          }
        },
      );
    });
  });
});

/** A streaming-only TTS, like the inference TTS: chunked synthesis is not supported. */
class StreamOnlyTTS extends ScriptedTTS {
  synthesizeCalls = 0;
  override synthesize(): never {
    this.synthesizeCalls++;
    throw new Error('ChunkedStream is not implemented');
  }
  override get _supportsSynthesize(): boolean {
    return false;
  }
}

describe('TTS FallbackAdapter recovery probe', () => {
  beforeAll(() => {
    initializeLogger({ pretty: false, level: 'silent' });
  });

  it.each([false, true])(
    'recovers a streaming-only instance through its stream (sticky: %s)',
    async (sticky) => {
      // the user attempt fails; the check it starts recovers the instance
      const primary = new StreamOnlyTTS('primary', ['down']);
      const fallback = new ScriptedTTS('fallback', []);
      const adapter = new FallbackAdapter({
        ttsInstances: [primary, fallback],
        ...NO_RETRY,
        sticky,
      });
      const events = recordAvailability(adapter);
      try {
        expect(await speak(adapter, true, primary, fallback)).toBe('fallback');
        await waitForRecovery(adapter);
        expect(adapter.status[0]!.available).toBe(true);
        expect(primary.requests).toBe(2); // failed, then the check through its stream
        expect(primary.synthesizeCalls).toBe(0);
        expect(events).toEqual([
          ['primary', false],
          ['primary', true],
        ]);
        expect(await speak(adapter, true, primary, fallback)).toBe(sticky ? 'fallback' : 'primary');
      } finally {
        await adapter.close();
      }
    },
  );

  it('still probes a non-streaming instance with chunked synthesis', async () => {
    const primary = new MockTTS('primary', SAMPLE_RATE, false);
    primary.shouldFail = true;
    const synthesize = vi.spyOn(primary, 'synthesize');
    const stream = vi.spyOn(primary, 'stream');
    const adapter = new FallbackAdapter({
      ttsInstances: [primary, new MockTTS('secondary')],
      ...NO_RETRY,
    });
    try {
      // the failure's check fails too; the next request skips the primary and checks it again
      await drain(adapter.synthesize('hello'));
      await waitForRecovery(adapter);
      primary.shouldFail = false;
      await drain(adapter.synthesize('hello'));
      await vi.waitFor(() => expect(adapter.status[0]!.available).toBe(true));
      expect(synthesize.mock.calls.at(-1)![0]).toContain('recovery test');
      expect(stream).not.toHaveBeenCalled();
    } finally {
      await adapter.close();
    }
  });
});

const PROBE_TEXT = 'Hello world, this is a recovery test.';

/** Each metrics event as `label:characters`, in a stable order (probes finish at any point). */
function usage(metrics: TTSMetrics[]): string[] {
  return metrics.map((m) => `${m.label}:${m.charactersCount}`).sort();
}

/** The metrics of one successful probe of `label`. */
const probeUsage = (label: string) => `${label}:${PROBE_TEXT.length}`;

/**
 * A provider whose chunked synthesis streams through a child it creates later, inside its own
 * run (as the AssemblyAI TTS does); it does not advertise streaming itself.
 */
class DeferredChildTTS extends TTS {
  label = 'deferred';
  down = true;
  constructor() {
    super(SAMPLE_RATE, 1, { streaming: false });
  }
  synthesize(text: string, connOptions?: APIConnectOptions, abortSignal?: AbortSignal) {
    return new DeferredChildChunkedStream(this, text, connOptions, abortSignal);
  }
  stream(options?: { connOptions?: APIConnectOptions }) {
    return new DeferredChildStream(this, options?.connOptions);
  }
}

class DeferredChildStream extends SynthesizeStream {
  label = 'deferred.SynthesizeStream';
  constructor(
    private provider: DeferredChildTTS,
    connOptions?: APIConnectOptions,
  ) {
    super(provider, connOptions);
  }
  protected async run(): Promise<void> {
    for await (const _ of this.input) {
      if (this.abortController.signal.aborted) return;
    }
    if (this.provider.down) throw new APIConnectionError({ message: 'deferred down' });
    this.queue.put({
      requestId: 'req',
      segmentId: 'seg',
      frame: new AudioFrame(new Int16Array(240), SAMPLE_RATE, 1, 240),
      final: false,
    });
  }
}

class DeferredChildChunkedStream extends ChunkedStream {
  label = 'deferred.ChunkedStream';
  constructor(
    private provider: DeferredChildTTS,
    text: string,
    private options?: APIConnectOptions,
    abortSignal?: AbortSignal,
  ) {
    super(text, provider, options, abortSignal);
  }
  protected async run(): Promise<void> {
    // created here, after synthesize() returned
    const child = this.provider.stream({ connOptions: this.options });
    child.pushText(this.inputText);
    child.endInput();
    for await (const audio of child) {
      if (audio === SynthesizeStream.END_OF_STREAM) break;
      this.queue.put(audio);
    }
    if (child.error) throw child.error;
  }
}

describe('TTS FallbackAdapter recovery probe isolation', () => {
  beforeAll(() => {
    initializeLogger({ pretty: false, level: 'silent' });
  });

  it('forwards the metrics of a successful recovery probe once', async () => {
    // a successful probe is a real synthesis the provider bills, so usage reporting includes it
    const primary = new StreamOnlyTTS('primary', ['down']);
    const fallback = new ScriptedTTS('fallback', []);
    const adapter = new FallbackAdapter({ ttsInstances: [primary, fallback], ...NO_RETRY });
    const metrics: TTSMetrics[] = [];
    adapter.on('metrics_collected', (m) => metrics.push(m));
    try {
      expect(await speak(adapter, true, primary, fallback)).toBe('fallback');
      await waitForRecovery(adapter);
      expect(adapter.status[0]!.available).toBe(true);
      expect(primary.requests).toBe(2);
      await delay(0);

      // the served request's metrics and the probe's, once each
      expect(usage(metrics)).toEqual(['fallback:5', probeUsage('primary')].sort());
      // the probe's are marked as a recovery check, a real request's are not
      const probe = metrics.find((m) => m.label === 'primary')!;
      const served = metrics.find((m) => m.label === 'fallback')!;
      expect(probe.recovery).toBe(true);
      expect(served.recovery).toBeUndefined();
    } finally {
      await adapter.close();
    }
  });

  it.each(['before', 'after'] as const)(
    'drops a speech id another listener stamped on the probe metrics (listener %s the adapter)',
    async (order) => {
      // a session using the provider directly stamps its speech on the metrics object it gets
      const primary = new StreamOnlyTTS('primary', ['down']);
      const stamp = (m: TTSMetrics) => {
        m.speechId = 'speech-1';
      };
      if (order === 'before') primary.on('metrics_collected', stamp);
      const fallback = new ScriptedTTS('fallback', []);
      const adapter = new FallbackAdapter({ ttsInstances: [primary, fallback], ...NO_RETRY });
      if (order === 'after') primary.on('metrics_collected', stamp);
      const metrics: TTSMetrics[] = [];
      adapter.on('metrics_collected', (m) => metrics.push(m));
      try {
        expect(await speak(adapter, true, primary, fallback)).toBe('fallback');
        await waitForRecovery(adapter);
        await delay(0);
        const probe = metrics.find((m) => m.recovery)!;
        expect(probe.charactersCount).toBe(PROBE_TEXT.length);
        expect(probe.speechId).toBeUndefined();
      } finally {
        await adapter.close();
      }
    },
  );

  it('does not forward a recovery probe notice while the instance serves another request', async () => {
    const primary = new ScriptedTTS('primary', ['ok', 'down', 'ok']);
    primary.notify = true;
    const fallback = new ScriptedTTS('fallback', []);
    const adapter = new FallbackAdapter({ ttsInstances: [primary, fallback], ...NO_RETRY });
    const voices: string[] = [];
    adapter.on('fallback_activated', (event) => voices.push(event.voice));
    const olderFinish = new Gate();
    try {
      // an older request keeps the primary serving while its recovery probe runs
      primary.finish = olderFinish;
      const older = request(adapter, true);
      expect(await firstAudio(older, primary, fallback)).toBe('primary');
      primary.finish = undefined;

      expect(await speak(adapter, true, primary, fallback)).toBe('fallback');
      await waitForRecovery(adapter);
      expect(primary.requests).toBe(3);
      expect(adapter.status[0]!.available).toBe(true);

      olderFinish.open();
      await finishSpeaking(older);
      await delay(0);
      // the older request's notice and the failed attempt's, not the probe's
      expect(voices).toEqual(['hello', 'hello']);
      expect(voices).not.toContain(PROBE_TEXT);
    } finally {
      olderFinish.open();
      await adapter.close();
    }
  });

  it.each(PATHS)(
    'forwards events of a request a listener starts from a recovery probe notice (%s)',
    async (_path, followStreamed) => {
      // a caller's own listener on the instance runs while the probe's stream emits; a request it
      // starts through the adapter is a real request, whose metrics and notices are forwarded
      const primary = new ScriptedTTS('primary', ['down']);
      primary.notify = true;
      const fallback = new ScriptedTTS('fallback', []);
      fallback.notify = true;
      const adapter = new FallbackAdapter({ ttsInstances: [primary, fallback], ...NO_RETRY });
      const metrics: TTSMetrics[] = [];
      adapter.on('metrics_collected', (m) => metrics.push(m));
      const voices: string[] = [];
      adapter.on('fallback_activated', (event) => voices.push(event.voice));
      let follow: Promise<Name> | undefined;
      primary.on('fallback_activated', (event) => {
        if (event.voice === PROBE_TEXT) follow = speak(adapter, followStreamed, primary, fallback);
      });
      try {
        expect(await speak(adapter, true, primary, fallback)).toBe('fallback');
        await waitForRecovery(adapter);
        await vi.waitFor(() => expect(follow).toBeDefined());
        expect(await follow).toBe('fallback');
        await delay(0);

        // the original request's, the follow-up's and the probe's (a real synthesis)
        expect(usage(metrics)).toEqual(['fallback:5', 'fallback:5', probeUsage('primary')].sort());
        // the failed attempt's notice, the original request's and (a streamed follow-up's; the
        // scripted chunked synthesis sends none); not the probe's
        expect(voices).toEqual(followStreamed ? ['hello', 'hello', 'hello'] : ['hello', 'hello']);
      } finally {
        await follow?.catch(() => {});
        await adapter.close();
      }
    },
  );

  it.each(
    ([2, 3, 4] as const).flatMap((layers) =>
      (
        [
          ['stream', true],
          ['chunked synthesis', false],
        ] as const
      ).map(([path, streaming]) => [layers, path, streaming] as const),
    ),
  )(
    'forwards the metrics of a probe once through %i nested adapters (%s)',
    async (layers, _path, streaming) => {
      // the outermost adapter probes the next one down, and so on to the child that synthesizes
      const primary = streaming
        ? new ScriptedTTS('primary', [])
        : new MockTTS('primary', SAMPLE_RATE, false);
      let outer: TTS = primary;
      for (let i = 0; i < layers; i++) {
        outer = new FallbackAdapter({ ttsInstances: [outer], ...NO_RETRY });
      }
      const adapter = outer as FallbackAdapter;
      const metrics: TTSMetrics[] = [];
      adapter.on('metrics_collected', (m) => metrics.push(m));
      try {
        adapter.markUnAvailable(0);
        await waitForRecovery(adapter);
        await delay(0);
        expect(adapter.status[0]!.available).toBe(true);
        // the innermost child's synthesis for the probe, once: no layer duplicates it
        expect(usage(metrics)).toEqual([probeUsage('primary')]);

        // a real request through every layer is forwarded too
        await drain(streaming ? streamText(adapter, 'hello') : adapter.synthesize('hello'));
        await delay(0);
        expect(usage(metrics)).toEqual([probeUsage('primary'), 'primary:5'].sort());
      } finally {
        await adapter.close();
      }
    },
  );

  it('forwards the metrics of a probe once through a StreamAdapter around a nested adapter', async () => {
    // the middle adapter streams (it has a streaming backup), so it wraps the inner adapter,
    // whose only instance does not stream, in a StreamAdapter that synthesizes per sentence
    const primary = new MockTTS('primary', SAMPLE_RATE, false);
    const inner = new FallbackAdapter({ ttsInstances: [primary], ...NO_RETRY });
    const middle = new FallbackAdapter({
      ttsInstances: [inner, new ScriptedTTS('fallback', [])],
      ...NO_RETRY,
    });
    const outer = new FallbackAdapter({ ttsInstances: [middle], ...NO_RETRY });
    const metrics: TTSMetrics[] = [];
    outer.on('metrics_collected', (m) => metrics.push(m));
    try {
      outer.markUnAvailable(0);
      await waitForRecovery(outer);
      await delay(0);
      expect(outer.status[0]!.available).toBe(true);
      expect(usage(metrics)).toEqual([probeUsage('primary')]);

      // a real request through the same path is forwarded too
      await drain(streamText(outer, 'hello'));
      await delay(0);
      expect(usage(metrics)).toEqual([probeUsage('primary'), 'primary:5'].sort());
    } finally {
      await outer.close();
    }
  });

  it('forwards a StreamAdapter request a caller makes, even from a probe notice', async () => {
    // a StreamAdapter the caller wraps around an adapter: its requests are real wherever started
    const other = new MockTTS('other', SAMPLE_RATE, false);
    const wrappedAdapter = new FallbackAdapter({ ttsInstances: [other], ...NO_RETRY });
    const wrapped = new StreamAdapter(wrappedAdapter);
    const metrics: TTSMetrics[] = [];
    wrappedAdapter.on('metrics_collected', (m) => metrics.push(m));

    const primary = new ScriptedTTS('primary', ['down']);
    primary.notify = true;
    const fallback = new ScriptedTTS('fallback', []);
    const adapter = new FallbackAdapter({ ttsInstances: [primary, fallback], ...NO_RETRY });
    let follow: Promise<void> | undefined;
    primary.on('fallback_activated', (event) => {
      if (event.voice === PROBE_TEXT) follow = drain(streamText(wrapped, 'hello'));
    });
    try {
      // outside any probe
      await drain(streamText(wrapped, 'hello'));
      await delay(0);
      expect(metrics.map((m) => [m.label, m.charactersCount])).toEqual([['other', 5]]);

      // from a listener reacting to a probe's notice
      expect(await speak(adapter, true, primary, fallback)).toBe('fallback');
      await waitForRecovery(adapter);
      await vi.waitFor(() => expect(follow).toBeDefined());
      await follow;
      await delay(0);
      expect(metrics.map((m) => [m.label, m.charactersCount])).toEqual([
        ['other', 5],
        ['other', 5],
      ]);
    } finally {
      await follow?.catch(() => {});
      await adapter.close();
      await wrapped.close();
    }
  });

  it('does not emit a failed probe as an error on the instance', async () => {
    // a caller may also use the instance directly and count its errors; a probe is not its request
    const primary = new ScriptedTTS('primary', ['down', 'down']);
    const fallback = new ScriptedTTS('fallback', []);
    const adapter = new FallbackAdapter({ ttsInstances: [primary, fallback], ...NO_RETRY });
    const errors: TTSError[] = [];
    primary.on('error', (error) => errors.push(error));
    try {
      expect(await speak(adapter, true, primary, fallback)).toBe('fallback');
      await waitForRecovery(adapter);
      expect(primary.requests).toBe(2);
      expect(adapter.status[0]!.available).toBe(false);
      // the user attempt's failure only
      expect(errors).toHaveLength(1);
    } finally {
      await adapter.close();
    }
  });

  it.each(PATHS)(
    'emits the error of a request a listener makes directly on another TTS from a probe notice (%s)',
    async (_path, streamed) => {
      // not through an adapter: the caller's own request on a provider, which fails
      const other = new ScriptedTTS('last', ['down']);
      const otherErrors: TTSError[] = [];
      other.on('error', (error) => otherErrors.push(error));
      const connOptions = { maxRetry: 0, timeoutMs: 1000, retryIntervalMs: 0 };

      const primary = new ScriptedTTS('primary', ['down']);
      primary.notify = true;
      const fallback = new ScriptedTTS('fallback', []);
      const adapter = new FallbackAdapter({ ttsInstances: [primary, fallback], ...NO_RETRY });
      let follow: Promise<unknown> | undefined;
      primary.on('fallback_activated', (event) => {
        if (event.voice !== PROBE_TEXT) return;
        follow = (async () => {
          let stream: ChunkedStream | SynthesizeStream;
          if (streamed) {
            const s = other.stream({ connOptions });
            s.pushText('hello');
            s.endInput();
            stream = s;
          } else {
            stream = other.synthesize('hello', connOptions);
          }
          await drain(stream);
          return stream.error;
        })();
      });
      try {
        expect(await speak(adapter, true, primary, fallback)).toBe('fallback');
        await waitForRecovery(adapter);
        await vi.waitFor(() => expect(follow).toBeDefined());
        expect(await follow).toBeInstanceOf(APIConnectionError);
        expect(otherErrors).toHaveLength(1);
      } finally {
        await follow?.catch(() => {});
        await adapter.close();
      }
    },
  );

  it.each(['directly', 'through a StreamAdapter around a nested adapter'] as const)(
    'does not emit errors from a child stream a probed provider creates later (%s)',
    async (how) => {
      const provider = new DeferredChildTTS();
      const errors: TTSError[] = [];
      provider.on('error', (error) => errors.push(error));
      const instance =
        how === 'directly'
          ? provider
          : new StreamAdapter(new FallbackAdapter({ ttsInstances: [provider], ...NO_RETRY }));
      const adapter = new FallbackAdapter({ ttsInstances: [instance], ...NO_RETRY });
      try {
        adapter.markUnAvailable(0);
        await waitForRecovery(adapter);
        await delay(0);
        expect(adapter.status[0]!.available).toBe(false); // the probe failed
        expect(errors).toEqual([]);

        // a real request's failure is still emitted
        await drain(
          provider.synthesize('hello', { maxRetry: 0, timeoutMs: 1000, retryIntervalMs: 0 }),
        );
        await delay(0);
        expect(errors.length).toBeGreaterThan(0);
      } finally {
        await adapter.close();
      }
    },
  );

  it('gives up on a probe that never answers, so a later request can check again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] });
    // the user attempt fails; the first probe connects but never answers; the next recovers
    const primary = new ScriptedTTS('primary', ['down', 'held-down']);
    const stall = new Gate(); // never opened
    primary.finish = stall;
    const fallback = new ScriptedTTS('fallback', []);
    const adapter = new FallbackAdapter({ ttsInstances: [primary, fallback], ...NO_RETRY });
    try {
      expect(await speak(adapter, true, primary, fallback)).toBe('fallback');
      await stall.held;
      primary.finish = undefined;
      expect(primary.requests).toBe(2);

      await vi.advanceTimersByTimeAsync(10_000); // the probe's deadline
      await waitForRecovery(adapter);
      expect(adapter.status[0]!.available).toBe(false);
      expect(adapter.status[0]!.failedChecks).toBe(1);

      // the next request skips the primary and checks it again
      expect(await speak(adapter, true, primary, fallback)).toBe('fallback');
      await waitForRecovery(adapter);
      expect(primary.requests).toBe(3);
      expect(adapter.status[0]!.available).toBe(true);
    } finally {
      stall.open();
      await adapter.close();
      vi.useRealTimers();
    }
  });

  it.each(
    ([2, 3] as const).flatMap((layers) =>
      (
        [
          ['stream', true],
          ['chunked synthesis', false],
        ] as const
      ).map(([path, streaming]) => [layers, path, streaming] as const),
    ),
  )('checks through %i nested adapters without retries (%s)', async (layers, _path, streaming) => {
    // every adapter retries its instances twice on a real request; a check retries nothing
    const leaf = streaming
      ? new ScriptedTTS('primary', [])
      : new MockTTS('primary', SAMPLE_RATE, false);
    const retries: number[] = [];
    if (streaming) {
      const stream = leaf.stream.bind(leaf);
      vi.spyOn(leaf, 'stream').mockImplementation((options) => {
        retries.push(options!.connOptions!.maxRetry);
        return stream(options);
      });
    } else {
      const synthesize = leaf.synthesize.bind(leaf);
      vi.spyOn(leaf, 'synthesize').mockImplementation((text, connOptions, signal) => {
        retries.push(connOptions!.maxRetry);
        return synthesize(text, connOptions, signal);
      });
    }
    let outer: TTS = leaf;
    for (let i = 0; i < layers; i++) {
      outer = new FallbackAdapter({ ttsInstances: [outer], ...NO_RETRY, maxRetryPerTTS: 2 });
    }
    const adapter = outer as FallbackAdapter;
    try {
      adapter.markUnAvailable(0);
      await waitForRecovery(adapter);
      expect(adapter.status[0]!.available).toBe(true);
      expect(retries.length).toBeGreaterThan(0);
      expect(retries.every((n) => n === 0)).toBe(true);
    } finally {
      await adapter.close();
    }
  });

  it('does not report recovery when closed while a probe holds after audio', async () => {
    const primary = new ScriptedTTS('primary', ['down', 'ok']);
    const fallback = new ScriptedTTS('fallback', []);
    const adapter = new FallbackAdapter({ ttsInstances: [primary, fallback], ...NO_RETRY });
    const events = recordAvailability(adapter);
    const probeFinish = new Gate();
    try {
      // the user attempt ignores the gate; the probe holds at it after its audio
      primary.finish = probeFinish;
      expect(await speak(adapter, true, primary, fallback)).toBe('fallback');
      await probeFinish.held;
      await delay(20); // the probe reads its audio
      expect(primary.requests).toBe(2);

      await adapter.close();
      expect(adapter.status[0]!.available).toBe(false);
      expect(events).toEqual([['primary', false]]);
    } finally {
      probeFinish.open();
      await adapter.close();
    }
  });
});

describe('TTS FallbackAdapter recovery backoff', () => {
  beforeAll(() => {
    initializeLogger({ pretty: false, level: 'silent' });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('doubles the window from recoveryDelayMs, capped at maxRecoveryDelayMs', async () => {
    const adapter = new FallbackAdapter({
      ttsInstances: [new ScriptedTTS('primary', [])],
      recoveryDelayMs: 1000,
      maxRecoveryDelayMs: 10_000,
    });
    try {
      // the top of the jitter range is the window itself
      vi.spyOn(Math, 'random').mockReturnValue(1);
      expect([1, 2, 3, 4, 5, 6, 7, 8].map((n) => adapter.recoveryBackoffMs(n))).toEqual([
        1000, 2000, 4000, 8000, 10_000, 10_000, 10_000, 10_000,
      ]);
      // a long outage stays at the cap rather than overflowing
      expect(adapter.recoveryBackoffMs(10_000)).toBe(10_000);
      expect(adapter.recoveryBackoffMs(Number.MAX_SAFE_INTEGER)).toBe(10_000);
    } finally {
      await adapter.close();
    }
  });

  it('applies equal jitter: between half the window and the whole window', async () => {
    const adapter = new FallbackAdapter({
      ttsInstances: [new ScriptedTTS('primary', [])],
      recoveryDelayMs: 1000,
      maxRecoveryDelayMs: 30_000,
    });
    try {
      const random = vi.spyOn(Math, 'random');
      // window 5 is 16 s
      random.mockReturnValue(0);
      expect(adapter.recoveryBackoffMs(5)).toBe(8000);
      random.mockReturnValue(0.5);
      expect(adapter.recoveryBackoffMs(5)).toBe(12_000);
      random.mockRestore();
      for (let i = 0; i < 100; i++) {
        const ms = adapter.recoveryBackoffMs(5);
        expect(ms).toBeGreaterThanOrEqual(8000);
        expect(ms).toBeLessThanOrEqual(16_000);
      }
    } finally {
      await adapter.close();
    }
  });

  it('checks at once after a failure, sends nothing while idle, and starts over on recovery', async () => {
    // the backoff runs on the monotonic clock
    let now = 1_000_000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.spyOn(Math, 'random').mockReturnValue(1); // jitter at the top: the window itself
    // the user attempt and three checks fail; the fourth check recovers it
    const primary = new ScriptedTTS('primary', ['down', 'down', 'down', 'down']);
    const fallback = new ScriptedTTS('fallback', []);
    const adapter = new FallbackAdapter({
      ttsInstances: [primary, fallback],
      maxRetryPerTTS: 0,
      recoveryDelayMs: 1000,
      maxRecoveryDelayMs: 30_000,
    });
    const at = (ms: number) => {
      now = 1_000_000 + ms;
    };
    const speakAt = async (ms: number) => {
      at(ms);
      expect(await speak(adapter, true, primary, fallback)).toBe('fallback');
      await waitForRecovery(adapter);
    };
    try {
      // the failure's check runs at once, despite the 1 s base delay
      await speakAt(0);
      expect(primary.requests).toBe(2);
      expect(adapter.status[0]!.failedChecks).toBe(1);
      expect(adapter.status[0]!.nextCheckAt).toBe(1_000_000 + 1000);

      // idle, even long past the window: nothing is sent
      at(600_000);
      await delay(20);
      expect(primary.requests).toBe(2);
      at(0);

      // window 1 (1 x 1 s): a request inside it starts no check, one after it does
      await speakAt(999);
      expect(primary.requests).toBe(2);
      await speakAt(1000);
      expect(primary.requests).toBe(3);
      expect(adapter.status[0]!.nextCheckAt).toBe(1_000_000 + 1000 + 2000);

      // window 2 (2 x 1 s), then window 3 (4 x 1 s)
      await speakAt(2999);
      expect(primary.requests).toBe(3);
      await speakAt(3000);
      expect(primary.requests).toBe(4);
      expect(adapter.status[0]!.failedChecks).toBe(3);
      expect(adapter.status[0]!.nextCheckAt).toBe(1_000_000 + 3000 + 4000);
      await speakAt(6999);
      expect(primary.requests).toBe(4);

      // the next check recovers it, and the backoff starts over
      await speakAt(7000);
      expect(primary.requests).toBe(5);
      expect(adapter.status[0]!.available).toBe(true);
      expect(adapter.status[0]!.failedChecks).toBe(0);
      expect(adapter.status[0]!.nextCheckAt).toBe(0);

      // a new failure is checked at once again
      primary.responses.push('down', 'down');
      at(7001);
      expect(await speak(adapter, true, primary, fallback)).toBe('fallback');
      await waitForRecovery(adapter);
      expect(primary.requests).toBe(7);
      expect(adapter.status[0]!.failedChecks).toBe(1);
    } finally {
      await adapter.close();
    }
  });

  it('with sticky, a request checks the unavailable instances it did not reach, within the backoff', async () => {
    let now = 1_000_000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.spyOn(Math, 'random').mockReturnValue(1); // jitter at the top: the window itself
    const at = (ms: number) => {
      now = 1_000_000 + ms;
    };
    const primary = new ScriptedTTS('primary', [], 'down');
    const fallback = new ScriptedTTS('fallback', []);
    const adapter = new FallbackAdapter({
      ttsInstances: [primary, fallback],
      maxRetryPerTTS: 0,
      recoveryDelayMs: 1000,
      maxRecoveryDelayMs: 30_000,
      sticky: true,
    });
    try {
      // the primary fails and its check fails: window 1 s
      expect(await speak(adapter, true, primary, fallback)).toBe('fallback');
      await waitForRecovery(adapter);
      expect(primary.requests).toBe(2);

      // the sticky fallback serves every request; each then checks the unreached primary once
      // its window has passed
      at(500);
      expect(await speak(adapter, true, primary, fallback)).toBe('fallback');
      await waitForRecovery(adapter);
      expect(primary.requests).toBe(2);
      at(1000);
      expect(await speak(adapter, true, primary, fallback)).toBe('fallback');
      await waitForRecovery(adapter);
      expect(primary.requests).toBe(3);

      // a request closed early (barge-in) checks it too: window 2 is 2 s
      at(3000);
      fallback.finish = new Gate();
      const stream = request(adapter, true);
      expect(await firstAudio(stream, primary, fallback)).toBe('fallback');
      stream.close();
      fallback.finish = undefined;
      await vi.waitFor(() => expect(primary.requests).toBe(4));
      await waitForRecovery(adapter);
      expect(adapter.status[0]!.failedChecks).toBe(3);
    } finally {
      await adapter.close();
    }
  });

  it('closing stops a stalled check of a non-streaming instance at once', async () => {
    const setTimer = vi.spyOn(globalThis, 'setTimeout');
    const clearTimer = vi.spyOn(globalThis, 'clearTimeout');
    // a non-streaming instance whose synthesis never settles and ignores its abort signal
    class StalledChunk extends ChunkedStream {
      label = 'stalled.ChunkedStream';
      protected run(): Promise<void> {
        return new Promise(() => {});
      }
    }
    class StalledTTS extends TTS {
      label = 'stalled';
      constructor() {
        super(SAMPLE_RATE, 1, { streaming: false });
      }
      synthesize(text: string, connOptions?: APIConnectOptions, abortSignal?: AbortSignal) {
        return new StalledChunk(text, this, connOptions, abortSignal);
      }
      stream(): SynthesizeStream {
        throw new Error('not streaming');
      }
    }
    const adapter = new FallbackAdapter({ ttsInstances: [new StalledTTS()], ...NO_RETRY });
    adapter.markUnAvailable(0);
    const check = adapter.status[0]!.recoveringTask!;
    await delay(10);
    expect(check.done).toBe(false);
    // the check's 10 s deadline
    const deadlineCall = setTimer.mock.calls.findIndex(([, ms]) => ms === 10_000);
    expect(deadlineCall).toBeGreaterThanOrEqual(0);
    const deadline = setTimer.mock.results[deadlineCall]!.value;

    const started = Date.now();
    await adapter.close();
    expect(Date.now() - started).toBeLessThan(500);
    expect(check.done).toBe(true);
    expect(adapter.status[0]!.recoveringTask).toBeNull();
    // its deadline is cleared with it
    expect(clearTimer).toHaveBeenCalledWith(deadline);
  });

  it.each(PATHS)(
    'starts the check of an instance a %s request found unavailable at the right time',
    async (_path, streamed) => {
      // a streamed request checks the instances it found unavailable when it ends; a chunked
      // one checks each as it fails
      const primary = new ScriptedTTS('primary', ['down']);
      const fallback = new ScriptedTTS('fallback', []);
      const finish = new Gate();
      fallback.finish = finish;
      const adapter = new FallbackAdapter({ ttsInstances: [primary, fallback], ...NO_RETRY });
      try {
        const stream = request(adapter, streamed);
        expect(await firstAudio(stream, primary, fallback)).toBe('fallback');
        expect(adapter.status[0]!.available).toBe(false);
        await delay(20);
        // the request is still running
        expect(primary.requests).toBe(streamed ? 1 : 2);
        fallback.finish = undefined;
        finish.open();
        await finishSpeaking(stream);
        await vi.waitFor(() => expect(primary.requests).toBe(2));
      } finally {
        finish.open();
        await adapter.close();
      }
    },
  );

  it('starts no recovery check once closed', async () => {
    const primary = new ScriptedTTS('primary', []);
    const adapter = new FallbackAdapter({ ttsInstances: [primary], ...NO_RETRY });
    await adapter.close();
    adapter.markUnAvailable(0);
    await delay(20);
    expect(primary.requests).toBe(0);
    expect(adapter.status[0]!.recoveringTask).toBeNull();
  });

  it.each([
    'directly',
    'through a nested adapter',
    'through a StreamAdapter around a nested adapter',
  ] as const)('checks with the text of the instance actually tried (%s)', async (how) => {
    // a TTS that chooses its own check sentence
    class CustomCheckTTS extends MockTTS {
      override _recoveryText(): string {
        return 'Custom check sentence.';
      }
    }
    // it does not stream, so every check reaches it as chunked synthesis of the check text
    const child = new CustomCheckTTS('child', SAMPLE_RATE, false);
    const synthesize = vi.spyOn(child, 'synthesize');
    const inner =
      how === 'directly' ? child : new FallbackAdapter({ ttsInstances: [child], ...NO_RETRY });
    const instance =
      how === 'through a StreamAdapter around a nested adapter' ? new StreamAdapter(inner) : inner;
    const adapter = new FallbackAdapter({ ttsInstances: [instance], ...NO_RETRY });
    try {
      adapter.markUnAvailable(0);
      await waitForRecovery(adapter);
      await delay(0);
      expect(adapter.status[0]!.available).toBe(true);
      expect(synthesize.mock.calls.map((call) => call[0])).toEqual(['Custom check sentence.']);
    } finally {
      await adapter.close();
    }
  });
});

describe('TTS FallbackAdapter recovery check text', () => {
  beforeAll(() => {
    initializeLogger({ pretty: false, level: 'silent' });
  });

  /** A TTS with its own check sentence; it records the text of every request it gets. */
  class CustomTextTTS extends ScriptedTTS {
    override _recoveryText(): string {
      return 'Custom check sentence.';
    }
  }

  it.each(PATHS)(
    'gives each instance an inner adapter tries during a check its own text (%s)',
    async (_path, streaming) => {
      // the outer adapter checks the inner one; the inner tries a TTS with its own check
      // sentence, which fails, then a plain TTS
      const texts: Record<string, string[]> = { custom: [], plain: [] };
      let custom: TTS;
      let plain: TTS;
      if (streaming) {
        const c = new CustomTextTTS('primary', ['down', 'down']);
        const p = new ScriptedTTS('fallback', []);
        c.notify = p.notify = true;
        c.on('fallback_activated', (e) => texts.custom!.push(e.voice));
        p.on('fallback_activated', (e) => texts.plain!.push(e.voice));
        [custom, plain] = [c, p];
      } else {
        class CustomMock extends MockTTS {
          override _recoveryText(): string {
            return 'Custom check sentence.';
          }
        }
        const c = new CustomMock('custom', SAMPLE_RATE, false);
        c.shouldFail = true;
        const p = new MockTTS('plain', SAMPLE_RATE, false);
        const cs = vi.spyOn(c, 'synthesize');
        const ps = vi.spyOn(p, 'synthesize');
        [custom, plain] = [c, p];
        texts.custom = cs.mock.calls as unknown as string[];
        texts.plain = ps.mock.calls as unknown as string[];
      }
      const inner = new FallbackAdapter({ ttsInstances: [custom, plain], ...NO_RETRY });
      const outer = new FallbackAdapter({ ttsInstances: [inner], ...NO_RETRY });
      try {
        outer.markUnAvailable(0);
        await waitForRecovery(outer);
        await waitForRecovery(inner);
        await delay(0);
        expect(outer.status[0]!.available).toBe(true);
        const sent = (key: 'custom' | 'plain') =>
          streaming ? texts[key]! : (texts[key] as unknown as string[][]).map((call) => call[0]);
        // the custom TTS got its own sentence (from the outer check, and from the inner
        // adapter's own check after it failed); the plain one got the default
        expect(sent('custom').length).toBeGreaterThan(0);
        expect(new Set(sent('custom'))).toEqual(new Set(['Custom check sentence.']));
        expect(sent('plain')).toEqual([PROBE_TEXT]);
      } finally {
        await outer.close();
      }
    },
  );
});

describe('TTS FallbackAdapter non-API failures', () => {
  beforeAll(() => {
    initializeLogger({ pretty: false, level: 'silent' });
  });

  /** A TTS whose synthesize() and stream() throw a plain Error, as an unsupported method does. */
  class PlainErrorTTS extends ScriptedTTS {
    override synthesize(): never {
      this.requests++;
      throw new Error('ChunkedStream is not implemented');
    }
    override stream(): never {
      this.requests++;
      throw new Error('stream is not implemented');
    }
  }

  it.each(PATHS)(
    'fails over from a TTS that throws a plain error (%s)',
    async (_path, streamed) => {
      const primary = new PlainErrorTTS('primary', []);
      const fallback = new ScriptedTTS('fallback', []);
      const adapter = new FallbackAdapter({ ttsInstances: [primary, fallback], ...NO_RETRY });
      const events = recordAvailability(adapter);
      try {
        expect(await speak(adapter, streamed, primary, fallback)).toBe('fallback');
        expect(adapter.status[0]!.available).toBe(false);
        expect(events.filter(([n]) => n === 'primary')).toEqual([['primary', false]]);
        await waitForRecovery(adapter);
      } finally {
        await adapter.close();
      }
    },
  );

  it('fails over from a streaming-only TTS on a chunked request', async () => {
    // the inference TTS streams only: its synthesize() throws a plain Error
    const primary = new StreamOnlyTTS('primary', []);
    const fallback = new ScriptedTTS('fallback', []);
    const adapter = new FallbackAdapter({ ttsInstances: [primary, fallback], ...NO_RETRY });
    try {
      expect(await speak(adapter, false, primary, fallback)).toBe('fallback');
      expect(primary.synthesizeCalls).toBe(1);
      expect(adapter.status[0]!.available).toBe(false);
    } finally {
      await adapter.close();
    }
  });

  it.each(PATHS)(
    'reports that every TTS failed when all throw plain errors (%s)',
    async (_path, streamed) => {
      const primary = new PlainErrorTTS('primary', []);
      const fallback = new PlainErrorTTS('fallback', []);
      const adapter = new FallbackAdapter({ ttsInstances: [primary, fallback], ...NO_RETRY });
      try {
        const failure = speak(adapter, streamed, primary, fallback);
        await expect(failure).rejects.toBeInstanceOf(APIConnectionError);
        await expect(failure).rejects.toThrow('all TTS instances failed');
        expect(availability(adapter)).toEqual([false, false]);
      } finally {
        await adapter.close();
      }
    },
  );
});

describe('TTS FallbackAdapter stream input after the stream ends', () => {
  beforeAll(() => {
    initializeLogger({ pretty: false, level: 'silent' });
  });

  /** Reads a stream to its end, with its input left open. */
  async function readToEnd(stream: SynthesizeStream): Promise<number> {
    let frames = 0;
    for await (const event of stream) {
      if (event === SynthesizeStream.END_OF_STREAM) break;
      frames++;
    }
    return frames;
  }

  const buffered = (stream: SynthesizeStream) =>
    (stream as unknown as { tokenBuffer: unknown[] }).tokenBuffer.length;

  it('stops reading input once a failure after audio ends the stream', async () => {
    const primary = new MockTTS('primary');
    primary.shouldFail = true;
    primary.failAfterAudio = true;
    const adapter = new FallbackAdapter({
      ttsInstances: [primary, new MockTTS('secondary')],
      ...NO_RETRY,
    });
    const stream = adapter.stream();
    try {
      stream.pushText('hello world.'); // input left open
      expect(await readToEnd(stream)).toBe(1);
      expect(stream.error).toBeUndefined();
      await delay(20);

      // the stream is done: further text is not taken in
      const before = buffered(stream);
      stream.pushText('more text.');
      await delay(20);
      expect(buffered(stream)).toBe(before);
    } finally {
      stream.close();
      await adapter.close();
    }
  });

  it('reports that every TTS failed without waiting for the input to end', async () => {
    const primary = new MockTTS('primary');
    primary.shouldFail = true;
    const secondary = new MockTTS('secondary');
    secondary.shouldFail = true;
    const adapter = new FallbackAdapter({ ttsInstances: [primary, secondary], ...NO_RETRY });
    const stream = adapter.stream();
    try {
      stream.pushText('hello world.'); // input left open
      const ended = await Promise.race([
        readToEnd(stream).then(() => true),
        delay(1000).then(() => false),
      ]);
      expect(ended).toBe(true);
      expect(stream.error).toBeInstanceOf(APIConnectionError);
      expect(stream.error!.message).toContain('all TTS instances failed');

      const before = buffered(stream);
      stream.pushText('more text.');
      await delay(20);
      expect(buffered(stream)).toBe(before);
    } finally {
      stream.close();
      await adapter.close();
    }
  });
});

describe('TTS FallbackAdapter outer retries', () => {
  beforeAll(() => {
    initializeLogger({ pretty: false, level: 'silent' });
  });

  /**
   * A TTS whose first `failures` user attempts fail after reading one token; every attempt
   * records the text it got. Recovery checks (which send the check sentence) always succeed.
   */
  class FailingAttemptsTTS extends TTS {
    label = 'failing-attempts';
    /** The text each user attempt received, in order (recovery checks left out). */
    attempts: string[][] = [];
    failed = new Future();
    constructor(private readonly failures: number) {
      super(SAMPLE_RATE, 1, { streaming: true });
    }
    synthesize(): ChunkedStream {
      throw new Error('not used');
    }
    stream(options?: { connOptions?: APIConnectOptions }): SynthesizeStream {
      const { attempts, failed, failures } = this;
      class Attempt extends SynthesizeStream {
        label = 'failing-attempts.stream';
        protected async run(): Promise<void> {
          const texts: string[] = [];
          let check = false;
          for await (const input of this.input) {
            if (typeof input !== 'string') continue;
            if (texts.length === 0 && input === PROBE_TEXT) check = true;
            if (!check && texts.length === 0) attempts.push(texts);
            texts.push(input);
            if (!check && attempts.length <= failures) {
              failed.resolve();
              throw new APIConnectionError({ message: 'down' });
            }
          }
          this.queue.put({
            requestId: 'req',
            segmentId: 'seg',
            frame: new AudioFrame(new Int16Array(240), SAMPLE_RATE, 1, 240),
            final: false,
          });
        }
      }
      return new Attempt(this, options?.connOptions);
    }
  }

  const buffered = (stream: SynthesizeStream) =>
    (stream as unknown as { tokenBuffer: unknown[] }).tokenBuffer.length;

  it('gives a retried request the text pushed while it waited to retry', async () => {
    const provider = new FailingAttemptsTTS(1);
    const adapter = new FallbackAdapter({ ttsInstances: [provider], ...NO_RETRY });
    // the caller's request retries once
    const stream = adapter.stream({
      connOptions: { maxRetry: 1, retryIntervalMs: 100, timeoutMs: 5000 },
    });
    try {
      stream.pushText('hello ');
      await provider.failed.await;
      // the first attempt failed before any audio; the request waits 100 ms to retry
      await delay(20);
      stream.pushText('world');
      stream.endInput();

      let frames = 0;
      for await (const event of stream) {
        if (event === SynthesizeStream.END_OF_STREAM) break;
        frames++;
      }
      expect(frames).toBe(1);
      expect(stream.error).toBeUndefined();
      // the first attempt got "hello ", the retry exactly the whole text
      expect(provider.attempts).toEqual([['hello '], ['hello ', 'world']]);
    } finally {
      stream.close();
      await adapter.close();
    }
  });

  it('ends the input once the retries are exhausted', async () => {
    const provider = new FailingAttemptsTTS(Infinity);
    const adapter = new FallbackAdapter({ ttsInstances: [provider], ...NO_RETRY });
    const stream = adapter.stream({
      connOptions: { maxRetry: 1, retryIntervalMs: 100, timeoutMs: 5000 },
    });
    try {
      stream.pushText('hello '); // input left open
      for await (const event of stream) {
        if (event === SynthesizeStream.END_OF_STREAM) break;
      }
      // both attempts failed with the replayed text, and the request failed
      expect(provider.attempts).toEqual([['hello '], ['hello ']]);
      expect(stream.error).toBeInstanceOf(APIConnectionError);

      // the stream is complete: its input has ended, so further text is not taken in
      const before = buffered(stream);
      stream.pushText('more text.');
      await delay(20);
      expect(buffered(stream)).toBe(before);
      expect(provider.attempts).toHaveLength(2);
    } finally {
      stream.close();
      await adapter.close();
    }
  });
});

describe('TTS FallbackAdapter recovery check details', () => {
  beforeAll(() => {
    initializeLogger({ pretty: false, level: 'silent' });
  });

  /** A streaming TTS whose chunked and streamed synthesis fail independently. */
  class SplitTTS extends ScriptedTTS {
    synthesizeCalls = 0;
    streamCalls = 0;
    constructor(
      name: Name,
      private readonly synthesizeFails: (call: number) => boolean,
      private readonly streamFails: (call: number) => boolean,
    ) {
      super(name, []);
    }
    override synthesize(text: string, connOptions?: APIConnectOptions, abortSignal?: AbortSignal) {
      const call = ++this.synthesizeCalls;
      this.requests++;
      const response = this.synthesizeFails(call) ? 'down' : 'ok';
      return new ScriptedTTSChunkedStream(
        this,
        text,
        response,
        undefined,
        connOptions,
        abortSignal,
      );
    }
    override stream(options?: { connOptions?: APIConnectOptions }) {
      const call = ++this.streamCalls;
      this.requests++;
      const response = this.streamFails(call) ? 'down' : 'ok';
      return new ScriptedTTSStream(this, response, undefined, options?.connOptions);
    }
  }

  it('checks with chunked synthesis an instance whose chunked synthesis failed', async () => {
    // its HTTP synthesis is down while its websocket stream works
    const primary = new SplitTTS(
      'primary',
      () => true,
      () => false,
    );
    const fallback = new ScriptedTTS('fallback', []);
    const adapter = new FallbackAdapter({ ttsInstances: [primary, fallback], ...NO_RETRY });
    try {
      expect(await speak(adapter, false, primary, fallback)).toBe('fallback');
      await waitForRecovery(adapter);
      // the check used synthesize(), which is still down
      expect(primary.streamCalls).toBe(0);
      expect(primary.synthesizeCalls).toBe(2);
      expect(adapter.status[0]!.available).toBe(false);
    } finally {
      await adapter.close();
    }
  });

  it('checks with chunked synthesis an instance whose stream is down', async () => {
    // its chunked synthesis failed once and is back; its stream stays down
    const primary = new SplitTTS(
      'primary',
      (call) => call === 1,
      () => true,
    );
    const fallback = new ScriptedTTS('fallback', []);
    const adapter = new FallbackAdapter({ ttsInstances: [primary, fallback], ...NO_RETRY });
    try {
      expect(await speak(adapter, false, primary, fallback)).toBe('fallback');
      await waitForRecovery(adapter);
      expect(primary.streamCalls).toBe(0);
      expect(adapter.status[0]!.available).toBe(true);
    } finally {
      await adapter.close();
    }
  });

  it('checks with its stream an instance whose stream failed', async () => {
    const primary = new SplitTTS(
      'primary',
      () => false,
      () => true,
    );
    const fallback = new ScriptedTTS('fallback', []);
    const adapter = new FallbackAdapter({ ttsInstances: [primary, fallback], ...NO_RETRY });
    try {
      expect(await speak(adapter, true, primary, fallback)).toBe('fallback');
      await waitForRecovery(adapter);
      expect(primary.synthesizeCalls).toBe(0);
      expect(primary.streamCalls).toBe(2);
      expect(adapter.status[0]!.available).toBe(false);
    } finally {
      await adapter.close();
    }
  });

  it('checks a streaming-only instance with its stream after a chunked request', async () => {
    // like the inference TTS: chunked synthesis is not supported at all
    const primary = new StreamOnlyTTS('primary', []);
    const fallback = new ScriptedTTS('fallback', []);
    const adapter = new FallbackAdapter({ ttsInstances: [primary, fallback], ...NO_RETRY });
    try {
      expect(await speak(adapter, false, primary, fallback)).toBe('fallback');
      await waitForRecovery(adapter);
      expect(primary.synthesizeCalls).toBe(1); // the request only
      expect(primary.requests).toBe(1); // the check, through its stream
      expect(adapter.status[0]!.available).toBe(true);
    } finally {
      await adapter.close();
    }
  });

  it('keeps checking the way an instance failed when other requests trigger the check', async () => {
    // announcements use synthesize() and replies stream(); the provider's HTTP synthesis is down
    // while its websocket stream works
    const primary = new SplitTTS(
      'primary',
      () => true,
      () => false,
    );
    const fallback = new ScriptedTTS('fallback', []);
    const adapter = new FallbackAdapter({ ttsInstances: [primary, fallback], ...NO_RETRY });
    try {
      expect(await speak(adapter, false, primary, fallback)).toBe('fallback');
      await waitForRecovery(adapter);
      expect(adapter.status[0]!.available).toBe(false);

      // a reply skips the primary and starts its check: still with synthesize(), which failed
      expect(await speak(adapter, true, primary, fallback)).toBe('fallback');
      await vi.waitFor(() => expect(primary.synthesizeCalls).toBe(3));
      await waitForRecovery(adapter);
      expect(primary.streamCalls).toBe(0);
      expect(adapter.status[0]!.available).toBe(false);

      // so the next announcement is not sent to the broken endpoint
      expect(await speak(adapter, false, primary, fallback)).toBe('fallback');
    } finally {
      await adapter.close();
    }
  });

  it('does not count a check whose stream fails after its end marker as recovered', async () => {
    // audio, then the end-of-stream marker, then the provider fails
    class LateFailureTTS extends ScriptedTTS {
      override stream(options?: { connOptions?: APIConnectOptions }) {
        this.requests++;
        const tag = this.tag;
        class LateFailure extends SynthesizeStream {
          label = 'late-failure.stream';
          protected async run(): Promise<void> {
            for await (const _ of this.input) {
              // read the check text
            }
            this.queue.put({
              requestId: 'req',
              segmentId: 'seg',
              frame: new AudioFrame(new Int16Array(240).fill(tag), SAMPLE_RATE, 1, 240),
              final: true,
            });
            this.queue.put(SynthesizeStream.END_OF_STREAM);
            await delay(12);
            throw new APIConnectionError({ message: 'failed after the end marker' });
          }
        }
        return new LateFailure(this, options?.connOptions);
      }
    }
    const primary = new LateFailureTTS('primary', []);
    const fallback = new ScriptedTTS('fallback', []);
    const adapter = new FallbackAdapter({ ttsInstances: [primary, fallback], ...NO_RETRY });
    try {
      adapter.markUnAvailable(0);
      await waitForRecovery(adapter);
      expect(primary.requests).toBe(1);
      expect(adapter.status[0]!.available).toBe(false);
    } finally {
      await adapter.close();
    }
  });

  it('starts no check of an instance that is already available', async () => {
    const primary = new ScriptedTTS('primary', []);
    const adapter = new FallbackAdapter({ ttsInstances: [primary], ...NO_RETRY });
    try {
      adapter.startRecovery(0);
      await waitForRecovery(adapter);
      expect(primary.requests).toBe(0);
      expect(adapter.status[0]!.recoveringTask).toBeNull();
    } finally {
      await adapter.close();
    }
  });

  it.each([
    ['recoveryDelayMs', -1],
    ['recoveryDelayMs', Number.NaN],
    ['recoveryDelayMs', Number.POSITIVE_INFINITY],
    ['maxRecoveryDelayMs', -1],
    ['maxRecoveryDelayMs', Number.NaN],
    ['maxRecoveryDelayMs', Number.POSITIVE_INFINITY],
  ] as const)('rejects %s %s', (option, value) => {
    expect(
      () =>
        new FallbackAdapter({ ttsInstances: [new ScriptedTTS('primary', [])], [option]: value }),
    ).toThrow(option);
  });

  it('accepts 0 delays: no backoff', async () => {
    const adapter = new FallbackAdapter({
      ttsInstances: [new ScriptedTTS('primary', [])],
      recoveryDelayMs: 0,
      maxRecoveryDelayMs: 0,
    });
    expect(adapter.recoveryBackoffMs(5)).toBe(0);
    await adapter.close();
  });
});

describe('TTS FallbackAdapter recovery checks and plugin retries', () => {
  beforeAll(() => {
    initializeLogger({ pretty: false, level: 'silent' });
  });

  /** Ignores the connection options it is given and always retries 3 times; always fails. */
  class OwnRetriesTTS extends TTS {
    label = 'own-retries';
    attempts = 0;
    private readonly own = { maxRetry: 3, retryIntervalMs: 0, timeoutMs: 1000 };
    constructor(streaming: boolean) {
      super(SAMPLE_RATE, 1, { streaming });
    }
    synthesize(text: string): ChunkedStream {
      const tts = { count: () => this.attempts++ };
      class Attempt extends ChunkedStream {
        label = 'own-retries.chunked';
        protected async run(): Promise<void> {
          tts.count();
          throw new APIConnectionError({ message: 'down' });
        }
      }
      return new Attempt(text, this, this.own);
    }
    stream(): SynthesizeStream {
      const tts = { count: () => this.attempts++ };
      class Attempt extends SynthesizeStream {
        label = 'own-retries.stream';
        protected async run(): Promise<void> {
          tts.count();
          throw new APIConnectionError({ message: 'down' });
        }
      }
      return new Attempt(this, this.own);
    }
  }

  it.each([
    ['synthesize', false],
    ['stream', true],
  ] as const)(
    'a recovery check makes one attempt even when the TTS sets its own retries (%s)',
    async (_path, streaming) => {
      const primary = new OwnRetriesTTS(streaming);
      primary.on('error', () => {});
      const adapter = new FallbackAdapter({ ttsInstances: [primary], ...NO_RETRY });
      try {
        adapter.markUnAvailable(0);
        await waitForRecovery(adapter);
        expect(adapter.status[0]!.available).toBe(false);
        expect(primary.attempts).toBe(1);

        // a real request on the TTS still retries as it says
        primary.attempts = 0;
        const request = streaming ? primary.stream() : primary.synthesize('hello');
        if (request instanceof SynthesizeStream) {
          request.pushText('hello');
          request.endInput();
        }
        await drain(request);
        await vi.waitFor(() => expect(primary.attempts).toBe(4));
      } finally {
        await adapter.close();
      }
    },
  );
});
