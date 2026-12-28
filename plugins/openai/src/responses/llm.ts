// SPDX-FileCopyrightText: 2025 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { APIConnectOptions } from '@livekit/agents';
import {
  APIConnectionError,
  APIStatusError,
  APITimeoutError,
  DEFAULT_API_CONNECT_OPTIONS,
  llm,
  log,
  toError,
} from '@livekit/agents';
import OpenAI from 'openai';
import type { ChatModels, Reasoning } from '../models.js';
import { defaultReasoningEffort } from '../models.js';
import { toResponsesTools } from '../tool_utils.js';
import { WSLLM } from '../ws/llm.js';
import {
  ConversationState,
  type ConversationTurn,
  MAX_TOOL_OUTPUT_RECOVERIES,
  conversationLockedError,
  parseMissingToolOutputCallId,
} from './conversation.js';

export interface LLMOptions {
  model: string | ChatModels;
  apiKey?: string;
  baseURL?: string;
  client?: OpenAI;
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
   */
  conversation?: string;

  /**
   * Whether to use the WebSocket API.
   * @default true
   */
  useWebSocket?: boolean;
}

type HttpLLMOptions = Omit<LLMOptions, 'useWebSocket'>;

const defaultLLMOptions: LLMOptions = {
  model: 'gpt-4.1',
  apiKey: process.env.OPENAI_API_KEY,
  strictToolSchema: true,
  useWebSocket: true,
};

class ResponsesHttpLLM extends llm.LLM {
  #client: OpenAI;
  #opts: HttpLLMOptions;
  #conversation?: ConversationState;

  constructor(opts: Partial<HttpLLMOptions> = defaultLLMOptions) {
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

    if (this.#opts.apiKey === undefined && this.#opts.client === undefined) {
      throw new Error('OpenAI API key is required, whether as an argument or as $OPENAI_API_KEY');
    }

    this.#client =
      this.#opts.client ||
      new OpenAI({
        baseURL: this.#opts.baseURL,
        maxRetries: 0,
        apiKey: this.#opts.apiKey,
      });
  }

  override label(): string {
    return 'openai.responses.LLM';
  }

  override get model(): string {
    return this.#opts.model;
  }

  /** @internal */
  override get _storesHistory(): boolean {
    return this.#conversation !== undefined;
  }

  override chat({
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
  }): ResponsesHttpLLMStream {
    const toolCtx = llm.toToolContext(toolCtxInput);
    const modelOptions: Record<string, unknown> = { ...(extraKwargs || {}) };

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

    return new ResponsesHttpLLMStream(this, {
      model: this.#opts.model,
      client: this.#client,
      // A conversation turn builds its input when it starts, so keep the context as it is now.
      chatCtx: this.#conversation ? new llm.ChatContext([...chatCtx.items]) : chatCtx,
      toolCtx,
      connOptions,
      modelOptions,
      strictToolSchema: this.#opts.strictToolSchema ?? true,
      conversation: this.#conversation,
    });
  }
}

class ResponsesHttpLLMStream extends llm.LLMStream {
  private model: string | ChatModels;
  private client: OpenAI;
  private modelOptions: Record<string, unknown>;
  private strictToolSchema: boolean;
  private responseId: string;
  private conversation?: ConversationState;
  private conversationTurn?: ConversationTurn;

  constructor(
    llm: ResponsesHttpLLM,
    {
      model,
      client,
      chatCtx,
      toolCtx,
      connOptions,
      modelOptions,
      strictToolSchema,
      conversation,
    }: {
      model: string | ChatModels;
      client: OpenAI;
      chatCtx: llm.ChatContext;
      toolCtx?: llm.ToolContext;
      connOptions: APIConnectOptions;
      modelOptions: Record<string, unknown>;
      strictToolSchema: boolean;
      conversation?: ConversationState;
    },
  ) {
    super(llm, { chatCtx, toolCtx, connOptions });
    this.model = model;
    this.client = client;
    this.modelOptions = modelOptions;
    this.strictToolSchema = strictToolSchema;
    this.responseId = '';
    this.conversation = conversation;
  }

