// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  APIConnectionError,
  APIError,
  APIStatusError,
  APITimeoutError,
  DEFAULT_API_CONNECT_OPTIONS,
  llm,
  voice,
} from '@livekit/agents';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DecisionModel, type DecisionModelOptions } from './decision_model.js';

const URL = 'https://gateway.vlm.run/typesafe/v1/systemone';
const QUESTIONS = {
  human: new llm.Probability('The caller wants a human.'),
  intent: new llm.Choice('Intent?', { booking: 'Reservation', other: 'Other' }),
  frustration: new llm.Score('Frustration?', ['Calm', 'Annoyed', 'Angry']),
};

function responseBody() {
  return {
    id: 'sysone-1',
    model: 'qwen/qwen3.8-27b',
    answers: {
      human: { type: 'noul', noul: 0.9 },
      intent: {
        type: 'choice',
        choice: 'booking',
        probabilities: { booking: 0.8, other: 0.2 },
        confidence: 0.5,
      },
      frustration: {
        type: 'score',
        score: 1.4,
        probabilities: { 0: 0.1, 1: 0.4, 2: 0.5 },
        legend: { 0: 'Calm', 1: 'Annoyed', 2: 'Angry' },
        confidence: 0.1,
      },
    },
    usage: { input_tokens: 50, output_tokens: 5, reads: 1, cost: 0.001 },
  };
}

function modelFor(
  body: unknown = responseBody(),
  status = 200,
  options: Partial<DecisionModelOptions> = {},
) {
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { 'x-request-id': 'request-1', 'content-type': 'application/json' },
      }),
    ),
  );
  return {
    model: new DecisionModel({ apiKey: 'vlm-test', fetch, ...options }),
    fetch,
  };
}

function sent(fetch: ReturnType<typeof vi.fn<typeof globalThis.fetch>>) {
  const [url, init] = fetch.mock.calls[0]!;
  return {
    url: String(url),
    body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    headers: new Headers(init?.headers),
  };
}

