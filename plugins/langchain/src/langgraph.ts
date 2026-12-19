// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import { awaitAllCallbacks } from '@langchain/core/callbacks/promises';
import {
  AIMessage,
  type BaseMessage,
  HumanMessage,
  type MessageContent,
  SystemMessage,
  type UsageMetadata,
} from '@langchain/core/messages';
import { type RunnableConfig, mergeConfigs } from '@langchain/core/runnables';
import {
  type APIConnectOptions,
  DEFAULT_API_CONNECT_OPTIONS,
  llm,
  shortuuid,
} from '@livekit/agents';
import { randomUUID } from 'node:crypto';

/**
 * LangGraph stream modes the adapter can turn into speech.
 *
 * @public
 */
export type StreamMode = 'messages' | 'custom';

const SUPPORTED_MODES: readonly string[] = ['messages', 'custom'];

/**
 * The parts of a compiled LangGraph graph the adapter uses. `CompiledStateGraph`, `Pregel` and
 * `RemoteGraph` all satisfy it.
 *
 * @public
 */
export interface LangGraphLike {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  stream(input: any, options?: any): Promise<AsyncIterable<unknown>>;
  getState(config: RunnableConfig): Promise<{ values: unknown; config?: RunnableConfig }>;
  checkpointer?: unknown;
}

/**
 * Options for {@link LLMAdapter}.
 *
 * @public
 */
export interface LLMAdapterOptions<ContextT = unknown> {
  /** The compiled graph to run on each turn. */
  graph: LangGraphLike;
  /** Config passed to every graph run, e.g. `{ configurable: { thread_id } }`. */
  config?: RunnableConfig;
  /** LangGraph runtime context passed to every graph run. */
  context?: ContextT;
  /** Also stream output from subgraphs. Defaults to `false`. */
  subgraphs?: boolean;
  /** Which LangGraph stream modes to speak. Defaults to `'messages'`. */
  streamMode?: StreamMode | StreamMode[];
}

/** What an adapter knows about its checkpointed graph's thread, by LiveKit message id. */
interface ThreadState {
  /** Messages sent as graph input, with the text that was sent. */
  sent: Map<string, string>;
  /** Assistant copies matched to a stored graph reply, with that reply's id. */
  absorbed: Map<string, string>;
  /** The last run, if it was aborted after the graph started. */
  aborted?: {
    /** The checkpoint the run started from; `undefined` if the thread was empty. */
    checkpointId?: string;
    /** The user message the run answered. */
    userId: string;
  };
  /**
   * Resolves once the last run has finished its bookkeeping and the graph has finished writing
   * checkpoints. Runs on one thread wait for it, so they never overlap.
   */
  settled: Promise<void>;
}

const newThreadState = (): ThreadState => ({
  sent: new Map(),
  absorbed: new Map(),
  settled: Promise.resolve(),
});

/** Channels that replace their value on each write instead of merging into it. */
const REPLACING_CHANNELS = new Set([
  'LastValue',
  'LastValueAfterFinish',
  'AnyValue',
  'EphemeralValue',
  'UntrackedValue',
]);

// ponytail: a graph run that never reports its end (a custom `LangGraphLike`) holds the next run
// for at most this long.
const SETTLE_TIMEOUT_MS = 5000;

// kept outside the classes so it is not part of the public API
const threadByAdapter = new WeakMap<llm.LLM, ThreadState>();

/**
 * Wraps a LangGraph graph as a LiveKit LLM. Tools run inside the graph, so tools passed to
 * `chat()` are ignored.
 *
 * @public
 */
export class LLMAdapter<ContextT = unknown> extends llm.LLM {
  #opts: Required<Pick<LLMAdapterOptions<ContextT>, 'graph' | 'subgraphs' | 'streamMode'>> &
    LLMAdapterOptions<ContextT>;

  constructor(opts: LLMAdapterOptions<ContextT>) {
    super();
    if (!opts?.graph) {
      throw new Error('LangGraph graph is required');
    }
    const streamMode = opts.streamMode ?? 'messages';
    const unsupported = [streamMode].flat().filter((m) => !SUPPORTED_MODES.includes(m));
    if (unsupported.length) {
      throw new Error(
        `Unsupported stream mode(s): ${unsupported.join(', ')}. Only ${SUPPORTED_MODES.join(', ')} are supported.`,
      );
    }
    this.#opts = { ...opts, subgraphs: opts.subgraphs ?? false, streamMode };
    threadByAdapter.set(this, newThreadState());
  }

  label(): string {
    return 'langchain.LLMAdapter';
  }

  get provider(): string {
    return 'LangChain';
  }

