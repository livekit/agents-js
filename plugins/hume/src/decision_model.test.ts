// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { type APIConnectOptions, APIStatusError, llm } from '@livekit/agents';
import { AudioFrame } from '@livekit/rtc-node';
import { describe, expect, it, vi } from 'vitest';
import { DecisionModel } from './decision_model.js';

const QUESTIONS = {
  frustrated: new llm.Probability('Does the caller sound frustrated?'),
  tone: new llm.Choice('Which best describes the agent tone?', {
    warm: 'Warm and friendly',
    curt: '',
  }),
  naturalness: new llm.Score('How natural does the agent sound?', [
    'Not at all',
    'Somewhat',
    'Extremely',
  ]),
};

function responseBody(): Record<string, unknown> {
  return {
    run_id: '019a1f3c-7d2e-7b41-9c58-2e6f4a1d8b03',
    answers: {
      frustrated: { type: 'noul', noul: 0.1274 },
      tone: {
        type: 'choice',
        choice: 'warm',
        confidence: 0.3,
        probabilities: { warm: 0.65, curt: 0.35 },
      },
      naturalness: {
        type: 'score',
        score: 1.4,
        confidence: 0.42,
        probabilities: { 0: 0.1, 1: 0.4, 2: 0.5 },
        legend: { 0: 'Not at all', 1: 'Somewhat', 2: 'Extremely' },
      },
    },
    received: { input_tokens: 11234 },
  };
}

