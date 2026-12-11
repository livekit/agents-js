// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { type APIConnectOptions, llm } from '@livekit/agents';
import { LLM as OpenAILLM } from '@livekit/agents-plugin-openai';
import OpenAI from 'openai';
import {
  DEFAULT_CONN_OPTIONS,
  clientHeaders,
  connOptionsOrDefault,
  openAIBaseURL,
  resolveAPIKey,
} from './common.js';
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

  override chat({
    chatCtx,
    connOptions = DEFAULT_CONN_OPTIONS,
    ...options
  }: {
    chatCtx: llm.ChatContext;
    toolCtx?: llm.ToolContextLike;
    connOptions?: APIConnectOptions;
    parallelToolCalls?: boolean;
    toolChoice?: llm.ToolChoice;
    extraKwargs?: Record<string, unknown>;
  }) {
    const extraKwargs = { ...options.extraKwargs };
    if (this.#extraBody !== undefined) {
      const requestExtraBody = extraKwargs.extra_body;
      extraKwargs.extra_body = {
        ...this.#extraBody,
        ...(isRecord(requestExtraBody) ? requestExtraBody : {}),
      };
    }
    return super.chat({
      ...options,
      chatCtx: gatewayChatContext(chatCtx),
      connOptions: connOptionsOrDefault(connOptions),
      extraKwargs,
    });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function checkSampling(model: string, options: Pick<LLMOptions, 'temperature' | 'topP'>): void {
  const supported = SUPPORTED_SAMPLING[model];
  if (!supported) return;
  for (const name of ['temperature', 'topP'] as const) {
    if (options[name] !== undefined && !supported.has(name)) {
      const wireName = name === 'topP' ? 'top_p' : name;
      throw new Error(`VLM Run model ${JSON.stringify(model)} does not accept ${wireName}`);
    }
  }
}

function gatewayChatContext(chatCtx: llm.ChatContext): llm.ChatContext {
  let preambleAllowed = true;
  let preamble: llm.ChatMessage | undefined;
  const items: llm.ChatItem[] = [];

  for (const item of chatCtx.items) {
    if (item.type === 'message' && (item.role === 'system' || item.role === 'developer')) {
      if (preambleAllowed) {
        preambleAllowed = false;
        preamble = item;
        items.push(item);
      } else if (preamble && items.length === 1 && item.id === 'lk.agent_task.instructions') {
        items[0] = llm.ChatMessage.create({
          role: preamble.role,
          content: [...preamble.content, ...item.content],
          id: preamble.id,
          createdAt: preamble.createdAt,
        });
      } else if (item.rawTextContent) {
        items.push(
          llm.ChatMessage.create({
            role: 'user',
            content: `New instructions received. Apply them carefully: ${item.rawTextContent}`,
            id: item.id,
            createdAt: item.createdAt,
          }),
        );
      }
      continue;
    }

    if (['message', 'function_call', 'function_call_output'].includes(item.type)) {
      preambleAllowed = false;
    }
    items.push(item);
  }

  if (!items.some((item) => item.type === 'message' && item.role === 'user')) {
    const afterSystem =
      items[0]?.type === 'message' && (items[0].role === 'system' || items[0].role === 'developer');
    items.splice(afterSystem ? 1 : 0, 0, new llm.ChatMessage({ role: 'user', content: '(empty)' }));
  }
  return new llm.ChatContext(items);
}
