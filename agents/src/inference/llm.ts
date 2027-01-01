// SPDX-FileCopyrightText: 2025 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import OpenAI from 'openai';
import { APIConnectionError, APIError, APIStatusError, APITimeoutError } from '../_exceptions.js';
import * as llm from '../llm/index.js';
import {
  THINK_TAG_END,
  THINK_TAG_START,
  ThinkingTokenFilter,
  stripThinkingTokens,
} from '../llm/utils.js';
import { log } from '../log.js';
import type { APIConnectOptions } from '../types.js';
import { DEFAULT_API_CONNECT_OPTIONS } from '../types.js';
import { type Expand, toError } from '../utils.js';
import { DuplexModel, isDuplexModel, isGoogleDuplexModel } from './duplex.js';
import { GeminiLiveDuplexModel } from './gemini_live_duplex.js';
import { RealtimeModel, isRealtimeModel } from './realtime.js';
import {
  type AnyString,
  INFERENCE_PRIORITY_HEADER,
  INFERENCE_PROVIDER_HEADER,
  type InferenceClass,
  accessTokenAvailable,
  buildMetadataHeaders,
  createAccessToken,
  getDefaultInferenceUrl,
  resolveCredentials,
} from './utils.js';

export type OpenAIModels =
  | 'openai/gpt-5.6-luna'
  | 'openai/gpt-5.6-sol'
  | 'openai/gpt-5.6-terra'
  | 'openai/gpt-5.5'
  | 'openai/gpt-5.4'
  | 'openai/gpt-5.4-mini'
  | 'openai/gpt-5.4-nano'
  | 'openai/gpt-5.3-chat-latest'
  | 'openai/gpt-5.2'
  | 'openai/gpt-5.2-chat-latest'
  | 'openai/gpt-5.1'
  | 'openai/gpt-5.1-chat-latest'
  | 'openai/gpt-5'
  | 'openai/gpt-5-mini'
  | 'openai/gpt-5-nano'
  | 'openai/gpt-4.1'
  | 'openai/gpt-4.1-mini'
  | 'openai/gpt-4.1-nano'
  | 'openai/gpt-4o'
  | 'openai/gpt-4o-mini'
  | 'openai/chat-latest'
  | 'openai/gpt-oss-120b';

export type GoogleModels =
  | 'google/gemini-4-argon'
  | 'google/gemini-4-hydrogen'
  | 'google/gemini-4-neon'
  | 'google/gemini-helium'
  | 'google/gemini-3.1-pro'
  | 'google/gemini-3-flash'
  | 'google/gemini-3.1-flash-lite'
  | 'google/gemini-3.5-flash'
  | 'google/gemini-2.5-pro'
  | 'google/gemini-2.5-flash'
  | 'google/gemini-2.5-flash-lite';

export type MoonshotModels = 'moonshotai/kimi-k2.5' | 'moonshotai/kimi-k2.6';

export type DeepSeekModels = 'deepseek-ai/deepseek-v3' | 'deepseek-ai/deepseek-v3.2';

export type ZAIModels = 'zai/glm-5.1';

export type XAIModels =
  | 'xai/grok-4-1-fast-non-reasoning'
  | 'xai/grok-4-1-fast-reasoning'
  | 'xai/grok-4.20-0309-non-reasoning'
  | 'xai/grok-4.20-0309-reasoning'
  | 'xai/grok-4.20-multi-agent-0309'
  | 'xai/grok-4.3'
  | 'xai/grok-4.5';

export type MetaModels = 'meta/muse-spark-1.3' | 'meta/muse-wonder-1.0';

type ChatCompletionPredictionContentParam =
  Expand<OpenAI.Chat.Completions.ChatCompletionPredictionContent>;
type WebSearchOptions = Expand<OpenAI.Chat.Completions.ChatCompletionCreateParams.WebSearchOptions>;
type ToolChoice = Expand<OpenAI.Chat.Completions.ChatCompletionCreateParams['tool_choice']>;
type ResponseFormat = Expand<OpenAI.Chat.Completions.ChatCompletionCreateParams['response_format']>;
type Verbosity = 'low' | 'medium' | 'high';

