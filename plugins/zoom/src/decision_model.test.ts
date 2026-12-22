// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { type APIError, APIStatusError, llm } from '@livekit/agents';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DecisionModel, type DecisionModelOptions } from './decision_model.js';

const API_KEY = 'test-key';
const QUESTIONS = {
  human: new llm.Probability('The caller asks for a human.'),
  intent: new llm.Choice('What does the caller want?', {
    status: 'Order status',
    other: '',
  }),
  frustration: new llm.Score('How frustrated is the caller?', ['Calm', 'Angry']),
};

function answers(): Record<string, unknown>[] {
  return [
    { type: 'predicate', name: 'human', probability: 0.9 },
    {
      type: 'choice',
      name: 'intent',
      choice: 'status',
      probabilities: [
        { value: 'status', probability: 0.8 },
        { value: 'other', probability: 0.2 },
      ],
    },
    {
      type: 'score',
      name: 'frustration',
      score: 0.7,
      probabilities: [
        { value: 0, probability: 0.3 },
        { value: 1, probability: 0.7 },
      ],
    },
  ];
}

function responseBody(bodyAnswers = answers()): Record<string, unknown> {
  return {
    request_id: 'WEB_1',
    answers: bodyAnswers,
    model: 'zoom-decisions',
    usage: { input_units: 42, output_units: 3, unit_type: 'tokens' },
  };
}

function modelFor(
  body: unknown = responseBody(),
  status = 200,
  options: Partial<DecisionModelOptions> = {},
): { model: DecisionModel; fetch: ReturnType<typeof vi.fn<typeof globalThis.fetch>> } {
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    Promise.resolve(new Response(JSON.stringify(body), { status })),
  );
  return {
    model: new DecisionModel({
      apiKey: API_KEY,
      baseURL: 'http://127.0.0.1/decisions',
      fetch,
      ...options,
    }),
    fetch,
  };
}

