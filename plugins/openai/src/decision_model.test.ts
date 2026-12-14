// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  APIError,
  APIStatusError,
  ChatContext,
  Choice,
  type DecisionMetrics,
  Probability,
  Score,
} from '@livekit/agents';
import OpenAI from 'openai';
import { describe, expect, it, vi } from 'vitest';
import { DecisionModel, type DecisionModelOptions } from './decision_model.js';

type ResponseBody = Record<string, unknown>;

const questions = {
  human: new Probability('The caller wants a human.'),
  intent: new Choice('Intent?', { booking: 'Reservation', other: 'Other' }),
  frustration: new Score('Frustration?', ['Calm', 'Annoyed', 'Angry']),
};

function responseBody(): ResponseBody {
  return {
    model: 'gpt-6-luna',
    answers: [
      { type: 'predicate', name: 'human', probability: 0.9 },
      {
        type: 'choice',
        name: 'intent',
        choice: 'booking',
        confidence: 0.5,
        probabilities: [
          { value: 'booking', probability: 0.8 },
          { value: 'other', probability: 0.2 },
        ],
      },
      {
        type: 'score',
        name: 'frustration',
        score: 1.4,
        confidence: 0.1,
        probabilities: [
          { value: 0, label: 'Calm', probability: 0.1 },
          { value: 1, label: 'Annoyed', probability: 0.4 },
          { value: 2, label: 'Angry', probability: 0.5 },
        ],
      },
    ],
    usage: {
      input_tokens: 50,
      output_tokens: 5,
      total_tokens: 55,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 0 },
    },
  };
}

function modelFor(
  body: ResponseBody | string,
  status = 200,
  options: Partial<DecisionModelOptions> = {},
  responseHeaders?: Record<string, string>,
) {
  const requests: ResponseBody[] = [];
  const requestHeaders: Headers[] = [];
  const paths: string[] = [];
  const client = new OpenAI({
    apiKey: 'test-key',
    maxRetries: 0,
    fetch: async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      requests.push(JSON.parse(await request.text()) as ResponseBody);
      requestHeaders.push(request.headers);
      paths.push(new URL(request.url).pathname);
      return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
        status,
        headers: {
          'content-type': 'application/json',
          'x-request-id': 'request-1',
          ...responseHeaders,
        },
      });
    },
  });
  return { model: new DecisionModel({ client, ...options }), requests, requestHeaders, paths };
}

function answers(body: ResponseBody): ResponseBody[] {
  return body.answers as ResponseBody[];
}

