// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import Anthropic from '@anthropic-ai/sdk';
import type { APIConnectOptions } from '@livekit/agents';
import {
  APIConnectionError,
  APIStatusError,
  APITimeoutError,
  DEFAULT_API_CONNECT_OPTIONS,
  llm,
  log,
} from '@livekit/agents';
import type { ChatModels } from './models.js';

const NO_FORCED_TOOL_CHOICE_PATTERNS = [
  'claude-opus-5-5',
  'claude-sonnet-5-5',
  'claude-fable-5-1',
  'claude-mythos-5-1',
];
type RequestParams = Anthropic.MessageCreateParamsStreaming;
type ReplayBlock =
  | { type: 'tool_use'; id: string }
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string; signature?: string }
  | { type: 'redacted_thinking'; data: string };

// Voice generation assigns `<speech message id>/fnc_<index>` to each tool call.
// A standalone SDK call carries its own item ID and does not require a saved transcript.
function indexMiniMaxReplay(chatCtx: llm.ChatContext, key: string) {
  const calls = new Map<string, llm.FunctionCall>();
  const transcripts = new Map<string, llm.ChatMessage>();
  const skipTranscripts = new Set<llm.ChatMessage>();
  const turns = new Map<
    string,
    { blocks: ReplayBlock[]; wireText: string; useWireText?: boolean }
  >();
  for (const item of chatCtx.items) {
    if (item.type === 'function_call') calls.set(item.callId, item);
    if (item.type === 'message' && item.role === 'assistant') transcripts.set(item.id, item);
  }
  for (const call of calls.values()) {
    const recorded = call.extra[key];
    const blocks: ReplayBlock[] = Array.isArray(recorded) ? recorded : [];
    if (!blocks.some((block) => block.type === 'tool_use' && block.id === call.callId)) continue;
    const wireText = blocks.map((block) => (block.type === 'text' ? block.text : '')).join('');
    const speechId = /^(.*)\/fnc_\d+$/.exec(call.id)?.[1];
    const transcript = speechId ? transcripts.get(speechId) : undefined;
    const useWireText = speechId
      ? Boolean(transcript && transcript.rawTextContent?.trim() === wireText.trim())
      : undefined;
    if (transcript && useWireText) skipTranscripts.add(transcript);
    const turn = { blocks, wireText, useWireText };
    // Calls can share timestamps and be inserted in completion order; index all members
    // before rendering so the first encountered member emits the group exactly once.
    for (const block of blocks) if (block.type === 'tool_use') turns.set(block.id, turn);
  }
  return { calls, turns, skipTranscripts };
}

async function userContentWithImages(chatCtx: llm.ChatContext) {
  const byMessage = new Map<llm.ChatMessage, Anthropic.ContentBlockParam[]>();
  for (const item of chatCtx.items) {
    if (
      item.type !== 'message' ||
      item.role !== 'user' ||
      !item.content.some((c) => typeof c !== 'string' && c.type === 'image_content')
    )
      continue;
    const blocks: Anthropic.ContentBlockParam[] = [];
    for (const part of item.content) {
      if (typeof part === 'string' || part.type === 'instructions') {
        const text = typeof part === 'string' ? part : part.value;
        if (text) blocks.push({ type: 'text', text });
      } else if (part.type === 'image_content') {
        const image = await llm.serializeImage(part);
        // This SDK's types predate URL sources, supported by the Messages wire API.
        const source = image.externalUrl
          ? { type: 'url', url: image.externalUrl }
          : { type: 'base64', media_type: image.mimeType, data: image.base64Data };
        if (image.inferenceDetail && image.inferenceDetail !== 'auto')
          Object.assign(source, { detail: image.inferenceDetail });
        blocks.push({ type: 'image', source } as Anthropic.ImageBlockParam);
      }
    }
    byMessage.set(item, blocks);
  }
  return byMessage;
}

/** Configuration options for the Anthropic LLM plugin. */
export interface LLMOptions {
  /** The model identifier to use. */
  model: string | ChatModels;
  /** Anthropic API key. Falls back to the `ANTHROPIC_API_KEY` environment variable. */
  apiKey?: string;
  /** Custom base URL for the Anthropic API. */
  baseURL?: string;
  /** Sampling temperature. */
  temperature?: number;
  /** Pre-configured Anthropic client instance. */
  client?: Anthropic;
  /** Vendor client retries. Defaults to 0 because the framework owns retries. */
  maxRetries?: number;
  /** Tool selection strategy. */
  toolChoice?: llm.ToolChoice;
  /** Whether to allow parallel tool calls. */
  parallelToolCalls?: boolean;
  /** Maximum number of tokens in the response. Defaults to 4096. */
  maxTokens?: number;
}

