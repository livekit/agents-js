// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, AIMessageChunk, type BaseMessage, ToolMessage } from '@langchain/core/messages';
import { ChatGenerationChunk, type ChatResult } from '@langchain/core/outputs';
import { FakeListChatModel } from '@langchain/core/utils/testing';
import {
  Annotation,
  END,
  type LangGraphRunnableConfig,
  MemorySaver,
  MessagesAnnotation,
  START,
  StateGraph,
} from '@langchain/langgraph';
import { initializeLogger, llm } from '@livekit/agents';
import { beforeAll, describe, expect, it } from 'vitest';
import { LLMAdapter, type LLMAdapterOptions } from './langgraph.js';

const CustomState = Annotation.Root({
  ...MessagesAnnotation.spec,
  customOutput: Annotation<string>,
});

function messagesGraph() {
  const model = new FakeListChatModel({ responses: ['Hello world from fake'] });
  return new StateGraph(MessagesAnnotation)
    .addNode('chat', async (state) => ({ messages: [await model.invoke(state.messages)] }))
    .addEdge(START, 'chat')
    .addEdge('chat', END)
    .compile();
}

function customGraph() {
  return new StateGraph(CustomState)
    .addNode('stream', async (_state, config: LangGraphRunnableConfig) => {
      config.writer?.('chunk1');
      config.writer?.('chunk2');
      config.writer?.({ content: 'chunk3' });
      return { customOutput: 'done' };
    })
    .addEdge(START, 'stream')
    .addEdge('stream', END)
    .compile();
}

function combinedGraph() {
  const model = new FakeListChatModel({ responses: ['LLM response'] });
  return new StateGraph(CustomState)
    .addNode('chat', async (state) => ({ messages: [await model.invoke(state.messages)] }))
    .addNode('stream', async (_state, config: LangGraphRunnableConfig) => {
      config.writer?.('custom chunk');
      return { customOutput: 'done' };
    })
    .addEdge(START, 'chat')
    .addEdge('chat', 'stream')
    .addEdge('stream', END)
    .compile();
}

/** A graph whose node records the message texts it receives and replies with `reply`. */
function recordingGraph(reply: string, seen: string[][], checkpointed = true) {
  return new StateGraph(MessagesAnnotation)
    .addNode('chat', (state) => {
      seen.push(state.messages.map((m) => m.text));
      return { messages: [new AIMessage({ content: reply, id: `graph-reply-${seen.length}` })] };
    })
    .addEdge(START, 'chat')
    .addEdge('chat', END)
    .compile(checkpointed ? { checkpointer: new MemorySaver() } : {});
}

function userCtx(content = 'Hi') {
  const chatCtx = new llm.ChatContext();
  chatCtx.addMessage({ role: 'user', content });
  return chatCtx;
}

async function collect(opts: LLMAdapterOptions, chatCtx = userCtx()) {
  const chunks: llm.ChatChunk[] = [];
  for await (const chunk of new LLMAdapter(opts).chat({ chatCtx })) chunks.push(chunk);
  return chunks;
}

async function collectText(opts: LLMAdapterOptions, chatCtx = userCtx()) {
  return (await collect(opts, chatCtx)).flatMap((c) => (c.delta?.content ? [c.delta.content] : []));
}

/** Streams fixed chunks as they are. The core fakes drop `usage_metadata`. */
class ChunkModel extends BaseChatModel {
  constructor(private chunks: AIMessageChunk[]) {
    super({});
  }
  _llmType() {
    return 'chunk-fake';
  }
  async _generate(): Promise<ChatResult> {
    throw new Error('stream only');
  }
  async *_streamResponseChunks() {
    for (const message of this.chunks)
      yield new ChatGenerationChunk({ message, text: message.text });
  }
}

const thread = { configurable: { thread_id: 't1' } };

beforeAll(() => {
  initializeLogger({ pretty: false, level: 'silent' });
});

