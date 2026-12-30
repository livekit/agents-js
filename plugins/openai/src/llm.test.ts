// SPDX-FileCopyrightText: 2024 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  DEFAULT_API_CONNECT_OPTIONS,
  type JobContext,
  llm,
  runWithJobContextAsync,
} from '@livekit/agents';
import { llmStrict, llm as testLLM } from '@livekit/agents-plugins-test';
import OpenAI from 'openai';
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { LLM } from './llm.js';
import type { VLMRunChatModels } from './models.js';

// Some OpenAI-compatible proxies send a final chunk whose usage object is present but has null
// numeric fields. The SDK builds its usage model leniently, so those nulls reach our usage
// construction. See livekit/agents#6595.
const streamWithNullUsage = `data: {"id":"chatcmpl-test","choices":[{"delta":{"content":"ok","role":"assistant"},"finish_reason":null,"index":0}],"created":0,"model":"m","object":"chat.completion.chunk"}

data: {"id":"chatcmpl-test","choices":[{"delta":{},"finish_reason":"stop","index":0}],"created":0,"model":"m","object":"chat.completion.chunk"}

data: {"id":"chatcmpl-test","choices":[],"created":0,"model":"m","object":"chat.completion.chunk","usage":{"completion_tokens":null,"prompt_tokens":7,"total_tokens":null}}

data: [DONE]

`;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('OpenAI LLM prewarm', () => {
  it('lists models with the prewarm cancellation signal', async () => {
    let prewarmSignal: AbortSignal | undefined;
    const modelsList = vi.fn(async (options: { signal?: AbortSignal }) => {
      prewarmSignal = options.signal;
    });
    const client = {
      baseURL: 'https://api.openai.test/v1',
      models: { list: modelsList },
    } as unknown as OpenAI;
    const llm = new LLM({ model: 'gpt-4.1', client });

    llm.prewarm();
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(modelsList).toHaveBeenCalledTimes(1);
    expect(prewarmSignal).toBeInstanceOf(AbortSignal);
    expect(prewarmSignal?.aborted).toBe(false);

    await llm.aclose();
    expect(prewarmSignal?.aborted).toBe(true);
  });
});

it('does not crash the stream when usage token counts are null', async () => {
  // Null fields inside a non-null usage object must not terminate the stream. Missing counts
  // default to zero.
  const client = new OpenAI({
    apiKey: 'test-key',
    fetch: async () =>
      new Response(streamWithNullUsage, {
        headers: { 'content-type': 'text/event-stream' },
      }),
  });
  const model = new LLM({ model: 'm', client });
  const chatCtx = new llm.ChatContext();
  chatCtx.addMessage({ role: 'user', content: 'hi' });

  const usageChunks: llm.CompletionUsage[] = [];
  const stream = model.chat({ chatCtx });
  try {
    for await (const chunk of stream) {
      if (chunk.usage) {
        usageChunks.push(chunk.usage);
      }
    }
  } finally {
    await model.aclose();
  }

  expect(usageChunks).toHaveLength(1);
  expect(usageChunks[0]?.completionTokens).toBe(0);
  expect(usageChunks[0]?.promptTokens).toBe(7);
  expect(usageChunks[0]?.totalTokens).toBe(0);
});

