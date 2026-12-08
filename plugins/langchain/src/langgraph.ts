// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { AIMessage, type BaseMessage, HumanMessage, SystemMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import {
  type APIConnectOptions,
  DEFAULT_API_CONNECT_OPTIONS,
  llm,
  shortuuid,
} from '@livekit/agents';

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
  getState(config: RunnableConfig): Promise<{ values: unknown }>;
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

  constructor(
    adapter: LLMAdapter<ContextT>,
    opts: LLMAdapterOptions<ContextT>,
    { chatCtx, connOptions }: { chatCtx: llm.ChatContext; connOptions: APIConnectOptions },
  ) {
    super(adapter, { chatCtx, connOptions });
    this.#opts = opts;
  }

  protected async run(): Promise<void> {
    const { graph, config, context, subgraphs, streamMode } = this.#opts;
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

    const stream = await graph.stream(await this.#toState(), {
      ...config,
      context,
      streamMode,
      subgraphs,
      signal: this.abortController.signal,
    });

    try {
      for await (let item of stream) {
        // [namespace, data] or, with several modes, [namespace, mode, data]
        if (subgraphs) item = multi ? (item as unknown[]).slice(1) : (item as unknown[])[1];
        const [mode, data] = multi ? (item as [string, unknown]) : [streamMode, item];

        let payload: unknown;
        if (mode === 'custom') {
          payload = data;
        } else if (mode === 'messages') {
          // [token, metadata]; only AI text is spoken
          const token = (data as unknown[])[0];
          if (!AIMessage.isInstance(token)) continue;
          const u = token.usage_metadata;
          if (u) {
            hasUsage = true;
            usage.promptTokens += u.input_tokens;
            usage.completionTokens += u.output_tokens;
            usage.totalTokens += u.total_tokens;
            usage.promptCachedTokens += u.input_token_details?.cache_read ?? 0;
            usage.cacheCreationTokens! += u.input_token_details?.cache_creation ?? 0;
            usage.reasoningTokens! += u.output_token_details?.reasoning ?? 0;
          }
          payload = token;
        } else {
          continue;
        }

        const chunk = toChatChunk(payload);
        if (chunk) this.queue.put(chunk);
      }
    } catch (e) {
      // closing the stream aborts the graph run; that is not an error
      if (this.abortController.signal.aborted) return;
      throw e;
    }

    if (hasUsage) this.queue.put({ id: shortuuid('LC_'), usage });
  }

  /** Converts the chat context to the graph's `{ messages }` input. */
  async #toState(): Promise<{ messages: BaseMessage[] }> {
    // A checkpointed graph already stores its own replies, and the chat context's copies have
    // different ids, so the messages reducer would keep both. Each stored reply absorbs at most
    // one copy, in order; an interrupted copy is a prefix of the stored reply. Other assistant
    // turns (e.g. session.say()) are sent.
    const graphReplies = await this.#graphReplies();
    let nextReply = 0;
    const messages: BaseMessage[] = [];
    for (const msg of this.chatCtx.items) {
      if (msg.type !== 'message') continue;
      const content = msg.rawTextContent;
      if (!content) continue;
      const id = msg.id;
      if (msg.role === 'assistant') {
        const match = graphReplies.findIndex((r, i) => i >= nextReply && r.startsWith(content));
        if (match === -1) messages.push(new AIMessage({ content, id }));
        else nextReply = match + 1;
      } else if (msg.role === 'user') {
        messages.push(new HumanMessage({ content, id }));
      } else if (msg.role === 'system' || msg.role === 'developer') {
        messages.push(new SystemMessage({ content, id }));
      }
    }
    return { messages };
  }

  /** Replies the graph produced itself, in order, as stored in its checkpoint. */
  async #graphReplies(): Promise<string[]> {
    const { graph, config } = this.#opts;
    if (!graph.checkpointer || typeof graph.checkpointer !== 'object') return [];
    const snapshot = await graph.getState(config ?? {});
    const stored = (snapshot.values as { messages?: unknown[] } | undefined)?.messages ?? [];
    const sentIds = new Set(this.chatCtx.items.map((item) => item.id));
    return stored.flatMap((m) =>
      AIMessage.isInstance(m) &&
      typeof m.content === 'string' &&
      m.content &&
      !(m.id && sentIds.has(m.id))
        ? [m.content]
        : [],
    );
  }
}

function toChatChunk(payload: unknown): llm.ChatChunk | undefined {
  let id: string | undefined;
  let content: unknown;
  if (typeof payload === 'string') {
    content = payload;
  } else if (AIMessage.isInstance(payload)) {
    content = payload.text;
    id = payload.id;
  } else if (payload && typeof payload === 'object') {
    content = (payload as { content?: unknown }).content;
  }
  if (typeof content !== 'string' || !content) return undefined;
  return { id: id || shortuuid('LC_'), delta: { role: 'assistant', content } };
}
