// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  type APIConnectOptions,
  APIConnectionError,
  APIError,
  APIStatusError,
  DecisionModel as BaseDecisionModel,
  type Decision,
  DecisionResponse,
  version as livekitVersion,
  mergeFrames,
} from '@livekit/agents';
import { decodeAnswers } from '@livekit/agents/llm/systemone';
import { AudioFrame, AudioResampler } from '@livekit/rtc-node';

const DEFAULT_DECISIONS_URL = 'https://api.cloud.hume.ai';
const DECISIONS_PATH = '/v0/decisions/file';
const API_AUTH_HEADER = 'X-Hume-Api-Key';
const DEFAULT_HEADERS = {
  'user-agent': `livekit-agents-plugin-hume/${__PACKAGE_VERSION__} livekit-agents/${livekitVersion}`,
};
const MODEL_SAMPLE_RATE = 16_000;
const MIN_AUDIO_DURATION_IN_S = 1;
const MAX_AUDIO_DURATION_IN_S = 300;
const MAX_CONTEXT_LENGTH = 1_000;

export interface DecisionModelOptions {
  /** Hume API key. Defaults to the `HUME_API_KEY` environment variable. */
  apiKey?: string;
  /** Base URL of the Audio Decisions API. */
  baseURL?: string;
  /** Custom fetch implementation, primarily for caller-managed HTTP behavior. */
  fetch?: typeof globalThis.fetch;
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

  protected override async _evaluateImpl({
    input,
    decisions,
    abortSignal,
    extraHeaders,
    audio,
  }: {
    input: string;
    decisions: Readonly<Record<string, Decision>>;
    connOptions: APIConnectOptions;
    abortSignal: AbortSignal;
    extraHeaders: Readonly<Record<string, string>>;
    audio?: AudioFrame;
  }): Promise<DecisionResponse> {
    if (audio === undefined) throw new Error('Hume decisions require audio');
    const durationInS = audio.samplesPerChannel / audio.sampleRate;
    if (durationInS < MIN_AUDIO_DURATION_IN_S || durationInS > MAX_AUDIO_DURATION_IN_S) {
      throw new Error(
        `Hume decisions take ${MIN_AUDIO_DURATION_IN_S} to ${MAX_AUDIO_DURATION_IN_S} seconds of audio, got ${durationInS.toFixed(2)}`,
      );
    }
    let contextLength = 0;
    for (const _character of input) contextLength++;
    if (contextLength > MAX_CONTEXT_LENGTH) {
      throw new Error(
        `Hume decision input is limited to ${MAX_CONTEXT_LENGTH} characters, got ${contextLength}`,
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
      const headers = new Headers({ ...DEFAULT_HEADERS, ...extraHeaders });
      headers.set(API_AUTH_HEADER, this.apiKey);
      // Fetch sets the multipart boundary for the FormData body.
      headers.delete('Content-Type');
      response = await this.fetch(`${this.baseURL}${DECISIONS_PATH}`, {
        method: 'POST',
        headers,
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
      const { results, errors } = decodeAnswers(answers, {
        invalid: 'invalid Hume decision answer',
      });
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
  // RTC reads from the start of the backing buffer when resampling.
  if (frame.data.byteOffset !== 0) {
    frame = new AudioFrame(
      frame.data.slice(),
      frame.sampleRate,
      frame.channels,
      frame.samplesPerChannel,
      frame.userdata,
    );
  }
  const resampler = new AudioResampler(frame.sampleRate, MODEL_SAMPLE_RATE, 1);
  try {
    return mergeFrames([...resampler.push(frame), ...resampler.flush()]);
  } finally {
    resampler.close();
  }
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
): APIStatusError {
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
  return new APIStatusError({
    message,
    options: { statusCode, requestId, body, retryAfter },
  });
}