  chat({
    chatCtx,
    connOptions = DEFAULT_API_CONNECT_OPTIONS,
  }: {
    chatCtx: llm.ChatContext;
    toolCtx?: llm.ToolContextLike;
    connOptions?: APIConnectOptions;
    parallelToolCalls?: boolean;
    toolChoice?: llm.ToolChoice;
    extraKwargs?: Record<string, unknown>;
  }): LangGraphStream<ContextT> {
    return new LangGraphStream(this, this.#opts, { chatCtx, connOptions });
  }
}

/**
 * One graph run, streamed as `ChatChunk`s.
 *
 * @public
 */
export class LangGraphStream<ContextT = unknown> extends llm.LLMStream {
  #opts: LLMAdapterOptions<ContextT>;
  #thread: ThreadState;

  constructor(
    adapter: LLMAdapter<ContextT>,
    opts: LLMAdapterOptions<ContextT>,
    { chatCtx, connOptions }: { chatCtx: llm.ChatContext; connOptions: APIConnectOptions },
  ) {
    super(adapter, { chatCtx, connOptions });
    this.#opts = opts;
    this.#thread = threadByAdapter.get(adapter) ?? newThreadState();
  }

  protected async run(): Promise<void> {
    const { graph, config } = this.#opts;
    if (!hasCheckpointer(graph)) return this.#stream(graph, config, undefined);

    // A cancelled run keeps writing checkpoints after it is closed, so the next run on the thread
    // waits for it before choosing where to start.
    const previous = this.#thread.settled;
    let settle!: () => void;
    this.#thread.settled = new Promise((resolve) => (settle = resolve));
    // a fresh id per run: a config's fixed `runId` would let a late run's end settle the next one
    const tracker = trackRun(randomUUID());
    try {
      await previous;
      // cancelled while it waited: the graph never sees this turn
      if (this.abortController.signal.aborted) return;
      await this.#stream(graph, config, tracker);
    } finally {
      void tracker.settled().then(settle);
    }
  }

  /** Runs the graph once. `tracker` is set for a checkpointed graph. */
  async #stream(
    graph: LangGraphLike,
    config: RunnableConfig | undefined,
    tracker: RunTracker | undefined,
  ): Promise<void> {
    const checkpointed = tracker !== undefined;
    const { context, subgraphs, streamMode } = this.#opts;
    const multi = Array.isArray(streamMode);
    const usage: llm.CompletionUsage = {
      completionTokens: 0,
      promptTokens: 0,
      promptCachedTokens: 0,
      cacheCreationTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
    };
    let hasUsage = false;
    let input: GraphInput | undefined;
    let start: { config?: RunnableConfig; values?: unknown; checkpointId?: string } = { config };

    try {
      if (checkpointed) start = await this.#startPoint();
      // cancelled while reading the thread: nothing was sent, so there is nothing to undo
      if (this.abortController.signal.aborted) return;
      input = this.#toInput(checkpointed && !replacesMessages(graph), start.values);
      const runConfig = tracker
        ? mergeConfigs(start.config, { callbacks: [tracker.handler], runId: tracker.runId })
        : start.config;
      tracker?.start();
      const stream = await graph
        .stream(
          { messages: input.messages },
          { ...runConfig, context, streamMode, subgraphs, signal: this.abortController.signal },
        )
        .catch((e: unknown) => {
          // rejected before the run began (e.g. input validation): nothing will be written
          if (!this.abortController.signal.aborted) tracker?.rejectedBeforeStart();
          throw e;
        });
      this.#thread.aborted = undefined;

      for await (let item of stream) {
        // [namespace, data] or, with several modes, [namespace, mode, data]
        if (subgraphs) item = multi ? (item as unknown[]).slice(1) : (item as unknown[])[1];
        const [mode, data] = multi ? (item as [string, unknown]) : [streamMode, item];

        let out: Spoken | undefined;
        if (mode === 'custom') {
          out = customOutput(data);
        } else if (mode === 'messages') {
          // [token, metadata]; only AI text is spoken
          out = aiOutput((data as unknown[])[0]);
          const u = out?.usage;
          if (u) {
            hasUsage = true;
            usage.promptTokens += u.input_tokens;
            usage.completionTokens += u.output_tokens;
            usage.totalTokens += u.total_tokens;
            usage.promptCachedTokens += u.input_token_details?.cache_read ?? 0;
            usage.cacheCreationTokens! += u.input_token_details?.cache_creation ?? 0;
            usage.reasoningTokens! += u.output_token_details?.reasoning ?? 0;
          }
        }

        if (out?.text) {
          this.queue.put({
            id: out.id || shortuuid('LC_'),
            delta: { role: 'assistant', content: out.text },
          });
        }
      }
    } catch (e) {
      // closing the stream aborts the graph run at any point, including before its first event;
      // that is not an error
      if (!this.abortController.signal.aborted) throw e;
    }

    if (hasUsage) this.queue.put({ id: shortuuid('LC_'), usage });

    if (this.abortController.signal.aborted) {
      // Nothing is recorded: the run may not have stored its input, so that input is sent again
      // next turn, and resending a message the graph still holds replaces it by id. The start
      // point is kept so the next run can undo this one if the session discards it.
      if (checkpointed && input?.userId) {
        this.#thread.aborted = { checkpointId: start.checkpointId, userId: input.userId };
      }
      return;
    }
    for (const [id, text] of input!.sent) this.#thread.sent.set(id, text);
    for (const [id, replyId] of input!.absorbed) this.#thread.absorbed.set(id, replyId);
  }

