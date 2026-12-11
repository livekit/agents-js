// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { llm } from '@livekit/agents';
import { describe, expect, it } from 'vitest';
import { AnthropicLLM, type AnthropicLLMOptions, LLM, type LLMOptions } from './llm.js';

const url = 'https://example.org/image.png';
const imageContext = () => {
  const ctx = new llm.ChatContext();
  ctx.addMessage({
    role: 'user',
    content: [
      'first',
      llm.createImageContent({ image: url }),
      'next',
      llm.createImageContent({ image: 'data:image/png;base64,cG5n', inferenceDetail: 'high' }),
    ],
  });
  return ctx;
};

const addResults = (ctx: llm.ChatContext, calls: llm.FunctionCall[], ids = ['c1']) => {
  expect(calls.map((call) => call.callId)).toEqual(ids);
  ctx.items.push(
    ...calls,
    ...calls.map((call) =>
      llm.FunctionCallOutput.create({
        callId: call.callId,
        name: call.name,
        output: '42',
        isError: false,
      }),
    ),
  );
};

describe('MiniMax M4 compatibility', () => {
  it('adapts OpenAI image detail and returns streamed reasoning with its tool call', async () => {
    const requests: Record<string, unknown>[] = [];
    const client = {
      baseURL: 'https://unused.invalid',
      chat: {
        completions: {
          create: async (request: Record<string, unknown>) => {
            requests.push(request);
            return (async function* () {
              const deltas = [
                { reasoning_content: 'part ' },
                { reasoning_content: 'two' },
                {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'c1',
                      type: 'function',
                      function: { name: 'lookup', arguments: '{}' },
                    },
                  ],
                },
              ];
              for (const delta of deltas)
                yield { id: 'test', choices: [{ index: 0, delta, finish_reason: null }] };
              yield { id: 'test', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] };
            })();
          },
        },
      },
    } as unknown as NonNullable<LLMOptions['client']>;
    const model = new LLM({ client, model: 'MiniMax-M4' });
    const ctx = imageContext();
    const { text, toolCalls } = await model.chat({ chatCtx: ctx }).collect();
    expect(text).toBe('');
    expect(requests[0]?.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'first' },
          { type: 'image_url', image_url: { url } },
          { type: 'text', text: 'next' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,cG5n', detail: 'high' } },
        ],
      },
    ]);
    addResults(ctx, toolCalls);
    await model.chat({ chatCtx: ctx }).collect();
    expect(requests[1]?.messages).toContainEqual(
      expect.objectContaining({
        role: 'assistant',
        reasoning_content: 'part two',
        tool_calls: [expect.objectContaining({ id: 'c1' })],
      }),
    );
    await new LLM({ client, model: 'MiniMax-M3' }).chat({ chatCtx: ctx }).collect();
    expect(JSON.stringify(requests[2]?.messages)).not.toContain('part two');
  });

  it.each(['saved', 'out of order', 'trimmed', 'unheard', 'standalone'])(
    'replays Messages blocks with %s tool history',
    async (mode) => {
      const tail = mode === 'trimmed' ? ' Back soon.  ' : ' Back soon.';
      const requests: Record<string, unknown>[] = [];
      const client = {
        baseURL: 'https://unused.invalid',
        messages: {
          create: async (request: Record<string, unknown>) => {
            requests.push(request);
            return (async function* () {
              yield {
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'thinking', thinking: '' },
              };
              yield {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'thinking_delta', thinking: 'sample' },
              };
              yield {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'signature_delta', signature: 'opaque' },
              };
              yield { type: 'content_block_stop', index: 0 };
              yield {
                type: 'content_block_start',
                index: 2,
                content_block: { type: 'text', text: '' },
              };
              yield {
                type: 'content_block_delta',
                index: 2,
                delta: { type: 'text_delta', text: 'Checking.' },
              };
              yield { type: 'content_block_stop', index: 2 };
              yield {
                type: 'content_block_start',
                index: 3,
                content_block: { type: 'redacted_thinking', data: 'sealed' },
              };
              yield { type: 'content_block_stop', index: 3 };
              yield {
                type: 'content_block_start',
                index: 1,
                content_block: { type: 'tool_use', id: 'c1', name: 'lookup', input: {} },
              };
              yield {
                type: 'content_block_delta',
                index: 1,
                delta: { type: 'input_json_delta', partial_json: '{}' },
              };
              yield { type: 'content_block_stop', index: 1 };
              yield {
                type: 'content_block_start',
                index: 5,
                content_block: { type: 'text', text: '' },
              };
              yield {
                type: 'content_block_delta',
                index: 5,
                delta: { type: 'text_delta', text: ' One more.' },
              };
              yield { type: 'content_block_stop', index: 5 };
              yield {
                type: 'content_block_start',
                index: 6,
                content_block: { type: 'tool_use', id: 'c2', name: 'lookup', input: {} },
              };
              yield {
                type: 'content_block_delta',
                index: 6,
                delta: { type: 'input_json_delta', partial_json: '{}' },
              };
              yield { type: 'content_block_stop', index: 6 };

              yield {
                type: 'content_block_start',
                index: 4,
                content_block: { type: 'text', text: '' },
              };
              yield {
                type: 'content_block_delta',
                index: 4,
                delta: { type: 'text_delta', text: tail },
              };
              yield { type: 'content_block_stop', index: 4 };
            })();
          },
        },
      } as unknown as NonNullable<AnthropicLLMOptions['client']>;
      const model = new AnthropicLLM({ client, model: 'MiniMax-M4' });
      const ctx = imageContext();
      const { text, toolCalls } = await model.chat({ chatCtx: ctx }).collect();
      expect(text).toBe('Checking. One more. Back soon.');
      expect(requests[0]?.messages).toEqual([
        {
          role: 'user',
          content: [
            { type: 'text', text: 'first' },
            { type: 'image', source: { type: 'url', url } },
            { type: 'text', text: 'next' },
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/png', data: 'cG5n', detail: 'high' },
            },
          ],
        },
      ]);
      // Generation creates /fnc_ IDs under a shared speech message ID before the voice
      // pipeline commits calls in completion order. Standalone chat keeps the original IDs.
      const isVoice = mode === 'unheard' || mode === 'out of order';
      const calls = isVoice
        ? toolCalls.map((call, index) =>
            llm.FunctionCall.create({
              id: 'speech-turn/fnc_' + index,
              callId: call.callId,
              args: call.args,
              name: call.name,
              createdAt: 1,
              extra: call.extra,
            }),
          )
        : toolCalls;
      const saved =
        mode === 'unheard' || mode === 'standalone'
          ? undefined
          : ctx.addMessage({
              id: isVoice ? 'speech-turn' : undefined,
              role: 'assistant',
              content: text,
            });
      if (mode === 'out of order') {
        addResults(ctx, calls.reverse(), ['c2', 'c1']);
      } else {
        addResults(ctx, calls, ['c1', 'c2']);
      }
      await model.chat({ chatCtx: ctx }).collect();
      expect(requests[1]?.messages).toContainEqual({
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'sample', signature: 'opaque' },
          ...(mode === 'unheard' ? [] : [{ type: 'text', text: 'Checking.' }]),
          { type: 'redacted_thinking', data: 'sealed' },
          { type: 'tool_use', id: 'c1', name: 'lookup', input: {} },
          ...(mode === 'unheard' ? [] : [{ type: 'text', text: ' One more.' }]),
          { type: 'tool_use', id: 'c2', name: 'lookup', input: {} },
          ...(mode === 'unheard' ? [] : [{ type: 'text', text: tail }]),
        ],
      });
      await new AnthropicLLM({ client, model: 'MiniMax-M3' }).chat({ chatCtx: ctx }).collect();
      expect(JSON.stringify(requests[2]?.messages)).not.toContain('opaque');
      if (!saved) return;
      saved.content = ['Edited transcript.'];
      await model.chat({ chatCtx: ctx }).collect();
      const edited = JSON.stringify(requests[3]?.messages);
      expect(edited).toContain('Edited transcript.');
      expect(edited).not.toContain('Back soon.');
      expect(edited).toContain('opaque');
    },
  );

  it('rejects forced Messages tools before making a request and accepts automatic selection', async () => {
    const requests: Record<string, unknown>[] = [];
    const client = {
      baseURL: 'https://unused.invalid',
      messages: {
        create: async (request: Record<string, unknown>) => {
          requests.push(request);
          return (async function* (): AsyncGenerator<never> {})();
        },
      },
    } as unknown as NonNullable<AnthropicLLMOptions['client']>;
    const model = new AnthropicLLM({ client, model: 'MiniMax-M4', toolChoice: 'required' });
    const chatCtx = new llm.ChatContext();
    expect(() => model.chat({ chatCtx })).toThrow(/automatic/);
    expect(() =>
      model.chat({ chatCtx, toolChoice: { type: 'function', function: { name: 'lookup' } } }),
    ).toThrow(/automatic/);
    expect(() =>
      model.chat({ chatCtx, toolChoice: 'auto', extraKwargs: { tool_choice: { type: 'any' } } }),
    ).toThrow(/automatic/);
    expect(requests).toHaveLength(0);
    const toolCtx = {
      lookup: llm.tool({ description: 'Look up a value', execute: async () => 42 }),
    };
    await model.chat({ chatCtx, toolCtx, toolChoice: 'auto' }).collect();
    expect(requests[0]?.tool_choice).toMatchObject({ type: 'auto' });
    expect(requests[0]?.tools).toHaveLength(1);
    await model
      .chat({
        chatCtx,
        toolCtx,
        toolChoice: 'none',
        extraKwargs: { tool_choice: { type: 'auto' } },
      })
      .collect();
    expect(requests[1]?.tools).toBeUndefined();
    expect(requests[1]?.tool_choice).toBeUndefined();
  });
});
