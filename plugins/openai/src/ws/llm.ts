// SPDX-FileCopyrightText: 2025 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { APIConnectOptions } from '@livekit/agents';
import {
  APIConnectionError,
  APIStatusError,
  APITimeoutError,
  ConnectionPool,
  DEFAULT_API_CONNECT_OPTIONS,
  llm,
  stream,
  toError,
} from '@livekit/agents';
import type OpenAI from 'openai';
import { WebSocket } from 'ws';
import type { ChatModels, Reasoning } from '../models.js';
import { defaultReasoningEffort } from '../models.js';
import {
  ConversationState,
  type ConversationTurn,
  MAX_TOOL_OUTPUT_RECOVERIES,
  conversationLockedError,
  parseMissingToolOutputCallId,
} from '../responses/conversation.js';
import { toResponsesTools } from '../tool_utils.js';
import type {
  WsOutputItemDoneEvent,
  WsOutputTextDeltaEvent,
  WsResponseCompletedEvent,
  WsResponseCreateEvent,
  WsResponseCreatedEvent,
  WsResponseFailedEvent,
  WsResponseIncompleteEvent,
  WsServerEvent,
} from './types.js';
import { wsServerEventSchema } from './types.js';

const OPENAI_RESPONSES_WS_URL = 'wss://api.openai.com/v1/responses';

// OpenAI enforces a 60-minute maximum duration on Responses WebSocket connections.
const WS_MAX_SESSION_DURATION = 3_600_000;

/**
 * Build the Responses-API WebSocket URL.
 *
 * Includes the model on the upgrade URL for OpenAI-compatible gateways
 * (which can only see the URL at the WebSocket upgrade, not the subsequent
 * `response.create` frame) so they can route by model. OpenAI's native
 * endpoint gets the model in the `response.create` frame, so the query
 * parameter is intentionally omitted for direct connections.
 *
 * The scheme of `baseURL` is respected: `http://` maps to `ws://`
 * and `https://` maps to `wss://`.
 *
 * @internal
 */
export function buildResponsesWsUrl(baseURL: string | undefined, model: string): string {
  const normalizedBaseURL = baseURL?.replace(/^http(s?):/, 'ws$1:').replace(/\/+$/, '');
  const base = normalizedBaseURL
    ? normalizedBaseURL.endsWith('/responses')
      ? normalizedBaseURL
      : `${normalizedBaseURL}/responses`
    : OPENAI_RESPONSES_WS_URL;
  const url = new URL(base);
  if (url.hostname !== 'api.openai.com') {
    url.searchParams.set('model', model);
  }
  return url.toString();
}

// ============================================================================
// Internal: ResponsesWebSocket
//
// Wraps a single raw WebSocket connection.  Maintains a FIFO queue of
// StreamChannels — one per outstanding response.create request — and
// dispatches every incoming server-event to the front of the queue.
// A response is terminated (and its channel closed) when the service sends
// response.completed, response.failed, response.incomplete, or error.
//
// ============================================================================

export class ResponsesWebSocket {
  #ws: WebSocket;
  // FIFO queue: the front entry receives validated WsServerEvents for the in-flight response.
  #outputQueue: stream.StreamChannel<WsServerEvent>[] = [];

  constructor(ws: WebSocket) {
    this.#ws = ws;

    ws.on('message', (data: Buffer) => {
      const current = this.#outputQueue[0];
      if (!current) return;

      let raw: unknown;
      try {
        raw = JSON.parse(data.toString());
      } catch {
        return;
      }

      // Validate and type-narrow with Zod at write time so readers always
      // receive a fully-typed WsServerEvent.
      const parsed = wsServerEventSchema.safeParse(raw);
      if (!parsed.success) return;

      const event = parsed.data;
      void current.write(event);

      // Close and dequeue on any terminal event.
      if (
        event.type === 'response.completed' ||
        event.type === 'response.failed' ||
        event.type === 'response.incomplete' ||
        event.type === 'error'
      ) {
        void current.close();
        this.#outputQueue.shift();
      }
    });

    ws.on('close', () => {
      // If the WebSocket closes while requests are still in flight, synthesise
      // a typed error event so all readers can handle it cleanly.
      for (const current of this.#outputQueue) {
        if (!current.closed) {
          const closeError: WsServerEvent = {
            type: 'error',
            error: {
              code: 'websocket_closed',
              message: 'OpenAI Responses WebSocket closed unexpectedly',
            },
          };
          void current.write(closeError).finally(() => void current.close());
        }
      }
      this.#outputQueue = [];
    });
  }

