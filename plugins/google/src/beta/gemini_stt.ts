// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type * as types from '@google/genai';
import {
  AudioTranscriptionConfigMode,
  ApiError as GenAIAPIError,
  GoogleGenAI,
  Modality,
  VoiceActivityType,
} from '@google/genai';
import {
  type APIConnectOptions,
  APIConnectionError,
  APIError,
  APIStatusError,
  DEFAULT_API_CONNECT_OPTIONS,
  type LanguageCode,
  createTimedString,
  log,
  normalizeLanguage,
  stt,
  telemetry,
  waitForAbort,
} from '@livekit/agents';
import { AudioFrame, AudioResampler } from '@livekit/rtc-node';
import { readFile } from 'node:fs/promises';
import { withDefaultApiVersion } from '../utils.js';

const { ATTR_ERROR_TYPE, ATTR_LK_ERROR } = telemetry.traceTypes;

const DEFAULT_MODEL = 'gemini-3.5-transcribe-live';
const DEFAULT_SAMPLE_RATE = 16000;
const FINALIZE_TIMEOUT = 2000;
const NORMAL_CLOSE_CODE = 1000;
const MAX_DIARIZATION_DURATION_IN_S = 15 * 60;
const MAX_INLINE_REQUEST_BYTES = 100 * 1000 * 1000;
const MAX_UNREPORTED_AUDIO_IN_S = 5;

/** Gemini transcription models supported by Gemini STT. @public */
export type GeminiSTTModels =
  | 'gemini-transcribe-live-1'
  | 'gemini-transcribe-1'
  | 'gemini-3.5-transcribe-live';
/** Gemini transcription behavior. @public */
export type TranscriptionMode = 'verbatim' | 'smart';

const UNARY_MODELS = new Set(['gemini-transcribe-1']);

export interface STTOptions {
  model: GeminiSTTModels | string;
  language: string | null;
  languageCodes?: string[];
  customVocabulary?: string[];
  mode?: TranscriptionMode;
  wordTimestamps: boolean;
  diarization: boolean;
  sampleRate: number;
  apiKey?: string;
  vertexai?: boolean;
  credentials?: object | string;
  credentialsPath?: string;
  project?: string;
  location?: string;
  httpOptions?: types.HttpOptions;
}

interface InternalOptions {
  model: string;
  language: LanguageCode | null;
  languageCodes?: string[];
  customVocabulary?: string[];
  mode?: TranscriptionMode;
  wordTimestamps: boolean;
  diarization: boolean;
  sampleRate: number;
}

interface ClientOptions {
  apiKey?: string;
  vertexai?: boolean;
  credentials?: object | string;
  credentialsPath?: string;
  project?: string;
  location?: string;
  httpOptions?: types.HttpOptions;
}

interface TranscriptState {
  defaultLanguage: LanguageCode;
  language: LanguageCode;
  pendingInterim: string;
  document: string;
  speaking: boolean;
  explicitActivity: boolean;
  speechHasFinal: boolean;
  awaitingLateFinal: boolean;
}

interface InteractionAnnotation {
  type?: string;
  text?: string;
  start_offset?: string;
  startOffset?: string;
  end_offset?: string;
  endOffset?: string;
  speaker?: string;
  language_code?: string;
  languageCode?: string;
}

interface InteractionResult {
  status?: string;
  output_text?: string;
  outputText?: string;
  steps?: Array<{ content?: Array<{ annotations?: InteractionAnnotation[] }> }>;
}

function isUnaryModel(model: string): boolean {
  return UNARY_MODELS.has(model.startsWith('models/') ? model.slice(7) : model);
}

function isSessionDurationClose(error: unknown): boolean {
  const text = String(error);
  return text.includes('GoAway') || text.includes('session duration');
}

function parseOffset(offset: string | undefined): number | undefined {
  if (!offset) return undefined;
  const value = Number(offset.endsWith('s') ? offset.slice(0, -1) : offset);
  return Number.isFinite(value) ? value : undefined;
}

const SENTENCE_PUNCTUATION = '.,;:!?"\'()[]、。！，：；？';
const ABUGIDA_RANGES = '\\u0e00-\\u0eff\\u1000-\\u109f\\u1780-\\u17ff';
const UNSPACED =
  `${ABUGIDA_RANGES}\\u3000-\\u303f` +
  '\\u3040-\\u30ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff\\uff00-\\uffef';
