// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { DEFAULT_API_CONNECT_OPTIONS, llm, voice } from '@livekit/agents';
import type OpenAI from 'openai';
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
  return {
    client: {
      baseURL: 'https://gateway.vlm.run/openai',
      chat: { completions: { create } },
      models: { list: vi.fn() },
    } as unknown as OpenAI,
    create,
  };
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

  it('leaves an existing user message alone', async () => {
    const chatCtx = new llm.ChatContext();
    chatCtx.addMessage({ role: 'system', content: 'Be terse.' });
    chatCtx.addMessage({ role: 'user', content: 'hi' });
    const messages = await messagesSent(chatCtx);
    expect(messages.map((message) => message.role)).toEqual(['system', 'user']);
  });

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

  it('uses a default request timeout beyond the gateway first-token deadline', async () => {
    const direct = mockClient();
    await runWithOptions(new LLM({ client: direct.client }));
    expect(direct.create.mock.calls[0]?.[1]).toMatchObject({ timeout: 70_000 });

    const sessionDefault = mockClient();
    const model = new LLM({ client: sessionDefault.client });
    const session = new voice.AgentSession({ llm: model, vad: null });
    await runWithOptions(model, session.connOptions.llmConnOptions);
    expect(sessionDefault.create.mock.calls[0]?.[1]).toMatchObject({ timeout: 70_000 });
  });

  it('keeps an explicit connection timeout', async () => {
    const { client, create } = mockClient();
    await runWithOptions(new LLM({ client }), {
      ...DEFAULT_API_CONNECT_OPTIONS,
      timeoutMs: 10_000,
    });
    expect(create.mock.calls[0]?.[1]).toMatchObject({ timeout: 10_000 });
  });

  it('normalizes an OpenAI base URL suffix', async () => {
    await run(
      new LLM({
        model: 'qwen/qwen3.5-0.8b',
        baseURL: 'https://gateway.vlm.run/openai',
      }),
    );
    expect(requests[0]?.url).toBe('https://gateway.vlm.run/openai/chat/completions');
  });
});
