// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { type APIConnectOptions, llm } from '@livekit/agents';
import { LLM as OpenAILLM } from '@livekit/agents-plugin-openai';
import OpenAI from 'openai';
import { clientHeaders, connOptionsOrDefault, openAIBaseURL, resolveAPIKey } from './common.js';
import { type ChatModels, SUPPORTED_SAMPLING } from './models.js';

/** Options for VLM Run chat completions. @public */
export interface LLMOptions {
  model?: string | ChatModels;
  apiKey?: string;
  baseURL?: string;
  client?: OpenAI;
  temperature?: number;
  topP?: number;
  parallelToolCalls?: boolean;
  toolChoice?: llm.ToolChoice;
  maxCompletionTokens?: number;
  extraBody?: Record<string, unknown>;
  maxRetries?: number;
}

/** VLM Run's OpenAI-compatible vision-language model client. @public */
export class LLM extends OpenAILLM {
  readonly #extraBody?: Record<string, unknown>;

  constructor(options: LLMOptions = {}) {
    checkSampling(options.model ?? 'qwen/qwen3.8-27b', options);
    const apiKey = resolveAPIKey(options.apiKey);
    if (!apiKey && !options.client) {
      throw new Error(
        'VLMRUN_API_KEY is required, either as argument or set VLMRUN_API_KEY environment variable',
      );
    }
    const client =
      options.client ??
      new OpenAI({
        apiKey,
        baseURL: openAIBaseURL(options.baseURL),
        defaultHeaders: clientHeaders(),
        maxRetries: options.maxRetries ?? 0,
      });
    super({
      model: options.model ?? 'qwen/qwen3.8-27b',
      client,
      temperature: options.temperature,
      topP: options.topP,
      parallelToolCalls: options.parallelToolCalls,
      toolChoice: options.toolChoice,
      maxCompletionTokens: options.maxCompletionTokens,
      strictToolSchema: false,
    });
    this.#extraBody = options.extraBody;
  }

  override label(): string {
    return 'vlmrun.LLM';
  }

  /** @internal */
  protected override get _streamReadTimeoutEnabled(): boolean {
    return true;
  }

  /** @internal */
  override get _defaultTimeoutMs(): number | undefined {
    // The hosted models can take up to 120 seconds to produce the first token.
    return /^(google\/gemini-|moonshotai\/|minimax\/|meta\/)/.test(this.model) ? 130_000 : 70_000;
  }

  /** @internal */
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
  }) {
    return super.chat({
      ...options,
      chatCtx: gatewayChatContext(chatCtx),
      connOptions: connOptionsOrDefault(connOptions, this._defaultTimeoutMs),
      extraKwargs:
        this.#extraBody === undefined
          ? options.extraKwargs
          : { ...options.extraKwargs, extra_body: this.#extraBody },
    });
  }
}

function checkSampling(model: string, options: Pick<LLMOptions, 'temperature' | 'topP'>): void {
  if (!Object.hasOwn(SUPPORTED_SAMPLING, model)) return;
  const supported = SUPPORTED_SAMPLING[model]!;
  for (const name of ['temperature', 'topP'] as const) {
    if (options[name] !== undefined && !supported.has(name)) {
      const wireName = name === 'topP' ? 'top_p' : name;
      throw new Error(`VLM Run model ${JSON.stringify(model)} does not accept ${wireName}`);
    }
  }
}

function gatewayChatContext(chatCtx: llm.ChatContext): llm.ChatContext {
  let preambleIndex = -1;
  let lastWireIndex = -1;
  const items: llm.ChatItem[] = [];

  for (const item of chatCtx.items) {
    if (item.type === 'message' && (item.role === 'system' || item.role === 'developer')) {
      const preamble = items[preambleIndex];
      if (lastWireIndex === -1) {
        preambleIndex = items.length;
        lastWireIndex = preambleIndex;
        items.push(item);
      } else if (
        lastWireIndex === preambleIndex &&
        preamble?.type === 'message' &&
        item.role === 'system' &&
        item.id === 'lk.agent_task.instructions'
      ) {
        // Agent.updateChatCtx refreshes the managed instruction in place.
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
