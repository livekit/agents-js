// SPDX-FileCopyrightText: 2024 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  APIConnectionError,
  type APIError,
  tts as agentsTts,
  initializeLogger,
  log,
} from '@livekit/agents';
import { STT } from '@livekit/agents-plugin-openai';
import { tts } from '@livekit/agents-plugins-test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TTS } from './tts.js';

initializeLogger({ pretty: false, level: 'silent' });

const hasRimeConfig = Boolean(process.env.RIME_API_KEY && process.env.OPENAI_API_KEY);

function pcmChunk(byteLength: number): Uint8Array {
  const chunk = new Uint8Array(byteLength);
  for (let i = 0; i < chunk.length; i += 2) {
    chunk[i] = 1;
  }
  return chunk;
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), ms);
  });

  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

describe('Rime TTS streaming', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    { status: 401, maxRetry: 2, attempts: 1 },
    { status: 503, maxRetry: 2, attempts: 3 },
    { status: 503, maxRetry: 0, attempts: 1 },
  ])(
    'reports terminal HTTP $status once after $attempts attempts',
    async ({ status, maxRetry, attempts }) => {
      const fetch = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(async () => new Response(null, { status }));
      const value = new TTS({ apiKey: 'test-key' });
      const errors: unknown[] = [];
      value.on('error', (event) => errors.push(event));
      const stream = value.synthesize('Hello.', { maxRetry, timeoutMs: 100, retryIntervalMs: 0 });
      const frames = [];
      for await (const frame of stream) frames.push(frame);
      // Let any rejected background task reach the test runner.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(frames).toEqual([]);
      expect(fetch).toHaveBeenCalledTimes(attempts);
      expect(errors).toEqual([
        expect.objectContaining({
          label: value.label,
          recoverable: false,
          error: expect.objectContaining({ statusCode: status }),
        }),
      ]);
      await value.close();
    },
  );

  it('retries after a body timeout even when HTTP cancellation does not settle', async () => {
    let finishCancellation!: () => void;
    const cancellation = new Promise<void>((resolve) => {
      finishCancellation = resolve;
    });
    let requestSignal: AbortSignal | undefined;
    const cancel = vi.fn(() => {
      expect(requestSignal?.aborted).toBe(true);
      return cancellation;
    });
    const body = new ReadableStream<Uint8Array>({ cancel });
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementationOnce(async (_url, init) => {
        requestSignal = init?.signal ?? undefined;
        return new Response(body);
      })
      .mockImplementationOnce(async () => {
        expect(requestSignal?.aborted).toBe(true);
        expect(cancel).toHaveBeenCalledOnce();
        expect(body.locked).toBe(false);
        return new Response(Buffer.from(pcmChunk(9600)));
      });
    const value = new TTS({ apiKey: 'test-key' });
    const errors: APIError[] = [];
    value.on('error', (event) => errors.push(event.error as APIError));
    const stream = value.synthesize('Hello.', {
      maxRetry: 1,
      retryIntervalMs: 0,
      timeoutMs: 30,
    });
    const completed = (async () => {
      let frames = 0;
      for await (const frame of stream) {
        void frame;
        frames++;
      }
      return frames;
    })();
    try {
      const result = await withTimeout(completed, 1000);
      expect(result).not.toBe('timeout');
      expect(result).toBeGreaterThan(0);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(errors).toHaveLength(0);
      expect(body.locked).toBe(false);
    } finally {
      finishCancellation();
      await completed;
      await value.close();
    }
  });

  it.each(['body failure', 'timeout'])(
    'does not retry HTTP %s after audio delivery',
    async (mode) => {
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({
        start(value) {
          controller = value;
        },
      });
      const fetch = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response(body))
        .mockImplementation(async () => new Response(Buffer.from(pcmChunk(9600))));
      const value = new TTS({ apiKey: 'test-key' });
      const errors: APIError[] = [];
      value.on('error', (event) => errors.push(event.error as APIError));
      const stream = value.synthesize('Hello.', {
        maxRetry: 2,
        retryIntervalMs: 0,
        timeoutMs: 100,
      });
      controller.enqueue(pcmChunk(9600));
      expect((await stream.next()).done).toBe(false);
      if (mode === 'body failure') controller.error(new Error('private provider error'));
      for await (const frame of stream) void frame;
      expect(fetch).toHaveBeenCalledOnce();
      expect(errors).toHaveLength(1);
      expect(errors[0]!.retryable).toBe(false);
      expect(String(errors[0])).not.toContain('private provider error');
      await value.close();
    },
  );

  it('preserves model-specific default speakers', () => {
    const defaultTTS = new TTS({ apiKey: 'test-rime-key' });
    const explicitCodaTTS = new TTS({ apiKey: 'test-rime-key', modelId: 'coda' });

    expect(defaultTTS).toHaveProperty('opts.modelId', 'coda');
    expect(defaultTTS).toHaveProperty('opts.speaker', 'luna');
    expect(explicitCodaTTS).toHaveProperty('opts.modelId', 'coda');
    expect(explicitCodaTTS).toHaveProperty('opts.speaker', 'lyra');
  });

  it('warns when the Arcana model is selected', () => {
    const warnSpy = vi.spyOn(log(), 'warn');
    const rimeTTS = new TTS({ apiKey: 'test-rime-key', modelId: 'arcana' });

    expect(warnSpy).toHaveBeenCalledWith(
      "Rime Arcana is no longer supported. Use modelId: 'coda' instead",
    );

    warnSpy.mockClear();
    rimeTTS.updateOptions({ modelId: 'arcana' });

    expect(warnSpy).toHaveBeenCalledWith(
      "Rime Arcana is no longer supported. Use modelId: 'coda' instead",
    );
  });

  it('emits audio before the Rime response body closes', async () => {
    let bodyController!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        bodyController = controller;
      },
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'audio/pcm' },
      }),
    );

    const rimeTTS = new TTS({
      apiKey: 'test-rime-key',
      baseURL: 'https://rime.test/v1/rime-tts',
      allowCustomEndpoint: true,
      modelId: 'coda',
      samplingRate: 16000,
      repetition_penalty: 1.1,
      temperature: 0.5,
      top_p: 0.9,
      max_tokens: 200,
      timeScaleFactor: 1.2,
    });

    const stream = rimeTTS.synthesize('This should stream before the response ends.');
    const firstAudio = stream.next();

    bodyController.enqueue(pcmChunk(3200));
    bodyController.enqueue(pcmChunk(3200));

    const firstResult = await withTimeout(firstAudio, 1000);
    expect(firstResult).not.toBe('timeout');
    if (firstResult === 'timeout') return;

    expect(firstResult.done).toBe(false);
    expect(firstResult.value.final).toBe(false);
    expect(firstResult.value.frame.samplesPerChannel).toBe(1600);
    expect(fetchSpy).toHaveBeenCalledOnce();
    const request = fetchSpy.mock.calls[0]?.[1];
    expect(JSON.parse(request?.body as string)).toMatchObject({
      modelId: 'coda',
      speaker: 'lyra',
      repetition_penalty: 1.1,
      temperature: 0.5,
      top_p: 0.9,
      max_tokens: 200,
      timeScaleFactor: 1.2,
    });

    bodyController.close();

    const finalResult = await stream.next();
    expect(finalResult.done).toBe(false);
    expect(finalResult.value.final).toBe(true);

    const doneResult = await stream.next();
    expect(doneResult.done).toBe(true);
  });
});

