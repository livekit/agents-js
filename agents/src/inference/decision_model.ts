// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { APIConnectionError, APIError, APIStatusError } from '../_exceptions.js';
import {
  DecisionModel as BaseDecisionModel,
  type Decision,
  DecisionResponse,
} from '../llm/decisions.js';
import * as systemone from '../llm/systemone.js';
import { log } from '../log.js';
import type { APIConnectOptions } from '../types.js';
import {
  type AnyString,
  type RegionRestriction,
  buildMetadataHeaders,
  createAccessToken,
  getDefaultInferenceUrl,
  resolveCredentials,
  resolveRegionRestrictions,
} from './utils.js';

const REQUEST_ID_HEADER = 'X-LiveKit-Request-Id';
const DECISIONS_MODEL_FALLBACK_HEADER = 'X-LiveKit-Inference-Decisions-Model-Fallback';

export type DecisionModels =
  | 'openai/gpt-6-luna-decisions'
  | 'openai-eu/gpt-6-luna-decisions'
  | 'google/gemini-decision-2'
  | 'microsoft/decision-1'
  | 'microsoft-eu/decision-1'
  | AnyString;

/** Options for sending decision requests to the LiveKit Inference gateway. */
export interface DecisionModelOptions {
  model?: DecisionModels;
  /** Gateway models tried in order. An empty list disables the gateway default. */
  fallback?: DecisionModels | DecisionModels[];
  /** Region whose provider endpoints may serve this model and its fallbacks. */
  regionRestrictions?: RegionRestriction | readonly RegionRestriction[] | null;
  baseURL?: string;
  apiKey?: string;
  apiSecret?: string;
  fetch?: typeof globalThis.fetch;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseGatewayResponse(text: string) {
  try {
    return systemone.responseSchema.parse(JSON.parse(text));
  } catch (cause) {
    const error = new APIError('invalid inference decision response', { retryable: false });
    error.cause = cause;
    throw error;
  }
}

/** Decision models served through LiveKit Inference (`POST /v1/decisions`). */
export class DecisionModel extends BaseDecisionModel {
  private readonly configuredModel: DecisionModels;
  private readonly fallback?: DecisionModels[];
  private readonly baseURL: string;
  private readonly apiKey: string;
  private readonly apiSecret: string;
  private readonly regionRestriction?: RegionRestriction;
  private readonly fetch: typeof globalThis.fetch;
  private readonly logger = log();

  constructor({
    model,
    fallback,
    regionRestrictions,
    baseURL = getDefaultInferenceUrl(),
    apiKey,
    apiSecret,
    fetch = globalThis.fetch,
  }: DecisionModelOptions = {}) {
    super({ capabilities: { decisionKinds: ['probability', 'choice', 'score'] } });
    const credentials = resolveCredentials(apiKey, apiSecret);
    this.regionRestriction = resolveRegionRestrictions(regionRestrictions);
    if (model !== undefined) {
      this.configuredModel = model;
    } else if (this.regionRestriction === undefined) {
      this.configuredModel = 'openai/gpt-6-luna-decisions';
    } else if (this.regionRestriction === 'us') {
      this.configuredModel = 'microsoft/decision-1';
    } else if (this.regionRestriction === 'eu') {
      this.configuredModel = 'openai-eu/gpt-6-luna-decisions';
    } else {
      throw new Error(
        `no default decision model is served in '${this.regionRestriction}'; pass 'model'`,
      );
    }
    this.fallback =
      fallback === undefined ? undefined : Array.isArray(fallback) ? [...fallback] : [fallback];
    this.baseURL = baseURL;
    this.apiKey = credentials.apiKey;
    this.apiSecret = credentials.apiSecret;
    this.fetch = fetch;
  }

  override get model(): string {
    return this.configuredModel;
  }

  override get provider(): string {
    return 'livekit';
  }

  protected override async _evaluateImpl({
    input,
    decisions,
    abortSignal,
    extraHeaders,
  }: {
    input: string;
    decisions: Readonly<Record<string, Decision>>;
    connOptions: APIConnectOptions;
    abortSignal: AbortSignal;
    extraHeaders?: Readonly<Record<string, string>>;
  }): Promise<DecisionResponse> {
    const body: Record<string, unknown> = {
      model: this.configuredModel,
      state: input,
      questions: systemone.encodeQuestions(decisions),
    };
    if (this.fallback !== undefined) {
      body.fallback = { models: this.fallback.map((model) => ({ model })) };
    }

    let response: Response;
    let text: string;
    try {
      const headers = new Headers(extraHeaders);
      for (const [name, value] of Object.entries(
        buildMetadataHeaders(undefined, { regionRestriction: this.regionRestriction }),
      )) {
        headers.set(name, value);
      }
      headers.set(
        'Authorization',
        `Bearer ${await createAccessToken(this.apiKey, this.apiSecret)}`,
      );
      headers.set('Content-Type', 'application/json');
      response = await this.fetch(`${this.baseURL.replace(/\/$/, '')}/decisions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: abortSignal,
      });
      text = await response.text();
    } catch (cause) {
      abortSignal.throwIfAborted();
      const error = new APIConnectionError({ message: 'inference gateway connection failed' });
      error.cause = cause;
      throw error;
    }

    const requestId = response.headers.get(REQUEST_ID_HEADER) ?? undefined;
    if (!response.ok) {
      let parsed: unknown = text;
      let detail = '';
      try {
        parsed = JSON.parse(text) as unknown;
        const errorBody = object(parsed);
        detail =
          (typeof errorBody?.error === 'string' && errorBody.error) ||
          (typeof errorBody?.type === 'string' && errorBody.type) ||
          '';
      } catch {
        // Keep the raw response body.
      }
      throw new APIStatusError({
        message: `inference gateway returned an error${detail ? `: ${detail}` : ''}`,
        options: { statusCode: response.status, requestId, body: parsed as string | object },
      });
    }

    const parsed = parseGatewayResponse(text);
    const fallbackModel = response.headers.get(DECISIONS_MODEL_FALLBACK_HEADER) ?? '';
    if (fallbackModel) {
      this.logger.warn(
        { model: this.configuredModel, fallbackModel },
        'inference decision was served by a fallback model',
      );
    }
    const { results, errors } = systemone.decodeAnswers(parsed.answers);
    return new DecisionResponse({
      results,
      errors,
      model: parsed.model || fallbackModel,
      provider: this.provider,
      requestId: requestId || parsed.id,
      inputTokens: parsed.usage?.input_tokens ?? undefined,
      outputTokens: parsed.usage?.output_tokens ?? undefined,
    });
  }
}
