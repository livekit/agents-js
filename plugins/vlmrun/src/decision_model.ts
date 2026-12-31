// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  type APIConnectOptions,
  APIConnectionError,
  APIError,
  APIStatusError,
  isAPIError,
  llm,
} from '@livekit/agents';
import { decodeAnswers, encodeQuestions, responseSchema } from '@livekit/agents/llm/systemone';
import { clientHeaders, connOptionsOrDefault, gatewayURL, resolveAPIKey } from './common.js';
import type { DecisionModels } from './models.js';

/** Options for VLM Run System One decisions. @public */
export interface DecisionModelOptions {
  model?: DecisionModels | string;
  apiKey?: string;
  baseURL?: string;
  fetch?: typeof globalThis.fetch;
}

/** Typed decisions through VLM Run's System One API. @public */
export class DecisionModel extends llm.DecisionModel {
  readonly #model: string;
  readonly #provider: string;
  readonly #url: string;
  readonly #headers: Record<string, string>;
  readonly #fetch?: typeof globalThis.fetch;

  constructor({ model = 'qwen/qwen3.8-27b', apiKey, baseURL, fetch }: DecisionModelOptions = {}) {
    super({ capabilities: { decisionKinds: ['probability', 'choice', 'score'] } });
    const key = resolveAPIKey(apiKey);
    if (!key) {
      throw new Error(
        'VLMRUN_API_KEY is required, either as argument or set VLMRUN_API_KEY environment variable',
      );
    }
    const root = gatewayURL(baseURL);
    const parsed = new URL(root);
    this.#model = model;
    this.#provider = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
    this.#url = `${root}/typesafe/v1/systemone`;
    this.#headers = clientHeaders(key);
    this.#fetch = fetch;
  }

  override get model(): string {
    return this.#model;
  }

  override get provider(): string {
    return this.#provider;
  }

  override evaluate(options: Parameters<llm.DecisionModel['evaluate']>[0]) {
    return super.evaluate({
      ...options,
      connOptions: connOptionsOrDefault(options.connOptions),
    });
  }

  protected override async _evaluateImpl({
    input,
    decisions,
    abortSignal,
    extraHeaders,
  }: {
    input: string;
    decisions: Readonly<Record<string, llm.Decision>>;
    connOptions: APIConnectOptions;
    abortSignal: AbortSignal;
    extraHeaders: Readonly<Record<string, string>>;
  }): Promise<llm.DecisionResponse> {
    try {
      const headers = new Headers(extraHeaders);
      for (const [name, value] of Object.entries(this.#headers)) headers.set(name, value);
      headers.set('Content-Type', 'application/json');
      const response = await (this.#fetch ?? globalThis.fetch)(this.#url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: this.#model,
          state: input,
          questions: encodeQuestions(decisions),
        }),
        redirect: 'manual',
        signal: abortSignal,
      });
      const text = await response.text();
      const headerRequestId = response.headers.get('x-request-id');
      if (response.status !== 200) {
        throw new APIStatusError({
          message: 'VLM Run decision request failed',
          options: {
            statusCode: response.status,
            requestId: headerRequestId,
            retryAfter: response.headers.get('retry-after'),
            body: text,
            retryable: [408, 429].includes(response.status) || response.status >= 500,
          },
        });
      }
      let parsed: ReturnType<typeof responseSchema.parse>;
      try {
        parsed = responseSchema.parse(JSON.parse(text));
      } catch (cause) {
        const error = new APIError('invalid VLM Run decision response', { retryable: false });
        error.cause = cause;
        throw error;
      }
      const { results, errors } = decodeAnswers(parsed.answers, {
        invalid: 'invalid VLM Run decision answer',
      });
      return new llm.DecisionResponse({
        results,
        errors,
        model: parsed.model,
        provider: this.provider,
        requestId: parsed.id ?? headerRequestId ?? undefined,
        inputTokens: parsed.usage?.input_tokens ?? undefined,
        outputTokens: parsed.usage?.output_tokens ?? undefined,
      });
    } catch (error) {
      if (abortSignal.aborted) throw abortSignal.reason;
      if (isAPIError(error)) throw error;
      throw new APIConnectionError({ message: 'VLM Run decision transport failed' });
    }
  }
}