export interface ChatCompletionOptions extends Record<string, unknown> {
  frequency_penalty?: number;
  logit_bias?: Record<string, number>;
  logprobs?: boolean;
  max_completion_tokens?: number;
  max_tokens?: number;
  metadata?: Record<string, string>;
  modalities?: Array<'text' | 'audio'>;
  n?: number;
  parallel_tool_calls?: boolean;
  prediction?: ChatCompletionPredictionContentParam | null;
  presence_penalty?: number;
  prompt_cache_key?: string;
  prompt_cache_retention?: 'in_memory' | '24h';
  reasoning_effort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
  safety_identifier?: string;
  seed?: number;
  service_tier?: 'auto' | 'default' | 'flex' | 'scale' | 'priority';
  stop?: string | string[];
  store?: boolean;
  temperature?: number;
  top_logprobs?: number;
  top_p?: number;
  user?: string;
  verbosity?: Verbosity;
  web_search_options?: WebSearchOptions;

  // livekit-typed arguments
  tool_choice?: ToolChoice;
  response_format?: ResponseFormat;
}

export type LLMModels =
  | OpenAIModels
  | GoogleModels
  | MoonshotModels
  | DeepSeekModels
  | ZAIModels
  | XAIModels
  | MetaModels
  | AnyString;

const REASONING_UNSUPPORTED_PARAMS = new Set([
  'temperature',
  'top_p',
  'presence_penalty',
  'frequency_penalty',
  'logit_bias',
  'logprobs',
  'top_logprobs',
  'n',
]);

const XAI_REASONING_UNSUPPORTED_PARAMS = new Set(['presence_penalty', 'frequency_penalty', 'stop']);

const UNSUPPORTED_PARAMS: Record<string, Set<string>> = {
  o1: REASONING_UNSUPPORTED_PARAMS,
  o3: REASONING_UNSUPPORTED_PARAMS,
  o4: REASONING_UNSUPPORTED_PARAMS,
  'gpt-5': REASONING_UNSUPPORTED_PARAMS,
  'grok-4-1-fast-reasoning': XAI_REASONING_UNSUPPORTED_PARAMS,
  'grok-4.20-0309-reasoning': XAI_REASONING_UNSUPPORTED_PARAMS,
  'grok-4.20-multi-agent': XAI_REASONING_UNSUPPORTED_PARAMS,
};

// These Chat models default to reasoning on and require explicit 'none' with function tools.
const TOOL_MODELS_REQUIRING_NONE = new Set([
  'gpt-5.5',
  'gpt-5.6',
  'gpt-5.6-luna',
  'gpt-5.6-sol',
  'gpt-5.6-terra',
  'gpt-6-luna',
  'gpt-6-sol',
  'gpt-6.1-terra',
]);

function openAIModelVersion(model: string): [number, number] | undefined {
  if (/^(?:openai\/)?gpt-4o(?:-|$)/i.test(model)) return [4, 0];
  const match = /^(?:openai\/)?gpt-(\d+)(?:\.(\d+))?(?:-|$)/i.exec(model);
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2] ?? 0)];
}

function rejectsPromptCacheOptions(model: string): boolean {
  const version = openAIModelVersion(model);
  if (version) {
    const [major, minor] = version;
    return major < 5 || (major === 5 && minor < 6);
  }
  // Unversioned aliases and other providers pass through.
  return /^(?:openai\/)?(?:gpt-oss-(?:20|120)b|o[134])(?:-|$)/i.test(model);
}

const MODEL_THINK_TAGS = new Map<string, [string, string]>([
  ['google/gemma-4-31b-it', ['<|channel>thought', '<channel|>']],
]);

