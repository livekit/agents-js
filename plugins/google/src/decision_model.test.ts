// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { GoogleGenAI } from '@google/genai';
import {
  APIConnectionError,
  APIError,
  APIStatusError,
  ChatContext,
  Choice,
  type DecisionMetrics,
  Probability,
  Score,
} from '@livekit/agents';
import { OAuth2Client } from 'google-auth-library';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DecisionModel } from './decision_model.js';

type AnswerBody = Record<string, unknown>;
interface ResponseBody {
  answers?: Record<string, AnswerBody>;
  questions?: Record<string, unknown>;
  error?: Record<string, string>;
  prompt_feedback?: Record<string, string>;
  usage?: Record<string, number>;
}

const questions = {
  human: new Probability('The caller wants a human.'),
  intent: new Choice('Intent?', { booking: 'Reservation', other: 'Other' }),
  frustration: new Score('Frustration?', ['Calm', 'Annoyed', 'Angry']),
};

function responseBody(): ResponseBody {
  return {
    answers: {
      human: { type: 'noul', noul: 0.9, confidence: 0.9 },
      intent: {
        type: 'choice',
        choice: 'booking',
        confidence: 0.8,
        probabilities: { booking: 0.8, other: 0.2 },
      },
      frustration: {
        type: 'score',
        score: 1.4,
        confidence: 0.5,
        probabilities: { '0': 0.1, '1': 0.4, '2': 0.5 },
        legend: { '0': 'Calm', '1': 'Annoyed', '2': 'Angry' },
      },
    },
    usage: { total_input_tokens: 50, total_output_tokens: 5 },
  };
}

const NO_RETRY = { maxRetry: 0, retryIntervalMs: 0, timeoutMs: 1000 };
const RETRY_ONCE = { maxRetry: 1, retryIntervalMs: 0, timeoutMs: 1000 };

const handlers: Array<(request: Request) => Response | Promise<Response>> = [];
const client = new GoogleGenAI({
  apiKey: 'test-key',
  httpOptions: {
    fetch: async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      return handlers.at(-1)!(request);
    },
    retryOptions: { attempts: 1 },
  },
});