  protected async run(): Promise<void> {
    if (!this.conversation) return this.request();
    await this.conversation.runTurn(this.chatCtx, this.abortController.signal, (turn) => {
      this.conversationTurn = turn;
      return this.request();
    });
  }

  private async request(): Promise<void> {
    let retryable = true;

    try {
      // TODO: support provider tools in the Responses schema.
      const tools = this.toolCtx
        ? toResponsesTools(this.toolCtx, this.strictToolSchema)
        : undefined;

      const requestOptions: Record<string, unknown> = this.conversationTurn
        ? this.conversationTurn.withConversation(this.modelOptions)
        : { ...this.modelOptions };
      if (!tools) {
        delete requestOptions.tool_choice;
      }

      const stream = await this.createResponse(tools, requestOptions);

      for await (const event of stream) {
        let chunk: llm.ChatChunk | undefined;

        switch (event.type) {
          case 'error':
            this.handleError(event);
            break;
          case 'response.created':
            this.handleResponseCreated(event);
            break;
          case 'response.output_item.done':
            chunk = this.handleResponseOutputItemDone(event);
            break;
          case 'response.output_text.delta':
            chunk = this.handleResponseOutputTextDelta(event);
            break;
          case 'response.completed':
            chunk = this.handleResponseCompleted(event);
            break;
          case 'response.failed':
            this.handleResponseFailed(event);
            break;
          case 'response.incomplete':
            this.handleResponseIncomplete(event);
            break;
        }

        if (chunk) {
          this.queue.put(chunk);
          // a retry only duplicates output the caller has already seen; the
          // stream-opening event and the usage-bearing one are neither
          if (llm.hasResponse(chunk)) {
            retryable = false;
          }
        }
      }
    } catch (error) {
      if (
        error instanceof APIStatusError ||
        error instanceof APITimeoutError ||
        error instanceof APIConnectionError
      ) {
        throw error;
      } else if (error instanceof OpenAI.APIConnectionTimeoutError) {
        throw new APITimeoutError({ options: { retryable } });
      } else if (error instanceof OpenAI.APIError) {
        const lockedError = conversationLockedError(error.code, error.message);
        if (lockedError && retryable) throw lockedError;
        throw new APIStatusError({
          message: error.message,
          options: {
            statusCode: error.status,
            body: error.error,
            requestId: error.requestID,
            retryable,
          },
        });
      } else {
        throw new APIConnectionError({
          message: toError(error).message,
          options: { retryable },
        });
      }
    }
  }

  /**
   * Opens the response stream. In Conversations mode, a request rejected because the
   * conversation holds a function call without an output is patched and resent.
   */
  private async createResponse(
    tools: OpenAI.Responses.Tool[] | undefined,
    requestOptions: Record<string, unknown>,
  ) {
    for (let attempt = 0; ; attempt++) {
      this.conversationTurn?.resetOutput();
      const input = this.conversationTurn
        ? await this.conversationTurn.toInput()
        : ((await this.chatCtx.toProviderFormat(
            'openai.responses',
          )) as OpenAI.Responses.ResponseInputItem[]);

      try {
        return await this.client.responses.create(
          { model: this.model, input, tools, stream: true, ...requestOptions },
          { timeout: this.connOptions.timeoutMs },
        );
      } catch (error) {
        const missingToolCallId =
          error instanceof OpenAI.BadRequestError
            ? parseMissingToolOutputCallId(error.message)
            : undefined;
        if (
          attempt < MAX_TOOL_OUTPUT_RECOVERIES &&
          missingToolCallId &&
          this.conversationTurn?.recoverMissingToolOutput(missingToolCallId)
        ) {
          continue;
        }
        throw error;
      }
    }
  }

  private handleError(event: OpenAI.Responses.ResponseErrorEvent): void {
    throw new APIStatusError({
      message: event.message,
      options: {
        statusCode: -1,
        retryable: false,
      },
    });
  }