  /**
   * Where a checkpointed graph's run starts. Normally that is the thread's latest checkpoint. If
   * the last run was aborted and the session has since dropped its user message (preemptive
   * generation on a transcript that changed), the run starts from the checkpoint before that run
   * instead, which undoes everything it stored, in every state field. A thread that was empty
   * before that run is cleared.
   */
  async #startPoint(): Promise<{
    config?: RunnableConfig;
    values: unknown;
    checkpointId?: string;
  }> {
    const { graph, config } = this.#opts;
    const aborted = this.#thread.aborted;
    if (aborted && !this.chatCtx.items.some((item) => item.id === aborted.userId)) {
      if (aborted.checkpointId) {
        const forked: RunnableConfig = {
          ...config,
          configurable: { ...config?.configurable, checkpoint_id: aborted.checkpointId },
        };
        const snapshot = await graph.getState(forked);
        return { config: forked, values: snapshot.values, checkpointId: aborted.checkpointId };
      }
      const threadId = config?.configurable?.thread_id;
      const saver = graph.checkpointer as { deleteThread?: (threadId: string) => Promise<void> };
      if (threadId !== undefined && typeof saver.deleteThread === 'function') {
        await saver.deleteThread(String(threadId));
      }
    }
    const snapshot = await graph.getState(config ?? {});
    const checkpointId = snapshot.config?.configurable?.checkpoint_id;
    return {
      config,
      values: snapshot.values,
      checkpointId: typeof checkpointId === 'string' ? checkpointId : undefined,
    };
  }

  /**
   * Converts the chat context to the graph's `{ messages }` input. With `delta`, the graph merges
   * input into the messages it stores, so only what it doesn't hold is sent. Otherwise the whole
   * conversation is sent, as the input replaces what the graph stored.
   */
  #toInput(delta: boolean, stored: unknown): GraphInput {
    // A checkpointed graph already stores its own replies, and the chat context's copies have
    // different ids, so the messages reducer would keep both. Each stored reply absorbs at most
    // one copy, in order; an interrupted copy is a prefix of the stored reply. Other assistant
    // turns (e.g. session.say()) are sent.
    const graphReplies = delta ? this.#graphReplies(stored) : [];
    let nextReply = 0;
    const input: GraphInput = { messages: [], sent: [], absorbed: [] };
    const turn = lastTurn(this.chatCtx.items);
    for (const msg of this.chatCtx.items) {
      if (msg.type !== 'message') continue;
      const content = msg.rawTextContent;
      if (!content) continue;
      const id = msg.id;
      // A checkpointed graph keeps what it was given, or removed it on purpose, so only new
      // messages and messages whose text changed are sent.
      if (delta && (this.#thread.sent.get(id) === content || this.#thread.absorbed.has(id))) {
        continue;
      }
      if (msg.role === 'assistant') {
        const match = graphReplies.findIndex(
          (r, i) => i >= nextReply && r.text.startsWith(content),
        );
        if (match !== -1) {
          nextReply = match + 1;
          input.absorbed.push([id, graphReplies[match]!.id]);
          continue;
        }
        input.messages.push(new AIMessage({ content, id }));
      } else if (msg.role === 'user') {
        input.messages.push(new HumanMessage({ content, id }));
        if (msg === turn) input.userId = id;
      } else if (msg.role === 'system' || msg.role === 'developer') {
        input.messages.push(new SystemMessage({ content, id }));
      } else {
        continue;
      }
      input.sent.push([id, content]);
    }
    return input;
  }

  /**
   * Replies the graph produced itself, in order, as stored in its checkpoint. Replies that
   * already absorbed a copy are left out.
   */
  #graphReplies(values: unknown): { id: string; text: string }[] {
    const stored = (values as { messages?: unknown[] } | undefined)?.messages ?? [];
    const sentIds = new Set(this.chatCtx.items.map((item) => item.id));
    const absorbedIds = new Set(this.#thread.absorbed.values());
    return stored.flatMap((m) => {
      const ai = aiOutput(m);
      return ai?.text && ai.id && !sentIds.has(ai.id) && !absorbedIds.has(ai.id)
        ? [{ id: ai.id, text: ai.text }]
        : [];
    });
  }
}