  /**
   * Send a response.create event.  Returns a typed `StreamChannel<WsServerEvent>`
   * that yields validated server events until the response terminates.
   */
  sendRequest(payload: WsResponseCreateEvent): stream.StreamChannel<WsServerEvent> {
    if (this.#ws.readyState !== WebSocket.OPEN) {
      throw new APIConnectionError({
        message: `OpenAI Responses WebSocket is not open (state ${getWebSocketStateLabel(this.#ws.readyState)})`,
        options: { retryable: true },
      });
    }

    const channel = stream.createStreamChannel<WsServerEvent>();
    this.#outputQueue.push(channel);
    this.#ws.send(JSON.stringify(payload));
    return channel;
  }

  close(): void {
    // Drain pending channels before closing the socket.
    for (const ch of this.#outputQueue) {
      void ch.close();
    }
    this.#outputQueue = [];
    this.#ws.close();
  }
}

// ============================================================================
// LLMOptions
// ============================================================================

export interface WSLLMOptions {
  model: string | ChatModels;
  apiKey?: string;
  baseURL?: string;
  temperature?: number;
  parallelToolCalls?: boolean;
  toolChoice?: llm.ToolChoice;
  store?: boolean;
  metadata?: Record<string, string>;
  strictToolSchema?: boolean;
  /** Specifies the processing tier (e.g. 'auto', 'default', 'priority', 'flex'). */
  serviceTier?: string;
  /** Upper bound for the number of tokens that can be generated for a response. */
  maxOutputTokens?: number;
  /** Configuration options for reasoning models. */
  reasoning?: Reasoning | null;
  /**
   * OpenAI Conversations API conversation ID. When set, every response is stored in this
   * conversation and OpenAI supplies the prior turns server-side, so each request only carries
   * the items the conversation does not hold yet. System instructions are sent through the
   * request's `instructions` field so they are not persisted into the conversation.
   *
   * OpenAI stores a response as soon as it completes, even if the agent then discards it. Disable
   * `turnHandling.preemptiveGeneration` on the session so speculative replies are not stored. A
   * reply the user interrupts stays in the conversation in full, and the next request waits for it
   * to finish generating, because OpenAI locks the conversation until then. Chat history
   * summarization (e.g. in `TaskGroup`) is skipped, since OpenAI keeps the original turns.
   *
   * Every request this instance makes is stored, so do not share it with other sessions or with
   * features that send their own prompts, such as answering machine detection.
   * Mutually exclusive with `previous_response_id` chaining.
   */
  conversation?: string;
}

const defaultLLMOptions: WSLLMOptions = {
  model: 'gpt-4.1',
  apiKey: process.env.OPENAI_API_KEY,
  strictToolSchema: true,
};

// ============================================================================
// LLM
// ============================================================================

export class WSLLM extends llm.LLM {
  #opts: WSLLMOptions;
  #pool: ConnectionPool<ResponsesWebSocket>;
  #prevResponseId = '';
  #prevChatCtx: llm.ChatContext | null = null;
  #pendingToolCalls = new Set<string>();
  #conversation?: ConversationState;