  private handleResponseFailed(event: OpenAI.Responses.ResponseFailedEvent): void {
    throw new APIStatusError({
      message: event.response.error?.message ?? 'Response failed',
      options: { statusCode: -1, retryable: false },
    });
  }

  private handleResponseIncomplete(event: OpenAI.Responses.ResponseIncompleteEvent): void {
    throw new APIStatusError({
      message: `response incomplete: ${event.response.incomplete_details?.reason ?? 'reason unavailable'}`,
      options: { statusCode: -1, retryable: false },
    });
  }

  private handleResponseCreated(event: OpenAI.Responses.ResponseCreatedEvent): void {
    this.responseId = event.response.id;
  }

  private handleResponseOutputItemDone(
    event: OpenAI.Responses.ResponseOutputItemDoneEvent,
  ): llm.ChatChunk | undefined {
    let chunk: llm.ChatChunk | undefined;

    if (event.item.type === 'function_call') {
      this.conversationTurn?.recordFunctionCall(event.item.call_id);
      chunk = {
        id: this.responseId,
        delta: {
          role: 'assistant',
          content: undefined,
          toolCalls: [
            llm.FunctionCall.create({
              callId: event.item.call_id || '',
              name: event.item.name,
              args: event.item.arguments,
            }),
          ],
        },
      };
    } else if (event.item.type === 'message') {
      const phase = (event.item as OpenAI.Responses.ResponseOutputMessage & { phase?: string })
        .phase;
      if (phase === undefined) return undefined;

      chunk = {
        id: this.responseId,
        delta: {
          role: 'assistant',
          content: undefined,
          extra: { openai: { phase } },
        },
      };
    }
    return chunk;
  }

  private handleResponseOutputTextDelta(
    event: OpenAI.Responses.ResponseTextDeltaEvent,
  ): llm.ChatChunk {
    this.conversationTurn?.recordText(event.delta);
    return {
      id: this.responseId,
      delta: {
        role: 'assistant',
        content: event.delta,
      },
    };
  }

  private handleResponseCompleted(
    event: OpenAI.Responses.ResponseCompletedEvent,
  ): llm.ChatChunk | undefined {
    this.conversationTurn?.commit();
    if (event.response.usage) {
      return {
        id: this.responseId,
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
}

export class LLM extends llm.LLM {
  #opts: LLMOptions;
  #llm: llm.LLM;
  #logger = log();

  /**
   * Create a new instance of OpenAI Responses LLM.
   *
   * @remarks
   * `apiKey` must be set to your OpenAI API key, either using the argument or by setting the
   * `OPENAI_API_KEY` environment variable.
   */
  constructor(opts: Partial<LLMOptions> = defaultLLMOptions) {
    super();

    this.#opts = { ...defaultLLMOptions, ...opts };
    const { useWebSocket, client, ...baseOpts } = this.#opts;

    if (useWebSocket) {
      if (client !== undefined) {
        this.#logger.warn(
          'WebSocket mode does not support custom client; provided client will be ignored',
        );
      }
      this.#llm = new WSLLM(baseOpts);
    } else {
      this.#llm = new ResponsesHttpLLM({ ...baseOpts, client });
    }

    // Forward events from the inner delegate so consumers listening on this
    // wrapper instance (e.g. AgentActivity) receive them.
    this.#llm.on('metrics_collected', (metrics) => this.emit('metrics_collected', metrics));
    this.#llm.on('error', (error) => this.emit('error', error));
  }

  override label(): string {
    return this.#llm.label();
  }

  override get model(): string {
    return this.#llm.model;
  }

  /** @internal */
  override get _storesHistory(): boolean {
    return this.#llm._storesHistory;
  }

  override prewarm(): void {
    this.#llm.prewarm();
  }

  override async aclose(): Promise<void> {
    await this.#llm.aclose();
  }

  async close(): Promise<void> {
    await this.aclose();
  }

  override chat({
    chatCtx,
    toolCtx,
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
  }): llm.LLMStream {
    return this.#llm.chat({
      chatCtx,
      toolCtx,
      connOptions,
      parallelToolCalls,
      toolChoice,
      extraKwargs,
    });
  }
}
