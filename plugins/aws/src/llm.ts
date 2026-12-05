// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  BedrockRuntimeClient,
  type BedrockRuntimeClientConfig,
  BedrockRuntimeServiceException,
  ConverseStreamCommand,
  type ConverseStreamCommandInput,
  type ConverseStreamOutput,
  type InferenceConfiguration,
  type Message,
  type SystemContentBlock,
  type Tool,
  type ToolConfiguration,
} from '@aws-sdk/client-bedrock-runtime';
import type { APIConnectOptions } from '@livekit/agents';
import {
  APIConnectionError,
  APIError,
  APIStatusError,
  APITimeoutError,
  DEFAULT_API_CONNECT_OPTIONS,
  llm,
} from '@livekit/agents';
import { log } from './log.js';
import type { ChatModels } from './models.js';

// Nova 2 Lite has no on-demand throughput, so it is only served through an inference profile
const DEFAULT_MODEL = 'global.amazon.nova-2-lite-v1:0';
const DEFAULT_REGION = 'us-east-1';
const USER_AGENT = 'x-client-framework:livekit-plugins-aws';

/**
 * Model IDs that reject `temperature`/`topP` in the Converse API's `inferenceConfig` with a
 * ValidationException ("... is deprecated for this model"). Matched as case-insensitive
 * substrings so region-prefixed IDs and inference profile ARNs containing the model name are
 * covered too.
 */
const MODELS_REJECTING_SAMPLING_PARAMS = [
  'claude-opus-4-7',
  'claude-opus-4-8',
  'claude-opus-5',
  'claude-sonnet-5',
  'claude-fable-5',
  // OpenAI GPT-5.6/GPT-6 reject the temperature field. gpt-oss still accepts both, so it stays
  // off this list.
  'gpt-5.6',
  'gpt-6',
];

/**
 * Model IDs that reject a forced `toolChoice` (`any`/`tool`) with a ValidationException. Matched
 * the same way as {@link MODELS_REJECTING_SAMPLING_PARAMS}.
 */
const MODELS_REJECTING_FORCED_TOOL_CHOICE = [
  'claude-opus-5-5',
  'claude-sonnet-5-5',
  'claude-fable-5-1',
];

/**
 * A signed reasoning block, kept on the tool call it precedes so the follow-up request can send
 * it back unchanged. Redacted content is base64 encoded to keep the chat history JSON-safe.
 * `leading` is true when the model produced it before any text or tool call of the response, and
 * false when it came after some, which the replay needs to keep the original order. The `aws`
 * provider format reads this shape from `FunctionCall.extra.aws.reasoning`.
 */
type StoredReasoning =
  | { reasoningText: { text: string; signature: string }; leading: boolean }
  | { redactedContent: string; leading: boolean };

/** A reasoning content block being assembled from its stream deltas. */
interface PendingReasoning {
  text: string;
  signature?: string;
  /** Encrypted fragments, in arrival order; the block is their concatenation. */
  redactedContent: Uint8Array[];
}

type DocumentType = NonNullable<ConverseStreamCommandInput['additionalModelRequestFields']>;

/** The request fields {@link LLM.chat} resolves; messages and system are added by the stream. */
type ConverseRequest = Omit<ConverseStreamCommandInput, 'messages' | 'system'>;

/**
 * Whether a model accepts the tool result `status` field.
 *
 * @remarks
 * AWS documents it as supported only by Amazon Nova and Anthropic Claude 3 and 4 models. An
 * application inference profile hides its model behind a user-chosen name, so it is never guessed
 * from the name; callers can use the explicit `supportsToolResultStatus` override.
 *
 * @see https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_ToolResultBlock.html
 */
function modelSupportsToolResultStatus(modelId: string): boolean {
  const lowered = modelId.toLowerCase();
  if (lowered.includes('application-inference-profile')) {
    return false;
  }
  return lowered.includes('amazon.nova-') || /claude-[a-z-]*[34](?:[-.]|$)/.test(lowered);
}