  /**
   * Create a new instance of the OpenAI Responses API WebSocket LLM.
   *
   * @remarks
   * `apiKey` must be set to your OpenAI API key, either using the argument or
   * by setting the `OPENAI_API_KEY` environment variable.
   *
   * A persistent WebSocket connection to `/v1/responses` is maintained and
   * reused across turns, reducing per-turn continuation overhead for
   * tool-call-heavy workflows.
   */
  constructor(opts: Partial<WSLLMOptions> = defaultLLMOptions) {
    super();

    this.#opts = { ...defaultLLMOptions, ...opts };
    if (this.#opts.reasoning === undefined) {
      const effort = defaultReasoningEffort(this.#opts.model);
      if (effort !== undefined) {
        this.#opts.reasoning = { effort };
      }
    }

    if (this.#opts.conversation) {
      this.#conversation = new ConversationState(this.#opts.conversation);
    }

    if (!this.#opts.apiKey) {
      throw new Error('OpenAI API key is required, whether as an argument or as $OPENAI_API_KEY');
    }

    this.#pool = new ConnectionPool<ResponsesWebSocket>({
      maxSessionDuration: WS_MAX_SESSION_DURATION,
      connectCb: async (timeoutMs: number) => {
        const wsUrl = buildResponsesWsUrl(this.#opts.baseURL, String(this.#opts.model));
        const ws = await connectWs(wsUrl, this.#opts.apiKey!, timeoutMs);
        return new ResponsesWebSocket(ws);
      },
      closeCb: async (conn: ResponsesWebSocket) => {
        conn.close();
      },
    });
  }

  label(): string {
    return 'openai.ws.LLM';
  }

  get model(): string {
    return this.#opts.model;
  }

  /** @internal */
  override get _storesHistory(): boolean {
    return this.#conversation !== undefined;
  }

  prewarm(): void {
    this.#pool.prewarm();
  }

  async close(): Promise<void> {
    await this.#pool.close();
  }

  override async aclose(): Promise<void> {
    await this.close();
  }

  /** Called by LLMStream once response.completed fires to atomically persist both the
   *  response ID and its corresponding chat context for the next turn's diff. */
  _onResponseCompleted(responseId: string, chatCtx: llm.ChatContext): void {
    this.#prevResponseId = responseId;
    this.#prevChatCtx = chatCtx;
  }

  _setPendingToolCalls(callIds: Set<string>): void {
    this.#pendingToolCalls = callIds;
  }

  chat({
    chatCtx,
    toolCtx: toolCtxInput,
    connOptions = DEFAULT_API_CONNECT_OPTIONS,
    parallelToolCalls,
    toolChoice,
    extraKwargs,
  }: {
    chatCtx: llm.ChatContext;
    toolCtx?: llm.ToolContextLike;
    connOptions?: APIConnectOptions;
    parallelToolCalls?: boolean;
    toolChoice?: llm.ToolChoice;
    extraKwargs?: Record<string, unknown>;
  }): WSLLMStream {
    const toolCtx = llm.toToolContext(toolCtxInput);
    const modelOptions: Record<string, unknown> = { ...(extraKwargs ?? {}) };

    parallelToolCalls =
      parallelToolCalls !== undefined ? parallelToolCalls : this.#opts.parallelToolCalls;
    if (
      toolCtx &&
      Object.keys(toolCtx.functionTools).length > 0 &&
      parallelToolCalls !== undefined
    ) {
      modelOptions.parallel_tool_calls = parallelToolCalls;
    }

    toolChoice =
      toolChoice !== undefined ? toolChoice : (this.#opts.toolChoice as llm.ToolChoice | undefined);
    if (toolChoice) {
      modelOptions.tool_choice = toolChoice;
    }

    if (this.#opts.temperature !== undefined) {
      modelOptions.temperature = this.#opts.temperature;
    }

    if (this.#opts.store !== undefined) {
      modelOptions.store = this.#opts.store;
    }

    if (this.#opts.metadata) {
      modelOptions.metadata = this.#opts.metadata;
    }

    if (this.#opts.serviceTier) {
      modelOptions.service_tier = this.#opts.serviceTier;
    }

    if (this.#opts.maxOutputTokens !== undefined) {
      modelOptions.max_output_tokens = this.#opts.maxOutputTokens;
    }

    if (this.#opts.reasoning !== undefined) {
      modelOptions.reasoning = this.#opts.reasoning;
    }

    let inputChatCtx = chatCtx;
    let prevResponseId: string | undefined;
    const canUseStoredResponse = modelOptions.store !== false;

    if (this.#conversation) {
      // The conversation holds prior turns server-side; previous_response_id must not be sent.
      // The input is built when the turn starts, so keep the context as it is now.
      inputChatCtx = new llm.ChatContext([...chatCtx.items]);
    } else if (canUseStoredResponse && this.#prevChatCtx && this.#prevResponseId) {
      const diff = llm.computeChatCtxDiff(this.#prevChatCtx, chatCtx);
      const lastPrevItemId = this.#prevChatCtx.items.at(-1)?.id ?? null;

      if (
        diff.toRemove.length === 0 &&
        diff.toUpdate.length === 0 &&
        diff.toCreate.length > 0 &&
        diff.toCreate[0]![0] === lastPrevItemId
      ) {
        // All new items are appended after the tail of the previous context —
        // safe to send only the incremental input with previous_response_id,
        // but only if all pending tool calls from the previous response have
        // their corresponding function_call_output in the new items.
        const newItemIds = new Set(diff.toCreate.map(([, id]) => id));
        const newItems = chatCtx.items.filter((item: llm.ChatItem) => newItemIds.has(item.id));
        const pendingToolCallsCompleted = this.#pendingToolCallsCompleted(newItems);
        if (pendingToolCallsCompleted) {
          inputChatCtx = new llm.ChatContext(newItems);
          prevResponseId = this.#prevResponseId;
        }
      }
      // Otherwise: items were removed or inserted mid-history — fall back to
      // sending the full context with no previous_response_id.
    }

    return new WSLLMStream(this, {
      pool: this.#pool,
      model: this.#opts.model,
      chatCtx: inputChatCtx,
      fullChatCtx: chatCtx,
      toolCtx,
      connOptions,
      modelOptions,
      prevResponseId,
      strictToolSchema: this.#opts.strictToolSchema ?? true,
      conversation: this.#conversation,
    });
  }

  #pendingToolCallsCompleted(items: llm.ChatItem[]): boolean {
    if (this.#pendingToolCalls.size === 0) return true;
    const completedCallIds = new Set(
      items
        .filter((item): item is llm.FunctionCallOutput => item.type === 'function_call_output')
        .map((item) => item.callId),
    );
    return [...this.#pendingToolCalls].every((callId) => completedCallIds.has(callId));
  }
}

// ============================================================================
// WsLLMStream
// ============================================================================

export class WSLLMStream extends llm.LLMStream {
  #llm: WSLLM;
  #pool: ConnectionPool<ResponsesWebSocket>;
  #model: string | ChatModels;
  #modelOptions: Record<string, unknown>;
  #strictToolSchema: boolean;
  #prevResponseId?: string;
  /** Full chat context — used as fallback when previous_response_id is stale. */
  #fullChatCtx: llm.ChatContext;
  #responseId = '';
  #pendingToolCalls = new Set<string>();
  /**
   * Whether this attempt may still be retried. Cleared once generation reaches the
   * caller, which a retry would duplicate. Held on the instance because the loop
   * that reads chunks sits in #runWithConn, one call down from run().
   */
  #retryable = true;
  /** Set in Conversations API mode; orders the turns and tracks what the server stored. */
  #conversation?: ConversationState;
  /** The turn being sent in Conversations API mode; owns the request input. */
  #conversationTurn?: ConversationTurn;

  constructor(
    llm: WSLLM,
    {
      pool,
      model,
      chatCtx,
      fullChatCtx,
      toolCtx,
      connOptions,
      modelOptions,
      prevResponseId,
      strictToolSchema,
      conversation,
    }: {
      pool: ConnectionPool<ResponsesWebSocket>;
      model: string | ChatModels;
      chatCtx: llm.ChatContext;
      fullChatCtx: llm.ChatContext;
      toolCtx?: llm.ToolContext;
      connOptions: APIConnectOptions;
      modelOptions: Record<string, unknown>;
      prevResponseId?: string;
      strictToolSchema: boolean;
      conversation?: ConversationState;
    },
  ) {
    super(llm, { chatCtx, toolCtx, connOptions });
    this.#llm = llm;
    this.#pool = pool;
    this.#model = model;
    this.#modelOptions = modelOptions;
    this.#strictToolSchema = strictToolSchema;
    this.#prevResponseId = prevResponseId;
    this.#fullChatCtx = fullChatCtx;
    this.#conversation = conversation;
  }

  protected async run(): Promise<void> {
    if (!this.#conversation) return this.#request();
    await this.#conversation.runTurn(this.chatCtx, this.abortController.signal, (turn) => {
      this.#conversationTurn = turn;
      return this.#request();
    });
  }

  async #request(): Promise<void> {
    this.#retryable = true;
    let responseError: APIStatusError | undefined;

    try {
      await this.#pool.withConnection(async (conn: ResponsesWebSocket) => {
        let result = await this.#runWithConn(conn, this.chatCtx, this.#prevResponseId);

        if (this.#conversationTurn) {
          // `true` here means a missing tool output was patched into the turn; resend it.
          for (let i = 0; result === true && i < MAX_TOOL_OUTPUT_RECOVERIES; i++) {
            this.#retryable = true;
            result = await this.#runWithConn(conn, this.chatCtx, undefined);
          }
          if (result instanceof APIStatusError) responseError = result;
          return;
        }

        if (result instanceof APIStatusError) {
          responseError = result;
          return;
        }

        if (result) {
          // previous_response_id was evicted from the server-side cache.
          // Retry once on the same connection with the full context and no ID.
          this.#retryable = true;
          const retryResult = await this.#runWithConn(conn, this.#fullChatCtx, undefined);
          if (retryResult instanceof APIStatusError) {
            responseError = retryResult;
          }
        }
      });
      if (responseError) throw responseError;
    } catch (error) {
      if (
        error instanceof APIStatusError ||
        error instanceof APITimeoutError ||
        error instanceof APIConnectionError
      ) {
        throw error;
      }
      throw new APIConnectionError({
        message: toError(error).message,
        options: { retryable: this.#retryable },
      });
    }
  }

  /**
   * Execute a single response.create round-trip on the given connection.
   * Returns `true` when the caller should retry: with the full chat context after
   * `previous_response_not_found`, or with the patched turn in Conversations mode.
   */
  async #runWithConn(
    conn: ResponsesWebSocket,
    chatCtx: llm.ChatContext,
    prevResponseId: string | undefined,
  ): Promise<boolean | APIStatusError> {
    this.#conversationTurn?.resetOutput();
    const messages = this.#conversationTurn
      ? await this.#conversationTurn.toInput()
      : ((await chatCtx.toProviderFormat(
          'openai.responses',
        )) as OpenAI.Responses.ResponseInputItem[]);

    const tools = this.toolCtx ? toResponsesTools(this.toolCtx, this.#strictToolSchema) : undefined;

    const requestOptions: Record<string, unknown> = this.#conversationTurn
      ? this.#conversationTurn.withConversation(this.#modelOptions)
      : { ...this.#modelOptions };
    if (!tools) {
      delete requestOptions.tool_choice;
    }

    const payload: WsResponseCreateEvent = {
      type: 'response.create',
      model: this.#model as string,
      input: messages as unknown[],
      tools: (tools ?? []) as unknown[],
      ...(prevResponseId ? { previous_response_id: prevResponseId } : {}),
      ...requestOptions,
    };

    let channel: stream.StreamChannel<WsServerEvent>;
    try {
      channel = conn.sendRequest(payload);
    } catch (error) {
      if (error instanceof APIConnectionError) {
        conn.close();
        this.#pool.invalidate();
      }
      throw error;
    }
    const reader = channel.stream().getReader();

    // Events are already Zod-validated by ResponsesWebSocket before being
    // written to the channel, so no re-parsing is needed here.
    try {
      while (true) {
        const { done, value: event } = await reader.read();
        if (done) break;

        let chunk: llm.ChatChunk | undefined;

        switch (event.type) {
          case 'error': {
            const retry = this.#handleError(event, conn);
            if (retry) return retry;
            break;
          }
          case 'response.created':
            this.#handleResponseCreated(event);
            break;
          case 'response.output_item.done':
            chunk = this.#handleOutputItemDone(event);
            break;
          case 'response.output_text.delta':
            chunk = this.#handleOutputTextDelta(event);
            break;
          case 'response.completed':
            chunk = this.#handleResponseCompleted(event);
            break;
          case 'response.failed':
            this.#handleResponseFailed(event);
            break;
          case 'response.incomplete':
            return this.#handleResponseIncomplete(event);
          default:
            break;
        }

        if (chunk) {
          this.queue.put(chunk);
          if (llm.hasResponse(chunk)) {
            this.#retryable = false;
          }
        }
      }
    } finally {
      reader.releaseLock();
    }

    return false;
  }

  /**
   * Returns `true` when the caller should retry with full context
   * (`previous_response_not_found`), or an error that leaves the connection usable. Throws for
   * all other errors.
   */
  #handleError(
    event: WsServerEvent & { type: 'error' },
    conn: ResponsesWebSocket,
  ): boolean | APIStatusError {
    const code = event.error?.code ?? event.code;

    if (code === 'previous_response_not_found') {
      // The server-side in-memory cache was evicted (e.g. after a failed turn
      // or reconnect). Signal the caller to retry with the full context.
      return true;
    }

    const missingToolCallId = parseMissingToolOutputCallId(event.error?.message ?? event.message);
    if (missingToolCallId && this.#conversationTurn?.recoverMissingToolOutput(missingToolCallId)) {
      // The conversation holds a function call with no output (e.g. left by an earlier agent
      // process). Answer it with a placeholder and resend; nothing has reached the caller yet.
      return true;
    }

    const lockedError = conversationLockedError(code, event.error?.message ?? event.message);
    if (lockedError) return lockedError;

    if (code === 'websocket_connection_limit_reached' || code === 'websocket_closed') {
      // Transient connection issue (timeout, network drop, or 60-min limit).
      // Evict this connection so the pool opens a fresh one on retry.
      conn.close();
      this.#pool.invalidate();
      throw new APIConnectionError({
        message: event.error?.message ?? `WebSocket closed (${code})`,
        options: { retryable: this.#retryable },
      });
    }

    throw new APIStatusError({
      message: event.error?.message ?? event.message ?? 'Unknown error from OpenAI Responses WS',
      options: {
        statusCode: event.status ?? -1,
        retryable: false,
      },
    });
  }

  #handleResponseCreated(event: WsResponseCreatedEvent): void {
    this.#responseId = event.response.id;
  }

  #handleOutputItemDone(event: WsOutputItemDoneEvent): llm.ChatChunk | undefined {
    if (event.item.type === 'function_call') {
      this.#pendingToolCalls.add(event.item.call_id);
      this.#conversationTurn?.recordFunctionCall(event.item.call_id);
      return {
        id: this.#responseId,
        delta: {
          role: 'assistant',
          content: undefined,
          toolCalls: [
            llm.FunctionCall.create({
              callId: event.item.call_id,
              name: event.item.name,
              args: event.item.arguments,
            }),
          ],
        },
      };
    } else if (event.item.type === 'message' && event.item.phase !== undefined) {
      return {
        id: this.#responseId,
        delta: {
          role: 'assistant',
          content: undefined,
          extra: { openai: { phase: event.item.phase } },
        },
      };
    }
    return undefined;
  }

