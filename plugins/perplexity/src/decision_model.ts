// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  type APIConnectOptions,
  APIConnectionError,
  APIError,
  APIStatusError,
  APITimeoutError,
  isAPIError,
  llm,
} from '@livekit/agents';
import * as systemone from '@livekit/agents/llm/systemone';
import type { PerplexityDecisionModels } from './models.js';

const PERPLEXITY_HOST = 'api.perplexity.ai';
const DEFAULT_BASE_URL = `https://${PERPLEXITY_HOST}/v1`;

/** Options for Perplexity's Decisions API. @public */
export interface DecisionModelOptions {
  /** Defaults to the Flash alias on the hosted endpoint and v1.3 on custom endpoints. */
  model?: PerplexityDecisionModels | string;
  /** Defaults to `PERPLEXITY_API_KEY` for the hosted Perplexity endpoint only. */
  apiKey?: string;
  /** Base URL for the Decisions API. The hosted Perplexity endpoint requires HTTPS. */
  baseURL?: string;
  /** Enable one web search per question. */
  mode?: 'web_grounding';
  /**
   * Requested maximum fetched-page age in seconds. Requires `mode: 'web_grounding'`.
   * The hosted Perplexity API currently accepts this value without enforcing it.
   */
  maxStalenessInS?: number;
  /** Caller-owned fetch implementation. Defaults to the built-in fetch. */
  fetch?: typeof globalThis.fetch;
}

/** Perplexity's Decisions API (`POST /v1/decisions`). @public */
export class DecisionModel extends llm.DecisionModel {
  readonly #model: string;
  readonly #url: string;
  readonly #headers: Headers;
  readonly #grounding: Record<string, unknown>;
  readonly #fetch?: typeof globalThis.fetch;

  constructor({
    model,
    apiKey,
    baseURL = DEFAULT_BASE_URL,
    mode,
    maxStalenessInS,
    fetch,
  }: DecisionModelOptions = {}) {
    super({ capabilities: { decisionKinds: ['probability', 'choice', 'score'] } });

    const { hostname, protocol } = new URL(baseURL);
    const hosted = hostname.replace(/\.$/, '') === PERPLEXITY_HOST;
    if (hosted && protocol !== 'https:') {
      throw new Error('The hosted Perplexity Decisions API requires an HTTPS baseURL');
    }
    const key = apiKey || (hosted ? process.env.PERPLEXITY_API_KEY : undefined);
    if (!key && hosted) {
      throw new Error(
        'PERPLEXITY_API_KEY is required, either as an argument or set PERPLEXITY_API_KEY environment variable',
      );
    }
    if (maxStalenessInS !== undefined && mode === undefined) {
      throw new Error("maxStalenessInS requires mode: 'web_grounding'");
    }
    if (maxStalenessInS !== undefined && maxStalenessInS < 0) {
      throw new Error('maxStalenessInS must be non-negative');
    }

    this.#model = model ?? (hosted ? 'pplx-decider-flash-latest' : 'pplx-decider-flash-v1.3');
    this.#url = `${baseURL.replace(/\/+$/, '')}/decisions`;
    this.#headers = new Headers({
      'Content-Type': 'application/json',
      'X-Pplx-Integration': `livekit-agents/${__PACKAGE_VERSION__}`,
    });
    if (key) this.#headers.set('Authorization', `Bearer ${key}`);
    this.#grounding = {
      ...(mode === undefined ? {} : { mode }),
      ...(maxStalenessInS === undefined ? {} : { max_staleness: maxStalenessInS }),
    };
    this.#fetch = fetch;
  }

  override get model(): string {
    return this.#model;
  }

  override get provider(): string {
    return 'Perplexity';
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
      this.#headers.forEach((value, name) => headers.set(name, value));
      const response = await (this.#fetch ?? globalThis.fetch)(this.#url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: this.#model,
          state: input,
          questions: systemone.encodeQuestions(decisions),
          ...this.#grounding,
        }),
        signal: abortSignal,
      });
      const requestId = response.headers.get('x-request-id');
      if (response.status !== 200) {
        const status = response.status;
        throw new APIStatusError({
          message: 'Perplexity decision request failed',
          options: {
            statusCode: status,
            requestId,
            body: await response.text().catch(() => null),
            retryable: status === 408 || status === 429 || status >= 500,
            retryAfter: status === 429 ? response.headers.get('retry-after') : undefined,
          },
        });
      }

      const text = await response.text();
      let parsed: ReturnType<typeof systemone.responseSchema.parse>;
      try {
        parsed = systemone.responseSchema.parse(JSON.parse(text));
      } catch (cause) {
        const error = new APIError('invalid Perplexity decision response', { retryable: false });
        error.cause = cause;
        throw error;
      }
      const { results, errors } = systemone.decodeAnswers(parsed.answers, {
        invalid: 'invalid Perplexity decision answer',
      });
      return new llm.DecisionResponse({
        results,
        errors,
        model: parsed.model ?? '',
        provider: this.provider,
        requestId: parsed.id || requestId || '',
        inputTokens: parsed.usage?.input_tokens ?? undefined,
        outputTokens: parsed.usage?.output_tokens ?? undefined,
      });
    } catch (error) {
      if (abortSignal.aborted) throw abortSignal.reason;
      if (isAPIError(error)) throw error;
      if (error instanceof DOMException && error.name === 'TimeoutError') {
        throw new APITimeoutError({ message: 'Perplexity decision request timed out' });
      }
      throw new APIConnectionError({ message: 'Perplexity decision request failed' });
    }
  }
}