function modelMatches(modelId: string, names: string[]): boolean {
  const lowered = modelId.toLowerCase();
  // Application inference profiles hide the underlying model behind a user-chosen name, so a
  // substring match would both miss rejecting models and misclassify profiles merely named after
  // one. Never guess for those; callers can use the explicit `supportsSamplingParams` override.
  if (lowered.includes('application-inference-profile')) {
    return false;
  }
  return names.some((name) => lowered.includes(name));
}

/** Configuration options for the AWS Bedrock LLM. */
export interface LLMOptions {
  /**
   * Bedrock model ID, inference profile ID or inference profile ARN. Defaults to
   * `$BEDROCK_INFERENCE_PROFILE_ARN`, then the global inference profile `global.amazon.nova-2-lite-v1:0`.
   *
   * @see https://docs.aws.amazon.com/bedrock/latest/userguide/inference-profiles-use.html
   */
  model: string | ChatModels;
  /**
   * AWS region for Bedrock requests. Defaults to `$AWS_REGION`, then `$AWS_DEFAULT_REGION`,
   * then `us-east-1`.
   */
  region?: string;
  /**
   * AWS credentials, e.g. `{ accessKeyId, secretAccessKey, sessionToken }` or a credential
   * provider. Defaults to the AWS SDK default credential provider chain (environment
   * variables, shared config and credentials files, SSO, and container or instance roles).
   */
  credentials?: BedrockRuntimeClientConfig['credentials'];
  /**
   * Sampling temperature. Ignored, with a warning, for models that reject sampling parameters,
   * e.g. Claude Opus 4.7/4.8, Opus 5, Sonnet 5, Fable 5 and OpenAI GPT-5.6/GPT-6.
   */
  temperature?: number;
  /** Maximum number of tokens to generate. */
  maxOutputTokens?: number;
  /** Nucleus sampling probability. Ignored like {@link LLMOptions.temperature}. */
  topP?: number;
  /**
   * Tool selection strategy. Forced choices (`required` or a named tool) are sent as `auto`,
   * with a warning, for models that reject them, e.g. Claude Opus 5.5 and Fable 5.1.
   */
  toolChoice?: llm.ToolChoice;
  /** Model-specific fields sent as `additionalModelRequestFields` in the Converse request. */
  additionalRequestFields?: Record<string, unknown>;
  /** Cache the system prompt to reduce input token cost. Defaults to `false`. */
  cacheSystem?: boolean;
  /** Cache the tool definitions to reduce input token cost. Defaults to `false`. */
  cacheTools?: boolean;
  /**
   * Cache the conversation so far by ending it with a cache point (after the latest user
   * message, tool call or tool result, before per-turn instructions), so each turn reads earlier
   * turns from the cache instead of processing them again. Uses one of Bedrock's 4 cache points
   * per request. Only for models that support prompt caching. Defaults to `false`.
   */
  cacheMessages?: boolean;
  /**
   * Whether the model accepts `temperature`/`topP`. By default this is detected from the model
   * ID, which cannot work for application inference profile ARNs that hide the underlying
   * model; set `false` for those to drop sampling parameters instead of triggering a
   * ValidationException.
   */
  supportsSamplingParams?: boolean;
  /**
   * Whether the model accepts the tool result `status` field. By default this is detected from the
   * model ID (Amazon Nova and Anthropic Claude 3 and 4 models), which cannot work for application
   * inference profile ARNs that hide the underlying model. When `false`, the field is omitted and
   * the result text is sent either way.
   */
  supportsToolResultStatus?: boolean;
  /**
   * Pre-configured Bedrock Runtime client. When set, `region` and `credentials` are ignored and
   * the client's own retry policy applies.
   */
  client?: BedrockRuntimeClient;
}

