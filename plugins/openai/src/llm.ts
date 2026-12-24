// SPDX-FileCopyrightText: 2025 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { APIConnectOptions, _SessionLLMConnectOptions } from '@livekit/agents';
import { DEFAULT_API_CONNECT_OPTIONS, _inheritedAPITimeout, inference, llm } from '@livekit/agents';
import { AzureOpenAI, OpenAI } from 'openai';
import type {
  CerebrasChatModels,
  ChatModels,
  DeepSeekChatModels,
  GroqChatModels,
  MetaChatModels,
  OctoChatModels,
  PerplexityChatModels,
  ReasoningEffort,
  TelnyxChatModels,
  TogetherChatModels,
  VLMRunChatModels,
  XAIChatModels,
} from './models.js';
import { defaultReasoningEffort } from './models.js';

export interface LLMOptions {
  model: string | ChatModels;
  apiKey?: string;
  baseURL?: string;
  user?: string;
  temperature?: number;
  topP?: number;
  client?: OpenAI;
  toolChoice?: llm.ToolChoice;
  parallelToolCalls?: boolean;
  metadata?: Record<string, string>;
  maxCompletionTokens?: number;
  serviceTier?: string;
  store?: boolean;
  reasoningEffort?: ReasoningEffort | 'xhigh' | 'max';
  safetyIdentifier?: string;
  promptCacheKey?: string;
  strictToolSchema?: boolean;
}

const defaultLLMOptions: LLMOptions = {
  model: 'gpt-4.1',
  apiKey: process.env.OPENAI_API_KEY,
  parallelToolCalls: true,
  strictToolSchema: false,
};

const defaultAzureLLMOptions: LLMOptions = {
  model: 'gpt-4.1',
  apiKey: process.env.AZURE_API_KEY,
  strictToolSchema: false,
};

export class LLM extends llm.LLM {
  #opts: LLMOptions;
  #client: OpenAI;
  #providerFmt: llm.ProviderFormat;