function request(fetch: ReturnType<typeof vi.fn<typeof globalThis.fetch>>) {
  const init = fetch.mock.calls[0]?.[1];
  return {
    body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    headers: new Headers(init?.headers),
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('Zoom DecisionModel', () => {
  it('requires an API key', () => {
    vi.stubEnv('ZOOM_AI_API_KEY', '');
    expect(() => new DecisionModel()).toThrow('ZOOM_AI_API_KEY');
  });

  it('rejects zoom-guardrails', () => {
    expect(() => new DecisionModel({ apiKey: API_KEY, model: 'zoom-guardrails' })).toThrow(
      'zoom-guardrails',
    );
  });

  it('reports labels and capabilities', () => {
    const model = new DecisionModel({ apiKey: API_KEY, model: 'zoom-decisions-pro' });
    expect([model.model, model.provider]).toEqual(['zoom-decisions-pro', 'Zoom']);
    expect(new Set(model.capabilities.decisionKinds)).toEqual(
      new Set(['probability', 'choice', 'score']),
    );
  });

  it('sends a request matching the Zoom API', async () => {
    const { model, fetch } = modelFor();
    await model.evaluate({ input: 'I want a person.', decisions: QUESTIONS });

    expect(fetch.mock.calls[0]?.[0]).toBe('http://127.0.0.1/decisions/decide');
    const sent = request(fetch);
    expect(sent.body).toEqual({
      model: 'zoom-decisions',
      input: 'I want a person.',
      questions: [
        { type: 'predicate', name: 'human', instructions: 'The caller asks for a human.' },
        {
          type: 'choice',
          name: 'intent',
          instructions: 'What does the caller want?',
          choices: [{ value: 'status', description: 'Order status' }, { value: 'other' }],
        },
        {
          type: 'score',
          name: 'frustration',
          instructions: 'How frustrated is the caller?',
          levels: [{ label: 'Calm' }, { label: 'Angry' }],
        },
      ],
    });
    expect(sent.headers.get('authorization')).toBe(`Bearer ${API_KEY}`);
    expect(sent.headers.get('content-type')).toBe('application/json');
    expect(sent.headers.get('user-agent')).toMatch(/^livekit-agents-plugin-zoom\//);
    expect(sent.headers.get('x-zm-trackingid')).toMatch(/^zoom_ai_community_livekit_/);
  });

  it('forwards extra headers and sets required headers', async () => {
    const { model, fetch } = modelFor(responseBody([answers()[0]!]));
    await model.evaluate({
      input: 'hi',
      decisions: { human: QUESTIONS.human },
      extraHeaders: {
        'X-Trace': 'abc',
        'X-Api-Key': 'caller-value',
        authorization: 'caller-value',
        'content-type': 'text/plain',
      },
    });
    const headers = request(fetch).headers;
    expect(headers.get('x-trace')).toBe('abc');
    expect(headers.get('authorization')).toBe(`Bearer ${API_KEY}`);
    expect(headers.get('x-api-key')).toBe('caller-value');
    expect(headers.get('content-type')).toBe('application/json');
  });

  it('sends a chat context as a transcript', async () => {
    const { model, fetch } = modelFor(responseBody([answers()[0]!]));
    const context = llm.ChatContext.empty();
    context.addMessage({ role: 'assistant', content: 'How can I help?' });
    context.addMessage({ role: 'user', content: 'Get me a human.' });
    await model.evaluate({ input: context, decisions: { human: QUESTIONS.human } });
    expect(request(fetch).body.input).toBe('assistant: How can I help?\nuser: Get me a human.');
  });

  it('decodes every kind with distributions and usage', async () => {
    const { model } = modelFor();
    const response = await model.evaluate({ input: 'x', decisions: QUESTIONS });
    expect(response.errors).toEqual({});
    expect(response.results.human).toMatchObject({ kind: 'probability', value: 0.9 });
    expect(response.results.intent).toMatchObject({
      kind: 'choice',
      value: 'status',
      probabilities: { status: 0.8, other: 0.2 },
    });
    expect(response.results.frustration).toMatchObject({
      kind: 'score',
      value: 0.7,
      probabilities: { 0: 0.3, 1: 0.7 },
      levels: ['Calm', 'Angry'],
    });
    expect([response.model, response.provider, response.requestId]).toEqual([
      'zoom-decisions',
      'Zoom',
      'WEB_1',
    ]);
    expect([response.inputTokens, response.outputTokens]).toEqual([42, undefined]);
  });

  it('counts missing probabilities as zero', async () => {
    const reply = answers();
    reply[1]!.probabilities = [{ value: 'status', probability: 1 }];
    reply[2]!.probabilities = [{ value: 1, probability: 1 }];
    reply[2]!.score = 1;
    const response = await modelFor(responseBody(reply)).model.evaluate({
      input: 'x',
      decisions: QUESTIONS,
    });
    expect(response.results.intent).toMatchObject({ probabilities: { status: 1, other: 0 } });
    expect(response.results.frustration).toMatchObject({ probabilities: { 0: 0, 1: 1 } });
  });

  it('reports a refusal without dropping the batch', async () => {
    const reply = answers();
    reply[0] = { type: 'refusal', name: 'human' };
    const response = await modelFor(responseBody(reply)).model.evaluate({
      input: 'x',
      decisions: QUESTIONS,
    });
    expect(response.errors).toEqual({ human: 'the model declined this decision' });
    expect(Object.keys(response.results)).toEqual(['intent', 'frustration']);
  });

  it('reports a missing answer per decision', async () => {
    const response = await modelFor(responseBody(answers().slice(0, 2))).model.evaluate({
      input: 'x',
      decisions: QUESTIONS,
    });
    expect(response.errors).toEqual({ frustration: 'missing decision answer' });
  });

  it('rejects an answer to an unknown decision', async () => {
    const body = responseBody([
      ...answers(),
      { type: 'predicate', name: 'extra', probability: 0.1 },
    ]);
    await expect(
      modelFor(body).model.evaluate({
        input: 'x',
        decisions: QUESTIONS,
        connOptions: { maxRetry: 0, retryIntervalMs: 0, timeoutMs: 1000 },
      }),
    ).rejects.toThrow('unknown');
  });

  it('does not retry an invalid response', async () => {
    const { model, fetch } = modelFor(null);
    fetch.mockResolvedValue(new Response('oops', { status: 200 }));
    await expect(
      model.evaluate({
        input: 'x',
        decisions: QUESTIONS,
        connOptions: { maxRetry: 1, retryIntervalMs: 0, timeoutMs: 1000 },
      }),
    ).rejects.toMatchObject({ message: 'invalid Zoom Decisions response', retryable: false });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('reports Zoom reasons on bad requests without retrying', async () => {
    const body = { code: 400, reason: 'INVALID_INPUT', message: 'duplicate question name' };
    const { model, fetch } = modelFor(body, 400);
    const error: unknown = await model
      .evaluate({
        input: 'x',
        decisions: QUESTIONS,
        connOptions: { maxRetry: 1, retryIntervalMs: 0, timeoutMs: 1000 },
      })
      .catch((value: unknown) => value);
    expect(error).toBeInstanceOf(APIStatusError);
    expect(error).toMatchObject({ statusCode: 400, retryable: false });
    expect((error as APIError).message).toContain('duplicate question name');
    expect((error as APIStatusError).requestId).toBe(request(fetch).headers.get('x-zm-trackingid'));
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('retries a rate limit', async () => {
    const { model, fetch } = modelFor();
    fetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ message: 'slow down' }), { status: 429 }),
    );
    const response = await model.evaluate({
      input: 'x',
      decisions: QUESTIONS,
      connOptions: { maxRetry: 1, retryIntervalMs: 0, timeoutMs: 1000 },
    });
    expect(response.errors).toEqual({});
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    [429, { 'Retry-After': '2' }, {}, 2000],
    [503, {}, { metadata: { retry_after_seconds: 1.5 } }, 1500],
  ] as const)(
    'waits for the provider retry delay on HTTP %i',
    async (status, headers, body, delay) => {
      vi.useFakeTimers();
      try {
        const { model, fetch } = modelFor();
        fetch.mockResolvedValueOnce(Response.json(body, { status, headers }));
        const result = model.evaluate({
          input: 'x',
          decisions: QUESTIONS,
          connOptions: { maxRetry: 1, retryIntervalMs: 0, timeoutMs: 1000 },
        });

        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(fetch).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(1);
        expect((await result).errors).toEqual({});
        expect(fetch).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    },
  );
});
