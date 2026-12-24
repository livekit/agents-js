// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  type APIConnectOptions,
  APIConnectionError,
  APIError,
  APIStatusError,
  APITimeoutError,
  type AudioBuffer,
  AudioByteStream,
  DEFAULT_API_CONNECT_OPTIONS,
  Future,
  Task,
  type VAD,
  calculateAudioDurationSeconds,
  createTimedString,
  delay,
  getBaseLanguage,
  intervalForRetry,
  log,
  mergeFrames,
  normalizeLanguage,
  stt,
  telemetry,
  waitForAbort,
} from '@livekit/agents';
import { AudioFrame } from '@livekit/rtc-node';
import { type RawData, WebSocket } from 'ws';
import { TurnDetection, resolveCommitStrategy } from './_turn_detection.js';
import { PeriodicCollector } from './_utils.js';
import type { STTRealtimeSampleRates } from './models.js';

const { ATTR_LK_ERROR } = telemetry.traceTypes;

const API_BASE_URL_V1 = 'https://api.elevenlabs.io/v1';
const AUTHORIZATION_HEADER = 'xi-api-key';

/**
 * How often the realtime socket must answer a ping. Nothing else notices a socket that dies without
 * closing, and the stream would stay deaf for the rest of the call.
 */
const LIVENESS_PING_INTERVAL_MS = 2000;

/**
 * Most audio held for replay. Audio stays until a committed transcript acknowledges it, since a
 * dead socket loses everything it had not committed however long ago it was sent and frames can
 * arrive faster than realtime. Past this the oldest audio is dropped to bound memory, and a
 * redial can no longer recover it.
 */
const REPLAY_MAX_SECONDS = 60;

/** Mono audio sent since the last committed transcript, or the commit that followed it. */
interface ReplayChunk {
  data: Int16Array;
  commit: boolean;
  seconds: number;
  /** Stream position where the chunk ends, in seconds. */
  at: number;
}

export interface VADOptions {
  vadSilenceThresholdSecs?: number | null;
  vadThreshold?: number | null;
  minSpeechDurationMs?: number | null;
  minSilenceDurationMs?: number | null;
}

export type ElevenLabsSTTModels =
  | 'scribe_v1'
  | 'scribe_v2'
  | 'scribe_v2_realtime'
  | 'scribe_v3'
  | 'scribe_v3_live';

/**
 * How a realtime session commits transcript segments.
 *
 * - `manual`: the client commits on `flush()`.
 * - `vad`: the provider commits after server-side VAD detects silence.
 * - `turn_prediction`: the provider commits when its turn model predicts the user is done.
 *   Only supported by `scribe_v3_live`.
 */
export type CommitStrategy = 'manual' | 'vad' | 'turn_prediction';

const REALTIME_MODELS = new Set(['scribe_v2_realtime', 'scribe_v3_live']);
const sttVads = new WeakMap<STT, VAD>();
const streamReconnectors = new WeakMap<SpeechStream, () => void>();

export interface STTHTTPSession {
  fetch?: typeof fetch;
  wsConnect?: (
    url: string,
    options: { headers: Record<string, string>; signal?: AbortSignal; timeoutMs?: number },
  ) => WebSocket | Promise<WebSocket>;
}

export interface STTOptions {
  apiKey?: string;
  baseURL?: string;
  languageCode?: string;
  tagAudioEvents?: boolean;
  useRealtime?: boolean;
  sampleRate?: STTRealtimeSampleRates;
  /**
   * Duration of each outgoing realtime audio chunk in milliseconds. Must be a positive integer.
   * Defaults to 50. Larger chunks reduce message frequency but increase buffering latency.
   * Flushes send any shorter remaining chunk before committing. Only used for realtime models.
   */
  audioChunkDuration?: number;
  serverVad?: VADOptions | null;
  /**
   * Realtime commit strategy. Defaults to `vad` when `serverVad` is set and `manual` otherwise.
   * `turn_prediction` requires `scribe_v3_live`. Changing it with `updateOptions()` reconnects
   * open streams.
   */
  commitStrategy?: CommitStrategy;
  /** Optional local VAD that guards Scribe v3 Live forced commits and uncommitted partial turns. */
  vad?: VAD;
  includeTimestamps?: boolean;
  httpSession?: STTHTTPSession;
  model?: ElevenLabsSTTModels | string;
  /** @deprecated Use `model` instead. */
  modelId?: ElevenLabsSTTModels | string;
  /**
   * Keywords or phrases to bias transcription towards. Scribe v2 batch accepts up to 1000
   * keyterms of at most 50 characters each; realtime accepts up to 50 keyterms of at most 20
   * characters each. Usage incurs additional costs.
   */
  keyterms?: string[];
  /**
   * Language codes to constrain speech prediction to in addition to `languageCode`. Useful for
   * bilingual applications where audio switches between a primary and a limited set of secondary
   * languages. Only supported for realtime models. When omitted, the model predicts from its full
   * set of supported languages.
   */
  secondaryLanguages?: string[];
  /**
   * Whether committed transcripts report the detected language. Defaults to true when no
   * `languageCode` is set and false otherwise. Only supported for realtime models.
   */
  includeLanguageDetection?: boolean;
  noVerbatim?: boolean;
  enableLogging?: boolean;
  /** How often the realtime socket must answer a ping before it is terminated and redialed, in ms. */
  livenessPingIntervalMs?: number;
}

interface ResolvedSTTOptions {
  modelId: ElevenLabsSTTModels | string;
  apiKey: string;
  baseURL: string;
  languageCode?: string;
  tagAudioEvents: boolean;
  includeTimestamps: boolean;
  sampleRate: STTRealtimeSampleRates;
  audioChunkDuration: number;
  serverVad?: VADOptions | null;
  commitStrategy?: CommitStrategy;
  keyterms?: string[];
  secondaryLanguages?: string[];
  includeLanguageDetection?: boolean;
  noVerbatim: boolean;
  enableLogging: boolean;
  livenessPingIntervalMs: number;
}