function frames(seconds: number, sampleRate = 48_000, channels = 1): AudioFrame[] {
  const samples = Math.trunc(seconds * sampleRate);
  const data = new Int16Array(samples * channels);
  if (channels === 2) {
    for (let i = 0; i < samples; i++) {
      data[i * 2] = 1_000;
      data[i * 2 + 1] = 3_000;
    }
  }
  return [new AudioFrame(data, sampleRate, channels, samples)];
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function model(fetch: typeof globalThis.fetch): DecisionModel {
  return new DecisionModel({ apiKey: 'test-key', baseURL: 'https://hume.test', fetch });
}

describe('construction', () => {
  it('uses the environment key', () => {
    vi.stubEnv('HUME_API_KEY', 'env-key');
    expect(() => new DecisionModel()).not.toThrow();
    vi.unstubAllEnvs();
  });

  it('requires a key', () => {
    vi.stubEnv('HUME_API_KEY', '');
    expect(() => new DecisionModel()).toThrow('HUME_API_KEY');
    vi.unstubAllEnvs();
  });

  it('declares its identity and capabilities', () => {
    const instance = new DecisionModel({ apiKey: 'k' });
    expect(instance.provider).toBe('Hume');
    expect(instance.capabilities.decisionKinds).toEqual(['probability', 'choice', 'score']);
    expect(instance.capabilities.inputModalities).toEqual(['audio']);
  });
});

it('sends questions before a 16 kHz mono WAV and decodes the response', async () => {
  const request = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValue(jsonResponse(responseBody(), 200, { 'X-Request-Id': 'req_1' }));
  const response = await model(request).evaluate({
    audio: frames(6, 48_000, 2),
    decisions: QUESTIONS,
    input: 'A support call.',
  });

  const [url, init] = request.mock.calls[0]!;
  expect(url).toBe('https://hume.test/v0/decisions/file');
  expect(new Headers(init?.headers).get('X-Hume-Api-Key')).toBe('test-key');
  const parts = [...(init?.body as FormData).entries()];
  expect(parts.map(([name]) => name)).toEqual(['request', 'file']);
  expect(JSON.parse(await (parts[0]![1] as Blob).text())).toEqual({
    context: 'A support call.',
    questions: {
      frustrated: { type: 'noul', instructions: 'Does the caller sound frustrated?' },
      tone: {
        type: 'choice',
        instructions: 'Which best describes the agent tone?',
        criteria: [{ name: 'warm', description: 'Warm and friendly' }, { name: 'curt' }],
      },
      naturalness: {
        type: 'score',
        instructions: 'How natural does the agent sound?',
        criteria: ['Not at all', 'Somewhat', 'Extremely'],
      },
    },
  });
  const file = parts[1]![1] as File;
  expect(file.name).toBe('audio.wav');
  expect(file.type).toBe('audio/wav');
  const wav = Buffer.from(await file.arrayBuffer());
  expect(wav.readUInt16LE(22)).toBe(1);
  expect(wav.readUInt32LE(24)).toBe(16_000);
  expect(wav.readUInt32LE(40) / 2).toBeCloseTo(6 * 16_000, -2);
  const pcm = new Int16Array(wav.buffer, wav.byteOffset + 44, (wav.byteLength - 44) / 2);
  expect(Math.abs(pcm[Math.trunc(pcm.length / 2)]! - 2_000)).toBeLessThanOrEqual(2);

  expect(response.results.frustrated?.value).toBe(0.1274);
  expect(response.results.tone?.value).toBe('warm');
  expect(response.results.naturalness?.value).toBe(1.4);
  expect(response.errors).toEqual({});
  expect(response.requestId).toBe('019a1f3c-7d2e-7b41-9c58-2e6f4a1d8b03');
  expect(response.inputTokens).toBe(11234);
});

it('omits empty context and converts a chat context to a transcript', async () => {
  const request = vi
    .fn<typeof globalThis.fetch>()
    .mockImplementation(async () => jsonResponse(responseBody()));
  const instance = model(request);
  await instance.evaluate({ audio: frames(5, 16_000), decisions: QUESTIONS });
  let form = request.mock.calls[0]![1]!.body as FormData;
  expect(JSON.parse(await (form.get('request') as Blob).text())).not.toHaveProperty('context');

  const context = llm.ChatContext.empty();
  context.addMessage({ role: 'user', content: "I've been on hold for an hour." });
  await instance.evaluate({ audio: frames(5), input: context, decisions: QUESTIONS });
  form = request.mock.calls[1]![1]!.body as FormData;
  expect(JSON.parse(await (form.get('request') as Blob).text()).context).toBe(
    "user: I've been on hold for an hour.",
  );
});

it('rejects text-only evaluation', async () => {
  await expect(
    new DecisionModel({ apiKey: 'k' }).evaluate({ input: 'A refund.', decisions: QUESTIONS }),
  ).rejects.toThrow('requires audio');
});

it('rejects context longer than 1000 characters locally', async () => {
  await expect(
    new DecisionModel({ apiKey: 'k' }).evaluate({
      audio: frames(5),
      input: 'x'.repeat(1001),
      decisions: QUESTIONS,
    }),
  ).rejects.toThrow('1000 characters');
});

it.each([0.9, 300.5])('rejects %s seconds of audio locally', async (seconds) => {
  await expect(
    new DecisionModel({ apiKey: 'k' }).evaluate({
      audio: frames(seconds, 8_000),
      decisions: QUESTIONS,
    }),
  ).rejects.toThrow('1 to 300 seconds');
});

it('accepts one second of audio', async () => {
  const request = vi.fn<typeof globalThis.fetch>().mockResolvedValue(jsonResponse(responseBody()));
  const response = await model(request).evaluate({ audio: frames(1), decisions: QUESTIONS });
  expect(response.results.frustrated?.value).toBe(0.1274);
});

it('reports an unknown answer type as a per-decision error', async () => {
  const body = responseBody();
  (body.answers as Record<string, unknown>).frustrated = { type: 'something_new', value: 1 };
  const request = vi.fn<typeof globalThis.fetch>().mockResolvedValue(jsonResponse(body));
  const response = await model(request).evaluate({ audio: frames(5), decisions: QUESTIONS });
  expect(response.results).not.toHaveProperty('frustrated');
  expect(response.errors).toEqual({ frustrated: 'invalid Hume decision answer' });
});

it('does not retry a client error and preserves Hume details', async () => {
  const error = {
    type: 'error',
    code: 'question_invalid',
    message: 'score criteria must define at least 2 levels',
    param: '/questions/naturalness/criteria',
    request_id: 'req_01JB8XA3C5RD',
  };
  const request = vi.fn<typeof globalThis.fetch>().mockResolvedValue(jsonResponse(error, 400));
  let caught: unknown;
  try {
    await model(request).evaluate({ audio: frames(5), decisions: QUESTIONS });
  } catch (cause) {
    caught = cause;
  }
  expect(request).toHaveBeenCalledOnce();
  expect(caught).toBeInstanceOf(APIStatusError);
  expect(caught).toMatchObject({
    statusCode: 400,
    retryable: false,
    requestId: 'req_01JB8XA3C5RD',
  });
  expect((caught as Error).message).toContain('question_invalid');
  expect((caught as Error).message).toContain('/questions/naturalness/criteria');
});

it('retries rate limits and busy responses after Retry-After', async () => {
  const request = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(jsonResponse({ message: 'rate limit' }, 429, { 'Retry-After': '0.03' }))
    .mockResolvedValueOnce(jsonResponse({ code: 'server_busy', message: 'busy' }, 503))
    .mockResolvedValueOnce(jsonResponse(responseBody()));
  const connOptions: APIConnectOptions = { maxRetry: 2, retryIntervalMs: 0, timeoutMs: 10_000 };
  const started = performance.now();
  const response = await model(request).evaluate({
    audio: frames(5),
    decisions: QUESTIONS,
    connOptions,
  });
  expect(performance.now() - started).toBeGreaterThanOrEqual(25);
  expect(request).toHaveBeenCalledTimes(3);
  expect(response.results.frustrated?.value).toBe(0.1274);
});
