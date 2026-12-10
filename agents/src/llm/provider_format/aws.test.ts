// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { initializeLogger } from '../../log.js';
import {
  ChatContext,
  FunctionCall,
  FunctionCallOutput,
  Instructions,
  createAudioContent,
  createImageContent,
} from '../chat_context.js';
import { toChatCtx } from './aws.js';

type Block = Record<string, unknown>;
type Message = { role: string; content: Block[] };

const CACHE_POINT = { cachePoint: { type: 'default' } };
const IMAGE_BYTES = Buffer.from('fake image bytes');

function cachePoints(messages: Record<string, unknown>[]): Array<[number, number]> {
  const points: Array<[number, number]> = [];
  (messages as Message[]).forEach((message, mi) => {
    message.content.forEach((block, bi) => {
      if (JSON.stringify(block) === JSON.stringify(CACHE_POINT)) points.push([mi, bi]);
    });
  });
  return points;
}

function ctxWithPerTurnInstructions(): { chatCtx: ChatContext; instructions: string } {
  // the shape generateReply({ instructions }) produces: a trailing system message
  const instructions = 'Ask the caller for the year they were born.';
  const chatCtx = ChatContext.empty();
  chatCtx.addMessage({ role: 'system', content: 'You are a helpful assistant.' });
  chatCtx.addMessage({ role: 'assistant', content: 'Hello! How can I help you?' });
  chatCtx.addMessage({ role: 'user', content: "I'd like to refill my prescription." });
  chatCtx.addMessage({ role: 'system', content: instructions });
  return { chatCtx, instructions };
}

