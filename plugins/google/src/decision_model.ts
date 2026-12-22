// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { type Decisions, GoogleGenAI } from '@google/genai';
import {
  type APIConnectOptions,
  APIConnectionError,
  APIError,
  APIStatusError,
  llm,
} from '@livekit/agents';
import type { DecisionModels } from './models.js';

const REQUEST_ID_HEADER = 'x-request-id';

/**
 * Options for a Gemini decision model.
 *
 * @public
 */
export interface DecisionModelOptions {
  /** Gemini decision model identifier. */
  model?: DecisionModels | (string & NonNullable<unknown>);
  /** Gemini API key. Defaults to `GOOGLE_API_KEY`. */
  apiKey?: string;
  /**
   * Caller-owned client, used instead of `apiKey`. Pass one to configure HTTP options or to use
   * Vertex AI.
   * Per-call headers can override custom client defaults. The SDK still sets authentication
   * and JSON headers for the Decisions endpoint.
   */
  client?: GoogleGenAI;
}

/** Gemini's Decisions API. */
export class DecisionModel extends llm.DecisionModel {
  readonly #model: string;
  readonly #client: GoogleGenAI;

  constructor({ model = 'gemini-decision-2', apiKey, client }: DecisionModelOptions = {}) {
    super({ capabilities: { decisionKinds: ['probability', 'choice', 'score'] } });
    this.#model = model;

    if (client) {
      this.#client = client;
      return;
    }

    const geminiApiKey = apiKey ?? process.env.GOOGLE_API_KEY;
    if (!geminiApiKey) {
      throw new Error(
        'Gemini API key is required, either as an argument or set GOOGLE_API_KEY environment variable',
      );
    }
    // Decisions are retried by `evaluate` through `connOptions`.
    this.#client = new GoogleGenAI({
      apiKey: geminiApiKey,
      vertexai: false,
      httpOptions: { retryOptions: { attempts: 1 } },
    });
  }

  override get model(): string {
    return this.#model;
  }

  override get provider(): string {
    return 'google';
  }

  protected override async _evaluateImpl({
    input,
    decisions,
    connOptions,
    abortSignal,
    extraHeaders,
  }: {
    input: string;
    decisions: Readonly<Record<string, llm.Decision>>;
    connOptions: APIConnectOptions;
    abortSignal: AbortSignal;
    extraHeaders?: Readonly<Record<string, string>>;
  }): Promise<llm.DecisionResponse> {
    let raw: unknown;
    try {
      const headers = new Headers(extraHeaders);
      // The SDK skips configured authentication when a request already has credentials.
      headers.delete('authorization');
      headers.delete('x-goog-api-key');
      headers.delete('content-type');
      headers.delete('accept');
      raw = await this.#client.decisions.create(
        {
          model: this.#model,
          input,
          questions: Object.fromEntries(
            Object.entries(decisions).map(([name, definition]) => [
              name,
              encodeQuestion(definition),
            ]),
          ),
          // The Gemini Developer API defaults to v1, which has no decisions endpoint.
          // Vertex AI keeps its default, which carries the project and location.
          api_version: this.#client.vertexai ? undefined : 'v1beta',
        },
        {
          timeout_ms: connOptions.timeoutMs,
          signal: abortSignal,
          retries: { strategy: 'none' },
          headers,
        },
      );
    } catch (error) {
      throw toAPIError(error);
    }

    const decision = object(raw);
    if (!decision) throw invalidResponse();
    const answers = optionalObject(decision.answers);
    const feedback = optionalObject(decision.prompt_feedback);
    const usage = optionalObject(decision.usage);
    const inputTokens = usageCount(usage?.total_input_tokens);
    const outputTokens = usageCount(usage?.total_output_tokens);
    if (!answers || !feedback || !usage || inputTokens === null || outputTokens === null) {
      throw invalidResponse();
    }

    const blockReason = feedback.block_reason;
    if (blockReason) {
      const message = feedback.block_reason_message ?? blockReason;
      throw new APIError(`Gemini blocked the decision input: ${String(message)}`, {
        retryable: false,
      });
    }

    const results: Record<string, llm.DecisionResult> = Object.create(null);
    const errors: Record<string, string> = Object.create(null);
    for (const [name, answer] of Object.entries(answers)) {
      if (!Object.hasOwn(decisions, name)) {
        throw new APIError('decision response contains unknown decisions', { retryable: false });
      }
      try {
        results[name] = decodeAnswer(answer, decisions[name]!);
      } catch (error) {
        errors[name] = error instanceof APIError ? error.message : 'invalid Gemini decision answer';
      }
    }

    return new llm.DecisionResponse({
      results,
      errors,
      model: this.#model,
      provider: this.provider,
      requestId: successRequestId(decision) ?? '',
      inputTokens,
      outputTokens,
    });
  }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** An absent field reads as empty; a present field must be an object. */
