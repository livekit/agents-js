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
import * as systemone from '@livekit/agents/llm/systemone';
import type { DecisionModels, OpenRouterDecisionModels } from './models.js';

const TYPESAFE_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';
const OPENROUTER_ENDPOINT = 'https://openrouter.ai/api/alpha/decisions';

const responseSchema = systemone.responseSchema.extend({
  usage: systemone.responseSchema.shape.usage.nullable(),
});
const invalidAnswer = { invalid: 'invalid Jev decision answer' };

/**
 * Options for a TypeSafe Jev decision model.
 *
 * @public
 */
export interface DecisionModelOptions {
  /** TypeSafe model identifier. */
  model?: DecisionModels | string;
  /** Uses `TYPESAFE_API_KEY` when omitted or empty. */
  apiKey?: string;
  /** Complete HTTP endpoint for batched decisions. */
  endpoint?: string;
}

/**
 * TypeSafe Jev, via the TypeSafe API or {@link DecisionModel.withOpenRouter}.
 *
 * @public
 */
export class DecisionModel extends llm.DecisionModel {
  readonly #apiKey: string;
  readonly #model: string;
  readonly #endpoint: string;
  #provider = 'typesafe';

  constructor({
    model = 'jev-1.13.0',
    apiKey,
    endpoint = TYPESAFE_ENDPOINT,
  }: DecisionModelOptions = {}) {
    super({ capabilities: { decisionKinds: ['probability', 'choice', 'score'] } });
    const key = apiKey || process.env.TYPESAFE_API_KEY;
    if (!key) throw new Error('TypeSafe requires apiKey or TYPESAFE_API_KEY');
    this.#apiKey = key;
    this.#model = model;
    this.#endpoint = endpoint;
  }

  /** Use OpenRouter's Decisions API. If `apiKey` is omitted or empty, use `OPENROUTER_API_KEY`. */
  static withOpenRouter({
    model = 'typesafe/jev-1.13',
    apiKey,
  }: {
    model?: OpenRouterDecisionModels | string;
    apiKey?: string;
  } = {}): DecisionModel {
    const key = apiKey || process.env.OPENROUTER_API_KEY;
    if (!key) {
      throw new Error('TypeSafe via OpenRouter requires apiKey or OPENROUTER_API_KEY');
    }
    const instance = new DecisionModel({ model, apiKey: key, endpoint: OPENROUTER_ENDPOINT });
    instance.#provider = 'openrouter';
    return instance;
  }

  /** Model identifier sent with each decision request. */
  override get model(): string {
    return this.#model;
  }

  /** Endpoint provider reported in decision metrics. */
  override get provider(): string {
    return this.#provider;
  }

  protected async _evaluateImpl({
    input,
    decisions,
    abortSignal,
    extraHeaders,
  }: {
    input: string;
    decisions: Readonly<Record<string, llm.Decision>>;
    connOptions: APIConnectOptions;
    abortSignal: AbortSignal;
    extraHeaders?: Readonly<Record<string, string>>;
  }): Promise<llm.DecisionResponse> {
    const questions = systemone.encodeQuestions(decisions);
    const openRouter = this.#provider === 'openrouter';

    try {
      const headers = new Headers(extraHeaders);
      headers.set('Authorization', `Bearer ${this.#apiKey}`);
      headers.set('Content-Type', 'application/json');
      const response = await fetch(this.#endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: this.#model, state: input, questions }),
        signal: abortSignal,
      });
      const requestId =
        (!openRouter && response.headers.get('x-typesafe-request-id')) ||
        response.headers.get('x-request-id');
      if (!response.ok) {
        // release the connection back to the pool before retrying
        await response.body?.cancel().catch(() => {});
        const { status } = response;
        const readRetryHint =
          status === 429 ||
          (!openRouter && (status === 408 || status === 499 || (status >= 500 && status < 600)));
        throw new APIStatusError({
          message: 'TypeSafe decision request failed',
          options: {
            statusCode: status,
            requestId,
            retryAfter: readRetryHint ? response.headers.get('retry-after') : null,
            retryAfterMs:
              readRetryHint && !openRouter
                ? readRetryAfterMs(response.headers.get('retry-after-ms'))
                : undefined,
          },
        });
      }

      // a failed body read is a transport error and is retried; malformed JSON is not
      const text = await response.text();
      let parsed: ReturnType<typeof responseSchema.parse>;
      try {
        parsed = responseSchema.parse(JSON.parse(text));
      } catch (cause) {
        const error = new APIError('invalid TypeSafe decision response', { retryable: false });
        error.cause = cause;
        throw error;
      }
      const { results, errors } = openRouter
        ? decodeOpenRouterAnswers(parsed.answers, decisions)
        : systemone.decodeAnswers(parsed.answers, invalidAnswer);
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
      throw new APIConnectionError({ message: 'TypeSafe connection failed' });
    }
  }
}

function readRetryAfterMs(header: string | null): number | undefined {
  const value = header?.trim();
  if (!value || !/^\d+(?:\.\d+)?$/.test(value)) return undefined;
  const milliseconds = Number(value);
  return Number.isFinite(milliseconds) ? Math.ceil(milliseconds) : undefined;
}

function decodeOpenRouterAnswers(
  answers: Record<string, unknown>,
  decisions: Readonly<Record<string, llm.Decision>>,
) {
  const systemOneAnswers: [string, unknown][] = [];
  const selectedChoices: [string, llm.ChoiceResult][] = [];
  for (const [name, answer] of Object.entries(answers)) {
    if (typeof answer !== 'object' || answer === null) {
      systemOneAnswers.push([name, answer]);
      continue;
    }
    const fields = answer as Record<string, unknown>;
    if (
      fields.type === 'choice' &&
      fields.probabilities === undefined &&
      typeof fields.choice === 'string' &&
      (fields.confidence == null ||
        (typeof fields.confidence === 'number' && Number.isFinite(fields.confidence)))
    ) {
      selectedChoices.push([
        name,
        new llm.ChoiceResult({
          value: fields.choice,
          providerData: { confidence: fields.confidence ?? null },
        }),
      ]);
      continue;
    }
    const definition = Object.hasOwn(decisions, name) ? decisions[name] : undefined;
    if (fields.type === 'score' && fields.legend === undefined && definition?.kind === 'score') {
      systemOneAnswers.push([name, { ...fields, legend: definition.levels }]);
    } else {
      systemOneAnswers.push([name, answer]);
    }
  }
  const decoded = systemone.decodeAnswers(Object.fromEntries(systemOneAnswers), invalidAnswer);
  Object.assign(decoded.results, Object.fromEntries(selectedChoices));
  return decoded;
}