const abugidaMarks: string[] = [];
for (const [start, end] of [
  [0x0e00, 0x0eff],
  [0x1000, 0x109f],
  [0x1780, 0x17ff],
] as const) {
  for (let code = start; code <= end; code++) {
    const char = String.fromCodePoint(code);
    if (/\p{M}/u.test(char)) abugidaMarks.push(`\\u{${code.toString(16)}}`);
  }
}
// a fullwidth number is one token, so editing a digit reports the whole number. A comma
// joins it only as a thousands separator (followed by exactly three digits); otherwise
// it separates list items
const FULLWIDTH_DIGITS = '\\uff10-\\uff19';
const FULLWIDTH_NUMBER = `[\\uff0b\\uff0d]?[${FULLWIDTH_DIGITS}]+(?:\\uff0c[${FULLWIDTH_DIGITS}]{3}(?![${FULLWIDTH_DIGITS}]))*(?:\\uff0e[${FULLWIDTH_DIGITS}]+)?`;
// the same for numbers in Thai, Lao, Burmese and Khmer digits
const LOCAL_DIGITS = '\\u0e50-\\u0e59\\u0ed0-\\u0ed9\\u1040-\\u1049\\u1090-\\u1099\\u17e0-\\u17e9';
const LOCAL_NUMBER = `[${LOCAL_DIGITS}]+(?:,[${LOCAL_DIGITS}]{3}(?![${LOCAL_DIGITS}]))*(?:\\.[${LOCAL_DIGITS}]+)?`;
const TOKEN = new RegExp(
  `${FULLWIDTH_NUMBER}|${LOCAL_NUMBER}|[${UNSPACED}](?:[\\u1039\\u17d2]\\S|[${abugidaMarks.join('')}])*|[^\\s${UNSPACED}]+`,
  'gu',
);
const ABUGIDA = new RegExp(`[${ABUGIDA_RANGES}]`, 'u');

function isAbugidaLetter(char: string): boolean {
  return ABUGIDA.test(char) && /[\p{L}\p{M}]/u.test(char);
}

function wordKey(word: string): string {
  let start = 0;
  while (start < word.length && SENTENCE_PUNCTUATION.includes(word[start]!)) start++;
  // a period before a digit is part of the number, even after opening punctuation
  // ("(.5)" isn't "(5)"), and a lone leading period before a letter is part of the word
  // (".NET" isn't "NET"); an ellipsis before a word ("...and") still isn't
  const next = word[start] ?? '';
  if (
    start > 0 &&
    word[start - 1] === '.' &&
    (/\p{Nd}/u.test(next) || (start === 1 && /\p{L}/u.test(next)))
  ) {
    start--;
  }
  let end = word.length;
  while (end > start && SENTENCE_PUNCTUATION.includes(word[end - 1]!)) end--;
  return word.slice(start, end).toLocaleLowerCase();
}

function isSubsequence(tokens: string[], of: string[]): boolean {
  let index = 0;
  for (const token of tokens) {
    while (index < of.length && of[index] !== token) index++;
    if (index === of.length) return false;
    index++;
  }
  return true;
}

interface Match {
  a: number;
  b: number;
  size: number;
}

function matchingBlocks(a: string[], b: string[]): Match[] {
  const positions = new Map<string, number[]>();
  b.forEach((value, index) => {
    const indices = positions.get(value);
    if (indices) indices.push(index);
    else positions.set(value, [index]);
  });

  const longest = (alo: number, ahi: number, blo: number, bhi: number): Match => {
    let best: Match = { a: alo, b: blo, size: 0 };
    let previous = new Map<number, number>();
    for (let i = alo; i < ahi; i++) {
      const current = new Map<number, number>();
      for (const j of positions.get(a[i]!) ?? []) {
        if (j < blo) continue;
        if (j >= bhi) break;
        const size = (previous.get(j - 1) ?? 0) + 1;
        current.set(j, size);
        if (size > best.size) best = { a: i - size + 1, b: j - size + 1, size };
      }
      previous = current;
    }
    while (best.a > alo && best.b > blo && a[best.a - 1] === b[best.b - 1]) {
      best = { a: best.a - 1, b: best.b - 1, size: best.size + 1 };
    }
    while (
      best.a + best.size < ahi &&
      best.b + best.size < bhi &&
      a[best.a + best.size] === b[best.b + best.size]
    ) {
      best.size++;
    }
    return best;
  };

  const queue: Array<[number, number, number, number]> = [[0, a.length, 0, b.length]];
  const blocks: Match[] = [];
  while (queue.length) {
    const [alo, ahi, blo, bhi] = queue.pop()!;
    const match = longest(alo, ahi, blo, bhi);
    if (!match.size) continue;
    blocks.push(match);
    if (alo < match.a && blo < match.b) queue.push([alo, match.a, blo, match.b]);
    if (match.a + match.size < ahi && match.b + match.size < bhi) {
      queue.push([match.a + match.size, ahi, match.b + match.size, bhi]);
    }
  }
  blocks.sort((left, right) => left.a - right.a || left.b - right.b);
  const merged: Match[] = [];
  for (const block of blocks) {
    const last = merged.at(-1);
    if (last && last.a + last.size === block.a && last.b + last.size === block.b) {
      last.size += block.size;
    } else {
      merged.push({ ...block });
    }
  }
  merged.push({ a: a.length, b: b.length, size: 0 });
  return merged;
}

