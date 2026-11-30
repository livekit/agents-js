// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  type APIConnectOptions,
  APIConnectionError,
  APIError,
  APIStatusError,
  DecisionModel as BaseDecisionModel,
  ChoiceResult,
  type Decision,
  DecisionResponse,
  type DecisionResult,
  ProbabilityResult,
  ScoreResult,
  mergeFrames,
} from '@livekit/agents';
import { AudioFrame, AudioResampler } from '@livekit/rtc-node';

const DEFAULT_DECISIONS_URL = 'https://api.cloud.hume.ai';
const DECISIONS_PATH = '/v0/decisions/file';
const API_AUTH_HEADER = 'X-Hume-Api-Key';
const MODEL_SAMPLE_RATE = 16_000;
const MIN_AUDIO_DURATION = 1;
const MAX_AUDIO_DURATION = 300;
const MAX_CONTEXT_LENGTH = 1_000;

export interface DecisionModelOptions {
  /** Hume API key. Defaults to the `HUME_API_KEY` environment variable. */
  apiKey?: string;
  /** Base URL of the Audio Decisions API. */
  baseURL?: string;
  /** Custom fetch implementation, primarily for caller-managed HTTP behavior. */
  fetch?: typeof globalThis.fetch;
}

class HumeStatusError extends APIStatusError {
  readonly retryAfterMs?: number;

  constructor({
    message,
    statusCode,
    requestId,
    body,
    retryAfterMs,
  }: {
    message: string;
    statusCode: number;
    requestId?: string;
    body: object | string;
    retryAfterMs?: number;
  }) {
    super({ message, options: { statusCode, requestId, body } });
    this.retryAfterMs = retryAfterMs;
  }
}

/** Decisions answered by Hume's Audio Decisions API by listening to a recording. */
export class DecisionModel extends BaseDecisionModel {
  private readonly apiKey: string;
  private readonly baseURL: string;
  private readonly fetch: typeof globalThis.fetch;

  constructor({
    apiKey = process.env.HUME_API_KEY,
    baseURL = DEFAULT_DECISIONS_URL,
    fetch = globalThis.fetch,
  }: DecisionModelOptions = {}) {
    super({
      capabilities: {
        decisionKinds: ['probability', 'choice', 'score'],
        inputModalities: ['audio'],
      },
    });
    if (!apiKey) {
      throw new Error('Hume API key is required via apiKey or HUME_API_KEY environment variable');
    }
    this.apiKey = apiKey;
    this.baseURL = baseURL.replace(/\/$/, '');
    this.fetch = fetch;
  }

  override get model(): string {
    return 'audio-decisions';
  }

  override get provider(): string {
    return 'Hume';
  }

  protected override _retryDelay(
    error: unknown,
    attempt: number,
    connOptions: APIConnectOptions,
  ): number {
    if (error instanceof HumeStatusError && error.retryAfterMs !== undefined) {
      return error.retryAfterMs;
    }
    return super._retryDelay(error, attempt, connOptions);
  }

  protected override async _evaluateImpl({
    input,
    decisions,
    abortSignal,
    audio,
  }: {
    input: string;
    decisions: Readonly<Record<string, Decision>>;
    connOptions: APIConnectOptions;
    abortSignal: AbortSignal;
    audio?: AudioFrame;
  }): Promise<DecisionResponse> {
    if (audio === undefined) throw new Error('Hume decisions require audio');
    const duration = audio.samplesPerChannel / audio.sampleRate;
    if (duration < MIN_AUDIO_DURATION || duration > MAX_AUDIO_DURATION) {
      throw new Error(
        `Hume decisions take ${MIN_AUDIO_DURATION} to ${MAX_AUDIO_DURATION} seconds of audio, got ${duration.toFixed(2)}`,
      );
    }
    if (input.length > MAX_CONTEXT_LENGTH) {
      throw new Error(
        `Hume decision input is limited to ${MAX_CONTEXT_LENGTH} characters, got ${input.length}`,
      );
    }

    const request: Record<string, unknown> = {
      questions: Object.fromEntries(
        Object.entries(decisions).map(([name, decision]) => [name, encodeQuestion(decision)]),
      ),
    };
    if (input.trim()) request.context = input;

    const form = new FormData();
    form.append('request', new Blob([JSON.stringify(request)], { type: 'application/json' }));
    form.append(
      'file',
      new Blob([new Uint8Array(createWav(toModelFormat(audio)))], { type: 'audio/wav' }),
      'audio.wav',
    );

    let response: Response;
    let text: string;
    try {
      response = await this.fetch(`${this.baseURL}${DECISIONS_PATH}`, {
        method: 'POST',
        headers: {
          'X-Hume-Client-Name': 'livekit',
          'X-Hume-Client-Version': __PACKAGE_VERSION__,
          [API_AUTH_HEADER]: this.apiKey,
        },
        body: form,
        signal: abortSignal,
      });
      text = await response.text();
    } catch (cause) {
      abortSignal.throwIfAborted();
      const error = new APIConnectionError({ message: 'Hume connection failed' });
      error.cause = cause;
      throw error;
    }

    const headerRequestId = response.headers.get('X-Request-Id') ?? undefined;
    if (!response.ok) {
      throw errorFromResponse(text, response.status, headerRequestId, response.headers);
    }

    try {
      const parsed = object(JSON.parse(text));
      const answers = object(parsed?.answers);
      if (parsed === undefined || answers === undefined) throw new Error('invalid response');
      const [results, errors] = decodeAnswers(answers);
      const received = object(parsed.received);
      const inputTokens = received?.input_tokens;
      if (inputTokens !== undefined && inputTokens !== null && typeof inputTokens !== 'number') {
        throw new Error('invalid input tokens');
      }
      return new DecisionResponse({
        results,
        errors,
        model: this.model,
        provider: this.provider,
        requestId: (typeof parsed.run_id === 'string' && parsed.run_id) || headerRequestId || '',
        inputTokens: inputTokens == null ? undefined : inputTokens,
      });
    } catch (cause) {
      if (cause instanceof APIError) throw cause;
      const error = new APIError('invalid Hume decision response', { retryable: false });
      error.cause = cause;
      throw error;
    }
  }
}

