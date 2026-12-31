// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { DEFAULT_API_CONNECT_OPTIONS, llm, voice } from '@livekit/agents';
import OpenAI from 'openai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LLM } from './llm.js';

const STREAM_RESPONSE = `data: {"id":"c1","choices":[{"delta":{"content":"ok","role":"assistant"},"finish_reason":null,"index":0}],"created":0,"model":"qwen/qwen3.5-0.8b","object":"chat.completion.chunk"}

data: {"id":"c1","choices":[{"delta":{},"finish_reason":"stop","index":0}],"created":0,"model":"qwen/qwen3.5-0.8b","object":"chat.completion.chunk"}

data: [DONE]

`;

const PIXEL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

interface CapturedRequest {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}

let requests: CapturedRequest[];

beforeEach(() => {
  requests = [];
  vi.stubEnv('VLMRUN_API_KEY', 'vlm-default');
  vi.stubEnv('VLMRUN_GATEWAY_BASE_URL', '');
  vi.stubEnv('VLMRUN_GATEWAY_URL', '');
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof globalThis.fetch>(async (input, init) => {
      requests.push({
        url: String(input),
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return new Response(STREAM_RESPONSE, {
        headers: { 'content-type': 'text/event-stream' },
      });
    }),
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function run(model: LLM, content: llm.ChatContent[] = ['hi']): Promise<void> {
  const chatCtx = new llm.ChatContext();
  chatCtx.addMessage({ role: 'user', content });
  try {
    for await (const _chunk of model.chat({ chatCtx })) {
      // Consume the response so the request runs.
    }
  } finally {
    await model.aclose();
  }
}

async function messagesSent(chatCtx: llm.ChatContext): Promise<Array<Record<string, unknown>>> {
  const model = new LLM({ model: 'qwen/qwen3.5-0.8b' });
  try {
    for await (const _chunk of model.chat({ chatCtx })) {
      // Consume the response so the request runs.
    }
  } finally {
    await model.aclose();
  }
  return requests.at(-1)?.body.messages as Array<Record<string, unknown>>;
}

function mockClient() {
  const create = vi.fn(
    async (_body: Record<string, unknown>, _options?: Record<string, unknown>) => ({
      async *[Symbol.asyncIterator]() {
        yield {
          id: 'c1',
          choices: [
            { delta: { role: 'assistant', content: 'ok' }, finish_reason: 'stop', index: 0 },
          ],
          created: 0,
          model: 'qwen/qwen3.5-0.8b',
          object: 'chat.completion.chunk',
        };
      },
    }),
  );
  const client = {
    baseURL: 'https://gateway.vlm.run/openai',
    chat: { completions: { create } },
    models: { list: vi.fn() },
    withOptions() {
      return { ...this };
    },
  };
  return { client: client as unknown as OpenAI, create };
}

async function runWithOptions(
  model: LLM,
  connOptions?: typeof DEFAULT_API_CONNECT_OPTIONS,
): Promise<void> {
  const chatCtx = new llm.ChatContext();
  chatCtx.addMessage({ role: 'user', content: 'hi' });
  for await (const _chunk of model.chat({ chatCtx, connOptions })) {
    // Consume the response so the request runs.
  }
}

describe('VLM Run LLM', () => {
  it('uses the default route, headers, and model', async () => {
    await run(new LLM());
    expect(requests[0]?.headers.get('authorization')).toBe('Bearer vlm-default');
    expect(requests[0]?.headers.get('x-vlmrun-client')).toMatch(/^livekit-agents\//);
    expect(requests[0]?.url).toBe('https://gateway.vlm.run/openai/chat/completions');
    expect(requests[0]?.body.model).toBe('qwen/qwen3.8-27b');
  });

  it('raises when the API key is missing', () => {
    vi.stubEnv('VLMRUN_API_KEY', '');
    expect(() => new LLM()).toThrow('VLMRUN_API_KEY is required');
  });

  it('sends an explicit API key as bearer authentication', async () => {
    await run(new LLM({ model: 'qwen/qwen3.5-0.8b', apiKey: 'vlm-test' }));
    expect(requests[0]?.headers.get('authorization')).toBe('Bearer vlm-test');
    expect(requests[0]?.headers.get('x-vlmrun-client')).toMatch(/^livekit-agents\//);
  });

  it('reads the API key from the environment', async () => {
    vi.stubEnv('VLMRUN_API_KEY', 'vlm-env');
    await run(new LLM({ model: 'qwen/qwen3.5-0.8b' }));
    expect(requests[0]?.headers.get('authorization')).toBe('Bearer vlm-env');
  });

  it('supports environment and explicit base URL overrides', async () => {
    vi.stubEnv('VLMRUN_GATEWAY_BASE_URL', 'https://gw.example.com/');
    await run(new LLM({ model: 'qwen/qwen3.5-0.8b' }));
    await run(new LLM({ model: 'qwen/qwen3.5-0.8b', baseURL: 'https://other.example.com' }));
    expect(requests[0]?.url).toBe('https://gw.example.com/openai/chat/completions');
    expect(requests[1]?.url).toBe('https://other.example.com/openai/chat/completions');
  });

  it('does not send unset sampling or tool parameters', async () => {
    await run(new LLM({ model: 'google/diffusiongemma-26b-a4b-it' }));
    for (const field of ['temperature', 'top_p', 'seed', 'tool_choice', 'parallel_tool_calls']) {
      expect(requests[0]?.body).not.toHaveProperty(field);
    }
    expect(requests[0]?.body.model).toBe('google/diffusiongemma-26b-a4b-it');
  });

  it('sends configured sampling parameters', async () => {
    await run(new LLM({ model: 'qwen/qwen3.8-27b', temperature: 0.2, topP: 0.9 }));
    expect(requests[0]?.body).toMatchObject({ temperature: 0.2, top_p: 0.9 });
  });

  it('rejects unsupported sampling parameters', () => {
    expect(() => new LLM({ model: 'google/diffusiongemma-26b-a4b-it', temperature: 0.5 })).toThrow(
      'temperature',
    );
  });

  it('lets unlisted models send sampling parameters', async () => {
    await run(new LLM({ model: 'constructor', temperature: 0.2 }));
    expect(requests[0]?.body).toMatchObject({ model: 'constructor', temperature: 0.2 });
  });

  it('uses the configured extra body when present', async () => {
    const chatCtx = new llm.ChatContext();
    chatCtx.addMessage({ role: 'user', content: 'hi' });
    const extraKwargs = { extra_body: { method: 'request', max_tokens: 18 } };
    for (const model of [new LLM(), new LLM({ extraBody: { method: 'configured' } })]) {
      for await (const _chunk of model.chat({ chatCtx, extraKwargs })) {
        // Consume the response so the request runs.
      }
      await model.aclose();
    }

    expect(requests[0]?.body).toMatchObject({ method: 'request', max_tokens: 18 });
    expect(requests[1]?.body).toMatchObject({ method: 'configured' });
    expect(requests[1]?.body).not.toHaveProperty('max_tokens');
  });

  it('sends images as image URL parts', async () => {
    await run(new LLM({ model: 'qwen/qwen3.5-0.8b' }), [
      'What is this?',
      llm.createImageContent({ image: PIXEL }),
    ]);
    const messages = requests[0]?.body.messages as Array<Record<string, unknown>>;
    const content = messages.at(-1)?.content as Array<Record<string, unknown>>;
    const imagePart = content.find((part) => part.type === 'image_url');
    expect(imagePart).toBeDefined();
    expect((imagePart?.image_url as { url: string }).url).toMatch(/^data:image\//);
  });

  it('reports its provider and model', () => {
    const model = new LLM({ model: 'qwen/qwen3.5-0.8b', apiKey: 'vlm-test' });
    expect(model.model).toBe('qwen/qwen3.5-0.8b');
    expect(model.provider).toBe('gateway.vlm.run');
  });

  it('adds a user placeholder to an instructions-only request', async () => {
    const chatCtx = new llm.ChatContext();
    chatCtx.addMessage({ role: 'system', content: 'Greet the user.' });
    const messages = await messagesSent(chatCtx);
    expect(messages.at(-1)).toEqual({ role: 'user', content: '(empty)' });
    expect(chatCtx.items).toHaveLength(1);
  });

  it('puts the placeholder before a greeting', async () => {
    const withSystem = new llm.ChatContext();
    withSystem.addMessage({ role: 'system', content: 'Be terse.' });
    withSystem.addMessage({ role: 'assistant', content: 'Hello! How can I help?' });
    let messages = await messagesSent(withSystem);
    expect(messages.map((message) => message.role)).toEqual(['system', 'user', 'assistant']);
    expect(messages[1]?.content).toBe('(empty)');

    const withoutSystem = new llm.ChatContext();
    withoutSystem.addMessage({ role: 'assistant', content: 'Hello! How can I help?' });
    messages = await messagesSent(withoutSystem);
    expect(messages.map((message) => message.role)).toEqual(['user', 'assistant']);
  });

  it('keeps the system preamble first when the context begins with a handoff', async () => {
    const chatCtx = new llm.ChatContext([new llm.AgentHandoffItem({ newAgentId: 'greeter' })]);
    chatCtx.addMessage({ role: 'system', content: 'Greet the user.' });
    const messages = await messagesSent(chatCtx);

    expect(messages.map((message) => message.role)).toEqual(['system', 'user']);
    expect(messages[1]?.content).toBe('(empty)');
  });

  it('leaves an existing user message alone', async () => {
    const chatCtx = new llm.ChatContext();
    chatCtx.addMessage({ role: 'system', content: 'Be terse.' });
    chatCtx.addMessage({ role: 'user', content: 'hi' });
    const messages = await messagesSent(chatCtx);
    expect(messages.map((message) => message.role)).toEqual(['system', 'user']);
  });

  it.each([false, true])(
    'keeps managed instructions in the preamble unless preceded by conversation=%s',
    async (withConversation) => {
      const agent = new voice.Agent({ instructions: 'Confirm the date before booking.' });
      const model = new LLM();
      const session = new voice.AgentSession({ llm: model, turnHandling: { turnDetection: null } });
      await session.start({ agent });
      try {
        const chatCtx = agent.chatCtx.copy();
        const preamble = new llm.ChatMessage({
          role: 'system',
          content: ['The office closes at six.', llm.createImageContent({ image: PIXEL })],
        });
        const leadingItems = [preamble];
        if (withConversation) {
          leadingItems.push(new llm.ChatMessage({ role: 'user', content: 'Book a meeting.' }));
        }
        chatCtx.items.unshift(...leadingItems);
        await agent.updateChatCtx(chatCtx);

        const messages = await messagesSent(agent.chatCtx.copy());
        const text = withConversation
          ? 'The office closes at six.'
          : 'The office closes at six.\nConfirm the date before booking.';
        expect(messages[0]).toEqual({
          role: 'system',
          content: [
            { type: 'image_url', image_url: expect.objectContaining({ url: PIXEL }) },
            { type: 'text', text },
          ],
        });
        expect(messages.slice(1)).toEqual(
          withConversation
            ? [
                { role: 'user', content: 'Book a meeting.' },
                {
                  role: 'user',
                  content:
                    'New instructions received. Apply them carefully: Confirm the date before booking.',
                },
              ]
            : [{ role: 'user', content: '(empty)' }],
        );
        expect(preamble.content).toHaveLength(2);
      } finally {
        await session.close();
        await model.aclose();
      }
    },
  );

  it('keeps later instructions in their conversation position', async () => {
    const chatCtx = new llm.ChatContext();
    chatCtx.addMessage({ role: 'system', content: 'You can see the camera.' });
    chatCtx.addMessage({ role: 'user', content: 'hi' });
    chatCtx.addMessage({ role: 'assistant', content: 'hello' });
    chatCtx.addMessage({ role: 'system', content: 'Offer to describe the view.' });
    const messages = await messagesSent(chatCtx);
    expect(messages.map((message) => message.role)).toEqual([
      'system',
      'user',
      'assistant',
      'user',
    ]);
    expect(messages[0]?.content).toBe('You can see the camera.');
    expect(messages.at(-1)?.content).toContain('Offer to describe the view.');
  });

  it.each([true, false])('keeps an image in a later instruction with text=%s', async (withText) => {
    const chatCtx = new llm.ChatContext();
    chatCtx.addMessage({ role: 'user', content: 'hi' });
    const content: llm.ChatContent[] = [llm.createImageContent({ image: PIXEL })];
    if (withText) content.unshift('Describe this frame.');
    chatCtx.addMessage({ role: 'developer', content });

    const message = (await messagesSent(chatCtx)).at(-1);
    expect(message?.role).toBe('user');
    const parts = message?.content as Array<{ type: string; text?: string }>;
    expect(parts[0]).toMatchObject({ type: 'image_url', image_url: { url: PIXEL } });
    if (withText) {
      expect(parts[1]?.text).toContain('Describe this frame.');
    } else {
      expect(parts).toHaveLength(1);
    }
  });

  it('normalizes the SDK v1 base URL suffix', async () => {
    vi.stubEnv('VLMRUN_GATEWAY_BASE_URL', 'https://gw.internal/v1');
    await run(new LLM({ model: 'qwen/qwen3.5-0.8b' }));
    expect(requests[0]?.url).toBe('https://gw.internal/openai/chat/completions');
  });

  it('supports the SDK gateway URL environment variable and precedence', async () => {
    vi.stubEnv('VLMRUN_GATEWAY_URL', 'https://sdk.example.com/v1');
    await run(new LLM({ model: 'qwen/qwen3.5-0.8b' }));
    vi.stubEnv('VLMRUN_GATEWAY_BASE_URL', 'https://base.example.com');
    await run(new LLM({ model: 'qwen/qwen3.5-0.8b' }));
    expect(requests[0]?.url).toBe('https://sdk.example.com/openai/chat/completions');
    expect(requests[1]?.url).toBe('https://base.example.com/openai/chat/completions');
  });

  it('sets chat timeouts above the default and hosted model deadlines', async () => {
    const direct = mockClient();
    await runWithOptions(new LLM({ client: direct.client }));
    expect(direct.create.mock.calls[0]?.[1]).toMatchObject({ timeout: 70_000 });

    const sessionDefault = mockClient();
    const model = new LLM({ client: sessionDefault.client });
    const session = new voice.AgentSession({ llm: model, vad: null });
    await runWithOptions(model, session.connOptions.llmConnOptions);
    expect(sessionDefault.create.mock.calls[0]?.[1]).toMatchObject({ timeout: 70_000 });

    const hosted = mockClient();
    await runWithOptions(new LLM({ client: hosted.client, model: 'google/gemini-3.8-flash' }));
    expect(hosted.create.mock.calls[0]?.[1]).toMatchObject({ timeout: 130_000 });
  });

  it('keeps an explicit connection timeout', async () => {
    const { client, create } = mockClient();
    await runWithOptions(new LLM({ client }), {
      ...DEFAULT_API_CONNECT_OPTIONS,
      timeoutMs: 10_000,
    });
    expect(create.mock.calls[0]?.[1]).toMatchObject({ timeout: 10_000 });
  });

  it('keeps explicit session timeout changes and inherited timeouts on retry-only copies', async () => {
    const { client, create } = mockClient();
    const model = new LLM({ client });
    const session = new voice.AgentSession({ llm: model, vad: null });
    await runWithOptions(model, { ...session.connOptions.llmConnOptions, maxRetry: 1 });
    expect(create.mock.calls[0]?.[1]).toMatchObject({ timeout: 70_000 });

    await runWithOptions(model, { ...session.connOptions.llmConnOptions, timeoutMs: 10_000 });
    expect(create.mock.calls[1]?.[1]).toMatchObject({ timeout: 10_000 });

    session.connOptions.llmConnOptions.timeoutMs = 10_000;
    await runWithOptions(model, session.connOptions.llmConnOptions);
    expect(create.mock.calls[2]?.[1]).toMatchObject({ timeout: 10_000 });

    const configured = new voice.AgentSession({
      llm: model,
      vad: null,
      connOptions: { llmConnOptions: { timeoutMs: 1200 } },
    });
    await runWithOptions(model, configured.connOptions.llmConnOptions);
    expect(create.mock.calls[3]?.[1]).toMatchObject({ timeout: 1200 });
  });

  it.each(['/openai', '/openai/v1', '/v1/openai/'])(
    'normalizes the %s SDK suffix',
    async (suffix) => {
      await run(
        new LLM({
          model: 'qwen/qwen3.5-0.8b',
          baseURL: `https://gateway.vlm.run${suffix}`,
        }),
      );
      expect(requests[0]?.url).toBe('https://gateway.vlm.run/openai/chat/completions');
    },
  );

  it('resolves an injected SDK client API key for each request', async () => {
    const apiKey = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce('first-token')
      .mockResolvedValueOnce('second-token');
    const client = new OpenAI({ apiKey, baseURL: 'https://gateway.vlm.run/openai' });
    const model = new LLM({ client });
    try {
      await runWithOptions(model);
      await runWithOptions(model);

      expect(apiKey).toHaveBeenCalledTimes(2);
      expect(requests.map(({ headers }) => headers.get('authorization'))).toEqual([
        'Bearer first-token',
        'Bearer second-token',
      ]);
    } finally {
      await model.aclose();
    }
  });

  it('preserves a 401 from the plugin SDK without retrying', async () => {
    const fetch = vi.fn(async () =>
      Response.json(
        { error: { message: 'invalid key' } },
        {
          status: 401,
          headers: { 'x-request-id': 'invalid-key' },
        },
      ),
    );
    vi.stubGlobal('fetch', fetch);
    const model = new LLM();
    const onError = vi.fn();
    model.on('error', onError);
    await runWithOptions(model, { timeoutMs: 1000, maxRetry: 1, retryIntervalMs: 0 });

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        recoverable: false,
        error: expect.objectContaining({ statusCode: 401, requestId: 'invalid-key' }),
      }),
    );
    await model.aclose();
  });

  it.each([1, 90])('honors a chat rate-limit cooldown of %i seconds', async (seconds) => {
    vi.useFakeTimers();
    const fetch = vi.fn(
      async () =>
        new Response(STREAM_RESPONSE, {
          headers: { 'content-type': 'text/event-stream' },
        }),
    );
    fetch.mockResolvedValueOnce(
      Response.json(
        { error: { message: 'slow down' } },
        {
          status: 429,
          headers: { 'retry-after': String(seconds) },
        },
      ),
    );
    vi.stubGlobal('fetch', fetch);
    const model = new LLM();
    const onError = vi.fn();
    model.on('error', onError);
    try {
      const request = runWithOptions(model, { timeoutMs: 2000, maxRetry: 1, retryIntervalMs: 0 });
      await vi.advanceTimersByTimeAsync(999);
      expect(fetch).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      await request;
      const recoverable = seconds === 1;
      expect(fetch).toHaveBeenCalledTimes(recoverable ? 2 : 1);
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({
          recoverable,
          error: expect.objectContaining({ statusCode: 429, retryAfterMs: seconds * 1000 }),
        }),
      );
    } finally {
      await model.aclose();
      vi.useRealTimers();
    }
  });

  it('lets the SDK retry a timeout before response headers', async () => {
    vi.useFakeTimers();
    const fetch = vi.mocked(globalThis.fetch);
    fetch.mockImplementationOnce(
      async (_input, init) =>
        new Promise((_, reject) => {
          const signal = init!.signal!;
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    );
    const model = new LLM({ maxRetries: 1 });
    const onError = vi.fn();
    model.on('error', onError);
    try {
      const request = runWithOptions(model, { timeoutMs: 25, maxRetry: 0, retryIntervalMs: 0 });
      await vi.advanceTimersByTimeAsync(24);
      expect(fetch).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1000);
      await request;
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(requests).toHaveLength(1);
      expect(onError).not.toHaveBeenCalled();
    } finally {
      await model.aclose();
      vi.useRealTimers();
    }
  });

  it.each([
    { status: 200, withOutput: true },
    { status: 200, withOutput: false },
    { status: 503, withOutput: false },
  ])(
    'times out a stalled HTTP $status body after output=$withOutput',
    async ({ status, withOutput }) => {
      vi.useFakeTimers();
      const encoder = new TextEncoder();
      const handleAbort = vi.fn();
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_input: unknown, init?: RequestInit) => {
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              if (withOutput) {
                controller.enqueue(encoder.encode(STREAM_RESPONSE.split('\n\n')[0] + '\n\n'));
              }
              init?.signal?.addEventListener(
                'abort',
                () => {
                  handleAbort();
                  controller.error(init.signal?.reason);
                },
                { once: true },
              );
            },
          });
          return new Response(body, {
            status,
            headers: { 'content-type': status === 200 ? 'text/event-stream' : 'application/json' },
          });
        }),
      );
      const model = new LLM();
      const onError = vi.fn();
      model.on('error', onError);
      try {
        const request = runWithOptions(model, { timeoutMs: 25, maxRetry: 0, retryIntervalMs: 0 });
        await vi.advanceTimersByTimeAsync(24);
        expect(onError).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await request;
        expect(handleAbort).toHaveBeenCalledOnce();
        expect(onError).toHaveBeenCalledWith(
          expect.objectContaining({
            recoverable: false,
            error: expect.objectContaining({ name: 'APITimeoutError', retryable: !withOutput }),
          }),
        );
      } finally {
        await model.aclose();
        vi.useRealTimers();
      }
    },
  );
});
