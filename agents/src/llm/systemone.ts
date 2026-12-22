// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0

/**
 * The System One decision wire format, shared by the LiveKit Inference gateway
 * (`POST /v1/decisions`) and Microsoft Foundry System One endpoints.
 *
 * @internal
 */
import { z } from 'zod';
import { APIError } from '../_exceptions.js';
import {
  ChoiceResult,
  type Decision,
  type DecisionResult,
  ProbabilityResult,
  ScoreResult,
} from './decisions.js';

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const wireObject = z.custom<Record<string, unknown>>((value) => object(value) !== undefined);
const wireUsageCount = z.number().int().nonnegative().nullish();

/** @internal */
export const responseSchema = z.object({
  id: z.string().optional(),
  model: z.string().optional(),
  answers: wireObject,
  usage: z.object({ input_tokens: wireUsageCount, output_tokens: wireUsageCount }).optional(),
});

const answerSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('noul'), noul: z.number() }),
  z.object({
    type: z.literal('choice'),
    choice: z.string(),
    probabilities: wireObject,
    confidence: z.number().nullish(),
  }),
  z.object({
    type: z.literal('score'),
    score: z.number(),
    probabilities: wireObject,
    legend: z.union([z.array(z.string()), wireObject]),
    confidence: z.number().nullish(),
  }),
  z.object({ type: z.literal('refusal') }),
]);

/** @internal */
export function encodeQuestion(decision: Decision): Record<string, unknown> {
  if (decision.kind === 'probability') {
    return { type: 'noul', instructions: decision.prompt };
  }
  if (decision.kind === 'choice') {
    return { type: 'choice', instructions: decision.prompt, criteria: { ...decision.options } };
  }
  return { type: 'score', instructions: decision.prompt, criteria: [...decision.levels] };
}

/** @internal */
export function encodeQuestions(
  decisions: Readonly<Record<string, Decision>>,
): Record<string, Record<string, unknown>> {
  return Object.fromEntries(
    Object.entries(decisions).map(([name, decision]) => [name, encodeQuestion(decision)]),
  );
}

// Level indices are decimal integers. Validate the raw key before converting it, so blank,
// hexadecimal, exponent, and fractional keys don't silently become valid indices.
function byLevelIndex(values: Record<string, unknown> | string[]): Record<string, unknown> {
  const entries = new Map<number, unknown>();
  for (const [key, value] of Object.entries(values)) {
    const decimal = key.trim();
    if (!/^[+-]?\d(?:_?\d)*(?:\.0+)?$/.test(decimal)) {
      throw new Error('invalid level index');
    }
    const index = Number(decimal.replaceAll('_', ''));
    if (!Number.isSafeInteger(index) || entries.has(index)) {
      throw new Error('invalid level index');
    }
    entries.set(index, value);
  }
  return Object.fromEntries(entries);
}

function decodeAnswer(raw: unknown): DecisionResult {
  const answer = answerSchema.parse(raw);
  if (answer.type === 'refusal') {
    throw new APIError('the model declined this decision', { retryable: false });
  }
  if (answer.type === 'noul') {
    return new ProbabilityResult({ value: answer.noul });
  }
  const providerData = { confidence: answer.confidence ?? null };
  if (answer.type === 'choice') {
    return new ChoiceResult({
      value: answer.choice,
      probabilities: answer.probabilities as Record<string, number>,
      providerData,
    });
  }

  const probabilities = byLevelIndex(answer.probabilities);
  const legend = byLevelIndex(answer.legend);
  const indices = Object.keys(probabilities);
  if (
    indices.length !== Object.keys(legend).length ||
    indices.some((key) => !Object.hasOwn(legend, key))
  ) {
    throw new APIError('score legend does not match distribution', { retryable: false });
  }
  const levels = indices
    .sort((left, right) => Number(left) - Number(right))
    .map((key) => legend[key]);
  if (!levels.every((level) => typeof level === 'string')) {
    throw new Error('invalid score legend');
  }
  return new ScoreResult({
    value: answer.score,
    probabilities: probabilities as Record<number, number>,
    levels,
    providerData,
  });
}

/**
 * Decode a response's `answers` into results and per-decision errors.
 *
 * Refusals and legend mismatches keep their own message. Any other malformed answer is
 * reported as `invalid`.
 *
 * @internal
 */
export function decodeAnswers(
  answers: Record<string, unknown>,
  { invalid = 'invalid decision answer' }: { invalid?: string } = {},
): { results: Record<string, DecisionResult>; errors: Record<string, string> } {
  // null-prototype records keep answers named `__proto__` as own entries
  const results: Record<string, DecisionResult> = Object.create(null);
  const errors: Record<string, string> = Object.create(null);
  for (const [name, raw] of Object.entries(answers)) {
    try {
      results[name] = decodeAnswer(raw);
    } catch (error) {
      errors[name] = error instanceof APIError ? error.message : invalid;
    }
  }
  return { results, errors };
}