describe('AWS Provider Format - toChatCtx', () => {
  initializeLogger({ level: 'silent', pretty: false });

  it('extracts system messages and merges same-role turns', async () => {
    const chatCtx = ChatContext.empty();
    chatCtx.addMessage({ role: 'system', content: 'You are a helpful assistant.' });
    chatCtx.addMessage({ role: 'user', content: 'Hello' });
    chatCtx.addMessage({ role: 'user', content: 'Are you there?' });
    chatCtx.addMessage({ role: 'assistant', content: 'Hi there!' });

    const [messages, extra] = await toChatCtx(chatCtx);

    expect(extra.systemMessages).toEqual(['You are a helpful assistant.']);
    expect(messages).toEqual([
      { role: 'user', content: [{ text: 'Hello' }, { text: 'Are you there?' }] },
      { role: 'assistant', content: [{ text: 'Hi there!' }] },
    ]);
  });

  it('returns null system messages when there are none', async () => {
    const chatCtx = ChatContext.empty();
    chatCtx.addMessage({ role: 'user', content: 'Hello' });

    const [, extra] = await toChatCtx(chatCtx);

    expect(extra.systemMessages).toBeNull();
  });

  it('starts the conversation with a user turn', async () => {
    const chatCtx = ChatContext.empty();
    chatCtx.addMessage({ role: 'assistant', content: 'Hello!' });

    const [withDummy] = await toChatCtx(chatCtx);
    const [withoutDummy] = await toChatCtx(chatCtx, false);

    expect(withDummy).toEqual([
      { role: 'user', content: [{ text: '(empty)' }] },
      { role: 'assistant', content: [{ text: 'Hello!' }] },
    ]);
    expect(withoutDummy).toEqual([{ role: 'assistant', content: [{ text: 'Hello!' }] }]);
  });

  it('renders instructions and skips audio and empty text', async () => {
    const chatCtx = ChatContext.empty();
    chatCtx.addMessage({
      role: 'user',
      content: [
        '',
        new Instructions({ audio: 'spoken variant', text: 'written variant' }),
        createAudioContent({ frame: [] }),
      ],
    });

    const [messages] = await toChatCtx(chatCtx);

    expect(messages).toEqual([{ role: 'user', content: [{ text: 'spoken variant' }] }]);
  });

  it('serializes tool calls and their results', async () => {
    const chatCtx = ChatContext.empty();
    chatCtx.addMessage({ role: 'user', content: "What's the weather in Paris?" });
    chatCtx.insert([
      FunctionCall.create({ callId: 'c1', name: 'get_weather', args: '{"city": "Paris"}' }),
      FunctionCallOutput.create({
        callId: 'c1',
        name: 'get_weather',
        output: 'sunny',
        isError: false,
      }),
    ]);

    const [messages] = await toChatCtx(chatCtx);

    expect(messages).toEqual([
      { role: 'user', content: [{ text: "What's the weather in Paris?" }] },
      {
        role: 'assistant',
        content: [{ toolUse: { toolUseId: 'c1', name: 'get_weather', input: { city: 'Paris' } } }],
      },
      {
        role: 'user',
        content: [{ toolResult: { toolUseId: 'c1', content: [{ text: 'sunny' }] } }],
      },
    ]);
  });

  it('sends an empty object for arguments that are not a JSON object', async () => {
    const chatCtx = ChatContext.empty();
    chatCtx.addMessage({ role: 'user', content: 'Look it up.' });
    chatCtx.insert([
      FunctionCall.create({ callId: 'c1', name: 'lookup', args: 'not json' }),
      FunctionCallOutput.create({ callId: 'c1', name: 'lookup', output: 'done', isError: false }),
    ]);

    const [messages] = await toChatCtx(chatCtx);

    expect((messages as Message[])[1]!.content[0]).toEqual({
      toolUse: { toolUseId: 'c1', name: 'lookup', input: {} },
    });
  });

  it('drops tool calls without a result', async () => {
    const chatCtx = ChatContext.empty();
    chatCtx.addMessage({ role: 'user', content: 'Look it up.' });
    chatCtx.insert(FunctionCall.create({ callId: 'c1', name: 'lookup', args: '{}' }));

    const [messages] = await toChatCtx(chatCtx);

    expect(messages).toEqual([{ role: 'user', content: [{ text: 'Look it up.' }] }]);
  });

  it.each([
    ['image/jpeg', 'jpeg'],
    ['image/png', 'png'],
    ['image/gif', 'gif'],
    ['image/webp', 'webp'],
  ])('uses the serialized image format for %s', async (mimeType, expectedFormat) => {
    const chatCtx = ChatContext.empty();
    chatCtx.addMessage({
      role: 'user',
      content: [
        createImageContent({ image: `data:${mimeType};base64,${IMAGE_BYTES.toString('base64')}` }),
      ],
    });

    const [messages] = await toChatCtx(chatCtx);

    const block = (messages as Message[])[0]!.content[0] as {
      image: { format: string; source: { bytes: Uint8Array } };
    };
    expect(block.image.format).toBe(expectedFormat);
    expect(Buffer.from(block.image.source.bytes).equals(IMAGE_BYTES)).toBe(true);
  });

  it('rejects external image URLs', async () => {
    const chatCtx = ChatContext.empty();
    chatCtx.addMessage({
      role: 'user',
      content: [
        createImageContent({ image: 'https://example.com/image.png', mimeType: 'image/png' }),
      ],
    });

    await expect(toChatCtx(chatCtx)).rejects.toThrow(
      'external_url is not supported by AWS Bedrock',
    );
  });

  describe('reasoning replay', () => {
    const REDACTED = Buffer.from([1, 2, 3]);
    const reasoning = [
      { reasoningText: { text: 'Let me think.', signature: 'sig-1' } },
      { redactedContent: REDACTED.toString('base64') },
    ];
    const reasoningBlocks = [
      { reasoningContent: { reasoningText: { text: 'Let me think.', signature: 'sig-1' } } },
      { reasoningContent: { redactedContent: REDACTED } },
    ];

    function toolCall(id: string, callId: string, extra?: Record<string, unknown>) {
      return FunctionCall.create({ id, callId, name: 'get_weather', args: '{}', extra });
    }

    function toolOutput(callId: string) {
      return FunctionCallOutput.create({
        callId,
        name: 'get_weather',
        output: 'sunny',
        isError: false,
      });
    }

    it('puts reasoning before the tool call of a tool-only turn', async () => {
      const chatCtx = ChatContext.empty();
      chatCtx.addMessage({ role: 'user', content: 'Weather?' });
      chatCtx.insert([toolCall('item_a', 'c1', { aws: { reasoning } }), toolOutput('c1')]);

      const [messages] = await toChatCtx(chatCtx);

      expect((messages as Message[])[1]).toEqual({
        role: 'assistant',
        content: [
          ...reasoningBlocks,
          { toolUse: { toolUseId: 'c1', name: 'get_weather', input: {} } },
        ],
      });
    });

    it('puts reasoning before the text the model produced after it', async () => {
      const chatCtx = ChatContext.empty();
      chatCtx.addMessage({ role: 'user', content: 'Weather?' });
      const reply = chatCtx.addMessage({ role: 'assistant', content: 'Checking.' });
      chatCtx.insert([
        toolCall(`${reply.id}/fnc_0`, 'c1', { aws: { reasoning } }),
        toolOutput('c1'),
      ]);

      const [messages] = await toChatCtx(chatCtx);

      expect((messages as Message[])[1]!.content).toEqual([
        ...reasoningBlocks,
        { text: 'Checking.' },
        { toolUse: { toolUseId: 'c1', name: 'get_weather', input: {} } },
      ]);
    });

    it('keeps each tool call next to its own reasoning', async () => {
      const chatCtx = ChatContext.empty();
      chatCtx.addMessage({ role: 'user', content: 'Weather in two cities?' });
      chatCtx.insert([
        FunctionCall.create({
          id: 'item_a',
          groupId: 'turn',
          callId: 'c1',
          name: 'get_weather',
          args: '{}',
          extra: { aws: { reasoning: [reasoning[0]] } },
        }),
        FunctionCall.create({
          id: 'item_b',
          groupId: 'turn',
          callId: 'c2',
          name: 'get_weather',
          args: '{}',
          extra: { aws: { reasoning: [{ ...reasoning[1]!, leading: false }] } },
        }),
        toolOutput('c1'),
        toolOutput('c2'),
      ]);

      const [messages] = await toChatCtx(chatCtx);

      expect((messages as Message[])[1]!.content).toEqual([
        reasoningBlocks[0],
        { toolUse: { toolUseId: 'c1', name: 'get_weather', input: {} } },
        reasoningBlocks[1],
        { toolUse: { toolUseId: 'c2', name: 'get_weather', input: {} } },
      ]);
    });

    it('keeps reasoning that came between two tool calls between them', async () => {
      // the model emitted tool A, then a signed reasoning block, then tool B
      const chatCtx = ChatContext.empty();
      chatCtx.addMessage({ role: 'user', content: 'Weather in two cities?' });
      chatCtx.insert([
        FunctionCall.create({
          id: 'turn/fnc_0',
          callId: 'c1',
          name: 'get_weather',
          args: '{}',
        }),
        FunctionCall.create({
          id: 'turn/fnc_1',
          callId: 'c2',
          name: 'get_weather',
          args: '{}',
          extra: { aws: { reasoning: [{ ...reasoning[0]!, leading: false }] } },
        }),
        toolOutput('c1'),
        toolOutput('c2'),
      ]);

      const [messages] = await toChatCtx(chatCtx);

      expect((messages as Message[])[1]!.content).toEqual([
        { toolUse: { toolUseId: 'c1', name: 'get_weather', input: {} } },
        reasoningBlocks[0],
        { toolUse: { toolUseId: 'c2', name: 'get_weather', input: {} } },
      ]);
    });

    it('keeps reasoning that followed the turn text after that text', async () => {
      // the model emitted text, then a signed reasoning block, then a tool call
      const chatCtx = ChatContext.empty();
      chatCtx.addMessage({ role: 'user', content: 'Weather?' });
      const reply = chatCtx.addMessage({ role: 'assistant', content: 'Checking.' });
      chatCtx.insert([
        toolCall(`${reply.id}/fnc_0`, 'c1', {
          aws: { reasoning: [{ ...reasoning[0]!, leading: false }] },
        }),
        toolOutput('c1'),
      ]);

      const [messages] = await toChatCtx(chatCtx);

      expect((messages as Message[])[1]!.content).toEqual([
        { text: 'Checking.' },
        reasoningBlocks[0],
        { toolUse: { toolUseId: 'c1', name: 'get_weather', input: {} } },
      ]);
    });

    it('keeps several leading reasoning blocks in their original order', async () => {
      const chatCtx = ChatContext.empty();
      chatCtx.addMessage({ role: 'user', content: 'Weather?' });
      const reply = chatCtx.addMessage({ role: 'assistant', content: 'Checking.' });
      chatCtx.insert([
        toolCall(`${reply.id}/fnc_0`, 'c1', {
          aws: {
            reasoning: [
              { ...reasoning[0]!, leading: true },
              { ...reasoning[1]!, leading: true },
            ],
          },
        }),
        toolOutput('c1'),
      ]);

      const [messages] = await toChatCtx(chatCtx);

      expect((messages as Message[])[1]!.content).toEqual([
        reasoningBlocks[0],
        reasoningBlocks[1],
        { text: 'Checking.' },
        { toolUse: { toolUseId: 'c1', name: 'get_weather', input: {} } },
      ]);
    });

    it('leaves tool calls without reasoning unchanged', async () => {
      const chatCtx = ChatContext.empty();
      chatCtx.addMessage({ role: 'user', content: 'Weather?' });
      chatCtx.insert([toolCall('item_a', 'c1'), toolOutput('c1')]);

      const [messages] = await toChatCtx(chatCtx);

      expect((messages as Message[])[1]!.content).toEqual([
        { toolUse: { toolUseId: 'c1', name: 'get_weather', input: {} } },
      ]);
    });

    it('places the cache point after the reasoning and tool result', async () => {
      const chatCtx = ChatContext.empty();
      chatCtx.addMessage({ role: 'user', content: 'Weather?' });
      chatCtx.insert([toolCall('item_a', 'c1', { aws: { reasoning } }), toolOutput('c1')]);

      const [messages] = await toChatCtx(chatCtx, true, { cacheMessages: true });

      expect(cachePoints(messages)).toEqual([[messages.length - 1, 1]]);
      expect((messages as Message[])[1]!.content).toHaveLength(3);
    });
  });

  describe('tool result status', () => {
    async function toolResult(
      isError: boolean,
      options: Parameters<typeof toChatCtx>[2],
    ): Promise<Record<string, unknown>> {
      const chatCtx = ChatContext.empty();
      chatCtx.addMessage({ role: 'user', content: 'Book it.' });
      chatCtx.insert([
        FunctionCall.create({ callId: 'c1', name: 'book_slot', args: '{}' }),
        FunctionCallOutput.create({
          callId: 'c1',
          name: 'book_slot',
          output: isError ? 'That slot is no longer available.' : 'Booked',
          isError,
        }),
      ]);

      const [messages] = await toChatCtx(chatCtx, true, options);

      return (messages as Message[]).at(-1)!.content[0]!.toolResult as Record<string, unknown>;
    }

    it('sends success for a result with isError false', async () => {
      expect(await toolResult(false, { supportsToolResultStatus: true })).toEqual({
        toolUseId: 'c1',
        content: [{ text: 'Booked' }],
        status: 'success',
      });
    });

    it('sends the error text with an error status for a failed tool', async () => {
      expect(await toolResult(true, { supportsToolResultStatus: true })).toEqual({
        toolUseId: 'c1',
        content: [{ text: 'That slot is no longer available.' }],
        status: 'error',
      });
    });

    it('omits the status for models that do not support it', async () => {
      // the field is optional, but sending it to an unsupported model fails the request
      const supported = await toolResult(false, { supportsToolResultStatus: false });
      expect(supported).toEqual({ toolUseId: 'c1', content: [{ text: 'Booked' }] });

      const failed = await toolResult(true, { supportsToolResultStatus: false });
      expect(failed).toEqual({
        toolUseId: 'c1',
        content: [{ text: 'That slot is no longer available.' }],
      });
    });

    it('omits the status by default', async () => {
      const result = await toolResult(false, {});
      expect(result).not.toHaveProperty('status');
    });
  });

  describe('cacheMessages', () => {
    it('is off by default', async () => {
      const { chatCtx } = ctxWithPerTurnInstructions();

      const [byDefault] = await toChatCtx(chatCtx);
      const [disabled] = await toChatCtx(chatCtx, true, { cacheMessages: false });

      expect(byDefault).toEqual(disabled);
      expect(cachePoints(byDefault)).toEqual([]);
    });

    it('ends before per-turn instructions', async () => {
      const { chatCtx, instructions } = ctxWithPerTurnInstructions();

      const [messages, extra] = await toChatCtx(chatCtx, true, { cacheMessages: true });

      expect(extra.systemMessages).toEqual(['You are a helpful assistant.']);
      // messages[0] is the "(empty)" user turn Bedrock needs before the greeting
      expect((messages as Message[]).map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
      expect(cachePoints(messages)).toEqual([[2, 1]]);
      const userTurn = (messages as Message[])[2]!.content;
      expect(userTurn[0]).toEqual({ text: "I'd like to refill my prescription." });
      expect(userTurn[2]!.text).toContain(instructions);
    });

    it('ends after the tool result', async () => {
      const chatCtx = ChatContext.empty();
      chatCtx.addMessage({ role: 'user', content: "What's the weather in Paris?" });
      chatCtx.insert([
        FunctionCall.create({ callId: 'c1', name: 'get_weather', args: '{"city": "Paris"}' }),
        FunctionCallOutput.create({
          callId: 'c1',
          name: 'get_weather',
          output: 'sunny',
          isError: false,
        }),
      ]);

      const [messages] = await toChatCtx(chatCtx, true, { cacheMessages: true });

      expect((messages as Message[]).map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
      expect((messages as Message[]).at(-1)!.content[0]).toHaveProperty(
        'toolResult.toolUseId',
        'c1',
      );
      expect(cachePoints(messages)).toEqual([[2, 1]]);
    });

    it('lets the next turn start with the cached prefix', async () => {
      const { chatCtx } = ctxWithPerTurnInstructions();
      const [first] = (await toChatCtx(chatCtx, true, { cacheMessages: true })) as [
        Message[],
        unknown,
      ];
      const [[mi, bi]] = cachePoints(first) as [[number, number]];
      const cachedPrefix = first[mi]!.content.slice(0, bi);

      // next turn: the per-turn instructions are gone, the reply and a new message follow
      const items = chatCtx.items.slice(0, -1);
      const next = new ChatContext(items);
      next.addMessage({ role: 'assistant', content: 'Sure, which pharmacy?' });
      next.addMessage({ role: 'user', content: 'The one on Main Street.' });
      const [second] = (await toChatCtx(next, true, { cacheMessages: true })) as [
        Message[],
        unknown,
      ];

      expect(second.slice(0, mi)).toEqual(first.slice(0, mi));
      expect(second[mi]!.content.slice(0, bi)).toEqual(cachedPrefix);
      expect(cachePoints(second)).toEqual([[second.length - 1, 1]]);
    });

    it('ends an assistant turn followed by instructions', async () => {
      // a reply generated right after the agent spoke: the instructions open a new user turn
      const chatCtx = ChatContext.empty();
      chatCtx.addMessage({ role: 'system', content: 'You are a helpful assistant.' });
      chatCtx.addMessage({ role: 'user', content: 'Hi' });
      chatCtx.addMessage({ role: 'assistant', content: 'Hello! How can I help you?' });
      chatCtx.addMessage({ role: 'system', content: 'Ask if they are still there.' });

      const [messages] = await toChatCtx(chatCtx, true, { cacheMessages: true });

      expect((messages as Message[]).map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
      expect(cachePoints(messages)).toEqual([[1, 1]]);
    });

    it('needs conversation content', async () => {
      const chatCtx = ChatContext.empty();
      chatCtx.addMessage({ role: 'system', content: 'You are a helpful assistant.' });

      const [systemOnly] = await toChatCtx(chatCtx, true, { cacheMessages: true });
      expect(cachePoints(systemOnly)).toEqual([]);

      // an item with no Bedrock content isn't conversation content either
      chatCtx.addMessage({ role: 'user', content: '' });
      const [withEmptyItem] = await toChatCtx(chatCtx, true, { cacheMessages: true });
      expect(cachePoints(withEmptyItem)).toEqual([]);
    });

    it('follows the serialized order for late tool results', async () => {
      // the older call's result arrives last, but it's serialized next to its call
      const chatCtx = ChatContext.empty();
      chatCtx.addMessage({ role: 'user', content: 'Look up both.' });
      chatCtx.insert([
        FunctionCall.create({ id: 'item_a', callId: 'slow', name: 'slow_lookup', args: '{}' }),
        FunctionCall.create({ id: 'item_b', callId: 'fast', name: 'fast_lookup', args: '{}' }),
        FunctionCallOutput.create({
          callId: 'fast',
          name: 'fast_lookup',
          output: 'done',
          isError: false,
        }),
        FunctionCallOutput.create({
          callId: 'slow',
          name: 'slow_lookup',
          output: 'done',
          isError: false,
        }),
      ]);

      const [messages] = await toChatCtx(chatCtx, true, { cacheMessages: true });

      expect((messages as Message[]).at(-1)!.content[0]).toHaveProperty(
        'toolResult.toolUseId',
        'fast',
      );
      expect(cachePoints(messages)).toEqual([[messages.length - 1, 1]]);
    });

    it('keeps the boundary after the last conversation block for empty items', async () => {
      // the empty item adds nothing, so the boundary stays after the last real block, and the
      // rewritten instructions in between never become the boundary
      const chatCtx = ChatContext.empty();
      chatCtx.addMessage({ role: 'system', content: 'You are a helpful assistant.' });
      chatCtx.addMessage({ role: 'user', content: 'Hello' });
      chatCtx.addMessage({ role: 'system', content: 'Ask for the year they were born.' });
      chatCtx.addMessage({ role: 'user', content: '' });

      const [messages] = await toChatCtx(chatCtx, true, { cacheMessages: true });

      expect(messages).toHaveLength(1);
      const content = (messages as Message[])[0]!.content;
      expect(content.slice(0, 2)).toEqual([{ text: 'Hello' }, CACHE_POINT]);
      expect(content[2]!.text).toContain('Ask for the year');
      expect(cachePoints(messages)).toEqual([[0, 1]]);
    });
  });
});