export interface STTRecognizeOptions {
  language?: string;
  connOptions?: APIConnectOptions;
  abortSignal?: AbortSignal;
}

interface ElevenLabsWord {
  text?: string;
  start?: number;
  end?: number;
  speaker_id?: string | null;
  type?: string;
  logprob?: number;
}

interface ElevenLabsBatchResponse {
  text?: string;
  language_code?: string;
  words?: ElevenLabsWord[];
  detail?: string;
}

interface ElevenLabsStreamEvent {
  message_type?: string;
  text?: string;
  words?: ElevenLabsWord[];
  language_code?: string;
  session_id?: string;
  message?: string;
  details?: string;
  turn_probability?: number;
}

function isAbortSignal(value: unknown): value is AbortSignal {
  return (
    typeof value === 'object' && value !== null && 'aborted' in value && 'addEventListener' in value
  );
}

function createWav(frame: AudioFrame): Buffer {
  const bitsPerSample = 16;
  const byteRate = (frame.sampleRate * frame.channels * bitsPerSample) / 8;
  const blockAlign = (frame.channels * bitsPerSample) / 8;

  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + frame.data.byteLength, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(frame.channels, 22);
  header.writeUInt32LE(frame.sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(frame.data.byteLength, 40);

  const pcm = Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength);
  return Buffer.concat([header, pcm]);
}

function toRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

function asWords(value: unknown): ElevenLabsWord[] {
  if (!Array.isArray(value)) return [];
  return value.map((word) => {
    const record = toRecord(word);
    return {
      text: asString(record.text),
      start: asNumber(record.start),
      end: asNumber(record.end),
      speaker_id: asString(record.speaker_id) ?? null,
      type: asString(record.type),
      logprob: asNumber(record.logprob),
    };
  });
}

function speechConfidence(words?: ElevenLabsWord[]): number {
  if (!words) return 0;

  const logprobs = words.flatMap((word) =>
    word.type === 'word' && word.logprob !== undefined ? [word.logprob] : [],
  );
  if (logprobs.length === 0) return 0;

  return Math.min(
    1,
    Math.max(0, Math.exp(logprobs.reduce((sum, value) => sum + value, 0) / logprobs.length)),
  );
}

function parseBatchResponse(value: unknown): ElevenLabsBatchResponse {
  const record = toRecord(value);
  return {
    text: asString(record.text),
    language_code: asString(record.language_code),
    words: asWords(record.words),
    detail: asString(record.detail),
  };
}

function parseStreamEvent(value: unknown): ElevenLabsStreamEvent {
  const record = toRecord(value);
  return {
    message_type: asString(record.message_type),
    text: asString(record.text),
    words: asWords(record.words),
    language_code: asString(record.language_code),
    session_id: asString(record.session_id),
    message: asString(record.message),
    details: asString(record.details),
    turn_probability: asNumber(record.turn_probability),
  };
}

function validateCommitStrategy(model: string, strategy?: CommitStrategy): void {
  if (strategy === 'turn_prediction' && model !== 'scribe_v3_live') {
    throw new Error('turn_prediction is only supported for scribe_v3_live');
  }
}

function warnMissingTurnPredictionVad(
  model: string,
  strategy: CommitStrategy | undefined,
  vad?: VAD,
) {
  if (model === 'scribe_v3_live' && strategy === 'turn_prediction' && !vad) {
    log().warn(
      "scribe_v3_live with turn_prediction can force-commit transcription segments after approximately 36 seconds of audio, ending the user's turn while they are still speaking. Pass a local VAD to elevenlabs.STT({ vad: ... }) to enable the forced-commit guard",
    );
  }
}

export class STT extends stt.STT {
  #opts: ResolvedSTTOptions;
  #session: STTHTTPSession;
  #vad?: VAD;
  #streams = new Set<WeakRef<SpeechStream>>();
  #logger = log();

  label = 'elevenlabs.STT';

