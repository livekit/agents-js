// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  type BedrockRuntimeClient,
  ThrottlingException,
  ValidationException,
} from '@aws-sdk/client-bedrock-runtime';
import type {
  ConverseStreamCommand,
  ConverseStreamCommandInput,
  ConverseStreamOutput,
} from '@aws-sdk/client-bedrock-runtime';
import { APIConnectionError, APIStatusError, APITimeoutError, llm } from '@livekit/agents';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { LLM } from './llm.js';

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));

vi.mock('./log.js', () => ({ log: () => ({ warn }) }));

const APP_PROFILE = 'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile';
const CACHE_POINT = { cachePoint: { type: 'default' } };
const NO_RETRY = { maxRetry: 0, retryIntervalMs: 0, timeoutMs: 1000 };

const getWeather = llm.tool({
  description: 'Look up the weather.',
  parameters: z.object({ city: z.string() }),
  execute: async ({ city }) => city,
});

const namedToolChoice: llm.ToolChoice = { type: 'function', function: { name: 'getWeather' } };

/** A Bedrock client that records each request and replies with the given stream events. */
function fakeClient(
  respond: (
    input: ConverseStreamCommandInput,
  ) => ConverseStreamOutput[] | Promise<ConverseStreamOutput[]> = () => [],
): { client: BedrockRuntimeClient; requests: ConverseStreamCommandInput[] } {
  const requests: ConverseStreamCommandInput[] = [];
  const client = {
    send: async (command: ConverseStreamCommand) => {
      requests.push(command.input);
      const events = await respond(command.input);
      return {
        $metadata: { httpStatusCode: 200, requestId: 'req-1' },
        stream: (async function* () {
          yield* events;
        })(),
      };
    },
  } as unknown as BedrockRuntimeClient;
  return { client, requests };
}

function userChatCtx(text = 'Hello'): llm.ChatContext {
  const chatCtx = llm.ChatContext.empty();
  chatCtx.addMessage({ role: 'user', content: text });
  return chatCtx;
}