  /**
   * Create a new instance of OpenAI LLM.
   *
   * @remarks
   * `apiKey` must be set to your OpenAI API key, either using the argument or by setting the
   * `OPENAI_API_KEY` environment variable.
   */
  constructor(
    opts: Partial<LLMOptions> = defaultLLMOptions,
    providerFmt: llm.ProviderFormat = 'openai',
  ) {
    super();

    this.#opts = { ...defaultLLMOptions, ...opts };
    this.#opts.reasoningEffort ??= defaultReasoningEffort(this.#opts.model);
    this.#providerFmt = providerFmt;
    if (this.#opts.apiKey === undefined && !this.#opts.client) {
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

  label(): string {
    return 'openai.LLM';
  }

  get model(): string {
    return this.#opts.model;
  }

  get provider(): string {
    try {
      const url = new URL(this.#client.baseURL);
      return url.host;
    } catch {
      return 'api.openai.com';
    }
  }

  protected override async _prewarmImpl(signal: AbortSignal): Promise<void> {
    await this.#client.models.list({ signal });
  }

  /**
   * Create a new instance of OpenAI LLM with Azure.
   *
   * @remarks
   * This automatically infers the following arguments from their corresponding environment variables if they are not provided:
   * - `apiKey` from `AZURE_OPENAI_API_KEY`
   * - `organization` from `OPENAI_ORG_ID`
   * - `project` from `OPENAI_PROJECT_ID`
   * - `azureAdToken` from `AZURE_OPENAI_AD_TOKEN`
   * - `apiVersion` from `OPENAI_API_VERSION`
   * - `azureEndpoint` from `AZURE_OPENAI_ENDPOINT`
   */
  static withAzure(
    opts: {
      model: string | ChatModels;
      azureEndpoint?: string;
      azureDeployment?: string;
      apiVersion?: string;
      apiKey?: string;
      azureAdToken?: string;
      azureAdTokenProvider?: () => Promise<string>;
      organization?: string;
      project?: string;
      baseURL?: string;
      user?: string;
      temperature?: number;
    } = defaultAzureLLMOptions,
  ): LLM {
    opts = { ...defaultAzureLLMOptions, ...opts };
    if (opts.apiKey === undefined) {
      throw new Error('Azure API key is required, whether as an argument or as $AZURE_API_KEY');
    }

    return new LLM({
      temperature: opts.temperature,
      user: opts.user,
      client: new AzureOpenAI({ ...opts, maxRetries: 0 }),
    });
  }

  /**
   * Create a new instance of Cerebras LLM.
   *
   * @remarks
   * `apiKey` must be set to your Cerebras API key, either using the argument or by setting the
   * `CEREBRAS_API_KEY` environment variable.
   */
  static withCerebras(
    opts: Partial<{
      model: string | CerebrasChatModels;
      apiKey?: string;
      baseURL?: string;
      user?: string;
      temperature?: number;
      client: OpenAI;
    }> = {},
  ): LLM {
    opts.apiKey = opts.apiKey || process.env.CEREBRAS_API_KEY;
    if (opts.apiKey === undefined) {
      throw new Error(
        'Cerebras API key is required, whether as an argument or as $CEREBRAS_API_KEY',
      );
    }

    return new LLM({
      model: 'gpt-oss-120b',
      baseURL: 'https://api.cerebras.ai/v1',
      ...opts,
    });
  }

  /**
   * Create a new instance of Fireworks LLM.
   *
   * @remarks
   * `apiKey` must be set to your Fireworks API key, either using the argument or by setting the
   * `FIREWORKS_API_KEY` environment variable.
   */
  static withFireworks(opts: Partial<LLMOptions> = {}): LLM {
    opts.apiKey = opts.apiKey || process.env.FIREWORKS_API_KEY;
    if (opts.apiKey === undefined) {
      throw new Error(
        'Fireworks API key is required, whether as an argument or as $FIREWORKS_API_KEY',
      );
    }

    return new LLM({
      model: 'accounts/fireworks/models/llama-v3p1-70b-instruct',
      baseURL: 'https://api.fireworks.ai/inference/v1',
      ...opts,
    });
  }

  /**
   * Create a new instance of xAI LLM.
   *
   * @remarks
   * `apiKey` must be set to your xAI API key, either using the argument or by setting the
   * `XAI_API_KEY` environment variable.
   */
  static withXAI(
    opts: Partial<{
      model: string | XAIChatModels;
      apiKey?: string;
      baseURL?: string;
      user?: string;
      temperature?: number;
      client: OpenAI;
    }> = {},
  ): LLM {
    opts.apiKey = opts.apiKey || process.env.XAI_API_KEY;
    if (opts.apiKey === undefined) {
      throw new Error('xAI API key is required, whether as an argument or as $XAI_API_KEY');
    }

    return new LLM({
      model: 'grok-2-public',
      baseURL: 'https://api.x.ai/v1',
      ...opts,
    });
  }

  /**
   * Create a new instance of Groq LLM.
   *
   * @remarks
   * `apiKey` must be set to your Groq API key, either using the argument or by setting the
   * `GROQ_API_KEY` environment variable.
   */
  static withGroq(
    opts: Partial<{
      model: string | GroqChatModels;
      apiKey?: string;
      baseURL?: string;
      user?: string;
      temperature?: number;
      client: OpenAI;
    }> = {},
  ): LLM {
    opts.apiKey = opts.apiKey || process.env.GROQ_API_KEY;
    if (opts.apiKey === undefined) {
      throw new Error('Groq API key is required, whether as an argument or as $GROQ_API_KEY');
    }

    return new LLM({
      model: 'openai/gpt-oss-120b',
      baseURL: 'https://api.groq.com/openai/v1',
      ...opts,
    });
  }

  /**
   * Create a new instance of DeepSeek LLM.
   *
   * @remarks
   * `apiKey` must be set to your DeepSeek API key, either using the argument or by setting the
   * `DEEPSEEK_API_KEY` environment variable.
   */
  static withDeepSeek(
    opts: Partial<{
      model: string | DeepSeekChatModels;
      apiKey?: string;
      baseURL?: string;
      user?: string;
      temperature?: number;
      client: OpenAI;
    }> = {},
  ): LLM {
    opts.apiKey = opts.apiKey || process.env.DEEPSEEK_API_KEY;
    if (opts.apiKey === undefined) {
      throw new Error(
        'DeepSeek API key is required, whether as an argument or as $DEEPSEEK_API_KEY',
      );
    }

    return new LLM({
      model: 'deepseek-chat',
      baseURL: 'https://api.deepseek.com/v1',
      ...opts,
    });
  }

  /**
   * Create a new instance of OctoAI LLM.
   *
   * @remarks
   * `apiKey` must be set to your OctoAI API key, either using the argument or by setting the
   * `OCTOAI_TOKEN` environment variable.
   */
  static withOcto(
    opts: Partial<{
      model: string | OctoChatModels;
      apiKey?: string;
      baseURL?: string;
      user?: string;
      temperature?: number;
      client: OpenAI;
    }> = {},
  ): LLM {
    opts.apiKey = opts.apiKey || process.env.OCTOAI_TOKEN;
    if (opts.apiKey === undefined) {
      throw new Error('OctoAI API key is required, whether as an argument or as $OCTOAI_TOKEN');
    }

    return new LLM({
      model: 'llama-2-13b-chat',
      baseURL: 'https://text.octoai.run/v1',
      ...opts,
    });
  }

  /** Create a new instance of Ollama LLM. */
  static withOllama(
    opts: Partial<{
      model: string;
      baseURL?: string;
      temperature?: number;
      client: OpenAI;
    }> = {},
  ): LLM {
    return new LLM({
      model: 'llama3.1',
      baseURL: 'http://localhost:11434/v1',
      apiKey: 'ollama',
      ...opts,
    });
  }

  /**
   * Create a new instance of PerplexityAI LLM.
   *
   * @remarks
   * `apiKey` must be set to your PerplexityAI API key, either using the argument or by setting the
   * `PERPLEXITY_API_KEY` environment variable.
   */
  static withPerplexity(
    opts: Partial<{
      model: string | PerplexityChatModels;
      apiKey?: string;
      baseURL?: string;
      user?: string;
      temperature?: number;
      client: OpenAI;
    }> = {},
  ): LLM {
    opts.apiKey = opts.apiKey || process.env.PERPLEXITY_API_KEY;
    if (opts.apiKey === undefined) {
      throw new Error(
        'PerplexityAI API key is required, whether as an argument or as $PERPLEXITY_API_KEY',
      );
    }

    return new LLM({
      model: 'llama-3.1-sonar-small-128k-chat',
      baseURL: 'https://api.perplexity.ai',
      ...opts,
    });
  }

  /**
   * Create a new instance of TogetherAI LLM.
   *
   * @remarks
   * `apiKey` must be set to your TogetherAI API key, either using the argument or by setting the
   * `TOGETHER_API_KEY` environment variable.
   */
  static withTogether(
    opts: Partial<{
      model: string | TogetherChatModels;
      apiKey?: string;
      baseURL?: string;
      user?: string;
      temperature?: number;
      client: OpenAI;
    }> = {},
  ): LLM {
    opts.apiKey = opts.apiKey || process.env.TOGETHER_API_KEY;
    if (opts.apiKey === undefined) {
      throw new Error(
        'TogetherAI API key is required, whether as an argument or as $TOGETHER_API_KEY',
      );
    }

    return new LLM({
      model: 'meta-llama/Meta-Llama-3.1-8B-Instruct-Turbo',
      baseURL: 'https://api.together.xyz/v1',
      ...opts,
    });
  }

  /**
   * Create a new instance of Telnyx LLM.
   *
   * @remarks
   * `apiKey` must be set to your Telnyx API key, either using the argument or by setting the
   * `TELNYX_API_KEY` environment variable.
   */
  static withTelnyx(
    opts: Partial<{
      model: string | TelnyxChatModels;
      apiKey?: string;
      baseURL?: string;
      user?: string;
      temperature?: number;
      client: OpenAI;
    }> = {},
  ): LLM {
    opts.apiKey = opts.apiKey || process.env.TELNYX_API_KEY;
    if (opts.apiKey === undefined) {
      throw new Error('Telnyx API key is required, whether as an argument or as $TELNYX_API_KEY');
    }

    return new LLM({
      model: 'meta-llama/Meta-Llama-3.1-70B-Instruct',
      baseURL: 'https://api.telnyx.com/v2/ai',
      ...opts,
    });
  }

  /**
   * Create a new instance of Meta Llama LLM.
   *
   * @remarks
   * `apiKey` must be set to your Meta Llama API key, either using the argument or by setting the
   * `LLAMA_API_KEY` environment variable.
   */
  static withMeta(
    opts: Partial<{
      apiKey?: string;
      baseURL?: string;
      client?: OpenAI;
      model?: string | MetaChatModels;
      temperature?: number;
      user?: string;
    }> = {},
  ): LLM {
    opts.apiKey = opts.apiKey || process.env.LLAMA_API_KEY;
    opts.baseURL = opts.baseURL || 'https://api.llama.com/compat/v1/';
    opts.model = opts.model || 'Llama-4-Maverick-17B-128E-Instruct-FP8';

    if (opts.apiKey === undefined) {
      throw new Error(
        'Meta Llama API key is required, either as argument or set LLAMA_API_KEY environment variable',
      );
    }

    return new LLM(opts);
  }

  /**
   * Create a new instance of OVHcloud AI Endpoints LLM.
   *
   * @remarks
   * `apiKey` must be set to your OVHcloud AI Endpoints API key, either using the argument or by setting the
   * `OVHCLOUD_API_KEY` environment variable.
   */
  static withOVHcloud(opts: Partial<LLMOptions> = {}): LLM {
    opts.apiKey = opts.apiKey || process.env.OVHCLOUD_API_KEY;
    if (opts.apiKey === undefined) {
      throw new Error(
        'OVHcloud AI Endpoints API key is required, whether as an argument or as $OVHCLOUD_API_KEY',
      );
    }

    return new LLM({
      model: 'gpt-oss-120b',
      baseURL: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1',
      ...opts,
    });
  }

  /**
   * Create a new instance of a Modal LLM.
   *
   * @remarks
   * `model` is the endpoint hostname, e.g. `my-endpoint.us-west.modal.direct`.
   * `baseURL` defaults to the shared inference gateway in the hostname's region and can be set to
   * a dedicated Endpoint or self-hosted server URL.
   *
   * For authenticated Modal endpoints, pass your proxy token as `apiKey`, or set
   * `MODAL_PROXY_TOKEN` or the `MODAL_PROXY_TOKEN_ID` and `MODAL_PROXY_TOKEN_SECRET` pair.
   * A supplied `client` uses its own URL and credentials.
   */
  static withModal(opts: {
    model: string;
    apiKey?: string;
    baseURL?: string;
    client?: OpenAI;
    user?: string;
    temperature?: number;
    parallelToolCalls?: boolean;
    toolChoice?: llm.ToolChoice;
    reasoningEffort?: LLMOptions['reasoningEffort'];
    safetyIdentifier?: string;
    promptCacheKey?: string;
    topP?: number;
  }): LLM {
    let apiKey = opts.apiKey || process.env.MODAL_PROXY_TOKEN;
    if (!apiKey) {
      const tokenId = process.env.MODAL_PROXY_TOKEN_ID;
      const tokenSecret = process.env.MODAL_PROXY_TOKEN_SECRET;
      if (tokenId && tokenSecret) {
        apiKey = `${tokenId}.${tokenSecret}`;
      }
    }

    let baseURL = opts.baseURL;
    if (baseURL === undefined) {
      const region = opts.model.endsWith('.modal.direct')
        ? opts.model.split('.').at(-3)
        : 'us-west';
      baseURL = `https://inference.${region}.modal.direct/v1`;
    }

    return new LLM({
      parallelToolCalls: undefined,
      ...opts,
      apiKey: apiKey || 'modal',
      baseURL,
      toolChoice: opts.toolChoice ?? 'auto',
    });
  }

  /**
   * Create a VLM Run gateway chat-completions LLM.
   *
   * @remarks
   * `apiKey` must be set to your VLM Run API key, either using the argument or by setting
   * `VLMRUN_API_KEY`. For realtime WebSocket vision models, use the VLM Run plugin's `LLM`.
   */
  static withVLMRun(
    opts: Partial<{
      model: string | VLMRunChatModels;
      apiKey: string;
      baseURL: string;
      client: OpenAI;
      temperature: number;
      topP: number;
      parallelToolCalls: boolean;
      toolChoice: llm.ToolChoice;
      maxCompletionTokens: number;
      extraBody: Record<string, unknown>;
    }> = {},
  ): LLM {
    return new VLMRunLLM(opts);
  }

  /** @internal */
  protected get _streamReadTimeoutEnabled(): boolean {
    return false;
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
  }): LLMStream {
    const toolCtx = llm.toToolContext(toolCtxInput);
    const extras: Record<string, unknown> = { ...extraKwargs };

    if (this.#opts.metadata) {
      extras.metadata = this.#opts.metadata;
    }

    if (this.#opts.user) {
      extras.user = this.#opts.user;
    }

    if (this.#opts.maxCompletionTokens) {
      extras.max_completion_tokens = this.#opts.maxCompletionTokens;
    }

    if (this.#opts.temperature !== undefined) {
      extras.temperature = this.#opts.temperature;
    }

    if (this.#opts.topP !== undefined) {
      extras.top_p = this.#opts.topP;
    }

    if (this.#opts.serviceTier) {
      extras.service_tier = this.#opts.serviceTier;
    }

    if (this.#opts.store !== undefined) {
      extras.store = this.#opts.store;
    }

    if (this.#opts.reasoningEffort !== undefined) {
      extras.reasoning_effort = this.#opts.reasoningEffort;
    }

    if (this.#opts.safetyIdentifier !== undefined) {
      extras.safety_identifier = this.#opts.safetyIdentifier;
    }

    if (this.#opts.promptCacheKey !== undefined) {
      extras.prompt_cache_key = this.#opts.promptCacheKey;
    }

    parallelToolCalls =
      parallelToolCalls !== undefined ? parallelToolCalls : this.#opts.parallelToolCalls;
    if (
      toolCtx &&
      Object.keys(toolCtx.functionTools).length > 0 &&
      parallelToolCalls !== undefined
    ) {
      extras.parallel_tool_calls = parallelToolCalls;
    }

    toolChoice = toolChoice !== undefined ? toolChoice : this.#opts.toolChoice;
    if (toolChoice) {
      extras.tool_choice = toolChoice;
    }

    return new LLMStream(this as unknown as inference.LLM, {
      model: this.#opts.model,
      providerFmt: this.#providerFmt,
      client: this.#client as any,
      chatCtx,
      toolCtx,
      connOptions,
      streamReadTimeoutMs: this._streamReadTimeoutEnabled ? connOptions.timeoutMs : undefined,
      modelOptions: extras,
      strictToolSchema: this.#opts.strictToolSchema || false,
      gatewayOptions: undefined, // OpenAI plugin doesn't use gateway authentication
    });
  }
}

export class LLMStream extends inference.LLMStream {}

const VLMRUN_TIMEOUT_MS = 70_000;
const VLMRUN_UNSUPPORTED_SAMPLING: Readonly<Record<string, ReadonlySet<string>>> = {
  'google/diffusiongemma-26b-a4b-it': new Set(['temperature']),
};

class VLMRunLLM extends LLM {
  readonly #extraBody?: Record<string, unknown>;

  constructor(
    opts: Partial<{
      model: string | VLMRunChatModels;
      apiKey: string;
      baseURL: string;
      client: OpenAI;
      temperature: number;
      topP: number;
      parallelToolCalls: boolean;
      toolChoice: llm.ToolChoice;
      maxCompletionTokens: number;
      extraBody: Record<string, unknown>;
    }>,
  ) {
    const model = opts.model ?? 'qwen/qwen4-35b-a3b';
    for (const [name, value] of [
      ['temperature', opts.temperature],
      ['top_p', opts.topP],
    ] as const) {
      if (value !== undefined && VLMRUN_UNSUPPORTED_SAMPLING[model]?.has(name)) {
        throw new Error(`VLM Run model ${JSON.stringify(model)} does not accept ${name}`);
      }
    }

    const apiKey = opts.apiKey || process.env.VLMRUN_API_KEY;
    if (!apiKey && !opts.client) {
      throw new Error(
        'VLMRUN_API_KEY is required, either as argument or set VLMRUN_API_KEY environment variable',
      );
    }
    const client =
      opts.client ??
      new OpenAI({
        apiKey,
        baseURL: opts.baseURL ?? 'https://gateway.vlm.run/openai',
        defaultHeaders: { 'X-VLMRun-Client': `livekit-agents/${__PACKAGE_VERSION__}` },
        maxRetries: 0,
      });
    super({
      model,
      client,
      temperature: opts.temperature,
      topP: opts.topP,
      parallelToolCalls: opts.parallelToolCalls,
      toolChoice: opts.toolChoice,
      maxCompletionTokens: opts.maxCompletionTokens,
      strictToolSchema: false,
    });
    this.#extraBody = opts.extraBody;
  }

  override label(): string {
    return 'openai.LLM.withVLMRun';
  }

  override get _defaultTimeoutMs(): number {
    return VLMRUN_TIMEOUT_MS;
  }

  override get _honorRetryAfter(): boolean {
    return true;
  }

  override chat({
    chatCtx,
    connOptions,
    ...options
  }: {
    chatCtx: llm.ChatContext;
    toolCtx?: llm.ToolContextLike;
    connOptions?: APIConnectOptions;
    parallelToolCalls?: boolean;
    toolChoice?: llm.ToolChoice;
    extraKwargs?: Record<string, unknown>;
  }): LLMStream {
    const extraHeaders = {
      ...((options.extraKwargs?.extra_headers as Record<string, string> | undefined) ?? {}),
      'X-VLMRun-Client': `livekit-agents/${__PACKAGE_VERSION__}`,
    };
    return super.chat({
      ...options,
      chatCtx: vlmrunChatContext(chatCtx),
      connOptions: vlmrunConnOptions(connOptions),
      extraKwargs: {
        ...options.extraKwargs,
        extra_headers: extraHeaders,
        ...(this.#extraBody === undefined ? {} : { extra_body: this.#extraBody }),
      },
    });
  }
}

function vlmrunConnOptions(connOptions?: APIConnectOptions): APIConnectOptions {
  return !connOptions ||
    connOptions === DEFAULT_API_CONNECT_OPTIONS ||
    (connOptions as _SessionLLMConnectOptions)[_inheritedAPITimeout]
    ? { ...DEFAULT_API_CONNECT_OPTIONS, ...connOptions, timeoutMs: VLMRUN_TIMEOUT_MS }
    : connOptions;
}

function vlmrunChatContext(chatCtx: llm.ChatContext): llm.ChatContext {
  let preambleIndex = -1;
  let lastWireIndex = -1;
  const items: llm.ChatItem[] = [];

  for (const item of chatCtx.items) {
    if (item.type === 'message' && (item.role === 'system' || item.role === 'developer')) {
      const preamble = items[preambleIndex];
      if (lastWireIndex === -1) {
        preambleIndex = items.length;
        lastWireIndex = preambleIndex;
        items.push(
          item.role === 'developer' ? llm.ChatMessage.create({ ...item, role: 'system' }) : item,
        );
      } else if (
        lastWireIndex === preambleIndex &&
        preamble?.type === 'message' &&
        item.role === 'system' &&
        item.id === 'lk.agent_task.instructions'
      ) {
        items[preambleIndex] = llm.ChatMessage.create({
          ...preamble,
          content: [...preamble.content, ...item.content],
        });
      } else {
        const content: llm.ChatContent[] = item.content.filter(
          (part) => typeof part !== 'string' && 'type' in part && part.type === 'image_content',
        );
        if (item.rawTextContent) {
          content.unshift(
            `New instructions received. Apply them carefully: ${item.rawTextContent}`,
          );
        }
        if (content.length > 0) {
          lastWireIndex = items.length;
          items.push(
            llm.ChatMessage.create({
              role: 'user',
              content,
              id: item.id,
              createdAt: item.createdAt,
            }),
          );
        }
      }
      continue;
    }

    if (['message', 'function_call', 'function_call_output'].includes(item.type)) {
      lastWireIndex = items.length;
    }
    items.push(item);
  }

  if (!items.some((item) => item.type === 'message' && item.role === 'user')) {
    items.splice(preambleIndex + 1, 0, new llm.ChatMessage({ role: 'user', content: '(empty)' }));
  }
  return new llm.ChatContext(items);
}