  constructor(opts: STTOptions = {}) {
    const audioChunkDuration = opts.audioChunkDuration === undefined ? 50 : opts.audioChunkDuration;
    if (!Number.isInteger(audioChunkDuration) || audioChunkDuration <= 0) {
      throw new Error('audioChunkDuration must be a positive integer');
    }

    let model = opts.model;
    if (opts.modelId !== undefined) {
      if (model !== undefined) {
        log().warn('both `model` and `modelId` parameters are provided. `modelId` will be ignored');
      } else {
        log().warn('`modelId` parameter is deprecated, use `model` instead');
        model = opts.modelId;
      }
    }
    if (opts.useRealtime !== undefined) {
      if (model !== undefined) {
        log().warn(
          'both `useRealtime` and `model` parameters are provided. `useRealtime` will be ignored',
        );
      } else {
        log().warn(
          '`useRealtime` parameter is deprecated. Specify a realtime model to enable streaming. Defaulting model to one based on useRealtime parameter',
        );
        model = opts.useRealtime ? 'scribe_v2_realtime' : 'scribe_v1';
      }
    }
    const modelId = model ?? 'scribe_v1';
    const useRealtime = REALTIME_MODELS.has(modelId);
    validateCommitStrategy(modelId, opts.commitStrategy);
    warnMissingTurnPredictionVad(modelId, opts.commitStrategy, opts.vad);

    if (!useRealtime && opts.serverVad !== undefined) {
      log().warn('server-side VAD is only supported for realtime models');
    }

    let secondaryLanguages = opts.secondaryLanguages;
    if (!useRealtime && secondaryLanguages !== undefined) {
      log().warn('`secondaryLanguages` is only supported for realtime models and will be ignored');
      secondaryLanguages = undefined;
    }

    let includeLanguageDetection = opts.includeLanguageDetection;
    if (!useRealtime && includeLanguageDetection !== undefined) {
      log().warn(
        '`includeLanguageDetection` is only supported for realtime models and will be ignored',
      );
      includeLanguageDetection = undefined;
    }

    const includeTimestamps = opts.includeTimestamps ?? false;
    const resolvedOptions: ResolvedSTTOptions = {
      apiKey: '',
      baseURL: opts.baseURL ?? API_BASE_URL_V1,
      languageCode: opts.languageCode ? normalizeLanguage(opts.languageCode) : undefined,
      tagAudioEvents: opts.tagAudioEvents ?? true,
      sampleRate: opts.sampleRate ?? 16000,
      audioChunkDuration,
      serverVad: opts.serverVad,
      commitStrategy: opts.commitStrategy,
      includeTimestamps,
      modelId,
      keyterms: opts.keyterms,
      secondaryLanguages: secondaryLanguages?.map(normalizeLanguage),
      includeLanguageDetection,
      noVerbatim: opts.noVerbatim ?? false,
      enableLogging: opts.enableLogging ?? true,
      livenessPingIntervalMs: opts.livenessPingIntervalMs ?? LIVENESS_PING_INTERVAL_MS,
    };
    super({
      streaming: useRealtime,
      interimResults: true,
      alignedTranscript: includeTimestamps && useRealtime ? 'word' : false,
      manualFlush: useRealtime && resolveCommitStrategy(resolvedOptions) === 'manual',
    });

    const apiKey = opts.apiKey ?? process.env.ELEVEN_API_KEY;
    if (!apiKey) {
      throw new Error(
        'ElevenLabs API key is required, either as argument or set ELEVEN_API_KEY environmental variable',
      );
    }

    resolvedOptions.apiKey = apiKey;
    this.#opts = resolvedOptions;
    this.#session = opts.httpSession ?? {};
    this.#vad = opts.vad;
    if (opts.vad) sttVads.set(this, opts.vad);
  }

  get model(): string {
    return this.#opts.modelId;
  }

  get provider(): string {
    return 'ElevenLabs';
  }

  async recognize(buffer: AudioBuffer, abortSignal?: AbortSignal): Promise<stt.SpeechEvent>;
  async recognize(buffer: AudioBuffer, options?: STTRecognizeOptions): Promise<stt.SpeechEvent>;
  async recognize(
    buffer: AudioBuffer,
    optionsOrAbortSignal?: AbortSignal | STTRecognizeOptions,
  ): Promise<stt.SpeechEvent> {
    const options = isAbortSignal(optionsOrAbortSignal)
      ? { abortSignal: optionsOrAbortSignal }
      : optionsOrAbortSignal ?? {};
    const connOptions = options.connOptions ?? DEFAULT_API_CONNECT_OPTIONS;

    for (let i = 0; i < connOptions.maxRetry + 1; i++) {
      try {
        const startTime = process.hrtime.bigint();
        const event = await this.#recognizeImpl(buffer, options.language, options.abortSignal);
        const durationMs = Number((process.hrtime.bigint() - startTime) / BigInt(1000000));
        this.emit('metrics_collected', {
          type: 'stt_metrics',
          requestId: event.requestId ?? '',
          timestamp: Date.now(),
          durationMs,
          label: this.label,
          audioDurationMs: Math.round(calculateAudioDurationSeconds(buffer) * 1000),
          streamed: false,
          metadata: {
            modelProvider: this.provider,
            modelName: this.model,
          },
        });
        return event;
      } catch (error) {
        if (error instanceof APIError) {
          const retryInterval = intervalForRetry(connOptions, i);

          if (connOptions.maxRetry === 0 || !error.retryable) {
            this.#emitError(error, false);
            throw error;
          } else if (i === connOptions.maxRetry) {
            this.#emitError(error, false);
            throw new APIConnectionError({
              message: `failed to recognize speech after ${connOptions.maxRetry + 1} attempts`,
              options: { retryable: false },
            });
          } else {
            this.#logger.warn(
              { stt: this.label, attempt: i + 1, retryIntervalMs: retryInterval, error },
              'failed to recognize speech; retrying',
            );
          }

          if (retryInterval > 0) {
            await delay(retryInterval);
          }
        } else {
          throw error;
        }
      }
    }