async function collect(stream: AsyncIterable<llm.ChatChunk>): Promise<llm.ChatChunk[]> {
  const chunks: llm.ChatChunk[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  return chunks;
}

/** Runs one chat turn and returns the Converse request it sent. */
async function request(
  opts: ConstructorParameters<typeof LLM>[0],
  chat: Partial<Parameters<LLM['chat']>[0]> = {},
): Promise<ConverseStreamCommandInput> {
  const { client, requests } = fakeClient();
  const bedrock = new LLM({ ...opts, client });
  await collect(bedrock.chat({ chatCtx: userChatCtx(), connOptions: NO_RETRY, ...chat }));
  return requests[0]!;
}

async function toolChoice(model: string, choice: llm.ToolChoice): Promise<unknown> {
  const input = await request({ model }, { toolCtx: { getWeather }, toolChoice: choice });
  return input.toolConfig?.toolChoice;
}

function usageEvent(usage: Record<string, number | null>): ConverseStreamOutput {
  return { metadata: { usage, metrics: { latencyMs: 1 } } } as unknown as ConverseStreamOutput;
}

async function usageFrom(usage: Record<string, number | null>): Promise<llm.CompletionUsage> {
  const { client } = fakeClient(() => [usageEvent(usage)]);
  const chunks = await collect(
    new LLM({ client }).chat({ chatCtx: userChatCtx(), connOptions: NO_RETRY }),
  );
  return chunks.at(-1)!.usage!;
}

describe('AWS Bedrock LLM', () => {
  beforeEach(() => {
    warn.mockClear();
  });

  describe('options', () => {
    it('defaults to the Nova 2 Lite global inference profile', () => {
      const { client } = fakeClient();
      const bedrock = new LLM({ client });

      expect(bedrock.model).toBe('global.amazon.nova-2-lite-v1:0');
      expect(bedrock.provider).toBe('AWS Bedrock');
      expect(bedrock.label()).toBe('aws.LLM');
    });

    it('falls back to $BEDROCK_INFERENCE_PROFILE_ARN', () => {
      const arn =
        'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.amazon.nova-pro-v1:0';
      vi.stubEnv('BEDROCK_INFERENCE_PROFILE_ARN', arn);
      try {
        expect(new LLM({ client: fakeClient().client }).model).toBe(arn);
        expect(new LLM({ client: fakeClient().client, model: 'amazon.nova-pro-v1:0' }).model).toBe(
          'amazon.nova-pro-v1:0',
        );
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('sends model, inference config and additional request fields', async () => {
      const input = await request({
        model: 'us.anthropic.claude-haiku-4-5',
        maxOutputTokens: 256,
        temperature: 0.5,
        topP: 0.9,
        additionalRequestFields: { top_k: 40 },
      });

      expect(input.modelId).toBe('us.anthropic.claude-haiku-4-5');
      expect(input.inferenceConfig).toEqual({ maxTokens: 256, temperature: 0.5, topP: 0.9 });
      expect(input.additionalModelRequestFields).toEqual({ top_k: 40 });
    });

    it('merges extraKwargs into the request', async () => {
      const input = await request({}, { extraKwargs: { requestMetadata: { team: 'voice' } } });

      expect(input.requestMetadata).toEqual({ team: 'voice' });
    });
  });

  describe('sampling parameters', () => {
    it.each([
      ['us.anthropic.claude-sonnet-4-6', {}, true],
      ['amazon.nova-2-lite-v1:0', {}, true],
      // gpt-oss accepts both, so the GPT-5.6/GPT-6 entries must not match it
      ['openai.gpt-oss-120b-1:0', {}, true],
      // these reject temperature/topP with a ValidationException
      ['us.anthropic.claude-opus-4-7', {}, false],
      ['anthropic.claude-opus-4-8', {}, false],
      ['eu.anthropic.claude-opus-4-7', {}, false],
      ['arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-sonnet-5', {}, false],
      ['us.openai.gpt-6-sol', {}, false],
      ['global.openai.gpt-6-sol', {}, false],
      ['us.openai.gpt-5.6-sol', {}, false],
      [
        'arn:aws:bedrock:us-east-1:123456789012:inference-profile/global.openai.gpt-6-luna',
        {},
        false,
      ],
      // an application profile hides its model, so it is never guessed from the name
      [`${APP_PROFILE}/my-agent-llm`, {}, true],
      [`${APP_PROFILE}/claude-opus-4-7-prod`, {}, true],
      [`${APP_PROFILE}/my-agent-llm`, { supportsSamplingParams: false }, false],
      ['us.anthropic.claude-opus-4-7', { supportsSamplingParams: true }, true],
    ])('for %s %o are sent: %s', async (model, overrides, sent) => {
      const input = await request({ model, temperature: 0.5, topP: 0.9, ...overrides });

      expect(input.inferenceConfig).toEqual(sent ? { temperature: 0.5, topP: 0.9 } : {});
    });

    it('logs the warning once', async () => {
      const { client } = fakeClient();
      const bedrock = new LLM({ client, model: 'us.anthropic.claude-opus-4-8', temperature: 0.5 });

      for (let i = 0; i < 3; i++) {
        await collect(bedrock.chat({ chatCtx: userChatCtx(), connOptions: NO_RETRY }));
      }

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        { model: 'us.anthropic.claude-opus-4-8' },
        expect.stringContaining('does not support'),
      );
    });
  });

  describe('tools', () => {
    it('sends function tool specs', async () => {
      const input = await request({}, { toolCtx: { getWeather } });

      expect(input.toolConfig?.tools).toEqual([
        {
          toolSpec: {
            name: 'getWeather',
            description: 'Look up the weather.',
            inputSchema: { json: expect.objectContaining({ type: 'object' }) },
          },
        },
      ]);
      expect(input.toolConfig?.toolChoice).toBeUndefined();
    });

    it('maps tool choices', async () => {
      const model = 'us.anthropic.claude-sonnet-4-6';

      expect(await toolChoice(model, 'auto')).toEqual({ auto: {} });
      expect(await toolChoice(model, 'required')).toEqual({ any: {} });
      expect(await toolChoice(model, namedToolChoice)).toEqual({ tool: { name: 'getWeather' } });
    });

    it.each([
      'us.anthropic.claude-opus-5-5',
      'global.anthropic.claude-opus-5-5',
      'anthropic.claude-opus-5-5',
      'us.anthropic.claude-sonnet-5-5',
      'global.anthropic.claude-sonnet-5-5',
      'us.anthropic.claude-fable-5-1',
    ])('sends forced tool choice as auto for %s', async (model) => {
      expect(await toolChoice(model, 'required')).toEqual({ auto: {} });
      expect(await toolChoice(model, namedToolChoice)).toEqual({ auto: {} });
    });

    it.each([
      // "claude-fable-5" must not match "-5-1"
      'us.anthropic.claude-opus-5',
      'us.anthropic.claude-sonnet-5',
      'us.anthropic.claude-fable-5',
      'us.anthropic.claude-sonnet-4-6',
    ])('keeps forced tool choice for %s', async (model) => {
      expect(await toolChoice(model, 'required')).toEqual({ any: {} });
      expect(await toolChoice(model, namedToolChoice)).toEqual({ tool: { name: 'getWeather' } });
    });

    it('logs the forced tool choice warning once', async () => {
      const { client, requests } = fakeClient();
      const bedrock = new LLM({ client, model: 'us.anthropic.claude-opus-5-5' });

      for (let i = 0; i < 3; i++) {
        await collect(
          bedrock.chat({
            chatCtx: userChatCtx(),
            toolCtx: { getWeather },
            toolChoice: 'required',
            connOptions: NO_RETRY,
          }),
        );
      }

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        { model: 'us.anthropic.claude-opus-5-5' },
        expect.stringContaining('forced tool_choice'),
      );
      expect(requests.map((input) => input.toolConfig?.toolChoice)).toEqual([
        { auto: {} },
        { auto: {} },
        { auto: {} },
      ]);
    });

    it('drops tools and tool history when tool choice is none', async () => {
      const chatCtx = userChatCtx("What's the weather in Paris?");
      chatCtx.insert([
        llm.FunctionCall.create({ callId: 'c1', name: 'getWeather', args: '{"city":"Paris"}' }),
        llm.FunctionCallOutput.create({
          callId: 'c1',
          name: 'getWeather',
          output: 'sunny',
          isError: false,
        }),
      ]);

      const input = await request({}, { chatCtx, toolCtx: { getWeather }, toolChoice: 'none' });

      expect(input.toolConfig).toBeUndefined();
      expect(input.messages).toEqual([
        { role: 'user', content: [{ text: "What's the weather in Paris?" }] },
      ]);
    });
  });

  describe('tool result status', () => {
    /** Sends a failed tool result through a model and returns the toolResult block Bedrock gets. */
    async function failedToolResult(
      model: string,
      overrides: { supportsToolResultStatus?: boolean } = {},
    ): Promise<Record<string, unknown>> {
      const chatCtx = userChatCtx('Book a slot.');
      chatCtx.insert([
        llm.FunctionCall.create({ callId: 'c1', name: 'bookSlot', args: '{}' }),
        llm.FunctionCallOutput.create({
          callId: 'c1',
          name: 'bookSlot',
          output: 'That slot is no longer available.',
          isError: true,
        }),
      ]);

      const input = await request({ model, ...overrides }, { chatCtx, toolCtx: { getWeather } });
      const toolResultMessage = input.messages!.at(-1) as unknown as {
        content: { toolResult: Record<string, unknown> }[];
      };
      return toolResultMessage.content[0]!.toolResult;
    }

    it.each([
      'us.amazon.nova-2-lite-v1:0',
      'us.anthropic.claude-sonnet-4-6',
      'us.anthropic.claude-haiku-4-5',
      'us.anthropic.claude-3-5-sonnet-20241022-v2:0',
      'us.anthropic.claude-3-haiku-20240307-v1:0',
    ])('marks a failed tool result as error for %s', async (model) => {
      const toolResult = await failedToolResult(model);

      expect(toolResult.status).toBe('error');
      expect(toolResult.content).toEqual([{ text: 'That slot is no longer available.' }]);
    });

    it('marks a successful tool result as success', async () => {
      const chatCtx = userChatCtx('Book a slot.');
      chatCtx.insert([
        llm.FunctionCall.create({ callId: 'c1', name: 'bookSlot', args: '{}' }),
        llm.FunctionCallOutput.create({
          callId: 'c1',
          name: 'bookSlot',
          output: 'Booked',
          isError: false,
        }),
      ]);

      const input = await request(
        { model: 'us.anthropic.claude-sonnet-4-6' },
        { chatCtx, toolCtx: { getWeather } },
      );
      const toolResultMessage = input.messages!.at(-1) as unknown as {
        content: { toolResult: Record<string, unknown> }[];
      };

      expect(toolResultMessage.content[0]!.toolResult.status).toBe('success');
    });

    it.each(['us.openai.gpt-6-sol', 'us.anthropic.claude-sonnet-5', 'openai.gpt-oss-120b-1:0'])(
      'omits the status for %s',
      async (model) => {
        const toolResult = await failedToolResult(model);

        expect(toolResult).not.toHaveProperty('status');
        expect(toolResult.content).toEqual([{ text: 'That slot is no longer available.' }]);
      },
    );

    it('never guesses for an application inference profile, but accepts an override', async () => {
      const profile = `${APP_PROFILE}/my-profile`;

      const detected = await failedToolResult(profile);
      expect(detected).not.toHaveProperty('status');

      const enabled = await failedToolResult(profile, { supportsToolResultStatus: true });
      expect(enabled.status).toBe('error');

      const disabled = await failedToolResult('us.amazon.nova-2-lite-v1:0', {
        supportsToolResultStatus: false,
      });
      expect(disabled).not.toHaveProperty('status');
    });
  });

  describe('prompt caching', () => {
    function systemChatCtx(): llm.ChatContext {
      const chatCtx = llm.ChatContext.empty();
      chatCtx.addMessage({ role: 'system', content: 'You are a helpful assistant.' });
      chatCtx.addMessage({ role: 'user', content: "What's the weather in Paris?" });
      return chatCtx;
    }

    it('adds no cache points by default', async () => {
      const input = await request(
        { model: 'us.anthropic.claude-haiku-4-5' },
        { chatCtx: systemChatCtx(), toolCtx: { getWeather } },
      );

      expect(input.system).toEqual([{ text: 'You are a helpful assistant.' }]);
      expect(input.toolConfig?.tools).toHaveLength(1);
      expect(input.messages).toEqual([
        { role: 'user', content: [{ text: "What's the weather in Paris?" }] },
      ]);
    });

    it('caches the system prompt, tools and messages', async () => {
      const input = await request(
        {
          model: 'us.anthropic.claude-haiku-4-5',
          cacheSystem: true,
          cacheTools: true,
          cacheMessages: true,
        },
        { chatCtx: systemChatCtx(), toolCtx: { getWeather } },
      );

      expect(input.system).toEqual([{ text: 'You are a helpful assistant.' }, CACHE_POINT]);
      expect(input.toolConfig?.tools?.at(-1)).toEqual(CACHE_POINT);
      expect(input.messages).toEqual([
        { role: 'user', content: [{ text: "What's the weather in Paris?" }, CACHE_POINT] },
      ]);
    });
  });

  describe('streaming', () => {
    it('emits text deltas and tool calls', async () => {
      const { client } = fakeClient(() => [
        { messageStart: { role: 'assistant' } },
        { contentBlockDelta: { contentBlockIndex: 0, delta: { text: 'Let me check. ' } } },
        { contentBlockStop: { contentBlockIndex: 0 } },
        {
          contentBlockStart: {
            contentBlockIndex: 1,
            start: { toolUse: { toolUseId: 'call-1', name: 'getWeather' } },
          },
        },
        { contentBlockDelta: { contentBlockIndex: 1, delta: { toolUse: { input: '{"city":' } } } },
        { contentBlockDelta: { contentBlockIndex: 1, delta: { toolUse: { input: '"Paris"}' } } } },
        { contentBlockStop: { contentBlockIndex: 1 } },
        { messageStop: { stopReason: 'tool_use' } },
      ]);
      const bedrock = new LLM({ client });

      const chunks = await collect(
        bedrock.chat({ chatCtx: userChatCtx(), toolCtx: { getWeather }, connOptions: NO_RETRY }),
      );

      expect(chunks.map((chunk) => chunk.id)).toEqual(['req-1', 'req-1']);
      expect(chunks[0]!.delta).toEqual({ role: 'assistant', content: 'Let me check. ' });
      const toolCall = chunks[1]!.delta!.toolCalls![0]!;
      expect(toolCall.callId).toBe('call-1');
      expect(toolCall.name).toBe('getWeather');
      expect(toolCall.args).toBe('{"city":"Paris"}');
    });

    it('skips reasoning deltas without a warning', async () => {
      const { client } = fakeClient(() => [
        {
          contentBlockDelta: {
            contentBlockIndex: 0,
            delta: { reasoningContent: { redactedContent: new Uint8Array([1]) } },
          },
        },
        {
          contentBlockDelta: { contentBlockIndex: 0, delta: { reasoningContent: { text: 'hmm' } } },
        },
        {
          contentBlockDelta: {
            contentBlockIndex: 0,
            delta: { reasoningContent: { signature: 'sig' } },
          },
        },
      ]);

      const chunks = await collect(
        new LLM({ client }).chat({ chatCtx: userChatCtx(), connOptions: NO_RETRY }),
      );

      expect(chunks).toEqual([]);
      expect(warn).not.toHaveBeenCalled();
    });
  });

  describe('reasoning', () => {
    const REDACTED = new Uint8Array([1, 2, 3, 4]);

    function reasoningDelta(
      contentBlockIndex: number,
      reasoningContent: Record<string, unknown>,
    ): ConverseStreamOutput {
      return {
        contentBlockDelta: { contentBlockIndex, delta: { reasoningContent } },
      } as unknown as ConverseStreamOutput;
    }

    const stop = (contentBlockIndex: number): ConverseStreamOutput => ({
      contentBlockStop: { contentBlockIndex },
    });

    function toolUseEvents(
      contentBlockIndex: number,
      toolUseId = 'call-1',
    ): ConverseStreamOutput[] {
      return [
        {
          contentBlockStart: {
            contentBlockIndex,
            start: { toolUse: { toolUseId, name: 'getWeather' } },
          },
        },
        {
          contentBlockDelta: {
            contentBlockIndex,
            delta: { toolUse: { input: '{"city":"Paris"}' } },
          },
        },
        stop(contentBlockIndex),
      ];
    }

    /** A signed reasoning block, a redacted one, some text, and a tool call. */
    const signedTurn: ConverseStreamOutput[] = [
      reasoningDelta(0, { text: 'Let me ' }),
      reasoningDelta(0, { text: 'think.' }),
      reasoningDelta(0, { signature: 'sig-1' }),
      stop(0),
      // the encrypted block arrives in fragments that must be joined in order
      reasoningDelta(1, { redactedContent: REDACTED.slice(0, 2) }),
      reasoningDelta(1, { redactedContent: REDACTED.slice(2) }),
      stop(1),
      { contentBlockDelta: { contentBlockIndex: 2, delta: { text: 'Checking.' } } },
      stop(2),
      ...toolUseEvents(3),
    ];

    const storedReasoning = [
      { reasoningText: { text: 'Let me think.', signature: 'sig-1' }, leading: true },
      { redactedContent: Buffer.from(REDACTED).toString('base64'), leading: true },
    ];

    it('keeps signed reasoning on the tool call, in order, and out of the output', async () => {
      const { client } = fakeClient(() => signedTurn);

      const chunks = await collect(
        new LLM({ client }).chat({
          chatCtx: userChatCtx(),
          toolCtx: { getWeather },
          connOptions: NO_RETRY,
        }),
      );

      const toolCall = chunks.flatMap((chunk) => chunk.delta?.toolCalls ?? [])[0]!;
      expect(toolCall.extra).toEqual({ aws: { reasoning: storedReasoning } });
      expect(chunks.map((chunk) => chunk.delta?.content).filter(Boolean)).toEqual(['Checking.']);
    });

    it('stores reasoning on a tool-only turn', async () => {
      const { client } = fakeClient(() => [
        reasoningDelta(0, { text: 'Weather.' }),
        reasoningDelta(0, { signature: 'sig-1' }),
        stop(0),
        ...toolUseEvents(1),
      ]);

      const chunks = await collect(
        new LLM({ client }).chat({
          chatCtx: userChatCtx(),
          toolCtx: { getWeather },
          connOptions: NO_RETRY,
        }),
      );

      expect(chunks.flatMap((chunk) => chunk.delta?.toolCalls ?? [])[0]!.extra).toEqual({
        aws: {
          reasoning: [{ reasoningText: { text: 'Weather.', signature: 'sig-1' }, leading: true }],
        },
      });
    });

    it('marks reasoning that came between two tool calls as not leading', async () => {
      const { client } = fakeClient(() => [
        ...toolUseEvents(0),
        reasoningDelta(1, { text: 'Next.' }),
        reasoningDelta(1, { signature: 'sig-2' }),
        stop(1),
        ...toolUseEvents(2, 'call-2'),
      ]);

      const chunks = await collect(
        new LLM({ client }).chat({
          chatCtx: userChatCtx(),
          toolCtx: { getWeather },
          connOptions: NO_RETRY,
        }),
      );

      const [first, second] = chunks.flatMap((chunk) => chunk.delta?.toolCalls ?? []);
      expect(first!.extra).toEqual({});
      expect(second!.extra).toEqual({
        aws: {
          reasoning: [{ reasoningText: { text: 'Next.', signature: 'sig-2' }, leading: false }],
        },
      });
    });

    it('marks reasoning that came after text as not leading', async () => {
      const { client } = fakeClient(() => [
        { contentBlockDelta: { contentBlockIndex: 0, delta: { text: 'Checking.' } } },
        stop(0),
        reasoningDelta(1, { text: 'Hmm.' }),
        reasoningDelta(1, { signature: 'sig-1' }),
        stop(1),
        ...toolUseEvents(2),
      ]);

      const chunks = await collect(
        new LLM({ client }).chat({
          chatCtx: userChatCtx(),
          toolCtx: { getWeather },
          connOptions: NO_RETRY,
        }),
      );

      expect(chunks.flatMap((chunk) => chunk.delta?.toolCalls ?? [])[0]!.extra).toEqual({
        aws: {
          reasoning: [{ reasoningText: { text: 'Hmm.', signature: 'sig-1' }, leading: false }],
        },
      });
    });

    it('drops unsigned reasoning, which models without replay stream as plain text', async () => {
      const { client } = fakeClient(() => [
        reasoningDelta(0, { text: 'unsigned thoughts' }),
        stop(0),
        ...toolUseEvents(1),
      ]);

      const chunks = await collect(
        new LLM({ client }).chat({
          chatCtx: userChatCtx(),
          toolCtx: { getWeather },
          connOptions: NO_RETRY,
        }),
      );

      expect(chunks.flatMap((chunk) => chunk.delta?.toolCalls ?? [])[0]!.extra).toEqual({});
    });

    it('sends the reasoning back unchanged in the tool follow-up', async () => {
      let turn = 0;
      const { client, requests } = fakeClient(() => (turn++ === 0 ? signedTurn : []));
      const bedrock = new LLM({ client });
      const toolCtx = { getWeather };

      const chatCtx = userChatCtx("What's the weather in Paris?");
      const first = await collect(bedrock.chat({ chatCtx, toolCtx, connOptions: NO_RETRY }));
      const toolCall = first.flatMap((chunk) => chunk.delta?.toolCalls ?? [])[0]!;
      chatCtx.insert([
        toolCall,
        llm.FunctionCallOutput.create({
          callId: toolCall.callId,
          name: toolCall.name,
          output: 'sunny',
          isError: false,
        }),
      ]);
      await collect(bedrock.chat({ chatCtx, toolCtx, connOptions: NO_RETRY }));

      expect(requests).toHaveLength(2);
      expect(requests[1]!.messages![1]).toEqual({
        role: 'assistant',
        content: [
          {
            reasoningContent: { reasoningText: { text: 'Let me think.', signature: 'sig-1' } },
          },
          { reasoningContent: { redactedContent: Buffer.from(REDACTED) } },
          { toolUse: { toolUseId: 'call-1', name: 'getWeather', input: { city: 'Paris' } } },
        ],
      });
    });

    it('keeps reasoning between two tool calls in place in the follow-up', async () => {
      // tool A, a signed reasoning block, tool B: the replay must keep that order
      let turn = 0;
      const { client, requests } = fakeClient(() =>
        turn++ === 0
          ? [
              ...toolUseEvents(0),
              reasoningDelta(1, { text: 'Next.' }),
              reasoningDelta(1, { signature: 'sig-2' }),
              stop(1),
              ...toolUseEvents(2, 'call-2'),
            ]
          : [],
      );
      const bedrock = new LLM({ client });
      const toolCtx = { getWeather };
      const chatCtx = userChatCtx('Weather in two cities?');

      const first = await collect(bedrock.chat({ chatCtx, toolCtx, connOptions: NO_RETRY }));
      // the voice pipeline gives the calls of one reply a shared id prefix, so they are one group
      const calls = first
        .flatMap((chunk) => chunk.delta?.toolCalls ?? [])
        .map((call, i) =>
          llm.FunctionCall.create({
            id: `turn/fnc_${i}`,
            callId: call.callId,
            name: call.name,
            args: call.args,
            extra: call.extra,
          }),
        );
      chatCtx.insert([
        ...calls,
        ...calls.map((call) =>
          llm.FunctionCallOutput.create({
            callId: call.callId,
            name: call.name,
            output: 'sunny',
            isError: false,
          }),
        ),
      ]);
      await collect(bedrock.chat({ chatCtx, toolCtx, connOptions: NO_RETRY }));

      expect(requests[1]!.messages![1]).toEqual({
        role: 'assistant',
        content: [
          { toolUse: { toolUseId: 'call-1', name: 'getWeather', input: { city: 'Paris' } } },
          { reasoningContent: { reasoningText: { text: 'Next.', signature: 'sig-2' } } },
          { toolUse: { toolUseId: 'call-2', name: 'getWeather', input: { city: 'Paris' } } },
        ],
      });
    });
  });

  describe('usage', () => {
    it('includes cache reads in promptTokens', async () => {
      // 2000 of the 2100 billed input tokens came from the cache
      const usage = await usageFrom({
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 2150,
        cacheReadInputTokens: 2000,
      });

      expect(usage.promptTokens).toBe(2100);
      expect(usage.promptCachedTokens).toBe(2000);
    });

    it('includes cache writes in promptTokens', async () => {
      const usage = await usageFrom({
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 1650,
        cacheWriteInputTokens: 1500,
      });

      expect(usage.promptTokens).toBe(1600);
      expect(usage.cacheCreationTokens).toBe(1500);
    });

    it('reports totalTokens as promptTokens plus completionTokens', async () => {
      const usage = await usageFrom({
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 999999, // deliberately inconsistent upstream value
        cacheReadInputTokens: 300,
        cacheWriteInputTokens: 200,
      });

      expect(usage.promptTokens).toBe(600);
      expect(usage.totalTokens).toBe(650);
    });

    it('leaves uncached usage unchanged', async () => {
      const usage = await usageFrom({ inputTokens: 100, outputTokens: 50, totalTokens: 150 });

      expect(usage).toEqual({
        completionTokens: 50,
        promptTokens: 100,
        promptCachedTokens: 0,
        cacheCreationTokens: 0,
        totalTokens: 150,
      });
    });

    it('treats null cache fields as zero', async () => {
      const usage = await usageFrom({
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150,
        cacheReadInputTokens: null,
        cacheWriteInputTokens: null,
      });

      expect(usage.promptTokens).toBe(100);
      expect(usage.totalTokens).toBe(150);
    });
  });

  describe('errors', () => {
    /** Runs one turn against `client` and returns the errors it emitted, in order. */
    async function errorsFrom(
      client: BedrockRuntimeClient,
      model?: string,
    ): Promise<{ error: Error; recoverable: boolean }[]> {
      const bedrock = new LLM({ client, model });
      const errors: { error: Error; recoverable: boolean }[] = [];
      bedrock.on('error', ({ error, recoverable }) => errors.push({ error, recoverable }));
      await collect(
        bedrock.chat({
          chatCtx: userChatCtx(),
          connOptions: { maxRetry: 3, retryIntervalMs: 0, timeoutMs: 1000 },
        }),
      );
      return errors;
    }

    it.each([
      ['ValidationException', 400, 1],
      ['ThrottlingException', 429, 4],
      ['InternalServerException', 500, 4],
    ])('%s (%i) is attempted %i time(s)', async (name, statusCode, attempts) => {
      // a 400 fails the same way on every retry; throttling and 5xx are still retried
      let calls = 0;
      const client = {
        send: async () => {
          calls += 1;
          throw Object.assign(
            new ValidationException({
              message: name,
              $metadata: { httpStatusCode: statusCode, requestId: 'req-err' },
            }),
            { name },
          );
        },
      } as unknown as BedrockRuntimeClient;

      const errors = await errorsFrom(client, 'us.openai.gpt-6-sol');

      expect(calls).toBe(attempts);
      expect(errors).toHaveLength(attempts);
      expect(errors.at(-1)!.recoverable).toBe(false);
      const first = errors[0]!.error as APIStatusError;
      expect(first).toBeInstanceOf(APIStatusError);
      expect(first.statusCode).toBe(statusCode);
      expect(first.requestId).toBe('req-err');
    });

    it('does not retry an error raised after output was emitted', async () => {
      let calls = 0;
      const client = {
        send: async () => {
          calls += 1;
          return {
            $metadata: { requestId: 'req-1' },
            stream: (async function* (): AsyncGenerator<ConverseStreamOutput> {
              yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: 'Hi' } } };
              throw new ThrottlingException({ message: 'slow down', $metadata: {} });
            })(),
          };
        },
      } as unknown as BedrockRuntimeClient;

      const errors = await errorsFrom(client);

      expect(calls).toBe(1);
      expect(errors).toHaveLength(1);
      expect(errors[0]!.error).toBeInstanceOf(APIConnectionError);
      expect((errors[0]!.error as APIConnectionError).retryable).toBe(false);
    });

    it('maps a request that never opens a stream to a timeout', async () => {
      const client = {
        send: (_command: ConverseStreamCommand, { abortSignal }: { abortSignal: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            abortSignal.addEventListener('abort', () => reject(new Error('aborted')));
          }),
      } as unknown as BedrockRuntimeClient;
      const bedrock = new LLM({ client });
      const errors: Error[] = [];
      bedrock.on('error', ({ error }) => errors.push(error));

      await collect(
        bedrock.chat({
          chatCtx: userChatCtx(),
          connOptions: { maxRetry: 0, retryIntervalMs: 0, timeoutMs: 10 },
        }),
      );

      expect(errors).toHaveLength(1);
      expect(errors[0]).toBeInstanceOf(APITimeoutError);
    });
  });
});