const defaultLLMOptions: LLMOptions = {
  model: 'claude-sonnet-4-6',
  /* eslint-disable-next-line turbo/no-undeclared-env-vars */
  apiKey: process.env.ANTHROPIC_API_KEY,
  parallelToolCalls: true,
};

/**
 * Anthropic LLM provider for LiveKit Agents.
 *
 * @remarks
 * Implements the {@link llm.LLM} interface using the Anthropic Messages API.
 * Supports streaming, tool calling, and system prompt isolation required by
 * Claude 3.5+ models.
 */
export class LLM extends llm.LLM {
  #opts: LLMOptions;
  #client: Anthropic;
  #forcedToolChoiceWarned = false;
  #format: 'anthropic' | 'minimax';

  constructor(
    opts: Partial<LLMOptions> = defaultLLMOptions,
    format: 'anthropic' | 'minimax' = 'anthropic',
  ) {
    super();

    this.#opts = { ...defaultLLMOptions, ...opts };
    this.#format = format;
    if (!this.#opts.apiKey && !this.#opts.client) {
      throw new Error(
        'Anthropic API key is required, whether as an argument or as $ANTHROPIC_API_KEY',
      );
    }

    this.#client =
      this.#opts.client ||
      new Anthropic({
        baseURL: this.#opts.baseURL,
        apiKey: this.#opts.apiKey,
        maxRetries: this.#opts.maxRetries ?? 0,
      });
  }

  /** @returns Human-readable label for logging. */
  label(): string {
    return 'anthropic.LLM';
  }

  /** @returns The model identifier being used. */
  get model(): string {
    return this.#opts.model;
  }

  /** @returns The API provider host. */
  get provider(): string {
    try {
      const url = new URL(this.#client.baseURL);
      return url.host;
    } catch {
      return 'api.anthropic.com';
    }
  }

  protected override async _prewarmImpl(signal: AbortSignal): Promise<void> {
    await this.#client.models.list({ limit: 1 }, { signal });
  }

  /**
   * Converts a framework ChatContext into Anthropic's message format.
   *
   * @remarks
   * - System prompts are isolated into a separate `TextBlockParam[]` array
   *   (required by Claude 3.5+).
   * - `function_call` items are mapped to Anthropic `tool_use` content blocks.
   * - `function_call_output` items are mapped to `tool_result` content blocks.
   * - Consecutive same-role messages are merged to satisfy Anthropic's
   *   strict alternating-turn requirement.
   * - A dummy `(empty)` user message is injected if the conversation doesn't
   *   start with a user turn.
   * - A dummy user message is appended if the conversation ends with an
   *   assistant turn, since Claude 4.6+ does not support prefilling.
   */
  protected _buildAnthropicContext(
    chatCtx: llm.ChatContext,
    userContent?: ReadonlyMap<llm.ChatMessage, Anthropic.ContentBlockParam[]>,
  ): {
    system: Anthropic.TextBlockParam[];
    messages: Anthropic.MessageParam[];
  } {
    const system: Anthropic.TextBlockParam[] = [];
    const rawMessages: Anthropic.MessageParam[] = [];
    const replay =
      this.#format === 'minimax'
        ? indexMiniMaxReplay(chatCtx, this.label() + ':' + this.model)
        : undefined;
    const replayedCalls = new Set<string>();
    const toolBlock = (call: llm.FunctionCall): Anthropic.ToolUseBlockParam => ({
      type: 'tool_use',
      id: call.callId,
      name: call.name,
      input: JSON.parse(call.args || '{}'),
    });

    for (const msg of chatCtx.items) {
      if (msg.type === 'message') {
        if (replay?.skipTranscripts.has(msg)) continue;
        const textContent = msg.rawTextContent || '';
        if (msg.role === 'system' || msg.role === 'developer') {
          system.push({ type: 'text', text: textContent });
        } else if (msg.role === 'user' || msg.role === 'assistant') {
          rawMessages.push({
            role: msg.role,
            content: userContent?.get(msg) ?? textContent,
          });
        }
      } else if (msg.type === 'function_call') {
        if (replayedCalls.has(msg.callId)) continue;
        const turn = replay?.turns.get(msg.callId);
        if (!turn) {
          rawMessages.push({ role: 'assistant', content: [toolBlock(msg)] });
          continue;
        }

        // The voice pipeline stores spoken text separately from tool calls. Replace only
        // the matching transcript; an interrupted or manually edited transcript takes priority.
        const previous = rawMessages.at(-1);
        let useWireText = turn.useWireText ?? true;
        if (
          turn.useWireText === undefined &&
          previous?.role === 'assistant' &&
          typeof previous.content === 'string'
        ) {
          useWireText = previous.content.trim() === turn.wireText.trim();
          if (useWireText) rawMessages.pop();
        }
        const content: Anthropic.ContentBlockParam[] = [];
        for (const block of turn.blocks) {
          if (block.type === 'tool_use') {
            const call = replay?.calls.get(block.id);
            if (call) {
              content.push(toolBlock(call));
              replayedCalls.add(call.callId);
            }
          } else if (block.type !== 'text' || useWireText) {
            // The installed SDK predates thinking blocks.
            content.push(block as Anthropic.ContentBlockParam);
          }
        }
        rawMessages.push({ role: 'assistant', content });
      } else if (msg.type === 'function_call_output') {
        // Map to Anthropic's tool_result content block (user role)
        rawMessages.push({
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: msg.callId,
              content: msg.output,
              is_error: msg.isError,
            },
          ],
        });
      }
    }