function modelFor(body: ResponseBody, status = 200): [DecisionModel, ResponseBody[]] {
  const requests: ResponseBody[] = [];
  handlers.push(async (request) => {
    expect(new URL(request.url).pathname).toBe('/v1beta/decisions');
    requests.push(JSON.parse(await request.text()) as ResponseBody);
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', 'x-request-id': 'request-1' },
    });
  });
  return [new DecisionModel({ client }), requests];
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('DecisionModel', () => {
  it('preserves an explicit v1 model', () => {
    const model = new DecisionModel({ client, model: 'gemini-decision-1' });
    expect(model.model).toBe('gemini-decision-1');
  });

  it('sends extra headers with the SDK credentials and content type', async () => {
    const handler = vi.fn((request: Request) => {
      expect(request.headers.get('x-trace-id')).toBe('trace');
      expect(request.headers.get('x-goog-api-key')).toBe('test-key');
      expect(request.headers.has('authorization')).toBe(false);
      expect(request.headers.get('content-type')).toBe('application/json');
      expect(request.headers.get('accept')).toBe('application/json');
      return Response.json(responseBody());
    });
    handlers.push(handler);

    await new DecisionModel({ client }).evaluate({
      input: 'Please book a table.',
      decisions: questions,
      extraHeaders: {
        'X-Trace-Id': 'trace',
        'X-Goog-Api-Key': 'caller-value',
        Authorization: 'caller-value',
        'Content-Type': 'text/plain',
        Accept: 'text/plain',
      },
    });
    expect(handler).toHaveBeenCalledOnce();
  });

  it('sends a Vertex AI request to its project and location', async () => {
    const paths: string[] = [];
    const authClient = new OAuth2Client();
    authClient.setCredentials({ access_token: 'test-token', expiry_date: Date.now() + 3_600_000 });
    const fetch = vi.fn((input: Request | string | URL) => {
      const requestURL = new URL(input instanceof Request ? input.url : input);
      paths.push(requestURL.pathname);
      return Promise.resolve(Response.json(responseBody()));
    });
    const vertex = new GoogleGenAI({
      vertexai: true,
      project: 'example-project',
      location: 'us-central1',
      googleAuthOptions: { authClient },
      httpOptions: { fetch },
    });
    const context = ChatContext.empty();
    context.addMessage({ role: 'user', content: 'Please book a table.' });

    const response = await new DecisionModel({ client: vertex }).evaluate({
      input: context,
      decisions: questions,
    });

    expect(paths).toEqual(['/v1beta1/projects/example-project/locations/us-central1/decisions']);
    expect(Object.keys(response.results).sort()).toEqual(Object.keys(questions).sort());
  });

  it('sends a batch as questions keyed by name', async () => {
    const [model, requests] = modelFor(responseBody());
    const context = ChatContext.empty();
    context.addMessage({ role: 'user', content: 'Please book a table.' });

    await model.evaluate({ input: context, decisions: questions });

    expect(requests).toEqual([
      {
        model: 'gemini-decision-2',
        input: 'user: Please book a table.',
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
      },
    ]);
  });

  it('decodes every kind with distributions and usage', async () => {
    const [model, requests] = modelFor(responseBody());
    const metrics: DecisionMetrics[] = [];
    model.on('metrics_collected', (event) => metrics.push(event));

    const response = await model.evaluate({ input: '', decisions: questions });

    expect(requests).toHaveLength(1);
    const human = response.results.human!;
    expect([human.value, human.providerData.confidence]).toEqual([0.9, 0.9]);
    const choice = response.results.intent!;
    expect(choice.kind).toBe('choice');
    if (choice.kind !== 'choice') throw new Error('unreachable');
    expect([choice.value, choice.probabilities]).toEqual(['booking', { booking: 0.8, other: 0.2 }]);
    expect(choice.providerData.confidence).toBe(0.8);
    const score = response.results.frustration!;
    expect(score.kind).toBe('score');
    if (score.kind !== 'score') throw new Error('unreachable');
    expect([score.value, score.probabilities]).toEqual([1.4, { 0: 0.1, 1: 0.4, 2: 0.5 }]);
    expect(score.levels).toEqual(['Calm', 'Annoyed', 'Angry']);
    expect(response.errors).toEqual({});
    expect([response.model, response.provider]).toEqual(['gemini-decision-2', 'google']);
    expect([response.inputTokens, response.outputTokens]).toEqual([50, 5]);
    expect(response.requestId).toBe('request-1');
    expect(metrics[0]!.requestId).toBe('request-1');
    expect(metrics[0]!.inputTokens).toBe(50);
    expect(metrics[0]!.metadata!.modelProvider).toBe('google');
  });

  it.each([
    ['missing', 'human'],
    ['wrong_kind', 'human'],
    ['unknown_type', 'human'],
    ['non_numeric', 'human'],
    ['nan', 'human'],
    ['unknown_option', 'intent'],
    ['out_of_range_score', 'frustration'],
    ['shifted_levels', 'frustration'],
    ['unindexed_levels', 'frustration'],
    ['repeated_level', 'frustration'],
    ['missing_legend', 'frustration'],
  ])('reports an invalid %s answer per decision', async (failure, broken) => {
    const body = responseBody();
    const answers = body.answers!;
    if (failure === 'missing') {
      delete answers.human;
    } else if (failure === 'wrong_kind') {
      answers.human = answers.intent!;
    } else if (failure === 'unknown_type') {
      answers.human = { type: 'rank', order: ['a'] };
    } else if (failure === 'non_numeric') {
      answers.human!.noul = 'likely';
    } else if (failure === 'nan') {
      answers.human!.noul = null;
    } else if (failure === 'unknown_option') {
      answers.intent!.choice = 'invented';
    } else if (failure === 'out_of_range_score') {
      answers.frustration!.score = 3.1;
    } else if (failure === 'shifted_levels') {
      answers.frustration!.probabilities = { '1': 0.1, '2': 0.4, '3': 0.5 };
    } else if (failure === 'unindexed_levels') {
      answers.frustration!.probabilities = { low: 0.1, mid: 0.4, high: 0.5 };
    } else if (failure === 'missing_legend') {
      delete answers.frustration!.legend;
    } else {
      answers.frustration!.probabilities = { '0': 0.1, '00': 0.9, '1': 0.4, '2': 0.5 };
    }
    const [model, requests] = modelFor(body);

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

  it('uses the requested score levels when Gemini describes them differently', async () => {
    const body = responseBody();
    body.answers!.frustration!.legend = { 0: 'Relaxed', 1: 'Irritated', 2: 'Upset' };
    const [model] = modelFor(body);

    const result = await model.evaluate({ input: '', decisions: questions });

    expect(result.results.frustration).toMatchObject({
      kind: 'score',
      levels: ['Calm', 'Annoyed', 'Angry'],
    });
    expect(result.errors).toEqual({});
  });

  it('rejects the batch when an answer names an unknown decision', async () => {
    const body = responseBody();
    body.answers!.invented = { type: 'noul', noul: 0.5, confidence: 0.5 };
    const [model] = modelFor(body);

    await expect(model.evaluate({ input: '', decisions: questions })).rejects.toThrow(
      'unknown decisions',
    );
  });

  it('rejects blocked input without retrying', async () => {
    const [model, requests] = modelFor({ prompt_feedback: { block_reason: 'safety' } });

    await expect(
      model.evaluate({
        input: '',
        decisions: questions,
        connOptions: { maxRetry: 2, retryIntervalMs: 0, timeoutMs: 1000 },
      }),
    ).rejects.toThrow('blocked the decision input: safety');
    expect(requests).toHaveLength(1);
  });

  it('does not retry auth errors', async () => {
    const [model, requests] = modelFor({ error: { message: 'bad key' } }, 401);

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
    const [model, requests] = modelFor({ error: { message: 'overloaded' } }, 503);

    await expect(
      model.evaluate({
        input: '',
        decisions: questions,
        connOptions: { maxRetry: 1, retryIntervalMs: 0, timeoutMs: 1000 },
      }),
    ).rejects.toBeInstanceOf(APIStatusError);
    expect(requests).toHaveLength(2);
  });

  it('keeps the request ID and body of a status error', async () => {
    const [model] = modelFor({ error: { message: 'bad key' } }, 401);

    const error = await model
      .evaluate({ input: '', decisions: questions })
      .catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(APIStatusError);
    expect(error).toMatchObject({
      statusCode: 401,
      requestId: 'request-1',
      body: { error: { message: 'bad key' } },
      retryable: false,
    });
  });

  it('keeps a non-JSON status error body', async () => {
    handlers.push(
      async () => new Response('busy', { status: 503, headers: { 'x-request-id': 'request-2' } }),
    );

    const error = await new DecisionModel({ client })
      .evaluate({ input: '', decisions: questions, connOptions: NO_RETRY })
      .catch((cause: unknown) => cause);

    expect(error).toMatchObject({
      statusCode: 503,
      requestId: 'request-2',
      body: 'busy',
      retryable: true,
    });
  });

  it.each([
    ['malformed JSON', '{"answers":', 'application/json'],
    ['a non-JSON content type', '<html>', 'text/html'],
    ['null', 'null', 'application/json'],
    ['an array', '[]', 'application/json'],
    ['a string', '"answers"', 'application/json'],
    ['array answers', '{"answers":[]}', 'application/json'],
    ['string prompt feedback', '{"prompt_feedback":"safety"}', 'application/json'],
    ['array usage', '{"usage":[]}', 'application/json'],
    ['negative usage', '{"usage":{"total_input_tokens":-1}}', 'application/json'],
    ['fractional usage', '{"usage":{"total_output_tokens":1.5}}', 'application/json'],
    ['string usage', '{"usage":{"total_output_tokens":"5"}}', 'application/json'],
  ])('rejects a success response with %s without retrying', async (_, text, contentType) => {
    let calls = 0;
    handlers.push(async () => {
      calls++;
      return new Response(text, { status: 200, headers: { 'content-type': contentType } });
    });

    const error = await new DecisionModel({ client })
      .evaluate({ input: '', decisions: questions, connOptions: RETRY_ONCE })
      .catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(APIError);
    expect(error).not.toBeInstanceOf(APIStatusError);
    expect(error).toMatchObject({ message: 'invalid Gemini decision response', retryable: false });
    expect(calls).toBe(1);
  });

  it('treats null usage counts as absent and keeps the answers', async () => {
    const body = responseBody() as Record<string, unknown>;
    body.usage = { total_input_tokens: null, total_output_tokens: null };
    const [model] = modelFor(body as ResponseBody);

    const response = await model.evaluate({ input: '', decisions: questions });

    expect([response.inputTokens, response.outputTokens]).toEqual([undefined, undefined]);
    expect(response.errors).toEqual({});
    expect(Object.keys(response.results).sort()).toEqual(Object.keys(questions).sort());
  });

  it('reports every decision as missing when a response has no answers', async () => {
    const [model] = modelFor({});

    const response = await model.evaluate({ input: '', decisions: questions });

    expect(response.results).toEqual({});
    expect(Object.keys(response.errors).sort()).toEqual(Object.keys(questions).sort());
  });

  it.each([
    ['a refused connection', () => Promise.reject(new TypeError('fetch failed'))],
    [
      'an interrupted response body',
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new TypeError('terminated'));
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    ],
  ])('retries %s', async (_, failure) => {
    let calls = 0;
    handlers.push(async () => {
      calls++;
      if (calls === 1) return failure();
      return Response.json(responseBody(), { headers: { 'x-request-id': 'request-3' } });
    });

    const response = await new DecisionModel({ client }).evaluate({
      input: '',
      decisions: questions,
      connOptions: RETRY_ONCE,
    });

    expect(response.errors).toEqual({});
    expect(response.requestId).toBe('request-3');
    expect(calls).toBe(2);
  });

  it('reports a transport failure as a connection error', async () => {
    handlers.push(() => Promise.reject(new TypeError('fetch failed')));

    await expect(
      new DecisionModel({ client }).evaluate({
        input: '',
        decisions: questions,
        connOptions: NO_RETRY,
      }),
    ).rejects.toBeInstanceOf(APIConnectionError);
  });

  it('preserves caller cancellation without retrying', async () => {
    let calls = 0;
    handlers.push(
      (request) =>
        new Promise((_, reject) => {
          calls++;
          request.signal.addEventListener('abort', () => reject(request.signal.reason));
        }),
    );
    const controller = new AbortController();
    const reason = new Error('caller cancelled');

    const pending = new DecisionModel({ client }).evaluate({
      input: '',
      decisions: questions,
      connOptions: RETRY_ONCE,
      abortSignal: controller.signal,
    });
    await vi.waitFor(() => expect(calls).toBe(1));
    controller.abort(reason);

    await expect(pending).rejects.toBe(reason);
    expect(calls).toBe(1);
  });

  it('rejects an answer named after an Object prototype member', async () => {
    const body = responseBody();
    Object.defineProperty(body.answers!, 'constructor', {
      value: { type: 'noul', noul: 0.5, confidence: 0.5 },
      enumerable: true,
    });
    const [model] = modelFor(body);

    await expect(model.evaluate({ input: '', decisions: questions })).rejects.toThrow(
      'unknown decisions',
    );
  });

  it.each(['__proto__', 'constructor'])('keeps a decision named %s', async (name) => {
    const answers = JSON.parse(
      `{${JSON.stringify(name)}:{"type":"noul","noul":0.4,"confidence":0.6}}`,
    ) as Record<string, AnswerBody>;
    const [model, requests] = modelFor({ answers });
    const decisions = Object.fromEntries([[name, new Probability('True?')]]);

    const response = await model.evaluate({ input: '', decisions });

    expect(Object.keys(requests[0]!.questions!)).toEqual([name]);
    expect(response.errors).toEqual({});
    expect(Object.hasOwn(response.results, name)).toBe(true);
    expect(response.results[name]).toMatchObject({ kind: 'probability', value: 0.4 });
  });

  it.each([
    [{ '0': 0.1, '1': 0.4, '2': 0.5 }, null],
    [{ '0': 0.1, '01': 0.4, '2': 0.5 }, 'score distribution is not keyed by level'],
    [{ '0': 0.1, ' 1': 0.4, '2': 0.5 }, 'score distribution is not keyed by level'],
    [{ '0': 0.1, '': 0.4, '2': 0.5 }, 'score distribution is not keyed by level'],
  ])('validates score distribution keys %j', async (probabilities, error) => {
    const body = responseBody();
    body.answers!.frustration!.probabilities = probabilities;
    const [model] = modelFor(body);

    const response = await model.evaluate({ input: '', decisions: questions });

    if (error === null) {
      expect(response.errors).toEqual({});
      expect(response.results.frustration).toMatchObject({
        probabilities: { 0: 0.1, 1: 0.4, 2: 0.5 },
        levels: ['Calm', 'Annoyed', 'Angry'],
      });
    } else {
      expect(response.errors).toEqual({ frustration: error });
    }
  });

  it('fails at construction when the API key is missing', () => {
    vi.stubEnv('GOOGLE_API_KEY', '');
    expect(() => new DecisionModel()).toThrow('GOOGLE_API_KEY');
  });

  it('uses the Gemini Developer API for an owned client when Vertex AI is enabled', async () => {
    vi.stubEnv('GOOGLE_GENAI_USE_ENTERPRISE', 'true');
    vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', 'true');
    const fetch = vi.fn(async (input: Request | string | URL) => {
      const requestURL = new URL(input instanceof Request ? input.url : input);
      expect(requestURL.hostname).toBe('generativelanguage.googleapis.com');
      expect(requestURL.pathname).toBe('/v1beta/decisions');
      return Response.json(responseBody());
    });
    vi.stubGlobal('fetch', fetch);

    await new DecisionModel({ apiKey: 'test-key' }).evaluate({ input: '', decisions: questions });

    expect(fetch).toHaveBeenCalledOnce();
  });
});
