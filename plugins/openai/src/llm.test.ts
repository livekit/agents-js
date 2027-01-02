// SPDX-FileCopyrightText: 2024 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { type JobContext, llm, log, runWithJobContextAsync } from '@livekit/agents';
import { llmStrict, llm as testLLM } from '@livekit/agents-plugins-test';
import OpenAI from 'openai';
import { describe, expect, it, vi } from 'vitest';
import { LLM } from './llm.js';
import { LLM as ResponsesLLM } from './responses/llm.js';

// Some OpenAI-compatible proxies send a final chunk whose usage object is present but has null
// numeric fields. The SDK builds its usage model leniently, so those nulls reach our usage
// construction. See livekit/agents#6595.
const streamWithNullUsage = `data: {"id":"chatcmpl-test","choices":[{"delta":{"content":"ok","role":"assistant"},"finish_reason":null,"index":0}],"created":0,"model":"m","object":"chat.completion.chunk"}

data: {"id":"chatcmpl-test","choices":[{"delta":{},"finish_reason":"stop","index":0}],"created":0,"model":"m","object":"chat.completion.chunk"}

data: {"id":"chatcmpl-test","choices":[],"created":0,"model":"m","object":"chat.completion.chunk","usage":{"completion_tokens":null,"prompt_tokens":7,"total_tokens":null}}

data: [DONE]

`;

describe('Chat Completions reasoning effort', () => {
  const tools = [{ type: 'function', function: { name: 'echo' } }];
  const toolCtx = { echo: llm.tool({ description: 'Echo a message', execute: async () => 'ok' }) };
  const astra = 'gpt-6.3-astra';
  const luna = 'gpt-6-luna';

  async function chat(
    model: string,
    context?: llm.ToolContextLike,
    extraKwargs?: Record<string, unknown>,
    reasoningEffort?: 'high',
  ) {
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(streamWithNullUsage, { headers: { 'content-type': 'text/event-stream' } }),
    );
    const client = new OpenAI({ apiKey: 'test-key', fetch });
    const instance = new LLM({
      model,
      client,
      reasoningEffort,
    });
    const onError = vi.fn();
    instance.on('error', onError);
    const chatCtx = new llm.ChatContext();
    chatCtx.addMessage({ role: 'user', content: 'hi' });
    const stream = instance.chat({ chatCtx, toolCtx: context, extraKwargs });
    try {
      for await (const chunk of stream) {
        void chunk;
      }
      return { fetch, onError };
    } finally {
      stream.close();
      await instance.aclose();
    }
  }

  it.each([
    { name: 'tool context', context: toolCtx, extras: {} },
    { name: 'raw tools', context: undefined, extras: { tools } },
    {
      name: 'nested tools',
      context: undefined,
      extras: { tools: [], extra_body: { tools, reasoning_effort: 'high' } },
    },
  ])('rejects Astra function tools from $name before sending', async ({ context, extras }) => {
    const { fetch, onError } = await chat(astra, context, extras);
    expect(fetch).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        recoverable: false,
        error: expect.objectContaining({
          message: expect.stringContaining('openai.responses.LLM'),
          retryable: false,
        }),
      }),
    );
  });

  it.each([
    { model: astra, context: undefined, extras: {}, effort: 'low' },
    { model: astra, context: undefined, extras: { reasoning_effort: 'high' }, effort: 'high' },
    { model: astra, context: undefined, extras: { model: luna }, effort: 'none' },
    { model: luna, context: undefined, extras: { extra_body: { model: astra } }, effort: 'low' },
    { model: astra, context: undefined, extras: { model: 'gpt-4.1' }, effort: undefined },
    { model: 'gpt-5.4', context: toolCtx, extras: {}, effort: undefined },
    { model: 'gpt-4.1', context: toolCtx, extras: { model: 'gpt-5.4' }, effort: undefined },
    {
      model: 'gpt-4.1',
      context: toolCtx,
      extras: { extra_body: { model: 'gpt-5.2' } },
      effort: 'none',
    },
    { model: 'gpt-5.2', explicit: true, context: toolCtx, extras: {}, effort: 'high' },
    {
      model: 'gpt-5.4',
      context: undefined,
      extras: { extra_body: { model: 'gpt-5.2', tools, reasoning_effort: 'low' } },
      effort: 'low',
    },
    { model: 'gpt-5.4', context: undefined, extras: { tools }, effort: undefined },
    { model: 'gpt-5.2', context: toolCtx, extras: { extra_body: { tools: [] } }, effort: 'none' },
    { model: 'gpt-5.4', context: toolCtx, extras: { model: 'gpt-5.1' }, effort: 'none' },
    {
      model: luna,
      context: undefined,
      extras: { extra_body: { model: 'openai/gpt-5.4-mini', tools, reasoning_effort: 'high' } },
      effort: undefined,
    },
    { model: astra, context: toolCtx, extras: { tools: [] }, effort: 'low' },
    { model: astra, context: toolCtx, extras: { extra_body: { tools: [] } }, effort: 'low' },
    { model: luna, explicit: true, context: undefined, extras: {}, effort: 'high' },
    { model: luna, explicit: true, context: toolCtx, extras: {}, effort: 'none' },
    { model: luna, explicit: true, context: undefined, extras: { tools }, effort: 'none' },
    {
      model: luna,
      explicit: true,
      context: toolCtx,
      extras: { extra_body: { reasoning_effort: 'high' } },
      effort: 'none',
    },
    {
      model: astra,
      context: undefined,
      extras: { extra_body: { model: luna, tools } },
      effort: 'none',
    },
    {
      model: luna,
      explicit: true,
      context: toolCtx,
      extras: { tools: [{ type: 'custom', name: 'echo' }] },
      effort: 'high',
    },
  ])(
    'sends $effort for $model with overrides $extras',
    async ({ model, context, extras, effort, explicit }) => {
      const { fetch, onError } = await chat(model, context, extras, explicit ? 'high' : undefined);
      expect(onError).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledOnce();
      expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body)).reasoning_effort).toBe(effort);
    },
  );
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

