// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import {
  AIMessage,
  AIMessageChunk,
  type BaseMessage,
  RemoveMessage,
  ToolMessage,
} from '@langchain/core/messages';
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
import { LLMAdapter, type LLMAdapterOptions, type LangGraphLike } from './langgraph.js';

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

/** Stands in for a `RemoteGraph`, which yields messages as plain JSON. */
function remoteGraph(items: unknown[]): LangGraphLike {
  return {
    stream: async () =>
      (async function* () {
        yield* items;
      })(),
    getState: async () => ({ values: {} }),
  };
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

  it('speaks serialized AI messages from a remote graph', async () => {
    const graph = remoteGraph([
      [{ type: 'AIMessageChunk', content: 'Hello', id: 'run-1' }, {}],
      [{ type: 'tool', content: 'tool result', tool_call_id: 'call_1' }, {}],
    ]);
    expect(await collectText({ graph })).toEqual(['Hello']);
  });

  it('speaks serialized AI messages from a remote graph with several modes', async () => {
    const graph = remoteGraph([
      ['messages', [{ type: 'ai', content: [{ type: 'text', text: 'Hi' }], id: 'run-1' }, {}]],
      ['messages', [{ type: 'tool', content: 'tool result', tool_call_id: 'call_1' }, {}]],
      ['custom', ' there'],
    ]);
    expect(await collectText({ graph, streamMode: ['messages', 'custom'] })).toEqual([
      'Hi',
      ' there',
    ]);
  });

  it('emits no error when closed before the first graph event', async () => {
    let aborted = false;
    const graph = new StateGraph(MessagesAnnotation)
      .addNode('chat', async (_state, config: LangGraphRunnableConfig) => {
        await new Promise<void>((resolve) => {
          config.signal?.addEventListener('abort', () => {
            aborted = true;
            resolve();
          });
        });
        return { messages: [] };
      })
      .addEdge(START, 'chat')
      .addEdge('chat', END)
      .compile();
    const adapter = new LLMAdapter({ graph });
    const errors: unknown[] = [];
    adapter.on('error', (e) => errors.push(e));

    const stream = adapter.chat({ chatCtx: userCtx() });
    await new Promise((r) => setTimeout(r, 20));
    stream.close();
    await expect.poll(() => aborted).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(errors).toEqual([]);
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

    it('does not restore messages the graph removed', async () => {
      const seen: string[][] = [];
      const graph = new StateGraph(MessagesAnnotation)
        .addNode('chat', (state) => {
          seen.push(state.messages.map((m) => m.text));
          const n = seen.length;
          const reply = new AIMessage({ content: `reply ${n}`, id: `graph-reply-${n}` });
          // on the second turn, keep only the newest exchange
          const removed =
            n === 2 ? state.messages.slice(0, 2).map((m) => new RemoveMessage({ id: m.id! })) : [];
          return { messages: [...removed, reply] };
        })
        .addEdge(START, 'chat')
        .addEdge('chat', END)
        .compile({ checkpointer: new MemorySaver() });
      const adapter = new LLMAdapter({ graph, config: thread });

      const chatCtx = userCtx('first');
      for await (const _ of adapter.chat({ chatCtx }));
      chatCtx.addMessage({ role: 'assistant', content: 'reply 1' });
      chatCtx.addMessage({ role: 'user', content: 'second' });
      for await (const _ of adapter.chat({ chatCtx }));
      chatCtx.addMessage({ role: 'assistant', content: 'reply 2' });
      chatCtx.addMessage({ role: 'user', content: 'third' });
      for await (const _ of adapter.chat({ chatCtx }));

      expect(seen[2]).toEqual(['second', 'reply 2', 'third']);
    });

    it('resends a message whose text changed', async () => {
      const seen: string[][] = [];
      const adapter = new LLMAdapter({ graph: recordingGraph('ok', seen), config: thread });

      const chatCtx = userCtx('book the flight');
      for await (const _ of adapter.chat({ chatCtx }));
      const msg = chatCtx.items[0] as llm.ChatMessage;
      msg.content = ['book the flight for Friday'];
      for await (const _ of adapter.chat({ chatCtx }));

      expect(seen[1]).toEqual(['book the flight for Friday', 'ok']);
    });

    it('sends the full conversation to a graph whose messages channel replaces its value', async () => {
      const seen: string[][] = [];
      const graph = new StateGraph(Annotation.Root({ messages: Annotation<BaseMessage[]>() }))
        .addNode('chat', (state, config: LangGraphRunnableConfig) => {
          seen.push(state.messages.map((m) => m.text));
          config.writer?.('ok');
          return {};
        })
        .addEdge(START, 'chat')
        .addEdge('chat', END)
        .compile({ checkpointer: new MemorySaver() });
      const adapter = new LLMAdapter({ graph, config: thread, streamMode: 'custom' });

      const chatCtx = new llm.ChatContext();
      chatCtx.addMessage({ role: 'system', content: 'Be brief.' });
      chatCtx.addMessage({ role: 'user', content: "I'm flying from Boston" });
      for await (const _ of adapter.chat({ chatCtx }));
      chatCtx.addMessage({ role: 'assistant', content: 'ok' });
      chatCtx.addMessage({ role: 'user', content: 'to Paris' });
      for await (const _ of adapter.chat({ chatCtx }));

      expect(seen[1]).toEqual(['Be brief.', "I'm flying from Boston", 'ok', 'to Paris']);
    });

    describe('aborted runs', () => {
      const BookingState = Annotation.Root({
        ...MessagesAnnotation.spec,
        bookingStep: Annotation<number>({ reducer: (_a, b) => b, default: () => 0 }),
        log: Annotation<string[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
      });

      /**
       * `chat` stores a reply and changes every field; `hold` then blocks while `held` is set, so a
       * run can be aborted after the graph has stored its changes.
       */
      /** A `MemorySaver` whose reads and writes take `delay` ms, as set when each one starts. */
      class SlowSaver extends MemorySaver {
        delay = 0;
        async #wait() {
          const delay = this.delay;
          if (delay) await new Promise((r) => setTimeout(r, delay));
        }
        override async getTuple(...args: Parameters<MemorySaver['getTuple']>) {
          const tuple = await super.getTuple(...args); // read now, answer late
          await this.#wait();
          return tuple;
        }
        override async put(...args: Parameters<MemorySaver['put']>) {
          await this.#wait();
          return super.put(...args);
        }
      }

      function bookingGraph(saver: MemorySaver = new MemorySaver()) {
        const state = { held: false, aborted: false };
        const graph = new StateGraph(BookingState)
          .addNode('chat', (s) => ({
            messages: [new AIMessage({ content: `step ${s.bookingStep + 1}` })],
            bookingStep: s.bookingStep + 1,
            log: [s.messages.at(-1)!.text],
          }))
          .addNode('hold', async (_s, config: LangGraphRunnableConfig) => {
            if (!state.held) return {};
            await new Promise<void>((resolve) =>
              config.signal?.addEventListener('abort', () => {
                state.aborted = true;
                resolve();
              }),
            );
            return {};
          })
          .addEdge(START, 'chat')
          .addEdge('chat', 'hold')
          .addEdge('hold', END)
          .compile({ checkpointer: saver });
        return { graph, state };
      }

      /** Runs a turn that the session aborts once the graph has stored its changes. */
      async function abortedTurn(
        adapter: LLMAdapter,
        state: { held: boolean; aborted: boolean },
        chatCtx: llm.ChatContext,
      ) {
        state.held = true;
        state.aborted = false;
        const stream = adapter.chat({ chatCtx });
        await stream.next(); // the stored reply
        stream.close();
        await expect.poll(() => state.aborted).toBe(true);
        await new Promise((r) => setTimeout(r, 10));
        state.held = false;
      }

      async function values(graph: LangGraphLike) {
        const v = (await graph.getState(thread)).values as {
          messages: BaseMessage[];
          bookingStep: number;
          log: string[];
        };
        return { messages: v.messages.map((m) => m.text), bookingStep: v.bookingStep, log: v.log };
      }

      it('undoes every field a discarded run stored', async () => {
        const { graph, state } = bookingGraph();
        const adapter = new LLMAdapter({ graph, config: thread });
        const chatCtx = userCtx('hi');
        for await (const _ of adapter.chat({ chatCtx }));
        chatCtx.addMessage({ role: 'assistant', content: 'step 1' });

        // preemptive generation on an early transcript, then thrown away
        const early = chatCtx.copy();
        early.addMessage({ role: 'user', content: 'book the flight' });
        await abortedTurn(adapter, state, early);

        chatCtx.addMessage({ role: 'user', content: 'book the flight for Friday' });
        for await (const _ of adapter.chat({ chatCtx }));

        expect(await values(graph)).toEqual({
          messages: ['hi', 'step 1', 'book the flight for Friday', 'step 2'],
          bookingStep: 2,
          log: ['hi', 'book the flight for Friday'],
        });
      });

      it('undoes a discarded run on the first turn', async () => {
        const { graph, state } = bookingGraph();
        const adapter = new LLMAdapter({ graph, config: thread });
        await abortedTurn(adapter, state, userCtx('book the flight'));

        for await (const _ of adapter.chat({ chatCtx: userCtx('book the flight for Friday') }));

        expect(await values(graph)).toEqual({
          messages: ['book the flight for Friday', 'step 1'],
          bookingStep: 1,
          log: ['book the flight for Friday'],
        });
      });

      it('undoes a discarded run that also resent an interrupted message', async () => {
        const { graph, state } = bookingGraph();
        const adapter = new LLMAdapter({ graph, config: thread });
        const chatCtx = userCtx('find a flight');
        await abortedTurn(adapter, state, chatCtx); // interrupted; the session keeps the message

        const early = chatCtx.copy();
        early.addMessage({ role: 'user', content: 'Thursday' });
        await abortedTurn(adapter, state, early); // resends "find a flight", then is discarded

        chatCtx.addMessage({ role: 'user', content: 'Friday' });
        for await (const _ of adapter.chat({ chatCtx }));

        expect(await values(graph)).toEqual({
          messages: ['find a flight', 'step 1', 'Friday', 'step 2'],
          bookingStep: 2,
          log: ['find a flight', 'Friday'],
        });
      });

      it('waits for a cancelled run to settle before the next run starts', async () => {
        const saver = new SlowSaver();
        const { graph } = bookingGraph(saver);
        const adapter = new LLMAdapter({ graph, config: thread });
        const chatCtx = userCtx('hi');
        for await (const _ of adapter.chat({ chatCtx }));
        chatCtx.addMessage({ role: 'assistant', content: 'step 1' });

        // the discarded run is closed while it is still reading the thread and writing
        const early = chatCtx.copy();
        early.addMessage({ role: 'user', content: 'book the flight' });
        saver.delay = 200;
        const discarded = adapter.chat({ chatCtx: early });
        await new Promise((r) => setTimeout(r, 50));
        discarded.close();
        saver.delay = 0;

        // the replacement starts right away
        chatCtx.addMessage({ role: 'user', content: 'book it for Friday' });
        for await (const _ of adapter.chat({ chatCtx }));
        await new Promise((r) => setTimeout(r, 300)); // the discarded run settles
        chatCtx.addMessage({ role: 'assistant', content: 'step 2' });
        chatCtx.addMessage({ role: 'user', content: 'make it refundable' });
        for await (const _ of adapter.chat({ chatCtx }));

        expect(await values(graph)).toEqual({
          messages: [
            'hi',
            'step 1',
            'book it for Friday',
            'step 2',
            'make it refundable',
            'step 3',
          ],
          bookingStep: 3,
          log: ['hi', 'book it for Friday', 'make it refundable'],
        });
      });

      it('undoes a discarded run whose chat context ends with system instructions', async () => {
        const { graph, state } = bookingGraph();
        const adapter = new LLMAdapter({ graph, config: thread });
        const chatCtx = userCtx('hi');
        for await (const _ of adapter.chat({ chatCtx }));
        chatCtx.addMessage({ role: 'assistant', content: 'step 1' });

        // expressive TTS appends its markup guide after the draft transcript
        const early = chatCtx.copy();
        early.addMessage({ role: 'user', content: 'book Thursday' });
        early.addMessage({ role: 'system', content: 'Use <expr/> tags.' });
        await abortedTurn(adapter, state, early);

        chatCtx.addMessage({ role: 'user', content: 'book Friday' });
        for await (const _ of adapter.chat({ chatCtx }));

        const v = await values(graph);
        expect(v.bookingStep).toBe(2);
        expect(v.log).toEqual(['hi', 'book Friday']);
        expect(v.messages).not.toContain('book Thursday');
      });

      it('never runs the graph for a turn cancelled while it waits for the previous run', async () => {
        const saver = new SlowSaver();
        const { graph, state } = bookingGraph(saver);
        const inputs: string[][] = [];
        const stream = graph.stream.bind(graph);
        graph.stream = ((input: { messages: BaseMessage[] }, options) => {
          inputs.push(input.messages.map((m) => m.text));
          return stream(input, options);
        }) as typeof graph.stream;
        const adapter = new LLMAdapter({ graph, config: thread });
        const chatCtx = userCtx('hi');

        // a first draft is cancelled and settles slowly
        const first = chatCtx.copy();
        first.addMessage({ role: 'user', content: 'book' });
        state.held = true;
        saver.delay = 150;
        const draft1 = adapter.chat({ chatCtx: first });
        await draft1.next();
        draft1.close();
        state.held = false;

        // a second draft queues behind it and is cancelled before it starts
        const second = chatCtx.copy();
        second.addMessage({ role: 'user', content: 'book Thursday' });
        const draft2 = adapter.chat({ chatCtx: second });
        await new Promise((r) => setTimeout(r, 10));
        draft2.close();
        saver.delay = 0;

        chatCtx.addMessage({ role: 'user', content: 'book Friday' });
        for await (const _ of adapter.chat({ chatCtx }));

        expect(inputs.flat()).not.toContain('book Thursday');
      });

      it('does not hold the next turn after the graph rejects its input', async () => {
        const { graph } = bookingGraph();
        const stream = graph.stream.bind(graph);
        let reject = true;
        graph.stream = ((input, options) => {
          if (reject) return Promise.reject(new Error('invalid input')); // before the run starts
          return stream(input, options);
        }) as typeof graph.stream;
        const adapter = new LLMAdapter({ graph, config: thread });
        const errors: unknown[] = [];
        adapter.on('error', (e) => errors.push(e));

        for await (const _ of adapter.chat({ chatCtx: userCtx('bad') }));
        expect(errors).toHaveLength(1);

        reject = false;
        const started = Date.now();
        for await (const _ of adapter.chat({ chatCtx: userCtx('good') }));
        expect(Date.now() - started).toBeLessThan(1000);
      });

      it('keeps an interrupted run whose user message the session kept', async () => {
        const { graph, state } = bookingGraph();
        const adapter = new LLMAdapter({ graph, config: thread });
        const chatCtx = userCtx('hi');
        await abortedTurn(adapter, state, chatCtx);

        chatCtx.addMessage({ role: 'assistant', content: 'step' }); // played before the interruption
        chatCtx.addMessage({ role: 'user', content: 'wait' });
        for await (const _ of adapter.chat({ chatCtx }));

        expect(await values(graph)).toEqual({
          messages: ['hi', 'step 1', 'wait', 'step 2'],
          bookingStep: 2,
          log: ['hi', 'wait'],
        });
      });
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
