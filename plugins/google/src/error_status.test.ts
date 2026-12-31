// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { type APIStatusError, initializeLogger, llm } from '@livekit/agents';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { TTS } from './beta/gemini_tts.js';
import { LLM } from './llm.js';

// The real @google/genai SDK runs here; only the HTTP response is faked.
function stubGeminiError(code: number, status: string) {
  const fetchMock = vi.fn(
    async () =>
      new Response(JSON.stringify({ error: { code, message: `${status} from Gemini`, status } }), {
        status: code,
        headers: { 'content-type': 'application/json' },
      }),
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const outcome = (errors: Error[], fetchMock: ReturnType<typeof stubGeminiError>) => ({
  error: errors[0]?.name,
  statusCode: (errors[0] as APIStatusError | undefined)?.statusCode,
  requests: fetchMock.mock.calls.length,
});

const connOptions = { maxRetry: 2, retryIntervalMs: 0, timeoutMs: 1000 };

describe('Gemini HTTP error mapping', () => {
  beforeAll(() => initializeLogger({ pretty: false, level: 'silent' }));
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    [400, 'INVALID_ARGUMENT', 1],
    [403, 'PERMISSION_DENIED', 1],
    [429, 'RESOURCE_EXHAUSTED', 3],
    [503, 'UNAVAILABLE', 3],
  ])('LLM maps HTTP %i to an APIStatusError', async (code, status, attempts) => {
    const fetchMock = stubGeminiError(code, status);
    const google = new LLM({ model: 'gemini-2.5-flash', apiKey: 'test', vertexai: false });
    const errors: Error[] = [];
    google.on('error', (ev) => errors.push(ev.error));

    const chatCtx = new llm.ChatContext();
    chatCtx.addMessage({ role: 'user', content: 'hi' });
    await google
      .chat({ chatCtx, connOptions })
      .collect()
      .catch(() => {});

    expect(outcome(errors, fetchMock)).toEqual({
      error: 'APIStatusError',
      statusCode: code,
      requests: attempts,
    });
  });

  // Retrying here would speak the start of the reply twice.
  it('LLM does not retry a 429 that arrives after text was streamed', async () => {
    const events = [
      { candidates: [{ content: { role: 'model', parts: [{ text: 'Hello' }] } }] },
      { error: { code: 429, message: 'quota', status: 'RESOURCE_EXHAUSTED' } },
    ];
    const fetchMock = vi.fn(
      async () =>
        new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
          headers: { 'content-type': 'text/event-stream' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const google = new LLM({ model: 'gemini-2.5-flash', apiKey: 'test', vertexai: false });
    google.on('error', () => {});
    const chatCtx = new llm.ChatContext();
    chatCtx.addMessage({ role: 'user', content: 'hi' });
    await google
      .chat({ chatCtx, connOptions })
      .collect()
      .catch(() => {});
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('TTS does not retry an HTTP 400', async () => {
    const fetchMock = stubGeminiError(400, 'INVALID_ARGUMENT');
    const google = new TTS({ apiKey: 'test', vertexai: false });
    const errors: Error[] = [];
    google.on('error', (ev) => errors.push(ev.error));

    for await (const _ of google.synthesize('hello', connOptions)) void _;

    expect(outcome(errors, fetchMock)).toEqual({
      error: 'APIStatusError',
      statusCode: 400,
      requests: 1,
    });
  });
});