function encodeQuestion(decision: Decision): Record<string, unknown> {
  if (decision.kind === 'probability') {
    return { instructions: decision.prompt, type: 'noul' };
  }
  if (decision.kind === 'choice') {
    return {
      instructions: decision.prompt,
      type: 'choice',
      criteria: Object.entries(decision.options).map(([name, description]) =>
        description ? { name, description } : { name },
      ),
    };
  }
  return { instructions: decision.prompt, type: 'score', criteria: [...decision.levels] };
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function decodeAnswers(
  answers: Record<string, unknown>,
): [Record<string, DecisionResult>, Record<string, string>] {
  const results: Record<string, DecisionResult> = {};
  const errors: Record<string, string> = {};
  for (const [name, raw] of Object.entries(answers)) {
    try {
      results[name] = decodeAnswer(raw);
    } catch {
      errors[name] = 'invalid Hume decision answer';
    }
  }
  return [results, errors];
}

function decodeAnswer(raw: unknown): DecisionResult {
  const answer = object(raw);
  if (answer?.type === 'noul' && typeof answer.noul === 'number') {
    return new ProbabilityResult({ value: answer.noul });
  }
  const confidence = typeof answer?.confidence === 'number' ? answer.confidence : null;
  if (
    answer?.type === 'choice' &&
    typeof answer.choice === 'string' &&
    object(answer.probabilities) !== undefined
  ) {
    return new ChoiceResult({
      value: answer.choice,
      probabilities: answer.probabilities as Record<string, number>,
      providerData: { confidence },
    });
  }
  if (
    answer?.type === 'score' &&
    typeof answer.score === 'number' &&
    object(answer.probabilities) !== undefined
  ) {
    const probabilities = numericKeys(answer.probabilities as Record<string, unknown>);
    const legend: Record<number, unknown> = Array.isArray(answer.legend)
      ? Object.fromEntries(answer.legend.map((value, index) => [index, value]))
      : numericKeys(object(answer.legend) ?? {});
    const levels = Object.keys(probabilities)
      .map(Number)
      .sort((left, right) => left - right)
      .map((index) => legend[index]);
    if (!levels.every((level) => typeof level === 'string')) throw new Error('invalid legend');
    return new ScoreResult({
      value: answer.score,
      probabilities: probabilities as Record<number, number>,
      levels: levels as string[],
      providerData: { confidence },
    });
  }
  throw new Error('unknown answer type');
}

function numericKeys(values: Record<string, unknown>): Record<number, unknown> {
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => {
      const index = Number(key);
      if (!Number.isSafeInteger(index)) throw new Error('invalid level index');
      return [index, value];
    }),
  );
}

function toModelFormat(frame: AudioFrame): AudioFrame {
  if (frame.channels > 1) {
    const mono = new Int16Array(frame.samplesPerChannel);
    for (let sample = 0; sample < frame.samplesPerChannel; sample++) {
      let sum = 0;
      for (let channel = 0; channel < frame.channels; channel++) {
        sum += frame.data[sample * frame.channels + channel]!;
      }
      mono[sample] = Math.trunc(sum / frame.channels);
    }
    frame = new AudioFrame(mono, frame.sampleRate, 1, mono.length);
  }
  if (frame.sampleRate === MODEL_SAMPLE_RATE) return frame;
  const resampler = new AudioResampler(frame.sampleRate, MODEL_SAMPLE_RATE, 1);
  return mergeFrames([...resampler.push(frame), ...resampler.flush()]);
}

function createWav(frame: AudioFrame): Buffer {
  const bitsPerSample = 16;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + frame.data.byteLength, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(frame.channels, 22);
  header.writeUInt32LE(frame.sampleRate, 24);
  header.writeUInt32LE((frame.sampleRate * frame.channels * bitsPerSample) / 8, 28);
  header.writeUInt16LE((frame.channels * bitsPerSample) / 8, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(frame.data.byteLength, 40);
  const pcm = Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength);
  return Buffer.concat([header, pcm]);
}

function errorFromResponse(
  text: string,
  statusCode: number,
  headerRequestId: string | undefined,
  headers: Headers,
): HumeStatusError {
  let body: object | string = text;
  let message = 'Hume decision request failed';
  let requestId = headerRequestId;
  try {
    const parsed = object(JSON.parse(text));
    if (parsed !== undefined) {
      body = parsed;
      requestId ||= typeof parsed.request_id === 'string' ? parsed.request_id : undefined;
      const code = typeof parsed.code === 'string' ? parsed.code : '';
      const detail = typeof parsed.message === 'string' ? parsed.message : '';
      if (code || detail) message += `: ${[code, detail].filter(Boolean).join(': ')}`;
      if (typeof parsed.param === 'string' && parsed.param) message += ` (at ${parsed.param})`;
    }
  } catch {
    // Keep the raw response body.
  }
  const retryAfter = statusCode === 429 || statusCode === 503 ? headers.get('Retry-After') : null;
  const retryAfterInS = retryAfter === null ? Number.NaN : Number(retryAfter);
  return new HumeStatusError({
    message,
    statusCode,
    requestId,
    body,
    retryAfterMs:
      Number.isFinite(retryAfterInS) && retryAfterInS >= 0 ? retryAfterInS * 1_000 : undefined,
  });
}
