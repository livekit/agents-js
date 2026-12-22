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
import OpenAI from 'openai';
import type { DecisionModels } from './models.js';

/** Options for OpenAI's Decisions API. @public */
export interface DecisionModelOptions {
  /** OpenAI decision model identifier. */
  model?: DecisionModels | string;
  /** OpenAI API key. Defaults to `OPENAI_API_KEY`. */
  apiKey?: string;
  /** OpenAI API base URL. */
  baseURL?: string;
  /** Caller-owned OpenAI client, used instead of the other client options. */
  client?: OpenAI;
  /** Opaque end-user identifier passed to OpenAI. */
  safetyIdentifier?: string;
  /** Retries inside the OpenAI client. Framework retries are configured on `evaluate`. */
  maxRetries?: number;
}

/** OpenAI's Decisions API (`POST /v1/decisions`). @public */
export class DecisionModel extends llm.DecisionModel {
  readonly #model: string;
  readonly #client: OpenAI;
  readonly #safetyIdentifier?: string;

  constructor({
    model = 'gpt-6-luna',
    apiKey,
    baseURL,
    client,
    safetyIdentifier,
    maxRetries = 0,
  }: DecisionModelOptions = {}) {
    super({ capabilities: { decisionKinds: ['probability', 'choice', 'score'] } });
    if (apiKey !== undefined && !apiKey) {
      throw new Error(
        'OpenAI API key is required, either as an argument or set OPENAI_API_KEY environment variable',
      );
    }

    this.#model = model;
    this.#safetyIdentifier = safetyIdentifier;
    this.#client =
      client ??
      new OpenAI({
        apiKey: apiKey ?? process.env.OPENAI_API_KEY,
        baseURL,
        maxRetries,
      });
  }

  override get model(): string {
    return this.#model;
  }