function optionalObject(value: unknown): Record<string, unknown> | undefined {
  return value === undefined || value === null ? {} : object(value);
}

function ownString(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record && Object.hasOwn(record, key) ? record[key] : undefined;
  return typeof value === 'string' ? value : undefined;
}

/** Returns undefined for an absent count and null for an invalid one. */
function usageCount(value: unknown): number | undefined | null {
  if (value === undefined || value === null) return undefined;
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

function invalidResponse(cause?: unknown): APIError {
  const error = new APIError('invalid Gemini decision response', { retryable: false });
  if (cause !== undefined) error.cause = cause;
  return error;
}

function successRequestId(decision: Record<string, unknown>): string | undefined {
  // @google/genai attaches the HTTP response headers as a plain record
  const response = Object.hasOwn(decision, 'sdkHttpResponse')
    ? object(decision.sdkHttpResponse)
    : undefined;
  const headers = response && Object.hasOwn(response, 'headers') ? response.headers : undefined;
  if (headers instanceof Headers) return headers.get(REQUEST_ID_HEADER) ?? undefined;
  return ownString(object(headers), REQUEST_ID_HEADER);
}

function toAPIError(error: unknown): Error {
  if (error instanceof APIError) return error;
  // a success body that is not JSON
  if (error instanceof SyntaxError) return invalidResponse(error);

  const fields = object(error);
  const status = fields?.status;
  if (typeof status === 'number') {
    const headers = fields?.headers;
    const requestId = headers instanceof Headers ? headers.get(REQUEST_ID_HEADER) : null;
    // a 2xx response the SDK could not read, such as one with a non-JSON content type
    if (status >= 200 && status < 300) return invalidResponse(error);
    let body: string | object | undefined =
      typeof fields?.body === 'string' ? fields.body : undefined;
    if (body !== undefined) {
      try {
        body = JSON.parse(body) as object;
      } catch {
        // Keep the raw response body.
      }
    }
    const statusError = new APIStatusError({
      message: error instanceof Error ? error.message : 'Gemini decision request failed',
      options: { statusCode: status, requestId, body: body ?? null },
    });
    statusError.cause = error;
    return statusError;
  }

  // transport failures, including an interrupted response body
  const connectionError = new APIConnectionError({ message: 'Gemini decision request failed' });
  connectionError.cause = error;
  return connectionError;
}

function encodeQuestion(definition: llm.Decision): Decisions.Question {
  if (definition.kind === 'probability') {
    return { type: 'noul', instructions: definition.prompt };
  }
  if (definition.kind === 'choice') {
    return {
      type: 'choice',
      instructions: definition.prompt,
      criteria: { ...definition.options },
    };
  }
  return { type: 'score', instructions: definition.prompt, criteria: [...definition.levels] };
}

function decodeAnswer(raw: unknown, definition: llm.Decision): llm.DecisionResult {
  const answer = object(raw);
  if (!answer) throw new Error('invalid answer');
  const confidence = requireNumber(answer.confidence);
  if (answer.type === 'noul') {
    return new llm.ProbabilityResult({
      value: requireNumber(answer.noul),
      providerData: { confidence },
    });
  }
  if (answer.type === 'choice') {
    if (typeof answer.choice !== 'string') throw new Error('invalid choice');
    return new llm.ChoiceResult({
      value: answer.choice,
      probabilities: requireProbabilities(answer.probabilities),
      providerData: { confidence },
    });
  }
  if (answer.type === 'score') {
    const score = requireNumber(answer.score);
    if (!object(answer.legend)) throw new Error('invalid score legend');
    const probabilities: Record<number, number> = {};
    for (const [level, probability] of Object.entries(requireProbabilities(answer.probabilities))) {
      // Number() would also take "00" or " 1", merging two keys into one level.
      if (!/^(0|[1-9]\d*)$/.test(level)) {
        throw new APIError('score distribution is not keyed by level', { retryable: false });
      }
      probabilities[Number(level)] = probability;
    }
    // The legend only describes levels; the requested levels are the scale. A score
    // answering another kind of decision is rejected by the shared validation.
    return new llm.ScoreResult({
      value: score,
      probabilities,
      levels: definition.kind === 'score' ? [...definition.levels] : [],
      providerData: { confidence },
    });
  }
  throw new APIError('unsupported Gemini decision answer', { retryable: false });
}

function requireNumber(value: unknown): number {
  if (typeof value !== 'number') throw new Error('invalid number');
  return value;
}

function requireProbabilities(value: unknown): Record<string, number> {
  const probabilities = object(value);
  if (
    !probabilities ||
    Object.values(probabilities).some((probability) => typeof probability !== 'number')
  ) {
    throw new Error('invalid probabilities');
  }
  return probabilities as Record<string, number>;
}