if (hasRimeConfig) {
  describe('Rime TTS', async () => {
    await tts(new TTS(), new STT(), { streaming: false });
  });
} else {
  describe('Rime TTS', () => {
    it.skip('requires RIME_API_KEY and OPENAI_API_KEY', () => {});
  });
}

describe('Rime TTS with a fallback adapter', () => {
  it('keeps a recovery probe failure off its errors but reports a real request once', async () => {
    // nothing listens on this loopback port, and the key is fake: every request fails to connect
    const value = new TTS({ apiKey: 'test-key', baseURL: 'http://127.0.0.1:1' });
    const errors: unknown[] = [];
    value.on('error', (event) => errors.push(event));
    const adapter = new agentsTts.FallbackAdapter({
      ttsInstances: [value],
      maxRetryPerTTS: 0,
      recoveryDelayMs: 60_000,
    });
    try {
      adapter.markUnAvailable(0);
      await vi.waitFor(() => expect(adapter.status[0]!.recoveringTask).toBeNull());
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(adapter.status[0]!.available).toBe(false); // the probe failed
      expect(errors).toEqual([]);

      const stream = value.synthesize('Hello.', {
        maxRetry: 0,
        timeoutMs: 1000,
        retryIntervalMs: 0,
      });
      for await (const frame of stream) void frame;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(errors).toEqual([
        expect.objectContaining({
          type: 'tts_error',
          label: value.label,
          recoverable: false,
          error: expect.any(APIConnectionError),
        }),
      ]);
    } finally {
      await adapter.close();
    }
  });
});