    throw new APIConnectionError({ message: 'failed to recognize speech' });
  }

  protected async _recognize(
    buffer: AudioBuffer,
    abortSignal?: AbortSignal,
  ): Promise<stt.SpeechEvent> {
    return this.#recognizeImpl(buffer, undefined, abortSignal);
  }

  #emitError(error: Error, recoverable: boolean): void {
    this.emit('error', {
      type: 'stt_error',
      timestamp: Date.now(),
      label: this.label,
      error,
      recoverable,
    });
  }

  async #recognizeImpl(
    buffer: AudioBuffer,
    language?: string,
    abortSignal?: AbortSignal,
  ): Promise<stt.SpeechEvent> {
    const languageCode =
      language !== undefined ? normalizeLanguage(language) : this.#opts.languageCode;

    const wavBytes = createWav(mergeFrames(buffer));
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(wavBytes)], { type: 'audio/x-wav' }), 'audio.wav');
    form.append('model_id', this.#opts.modelId);
    form.append('tag_audio_events', String(this.#opts.tagAudioEvents));
    if (languageCode) {
      form.append('language_code', languageCode);
    }
    if (this.#opts.keyterms !== undefined) {
      for (const keyterm of this.#opts.keyterms) {
        form.append('keyterms', keyterm);
      }
    }
    if (this.#opts.noVerbatim) {
      form.append('no_verbatim', 'true');
    }

    try {
      const fetchFn = this.#session.fetch ?? fetch;
      const response = await fetchFn(
        `${this.#opts.baseURL}/speech-to-text?enable_logging=${String(this.#opts.enableLogging).toLowerCase()}`,
        {
          method: 'POST',
          headers: { [AUTHORIZATION_HEADER]: this.#opts.apiKey },
          body: form,
          signal: abortSignal ?? null,
        },
      );
      if (response.status !== 200) {
        const text = await response.text();
        let body: object | string | number | boolean | null = text;
        try {
          body = JSON.parse(text);
        } catch {
          // Error responses may be empty or not JSON.
        }
        const detail =
          typeof body === 'object' && body !== null && 'detail' in body ? body.detail : undefined;
        const message =
          typeof detail === 'object' && detail !== null && 'message' in detail
            ? detail.message
            : detail;
        throw new APIStatusError({
          message: String(message || text || 'Unknown ElevenLabs error'),
          options: { statusCode: response.status, requestId: null, body },
        });
      }
      const responseJson = parseBatchResponse(await response.json());

      const words = responseJson.words ?? [];
      const speakerId = words.length > 0 ? words[0]?.speaker_id ?? null : null;
      const startTime = words.length > 0 ? Math.min(...words.map((word) => word.start ?? 0)) : 0;
      const endTime = words.length > 0 ? Math.max(...words.map((word) => word.end ?? 0)) : 0;
      const normalizedLanguage = normalizeLanguage(
        responseJson.language_code ?? languageCode ?? '',
      );

      return this.#transcriptionToSpeechEvent(
        normalizedLanguage,
        responseJson.text ?? '',
        startTime,
        endTime,
        speakerId,
        words.length > 0 ? words : undefined,
      );
    } catch (error) {
      if (error instanceof APITimeoutError || error instanceof APIConnectionError) {
        throw error;
      }
      if (error instanceof APIStatusError) {
        throw error;
      }
      if (error instanceof Error && error.name === 'AbortError') {
        throw new APITimeoutError({});
      }
      throw new APIConnectionError({});
    }
  }

  #transcriptionToSpeechEvent(
    languageCode: string,
    text: string,
    startTime: number,
    endTime: number,
    speakerId: string | null,
    words?: ElevenLabsWord[],
  ): stt.SpeechEvent {
    return {
      type: stt.SpeechEventType.FINAL_TRANSCRIPT,
      alternatives: [
        {
          text,
          language: normalizeLanguage(languageCode),
          speakerId,
          startTime,
          endTime,
          confidence: speechConfidence(words),
          words: words?.map((word) =>
            createTimedString({
              text: word.text ?? '',
              startTime: word.start ?? 0,
              endTime: word.end ?? 0,
            }),
          ),
        },
      ],
    };
  }

  updateOptions(opts: {
    tagAudioEvents?: boolean;
    serverVad?: VADOptions | null;
    commitStrategy?: CommitStrategy;
    keyterms?: string[];
    secondaryLanguages?: string[];
    noVerbatim?: boolean;
  }): void {
    validateCommitStrategy(this.#opts.modelId, opts.commitStrategy);
    if (
      opts.commitStrategy !== undefined &&
      opts.commitStrategy !== resolveCommitStrategy(this.#opts)
    ) {
      warnMissingTurnPredictionVad(this.#opts.modelId, opts.commitStrategy, this.#vad);
    }
    if (opts.tagAudioEvents !== undefined) {
      this.#opts.tagAudioEvents = opts.tagAudioEvents;
    }

    if (opts.serverVad !== undefined) {
      this.#opts.serverVad = opts.serverVad;
    }
    if (opts.commitStrategy !== undefined) {
      this.#opts.commitStrategy = opts.commitStrategy;
    }
    if (opts.serverVad !== undefined || opts.commitStrategy !== undefined) {
      this.updateCapabilities({
        manualFlush: this.capabilities.streaming && resolveCommitStrategy(this.#opts) === 'manual',
      });
    }

    if (opts.keyterms !== undefined) {
      this.#opts.keyterms = opts.keyterms;
    }

    let secondaryLanguages = opts.secondaryLanguages;
    if (secondaryLanguages !== undefined) {
      if (REALTIME_MODELS.has(this.#opts.modelId)) {
        this.#opts.secondaryLanguages = secondaryLanguages.map(normalizeLanguage);
      } else {
        this.#logger.warn(
          '`secondaryLanguages` is only supported for realtime models and will be ignored',
        );
        secondaryLanguages = undefined;
      }
    }

    if (opts.noVerbatim !== undefined) {
      this.#opts.noVerbatim = opts.noVerbatim;
    }

    for (const ref of this.#streams) {
      const stream = ref.deref();
      if (stream) {
        stream.updateOptions({
          serverVad: opts.serverVad,
          noVerbatim: opts.noVerbatim,
          keyterms: opts.keyterms,
          secondaryLanguages: secondaryLanguages?.map(normalizeLanguage),
        });
        if (opts.commitStrategy !== undefined) streamReconnectors.get(stream)?.();
      } else {
        this.#streams.delete(ref);
      }
    }
  }

  stream(options?: { language?: string; connOptions?: APIConnectOptions }): SpeechStream {
    const stream = new SpeechStream(
      this,
      this.#opts,
      options?.connOptions ?? DEFAULT_API_CONNECT_OPTIONS,
      options?.language !== undefined
        ? normalizeLanguage(options.language)
        : this.#opts.languageCode,
      this.#session,
    );
    this.#streams.add(new WeakRef(stream));
    return stream;
  }
}

export class SpeechStream extends stt.SpeechStream {
  #opts: ResolvedSTTOptions;
  #language?: string;
  #session: STTHTTPSession;
  #sttInstance: STT;
  #reconnectEvent = new Future<void>();
  #speaking = false;
  #finalAlternatives: stt.SpeechData[] = [];
  #turnDetection: TurnDetection;
  #audioDurationCollector: PeriodicCollector<number>;
  /** What a socket that died silently swallowed, for the next one. */
  #replay: ReplayChunk[] = [];
  #replaySeconds = 0;
  /** Audio sent on the current connection, replay included: its provider timeline. */
  #connectionSeconds = 0;
  /**
   * Stream position where the audio sent so far ends. The base class advances `startTimeOffset` by
   * wall time on every retry, which runs behind this when audio arrives faster than realtime.
   */
  #audioEndInS = 0;
  /** Carries a partial chunk over to the next connection, so a redial drops none of the audio. */
  #audioByteStream: AudioByteStream;
  #droppedCommits = 0;
  #logger = log();

  label = 'elevenlabs.SpeechStream';

  constructor(
    sttInstance: STT,
    opts: ResolvedSTTOptions,
    connOptions: APIConnectOptions,
    language: string | undefined,
    httpSession: STTHTTPSession,
  ) {
    super(sttInstance, opts.sampleRate, connOptions);
    this.#opts = opts;
    this.#language = language;
    this.#session = httpSession;
    this.#sttInstance = sttInstance;
    this.#turnDetection = new TurnDetection({
      options: opts,
      vad: sttVads.get(sttInstance),
      onEndOfSpeech: () => this.#emitEndOfSpeech(),
    });
    streamReconnectors.set(this, () => {
      if (!this.#reconnectEvent.done) this.#reconnectEvent.resolve();
    });
    this.#audioDurationCollector = new PeriodicCollector(
      (duration) => this.#onAudioDurationReport(duration),
      { duration: 5.0 },
    );
    this.#audioByteStream = new AudioByteStream(
      opts.sampleRate,
      1,
      Math.floor((opts.sampleRate * opts.audioChunkDuration) / 1000),
    );
  }

  updateOptions(opts: {
    serverVad?: VADOptions | null;
    commitStrategy?: CommitStrategy;
    noVerbatim?: boolean;
    keyterms?: string[];
    secondaryLanguages?: string[];
  }): void {
    if (opts.commitStrategy !== undefined) {
      this.#sttInstance.updateOptions(opts);
      return;
    }
    if (opts.serverVad !== undefined) {
      this.#opts.serverVad = opts.serverVad;
      if (!this.#reconnectEvent.done) {
        this.#reconnectEvent.resolve();
      }
    }
    if (opts.noVerbatim !== undefined) {
      this.#opts.noVerbatim = opts.noVerbatim;
      if (!this.#reconnectEvent.done) {
        this.#reconnectEvent.resolve();
      }
    }
    if (opts.keyterms !== undefined) {
      this.#opts.keyterms = opts.keyterms;
      if (!this.#reconnectEvent.done) {
        this.#reconnectEvent.resolve();
      }
    }
    if (opts.secondaryLanguages !== undefined) {
      this.#opts.secondaryLanguages = opts.secondaryLanguages.map(normalizeLanguage);
      if (!this.#reconnectEvent.done) {
        this.#reconnectEvent.resolve();
      }
    }
  }

  #remember(data: Int16Array, commit: boolean): void {
    const seconds = data.length / this.#opts.sampleRate;
    this.#connectionSeconds += seconds;
    this.#audioEndInS = this.startTimeOffset + this.#connectionSeconds;
    this.#replay.push({ data, commit, seconds, at: this.#audioEndInS });
    this.#replaySeconds += seconds;
    while (this.#replay.length > 1 && this.#replaySeconds > REPLAY_MAX_SECONDS) {
      const dropped = this.#replay.shift()!;
      this.#replaySeconds -= dropped.seconds;
      if (dropped.commit) this.#droppedCommits++;
    }
  }

  /**
   * A committed transcript answers the oldest commit still pending, so only the chunks up to it are
   * done; later ones were sent after it and are still owed. Server VAD and turn prediction commit at
   * a point the client cannot see, so without a pending commit the chunks that end at or before the
   * transcript's last word are done, and the chunk that straddles it keeps only the audio after that
   * word, or everything sent so far is done when the transcript carries no word timestamps.
   */
  #forgetCommitted(answeredUntilInS?: number): void {
    if (this.#droppedCommits > 0) {
      this.#droppedCommits--;
      return;
    }
    const commitIndex = this.#replay.findIndex((chunk) => chunk.commit);
    if (commitIndex !== -1) {
      this.#replay.splice(0, commitIndex + 1);
    } else if (answeredUntilInS === undefined) {
      this.#replay.length = 0;
    } else {
      while (this.#replay[0] && this.#replay[0].at <= answeredUntilInS) this.#replay.shift();
      this.#trimAnswered(answeredUntilInS);
    }
    this.#replaySeconds = this.#replay.reduce((total, chunk) => total + chunk.seconds, 0);
  }

  /** Removes the audio before the last answered word from the first replay chunk. */
  #trimAnswered(answeredUntilInS: number): void {
    const chunk = this.#replay[0];
    if (!chunk) return;
    const answeredSamples = Math.round(
      (answeredUntilInS - (chunk.at - chunk.seconds)) * this.#opts.sampleRate,
    );
    if (answeredSamples <= 0) return;
    if (answeredSamples >= chunk.data.length) {
      this.#replay.shift();
      return;
    }
    chunk.data = chunk.data.slice(answeredSamples);
    chunk.seconds = chunk.data.length / this.#opts.sampleRate;
  }

  /**
   * Provider timestamps count from the first sample a connection receives, which is the oldest
   * replayed chunk. Without a replay, the first connection of a `run` continues from the later of
   * the audio already sent and the wall time the base class advanced the offset by, and a later one
   * from the audio already sent.
   */
  #startTimeline(firstConnection: boolean): void {
    const oldest = this.#replay[0];
    if (oldest) {
      this.startTimeOffset = Math.max(0, oldest.at - oldest.seconds);
    } else {
      this.startTimeOffset = firstConnection
        ? Math.max(this.startTimeOffset, this.#audioEndInS)
        : this.#audioEndInS;
    }
    this.#audioEndInS = Math.max(this.#audioEndInS, this.startTimeOffset);
    this.#connectionSeconds = 0;
    this.#droppedCommits = 0;
  }

  /** Sends what no committed transcript answered, before any new audio. */
  async #sendReplay(ws: WebSocket, minCommitSamples: number): Promise<void> {
    let samplesSinceCommit = 0;
    // Turn detection starts over on each connection and measures the audio this one receives.
    for (const chunk of this.#replay) {
      samplesSinceCommit += chunk.data.length;
      if (chunk.data.length > 0) {
        await this.#turnDetection.pushFrame(
          new AudioFrame(chunk.data, this.#opts.sampleRate, 1, chunk.data.length),
        );
      }
      if (!chunk.commit) continue;
      // Trimming can leave a commit with too little audio before it, and Scribe closes the session
      // on that, again on every redial: leave the commit out.
      if (samplesSinceCommit < minCommitSamples) {
        chunk.commit = false;
      } else {
        samplesSinceCommit = 0;
        this.#turnDetection.onCommitRequested();
      }
    }

    // No await from here on: an answer to one chunk edits the list this loop reads.
    for (const chunk of this.#replay) {
      this.#connectionSeconds += chunk.seconds;
      if (chunk.commit || chunk.data.length > 0) this.#sendAudio(ws, chunk.data, chunk.commit);
    }
  }

  #sendAudio(ws: WebSocket, data: Int16Array, commit: boolean): void {
    ws.send(
      JSON.stringify({
        message_type: 'input_audio_chunk',
        audio_base_64: Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString(
          'base64',
        ),
        commit,
        sample_rate: this.#opts.sampleRate,
      }),
    );
  }

  #onAudioDurationReport(duration: number): void {
    this.queue.put({
      type: stt.SpeechEventType.RECOGNITION_USAGE,
      recognitionUsage: { audioDuration: duration },
    });
  }

  get #languageDetection(): boolean {
    return this.#opts.includeLanguageDetection ?? !this.#language;
  }

  get #finalMessageType(): string {
    return this.#opts.includeTimestamps || this.#languageDetection
      ? 'committed_transcript_with_timestamps'
      : 'committed_transcript';
  }

  protected async run(): Promise<void> {
    // The base class adds the wall time of this whole call to the offset when it retries, so the
    // offset must leave `run` as it came in however many sockets it dialed: reconnects inside it
    // move the offset for their own transcripts only.
    const entryOffset = this.startTimeOffset;
    try {
      await this.#runConnections();
    } finally {
      this.startTimeOffset = entryOffset;
    }
  }

  async #runConnections(): Promise<void> {
    let firstConnection = true;
    while (!this.closed && !this.input.closed) {
      let ws: WebSocket | null = null;
      let closingWs = false;
      let liveness: ReturnType<typeof setInterval> | undefined;
      let detachRecvListeners = () => {};
      const sessionController = new AbortController();
      const tasks: Task<void>[] = [];

      try {
        // A replacement socket cannot deliver the previous connection's pending final.
        this.#emitEndOfSpeech();
        ws = await this.#connectWs();
        await this.#turnDetection.start();
        this.#startTimeline(firstConnection);
        firstConnection = false;

        const socket = ws;
        let awaitingPong = false;
        socket.on('pong', () => {
          awaitingPong = false;
        });
        liveness = setInterval(() => {
          if (socket.readyState !== WebSocket.OPEN) return;
          if (awaitingPong) {
            this.#logger.warn(
              'ElevenLabs STT WebSocket stopped answering pings; terminating and redialing',
            );
            socket.terminate();
            return;
          }
          awaitingPong = true;
          socket.ping();
        }, this.#opts.livenessPingIntervalMs);

        const keepaliveTask = Task.from(async (controller) => {
          while (!controller.signal.aborted) {
            await Promise.race([delay(10000), waitForAbort(controller.signal)]);
            if (controller.signal.aborted || ws?.readyState !== WebSocket.OPEN) return;
            ws.send(
              JSON.stringify({
                message_type: 'input_audio_chunk',
                audio_base_64: '',
                commit: false,
                sample_rate: this.#opts.sampleRate,
              }),
            );
          }
        }, sessionController);

        const sendTask = Task.from(async (controller) => {
          // Scribe closes the session on a commit with less than 300ms of audio since the
          // previous commit or the connect
          const minCommitSamples = (this.#opts.sampleRate * 3) / 10;
          let uncommittedSamples = 0;
          let hasEnded = false;

          try {
            await this.#sendReplay(socket, minCommitSamples);
            while (!this.closed) {
              let result: IteratorResult<AudioFrame | typeof SpeechStream.FLUSH_SENTINEL>;
              try {
                // Cancel the read on teardown so a replacement sender receives the next input.
                result = await this.input.next({ signal: controller.signal });
              } catch (error) {
                if (controller.signal.aborted) return;
                if (error instanceof APIError) throw error;
                throw new APIConnectionError({
                  message: `ElevenLabs STT input failed (${error instanceof Error ? error.name : typeof error})`,
                });
              }
              if (result.done) break;

              const data = result.value;
              let frames: AudioFrame[];
              if (data === SpeechStream.FLUSH_SENTINEL) {
                frames = this.#audioByteStream.flush();
                const missing = minCommitSamples - uncommittedSamples;
                if (missing > 0) {
                  frames.push(AudioFrame.create(this.#opts.sampleRate, 1, missing));
                }
                hasEnded = true;
              } else {
                uncommittedSamples += data.samplesPerChannel;
                frames = this.#audioByteStream.write(data.data);
              }

              for (const frame of frames) {
                await this.#turnDetection.pushFrame(frame);
                this.#audioDurationCollector.push(frame.samplesPerChannel / frame.sampleRate);
                this.#remember(frame.data, false);
                this.#sendAudio(socket, frame.data, false);
              }

              if (hasEnded) {
                this.#audioDurationCollector.flush();
                this.#turnDetection.onCommitRequested();
                this.#remember(new Int16Array(0), true);
                this.#sendAudio(socket, new Int16Array(0), true);
                uncommittedSamples = 0;
                hasEnded = false;
              }
            }
            await this.#turnDetection.endInput();
          } finally {
            closingWs = true;
          }
        }, sessionController);

        const recvTask = Task.from(async (controller) => {
          const receiveMessages = new Promise<void>((resolve, reject) => {
            const onMessage = (msg: RawData, isBinary: boolean) => {
              if (isBinary) {
                this.#logger.warn('unexpected ElevenLabs STT binary message');
                return;
              }
              try {
                const parsed = parseStreamEvent(JSON.parse(msg.toString()));
                this.#processStreamEvent(parsed);
                if (
                  parsed.message_type === 'partial_transcript' ||
                  parsed.message_type === 'committed_transcript' ||
                  parsed.message_type === 'committed_transcript_with_timestamps'
                ) {
                  this.markProviderProgress();
                }
              } catch (error) {
                if (error instanceof APIError) {
                  reject(error);
                } else {
                  this.#logger.error({ error }, 'failed to process ElevenLabs STT message');
                }
              }
            };
            const onClose = (code: number, reason: Buffer) => {
              sessionController.abort();
              if (closingWs || this.closed) {
                resolve();
                return;
              }
              reject(
                new APIStatusError({
                  message: 'ElevenLabs STT connection closed unexpectedly',
                  options: {
                    statusCode: code || -1,
                    body: { reason: reason.toString() },
                  },
                }),
              );
            };
            const onError = (error: Error) => {
              sessionController.abort();
              reject(new APIConnectionError({ message: error.message }));
            };
            const detach = () => {
              ws?.off('message', onMessage);
              ws?.off('close', onClose);
              ws?.off('error', onError);
            };
            detachRecvListeners = detach;
            ws?.on('message', onMessage);
            ws?.once('close', onClose);
            ws?.once('error', onError);
          });

          try {
            await Promise.race([receiveMessages, waitForAbort(controller.signal)]);
          } finally {
            detachRecvListeners();
            detachRecvListeners = () => {};
          }
        }, sessionController);

        // VADStream.endInput() does not close its output iterator. Keep consuming VAD events for
        // forced-commit classification, but do not make clean connection completion wait on it.
        tasks.push(keepaliveTask, sendTask, recvTask);
        void this.#turnDetection.runVad();
        const runResult = await Promise.race([
          Promise.all([keepaliveTask.result, sendTask.result, recvTask.result]).then(
            () => 'done' as const,
          ),
          this.#reconnectEvent.await.then(() => 'reconnect' as const),
          waitForAbort(this.abortSignal).then(() => 'abort' as const),
        ]);

        if (runResult === 'reconnect') {
          this.#reconnectEvent = new Future<void>();
          continue;
        }
        break;
      } finally {
        closingWs = true;
        detachRecvListeners();
        detachRecvListeners = () => {};
        clearInterval(liveness);
        sessionController.abort();
        try {
          // The old sender must stop reading input before a reconnect starts a new one.
          await Promise.allSettled(tasks.map((task) => task.result));
          await this.#turnDetection.close();
        } finally {
          ws?.close();
        }
      }
    }
  }

  async #connectWs(): Promise<WebSocket> {
    const serverVad = this.#opts.serverVad;
    const commitStrategy = resolveCommitStrategy(this.#opts);
    const params = [
      `model_id=${this.#opts.modelId}`,
      `audio_format=pcm_${this.#opts.sampleRate}`,
      `commit_strategy=${commitStrategy}`,
      `enable_logging=${String(this.#opts.enableLogging).toLowerCase()}`,
    ];

    if (this.#languageDetection) {
      params.push('include_language_detection=true');
    }

    if (serverVad !== undefined && serverVad !== null) {
      if (
        serverVad.vadSilenceThresholdSecs !== undefined &&
        serverVad.vadSilenceThresholdSecs !== null
      ) {
        params.push(`vad_silence_threshold_secs=${serverVad.vadSilenceThresholdSecs}`);
      }
      if (serverVad.vadThreshold !== undefined && serverVad.vadThreshold !== null) {
        params.push(`vad_threshold=${serverVad.vadThreshold}`);
      }
      if (serverVad.minSpeechDurationMs !== undefined && serverVad.minSpeechDurationMs !== null) {
        params.push(`min_speech_duration_ms=${serverVad.minSpeechDurationMs}`);
      }
      if (serverVad.minSilenceDurationMs !== undefined && serverVad.minSilenceDurationMs !== null) {
        params.push(`min_silence_duration_ms=${serverVad.minSilenceDurationMs}`);
      }
    }

    if (this.#language) {
      params.push(`language_code=${encodeURIComponent(getBaseLanguage(this.#language))}`);
    }

    if (this.#opts.includeTimestamps) {
      params.push('include_timestamps=true');
    }

    if (this.#opts.noVerbatim) {
      params.push('no_verbatim=true');
    }

    if (this.#opts.keyterms !== undefined) {
      params.push(
        ...this.#opts.keyterms.map((keyterm) => `keyterms=${encodeURIComponent(keyterm)}`),
      );
    }

    if (this.#opts.secondaryLanguages !== undefined) {
      params.push(
        ...this.#opts.secondaryLanguages.map(
          (language) => `secondary_languages=${encodeURIComponent(getBaseLanguage(language))}`,
        ),
      );
    }

    const baseURL = this.#opts.baseURL.replace('https://', 'wss://').replace('http://', 'ws://');
    const wsUrl = `${baseURL}/speech-to-text/realtime?${params.join('&')}`;
    const headers = { [AUTHORIZATION_HEADER]: this.#opts.apiKey };

    try {
      if (this.#session.wsConnect) {
        return await this.#session.wsConnect(wsUrl, {
          headers,
          signal: this.abortSignal,
          timeoutMs: DEFAULT_API_CONNECT_OPTIONS.timeoutMs,
        });
      }

      const ws = new WebSocket(wsUrl, { headers });
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          ws.close();
          reject(new Error('connect timeout'));
        }, DEFAULT_API_CONNECT_OPTIONS.timeoutMs);
        const cleanup = () => {
          clearTimeout(timeout);
          this.abortSignal.removeEventListener('abort', onAbort);
          ws.off('open', onOpen);
          ws.off('error', onError);
          ws.off('close', onClose);
        };
        const onOpen = () => {
          cleanup();
          resolve();
        };
        const onError = (error: Error) => {
          cleanup();
          reject(error);
        };
        const onClose = (code: number) => {
          cleanup();
          reject(new Error(`WebSocket returned ${code}`));
        };
        const onAbort = () => {
          cleanup();
          ws.close();
          reject(new Error('aborted'));
        };
        ws.once('open', onOpen);
        ws.once('error', onError);
        ws.once('close', onClose);
        this.abortSignal.addEventListener('abort', onAbort, { once: true });
      });
      return ws;
    } catch (error) {
      throw new APIConnectionError({ message: 'Failed to connect to ElevenLabs' });
    }
  }

  #processStreamEvent(data: ElevenLabsStreamEvent): void {
    const messageType = data.message_type;
    const text = data.text ?? '';
    const words = data.words ?? [];
    const startTime = words.length > 0 ? words[0]?.start ?? 0 : 0;
    const lastWordEnd = words[words.length - 1]?.end;
    const endTime = lastWordEnd ?? 0;
    const languageCode = data.language_code || this.#language;
    const normalizedLanguage = languageCode
      ? normalizeLanguage(languageCode)
      : normalizeLanguage('en');

    const speechData: stt.SpeechData = {
      language: normalizedLanguage,
      text,
      startTime: startTime + this.startTimeOffset,
      endTime: endTime + this.startTimeOffset,
      confidence: speechConfidence(words),
    };
    if (words.length > 0 && this.#opts.includeTimestamps) {
      speechData.words = words.map((word) =>
        createTimedString({
          text: word.text ?? '',
          startTime: (word.start ?? 0) + this.startTimeOffset,
          endTime: (word.end ?? 0) + this.startTimeOffset,
          startTimeOffset: this.startTimeOffset,
        }),
      );
    }

    let isForcedCommit = false;
    if (
      messageType === 'committed_transcript' ||
      messageType === 'committed_transcript_with_timestamps'
    ) {
      isForcedCommit = this.#turnDetection.onCommittedTranscript(data, this.#finalMessageType);
    }
    if (messageType === 'partial_transcript') {
      const textChanged = this.#turnDetection.onPartialTranscript(
        data.turn_probability,
        text,
        !this.#speaking,
      );
      if (textChanged) {
        if (!this.#speaking) {
          this.queue.put({ type: stt.SpeechEventType.START_OF_SPEECH });
          this.#speaking = true;
        }
        this.queue.put({
          type: stt.SpeechEventType.INTERIM_TRANSCRIPT,
          alternatives: [speechData],
        });
      }
    } else if (messageType === this.#finalMessageType) {
      this.#forgetCommitted(
        lastWordEnd === undefined ? undefined : lastWordEnd + this.startTimeOffset,
      );
      if (text) {
        if (!this.#speaking) {
          this.queue.put({ type: stt.SpeechEventType.START_OF_SPEECH });
          this.#speaking = true;
        }
        this.queue.put({
          type: stt.SpeechEventType.FINAL_TRANSCRIPT,
          alternatives: [speechData],
        });
        this.#finalAlternatives = endTime > 0 ? [speechData] : [];
      }
      if (!isForcedCommit && (!text || resolveCommitStrategy(this.#opts) !== 'manual')) {
        this.#turnDetection.endSpeech();
      }
    } else if (
      messageType === 'committed_transcript' ||
      messageType === 'committed_transcript_with_timestamps'
    ) {
      return;
    } else if (messageType === 'session_started') {
      this.#logger.debug({ sessionId: data.session_id ?? 'unknown' }, 'ElevenLabs session started');
    } else if (
      messageType === 'auth_error' ||
      messageType === 'quota_exceeded' ||
      messageType === 'transcriber_error' ||
      messageType === 'input_error' ||
      messageType === 'error'
    ) {
      this.#logger.error(
        { [ATTR_LK_ERROR]: data.message, messageType },
        'ElevenLabs STT rejected the stream',
      );
      throw new APIConnectionError({
        message: `ElevenLabs STT error [${messageType}]`,
        options: {
          retryable: !['auth_error', 'quota_exceeded', 'input_error'].includes(messageType),
        },
      });
    } else {
      this.#logger.debug(
        { 'lk.pii.message_type': messageType },
        'ignored an unknown ElevenLabs STT message',
      );
    }
  }

  #emitEndOfSpeech(): void {
    const alternatives = this.#finalAlternatives as [stt.SpeechData, ...stt.SpeechData[]];
    const speaking = this.#speaking;
    this.#finalAlternatives = [];
    this.#speaking = false;
    // A deferred end of speech can fire during teardown after the event queue closes.
    if (!speaking || this.queue.closed) return;
    this.queue.put({
      type: stt.SpeechEventType.END_OF_SPEECH,
      ...(alternatives.length > 0 && { alternatives }),
    });
  }
}