  override get provider(): string {
    return 'openai';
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
    extraHeaders: Readonly<Record<string, string>>;
  }): Promise<llm.DecisionResponse> {
    const names = Object.keys(decisions);
    let text: string;
    let requestId = '';
    const headers = new Headers(extraHeaders);
    headers.delete('authorization');
    headers.delete('api-key');
    headers.delete('content-type');
    try {
      // Use the SDK's raw endpoint so Decisions does not change the existing client SDK.
      const response = await this.#client
        .post('/decisions', {
          body: {
            model: this.#model,
            input,
            questions: names.map((name) => encodeQuestion(name, decisions[name]!)),
            ...(this.#safetyIdentifier === undefined
              ? {}
              : { safety_identifier: this.#safetyIdentifier }),
          },
          signal: abortSignal,
          timeout: connOptions.timeoutMs,
          headers,
        })
        .asResponse();
      text = await response.text();
      requestId = response.headers.get('x-request-id') ?? '';
    } catch (error) {
      if (abortSignal.aborted) throw abortSignal.reason;
      throw toAPIError(error);
    }

    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (cause) {
      const error = invalidResponse();
      error.cause = cause;
      throw error;
    }

    const decision = record(raw);
    const usage = record(decision?.usage);
    if (
      !decision ||
      typeof decision.model !== 'string' ||
      !Array.isArray(decision.answers) ||
      !usage ||
      !tokenCount(usage.input_tokens) ||
      !tokenCount(usage.output_tokens)
    ) {
      throw invalidResponse();
    }

    const { results, errors } = decodeAnswers(decision.answers, names);
    return new llm.DecisionResponse({
      results,
      errors,
      model: decision.model,
      provider: this.provider,
      requestId,
      inputTokens: usage.input_tokens as number,
      outputTokens: usage.output_tokens as number,
    });
  }
}

function encodeQuestion(name: string, definition: llm.Decision) {
  if (definition.kind === 'probability') {
    return { type: 'predicate', name, instructions: definition.prompt };
  }
  if (definition.kind === 'choice') {
    return {
      type: 'choice',
      name,
      instructions: definition.prompt,
      choices: Object.entries(definition.options).map(([value, description]) => ({
        value,
        description,
      })),
    };
  }
  return {
    type: 'score',
    name,
    instructions: definition.prompt,
    levels: definition.levels.map((label) => ({ label })),
  };
}

function decodeAnswers(
  answers: unknown[],
  names: string[],
): { results: Record<string, llm.DecisionResult>; errors: Record<string, string> } {
  const parsed = answers.map((answer) => record(answer));
  if (
    parsed.some((answer) => answer?.name == null) &&
    (parsed.length !== names.length ||
      parsed.some((answer, index) => answer?.name != null && answer.name !== names[index]))
  ) {
    throw new APIError('unnamed decision answers do not line up with the batch', {
      retryable: false,
    });
  }

  const results: Record<string, llm.DecisionResult> = Object.create(null);
  const errors: Record<string, string> = Object.create(null);
  parsed.forEach((answer, index) => {
    const name = answer?.name ?? names[index];
    if (typeof name !== 'string' || !name) {
      throw new APIError('decision answer does not name a decision', { retryable: false });
    }
    if (Object.hasOwn(results, name) || Object.hasOwn(errors, name)) {
      throw new APIError('decision response answers a decision twice', { retryable: false });
    }
    if (!answer) {
      errors[name] = 'invalid OpenAI decision answer';
      return;
    }
    try {
      results[name] = decodeAnswer(answer);
    } catch (error) {
      errors[name] = isAPIError(error) ? error.message : 'invalid OpenAI decision answer';
    }
  });
  return { results, errors };
}

function decodeAnswer(answer: Record<string, unknown>): llm.DecisionResult {
  if (answer.type === 'refusal') {
    throw new APIError('the model declined this decision', { retryable: false });
  }
  if (answer.type === 'predicate') {
    return new llm.ProbabilityResult({ value: number(answer.probability) });
  }
  if (answer.type === 'choice') {
    if (typeof answer.choice !== 'string' || !Array.isArray(answer.probabilities)) {
      throw new APIError('choice answer is not one of the requested options', {
        retryable: false,
      });
    }
    const probabilities: Record<string, number> = Object.create(null);
    for (const raw of answer.probabilities) {
      const probability = record(raw);
      if (!probability || typeof probability.value !== 'string') {
        throw new APIError('choice answer is not one of the requested options', {
          retryable: false,
        });
      }
      probabilities[probability.value] = number(probability.probability);
    }
    if (Object.keys(probabilities).length !== answer.probabilities.length) {
      throw new APIError('choice distribution repeats an option', { retryable: false });
    }
    return new llm.ChoiceResult({
      value: answer.choice,
      probabilities,
      providerData: { confidence: number(answer.confidence) },
    });
  }
  if (answer.type === 'score' && Array.isArray(answer.probabilities)) {
    const probabilities: Record<number, number> = Object.create(null);
    const levels = new Map<number, string>();
    for (const raw of answer.probabilities) {
      const probability = record(raw);
      if (
        !probability ||
        typeof probability.value !== 'number' ||
        !Number.isInteger(probability.value) ||
        typeof probability.label !== 'string'
      ) {
        throw new Error('invalid score probability');
      }
      probabilities[probability.value] = number(probability.probability);
      levels.set(probability.value, probability.label);
    }
    if (levels.size !== answer.probabilities.length) {
      throw new APIError('score distribution repeats a level', { retryable: false });
    }
    return new llm.ScoreResult({
      value: number(answer.score),
      probabilities,
      levels: [...levels.entries()]
        .sort(([left], [right]) => left - right)
        .map(([, label]) => label),
      providerData: { confidence: number(answer.confidence) },
    });
  }
  throw new Error('invalid answer');
}

function toAPIError(error: unknown): Error {
  if (error instanceof Error && error.constructor.name === 'APIConnectionTimeoutError') {
    return new APITimeoutError({ message: 'OpenAI decision request timed out' });
  }
  if (error instanceof Error && 'status' in error && typeof error.status === 'number') {
    const sdkError = error as InstanceType<typeof OpenAI.APIError>;
    const retryAfterMs = sdkError.headers?.get('retry-after-ms');
    const statusError = new APIStatusError({
      message: sdkError.message,
      options: {
        statusCode: sdkError.status,
        requestId: sdkError.requestID,
        body: record(sdkError.error) ?? null,
        retryAfter: sdkError.headers?.get('retry-after'),
        retryAfterMs: retryAfterMs?.trim() ? Number(retryAfterMs) : undefined,
      },
    });
    statusError.cause = error;
    return statusError;
  }
  const connectionError = new APIConnectionError({ message: 'OpenAI decision request failed' });
  connectionError.cause = error;
  return connectionError;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function number(value: unknown): number {
  if (typeof value !== 'number') throw new Error('invalid number');
  return value;
}

function tokenCount(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function invalidResponse(): APIError {
  return new APIError('invalid OpenAI decision response', { retryable: false });
}