    // Merge consecutive same-role messages (Anthropic requires alternating turns)
    const messages: Anthropic.MessageParam[] = [];
    for (const msg of rawMessages) {
      const prev = messages[messages.length - 1];
      if (prev && prev.role === msg.role) {
        // Merge content into a single content array
        const prevContent = Array.isArray(prev.content)
          ? prev.content
          : [{ type: 'text' as const, text: prev.content as string }];
        const curContent = Array.isArray(msg.content)
          ? msg.content
          : [{ type: 'text' as const, text: msg.content as string }];
        prev.content = [...prevContent, ...curContent] as Anthropic.ContentBlockParam[];
      } else {
        messages.push({ ...msg });
      }
    }

    // Anthropic requires conversations to start with a user turn
    if (messages.length === 0 || messages[0]!.role !== 'user') {
      messages.unshift({ role: 'user', content: '(empty)' });
    }

    // Claude 4.6+ does not support prefilling (trailing assistant messages).
    if (messages.length > 0 && messages[messages.length - 1]!.role === 'assistant') {
      messages.push({ role: 'user', content: [{ type: 'text', text: '.' }] });
    }

    return { system, messages };
  }

  /**
   * Creates a streaming chat completion.
   *
   * @remarks
   * Maps `toolChoice` to Anthropic's format:
   * - `"required"` → `{ type: "any" }`
   * - `"none"` → clears tools
   * - `{ type: "function", function: { name } }` → `{ type: "tool", name }`
   */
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
    const extras: Record<string, unknown> = { ...extraKwargs };

    if (this.#opts.temperature !== undefined) extras.temperature = this.#opts.temperature;

    // Build Anthropic tool schemas
    const toolCtx = llm.toToolContext(toolCtxInput);
    const anthropicTools: Anthropic.Tool[] = [];
    if (toolCtx) {
      for (const [name, tool] of llm.sortedToolEntries(toolCtx)) {
        anthropicTools.push({
          name: name,
          description: tool.description || '',
          input_schema: (tool.parameters
            ? llm.toJsonSchema(tool.parameters, false)
            : { type: 'object', properties: {} }) as Anthropic.Tool.InputSchema,
        });
      }
    }

    // Map toolChoice and parallelToolCalls to Anthropic format
    const resolvedToolChoice = toolChoice ?? this.#opts.toolChoice;
    const resolvedParallel = parallelToolCalls ?? this.#opts.parallelToolCalls;

    if ((resolvedToolChoice || resolvedParallel !== undefined) && anthropicTools.length > 0) {
      let anthropicToolChoice: Record<string, unknown> | undefined = { type: 'auto' };

      if (typeof resolvedToolChoice === 'string') {
        if (resolvedToolChoice === 'required') {
          anthropicToolChoice = { type: 'any' };
        } else if (resolvedToolChoice === 'none') {
          // Clear tools entirely when none is requested
          anthropicTools.length = 0;
          anthropicToolChoice = undefined;
        }
      } else if (
        typeof resolvedToolChoice === 'object' &&
        'type' in resolvedToolChoice &&
        resolvedToolChoice.type === 'function'
      ) {
        const fn = (resolvedToolChoice as { function: { name: string } }).function;
        anthropicToolChoice = { type: 'tool', name: fn.name };
      }

      if (anthropicToolChoice) {
        const forced = anthropicToolChoice.type === 'any' || anthropicToolChoice.type === 'tool';
        if (
          forced &&
          NO_FORCED_TOOL_CHOICE_PATTERNS.some((pattern) => this.#opts.model.startsWith(pattern))
        ) {
          if (!this.#forcedToolChoiceWarned) {
            log().warn(
              { model: this.#opts.model },
              "anthropic llm: this model does not support a forced tool_choice; sending 'auto' instead",
            );
            this.#forcedToolChoiceWarned = true;
          }
          anthropicToolChoice = { type: 'auto' };
        }

        // Map parallelToolCalls
        if (resolvedParallel !== undefined) {
          anthropicToolChoice.disable_parallel_tool_use = !resolvedParallel;
        }
        extras.tool_choice = anthropicToolChoice;
      }
    }

    const buildParams = (
      content?: ReadonlyMap<llm.ChatMessage, Anthropic.ContentBlockParam[]>,
    ): RequestParams => {
      const { system, messages } = this._buildAnthropicContext(chatCtx, content);
      return {
        model: this.#opts.model,
        messages,
        system: system.length > 0 ? system : undefined,
        tools: anthropicTools.length > 0 ? anthropicTools : undefined,
        stream: true,
        max_tokens: this.#opts.maxTokens || 4096,
        ...extras,
      };
    };
    const requestParams =
      this.#format === 'minimax'
        ? async () => buildParams(await userContentWithImages(chatCtx))
        : buildParams();

    return new LLMStream(
      this,
      this.#client,
      requestParams,
      chatCtx,
      toolCtx,
      connOptions,
      this.#format === 'minimax' ? this.label() + ':' + this.model : undefined,
    );
  }
}

/**
 * Streaming response handler for Anthropic Messages API.
 *
 * @remarks
 * Parses SSE events including:
 * - `content_block_start` / `content_block_delta` / `content_block_stop` for text and tool use
 * - `message_start` / `message_delta` for token usage tracking
 * - Chain-of-thought `<thinking>` block filtering when tools are active
 */
export class LLMStream extends llm.LLMStream {
  #client: Anthropic;
  #requestParams: RequestParams | (() => Promise<RequestParams>);
  #thinkingKey?: string;
  #toolCallId?: string;
  #fncName?: string;
  #fncRawArgs?: string;
  #requestId = '';
  #ignoringCoT = false;
  #inputTokens = 0;
  #outputTokens = 0;
  #cacheCreationTokens = 0;
  #cacheReadTokens = 0;
  #toolCtx?: llm.ToolContext;

  constructor(
    llmInst: LLM,
    client: Anthropic,
    requestParams: RequestParams | (() => Promise<RequestParams>),
    chatCtx: llm.ChatContext,
    toolCtx: llm.ToolContext | undefined,
    connOptions: APIConnectOptions,
    thinkingKey?: string,
  ) {
    super(llmInst, { chatCtx, toolCtx, connOptions });
    this.#client = client;
    this.#requestParams = requestParams;
    this.#thinkingKey = thinkingKey;
    this.#toolCtx = toolCtx;
  }

  protected async run(): Promise<void> {
    let retryable = true;
    this.#toolCallId = undefined;
    this.#fncName = undefined;
    this.#fncRawArgs = undefined;
    this.#requestId = '';
    this.#ignoringCoT = false;
    this.#inputTokens = 0;
    this.#outputTokens = 0;
    this.#cacheCreationTokens = 0;
    this.#cacheReadTokens = 0;

    try {
      // Keep one ordered list on the first tool call. Later stream events fill in the
      // remaining blocks before the caller constructs the next turn.
      const replayBlocks: ReplayBlock[] = [];
      let replayAttached = false;
      const activeBlocks = new Map<number, ReplayBlock>();
      const params =
        typeof this.#requestParams === 'function'
          ? await this.#requestParams()
          : this.#requestParams;
      const stream = await this.#client.messages.create(params, {
        timeout: this.connOptions.timeoutMs,
      });
      for await (const event of stream) {
        if (this.#thinkingKey) {
          // The installed SDK predates thinking and signature events. Preserve the wire fields.
          if (event.type === 'content_block_start') {
            const source = event.content_block as typeof event.content_block | ReplayBlock;
            if (
              source.type === 'text' ||
              source.type === 'thinking' ||
              source.type === 'redacted_thinking'
            ) {
              const block = { ...source };
              replayBlocks.push(block);
              activeBlocks.set(event.index, block);
            } else if (source.type === 'tool_use') {
              replayBlocks.push({ type: 'tool_use', id: source.id });
            }
          } else if (event.type === 'content_block_stop') {
            activeBlocks.delete(event.index);
          } else if (event.type === 'content_block_delta') {
            const block = activeBlocks.get(event.index);
            const delta = event.delta as
              | typeof event.delta
              | { type: 'thinking_delta'; thinking: string }
              | { type: 'signature_delta'; signature: string };
            if (block?.type === 'thinking' && delta.type === 'thinking_delta')
              block.thinking += delta.thinking;
            if (block?.type === 'thinking' && delta.type === 'signature_delta')
              block.signature = (block.signature ?? '') + delta.signature;
            if (block?.type === 'text' && delta.type === 'text_delta') block.text += delta.text;
          }
        }
        if (event.type === 'message_start') {
          this.#requestId = event.message.id;
          this.#inputTokens = event.message.usage.input_tokens;
          this.#outputTokens = event.message.usage.output_tokens;
          this.#cacheCreationTokens = event.message.usage.cache_creation_input_tokens ?? 0;
          this.#cacheReadTokens = event.message.usage.cache_read_input_tokens ?? 0;
        } else if (event.type === 'message_delta') {
          this.#outputTokens = event.usage.output_tokens;
        } else if (
          event.type === 'content_block_start' &&
          event.content_block.type === 'tool_use'
        ) {
          this.#toolCallId = event.content_block.id;
          this.#fncName = event.content_block.name;
          this.#fncRawArgs = '';
        } else if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
          let text = event.delta.text;

          // Filter chain-of-thought <thinking> blocks when tools are active
          if (this.#toolCtx) {
            const thinkingStart = text.indexOf('<thinking>');
            if (thinkingStart >= 0) {
              const preThinking = text.slice(0, thinkingStart);
              if (preThinking) {
                this.queue.put({
                  id: this.#requestId,
                  delta: { role: 'assistant', content: preThinking },
                });
                retryable = false;
              }
              text = text.slice(thinkingStart + '<thinking>'.length);
              this.#ignoringCoT = true;
            }
            if (this.#ignoringCoT) {
              const thinkingEnd = text.indexOf('</thinking>');
              if (thinkingEnd >= 0) {
                text = text.slice(thinkingEnd + '</thinking>'.length);
                this.#ignoringCoT = false;
              }
            }
          }

          if (this.#ignoringCoT) {
            continue;
          }

          // A delta can be reduced to an empty string when it was entirely a
          // <thinking> block; don't emit it or mark the stream non-retryable.
          if (text) {
            this.queue.put({
              id: this.#requestId,
              delta: { role: 'assistant', content: text },
            });
            retryable = false;
          }
        } else if (
          event.type === 'content_block_delta' &&
          event.delta.type === 'input_json_delta'
        ) {
          this.#fncRawArgs += event.delta.partial_json;
        } else if (event.type === 'content_block_stop' && this.#toolCallId) {
          this.queue.put({
            id: this.#requestId,
            delta: {
              role: 'assistant',
              toolCalls: [
                llm.FunctionCall.create({
                  callId: this.#toolCallId,
                  name: this.#fncName || '',
                  args: this.#fncRawArgs || '',
                  extra:
                    this.#thinkingKey && !replayAttached
                      ? { [this.#thinkingKey]: replayBlocks }
                      : undefined,
                }),
              ],
            },
          });
          replayAttached = true;
          this.#toolCallId = undefined;
          this.#fncName = undefined;
          this.#fncRawArgs = undefined;
          retryable = false;
        }
      }

      // Emit final usage chunk. Anthropic reports cached tokens separately from
      // input_tokens, so fold them into promptTokens like the Python plugin does.
      const promptTokens = this.#inputTokens + this.#cacheCreationTokens + this.#cacheReadTokens;
      this.queue.put({
        id: this.#requestId,
        usage: {
          completionTokens: this.#outputTokens,
          promptTokens,
          totalTokens: promptTokens + this.#outputTokens,
          promptCachedTokens: this.#cacheReadTokens,
          cacheCreationTokens: this.#cacheCreationTokens,
        },
      });
    } catch (e: unknown) {
      if (e instanceof Anthropic.APIError) {
        if (e.status === 408) {
          throw new APITimeoutError({
            message: e.message,
            options: { retryable },
          });
        }
        throw new APIStatusError({
          message: e.message,
          options: {
            statusCode: e.status,
            body: e.error as object,
            retryable: retryable && (e.status === 429 || e.status >= 500),
          },
        });
      }
      throw new APIConnectionError({
        message: e instanceof Error ? e.message : String(e),
        options: { retryable },
      });
    }
  }
}
