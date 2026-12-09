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
  log,
  shortuuid,
} from '@livekit/agents';
import type { DecisionModels } from './models.js';

const BASE_URL = 'https://api.zoom.us/v2/aiservices/decisions';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** Options for Zoom Decisions. @public */
export interface DecisionModelOptions {
  /** Zoom decision model identifier. */
  model?: DecisionModels | string;
  /** Zoom AI Services API key. Defaults to `ZOOM_AI_API_KEY`. */
  apiKey?: string;
  /** Decisions API base URL; requests are sent to `<base>/decide`. */
  baseURL?: string;
  /** Caller-owned fetch implementation. Defaults to the built-in fetch. */
  fetch?: typeof globalThis.fetch;
}

/** Zoom Decisions probability, choice, and score evaluation. @public */
export class DecisionModel extends llm.DecisionModel {
  readonly #apiKey: string;
  readonly #model: string;
  readonly #url: string;
  readonly #fetch?: typeof globalThis.fetch;

  constructor({
    model = 'zoom-decisions',
    apiKey,
    baseURL = BASE_URL,
    fetch,
  }: DecisionModelOptions = {}) {
    super({ capabilities: { decisionKinds: ['probability', 'choice', 'score'] } });
    if (model === 'zoom-guardrails') {
      throw new Error("zoom-guardrails takes no questions, so it can't be a DecisionModel");
    }
    const key = apiKey || process.env.ZOOM_AI_API_KEY;
    if (!key) throw new Error('Zoom AI API key is required: pass apiKey or set ZOOM_AI_API_KEY');

    let parsed: URL;
    try {
      parsed = new URL(baseURL);
    } catch {
      throw new Error(`baseURL must be an http(s) URL, got ${JSON.stringify(baseURL)}`);
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      throw new Error(`baseURL must be an http(s) URL, got ${JSON.stringify(baseURL)}`);
    }
    if (parsed.protocol === 'http:' && !LOOPBACK_HOSTS.has(parsed.hostname)) {
      log().warn('baseURL is not encrypted; the API key and text are sent in plaintext');
    }

    this.#apiKey = key;
    this.#model = model;
    this.#url = `${baseURL.replace(/\/+$/, '')}/decide`;
    this.#fetch = fetch;
  }

  override get model(): string {
    return this.#model;
  }

  override get provider(): string {
    return 'Zoom';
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
    const trackingId = shortuuid('zoom_ai_community_livekit_');
    try {
      const headers = new Headers(extraHeaders);
      // Zoom gives x-api-key precedence over the configured bearer credential.
      headers.delete('x-api-key');
      headers.set('Authorization', `Bearer ${this.#apiKey}`);
      headers.set('Content-Type', 'application/json');
      headers.set('User-Agent', `livekit-agents-plugin-zoom/${__PACKAGE_VERSION__}`);
      headers.set('x-zm-trackingid', trackingId);
      const response = await (this.#fetch ?? globalThis.fetch)(this.#url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: this.#model,
          input,
          questions: Object.entries(decisions).map(([name, decision]) =>
            encodeQuestion(name, decision),
          ),
        }),
        signal: abortSignal,
      });
      const text = await response.text();
      if (response.status !== 200) {
        const { message, retryAfterMs } = zoomErrorDetails(text, response.status);
        throw new APIStatusError({
          message: `Zoom Decisions error (HTTP ${response.status})${message ? `: ${message}` : ''}`,
          options: {
            statusCode: response.status,
            requestId: trackingId,
            body: text,
            retryAfter: response.headers.get('Retry-After'),
            retryAfterMs,
          },
        });
      }

      let body: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(text);
        if (!isRecord(parsed) || !Array.isArray(parsed.answers)) throw new Error('invalid answers');
        body = parsed;
      } catch (cause) {
        const error = new APIError('invalid Zoom Decisions response', { retryable: false });
        error.cause = cause;
        throw error;
      }

      const { results, errors } = decodeAnswers(body.answers as unknown[], decisions);
      const usage = isRecord(body.usage) ? body.usage : {};
      const inputTokens = usage.unit_type === 'tokens' ? usage.input_units : undefined;
      return new llm.DecisionResponse({
        results,
        errors,
        model: typeof body.model === 'string' ? body.model : this.#model,
        provider: this.provider,
        requestId: typeof body.request_id === 'string' ? body.request_id : trackingId,
        inputTokens:
          typeof inputTokens === 'number' && Number.isInteger(inputTokens) && inputTokens >= 0
            ? inputTokens
            : undefined,
      });
    } catch (error) {
      if (abortSignal.aborted) throw abortSignal.reason;
      if (isAPIError(error)) throw error;
      throw new APIConnectionError({ message: 'Zoom Decisions request failed' });
    }
  }
}