describe('DecisionModel', () => {
  it('sends a batch as named questions in order', async () => {
    const { model, requests, paths } = modelFor(responseBody());
    const context = ChatContext.empty();
    context.addMessage({ role: 'user', content: 'Please book a table.' });

    await model.evaluate({ input: context, decisions: questions });

    expect(requests[0]).toEqual({
      model: 'gpt-6-luna',
      input: 'user: Please book a table.',
      questions: [
        { type: 'predicate', name: 'human', instructions: 'The caller wants a human.' },
        {
          type: 'choice',
          name: 'intent',
          instructions: 'Intent?',
          choices: [
            { value: 'booking', description: 'Reservation' },
            { value: 'other', description: 'Other' },
          ],
        },
        {
          type: 'score',
          name: 'frustration',
          instructions: 'Frustration?',
          levels: [{ label: 'Calm' }, { label: 'Annoyed' }, { label: 'Angry' }],
        },
      ],
    });
    expect(paths).toEqual(['/v1/decisions']);
  });

  it('keeps SDK authentication and forwards other caller headers', async () => {
    const { model, requestHeaders } = modelFor(responseBody());
    await model.evaluate({
      input: '',
      decisions: questions,
      extraHeaders: { AuThOrIzAtIoN: 'Bearer override', 'X-Correlation-ID': 'caller-1' },
    });
    expect(requestHeaders[0]?.get('authorization')).toBe('Bearer test-key');
    expect(requestHeaders[0]?.get('x-correlation-id')).toBe('caller-1');
  });

  it('forwards a safety identifier when given', async () => {
    const { model, requests } = modelFor(responseBody(), 200, {
      safetyIdentifier: 'caller-7',
    });
    await model.evaluate({ input: '', decisions: questions });
    expect(requests[0]!.safety_identifier).toBe('caller-7');
  });

  it('decodes every kind with distributions and usage', async () => {
    const { model, requests } = modelFor(responseBody());
    const metrics: DecisionMetrics[] = [];
    model.on('metrics_collected', (event) => metrics.push(event));

    const response = await model.evaluate({ input: '', decisions: questions });

    expect(requests).toHaveLength(1);
    expect(response.results.human!.value).toBe(0.9);
    const choice = response.results.intent!;
    expect(choice.kind).toBe('choice');
    if (choice.kind !== 'choice') throw new Error('unreachable');
    expect([choice.value, choice.probabilities]).toEqual(['booking', { booking: 0.8, other: 0.2 }]);
    expect(choice.providerData.confidence).toBe(0.5);
    const score = response.results.frustration!;
    expect(score.kind).toBe('score');
    if (score.kind !== 'score') throw new Error('unreachable');
    expect([score.value, score.probabilities]).toEqual([1.4, { 0: 0.1, 1: 0.4, 2: 0.5 }]);
    expect(score.levels).toEqual(['Calm', 'Annoyed', 'Angry']);
    expect(response.errors).toEqual({});
    expect([response.model, response.provider]).toEqual(['gpt-6-luna', 'openai']);
    expect(response.requestId).toBe('request-1');
    expect([response.inputTokens, response.outputTokens]).toEqual([50, 5]);
    expect(metrics[0]!.inputTokens).toBe(50);
    expect(metrics[0]!.metadata!.modelName).toBe(response.model);
    expect(metrics[0]!.metadata!.modelProvider).toBe('openai');
  });

  it('pairs unnamed answers with questions in order', async () => {
    const body = responseBody();
    answers(body).forEach((answer) => delete answer.name);
    const { model } = modelFor(body);

    const response = await model.evaluate({ input: '', decisions: questions });

    expect(Object.keys(response.results).sort()).toEqual(Object.keys(questions).sort());
    expect(response.results.intent!.value).toBe('booking');
  });

  it.each([true, false])(
    'rejects an unnamed answer after a dropped one when namedFirst=%s',
    async (namedFirst) => {
      const decisions = Object.fromEntries(
        ['a', 'b', 'c'].map((name) => [name, new Probability(`${name}?`)]),
      );
      const answered = { type: 'predicate', probability: 0.9 };
      const body = responseBody();
      body.answers = [namedFirst ? { ...answered, name: 'a' } : answered, answered];
      const { model } = modelFor(body);

      await expect(model.evaluate({ input: '', decisions })).rejects.toThrow('do not line up');
    },
  );

  it('rejects a named answer out of order in an unnamed batch', async () => {
    const body = responseBody();
    answers(body)[0]!.name = 'frustration';
    delete answers(body)[1]!.name;
    delete answers(body)[2]!.name;
    const { model } = modelFor(body);

    await expect(model.evaluate({ input: '', decisions: questions })).rejects.toThrow(
      'do not line up',
    );
  });

  it('reports a refusal without dropping the batch', async () => {
    const body = responseBody();
    answers(body)[0] = { type: 'refusal', name: 'human' };
    const { model } = modelFor(body);

    const response = await model.evaluate({ input: '', decisions: questions });

    expect(Object.keys(response.results).sort()).toEqual(['frustration', 'intent']);
    expect(response.errors.human).toBe('the model declined this decision');
  });

  it('returns valid answers alongside an identifiable malformed slot', async () => {
    const body = responseBody();
    body.answers = [null, ...answers(body).slice(1)];
    const { model } = modelFor(body);

    const response = await model.evaluate({ input: '', decisions: questions });

    expect(response.errors.human).toBe('invalid OpenAI decision answer');
    expect(Object.keys(response.results).sort()).toEqual(['frustration', 'intent']);
  });

  it('rejects a malformed slot when a missing answer makes the position ambiguous', async () => {
    const body = responseBody();
    body.answers = [null, answers(body)[2]];
    const { model } = modelFor(body);

    await expect(model.evaluate({ input: '', decisions: questions })).rejects.toThrow(
      'do not line up',
    );
  });

  it.each([
    ['missing', 'human'],
    ['wrong_kind', 'human'],
    ['unknown_option', 'intent'],
    ['boolean_choice', 'intent'],
    ['out_of_range_score', 'frustration'],
    ['shifted_levels', 'frustration'],
    ['relabeled_levels', 'frustration'],
    ['nan', 'human'],
  ])('reports an invalid %s answer per decision', async (failure, broken) => {
    const body = responseBody();
    const [human, intent, frustration] = answers(body) as [
      ResponseBody,
      ResponseBody,
      ResponseBody,
    ];
    if (failure === 'missing') {
      answers(body).splice(answers(body).indexOf(human), 1);
    } else if (failure === 'wrong_kind') {
      answers(body)[0] = { ...intent, name: 'human' };
    } else if (failure === 'unknown_option') {
      intent.choice = 'invented';
    } else if (failure === 'boolean_choice') {
      intent.choice = true;
      (intent.probabilities as ResponseBody[])[0]!.value = true;
    } else if (failure === 'out_of_range_score') {
      frustration.score = 3.1;
    } else if (failure === 'shifted_levels') {
      (frustration.probabilities as ResponseBody[]).forEach((probability, index) => {
        probability.value = index + 1;
      });
    } else if (failure === 'relabeled_levels') {
      (frustration.probabilities as ResponseBody[])[0]!.label = 'Serene';
    } else {
      human.probability = Number.NaN;
    }
    const { model, requests } = modelFor(body);

    const response = await model.evaluate({ input: '', decisions: questions });

    expect(Object.keys(response.errors)).toEqual([broken]);
    expect(Object.keys(response.results).sort()).toEqual(
      Object.keys(questions)
        .filter((name) => name !== broken)
        .sort(),
    );
    expect(response.inputTokens).toBe(50);
    expect(requests).toHaveLength(1);
  });

  it('rejects an answer for an unknown decision', async () => {
    const body = responseBody();
    answers(body).push({ type: 'predicate', name: 'invented', probability: 0.5 });
    const { model } = modelFor(body);

    await expect(model.evaluate({ input: '', decisions: questions })).rejects.toBeInstanceOf(
      APIError,
    );
  });

  it('rejects a repeated answer', async () => {
    const body = responseBody();
    answers(body).push(answers(body)[0]!);
    const { model } = modelFor(body);

    await expect(model.evaluate({ input: '', decisions: questions })).rejects.toBeInstanceOf(
      APIError,
    );
  });

  it('reports every missing answer per decision', async () => {
    const body = responseBody();
    body.answers = [];
    const { model } = modelFor(body);

    const response = await model.evaluate({ input: '', decisions: questions });

    expect(response.results).toEqual({});
    expect(Object.keys(response.errors).sort()).toEqual(Object.keys(questions).sort());
  });

  it('does not retry auth errors', async () => {
    const { model, requests } = modelFor({ error: { message: 'bad key' } }, 401);

    const error = await model
      .evaluate({
        input: '',
        decisions: questions,
        connOptions: { maxRetry: 2, retryIntervalMs: 0, timeoutMs: 1000 },
      })
      .catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(APIStatusError);
    expect((error as APIStatusError).statusCode).toBe(401);
    expect(requests).toHaveLength(1);
  });

  it('retries server errors according to connection options', async () => {
    const { model, requests } = modelFor({ error: { message: 'overloaded' } }, 503);

    await expect(
      model.evaluate({
        input: '',
        decisions: questions,
        connOptions: { maxRetry: 1, retryIntervalMs: 0, timeoutMs: 1000 },
      }),
    ).rejects.toBeInstanceOf(APIStatusError);
    expect(requests).toHaveLength(2);
  });

  it.each([
    [{ 'retry-after': '90' }, 90_000],
    [{ 'retry-after': '90', 'retry-after-ms': '91000' }, 91_000],
    [{ 'retry-after': '90', 'retry-after-ms': '-1' }, 90_000],
  ])('surfaces a long rate limit delay without retrying', async (headers, retryAfterMs) => {
    const { model, requests } = modelFor({ error: { message: 'slow down' } }, 429, {}, headers);

    await expect(model.evaluate({ input: '', decisions: questions })).rejects.toMatchObject({
      statusCode: 429,
      retryAfterMs,
    });
    expect(requests).toHaveLength(1);
  });

  it('waits for the provider before retrying a short rate limit', async () => {
    vi.useFakeTimers();
    try {
      const { model, requests } = modelFor(
        { error: { message: 'slow down' } },
        429,
        {},
        { 'retry-after-ms': '250' },
      );
      const request = model.evaluate({
        input: '',
        decisions: questions,
        connOptions: { maxRetry: 1, retryIntervalMs: 0, timeoutMs: 1000 },
      });
      const rejected = expect(request).rejects.toMatchObject({
        statusCode: 429,
        retryAfterMs: 250,
      });
      await vi.advanceTimersByTimeAsync(249);
      expect(requests).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      await rejected;
      expect(requests).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not retry malformed JSON', async () => {
    const { model, requests } = modelFor('{"answers":');
    await expect(model.evaluate({ input: '', decisions: questions })).rejects.toMatchObject({
      message: 'invalid OpenAI decision response',
      retryable: false,
      cause: expect.any(SyntaxError),
    });
    expect(requests).toHaveLength(1);
  });

  it('fails at construction for an empty API key', () => {
    expect(() => new DecisionModel({ apiKey: '' })).toThrow('OPENAI_API_KEY');
  });
});