beforeEach(() => {
  vi.stubEnv('VLMRUN_API_KEY', '');
  vi.stubEnv('VLMRUN_GATEWAY_BASE_URL', '');
  vi.stubEnv('VLMRUN_GATEWAY_URL', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('VLM Run DecisionModel', () => {
  it('sends a System One batch with a bearer key', async () => {
    const { model, fetch } = modelFor();
    const context = new llm.ChatContext();
    context.addMessage({ role: 'user', content: 'Please book a table.' });
    await model.evaluate({ input: context, decisions: QUESTIONS });
    const request = sent(fetch);
    expect(request.url).toBe(URL);
    expect(request.headers.get('authorization')).toBe('Bearer vlm-test');
    expect(request.headers.get('x-vlmrun-client')).toMatch(/^livekit-agents\//);
    expect(request.body).toMatchObject({
      model: 'qwen/qwen3.8-27b',
      state: 'user: Please book a table.',
      questions: {
        human: { type: 'noul' },
        intent: { criteria: QUESTIONS.intent.options },
        frustration: { criteria: QUESTIONS.frustration.levels },
      },
    });
  });

  it('fails construction when the API key is missing', () => {
    expect(() => new DecisionModel()).toThrow('VLMRUN_API_KEY is required');
  });

  it('uses a decision timeout beyond the gateway deadline and preserves explicit timeout', async () => {
    vi.useFakeTimers();
    try {
      for (const connOptions of [undefined, DEFAULT_API_CONNECT_OPTIONS]) {
        const pending: { resolve?: (response: Response) => void } = {};
        const fetch = vi.fn<typeof globalThis.fetch>(
          async () =>
            new Promise<Response>((resolve) => {
              pending.resolve = resolve;
            }),
        );
        const model = new DecisionModel({ apiKey: 'vlm-test', fetch });
        const request = model.evaluate({ input: 'hi', decisions: QUESTIONS, connOptions });
        await vi.advanceTimersByTimeAsync(60_001);
        expect(fetch).toHaveBeenCalledOnce();
        pending.resolve?.(
          new Response(JSON.stringify(responseBody()), {
            headers: { 'content-type': 'application/json' },
          }),
        );
        await expect(request).resolves.toBeDefined();
      }

      const explicit = vi.fn<typeof globalThis.fetch>(async () => new Promise<Response>(() => {}));
      const model = new DecisionModel({ apiKey: 'vlm-test', fetch: explicit });
      const request = model.evaluate({
        input: 'hi',
        decisions: QUESTIONS,
        connOptions: { maxRetry: 0, retryIntervalMs: 0, timeoutMs: 10_000 },
      });
      const rejected = expect(request).rejects.toBeInstanceOf(APITimeoutError);
      await vi.advanceTimersByTimeAsync(10_000);
      await rejected;
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses the fallback attempt timeout even when the session timeout was inherited', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Promise<Response>(() => {}));
    const model = new DecisionModel({ apiKey: 'vlm-test', fetch });
    const fallback = new llm.DecisionModelFallbackAdapter({
      models: [model],
      attemptTimeoutMs: 10_000,
    });
    try {
      const session = new voice.AgentSession({ vad: null });
      const request = fallback.evaluate({
        input: '',
        decisions: QUESTIONS,
        connOptions: session.connOptions.llmConnOptions,
      });
      const rejected = expect(request).rejects.toBeInstanceOf(APIConnectionError);
      await vi.advanceTimersByTimeAsync(10_000);
      await rejected;
      expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    } finally {
      await fallback.aclose();
      vi.useRealTimers();
    }
  });

  it('keeps IPv6 brackets and ports in the provider', () => {
    const model = new DecisionModel({ apiKey: 'vlm-test', baseURL: 'http://[::1]:8080' });
    expect(model.provider).toBe('[::1]:8080');
  });

  it('reads the key and gateway URL from the environment', async () => {
    vi.stubEnv('VLMRUN_API_KEY', 'vlm-env');
    vi.stubEnv('VLMRUN_GATEWAY_BASE_URL', 'https://user:secret@gw.example.com/v1');
    const { model, fetch } = modelFor(responseBody(), 200, {
      model: 'qwen/qwen3.5-0.8b',
      apiKey: undefined,
    });
    await model.evaluate({ input: '', decisions: QUESTIONS });
    expect([model.model, model.provider]).toEqual(['qwen/qwen3.5-0.8b', 'gw.example.com']);
    expect(sent(fetch).url).toBe('https://user:secret@gw.example.com/typesafe/v1/systemone');
    expect(sent(fetch).headers.get('authorization')).toBe('Bearer vlm-env');
  });

  it('uses the System One route when configured with an OpenAI SDK URL', async () => {
    vi.stubEnv('VLMRUN_GATEWAY_URL', 'https://gateway.vlm.run/v1/openai/');
    const { model, fetch } = modelFor();
    await model.evaluate({ input: '', decisions: QUESTIONS });
    expect(sent(fetch).url).toBe(URL);
  });

  it('decodes every kind with distributions and usage', async () => {
    const { model } = modelFor();
    const metrics: Array<{ inputTokens?: number }> = [];
    model.on('metrics_collected', (metric) => metrics.push(metric));
    const response = await model.evaluate({ input: '', decisions: QUESTIONS });
    expect(response.results.human?.value).toBe(0.9);
    expect(response.results.intent).toMatchObject({
      value: 'booking',
      probabilities: { booking: 0.8, other: 0.2 },
    });
    expect(response.results.frustration).toMatchObject({
      value: 1.4,
      probabilities: { 0: 0.1, 1: 0.4, 2: 0.5 },
      levels: ['Calm', 'Annoyed', 'Angry'],
    });
    expect(response.errors).toEqual({});
    expect([response.model, response.provider, response.requestId]).toEqual([
      'qwen/qwen3.8-27b',
      'gateway.vlm.run',
      'sysone-1',
    ]);
    expect([response.inputTokens, response.outputTokens]).toEqual([50, 5]);
    expect(metrics[0]?.inputTokens).toBe(50);
  });

  it('reports an invalid answer without dropping the batch', async () => {
    const body = responseBody();
    body.answers.intent.choice = 'invented';
    const response = await modelFor(body).model.evaluate({ input: '', decisions: QUESTIONS });
    expect(Object.keys(response.errors)).toEqual(['intent']);
    expect(Object.keys(response.results)).toEqual(['human', 'frustration']);
  });

  it('does not retry authentication errors', async () => {
    const { model, fetch } = modelFor({ detail: 'Invalid API key' }, 401);
    const error: unknown = await model
      .evaluate({
        input: '',
        decisions: QUESTIONS,
        connOptions: { maxRetry: 2, retryIntervalMs: 0, timeoutMs: 1000 },
      })
      .catch((value: unknown) => value);
    expect(error).toBeInstanceOf(APIStatusError);
    expect(error).toMatchObject({ statusCode: 401, requestId: 'request-1' });
    expect((error as APIStatusError).body).toContain('Invalid API key');
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('retries rate limits according to connection options', async () => {
    const { model, fetch } = modelFor(responseBody());
    fetch.mockResolvedValueOnce(new Response('{}', { status: 429 }));
    await model.evaluate({
      input: '',
      decisions: QUESTIONS,
      connOptions: { maxRetry: 1, retryIntervalMs: 0, timeoutMs: 1000 },
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([429, 503])('honors Retry-After on HTTP %i', async (status) => {
    vi.useFakeTimers();
    try {
      const { model, fetch } = modelFor();
      fetch.mockResolvedValueOnce(new Response('{}', { status, headers: { 'Retry-After': '1' } }));
      const request = model.evaluate({
        input: '',
        decisions: QUESTIONS,
        connOptions: { maxRetry: 1, retryIntervalMs: 0, timeoutMs: 2000 },
      });
      await vi.advanceTimersByTimeAsync(999);
      expect(fetch).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      await request;
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('surfaces a cooldown longer than the retry limit without another request', async () => {
    const { model, fetch } = modelFor();
    fetch.mockResolvedValueOnce(
      new Response('{}', { status: 429, headers: { 'Retry-After': '90' } }),
    );
    await expect(model.evaluate({ input: '', decisions: QUESTIONS })).rejects.toMatchObject({
      statusCode: 429,
      retryAfterMs: 90_000,
    });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('does not retry a non-JSON successful response', async () => {
    const { model, fetch } = modelFor();
    fetch.mockResolvedValue(new Response('<html>', { status: 200 }));
    const error: unknown = await model
      .evaluate({
        input: '',
        decisions: QUESTIONS,
        connOptions: { maxRetry: 2, retryIntervalMs: 0, timeoutMs: 1000 },
      })
      .catch((value: unknown) => value);
    expect(error).toBeInstanceOf(APIError);
    expect(error).toMatchObject({ retryable: false });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('uses global fetch when no fetch implementation is supplied', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Promise.resolve(
        new Response(JSON.stringify(responseBody()), {
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );
    vi.stubGlobal('fetch', fetch);
    const model = new DecisionModel({ apiKey: 'vlm-test' });
    const response = await model.evaluate({ input: '', decisions: QUESTIONS });
    expect(Object.keys(response.results)).toEqual(Object.keys(QUESTIONS));
    expect(fetch).toHaveBeenCalledOnce();
  });
});