function encodeQuestion(name: string, decision: llm.Decision): Record<string, unknown> {
  if (decision.kind === 'probability') {
    return { type: 'predicate', name, instructions: decision.prompt };
  }
  if (decision.kind === 'choice') {
    return {
      type: 'choice',
      name,
      instructions: decision.prompt,
      choices: Object.entries(decision.options).map(([value, description]) => ({
        value,
        ...(description ? { description } : {}),
      })),
    };
  }
  return {
    type: 'score',
    name,
    instructions: decision.prompt,
    levels: decision.levels.map((label) => ({ label })),
  };
}

function decodeAnswers(
  answers: unknown[],
  decisions: Readonly<Record<string, llm.Decision>>,
): { results: Record<string, llm.DecisionResult>; errors: Record<string, string> } {
  const results: Record<string, llm.DecisionResult> = Object.create(null);
  const errors: Record<string, string> = Object.create(null);
  for (const raw of answers) {
    if (!isRecord(raw)) {
      throw new APIError('decision answer does not name a decision', { retryable: false });
    }
    const name = raw.name;
    if (typeof name !== 'string' || !name) {
      throw new APIError('decision answer does not name a decision', { retryable: false });
    }
    if (Object.hasOwn(results, name) || Object.hasOwn(errors, name)) {
      throw new APIError('decision response answers a decision twice', { retryable: false });
    }
    if (!Object.hasOwn(decisions, name)) {
      throw new APIError('decision response contains unknown decisions', { retryable: false });
    }
    try {
      results[name] = decodeAnswer(raw, decisions[name]!);
    } catch (error) {
      errors[name] = isAPIError(error) ? error.message : 'invalid Zoom Decisions answer';
    }
  }
  return { results, errors };
}

function decodeAnswer(answer: Record<string, unknown>, decision: llm.Decision): llm.DecisionResult {
  if (answer.type === 'refusal') {
    throw new APIError('the model declined this decision', { retryable: false });
  }
  if (answer.type === 'predicate' && decision.kind === 'probability') {
    if (typeof answer.probability !== 'number') throw new Error('invalid probability');
    return new llm.ProbabilityResult({ value: answer.probability });
  }
  if (answer.type === 'choice' && decision.kind === 'choice') {
    if (typeof answer.choice !== 'string') {
      throw new APIError('choice answer is not one of the requested options', { retryable: false });
    }
    return new llm.ChoiceResult({
      value: answer.choice,
      probabilities: probabilities(answer, Object.keys(decision.options)),
      providerData: confidence(answer),
    });
  }
  if (answer.type === 'score' && decision.kind === 'score') {
    if (typeof answer.score !== 'number') throw new Error('invalid score');
    const positions = decision.levels.map((_, index) => String(index));
    return new llm.ScoreResult({
      value: answer.score,
      probabilities: probabilities(answer, positions),
      levels: [...decision.levels],
      providerData: confidence(answer),
    });
  }
  throw new APIError(`unexpected answer type ${JSON.stringify(answer.type)}`, { retryable: false });
}

function probabilities(answer: Record<string, unknown>, keys: string[]): Record<string, number> {
  if (!Array.isArray(answer.probabilities)) throw new Error('invalid probabilities');
  const given: Record<string, number> = Object.create(null);
  for (const item of answer.probabilities) {
    if (!isRecord(item) || typeof item.probability !== 'number') {
      throw new Error('invalid probability');
    }
    given[String(item.value)] = item.probability;
  }
  if (Object.keys(given).some((key) => !keys.includes(key))) {
    throw new APIError("distribution names values that weren't asked about", { retryable: false });
  }
  return Object.fromEntries(keys.map((key) => [key, given[key] ?? 0]));
}

function confidence(answer: Record<string, unknown>): Record<string, unknown> {
  return Object.hasOwn(answer, 'confidence') ? { confidence: answer.confidence } : {};
}

function zoomErrorDetails(
  body: string,
  statusCode: number,
): { message?: string; retryAfterMs?: number } {
  try {
    const parsed: unknown = JSON.parse(body);
    if (!isRecord(parsed)) return {};
    const retryAfterInS =
      statusCode === 503 && isRecord(parsed.metadata)
        ? parsed.metadata.retry_after_seconds
        : undefined;
    return {
      message: typeof parsed.message === 'string' ? parsed.message : undefined,
      retryAfterMs: typeof retryAfterInS === 'number' ? retryAfterInS * 1000 : undefined,
    };
  } catch {
    return {};
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