/** Filter OpenAI request options after applying model defaults, without mutating the caller's options. */
export function dropUnsupportedParams(
  model: string,
  params: Record<string, unknown>,
  request: { api: 'chat'; tools?: unknown[] } | { api: 'responses' },
): Record<string, unknown> {
  // Only Chat Completions spreads extra_body over the top-level request options.
  const extraBody =
    request.api === 'chat' ? (params.extra_body as Record<string, unknown> | undefined) : undefined;
  const requestModel = typeof params.model === 'string' ? params.model : model;
  const effectiveModel = typeof extraBody?.model === 'string' ? extraBody.model : requestModel;
  const modelName = effectiveModel.split('/').pop()!;
  const openAIModel = effectiveModel.replace(/^openai\//, '');
  const requiresNoneWithTools = TOOL_MODELS_REQUIRING_NONE.has(openAIModel);
  let result = { ...params };
  const isGPT54 = openAIModel === 'gpt-5.4';
  const version = openAIModelVersion(effectiveModel);
  if (version?.[0] === 4 && version[1] === 1) {
    // A turn targeting GPT-4.1 cannot inherit reasoning from the configured model.
    if (request.api === 'chat') delete result.reasoning_effort;
    else delete result.reasoning;
  }
  if (result.prompt_cache_options !== undefined && rejectsPromptCacheOptions(effectiveModel)) {
    log().warn(`Ignoring prompt_cache_options because ${effectiveModel} does not support them.`);
    delete result.prompt_cache_options;
  }

  // Responses uses nested reasoning and does not have Chat's tool restrictions.
  if (request.api === 'responses') {
    const reasoning = result.reasoning as { effort?: string } | null | undefined;
    if ((isGPT54 || requiresNoneWithTools) && reasoning?.effort && reasoning.effort !== 'none') {
      delete result.temperature;
      delete result.top_p;
    }
    return result;
  }

  const { tools } = { tools: request.tools, ...params, ...extraBody };
  let effort = extraBody?.reasoning_effort ?? result.reasoning_effort;
  const hasFunctionTools =
    Array.isArray(tools) &&
    tools.some(
      (tool) =>
        typeof tool === 'object' && tool !== null && 'type' in tool && tool.type === 'function',
    );
  if (hasFunctionTools && (requiresNoneWithTools || modelName.startsWith('gpt-5.4'))) {
    // A nested override would otherwise restore the incompatible effort during request assembly.
    if (extraBody && 'reasoning_effort' in extraBody) {
      const { reasoning_effort: _, ...rest } = extraBody;
      result.extra_body = rest;
    }
    if (requiresNoneWithTools) {
      if (effort !== undefined && effort !== 'none') {
        log().warn(
          { model: effectiveModel, reasoningEffort: effort },
          "model only supports reasoning_effort='none' with function tools; overriding reasoning_effort",
        );
      }
      result.reasoning_effort = 'none';
    } else {
      delete result.reasoning_effort;
    }
    effort = result.reasoning_effort;
  }

  const keepSampling = isGPT54
    ? (effort ?? 'none') === 'none'
    : requiresNoneWithTools && effort === 'none';

  for (const [prefix, unsupported] of Object.entries(UNSUPPORTED_PARAMS)) {
    if (modelName.startsWith(prefix)) {
      result = Object.fromEntries(
        Object.entries(result).filter(
          ([key]) =>
            !unsupported.has(key) || (keepSampling && (key === 'temperature' || key === 'top_p')),
        ),
      );
      break;
    }
  }

  return result;
}

/**
 * Scheduling class for a request. `low` yields to voice traffic, so it is only
 * appropriate for work no caller is waiting on.
 */
export interface InferenceLLMOptions {
  model: LLMModels;
  /**
   * @deprecated Provider pinning will no longer be supported on March 1, 2027.
   * Omit this option to let LiveKit route requests and use fallback providers.
   */
  provider?: string;
  baseURL: string;
  apiKey: string;
  apiSecret: string;
  modelOptions: ChatCompletionOptions;
  strictToolSchema?: boolean;
  inferenceClass?: InferenceClass;
}

export interface GatewayOptions {
  apiKey: string;
  apiSecret: string;
}

/**
 * Livekit Cloud Inference LLM
 */
export class LLM extends llm.LLM {
  private client: OpenAI;
  private opts: InferenceLLMOptions;

  constructor(opts: {
    model: LLMModels;
    /**
     * @deprecated Provider pinning will no longer be supported on March 1, 2027.
     * Omit this option to let LiveKit route requests and use fallback providers.
     */
    provider?: string;
    baseURL?: string;
    apiKey?: string;
    apiSecret?: string;
    modelOptions?: InferenceLLMOptions['modelOptions'];
    strictToolSchema?: boolean;
    inferenceClass?: InferenceClass;
  }) {
    super();

    const {
      model,
      provider,
      baseURL,
      apiKey,
      apiSecret,
      modelOptions,
      strictToolSchema = false,
      inferenceClass,
    } = opts;

    const lkBaseURL = baseURL || getDefaultInferenceUrl();
    const { apiKey: lkApiKey, apiSecret: lkApiSecret } = resolveCredentials(apiKey, apiSecret);

    this.opts = {
      model,
      provider,
      baseURL: lkBaseURL,
      apiKey: lkApiKey,
      apiSecret: lkApiSecret,
      modelOptions: modelOptions || {},
      strictToolSchema,
      inferenceClass,
    };

    this.client = new OpenAI({
      baseURL: this.opts.baseURL,
      maxRetries: 0,
      // Non-empty placeholder; replaced with a fresh access token before each
      // request (see LLMStream.run). openai >= 6.36.0 rejects an empty apiKey.
      apiKey: 'placeholder',
    });
  }

  label(): string {
    return 'inference.LLM';
  }

  get model(): string {
    return this.opts.model;
  }

  get provider(): string {
    return 'livekit';
  }

  override prewarm(): void {
    // prewarm runs once: without a token yet (token mode, before the job) leave it for the
    // call that the job makes
    if (accessTokenAvailable(this.opts.apiKey, this.opts.apiSecret)) super.prewarm();
  }

  protected override async _prewarmImpl(signal: AbortSignal): Promise<void> {
    this.client.apiKey = await createAccessToken(this.opts.apiKey, this.opts.apiSecret);
    await this.client.models.list({ signal });
  }

  static fromModelString(modelString: string): LLM {
    return new LLM({ model: modelString });
  }

  /**
   * Update LLM configuration options used by the next chat call.
   *
   * `modelOptions` replaces the persistent options object instead of merging;
   * pass `{}` to clear it.
   */
  updateOptions({
    model,
    modelOptions,
  }: {
    model?: LLMModels;
    modelOptions?: ChatCompletionOptions;
  }): void {
    if (model !== undefined) {
      this.opts.model = model;
    }
    if (modelOptions !== undefined) {
      this.opts.modelOptions = { ...modelOptions };
    }
  }

  chat({
    chatCtx,
    toolCtx: toolCtxInput,
    connOptions = DEFAULT_API_CONNECT_OPTIONS,
    parallelToolCalls,
    toolChoice,
    inferenceClass,
    extraKwargs,
  }: {
    chatCtx: llm.ChatContext;
    toolCtx?: llm.ToolContextLike;
    connOptions?: APIConnectOptions;
    parallelToolCalls?: boolean;
    toolChoice?: llm.ToolChoice;
    inferenceClass?: InferenceClass;
    extraKwargs?: Record<string, unknown>;
  }): LLMStream {
    const toolCtx = llm.toToolContext(toolCtxInput);
    let modelOptions: Record<string, unknown> = { ...(extraKwargs || {}) };

    parallelToolCalls =
      parallelToolCalls !== undefined
        ? parallelToolCalls
        : this.opts.modelOptions.parallel_tool_calls;

    if (
      toolCtx &&
      Object.keys(toolCtx.functionTools).length > 0 &&
      parallelToolCalls !== undefined
    ) {
      modelOptions.parallel_tool_calls = parallelToolCalls;
    }

    toolChoice =
      toolChoice !== undefined
        ? toolChoice
        : (this.opts.modelOptions.tool_choice as llm.ToolChoice | undefined);

    if (toolChoice) {
      modelOptions.tool_choice = toolChoice as ToolChoice;
    }

    const resolvedInferenceClass =
      inferenceClass !== undefined ? inferenceClass : this.opts.inferenceClass;

    const callHeaders = modelOptions.extra_headers as Record<string, string> | undefined;
    const modelHeaders = (this.opts.modelOptions as Record<string, unknown>).extra_headers as
      | Record<string, string>
      | undefined;
    modelOptions = { ...modelOptions, ...this.opts.modelOptions };
    // merge, don't replace: a turn's headers survive the model's own
    if (callHeaders || modelHeaders) {
      modelOptions.extra_headers = { ...modelHeaders, ...callHeaders };
    }

    return new LLMStream(this, {
      model: this.opts.model,
      provider: this.opts.provider,
      client: this.client,
      chatCtx,
      toolCtx,
      connOptions,
      modelOptions,
      strictToolSchema: this.opts.strictToolSchema ?? false, // default to false if not set
      gatewayOptions: {
        apiKey: this.opts.apiKey,
        apiSecret: this.opts.apiSecret,
      },
      inferenceClass: resolvedInferenceClass,
    });
  }
}

export class LLMStream extends llm.LLMStream {
  private model: LLMModels;
  private provider?: string;
  private providerFmt: llm.ProviderFormat;
  private client: OpenAI;
  private modelOptions: Record<string, unknown>;
  private strictToolSchema: boolean;
  private inferenceClass?: InferenceClass;
  private streamReadTimeoutMs?: number;

  private gatewayOptions?: GatewayOptions;
  private toolCallId?: string;
  private toolIndex?: number;
  private fncName?: string;
  private fncRawArguments?: string;
  private minimaxReasoning = '';
  private toolExtra?: Record<string, unknown>;

  constructor(
    llm: LLM,
    {
      model,
      provider,
      client,
      chatCtx,
      toolCtx,
      gatewayOptions,
      connOptions,
      modelOptions,
      providerFmt,
      strictToolSchema,
      inferenceClass,
      streamReadTimeoutMs,
    }: {
      model: LLMModels;
      provider?: string;
      client: OpenAI;
      chatCtx: llm.ChatContext;
      toolCtx?: llm.ToolContext;
      gatewayOptions?: GatewayOptions;
      connOptions: APIConnectOptions;
      modelOptions: Record<string, unknown>;
      providerFmt?: llm.ProviderFormat;
      strictToolSchema: boolean;
      inferenceClass?: InferenceClass;
      streamReadTimeoutMs?: number;
    },
  ) {
    super(llm, { chatCtx, toolCtx, connOptions });
    this.client = client;
    this.gatewayOptions = gatewayOptions;
    this.provider = provider;
    this.providerFmt = providerFmt || 'openai';
    this.modelOptions = modelOptions;
    this.model = model;
    this.strictToolSchema = strictToolSchema;
    this.inferenceClass = inferenceClass;
    this.streamReadTimeoutMs = streamReadTimeoutMs;
  }

  /** Apply provider rules after request overrides and before sending each attempt. */
  protected prepareRequest(
    _body: OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming,
  ): void {}

  protected async run(): Promise<void> {
    // current function call that we're waiting for full completion (args are streamed)
    // (defined inside the run method to make sure the state is reset for each run/attempt)
    let retryable = true;
    let readTimer: NodeJS.Timeout | undefined;
    let readError: APITimeoutError | undefined;
    this.toolCallId = this.fncName = this.fncRawArguments = this.toolIndex = undefined;
    this.toolExtra = undefined;
    this.minimaxReasoning = '';

    try {
      const messages = (await this.chatCtx.toProviderFormat(
        this.providerFmt,
      )) as OpenAI.ChatCompletionMessageParam[];

      if (this.providerFmt === 'minimax') {
        const replay = new Map<string, string>();
        for (const item of this.chatCtx.items) {
          if (item.type !== 'function_call') continue;
          const metadata = item.extra.minimax;
          if (
            typeof metadata === 'object' &&
            metadata !== null &&
            'model' in metadata &&
            metadata.model === this.model &&
            'reasoningContent' in metadata &&
            typeof metadata.reasoningContent === 'string'
          ) {
            replay.set(item.callId, metadata.reasoningContent);
          }
        }
        for (const message of messages) {
          if (message.role === 'assistant') {
            const reasoning = message.tool_calls?.map((tool) => replay.get(tool.id)).find(Boolean);
            if (reasoning) Object.assign(message, { reasoning_content: reasoning });
          }
        }
      }

      // Provider-defined tools are not supported by the inference adapter; `sortedToolEntries`
      // yields only function tools (sorted by name), so they are skipped here. See AJS-112.
      const tools = this.toolCtx
        ? llm.sortedToolEntries(this.toolCtx).map(([name, func]) => {
            // zod v3 conversion embeds a `$schema` URI ("draft/2019-09") that some gateway
            // deployments reject, silently ending the stream with no tool call. Python's
            // pydantic schemas carry no `$schema` key, so strip it for parity. Destructure
            // instead of `delete` so a caller-supplied raw JSON schema object isn't mutated.
            const { $schema: _dropped, ...parameters } = llm.toJsonSchema(
              func.parameters,
              true,
              this.strictToolSchema,
            ) as unknown as Record<string, unknown>;
            const oaiParams = {
              type: 'function' as const,
              function: {
                name,
                description: func.description,
                parameters:
                  parameters as OpenAI.Chat.Completions.ChatCompletionFunctionTool['function']['parameters'],
              } as OpenAI.Chat.Completions.ChatCompletionFunctionTool['function'],
            };

            if (this.strictToolSchema) {
              oaiParams.function.strict = true;
            }

            return oaiParams;
          })
        : undefined;

      const requestOptions: Record<string, unknown> = dropUnsupportedParams(
        this.model,
        this.modelOptions,
        { api: 'chat', tools },
      );
      // Dynamically set the access token for the LiveKit Inference Gateway API
      if (this.gatewayOptions) {
        this.client.apiKey = await createAccessToken(
          this.gatewayOptions.apiKey,
          this.gatewayOptions.apiSecret,
        );
      }

      const extraHeaders: Record<string, string> = {
        ...((requestOptions.extra_headers as Record<string, string> | undefined) ?? {}),
      };
      const extraBody = requestOptions.extra_body as Record<string, unknown> | undefined;
      const extraQuery = requestOptions.extra_query as Record<string, unknown> | undefined;
      if (this.provider) {
        extraHeaders[INFERENCE_PROVIDER_HEADER] = this.provider;
      }
      if (this.inferenceClass !== undefined) {
        extraHeaders[INFERENCE_PRIORITY_HEADER] = this.inferenceClass;
      }
      // Job metadata is merged last so a job's own assertions (e.g. a text
      // simulation forcing low priority) outrank the model's configured class.
      Object.assign(
        extraHeaders,
        buildMetadataHeaders(undefined, { includeWorkerToken: Boolean(this.gatewayOptions) }),
      );
      delete requestOptions.extra_headers;
      delete requestOptions.extra_body;
      delete requestOptions.extra_query;

      const requestBody: OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming = {
        model: this.model,
        messages,
        tools,
        stream: true,
        stream_options: { include_usage: true },
        ...requestOptions,
        ...extraBody,
      };
      if (!requestBody.tools?.length) {
        delete requestBody.tools;
        delete requestBody.tool_choice;
      }
      this.prepareRequest(requestBody);
      let client = this.client;
      const readTimeoutMs = this.streamReadTimeoutMs;
      if (readTimeoutMs !== undefined) {
        // The SDK clone uses the current key string unless we pass the original callback.
        const apiKey = client['_options']?.apiKey;
        client = client.withOptions(typeof apiKey === 'function' ? { apiKey } : {});
        // The SDK owns the timeout until headers arrive. Use its per-attempt
        // controller for the body, which the SDK may read before create() returns.
        client.fetchWithTimeout = async (url, init, timeout, controller) => {
          clearTimeout(readTimer);
          readError = undefined;
          const response = await this.client.fetchWithTimeout(url, init, timeout, controller);
          readTimer = setTimeout(() => {
            readError = new APITimeoutError({ options: { retryable } });
            controller.abort();
          }, readTimeoutMs);
          return response;
        };
      }

      const stream = await client.chat.completions.create(requestBody, {
        headers: extraHeaders,
        query: extraQuery,
        timeout: this.connOptions.timeoutMs,
        signal: this.abortController.signal,
      });

      if (this.abortController.signal.aborted) {
        return;
      }

      const thinkingFilter = new ThinkingTokenFilter(
        ...(MODEL_THINK_TAGS.get(this.model) ?? [THINK_TAG_START, THINK_TAG_END]),
      );

      readTimer?.refresh();
      for await (const chunk of stream) {
        if (this.abortController.signal.aborted || readError) {
          break;
        }
        readTimer?.refresh();

        for (const choice of chunk.choices) {
          const chatChunk = this.parseChoice(chunk.id, choice, thinkingFilter);
          if (chatChunk) {
            if (llm.hasResponse(chatChunk)) {
              retryable = false;
            }
            this.queue.put(chatChunk);
          }
        }

        if (chunk.usage) {
          const usage = chunk.usage;
          this.queue.put({
            id: chunk.id,
            usage: {
              completionTokens: usage.completion_tokens || 0,
              promptTokens: usage.prompt_tokens || 0,
              promptCachedTokens: usage.prompt_tokens_details?.cached_tokens || 0,
              reasoningTokens: usage.completion_tokens_details?.reasoning_tokens || 0,
              totalTokens: usage.total_tokens || 0,
            },
          });
        }
      }
      if (readError) throw readError;
    } catch (error) {
      if (this.abortController.signal.aborted) {
        return;
      }
      if (readError) throw readError;

      if (error instanceof APIError) {
        throw error;
      }

      // Clients supplied by plugins can resolve a different copy of the OpenAI SDK.
      const sdkError = toError(error) as Partial<InstanceType<typeof OpenAI.APIError>> & Error;
      if (sdkError.constructor.name === 'APIConnectionTimeoutError') {
        throw new APITimeoutError({ options: { retryable } });
      } else if (
        sdkError instanceof OpenAI.APIError ||
        typeof sdkError.status === 'number' ||
        sdkError.error !== undefined ||
        sdkError.requestID !== undefined
      ) {
        throw new APIStatusError({
          message: sdkError.message,
          options: {
            statusCode: sdkError.status,
            body: sdkError.error,
            requestId: sdkError.requestID,
            retryAfter: sdkError.headers?.get('retry-after'),
            retryable,
          },
        });
      } else {
        throw new APIConnectionError({
          message: sdkError.message,
          options: { retryable },
        });
      }
    } finally {
      clearTimeout(readTimer);
    }
  }

  private parseChoice(
    id: string,
    choice: OpenAI.ChatCompletionChunk.Choice,
    thinkingFilter: ThinkingTokenFilter,
  ): llm.ChatChunk | undefined {
    const delta = choice.delta;

    // https://github.com/livekit/agents/issues/688
    // the delta can be None when using Azure OpenAI (content filtering)
    if (delta === undefined) return undefined;

    if (
      this.providerFmt === 'minimax' &&
      'reasoning_content' in delta &&
      typeof delta.reasoning_content === 'string'
    )
      this.minimaxReasoning += delta.reasoning_content;

    const content = stripThinkingTokens(delta.content, thinkingFilter, {
      final: choice.finish_reason !== null && choice.finish_reason !== undefined,
    });

    if (delta.tool_calls) {
      // check if we have functions to calls
      for (const tool of delta.tool_calls) {
        if (!tool.function) {
          continue; // oai may add other tools in the future
        }

        /**
         * The way OpenAI streams tool calls is a bit tricky.
         *
         * For any new tool call, it first emits a delta tool call with id, and function name,
         * the rest of the delta chunks will only stream the remaining arguments string,
         * until a new tool call is started or the tool call is finished.
         * See below for an example.
         *
         * Choice(delta=ChoiceDelta(content=None, function_call=None, refusal=None, role='assistant', tool_calls=None), finish_reason=None, index=0, logprobs=None)
         * [ChoiceDeltaToolCall(index=0, id='call_LaVeHWUHpef9K1sd5UO8TtLg', function=ChoiceDeltaToolCallFunction(arguments='', name='get_weather'), type='function')]
         * [ChoiceDeltaToolCall(index=0, id=None, function=ChoiceDeltaToolCallFunction(arguments='\{"location": "P', name=None), type=None)]
         * [ChoiceDeltaToolCall(index=0, id=None, function=ChoiceDeltaToolCallFunction(arguments='aris\}', name=None), type=None)]
         * [ChoiceDeltaToolCall(index=1, id='call_ThU4OmMdQXnnVmpXGOCknXIB', function=ChoiceDeltaToolCallFunction(arguments='', name='get_weather'), type='function')]
         * [ChoiceDeltaToolCall(index=1, id=None, function=ChoiceDeltaToolCallFunction(arguments='\{"location": "T', name=None), type=None)]
         * [ChoiceDeltaToolCall(index=1, id=None, function=ChoiceDeltaToolCallFunction(arguments='okyo', name=None), type=None)]
         * Choice(delta=ChoiceDelta(content=None, function_call=None, refusal=None, role=None, tool_calls=None), finish_reason='tool_calls', index=0, logprobs=None)
         */
        let callChunk: llm.ChatChunk | undefined;
        // If we have a previous tool call and this is a new one, emit the previous
        if (this.toolCallId && tool.id && tool.index !== this.toolIndex) {
          callChunk = this.createRunningToolCallChunk(id, delta);
          this.toolCallId = this.fncName = this.fncRawArguments = undefined;
          // Note: We intentionally do NOT reset toolExtra here.
          // For Gemini 3+, the thought_signature is only provided on the first tool call
          // in a parallel batch, but must be applied to ALL tool calls in the batch.
          // We preserve toolExtra so subsequent tool calls inherit the thought_signature.
        }

        // Start or continue building the current tool call
        if (tool.function.name) {
          this.toolIndex = tool.index;
          this.toolCallId = tool.id;
          this.fncName = tool.function.name;
          this.fncRawArguments = tool.function.arguments || '';
          // Extract extra from tool call (e.g., Google thought signatures)
          // Only update toolExtra if this tool call has extra_content.
          // Otherwise, inherit from previous tool call (for parallel Gemini tool calls).
          const newToolExtra =
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            ((tool as any).extra_content as Record<string, unknown> | undefined) ?? undefined;
          if (newToolExtra) {
            this.toolExtra = newToolExtra;
          }
        } else if (tool.function.arguments) {
          this.fncRawArguments = (this.fncRawArguments || '') + tool.function.arguments;
        }

        if (callChunk) {
          return callChunk;
        }
      }
    }

    // If we're done with tool calls, emit the final one
    if (
      choice.finish_reason &&
      ['tool_calls', 'stop'].includes(choice.finish_reason) &&
      this.toolCallId !== undefined
    ) {
      const callChunk = this.createRunningToolCallChunk(id, delta);
      this.toolCallId = this.fncName = this.fncRawArguments = undefined;
      // Reset toolExtra at the end of the response (not between parallel tool calls)
      this.toolExtra = undefined;
      return callChunk;
    }

    // Extract extra from delta (e.g., Google thought signatures on text parts)
    const deltaExtra =
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ((delta as any).extra_content as Record<string, unknown> | undefined) ?? undefined;

    // Regular content message
    if (!content && !deltaExtra) {
      return undefined;
    }

    return {
      id,
      delta: {
        role: 'assistant',
        content: content || undefined,
        extra: deltaExtra,
      },
    };
  }

  private createRunningToolCallChunk(
    id: string,
    delta: OpenAI.Chat.Completions.ChatCompletionChunk.Choice.Delta,
  ): llm.ChatChunk {
    const toolExtra = this.toolExtra ? { ...this.toolExtra } : {};
    if (this.minimaxReasoning) {
      toolExtra.minimax = { model: this.model, reasoningContent: this.minimaxReasoning };
    }
    const thoughtSignature = this.extractThoughtSignature(toolExtra);
    const deltaExtra =
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ((delta as any).extra_content as Record<string, unknown> | undefined) ?? undefined;

    return {
      id,
      delta: {
        role: 'assistant',
        extra: deltaExtra,
        toolCalls: [
          llm.FunctionCall.create({
            callId: this.toolCallId || '',
            name: this.fncName || '',
            args: this.fncRawArguments || '',
            extra: toolExtra,
            thoughtSignature,
          }),
        ],
      },
    };
  }

  private extractThoughtSignature(extra?: Record<string, unknown>): string | undefined {
    const googleExtra = extra?.google;
    if (googleExtra && typeof googleExtra === 'object') {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (googleExtra as any).thoughtSignature || (googleExtra as any).thought_signature;
    }
    return undefined;
  }
}

/**
 * Create the inference model an `llm` string names: a {@link GeminiLiveDuplexModel} for Gemini
 * duplex models, a {@link DuplexModel} for other duplex models, a {@link RealtimeModel} for
 * realtime models, or an {@link LLM} for everything else.
 */
export function llmFromModelString(
  model: string,
): LLM | RealtimeModel | DuplexModel | GeminiLiveDuplexModel {
  if (isGoogleDuplexModel(model)) return GeminiLiveDuplexModel.fromModelString(model);
  if (isDuplexModel(model)) return DuplexModel.fromModelString(model);
  if (isRealtimeModel(model)) return RealtimeModel.fromModelString(model);
  return LLM.fromModelString(model);
}