interface GraphInput {
  messages: BaseMessage[];
  sent: [id: string, text: string][];
  absorbed: [id: string, replyId: string][];
  /** The user message the run answers, if the conversation ends with one. */
  userId?: string;
}

/**
 * The last conversational item: trailing system or developer messages (e.g. the expressive markup
 * guide) and handoff or config records are skipped. A user message here is the one the run answers.
 */
function lastTurn(items: llm.ChatItem[]): llm.ChatItem | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (item.type === 'agent_handoff' || item.type === 'agent_config_update') continue;
    if (item.type === 'message' && (item.role === 'system' || item.role === 'developer')) continue;
    return item;
  }
  return undefined;
}

interface RunTracker {
  runId: string;
  handler: BaseCallbackHandler;
  /** Marks that `graph.stream()` was called, so a graph run exists and will report its end. */
  start(): void;
  /**
   * Marks that `graph.stream()` rejected without an abort. If LangGraph never reported the run's
   * start, the run never began and nothing will be written.
   */
  rejectedBeforeStart(): void;
  /** Resolves once the graph run has ended and finished writing, or right away if it never started. */
  settled(): Promise<void>;
}

/** Tracks one graph run through its callbacks, which report its end after its last write. */
function trackRun(runId: string): RunTracker {
  // set when the graph is called, not from the start callback, which may be delivered late
  let started = false;
  let chainStarted = false;
  let end!: () => void;
  const ended = new Promise<void>((resolve) => (end = resolve));
  const handler = BaseCallbackHandler.fromMethods({
    handleChainStart: (_chain, _inputs, id) => {
      if (id === runId) chainStarted = true;
    },
    handleChainEnd: (_outputs, id) => {
      if (id === runId) end();
    },
    handleChainError: (_error, id) => {
      if (id === runId) end();
    },
  });
  return {
    runId,
    handler,
    start: () => {
      started = true;
    },
    rejectedBeforeStart: () => {
      // LangChain delivers callbacks from a background queue, so flush it before trusting that
      // the run never reported its start
      void awaitAllCallbacks().then(() => {
        if (!chainStarted) end();
      });
    },
    settled: () =>
      started
        ? new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, SETTLE_TIMEOUT_MS);
            timer.unref();
            void ended.then(() => {
              clearTimeout(timer);
              resolve();
            });
          })
        : Promise.resolve(),
  };
}

function replacesMessages(graph: LangGraphLike): boolean {
  const channels = (graph as { channels?: Record<string, { lc_graph_name?: string }> }).channels;
  const name = channels?.messages?.lc_graph_name;
  return name !== undefined && REPLACING_CHANNELS.has(name);
}

interface Spoken {
  text: string;
  id?: string;
  usage?: UsageMetadata;
}

function hasCheckpointer(graph: LangGraphLike): boolean {
  return !!graph.checkpointer && typeof graph.checkpointer === 'object';
}

/**
 * Reads an AI message: a LangChain message from a local graph, or the plain JSON a `RemoteGraph`
 * yields. Any other message type gives `undefined`.
 */
function aiOutput(msg: unknown): Spoken | undefined {
  if (AIMessage.isInstance(msg)) return { text: msg.text, id: msg.id, usage: msg.usage_metadata };
  if (!msg || typeof msg !== 'object') return undefined;
  const m = msg as { type?: unknown; content?: unknown; id?: unknown; usage_metadata?: unknown };
  if (m.type !== 'ai' && m.type !== 'AIMessageChunk') return undefined;
  return {
    text: new AIMessage({ content: (m.content ?? '') as MessageContent }).text,
    id: typeof m.id === 'string' ? m.id : undefined,
    usage: m.usage_metadata as UsageMetadata | undefined,
  };
}

/** Reads a `custom` mode payload: a string, an AI message, or an object with string `content`. */
function customOutput(payload: unknown): Spoken | undefined {
  if (typeof payload === 'string') return { text: payload };
  const ai = aiOutput(payload);
  if (ai) return ai;
  const content = (payload as { content?: unknown } | null | undefined)?.content;
  return typeof content === 'string' ? { text: content } : undefined;
}