describe('OpenAI LLM with Modal', () => {
  it('resolves the gateway without modifying the options', async () => {
    const opts = Object.freeze({ model: 'test-endpoint.us-east.modal.direct', apiKey: 'test-key' });
    const model = LLM.withModal(opts);

    try {
      expect(model.provider).toBe('inference.us-east.modal.direct');
    } finally {
      await model.aclose();
    }
  });

  it('uses the Modal proxy token for a hosted job request', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(streamWithNullUsage, { headers: { 'content-type': 'text/event-stream' } }),
    );
    const jobCtx = {
      job: { id: 'test-job' },
      room: { isConnected: false },
      inferenceHeaders: {},
    } as unknown as JobContext;
    vi.stubGlobal('fetch', fetch);
    vi.stubEnv('LIVEKIT_WORKER_TOKEN', 'worker-test-token');
    vi.stubEnv('MODAL_PROXY_TOKEN', 'modal-test-token');

    try {
      const model = LLM.withModal({ model: 'test-endpoint.us-east.modal.direct' });
      try {
        await runWithJobContextAsync(jobCtx, async () => {
          const chatCtx = new llm.ChatContext();
          chatCtx.addMessage({ role: 'user', content: 'hi' });
          for await (const chunk of model.chat({ chatCtx })) {
            void chunk;
          }
        });
      } finally {
        await model.aclose();
      }

      expect(fetch).toHaveBeenCalledOnce();
      const [url, options] = fetch.mock.calls[0]!;
      expect(String(url)).toBe('https://inference.us-east.modal.direct/v1/chat/completions');
      const headers = new Headers(options?.headers);
      expect(headers.get('Authorization')).toBe('Bearer modal-test-token');
      expect(headers.has('X-LiveKit-Worker-Token')).toBe(false);
      expect(headers.get('X-LiveKit-Job-Id')).toBe('test-job');
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  it.each(['no tools', 'a tool context', 'raw tools', 'a raw tool choice'] as const)(
    'builds a completion request with %s',
    async (toolSource) => {
      const withTools = toolSource === 'a tool context' || toolSource === 'raw tools';
      const fetch = vi.fn<typeof globalThis.fetch>(
        async () =>
          new Response(streamWithNullUsage, { headers: { 'content-type': 'text/event-stream' } }),
      );
      const client = new OpenAI({ apiKey: 'test-key', fetch });
      const model = LLM.withModal({
        model: 'test-endpoint.us-west.modal.direct',
        client,
        temperature: withTools ? undefined : 0,
        reasoningEffort: 'xhigh',
      });
      const chatCtx = new llm.ChatContext();
      chatCtx.addMessage({ role: 'user', content: 'hi' });
      const toolCtx =
        toolSource === 'a tool context'
          ? { echo: llm.tool({ description: 'Echo a message', execute: async () => 'ok' }) }
          : llm.ToolContext.empty();
      const stream = model.chat({
        chatCtx,
        toolCtx,
        toolChoice: toolSource === 'raw tools' ? 'required' : undefined,
        extraKwargs:
          toolSource === 'raw tools'
            ? { tools: [{ type: 'function', function: { name: 'echo' } }] }
            : toolSource === 'a raw tool choice'
              ? { extra_body: { tool_choice: 'required' } }
              : undefined,
      });

      try {
        for await (const _chunk of stream) {
          // Consume the reply so the request runs.
        }
      } finally {
        await model.aclose();
      }

      const body = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body));
      expect(body.reasoning_effort).toBe('xhigh');
      if (withTools) {
        expect(body.tools).toHaveLength(1);
        expect(body.tool_choice).toBe(toolSource === 'raw tools' ? 'required' : 'auto');
        expect(body).not.toHaveProperty('temperature');
      } else {
        expect(body).not.toHaveProperty('tools');
        expect(body).not.toHaveProperty('tool_choice');
        expect(body.temperature).toBe(0);
      }
    },
  );
});