describe('LLMAdapter', () => {
  it('streams AI tokens in messages mode', async () => {
    const text = (await collectText({ graph: messagesGraph(), streamMode: 'messages' })).join('');
    expect(text).toBe('Hello world from fake');
  });

  it('uses messages mode by default', async () => {
    const text = (await collectText({ graph: messagesGraph() })).join('');
    expect(text).toBe('Hello world from fake');
  });

  it('streams string and object payloads in custom mode', async () => {
    const chunks = await collectText({ graph: customGraph(), streamMode: 'custom' });
    expect(chunks).toEqual(['chunk1', 'chunk2', 'chunk3']);
  });

  it('streams both modes when several are set', async () => {
    const text = (
      await collectText({ graph: combinedGraph(), streamMode: ['messages', 'custom'] })
    ).join('');
    expect(text).toBe('LLM responsecustom chunk');
  });

  it('streams both modes from subgraphs', async () => {
    const graph = new StateGraph(CustomState)
      .addNode('inner', combinedGraph())
      .addEdge(START, 'inner')
      .addEdge('inner', END)
      .compile();
    const text = (
      await collectText({ graph, subgraphs: true, streamMode: ['messages', 'custom'] })
    ).join('');
    expect(text).toContain('LLM response');
    expect(text).toContain('custom chunk');
  });

  it('rejects unsupported stream modes', () => {
    const graph = messagesGraph();
    // @ts-expect-error unsupported mode
    expect(() => new LLMAdapter({ graph, streamMode: 'values' })).toThrow(
      /Unsupported stream mode/,
    );
    // @ts-expect-error unsupported mode
    expect(() => new LLMAdapter({ graph, streamMode: ['messages', 'updates'] })).toThrow(
      /Unsupported stream mode/,
    );
  });

  it('accepts supported stream modes', () => {
    const graph = messagesGraph();
    expect(() => new LLMAdapter({ graph, streamMode: 'messages' })).not.toThrow();
    expect(() => new LLMAdapter({ graph, streamMode: 'custom' })).not.toThrow();
    expect(() => new LLMAdapter({ graph, streamMode: ['messages', 'custom'] })).not.toThrow();
  });

  it('requires a graph', () => {
    // @ts-expect-error missing graph
    expect(() => new LLMAdapter({})).toThrow(/graph is required/);
  });

  it('emits nothing with an empty stream mode list', async () => {
    expect(await collectText({ graph: combinedGraph(), streamMode: [] })).toEqual([]);
  });

  it('emits no model tokens in custom mode', async () => {
    expect(await collectText({ graph: messagesGraph(), streamMode: 'custom' })).toEqual([]);
  });

  it('emits no custom payloads in messages mode', async () => {
    expect(await collectText({ graph: customGraph(), streamMode: 'messages' })).toEqual([]);
  });

  it('emits only AI message text in messages mode', async () => {
    const graph = new StateGraph(MessagesAnnotation)
      .addNode('tools', () => ({
        messages: [new ToolMessage({ content: 'tool result', tool_call_id: 'call_1' })],
      }))
      .addEdge(START, 'tools')
      .addEdge('tools', END)
      .compile();
    expect(await collectText({ graph })).toEqual([]);
  });

  it('aborts the graph run when the stream is closed', async () => {
    let aborted = false;
    const graph = new StateGraph(CustomState)
      .addNode('stream', async (_state, config: LangGraphRunnableConfig) => {
        config.writer?.('first');
        await new Promise<void>((resolve) => {
          config.signal?.addEventListener('abort', () => {
            aborted = true;
            resolve();
          });
        });
        return { customOutput: 'done' };
      })
      .addEdge(START, 'stream')
      .addEdge('stream', END)
      .compile();

    const stream = new LLMAdapter({ graph, streamMode: 'custom' }).chat({ chatCtx: userCtx() });
    const first = await stream.next();
    expect(first.value?.delta?.content).toBe('first');
    stream.close();
    await expect.poll(() => aborted).toBe(true);
  });

  describe('token usage', () => {
    const usageChunk = (input: number, output: number) =>
      new AIMessageChunk({
        content: '',
        usage_metadata: {
          input_tokens: input,
          output_tokens: output,
          total_tokens: input + output,
          input_token_details: { cache_read: 1 },
        },
      });

    it('sums usage from every model call into one chunk', async () => {
      const first = new ChunkModel([new AIMessageChunk('one '), usageChunk(10, 2)]);
      const second = new ChunkModel([new AIMessageChunk('two'), usageChunk(20, 3)]);
      const graph = new StateGraph(MessagesAnnotation)
        .addNode('a', async (s) => ({ messages: [await first.invoke(s.messages)] }))
        .addNode('b', async (s) => ({ messages: [await second.invoke(s.messages)] }))
        .addEdge(START, 'a')
        .addEdge('a', 'b')
        .addEdge('b', END)
        .compile();

      const chunks = await collect({ graph });
      const usage = chunks.filter((c) => c.usage);
      expect(usage).toHaveLength(1);
      expect(usage[0]!.usage).toMatchObject({
        promptTokens: 30,
        completionTokens: 5,
        totalTokens: 35,
        promptCachedTokens: 2,
      });
      expect(usage[0]!.delta).toBeUndefined();
      expect(chunks.flatMap((c) => c.delta?.content ?? []).join('')).toBe('one two');
    });

    it('sends no usage chunk when no model reports usage', async () => {
      const chunks = await collect({ graph: messagesGraph() });
      expect(chunks.some((c) => c.usage)).toBe(false);
    });
  });

  describe('checkpointed graphs', () => {
    it('does not send prior replies the graph already stored', async () => {
      const replies = ['reply 1', 'reply 2'];
      const graph = new StateGraph(MessagesAnnotation)
        .addNode('chat', (state) => {
          const n = state.messages.filter((m) => AIMessage.isInstance(m)).length + 1;
          return {
            messages: [new AIMessage({ content: replies[n - 1]!, id: `graph-reply-${n}` })],
          };
        })
        .addEdge(START, 'chat')
        .addEdge('chat', END)
        .compile({ checkpointer: new MemorySaver() });
      const adapter = new LLMAdapter({ graph, config: thread });

      const chatCtx = new llm.ChatContext();
      chatCtx.addMessage({ role: 'system', content: 'Be brief.' });
      chatCtx.addMessage({ role: 'user', content: 'first' });
      for await (const _ of adapter.chat({ chatCtx }));

      // AgentSession records its own copy of the reply, with a different id
      chatCtx.addMessage({ role: 'assistant', content: 'reply 1' });
      chatCtx.addMessage({ role: 'user', content: 'second' });
      for await (const _ of adapter.chat({ chatCtx }));

      const state = await graph.getState(thread);
      expect((state.values.messages as BaseMessage[]).map((m) => m.text)).toEqual([
        'Be brief.',
        'first',
        'reply 1',
        'second',
        'reply 2',
      ]);
    });

    it('sends replies the graph did not produce, but not interrupted copies', async () => {
      const seen: string[][] = [];
      const adapter = new LLMAdapter({
        graph: recordingGraph('a long reply', seen),
        config: thread,
      });

      const chatCtx = new llm.ChatContext();
      chatCtx.addMessage({ role: 'assistant', content: 'Welcome!' });
      chatCtx.addMessage({ role: 'user', content: 'first' });
      for await (const _ of adapter.chat({ chatCtx }));

      chatCtx.addMessage({ role: 'assistant', content: 'a long' }); // interrupted playback
      chatCtx.addMessage({ role: 'user', content: 'second' });
      for await (const _ of adapter.chat({ chatCtx }));

      expect(seen).toEqual([
        ['Welcome!', 'first'],
        ['Welcome!', 'first', 'a long reply', 'second'],
      ]);
    });

    it('sends a say() that is a prefix of a stored reply', async () => {
      const seen: string[][] = [];
      const adapter = new LLMAdapter({
        graph: recordingGraph('Hello there', seen),
        config: thread,
      });

      const chatCtx = userCtx('first');
      for await (const _ of adapter.chat({ chatCtx }));

      chatCtx.addMessage({ role: 'assistant', content: 'Hello there' }); // copy of the graph reply
      chatCtx.addMessage({ role: 'assistant', content: 'Hello' }); // session.say()
      chatCtx.addMessage({ role: 'user', content: 'second' });
      for await (const _ of adapter.chat({ chatCtx }));

      expect(seen[1]).toEqual(['first', 'Hello there', 'Hello', 'second']);
    });

    it('sends all prior replies to a graph without a checkpointer', async () => {
      const seen: string[][] = [];
      const chatCtx = userCtx('first');
      chatCtx.addMessage({ role: 'assistant', content: 'reply 1' });
      chatCtx.addMessage({ role: 'user', content: 'second' });
      await collect({ graph: recordingGraph('ok', seen, false) }, chatCtx);

      expect(seen).toEqual([['first', 'reply 1', 'second']]);
    });
  });
});
