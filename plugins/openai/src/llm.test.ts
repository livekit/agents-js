// SPDX-FileCopyrightText: 2024 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { llm } from '@livekit/agents';
import { llmStrict, llm as testLLM } from '@livekit/agents-plugins-test';
import OpenAI from 'openai';
import { describe, expect, it, vi } from 'vitest';
import { LLM } from './llm.js';

// Some OpenAI-compatible proxies send a final chunk whose usage object is present but has null
// numeric fields. The SDK builds its usage model leniently, so those nulls reach our usage
// construction. See livekit/agents#6595.
const streamWithNullUsage = `data: {"id":"chatcmpl-test","choices":[{"delta":{"content":"ok","role":"assistant"},"finish_reason":null,"index":0}],"created":0,"model":"m","object":"chat.completion.chunk"}

data: {"id":"chatcmpl-test","choices":[{"delta":{},"finish_reason":"stop","index":0}],"created":0,"model":"m","object":"chat.completion.chunk"}

data: {"id":"chatcmpl-test","choices":[],"created":0,"model":"m","object":"chat.completion.chunk","usage":{"completion_tokens":null,"prompt_tokens":7,"total_tokens":null}}

data: [DONE]

`;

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