describe('OpenAI LLM with VLM Run', () => {
  async function request(
    chatCtx: llm.ChatContext,
    options: Parameters<typeof LLM.withVLMRun>[0] = {},
    chatOptions: Partial<Parameters<LLM['chat']>[0]> = {},
  ): Promise<{ url: string; headers: Headers; body: Record<string, unknown> }> {
    let captured: { url: string; headers: Headers; body: Record<string, unknown> } | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof globalThis.fetch>(async (input, init) => {
        captured = {
          url: String(input),
          headers: new Headers(init?.headers),
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        };
        return new Response(streamWithNullUsage, {
          headers: { 'content-type': 'text/event-stream' },
        });
      }),
    );
    const model = LLM.withVLMRun({ apiKey: 'vlm-test', ...options });
    try {
      for await (const _chunk of model.chat({ chatCtx, ...chatOptions })) {
        // Consume the response so the request runs.
      }
    } finally {
      await model.aclose();
    }
    return captured!;
  }

  function userContext(): llm.ChatContext {
    const chatCtx = new llm.ChatContext();
    chatCtx.addMessage({ role: 'user', content: 'hi' });
    return chatCtx;
  }

  it('uses the gateway route, key, client header, and default model', async () => {
    const req = await request(userContext());
    expect(req.url).toBe('https://gateway.vlm.run/openai/chat/completions');
    expect(req.headers.get('authorization')).toBe('Bearer vlm-test');
    expect(req.headers.get('x-vlmrun-client')).toMatch(/^livekit-agents\//);
    expect(req.body.model).toBe('qwen/qwen4-35b-a3b');
    expect(req.body).not.toHaveProperty('temperature');
  });

  it('exports the gateway chat-model type', () => {
    expectTypeOf<
      'qwen/qwen3.8-27b' | 'qwen/qwen4-35b-a3b' | 'thinkingmachines/inkling-2-mini'
    >().toMatchTypeOf<VLMRunChatModels>();
  });

  it('requires a key only when no client is supplied', async () => {
    vi.stubEnv('VLMRUN_API_KEY', '');
    expect(() => LLM.withVLMRun()).toThrow('VLMRUN_API_KEY');
    const client = new OpenAI({ apiKey: 'own', baseURL: 'https://gateway.vlm.run/openai' });
    const model = LLM.withVLMRun({ client });
    expect(model.provider).toBe('gateway.vlm.run');
    await model.aclose();
  });

  it('adds a placeholder user turn to a greeting without mutating the context', async () => {
    const chatCtx = new llm.ChatContext();
    chatCtx.addMessage({ role: 'system', content: 'Greet the user.' });
    chatCtx.addMessage({ role: 'assistant', content: 'Hello!' });
    const messages = (await request(chatCtx)).body.messages as Array<Record<string, unknown>>;
    expect(messages.map(({ role }) => role)).toEqual(['system', 'user', 'assistant']);
    expect(messages[1]?.content).toBe('(empty)');
    expect(chatCtx.items).toHaveLength(2);
  });

  it('keeps later instructions after conversation history', async () => {
    const chatCtx = new llm.ChatContext();
    chatCtx.addMessage({ role: 'system', content: 'Be terse.' });
    chatCtx.addMessage({ role: 'user', content: 'hi' });
    chatCtx.addMessage({ role: 'assistant', content: 'hello' });
    chatCtx.addMessage({ role: 'system', content: 'Say goodbye.' });
    const messages = (await request(chatCtx)).body.messages as Array<Record<string, unknown>>;
    expect(messages.map(({ role }) => role)).toEqual(['system', 'user', 'assistant', 'user']);
    expect(messages.at(-1)?.content).toContain('Say goodbye.');
  });

  it('uses a 70 second default timeout and preserves an explicit timeout', () => {
    const calls: Array<Record<string, unknown> | undefined> = [];
    const client = {
      baseURL: 'https://gateway.vlm.run/openai',
      chat: {
        completions: {
          create: async (_body: unknown, options?: Record<string, unknown>) => {
            calls.push(options);
            return {
              async *[Symbol.asyncIterator]() {
                yield {
                  id: 'c1',
                  choices: [{ delta: { content: 'ok' }, finish_reason: 'stop', index: 0 }],
                  created: 0,
                  model: 'm',
                  object: 'chat.completion.chunk',
                };
              },
            };
          },
        },
      },
      models: { list: vi.fn() },
      withOptions() {
        return this;
      },
    } as unknown as OpenAI;
    const model = LLM.withVLMRun({ client });
    const run = async (connOptions?: Parameters<LLM['chat']>[0]['connOptions']) => {
      for await (const _chunk of model.chat({ chatCtx: userContext(), connOptions })) void _chunk;
    };
    return run()
      .then(() => run({ ...DEFAULT_API_CONNECT_OPTIONS, timeoutMs: 10_000 }))
      .then(async () => {
        expect(calls[0]).toMatchObject({ timeout: 70_000 });
        expect(calls[1]).toMatchObject({ timeout: 10_000 });
        await model.aclose();
      });
  });

  it('converts a leading developer message to the system preamble', async () => {
    const chatCtx = new llm.ChatContext();
    chatCtx.addMessage({ role: 'developer', content: 'Be terse.' });
    chatCtx.addMessage({ role: 'user', content: 'hi' });
    const messages = (await request(chatCtx)).body.messages as Array<Record<string, unknown>>;
    expect(messages.map(({ role }) => role)).toEqual(['system', 'user']);
    expect(messages[0]?.content).toBe('Be terse.');
  });

  it('rejects unsupported sampling fields', async () => {
    expect(() =>
      LLM.withVLMRun({
        apiKey: 'vlm-test',
        model: 'google/diffusiongemma-26b-a4b-it',
        temperature: 0.2,
      }),
    ).toThrow('temperature');
    await LLM.withVLMRun({
      apiKey: 'vlm-test',
      model: 'google/diffusiongemma-26b-a4b-it',
      topP: 0.9,
    }).aclose();
  });

  it('sends tools without strict schemas', async () => {
    const tool = llm.tool({
      description: 'Look up the weather.',
      parameters: { type: 'object', properties: {} },
      execute: async () => 'sunny',
    });
    const req = await request(userContext(), {}, { toolCtx: { look_up: tool } });
    const tools = req.body.tools as Array<{ function: { strict?: boolean } }>;
    expect(tools[0]?.function.strict).not.toBe(true);
  });
});

const hasOpenAIApiKey = Boolean(process.env.OPENAI_API_KEY);

if (hasOpenAIApiKey) {
  describe('OpenAI', async () => {
    await testLLM(
      new LLM({
        temperature: 0,
      }),
      false,
    );
  });
} else {
  describe('OpenAI', () => {
    it.skip('requires OPENAI_API_KEY', () => {});
  });
}

if (hasOpenAIApiKey) {
  describe('OpenAI strict tool schema', async () => {
    await llmStrict(
      new LLM({
        temperature: 0,
        strictToolSchema: true,
      }),
    );
  });
} else {
  describe('OpenAI strict tool schema', () => {
    it.skip('requires OPENAI_API_KEY', () => {});
  });
}
