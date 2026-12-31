// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { APIStatusError, llm } from '@livekit/agents';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DecisionModel, type DecisionModelOptions } from './decision_model.js';

const QUESTIONS = {
  human: new llm.Probability('The caller wants a human.'),
  intent: new llm.Choice('Intent?', { booking: 'Reservation', other: 'Other' }),
  frustration: new llm.Score('Frustration?', ['Calm', 'Annoyed', 'Angry']),
};

function responseBody(): Record<string, unknown> {
  return {
    model: 'pplx-decider-flash-latest',
    answers: {
      human: { type: 'noul', noul: 0.9 },
      intent: {
        type: 'choice',
        choice: 'booking',
        confidence: 0.6,
        probabilities: { booking: 0.8, other: 0.2 },
      },
      frustration: {
        type: 'score',
        score: 1.4,
        confidence: 0.4,
        legend: { 0: 'Calm', 1: 'Annoyed', 2: 'Angry' },
        probabilities: { 0: 0.1, 1: 0.4, 2: 0.5 },
      },
    },
    usage: { input_tokens: 50, output_tokens: 3 },
  };
}

function modelFor(
  body: unknown,
  status = 200,
  options: Partial<DecisionModelOptions> = {},
): { model: DecisionModel; fetch: ReturnType<typeof vi.fn<typeof globalThis.fetch>> } {
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    Promise.resolve(
      Response.json(body, {
        status,
        headers: { 'x-request-id': 'request-1' },
      }),
    ),
  );
  return {
    model: new DecisionModel({ apiKey: 'test-key', fetch, ...options }),
    fetch,
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('Perplexity DecisionModel', () => {
  it('sends one batch with bearer authentication and attribution', async () => {
    const { model, fetch } = modelFor(responseBody());
    const context = llm.ChatContext.empty();
    context.addMessage({ role: 'system', content: 'Never shown to the decision model.' });
    context.addMessage({ role: 'user', content: 'Please book a table.' });

    await model.evaluate({
      input: context,
      decisions: QUESTIONS,
      extraHeaders: {
        Authorization: 'caller-value',
        'X-Pplx-Integration': 'caller-value',
        'X-Trace-Id': 'trace',
      },
    });

    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0]?.[0]).toBe('https://api.perplexity.ai/v1/decisions');
    const init = fetch.mock.calls[0]?.[1];
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe('Bearer test-key');
    expect(headers.get('x-pplx-integration')).toBe(`livekit-agents/${__PACKAGE_VERSION__}`);
    expect(headers.get('x-trace-id')).toBe('trace');
    expect(JSON.parse(String(init?.body))).toEqual({
      model: 'pplx-decider-flash-latest',
      state: 'user: Please book a table.',
      questions: {
        human: { type: 'noul', instructions: 'The caller wants a human.' },
        intent: {
          type: 'choice',
          instructions: 'Intent?',
          criteria: { booking: 'Reservation', other: 'Other' },
        },
        frustration: {
          type: 'score',
          instructions: 'Frustration?',
          criteria: ['Calm', 'Annoyed', 'Angry'],
        },
      },
    });
  });

  it('decodes every kind from string-keyed distributions', async () => {
    const { model } = modelFor(responseBody());
    const response = await model.evaluate({ input: '', decisions: QUESTIONS });

    expect(response.errors).toEqual({});
    expect(response.results.human?.value).toBe(0.9);
    expect(response.results.intent).toMatchObject({
      kind: 'choice',
      value: 'booking',
      probabilities: { booking: 0.8, other: 0.2 },
    });
    expect(response.results.frustration).toMatchObject({
      kind: 'score',
      value: 1.4,
      probabilities: { 0: 0.1, 1: 0.4, 2: 0.5 },
      levels: ['Calm', 'Annoyed', 'Angry'],
    });
    expect([response.model, response.provider, response.requestId]).toEqual([
      'pplx-decider-flash-latest',
      'Perplexity',
      'request-1',
    ]);
    expect([response.inputTokens, response.outputTokens]).toEqual([50, 3]);
  });

  it('sends web grounding options when configured', async () => {
    const { model, fetch } = modelFor(responseBody(), 200, {
      model: 'pplx-decider-v1.3',
      mode: 'web_grounding',
      maxStalenessInS: 3600,
    });
    await model.evaluate({ input: 'https://example.com/menu', decisions: QUESTIONS });
    const payload = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body));
    expect([payload.model, payload.mode, payload.max_staleness]).toEqual([
      'pplx-decider-v1.3',
      'web_grounding',
      3600,
    ]);
  });

  it('fails construction for invalid configuration', () => {
    vi.stubEnv('PERPLEXITY_API_KEY', '');
    expect(() => new DecisionModel()).toThrow('PERPLEXITY_API_KEY');
    vi.stubEnv('PERPLEXITY_API_KEY', 'env-key');
    expect(() => new DecisionModel({ maxStalenessInS: 60 })).toThrow('web_grounding');
    expect(() => new DecisionModel({ mode: 'web_grounding', maxStalenessInS: -1 })).toThrow(
      'non-negative',
    );
  });

  it('uses the environment key and built-in fetch', async () => {
    const { fetch } = modelFor(responseBody());
    vi.stubGlobal('fetch', fetch);
    vi.stubEnv('PERPLEXITY_API_KEY', 'env-key');

    const response = await new DecisionModel().evaluate({ input: '', decisions: QUESTIONS });

    expect(Object.keys(response.results).sort()).toEqual(Object.keys(QUESTIONS).sort());
    expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get('authorization')).toBe(
      'Bearer env-key',
    );
  });

  it.each(['api.perplexity.ai', 'api.perplexity.ai.'])(
    'requires HTTPS for the hosted endpoint %s',
    (hostname) => {
      expect(() => new DecisionModel({ baseURL: `http://${hostname}/v1` })).toThrow(
        'requires an HTTPS baseURL',
      );
    },
  );

  it('does not retry authentication errors', async () => {
    const body = { error: { message: 'Invalid API key provided.', type: 'invalid_api_key' } };
    const { model, fetch } = modelFor(body, 401);
    const error: unknown = await model
      .evaluate({
        input: '',
        decisions: QUESTIONS,
        connOptions: { maxRetry: 2, retryIntervalMs: 0, timeoutMs: 1000 },
      })
      .catch((value: unknown) => value);
    expect(error).toBeInstanceOf(APIStatusError);
    expect(error).toMatchObject({ statusCode: 401, requestId: 'request-1' });
    expect((error as APIStatusError).body).toContain('invalid_api_key');
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([429, 503])(
    'retries transient status %i according to connection options',
    async (status) => {
      const { model, fetch } = modelFor({ error: { message: 'slow down' } }, status);
      await expect(
        model.evaluate({
          input: '',
          decisions: QUESTIONS,
          connOptions: { maxRetry: 1, retryIntervalMs: 0, timeoutMs: 1000 },
        }),
      ).rejects.toBeInstanceOf(APIStatusError);
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );

  it('waits for Retry-After before retrying a rate limit', async () => {
    vi.useFakeTimers();
    try {
      const { model, fetch } = modelFor(responseBody());
      fetch.mockResolvedValueOnce(
        Response.json({}, { status: 429, headers: { 'Retry-After': '2' } }),
      );
      const result = model.evaluate({
        input: '',
        decisions: QUESTIONS,
        connOptions: { maxRetry: 1, retryIntervalMs: 0, timeoutMs: 1000 },
      });

      await vi.advanceTimersByTimeAsync(1999);
      expect(fetch).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect((await result).errors).toEqual({});
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries transport timeouts and raises a timeout', async () => {
    const { model, fetch } = modelFor(responseBody());
    fetch.mockRejectedValue(new DOMException('timed out', 'TimeoutError'));
    await expect(
      model.evaluate({
        input: '',
        decisions: QUESTIONS,
        connOptions: { maxRetry: 1, retryIntervalMs: 0, timeoutMs: 1000 },
      }),
    ).rejects.toMatchObject({ name: 'APITimeoutError' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['malformed batch', { answers: [] }, undefined],
    ['content type', null, '<html>'],
  ])('does not retry an invalid success response: %s', async (_name, body, text) => {
    const { model, fetch } = modelFor(body);
    if (text !== undefined) {
      fetch.mockResolvedValueOnce(new Response(text, { status: 200 }));
    }
    await expect(
      model.evaluate({
        input: '',
        decisions: QUESTIONS,
        connOptions: { maxRetry: 2, retryIntervalMs: 0, timeoutMs: 1000 },
      }),
    ).rejects.toMatchObject({ retryable: false });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('never sends the environment key to a custom base URL', async () => {
    vi.stubEnv('PERPLEXITY_API_KEY', 'env-key');
    const { fetch } = modelFor(responseBody());
    const model = new DecisionModel({ baseURL: 'http://127.0.0.1:8080/v1', fetch });
    await model.evaluate({ input: '', decisions: QUESTIONS });

    expect(fetch.mock.calls[0]?.[0]).toBe('http://127.0.0.1:8080/v1/decisions');
    expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).has('authorization')).toBe(false);
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body)).model).toBe(
      'pplx-decider-flash-v1.3',
    );

    const explicit = new DecisionModel({
      baseURL: 'http://127.0.0.1:8080/v1',
      apiKey: 'gateway-key',
      fetch,
    });
    await explicit.evaluate({ input: '', decisions: QUESTIONS });
    expect(new Headers(fetch.mock.calls[1]?.[1]?.headers).get('authorization')).toBe(
      'Bearer gateway-key',
    );
  });

  it('preserves caller cancellation', async () => {
    const controller = new AbortController();
    const reason = new Error('caller cancelled');
    const fetch = vi.fn<typeof globalThis.fetch>(
      async (_input, init) =>
        await new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) return;
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    );
    const model = new DecisionModel({ apiKey: 'test-key', fetch });
    const pending = model.evaluate({
      input: '',
      decisions: QUESTIONS,
      abortSignal: controller.signal,
    });
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(fetch).toHaveBeenCalledOnce();
  });
});