  #handleOutputTextDelta(event: WsOutputTextDeltaEvent): llm.ChatChunk {
    this.#conversationTurn?.recordText(event.delta);
    return {
      id: this.#responseId,
      delta: {
        role: 'assistant',
        content: event.delta,
      },
    };
  }

  #handleResponseCompleted(event: WsResponseCompletedEvent): llm.ChatChunk | undefined {
    if (this.#conversationTurn) {
      this.#conversationTurn.commit();
    } else {
      this.#llm._onResponseCompleted(event.response.id, this.#fullChatCtx);
      this.#llm._setPendingToolCalls(this.#pendingToolCalls);
    }

    if (event.response.usage) {
      return {
        id: this.#responseId,
        usage: {
          completionTokens: event.response.usage.output_tokens,
          promptTokens: event.response.usage.input_tokens,
          promptCachedTokens: event.response.usage.input_tokens_details.cached_tokens,
          totalTokens: event.response.usage.total_tokens,
          serviceTier: event.response.service_tier ?? undefined,
        },
      };
    }
    return undefined;
  }

  #handleResponseFailed(event: WsResponseFailedEvent): void {
    throw new APIStatusError({
      message: event.response?.error?.message ?? 'Response failed',
      options: { statusCode: -1, retryable: false },
    });
  }

  #handleResponseIncomplete(event: WsResponseIncompleteEvent): APIStatusError {
    return new APIStatusError({
      message: `response incomplete: ${event.response.incomplete_details?.reason ?? 'reason unavailable'}`,
      options: { statusCode: -1, retryable: false },
    });
  }
}

// ============================================================================
// Internal helpers
// ============================================================================

async function connectWs(url: string, apiKey: string, timeoutMs: number): Promise<WebSocket> {
  return new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(url, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });

    let settled = false;

    const timer = setTimeout(() => {
      settled = true;
      ws.close();
      reject(
        new APIConnectionError({ message: 'Timeout connecting to OpenAI Responses WebSocket' }),
      );
    }, timeoutMs);

    ws.once('open', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ws);
    });

    ws.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(
        new APIConnectionError({
          message: `Error connecting to OpenAI Responses WebSocket: ${err.message}`,
        }),
      );
    });

    ws.once('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(
        new APIConnectionError({
          message: `OpenAI Responses WebSocket closed unexpectedly during connect (code ${code})`,
        }),
      );
    });
  });
}

function getWebSocketStateLabel(readyState: number): string {
  switch (readyState) {
    case WebSocket.CONNECTING:
      return 'CONNECTING';
    case WebSocket.OPEN:
      return 'OPEN';
    case WebSocket.CLOSING:
      return 'CLOSING';
    case WebSocket.CLOSED:
      return 'CLOSED';
    default:
      return `UNKNOWN:${readyState}`;
  }
}