function smartTurnText(previous: string, document: string): string {
  const old = [...previous.matchAll(TOKEN)].map((match) => wordKey(match[0]));
  const current = [...document.matchAll(TOKEN)];
  const keys = current.map((match) => wordKey(match[0]));
  if (isSubsequence(keys, old)) return '';

  const spans: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  for (const block of matchingBlocks(old, keys)) {
    const tag = i < block.a && j < block.b ? 'replace' : j < block.b ? 'insert' : 'other';
    if (tag !== 'other') {
      let start = current[j]!.index!;
      let end = current[block.b - 1]!.index! + current[block.b - 1]![0].length;
      if (tag === 'replace' && [...document.slice(start, end)].some(isAbugidaLetter)) {
        while (start > 0 && isAbugidaLetter(document[start - 1]!)) start--;
        while (end < document.length && isAbugidaLetter(document[end]!)) end++;
      }
      spans.push([start, end]);
    }
    i = block.a + block.size;
    j = block.b + block.size;
  }

  const merged: Array<[number, number]> = [];
  for (const [start, end] of spans.sort((left, right) => left[0] - right[0])) {
    const last = merged.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged.map(([start, end]) => document.slice(start, end)).join(' ');
}

export class STT extends stt.STT {
  readonly label = 'google.gemini.STT';
  readonly #opts: InternalOptions;
  readonly #client: Promise<GoogleGenAI>;
  readonly #requestTimeout: number;

  constructor({
    model = DEFAULT_MODEL,
    language = 'en-US',
    languageCodes,
    customVocabulary,
    mode,
    wordTimestamps = false,
    diarization = false,
    sampleRate = DEFAULT_SAMPLE_RATE,
    apiKey,
    vertexai,
    credentials,
    credentialsPath,
    project,
    location,
    httpOptions,
  }: Partial<STTOptions> = {}) {
    const unary = isUnaryModel(model);
    if ((wordTimestamps || diarization) && !unary) {
      throw new TypeError(
        'wordTimestamps and diarization are only supported by gemini-transcribe-1',
      );
    }
    if ((wordTimestamps || diarization) && mode === 'smart') {
      throw new TypeError('wordTimestamps and diarization require verbatim mode');
    }
    if ((wordTimestamps || diarization) && customVocabulary?.length) {
      throw new TypeError("customVocabulary can't be combined with wordTimestamps or diarization");
    }

    super({
      streaming: !unary,
      interimResults: !unary,
      alignedTranscript: wordTimestamps || diarization ? 'word' : false,
      diarization,
    });
    this.#opts = {
      model,
      language: language === null ? null : normalizeLanguage(language),
      languageCodes,
      customVocabulary,
      mode,
      wordTimestamps,
      diarization,
      sampleRate,
    };
    this.#client = createClient(
      { apiKey, vertexai, credentials, credentialsPath, project, location, httpOptions },
      unary ? 'us' : 'global',
    );
    // bad credentials reject this before any stream or recognize() awaits it; those still
    // see the rejection, but it mustn't go unhandled in the meantime
    this.#client.catch(() => {});
    this.#requestTimeout = httpOptions?.timeout ?? DEFAULT_API_CONNECT_OPTIONS.timeoutMs;
  }

  get model(): string {
    return this.#opts.model;
  }

  get provider(): string {
    return 'google';
  }

  protected async _recognize(
    buffer: AudioFrame | AudioFrame[],
    abortSignal?: AbortSignal,
  ): Promise<stt.SpeechEvent> {
    if (!isUnaryModel(this.#opts.model)) {
      throw new Error(
        `${this.#opts.model} only supports streaming; use gemini-transcribe-1 for recognize()`,
      );
    }

    const frame = resample(concatFrames(buffer), this.#opts.sampleRate);
    const durationInS = frame.samplesPerChannel / frame.sampleRate;
    if (this.#opts.diarization && durationInS > MAX_DIARIZATION_DURATION_IN_S) {
      throw new TypeError(
        `${this.#opts.model} diarizes at most ${MAX_DIARIZATION_DURATION_IN_S / 60} minutes per request, and this clip is ${(durationInS / 60).toFixed(1)} minutes; split it into shorter clips`,
      );
    }
    const wavSize = 44 + frame.samplesPerChannel * frame.channels * 2;
    const encodedSize = 4 * Math.ceil(wavSize / 3);
    if (encodedSize > MAX_INLINE_REQUEST_BYTES) {
      throw new TypeError(
        `this ${(durationInS / 60).toFixed(1)} minute clip is ${Math.round(encodedSize / 1e6)} MB encoded, over the ${MAX_INLINE_REQUEST_BYTES / 1e6} MB inline request limit; split it into shorter clips`,
      );
    }

    const request = {
      model: this.#opts.model,
      input: [
        {
          type: 'audio' as const,
          mime_type: 'audio/wav' as const,
          data: createWav(frame).toString('base64'),
        },
      ],
      generation_config: { transcription_config: transcriptionConfig(this.#opts) },
      store: false,
    };
    let interaction: InteractionResult;
    try {
      interaction = (await (
        await this.#client
      ).interactions.create(request, {
        // a timeout set in httpOptions applies, since this one takes precedence over it
        timeout: this.#requestTimeout,
        signal: abortSignal,
      })) as InteractionResult;
    } catch (error) {
      if (abortSignal?.aborted) throw error;
      const logger = log();
      logger.warn(
        { [ATTR_ERROR_TYPE]: errorName(error), [ATTR_LK_ERROR]: String(error) },
        'Gemini STT request failed',
      );
      const status = providerStatus(error);
      if (status !== undefined) {
        throw new APIStatusError({
          message: `Gemini STT request failed (${errorName(error)})`,
          options: { statusCode: status, body: null },
        });
      }
      throw new APIConnectionError({
        message: `Gemini STT connection failed (${errorName(error)})`,
      });
    }

    if (interaction.status !== undefined && interaction.status !== 'completed') {
      throw new APIConnectionError({
        message: `Gemini STT interaction ended with status ${JSON.stringify(interaction.status)}`,
      });
    }
    return speechEventFromInteraction(interaction, this.#opts);
  }

  stream(options?: { language?: string; connOptions?: APIConnectOptions }): stt.SpeechStream {
    if (isUnaryModel(this.#opts.model)) {
      throw new Error(
        `${this.#opts.model} does not stream; give the AgentSession a VAD, wrap this STT in stt.StreamAdapter, or use a Live model`,
      );
    }
    return new SpeechStream(
      this,
      {
        ...this.#opts,
        language:
          options?.language !== undefined
            ? normalizeLanguage(options.language)
            : this.#opts.language,
      },
      this.#client,
      options?.connOptions,
    );
  }

  override async close(): Promise<void> {
    const client = await this.#client.catch(() => undefined);
    (client as (GoogleGenAI & { close?: () => void }) | undefined)?.close?.();
    await super.close();
  }
}

async function createClient(options: ClientOptions, defaultLocation: string): Promise<GoogleGenAI> {
  let creds: object | undefined;
  let projectId = options.project;
  if (options.credentials) {
    if (typeof options.credentials === 'string') {
      const account = JSON.parse(options.credentials) as Record<string, unknown>;
      projectId ??= account.project_id as string | undefined;
      creds = account;
    } else {
      creds = options.credentials;
    }
  } else if (options.credentialsPath) {
    const account = JSON.parse(await readFile(options.credentialsPath, 'utf8')) as Record<
      string,
      unknown
    >;
    projectId ??= account.project_id as string | undefined;
    creds = account;
  }

  let enterprise = options.vertexai;
  if (enterprise === undefined) {
    if (options.apiKey !== undefined) enterprise = false;
    else if (creds || projectId || options.location) enterprise = true;
  }
  const clientOptions: types.GoogleGenAIOptions = {
    apiKey: options.apiKey,
    httpOptions: options.httpOptions,
  };
  if (enterprise) {
    clientOptions.enterprise = true;
    if (projectId) clientOptions.project = projectId;
    clientOptions.location = options.location ?? defaultLocation;
    if (creds) {
      clientOptions.googleAuthOptions = {
        credentials: creds,
        scopes: ['https://www.googleapis.com/auth/cloud-platform'],
      };
    }
  }
  return new GoogleGenAI(withDefaultApiVersion(clientOptions));
}

function resolvedLanguageCodes(options: InternalOptions): string[] {
  if (options.languageCodes !== undefined) return options.languageCodes;
  return options.language ? [options.language] : [];
}

function transcriptionConfig(options: InternalOptions): Record<string, unknown> {
  const config: Record<string, unknown> = {};
  const languageCodes = resolvedLanguageCodes(options);
  if (languageCodes.length) config.language_codes = languageCodes;
  if (options.customVocabulary?.length) config.custom_vocabulary = options.customVocabulary;
  if (options.wordTimestamps || options.diarization) {
    config.mode = {
      type: 'verbatim',
      timestamp_granularities: ['word'],
      ...(options.diarization ? { diarization_mode: 'speaker' } : {}),
    };
  } else {
    config.mode = options.mode ?? 'verbatim';
  }
  return config;
}

/** Join a clip's frames with one copy; mergeFrames recopies every earlier sample per frame. */
function concatFrames(buffer: AudioFrame | AudioFrame[]): AudioFrame {
  if (!Array.isArray(buffer)) return buffer;
  if (buffer.length === 1) return buffer[0]!;
  const first = buffer[0];
  if (!first) throw new TypeError('buffer is empty');
  let samplesPerChannel = 0;
  for (const frame of buffer) {
    if (frame.sampleRate !== first.sampleRate) throw new TypeError('sample rate mismatch');
    if (frame.channels !== first.channels) throw new TypeError('channel count mismatch');
    samplesPerChannel += frame.samplesPerChannel;
  }
  const data = new Int16Array(samplesPerChannel * first.channels);
  let offset = 0;
  for (const frame of buffer) {
    data.set(frame.data, offset);
    offset += frame.data.length;
  }
  return new AudioFrame(data, first.sampleRate, first.channels, samplesPerChannel);
}

function resample(frame: AudioFrame, sampleRate: number): AudioFrame {
  if (frame.sampleRate === sampleRate) return frame;
  const resampler = new AudioResampler(frame.sampleRate, sampleRate, frame.channels);
  const frames = [...resampler.push(frame), ...resampler.flush()];
  resampler.close();
  return concatFrames(frames);
}

function createWav(frame: AudioFrame): Buffer {
  const header = Buffer.alloc(44);
  const byteRate = frame.sampleRate * frame.channels * 2;
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + frame.data.byteLength, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(frame.channels, 22);
  header.writeUInt32LE(frame.sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(frame.channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(frame.data.byteLength, 40);
  return Buffer.concat([
    header,
    Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength),
  ]);
}

function speechEventFromInteraction(
  interaction: InteractionResult,
  options: InternalOptions,
): stt.SpeechEvent {
  const words = [];
  let detected: string | undefined;
  const content = interaction.steps?.at(-1)?.content ?? [];
  for (const item of content) {
    for (const annotation of item.annotations ?? []) {
      if (annotation.type !== 'word_info' || !annotation.text) continue;
      detected ??= annotation.languageCode ?? annotation.language_code;
      const startTime = parseOffset(annotation.startOffset ?? annotation.start_offset);
      if (startTime === undefined) continue;
      words.push(
        createTimedString({
          text: annotation.text,
          startTime,
          endTime: parseOffset(annotation.endOffset ?? annotation.end_offset),
          speakerId: annotation.speaker,
        }),
      );
    }
  }
  const languageCodes = resolvedLanguageCodes(options);
  const starts = words.flatMap((word) => (word.startTime === undefined ? [] : [word.startTime]));
  const ends = words.flatMap((word) => (word.endTime === undefined ? [] : [word.endTime]));
  const speakers = new Set(words.flatMap((word) => (word.speakerId ? [word.speakerId] : [])));
  return {
    type: stt.SpeechEventType.FINAL_TRANSCRIPT,
    alternatives: [
      {
        language: normalizeLanguage(detected ?? languageCodes[0] ?? 'en-US'),
        text: (interaction.outputText ?? interaction.output_text ?? '').trim(),
        confidence: 1,
        startTime: starts.length ? Math.min(...starts) : 0,
        endTime: ends.length ? Math.max(...ends) : 0,
        words: words.length ? words : undefined,
        speakerId: speakers.size === 1 ? [...speakers][0] : null,
      },
    ],
  };
}

class SpeechStream extends stt.SpeechStream {
  readonly label = 'google.gemini.SpeechStream';
  readonly #opts: InternalOptions;
  readonly #client: Promise<GoogleGenAI>;
  readonly #logger = log();
  #unreportedAudio = 0;
  #inputStartedAt?: number;

  constructor(
    geminiSTT: STT,
    opts: InternalOptions,
    client: Promise<GoogleGenAI>,
    connOptions?: APIConnectOptions,
  ) {
    super(geminiSTT, opts.sampleRate, connOptions ?? DEFAULT_API_CONNECT_OPTIONS);
    this.#opts = opts;
    this.#client = client;
  }

  protected async run(): Promise<void> {
    let session: types.Session | undefined;
    let sendTask: Promise<void> | undefined;
    const attemptAbort = new AbortController();
    let acceptSession = true;
    this.#inputStartedAt = Date.now() - this.startTimeOffset * 1000;
    const state = this.#newTranscriptState();
    try {
      const client = await this.#client;
      let resolveReceive!: () => void;
      let rejectReceive!: (reason: unknown) => void;
      const receiveDone = new Promise<void>((resolve, reject) => {
        resolveReceive = resolve;
        rejectReceive = reject;
      });
      const connectTask = client.live.connect({
        model: this.#opts.model,
        config: this.#connectConfig(),
        callbacks: {
          onopen: () => {},
          onmessage: (message: types.LiveServerMessage) => {
            try {
              this.#processMessage(message, state);
            } catch (error) {
              rejectReceive(error);
            }
          },
          onerror: (event: ErrorEvent) => {
            const error = event.error ?? event.message ?? event;
            this.#logger.warn(
              { [ATTR_ERROR_TYPE]: errorName(error), [ATTR_LK_ERROR]: String(error) },
              'Gemini STT connection failed',
            );
            rejectReceive(
              new APIConnectionError({
                message: `Gemini STT connection failed (${errorName(error)})`,
              }),
            );
          },
          onclose: (event: CloseEvent) => {
            if (event.code === NORMAL_CLOSE_CODE) {
              this.#logger.debug(
                { [ATTR_LK_ERROR]: event.reason },
                'Gemini ASR session closed normally',
              );
              resolveReceive();
              return;
            }
            const error = new Error(event.reason || `WebSocket closed with code ${event.code}`);
            const durationClose = isSessionDurationClose(error);
            this.#logger[durationClose ? 'debug' : 'warn'](
              { [ATTR_ERROR_TYPE]: error.name, [ATTR_LK_ERROR]: String(error) },
              durationClose
                ? 'Gemini ASR session reached its duration limit, reconnecting'
                : 'Gemini ASR receive error',
            );
            rejectReceive(
              new APIStatusError({
                message: `Gemini STT request failed (${error.name})`,
                options: { statusCode: event.code, body: null, retryable: true },
              }),
            );
          },
        },
      });
      void connectTask
        .then(async (connectedSession) => {
          if (!acceptSession) await connectedSession.close();
        })
        .catch(() => {});
      const connected = await Promise.race([
        connectTask.then((connectedSession) => ({ kind: 'connected' as const, connectedSession })),
        receiveDone.then(() => ({ kind: 'closed' as const })),
        waitForAbort(this.abortSignal).then(() => ({ kind: 'aborted' as const })),
      ]);
      if (connected.kind === 'aborted') return;
      if (connected.kind === 'closed') {
        throw new APIConnectionError({
          message: 'Gemini STT connection closed before setup completed',
        });
      }
      session = connected.connectedSession;
      sendTask = this.#sendLoop(session, attemptAbort.signal);
      const first = await Promise.race([
        sendTask.then(() => 'send' as const),
        receiveDone.then(() => 'receive' as const),
        waitForAbort(this.abortSignal).then(() => 'abort' as const),
      ]);
      if (first === 'send') {
        await Promise.race([
          receiveDone,
          new Promise<void>((resolve) => setTimeout(resolve, FINALIZE_TIMEOUT)),
          waitForAbort(this.abortSignal),
        ]);
      }
    } catch (error) {
      if (this.abortSignal.aborted) return;
      if (error instanceof APIError) throw error;
      if (error instanceof GenAIAPIError) {
        const fields = { [ATTR_ERROR_TYPE]: errorName(error), [ATTR_LK_ERROR]: String(error) };
        this.#logger[isSessionDurationClose(error) ? 'debug' : 'warn'](
          fields,
          'Gemini STT request failed',
        );
        throw new APIStatusError({
          message: `Gemini STT request failed (${errorName(error)})`,
          options: { statusCode: Number(error.status) || -1, body: null },
        });
      }
      this.#logger[isSessionDurationClose(error) ? 'debug' : 'warn'](
        { [ATTR_ERROR_TYPE]: errorName(error), [ATTR_LK_ERROR]: String(error) },
        'Gemini STT connection failed',
      );
      throw new APIConnectionError({
        message: `Gemini STT connection failed (${errorName(error)})`,
      });
    } finally {
      acceptSession = false;
      attemptAbort.abort();
      await sendTask?.catch(() => {});
      this.#stopSpeaking(state);
      this.#reportUsage();
      await session?.close();
    }
  }

  #connectConfig(): types.LiveConnectConfig {
    return {
      responseModalities: [Modality.TEXT],
      inputAudioTranscription: {
        languageCodes: resolvedLanguageCodes(this.#opts),
        customVocabulary: this.#opts.customVocabulary?.length
          ? this.#opts.customVocabulary
          : undefined,
        mode:
          this.#opts.mode === 'smart'
            ? AudioTranscriptionConfigMode.SMART
            : this.#opts.mode === 'verbatim'
              ? AudioTranscriptionConfigMode.VERBATIM
              : undefined,
      },
    };
  }

  async #sendLoop(session: types.Session, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      let result: IteratorResult<AudioFrame | typeof SpeechStream.FLUSH_SENTINEL>;
      try {
        result = await this.input.next({ signal });
      } catch (error) {
        if (signal.aborted) return;
        throw error;
      }
      if (result.done) break;
      const data = result.value;
      if (data === SpeechStream.FLUSH_SENTINEL) continue;
      const bytes = Buffer.from(data.data.buffer, data.data.byteOffset, data.data.byteLength);
      if (!bytes.byteLength) continue;
      session.sendRealtimeInput({
        audio: {
          data: bytes.toString('base64'),
          mimeType: `audio/pcm;rate=${this.#opts.sampleRate}`,
        },
      });
      this.#unreportedAudio += data.samplesPerChannel / data.sampleRate;
      if (this.#unreportedAudio >= MAX_UNREPORTED_AUDIO_IN_S) this.#reportUsage();
    }
    if (signal.aborted) return;
    try {
      session.sendRealtimeInput({ audioStreamEnd: true });
    } catch {
      // The receive side may have already closed the session.
    }
  }

  #newTranscriptState(): TranscriptState {
    const defaultLanguage = this.#opts.language ?? normalizeLanguage('en-US');
    return {
      defaultLanguage,
      language: defaultLanguage,
      pendingInterim: '',
      document: '',
      speaking: false,
      explicitActivity: false,
      speechHasFinal: false,
      awaitingLateFinal: false,
    };
  }

  #processMessage(message: types.LiveServerMessage, state: TranscriptState): void {
    const voiceActivity = message.voiceActivity;
    const voiceActivityType = voiceActivity?.voiceActivityType;
    const voiceActivityOffset = parseOffset(voiceActivity?.audioOffset);

    if (voiceActivityType === VoiceActivityType.ACTIVITY_START) {
      this.markProviderProgress();
      state.awaitingLateFinal = false;
      this.#startSpeaking(state, voiceActivityOffset, true);
    }

    const serverContent = message.serverContent;
    const smart = this.#opts.mode === 'smart';
    let turnCompleted = false;
    if (serverContent) {
      const interim = serverContent.interimInputTranscription;
      if (interim) {
        this.markProviderProgress();
        if (interim.languageCode) state.language = normalizeLanguage(interim.languageCode);
        const text = interim.text?.trim();
        if (text) {
          state.pendingInterim = text;
          if (!state.awaitingLateFinal) this.#startSpeaking(state);
          this.#send(stt.SpeechEventType.INTERIM_TRANSCRIPT, text, state.language);
        }
      }

      const transcription = serverContent.inputTranscription;
      if (transcription) {
        this.markProviderProgress();
        if (transcription.languageCode)
          state.language = normalizeLanguage(transcription.languageCode);
        let text = transcription.text?.trim() ?? '';
        let metadata: Record<string, unknown> | undefined;
        if (smart) {
          metadata = { document: text };
          const previous = state.document;
          state.document = text;
          text = smartTurnText(previous, text);
          state.pendingInterim = '';
          if (!text && state.document !== previous) {
            if (!state.awaitingLateFinal) this.#startSpeaking(state);
            this.#send(stt.SpeechEventType.INTERIM_TRANSCRIPT, '', state.language);
            this.#send(stt.SpeechEventType.FINAL_TRANSCRIPT, '', state.language, metadata);
            state.speechHasFinal = true;
            state.awaitingLateFinal = false;
            if (!state.explicitActivity && voiceActivityType !== VoiceActivityType.ACTIVITY_END) {
              this.#stopSpeaking(state);
            }
            state.language = state.defaultLanguage;
          } else if (!text) {
            this.#send(stt.SpeechEventType.INTERIM_TRANSCRIPT, '', state.language);
            state.speechHasFinal = true;
            state.awaitingLateFinal = false;
            if (!state.explicitActivity && voiceActivityType !== VoiceActivityType.ACTIVITY_END) {
              this.#stopSpeaking(state);
            }
          }
        }
        if (text) {
          state.pendingInterim = '';
          if (!state.awaitingLateFinal) this.#startSpeaking(state);
          this.#send(stt.SpeechEventType.FINAL_TRANSCRIPT, text, state.language, metadata);
          state.speechHasFinal = true;
          state.awaitingLateFinal = false;
          if (!state.explicitActivity && voiceActivityType !== VoiceActivityType.ACTIVITY_END) {
            this.#stopSpeaking(state);
          }
          state.language = state.defaultLanguage;
        }
      }

      if (serverContent.generationComplete || serverContent.turnComplete) {
        turnCompleted = true;
        this.markProviderProgress();
        if (state.pendingInterim && !smart) {
          if (!state.awaitingLateFinal) this.#startSpeaking(state);
          this.#send(stt.SpeechEventType.FINAL_TRANSCRIPT, state.pendingInterim, state.language);
          state.speechHasFinal = true;
          state.awaitingLateFinal = false;
        } else if (state.pendingInterim) {
          this.#send(stt.SpeechEventType.INTERIM_TRANSCRIPT, '', state.language);
        }
        state.pendingInterim = '';
        state.language = state.defaultLanguage;
      }
    }

    if (voiceActivityType === VoiceActivityType.ACTIVITY_END) {
      this.markProviderProgress();
      const wasSpeaking = state.speaking;
      const hadFinal = state.speechHasFinal;
      this.#stopSpeaking(state, voiceActivityOffset);
      if (wasSpeaking && !hadFinal) state.awaitingLateFinal = true;
    }

    if (turnCompleted && !state.explicitActivity) this.#stopSpeaking(state);
  }

  #startSpeaking(state: TranscriptState, audioOffset?: number, explicit = false): void {
    if (explicit) state.explicitActivity = true;
    if (state.speaking) return;
    state.speaking = true;
    state.speechHasFinal = false;
    const speechStartTime =
      audioOffset !== undefined && audioOffset >= 0 && this.#inputStartedAt !== undefined
        ? this.#inputStartedAt + (this.startTimeOffset + audioOffset) * 1000
        : undefined;
    this.#put({ type: stt.SpeechEventType.START_OF_SPEECH, speechStartTime });
  }

  #stopSpeaking(state: TranscriptState, audioOffset?: number): void {
    state.explicitActivity = false;
    if (!state.speaking) return;
    state.speaking = false;
    state.speechHasFinal = false;
    const endTime = audioOffset !== undefined && audioOffset > 0 ? audioOffset : 0;
    this.#put({
      type: stt.SpeechEventType.END_OF_SPEECH,
      alternatives:
        endTime > 0
          ? [
              {
                language: '' as LanguageCode,
                text: '',
                confidence: 1,
                startTime: 0,
                endTime: endTime + this.startTimeOffset,
              },
            ]
          : undefined,
    });
  }

  #send(
    type: stt.SpeechEventType,
    text: string,
    language: LanguageCode,
    metadata?: Record<string, unknown>,
  ): void {
    this.#put({
      type,
      alternatives: [{ language, text, confidence: 1, startTime: 0, endTime: 0, metadata }],
    });
    if (type === stt.SpeechEventType.FINAL_TRANSCRIPT) this.#reportUsage();
  }

  #reportUsage(): void {
    if (this.#unreportedAudio <= 0) return;
    this.#put({
      type: stt.SpeechEventType.RECOGNITION_USAGE,
      recognitionUsage: { audioDuration: this.#unreportedAudio },
    });
    this.#unreportedAudio = 0;
  }

  #put(event: stt.SpeechEvent): void {
    if (!this.queue.closed) this.queue.put(event);
  }
}

function providerStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const status =
    (error as { status?: unknown; statusCode?: unknown }).status ??
    (error as { statusCode?: unknown }).statusCode;
  const numeric = Number(status);
  return Number.isInteger(numeric) && numeric > 0 ? numeric : undefined;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

export { isSessionDurationClose as _isSessionDurationClose, smartTurnText as _smartTurnText };