/**
 * AWS Bedrock LLM for LiveKit Agents.
 *
 * @remarks
 * Uses the Bedrock Converse streaming API, which provides one request format for every model
 * Bedrock serves. Supports streaming text, tool calling and prompt caching.
 *
 * @see https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_ConverseStream.html
 */
export class LLM extends llm.LLM {
  #opts: LLMOptions;
  #client: BedrockRuntimeClient;
  #supportsSamplingParams: boolean;
  #supportsToolResultStatus: boolean;
  #samplingParamsWarned = false;
  #forcedToolChoiceWarned = false;

  /**
   * Create a new instance of AWS Bedrock LLM.
   *
   * @param opts - Options for the LLM. All fields are optional; see {@link LLMOptions}.
   */
  constructor(opts: Partial<LLMOptions> = {}) {
    super();

    this.#opts = {
      ...opts,
      model: opts.model || process.env.BEDROCK_INFERENCE_PROFILE_ARN || DEFAULT_MODEL,
    };
    this.#supportsSamplingParams =
      opts.supportsSamplingParams ??
      !modelMatches(this.#opts.model, MODELS_REJECTING_SAMPLING_PARAMS);
    this.#supportsToolResultStatus =
      opts.supportsToolResultStatus ?? modelSupportsToolResultStatus(this.#opts.model);

    this.#client =
      opts.client ??
      new BedrockRuntimeClient({
        region:
          opts.region || process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || DEFAULT_REGION,
        credentials: opts.credentials,
        customUserAgent: USER_AGENT,
        // the framework owns retries
        maxAttempts: 1,
      });
  }

  /** @returns Human-readable label for logging. */
  label(): string {
    return 'aws.LLM';
  }

  /** @returns The model ID or inference profile ARN being used. */
  get model(): string {
    return this.#opts.model;
  }

  /** @returns The provider name. */
  get provider(): string {
    return 'AWS Bedrock';
  }

  /**
   * Creates a streaming chat completion.
   *
   * @remarks
   * Maps `toolChoice` to the Converse API:
   * - `"auto"` → `{ auto: {} }`
   * - `"required"` → `{ any: {} }`
   * - `{ type: "function", function: { name } }` → `{ tool: { name } }`
   * - `"none"` → no tool configuration; tool calls and results are left out of the history,
   *   since Bedrock rejects them without one
   *
   * Bedrock has no parallel tool call setting, so `parallelToolCalls` is ignored. `extraKwargs`
   * are merged into the Converse request last.
   */
  chat({
    chatCtx,
    toolCtx: toolCtxInput,
    connOptions = DEFAULT_API_CONNECT_OPTIONS,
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
    const toolConfig = this.#buildToolConfig(toolCtx, toolChoice ?? this.#opts.toolChoice);
    if (!toolConfig) {
      chatCtx = chatCtx.copy({ excludeFunctionCall: true });
    }

    const request: ConverseRequest = {
      modelId: this.#opts.model,
      inferenceConfig: this.#buildInferenceConfig(),
      ...(toolConfig && { toolConfig }),
      ...(this.#opts.additionalRequestFields && {
        additionalModelRequestFields: this.#opts.additionalRequestFields as DocumentType,
      }),
      ...extraKwargs,
    };

    return new LLMStream(this, {
      client: this.#client,
      request,
      cacheSystem: this.#opts.cacheSystem ?? false,
      cacheMessages: this.#opts.cacheMessages ?? false,
      supportsToolResultStatus: this.#supportsToolResultStatus,
      chatCtx,
      toolCtx,
      connOptions,
    });
  }

  #buildToolConfig(
    toolCtx: llm.ToolContext | undefined,
    toolChoice: llm.ToolChoice | undefined,
  ): ToolConfiguration | undefined {
    // Bedrock's toolChoice only accepts auto/any/tool, with no "none" equivalent: leave the tool
    // configuration out entirely when the caller wants no tools for this turn.
    if (!toolCtx || toolChoice === 'none') {
      return undefined;
    }

    // Provider tools have no Converse representation; only function tools are sent.
    const tools: Tool[] = llm.sortedToolEntries(toolCtx).map(([name, tool]) => ({
      toolSpec: {
        name,
        ...(tool.description && { description: tool.description }),
        inputSchema: {
          json: (tool.parameters
            ? llm.toJsonSchema(tool.parameters, false)
            : { type: 'object', properties: {} }) as DocumentType,
        },
      },
    }));
    if (tools.length === 0) {
      return undefined;
    }
    if (this.#opts.cacheTools) {
      tools.push({ cachePoint: { type: 'default' } });
    }

    const toolConfig: ToolConfiguration = { tools };
    if (toolChoice === 'auto') {
      toolConfig.toolChoice = { auto: {} };
    } else if (toolChoice === 'required') {
      toolConfig.toolChoice = { any: {} };
    } else if (typeof toolChoice === 'object' && toolChoice.type === 'function') {
      toolConfig.toolChoice = { tool: { name: toolChoice.function.name } };
    }

    const forced =
      toolConfig.toolChoice !== undefined &&
      ('any' in toolConfig.toolChoice || 'tool' in toolConfig.toolChoice);
    if (forced && modelMatches(this.#opts.model, MODELS_REJECTING_FORCED_TOOL_CHOICE)) {
      if (!this.#forcedToolChoiceWarned) {
        log().warn(
          { model: this.#opts.model },
          "aws bedrock llm: this model does not support a forced tool_choice; sending 'auto' to avoid a ValidationException",
        );
        this.#forcedToolChoiceWarned = true;
      }
      toolConfig.toolChoice = { auto: {} };
    }

    return toolConfig;
  }

  #buildInferenceConfig(): InferenceConfiguration {
    const { maxOutputTokens, temperature, topP } = this.#opts;
    const config: InferenceConfiguration = {};
    if (maxOutputTokens !== undefined) {
      config.maxTokens = maxOutputTokens;
    }

    if (!this.#supportsSamplingParams) {
      if ((temperature !== undefined || topP !== undefined) && !this.#samplingParamsWarned) {
        log().warn(
          { model: this.#opts.model },
          "aws bedrock llm: this model does not support 'temperature'/'top_p'; ignoring them to avoid a ValidationException",
        );
        this.#samplingParamsWarned = true;
      }
      return config;
    }

    if (temperature !== undefined) {
      config.temperature = temperature;
    }
    if (topP !== undefined) {
      config.topP = topP;
    }
    return config;
  }
}

/**
 * Streaming response handler for the Bedrock Converse streaming API.
 *
 * @remarks
 * Emits text deltas as they arrive, a tool call once its content block stops, and the token
 * usage from the final `metadata` event. Reasoning deltas are not surfaced.
 */
export class LLMStream extends llm.LLMStream {
  #client: BedrockRuntimeClient;
  #request: ConverseRequest;
  #cacheSystem: boolean;
  #cacheMessages: boolean;
  #supportsToolResultStatus: boolean;
  #toolCallId?: string;
  #fncName?: string;
  #fncRawArgs?: string;
  #pendingReasoning = new Map<number, PendingReasoning>();
  #completedReasoning: StoredReasoning[] = [];
  #hasOutput = false;

  constructor(
    llmInstance: LLM,
    {
      client,
      request,
      cacheSystem,
      cacheMessages,
      supportsToolResultStatus,
      chatCtx,
      toolCtx,
      connOptions,
    }: {
      client: BedrockRuntimeClient;
      /** The resolved Converse request, without `messages` and `system`. */
      request: Omit<ConverseStreamCommandInput, 'messages' | 'system'>;
      cacheSystem: boolean;
      cacheMessages: boolean;
      supportsToolResultStatus: boolean;
      chatCtx: llm.ChatContext;
      toolCtx?: llm.ToolContext;
      connOptions: APIConnectOptions;
    },
  ) {
    super(llmInstance, { chatCtx, toolCtx, connOptions });
    this.#client = client;
    this.#request = request;
    this.#cacheSystem = cacheSystem;
    this.#cacheMessages = cacheMessages;
    this.#supportsToolResultStatus = supportsToolResultStatus;
  }

  protected async run(): Promise<void> {
    let retryable = true;
    this.#toolCallId = undefined;
    this.#fncName = undefined;
    this.#fncRawArgs = undefined;
    this.#pendingReasoning.clear();
    this.#completedReasoning = [];
    this.#hasOutput = false;

    const timeoutController = new AbortController();
    const timer = setTimeout(() => timeoutController.abort(), this.connOptions.timeoutMs);

    try {
      const [messages, extraData] = (await this.chatCtx.toProviderFormat('aws', true, {
        cacheMessages: this.#cacheMessages,
        supportsToolResultStatus: this.#supportsToolResultStatus,
      })) as [Message[], { systemMessages: string[] | null }];

      const input: ConverseStreamCommandInput = { ...this.#request, messages };
      if (extraData.systemMessages) {
        const system: SystemContentBlock[] = extraData.systemMessages.map((text) => ({ text }));
        if (this.#cacheSystem) {
          system.push({ cachePoint: { type: 'default' } });
        }
        input.system = system;
      }

      const response = await this.#client.send(new ConverseStreamCommand(input), {
        abortSignal: AbortSignal.any([this.abortController.signal, timeoutController.signal]),
      });
      clearTimeout(timer);

      const requestId = response.$metadata.requestId ?? '';
      if (!response.stream) {
        throw new APIConnectionError({
          message: 'aws bedrock llm: response has no stream',
          options: { retryable },
        });
      }

      for await (const event of response.stream) {
        const chunk = this.#parseEvent(requestId, event);
        if (chunk) {
          retryable = false;
          this.queue.put(chunk);
        }
      }
    } catch (error: unknown) {
      if (this.abortController.signal.aborted) {
        return;
      }
      if (error instanceof APIError) {
        throw error;
      }
      if (timeoutController.signal.aborted) {
        throw new APITimeoutError({
          message: 'aws bedrock llm: request timed out',
          options: { retryable },
        });
      }

      const message = `aws bedrock llm: error generating content: ${
        error instanceof Error ? error.message : String(error)
      }`;
      // Bedrock rejected the request itself, e.g. a ValidationException. Keep the HTTP status so
      // a 4xx is not retried; throttling and 5xx still are. Exceptions raised mid-stream carry no
      // status and are treated as connection errors.
      const statusCode =
        error instanceof BedrockRuntimeServiceException
          ? error.$metadata?.httpStatusCode
          : undefined;
      if (error instanceof BedrockRuntimeServiceException && statusCode !== undefined) {
        throw new APIStatusError({
          message,
          options: {
            statusCode,
            requestId: error.$metadata.requestId,
            body: { name: error.name },
            retryable,
          },
        });
      }
      throw new APIConnectionError({ message, options: { retryable } });
    } finally {
      clearTimeout(timer);
    }
  }

  #collectReasoning(
    index: number | undefined,
    delta: NonNullable<
      NonNullable<ConverseStreamOutput['contentBlockDelta']>['delta']
    >['reasoningContent'],
  ): void {
    if (index === undefined || !delta) {
      return;
    }
    const block = this.#pendingReasoning.get(index) ?? { text: '', redactedContent: [] };
    if (delta.text !== undefined) {
      block.text += delta.text;
    }
    if (delta.signature !== undefined) {
      block.signature = delta.signature;
    }
    if (delta.redactedContent !== undefined) {
      block.redactedContent.push(delta.redactedContent);
    }
    this.#pendingReasoning.set(index, block);
  }