describe.each(['chat', 'responses'])('%s prompt cache options', (api) => {
  const cases = [
    { model: undefined },
    { model: 'gpt-4.1' },
    { model: 'gpt-5.4' },
    { model: 'gpt-5.5' },
    { model: 'gpt-5.6-luna' },
    { model: 'gpt-5.5', override: 'gpt-5.6-luna' },
    { model: 'gpt-5.6-luna', override: 'gpt-5.5' },
  ];
  it.each(cases)('filters options for %j', async ({ model, override }) => {
    let body: Record<string, unknown> = {};
    const client = new OpenAI({
      apiKey: 'test-key',
      fetch: async (_input, init) => {
        body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(api === 'chat' ? streamWithNullUsage : 'data: [DONE]\n\n', {
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    });
    const opts = { client, ...(model ? { model } : {}) };
    const instance =
      api === 'chat' ? new LLM(opts) : new ResponsesLLM({ ...opts, useWebSocket: false });
    const chatCtx = new llm.ChatContext();
    chatCtx.addMessage({ role: 'user', content: 'ping' });
    const extraKwargs = {
      prompt_cache_options: { ttl: '30m' },
      ...(override ? { model: override } : {}),
    };
    const warn = vi.spyOn(log(), 'warn').mockImplementation(() => {});
    try {
      for await (const _chunk of instance.chat({ chatCtx, extraKwargs })) {
        // Consume the reply so the request runs.
      }
      expect(body.model).toBe(override ?? model ?? 'gpt-5.4');
      expect(extraKwargs.prompt_cache_options).toEqual({ ttl: '30m' });
      if ((override ?? model) === 'gpt-5.6-luna') {
        expect(body.prompt_cache_options).toEqual(extraKwargs.prompt_cache_options);
        expect(warn).not.toHaveBeenCalledWith(
          expect.stringContaining('Ignoring prompt_cache_options'),
        );
      } else {
        expect(body).not.toHaveProperty('prompt_cache_options');
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('Ignoring prompt_cache_options'));
      }
    } finally {
      warn.mockRestore();
      await instance.aclose();
    }
  });
});

describe.each(['chat', 'responses'])('%s per-call model', (api) => {
  it.each([
    { configured: 'gpt-5.4', target: 'gpt-4.1', effort: undefined },
    { configured: 'gpt-5.4', target: 'gpt-4.1', effort: 'low' as const },
    { configured: 'gpt-5.4', target: 'gpt-5.6-luna', effort: 'low' as const },
    { configured: 'gpt-5.5', target: 'gpt-5.4', effort: 'low' as const },
    { configured: 'gpt-4.1', target: 'gpt-5.6-luna', effort: undefined },
  ])('uses $target rules instead of $configured', async ({ configured, target, effort }) => {
    const bodies: Record<string, unknown>[] = [];
    const client = new OpenAI({
      apiKey: 'test-key',
      fetch: async (_input, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return new Response(api === 'chat' ? streamWithNullUsage : 'data: [DONE]\n\n', {
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    });
    const opts = { client, model: configured, temperature: 0.2 };
    const instance =
      api === 'chat'
        ? new LLM({ ...opts, reasoningEffort: effort })
        : new ResponsesLLM({
            ...opts,
            useWebSocket: false,
            reasoning: effort ? { effort } : undefined,
          });
    const chatCtx = new llm.ChatContext();
    chatCtx.addMessage({ role: 'user', content: 'ping' });
    const toolCtx = { ping: llm.tool({ description: 'Ping.', execute: async () => 'pong' }) };
    try {
      for (const extraKwargs of [{ model: target, top_p: 0.9 }, {}]) {
        for await (const _chunk of instance.chat({ chatCtx, toolCtx, extraKwargs })) {
          // Drain both turns to check that the override is local to the first.
        }
      }
    } finally {
      await instance.aclose();
    }
    const body = bodies[0]!;
    expect(body.model).toBe(target);
    expect(bodies[1]?.model).toBe(configured);
    if (api === 'chat') {
      expect(body.reasoning_effort).toBe(target === 'gpt-5.6-luna' ? 'none' : undefined);
    } else {
      expect(body.reasoning).toEqual(
        target === 'gpt-4.1' ? undefined : { effort: effort ?? 'none' },
      );
    }
    const sampling = api === 'chat' || target === 'gpt-4.1' || !effort;
    expect(body.temperature).toBe(sampling ? 0.2 : undefined);
    expect(body.top_p).toBe(sampling ? 0.9 : undefined);
  });
});

it.each([
  { withTools: true, keepSampling: true },
  { withTools: true, reasoningEffort: 'low' as const, keepSampling: true },
  { withTools: true, extraBody: { reasoning_effort: 'low' }, keepSampling: true },
  { withTools: false, keepSampling: true },
  { withTools: false, reasoningEffort: 'low' as const, keepSampling: false },
  { withTools: false, extraBody: { reasoning_effort: 'low' }, keepSampling: false },
  { withTools: false, extraBody: { model: 'gpt-5' }, keepSampling: false },
])(
  'filters GPT-5.4 sampling for %j',
  async ({ withTools, reasoningEffort, extraBody, keepSampling }) => {
    let body: Record<string, unknown> = {};
    const fetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(streamWithNullUsage, {
        headers: { 'content-type': 'text/event-stream' },
      });
    });
    const client = new OpenAI({ apiKey: 'test-key', fetch });
    const model = new LLM({ client, temperature: 0.2, topP: 0.9, reasoningEffort });
    const chatCtx = new llm.ChatContext();
    chatCtx.addMessage({ role: 'user', content: 'ping' });
    const toolCtx = {
      ping: llm.tool({ description: 'Ping.', execute: async () => 'pong' }),
    };

    try {
      for await (const _chunk of model.chat({
        chatCtx,
        toolCtx: withTools ? toolCtx : undefined,
        extraKwargs: { extra_body: extraBody },
      })) {
        // Consume the reply so the request runs.
      }
    } finally {
      await model.aclose();
    }

    expect(body.model).toBe(extraBody?.model ?? 'gpt-5.4');
    expect(body.temperature).toBe(keepSampling ? 0.2 : undefined);
    expect(body.top_p).toBe(keepSampling ? 0.9 : undefined);
    if (withTools) {
      expect(body.reasoning_effort).toBeUndefined();
      expect(body.tools).toMatchObject([{ function: { name: 'ping' } }]);
    } else if (extraBody?.model === 'gpt-5') {
      expect(body.reasoning_effort).toBe('minimal');
    } else {
      expect(body.reasoning_effort).toBe(extraBody?.reasoning_effort ?? reasoningEffort ?? 'none');
    }
  },
);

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

describe('OpenAI-compatible provider helpers (Python parity)', () => {
  it.each([
    ['withSambaNova', 'api.sambanova.ai', 'DeepSeek-R1-0528', 'SAMBANOVA_API_KEY'],
    ['withCometAPI', 'api.cometapi.com', 'gpt-5-chat-latest', 'COMETAPI_API_KEY'],
    [
      'withNebius',
      'api.studio.nebius.com',
      'meta-llama/Meta-Llama-3.1-70B-Instruct',
      'NEBIUS_API_KEY',
    ],
  ] as const)(
    '%s resolves the provider host and default model',
    async (helper, host, model, env) => {
      vi.stubEnv(env, 'test-key');
      try {
        const instance = LLM[helper]({});
        try {
          expect(instance.provider).toBe(host);
          expect(instance.model).toBe(model);
        } finally {
          await instance.aclose();
        }
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.each([
    ['withSambaNova', 'SAMBANOVA_API_KEY'],
    ['withCometAPI', 'COMETAPI_API_KEY'],
    ['withNebius', 'NEBIUS_API_KEY'],
  ] as const)('%s throws without an API key', (helper, env) => {
    const saved = process.env[env];
    delete process.env[env];
    try {
      expect(() => LLM[helper]({})).toThrow(/API key is required/);
    } finally {
      if (saved !== undefined) {
        process.env[env] = saved;
      }
    }
  });
});