  /**
   * Completes the reasoning block at `index`, if there is one. Only signed or redacted blocks are
   * kept: models that do not require reasoning replay stream unsigned text that must not be sent
   * back.
   */
  #finishReasoning(index: number | undefined): void {
    const block = index === undefined ? undefined : this.#pendingReasoning.get(index);
    if (index === undefined || !block) {
      return;
    }
    this.#pendingReasoning.delete(index);
    const leading = !this.#hasOutput;
    if (block.redactedContent.length > 0) {
      this.#completedReasoning.push({
        redactedContent: Buffer.concat(block.redactedContent).toString('base64'),
        leading,
      });
    } else if (block.signature) {
      this.#completedReasoning.push({
        reasoningText: { text: block.text, signature: block.signature },
        leading,
      });
    }
  }

  /** Takes the completed reasoning blocks as the `extra` of the tool call that follows them. */
  #takeReasoning(): Record<string, unknown> | undefined {
    if (this.#completedReasoning.length === 0) {
      return undefined;
    }
    const extra = { aws: { reasoning: this.#completedReasoning } };
    this.#completedReasoning = [];
    return extra;
  }

  #parseEvent(requestId: string, event: ConverseStreamOutput): llm.ChatChunk | undefined {
    if (event.contentBlockStart) {
      const toolUse = event.contentBlockStart.start?.toolUse;
      if (toolUse) {
        this.#toolCallId = toolUse.toolUseId;
        this.#fncName = toolUse.name;
        this.#fncRawArgs = '';
      }
      return undefined;
    }

    if (event.contentBlockDelta) {
      const delta = event.contentBlockDelta.delta;
      if (delta?.toolUse) {
        this.#fncRawArgs = (this.#fncRawArgs ?? '') + (delta.toolUse.input ?? '');
      } else if (delta?.text !== undefined) {
        if (delta.text) {
          this.#hasOutput = true;
        }
        return { id: requestId, delta: { role: 'assistant', content: delta.text } };
      } else if (delta?.reasoningContent) {
        // Reasoning is never surfaced as output; it is kept for the tool call it precedes.
        this.#collectReasoning(event.contentBlockDelta.contentBlockIndex, delta.reasoningContent);
      } else {
        log().warn({ event }, 'aws bedrock llm: unknown chunk type');
      }
      return undefined;
    }

    if (event.metadata) {
      const usage = event.metadata.usage;
      // Bedrock reports inputTokens net of the cache and puts the cached tokens in their own
      // fields, so add them back for promptTokens to include cached tokens.
      const cacheReadTokens = usage?.cacheReadInputTokens ?? 0;
      const cacheCreationTokens = usage?.cacheWriteInputTokens ?? 0;
      const promptTokens = (usage?.inputTokens ?? 0) + cacheReadTokens + cacheCreationTokens;
      const completionTokens = usage?.outputTokens ?? 0;
      return {
        id: requestId,
        usage: {
          completionTokens,
          promptTokens,
          promptCachedTokens: cacheReadTokens,
          cacheCreationTokens,
          totalTokens: promptTokens + completionTokens,
        },
      };
    }

    if (event.contentBlockStop) {
      this.#finishReasoning(event.contentBlockStop.contentBlockIndex);
    }

    if (event.contentBlockStop && this.#toolCallId !== undefined) {
      if (!this.#fncName) {
        log().warn('aws bedrock llm: no function name in the response');
        this.#toolCallId = this.#fncName = this.#fncRawArgs = undefined;
        return undefined;
      }
      const chunk: llm.ChatChunk = {
        id: requestId,
        delta: {
          role: 'assistant',
          toolCalls: [
            llm.FunctionCall.create({
              callId: this.#toolCallId,
              name: this.#fncName,
              args: this.#fncRawArgs ?? '',
              extra: this.#takeReasoning(),
            }),
          ],
        },
      };
      this.#toolCallId = this.#fncName = this.#fncRawArgs = undefined;
      this.#hasOutput = true;
      return chunk;
    }

    return undefined;
  }
}
