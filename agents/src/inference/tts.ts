// SPDX-FileCopyrightText: 2025 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { AudioFrame } from '@livekit/rtc-node';
import { ThrowsPromise } from '@livekit/throws-transformer/throws';
import { WebSocket } from 'ws';
import { APIConnectionError, APIError, APIStatusError, APITimeoutError } from '../_exceptions.js';
import { AudioByteStream } from '../audio.js';
import { ConnectionPool } from '../connection_pool.js';
import { type LanguageCode, normalizeLanguage } from '../language.js';
import { log } from '../log.js';
import { createStreamChannel } from '../stream/stream_channel.js';
import type { SentenceStream, WordStream } from '../tokenize/index.js';
import { BufferedWordStream } from '../tokenize/token_stream.js';
import type { ChunkedStream } from '../tts/index.js';
import { SynthesizeStream as BaseSynthesizeStream, TTS as BaseTTS } from '../tts/index.js';
import { dropBracketCues, sentenceTokenizer, splitExprMarkup } from '../tts/provider_format.js';
import type { FallbackActivatedEvent } from '../tts/tts.js';
import { type APIConnectOptions, DEFAULT_API_CONNECT_OPTIONS } from '../types.js';
import {
  Event,
  Future,
  Task,
  cancelAndWait,
  combineSignals,
  shortuuid,
  waitUntilTimeout,
} from '../utils.js';
import { type TimedString, createTimedString } from '../voice/io.js';
import {
  type TtsClientEvent,
  type TtsServerEvent,
  type TtsSessionCreatedEvent,
  ttsClientEventSchema,
  ttsKnownServerEventSchema,
  ttsServerEventSchema,
} from './api_protos.js';
import {
  type AnyString,
  connectWs,
  createAccessToken,
  getDefaultInferenceUrl,
  resolveCredentials,
} from './utils.js';

export type { FallbackActivatedEvent } from '../tts/tts.js';

export type CartesiaModels =
  | 'cartesia/sonic-3.6'
  | 'cartesia/sonic-3.5'
  | 'cartesia/sonic-3'
  | 'cartesia/sonic-3-latest'
  | 'cartesia/sonic-latest';

export type DeepgramTTSModels = 'deepgram/aura' | 'deepgram/aura-2';

export type InworldModels =
  | 'inworld/inworld-tts-2'
  | 'inworld/inworld-tts-1.5-max'
  | 'inworld/inworld-tts-1.5-mini'
  | 'inworld/inworld-tts-1.5'
  | 'inworld/inworld-tts-1-max'
  | 'inworld/inworld-tts-1';

export type RimeModels = 'rime/coda' | 'rime/mistv2' | 'rime/mistv3' | 'rime/mist';

export type XaiTTSModels = 'xai/tts-1';

export type FishAudioModels =
  | 'fishaudio'
  | 'fishaudio/s2.1-pro'
  | 'fishaudio/s2.1-pro-free'
  | 'fishaudio/s2-pro'
  | 'fishaudio/s3-pro';

export type AssemblyAIModels =
  | 'assemblyai'
  | 'assemblyai/assemblyai-tts-1'
  | 'assemblyai/assemblyai-tts-1-1';

export type GoogleTTSModels = 'google/gemini-3.8-flash-lite-tts' | 'google/gemini-3.8-flash-tts';

const GEMINI_STYLE_MODELS = new Set<GoogleTTSModels>([
  'google/gemini-3.8-flash-lite-tts',
  'google/gemini-3.8-flash-tts',
]);
const GEMINI_MAX_STYLE_CHARS = 1000;
const GEMINI_EXPRESSION_MARKER_RE = /<expr\b(?=[^>]*type="expression")[^>]*?\/\s*>/g;
// Legacy Sonic models predate the inline emotion, speed, and volume tags (sonic-3 and later).
const CARTESIA_NO_MARKUP_MODELS = new Set([
  'cartesia/sonic',
  'cartesia/sonic-2',
  'cartesia/sonic-turbo',
  'cartesia/sonic-preview',
]);

/** Docs page that explains how to configure Inference fallback models. */
const INFERENCE_FALLBACK_DOCS_URL =
  'https://docs.livekit.io/agents/logic/fallback-strategies/#inference';

export interface CartesiaOptions {
  emotion?: string;
  /** Maximum duration of audio in seconds. */
  duration?: number;
  /** Speech speed. Default: not specified. */
  speed?: 'slow' | 'normal' | 'fast' | number;
  volume?: number;
  max_buffer_delay_ms?: number;
  add_timestamps?: boolean;
  add_phoneme_timestamps?: boolean;
  use_normalized_timestamps?: boolean;
}

export interface DeepgramTTSOptions {
  /** Always true for LiveKit Inference; the passed value is ignored. */
  mip_opt_out?: boolean;
}

export interface RimeOptions {
  /** Maximum number of tokens to generate. */
  max_tokens?: number;
  /** Values above 1 slow down audio; values below 1 speed it up. */
  time_scale_factor?: number;
  /** Default 1.0, <1 = faster, >1 = slower. */
  speed_alpha?: number;
  /** Default false. */
  pause_between_brackets?: boolean;
  /** Default false. */
  phonemize_between_brackets?: boolean;
  /** Comma-separated speed factors for [bracketed] words. */
  inline_speed_alpha?: string;
  /** Default false. */
  no_text_normalization?: boolean;
}

export interface InworldOptions {
  /** Range >0.5, <=1.5. */
  speaking_rate?: number;
  /** Range 0-2. */
  temperature?: number;
  /** Controls output variation on inworld-tts-2 only. */
  delivery_mode?: 'DELIVERY_MODE_UNSPECIFIED' | 'STABLE' | 'BALANCED' | 'CREATIVE';
  timestamp_type?: 'TIMESTAMP_TYPE_UNSPECIFIED' | 'WORD' | 'CHARACTER';
  apply_text_normalization?: 'APPLY_TEXT_NORMALIZATION_UNSPECIFIED' | 'ON' | 'OFF';
  /** @deprecated Backward-compatible alias. Use `apply_text_normalization`. */
  text_normalization?: 'ON' | 'OFF';
}

export interface XaiTTSOptions {
  /** Output bit rate in bits per second. */
  bit_rate?: 32000 | 64000 | 96000 | 128000 | 192000;
  /** Speaking-rate multiplier. Default: 1.0. */
  speed?: number;
}

/** See https://docs.fish.audio/api-reference/endpoint/websocket/tts-live */
export interface FishAudioOptions {
  /** Prosody speaking-rate multiplier, 1.0 is natural. */
  speed?: number;
  /** Prosody loudness adjustment in dB, 0 is natural. */
  volume?: number;
  /** Consistent output loudness; S2-Pro family only. */
  normalize_loudness?: boolean;
  /** Range 0-1, higher is more varied/expressive. */
  temperature?: number;
  /** Nucleus sampling probability mass, range 0-1. */
  top_p?: number;
  /** Normalize numbers/dates/abbreviations before synthesis. */
  normalize?: boolean;
  /** Streaming latency mode. */
  latency?: 'normal' | 'balanced' | 'low';
  /** Characters buffered before auto-synthesis, range 100-300. */
  chunk_length?: number;
  /** Max audio tokens per text chunk, default 1024. */
  max_new_tokens?: number;
  /** Min characters before splitting a new chunk, range 0-100. */
  min_chunk_length?: number;
  /** Use prior audio as context for consistency. */
  condition_on_previous_chunks?: boolean;
  /** Early-stopping threshold for batching, range 0-1. */
  early_stop_threshold?: number;
}

/** AssemblyAI TTS options passed through to LiveKit Inference. */
export interface AssemblyAIOptions {
  /** Default true; word timings are forwarded as an aligned transcript. */
  word_timestamps?: boolean;
}

/** See https://ai.google.dev/gemini-api/docs/speech-generation#controllable */
export interface GoogleTTSOptions {
  /** Natural-language delivery direction, for example "calm and warm"; up to 1000 characters. */
  style?: string;
}

type _TTSModels =
  | CartesiaModels
  | DeepgramTTSModels
  | RimeModels
  | InworldModels
  | XaiTTSModels
  | FishAudioModels
  | AssemblyAIModels
  | GoogleTTSModels;

export type TTSModels =
  | CartesiaModels
  | DeepgramTTSModels
  | RimeModels
  | InworldModels
  | XaiTTSModels
  | FishAudioModels
  | AssemblyAIModels
  | GoogleTTSModels
  | AnyString;

export type ModelWithVoice = `${_TTSModels}:${string}` | TTSModels;

export type TTSOptions<TModel extends TTSModels> = TModel extends CartesiaModels
  ? CartesiaOptions
  : TModel extends DeepgramTTSModels
    ? DeepgramTTSOptions
    : TModel extends RimeModels
      ? RimeOptions
      : TModel extends InworldModels
        ? InworldOptions
        : TModel extends XaiTTSModels
          ? XaiTTSOptions
          : TModel extends FishAudioModels
            ? FishAudioOptions
            : TModel extends AssemblyAIModels
              ? AssemblyAIOptions
              : TModel extends GoogleTTSModels
                ? GoogleTTSOptions
                : Record<string, unknown>;

/** Parse a model string into [model, voice]. Voice is undefined if not specified. */
export function parseTTSModelString(model: string): [string, string | undefined] {
  const idx = model.lastIndexOf(':');
  if (idx !== -1) {
    return [model.slice(0, idx), model.slice(idx + 1)];
  }
  return [model, undefined];
}

/**
 * Whether the given Inference TTS provider+options combination emits aligned
 * (word- or character-level) timestamps alongside the synthesized audio.
 *
 * Mirrors the Python implementation: the gateway only emits `output_alignment`
 * events when the provider-specific timestamp behavior is enabled.
 */
export function hasAlignedTranscript(
  model: string | undefined,
  modelOptions: Record<string, unknown> | undefined,
): boolean {
  if (!model) return false;
  const provider = model.split('/')[0];
  const opts = modelOptions ?? {};
  if (provider === 'cartesia') {
    return Boolean(opts.add_timestamps);
  }
  if (provider === 'inworld') {
    return opts.timestamp_type === 'WORD' || opts.timestamp_type === 'CHARACTER';
  }
  if (provider === 'assemblyai') {
    // Word timings are on by default on the service (word_boundaries=true),
    // and the gateway forwards them as an aligned transcript, so this is
    // opt-out rather than opt-in: only an explicit false turns them off.
    return opts.word_timestamps !== false;
  }
  return false;
}

/** Inference Fallback Adapter: configuration for a fallback TTS model that runs server-side in LiveKit Inference, providing automatic fallback between providers. */
export interface TTSFallbackModel {
  /** Model name (e.g. "cartesia/sonic-3.6", "deepgram/aura-2", "rime/coda"). */
  model: string;
  /** Voice to use for the model. */
  voice: string;
  /** Extra configuration for the model. */
  extraKwargs?: Record<string, unknown>;
}

export type TTSFallbackModelType = TTSFallbackModel | string;

/** Normalize a single or list of FallbackModelType into TTSFallbackModel[]. */
export function normalizeTTSFallback(
  fallback: TTSFallbackModelType | TTSFallbackModelType[],
): TTSFallbackModel[] {
  const makeFallback = (model: TTSFallbackModelType): TTSFallbackModel => {
    if (typeof model === 'string') {
      const [name, voice] = parseTTSModelString(model);
      return { model: name, voice: voice ?? '' };
    }
    return model;
  };

  if (Array.isArray(fallback)) {
    return fallback.map(makeFallback);
  }
  return [makeFallback(fallback)];
}

/** Builds the "code: detail" text of a LiveKit Inference error frame; an empty `data` falls back to `message`. */
function formatErrorFrame(frame: { code?: string; data?: unknown; message?: string }): string {
  const detail = frame.data || frame.message;
  const text = typeof detail === 'string' || detail === undefined ? detail : JSON.stringify(detail);
  return [frame.code, text].filter(Boolean).join(': ') || 'unknown error';
}

/**
 * Whether every model the gateway may serve the request from emits aligned timestamps.
 *
 * Server-side fallback is resolved by the gateway after the agent has already chosen the
 * timed-transcript path, so a fallback that sends no `output_alignment` would leave the
 * transcript empty. Only claim alignment when the primary and all fallbacks support it.
 */
function hasAlignedTranscriptWithFallback(
  model: string | undefined,
  modelOptions: Record<string, unknown> | undefined,
  fallback: TTSFallbackModel[] | undefined,
): boolean {
  return (
    hasAlignedTranscript(model, modelOptions) &&
    (fallback ?? []).every((m) => hasAlignedTranscript(m.model, m.extraKwargs))
  );
}

type TTSEncoding = 'pcm_s16le';

const DEFAULT_ENCODING: TTSEncoding = 'pcm_s16le';
const DEFAULT_SAMPLE_RATE = 16000;
const NUM_CHANNELS = 1;
const DEFAULT_LANGUAGE = 'en';

// A no-break space joins the parts of one word, as in the amount "1\u202F234,56\u00A0€".
const PLAIN_WORD_RE = /\S+(?:[\u00A0\u2007\u202F]+\S+)*/g;

/**
 * Split text into words at breaking whitespace, keeping punctuation and any no-break
 * spaces inside a word exactly as written.
 */
function splitPlainWords(text: string): [string, number, number][] {
  return Array.from(text.matchAll(PLAIN_WORD_RE), (match): [string, number, number] => [
    match[0],
    match.index!,
    match.index! + match[0].length,
  ]);
}

function geminiPackets(
  text: string,
  extra: Record<string, unknown>,
): Array<[string, Record<string, unknown>]> {
  const base = String(extra.style || '');
  const bounds = [
    0,
    ...Array.from(text.matchAll(GEMINI_EXPRESSION_MARKER_RE), (match) => match.index),
    text.length,
  ];
  const packets: Array<[string, Record<string, unknown>]> = [];

  for (let i = 0; i < bounds.length - 1; i++) {
    const [words, markers] = splitExprMarkup(text.slice(bounds[i]!, bounds[i + 1]!));
    const transcript = words.trim();
    if (!transcript) continue;

    const marker = markers.find(({ type }) => type === 'expression')?.value ?? '';
    let style = [base, marker].filter(Boolean).join(', ');
    if (style.length > GEMINI_MAX_STYLE_CHARS) style = base;
    packets.push([transcript, { ...extra, style }]);
  }

  return packets;
}

interface TtsSocketState {
  inUse: boolean;
  handoffId?: string;
  sessionCreated?: TtsSessionCreatedEvent;
  onMessage?: (event: TtsServerEvent) => void;
  onDisconnect?: (error?: Error) => void;
}

const ttsSocketStates = new WeakMap<WebSocket, TtsSocketState>();

function retireTtsSocket(ws: WebSocket, state: TtsSocketState, pool: ConnectionPool<WebSocket>) {
  const handoffId = state.handoffId;
  state.handoffId = undefined;
  if (ws.readyState !== WebSocket.OPEN || handoffId === undefined) return;
  try {
    ws.send(JSON.stringify({ type: 'session.handoff.complete', handoff_id: handoffId }));
  } catch {
    // The draining gateway can close before the acknowledgement is sent.
  } finally {
    pool.remove(ws);
    ws.close();
    pool.prewarm();
  }
}

export interface InferenceTTSOptions<TModel extends TTSModels> {
  model?: TModel;
  voice?: string;
  language?: LanguageCode;
  encoding: TTSEncoding;
  sampleRate: number;
  baseURL: string;
  apiKey: string;
  apiSecret: string;
  /** Flat provider-specific inference options forwarded as the `extra` payload field. */
  modelOptions: TTSOptions<TModel>;
  fallback?: TTSFallbackModel[];
  /**
   * Opt out of the gateway's system-default fallback models. Customer `fallback` models still
   * apply. Set only at construction; `updateOptions` does not change it.
   */
  disableSystemDefaultFallback?: boolean;
  connOptions?: APIConnectOptions;
}

/** What a stream does when it settles; set by the TTS that created it. */
const onStreamSettled = new WeakMap<object, () => void>();

/**
 * Livekit Cloud Inference TTS
 */
export class TTS<TModel extends TTSModels> extends BaseTTS {
  private opts: InferenceTTSOptions<TModel>;
  private streams: Set<SynthesizeStream<TModel>> = new Set();
  pool: ConnectionPool<WebSocket>;

  #logger = log();
  #alignedTranscript: boolean;

  constructor(opts: {
    model: TModel;
    voice?: string;
    language?: string;
    baseURL?: string;
    encoding?: TTSEncoding;
    sampleRate?: number;
    apiKey?: string;
    apiSecret?: string;
    /** Flat provider-specific inference options forwarded as the `extra` payload field. */
    modelOptions?: TTSOptions<TModel>;
    fallback?: TTSFallbackModelType | TTSFallbackModelType[];
    /**
     * Opt out of the gateway's system-default fallback models. Customer `fallback` models still
     * apply. Set only at construction; `updateOptions` does not change it.
     */
    disableSystemDefaultFallback?: boolean;
    connOptions?: APIConnectOptions;
  }) {
    const sampleRate = opts?.sampleRate ?? DEFAULT_SAMPLE_RATE;
    const initialAligned = hasAlignedTranscriptWithFallback(
      opts?.model,
      opts?.modelOptions as Record<string, unknown> | undefined,
      opts?.fallback ? normalizeTTSFallback(opts.fallback) : undefined,
    );
    super(sampleRate, 1, { streaming: true, alignedTranscript: initialAligned });

    const {
      model,
      voice,
      language = DEFAULT_LANGUAGE,
      baseURL,
      encoding = DEFAULT_ENCODING,
      apiKey,
      apiSecret,
      modelOptions = {} as TTSOptions<TModel>,
      fallback,
      disableSystemDefaultFallback = false,
      connOptions,
    } = opts || {};

    const lkBaseURL = baseURL || getDefaultInferenceUrl();
    const { apiKey: lkApiKey, apiSecret: lkApiSecret } = resolveCredentials(apiKey, apiSecret);

    // read voice id from the model if provided: "provider/model:voice_id"
    let nextModel = model;
    let nextVoice = voice;
    if (typeof nextModel === 'string') {
      const idx = nextModel.lastIndexOf(':');
      if (idx !== -1) {
        const voiceFromModel = nextModel.slice(idx + 1);
        if (nextVoice && nextVoice !== voiceFromModel) {
          this.#logger.warn(
            '`voice` is provided via both argument and model, using the one from the argument',
            { voice: nextVoice, model: nextModel },
          );
        } else {
          nextVoice = voiceFromModel;
        }
        nextModel = nextModel.slice(0, idx) as TModel;
      }
    }

    const normalizedFallback = fallback ? normalizeTTSFallback(fallback) : undefined;

    this.opts = {
      model: nextModel,
      voice: nextVoice,
      language: normalizeLanguage(language),
      encoding,
      sampleRate,
      baseURL: lkBaseURL,
      apiKey: lkApiKey,
      apiSecret: lkApiSecret,
      modelOptions,
      fallback: normalizedFallback,
      disableSystemDefaultFallback,
      connOptions: connOptions ?? DEFAULT_API_CONNECT_OPTIONS,
    };

    this.#alignedTranscript = hasAlignedTranscriptWithFallback(
      nextModel,
      modelOptions as Record<string, unknown>,
      normalizedFallback,
    );

    // Initialize connection pool
    this.pool = new ConnectionPool<WebSocket>({
      connectCb: (timeout) => this.connectWs(timeout),
      closeCb: (ws) => this.closeWs(ws),
      maxSessionDuration: 300_000,
      markRefreshedOnGet: true,
      connectTimeout: 10_000, // 10 seconds default
    });
  }

  get label() {
    return 'inference.TTS';
  }

  /**
   * Key the shared markup tables off the gateway model's provider.
   *
   * `llmInstructions` / `normalize` / `convert` are inherited from the base markup helper,
   * keyed on this.
   */
  protected override markupProviderKey(): string {
    const model = this.opts?.model ?? '';
    const provider = model.split('/')[0] ?? '';
    if (provider === 'inworld' && model.includes('tts-2') && !model.includes('flash')) {
      return 'inworld';
    } else if (provider === 'inworld') {
      // older models don't support markup, and tts-2-flash ignores steering tags
      return '';
    } else if (provider === 'cartesia' && CARTESIA_NO_MARKUP_MODELS.has(model)) {
      return '';
    } else if (provider === 'google') {
      // Delivery markers ride each transcript's extra.style in geminiPackets.
      return GEMINI_STYLE_MODELS.has(model as GoogleTTSModels) ? 'gemini' : '';
    }
    return provider;
  }

  get model(): string {
    return this.opts.model ?? 'unknown';
  }

  get provider(): string {
    return 'livekit';
  }

  override get capabilities() {
    return { streaming: true, alignedTranscript: this.#alignedTranscript };
  }

  static fromModelString(modelString: string): TTS<AnyString> {
    const [model, voice] = parseTTSModelString(modelString);
    return new TTS({ model, voice: voice || undefined });
  }

  updateOptions(
    opts: Partial<
      Pick<InferenceTTSOptions<TModel>, 'model' | 'voice' | 'language' | 'modelOptions'>
    >,
  ) {
    const mergedModelOptions =
      opts.modelOptions !== undefined
        ? ({ ...this.opts.modelOptions, ...opts.modelOptions } as TTSOptions<TModel>)
        : this.opts.modelOptions;

    const sessionAffectingChange =
      opts.model !== undefined ||
      opts.voice !== undefined ||
      opts.language !== undefined ||
      opts.modelOptions !== undefined;

    this.opts = {
      ...this.opts,
      ...opts,
      modelOptions: mergedModelOptions,
      language: opts.language !== undefined ? normalizeLanguage(opts.language) : this.opts.language,
    };

    this.#alignedTranscript = hasAlignedTranscriptWithFallback(
      this.opts.model,
      this.opts.modelOptions as Record<string, unknown>,
      this.opts.fallback,
    );

    // The inference gateway only consumes `model` / `voice` / `language` /
    // `extra` (modelOptions) when the WebSocket is first opened via
    // `session.create`. Pooled sockets keep the old session settings and, for
    // example, would keep reporting `alignedTranscript=true` while the server
    // never emits `output_alignment`. Invalidate so the next `stream()` opens
    // a fresh connection with the up-to-date payload.
    if (sessionAffectingChange) {
      this.pool.invalidate();
    }

    for (const stream of this.streams) {
      stream.updateOptions(this.opts);
    }
  }

  synthesize(_: string): ChunkedStream {
    throw new Error('ChunkedStream is not implemented');
  }

  /** Synthesis is streamed only. @internal */
  override get _supportsSynthesize(): boolean {
    return false;
  }

  stream(options?: { connOptions?: APIConnectOptions }): SynthesizeStream<TModel> {
    const { connOptions = this.opts.connOptions ?? DEFAULT_API_CONNECT_OPTIONS } = options || {};
    const stream = new SynthesizeStream(this, { ...this.opts }, connOptions);
    this.streams.add(stream);
    // forget it once it settles, so a finished stream isn't kept until the TTS closes
    onStreamSettled.set(stream, () => this.streams.delete(stream));
    return stream;
  }

  async connectWs(timeout: number): Promise<WebSocket> {
    let baseURL = this.opts.baseURL;
    if (baseURL.startsWith('http://') || baseURL.startsWith('https://')) {
      baseURL = baseURL.replace('http', 'ws');
    }

    const token = await createAccessToken(this.opts.apiKey, this.opts.apiSecret);
    const url = `${baseURL}/tts?model=${encodeURIComponent(this.model)}`;
    const headers = { Authorization: `Bearer ${token}` } as Record<string, string>;

    const params = {
      type: 'session.create',
      handoff_protocol: 1,
      sample_rate: String(this.opts.sampleRate),
      encoding: this.opts.encoding,
      extra: this.opts.modelOptions,
    } as Record<string, unknown>;

    if (this.opts.voice) (params as Record<string, unknown>).voice = this.opts.voice;
    if (this.opts.model) (params as Record<string, unknown>).model = this.opts.model;
    if (this.opts.language) (params as Record<string, unknown>).language = this.opts.language;

    if (this.opts.fallback?.length || this.opts.disableSystemDefaultFallback) {
      params.fallback = {
        models: (this.opts.fallback ?? []).map((m) => ({
          model: m.model,
          voice: m.voice,
          extra: m.extraKwargs ?? {},
        })),
        ...(this.opts.disableSystemDefaultFallback
          ? { disable_system_default_fallback: true }
          : {}),
      };
    }

    if (this.opts.connOptions) {
      params.connection = {
        timeout: this.opts.connOptions.timeoutMs / 1000,
        retries: this.opts.connOptions.maxRetry,
      };
    }

    this.#logger.debug({ url }, 'inference.TTS creating new websocket connection (pool miss)');
    const socket = await connectWs(url, headers, timeout);
    const state: TtsSocketState = { inUse: false };
    ttsSocketStates.set(socket, state);
    socket.on('message', (raw) => {
      try {
        const event = ttsServerEventSchema.parse(JSON.parse(raw.toString()));
        if (event.type === 'session.handoff.request') {
          const handoffId = (event as { handoff_id?: unknown }).handoff_id;
          if (typeof handoffId !== 'string' || !handoffId || state.handoffId !== undefined) return;
          state.handoffId = handoffId;
          if (!state.inUse) retireTtsSocket(socket, state, this.pool);
          return;
        }
        if (event.type === 'session.created') {
          const parsed = ttsKnownServerEventSchema.parse(event);
          if (parsed.type === 'session.created') state.sessionCreated = parsed;
        }
        if (event.type === 'error' && !state.onMessage) {
          // The gateway keeps the session usable after an error, so the idle socket stays pooled.
          const { code, data, message } = event as {
            code?: string;
            data?: unknown;
            message?: string;
          };
          this.#logger.warn(
            { code, data, message },
            'inference.TTS received a gateway error on an idle connection',
          );
          return;
        }
        state.onMessage?.(event);
      } catch (error) {
        this.#logger.error({ error }, 'error handling TTS WebSocket message');
      }
    });
    socket.on('error', (error) => {
      state.onDisconnect?.(error);
      this.pool.remove(socket);
      socket.terminate();
    });
    socket.once('close', () => {
      this.pool.remove(socket);
      state.onDisconnect?.();
    });
    try {
      socket.send(JSON.stringify(params));
      return socket;
    } catch (error) {
      socket.close();
      throw error;
    }
  }

  async closeWs(ws: WebSocket) {
    await ws.close();
  }

  prewarm(): void {
    this.pool.prewarm();
  }

  /** Release pooled gateway connections; an in-flight synthesis keeps its until it finishes. */
  override async releaseIdleConnections(): Promise<void> {
    await this.pool.releaseIdle();
  }

  async close() {
    for (const stream of this.streams) {
      await stream.close();
    }
    this.streams.clear();
    await this.pool.close();
  }
}

export class SynthesizeStream<TModel extends TTSModels> extends BaseSynthesizeStream {
  private opts: InferenceTTSOptions<TModel>;
  private tts: TTS<TModel>;
  /**
   * Snapshot whether expressive is active now, while the framework holds it fixed for this
   * synthesis (set synchronously before `stream()`). Reading it lazily in `run` would race
   * with the next turn/session mutating the shared TTS instance.
   */
  private expressive: boolean;
  /**
   * Alignment arrives finer-grained than a cue, so `dropBracketCues` parks the tail of an
   * unclosed span here between messages.
   */
  private heldTokens: TimedString[] = [];

  #logger = log();

  constructor(tts: TTS<TModel>, opts: InferenceTTSOptions<TModel>, connOptions: APIConnectOptions) {
    super(tts, connOptions);
    this.opts = opts;
    this.tts = tts;
    this.expressive = tts.expressive;
  }

  protected override onStreamDone(): void {
    onStreamSettled.get(this)?.();
    onStreamSettled.delete(this);
  }

  get label() {
    return 'inference.SynthesizeStream';
  }

  updateOptions(
    opts: Partial<
      Pick<InferenceTTSOptions<TModel>, 'model' | 'voice' | 'language' | 'modelOptions'>
    >,
  ) {
    const mergedModelOptions =
      opts.modelOptions !== undefined
        ? ({ ...this.opts.modelOptions, ...opts.modelOptions } as TTSOptions<TModel>)
        : this.opts.modelOptions;

    this.opts = {
      ...this.opts,
      ...opts,
      modelOptions: mergedModelOptions,
      language: opts.language !== undefined ? normalizeLanguage(opts.language) : this.opts.language,
    };
  }

  protected async run(): Promise<void> {
    this.heldTokens = [];
    let closing = false;
    let lastFrame: AudioFrame | undefined;
    // Timestamps are delivered in their own WS message; buffer them and attach
    // to the next audio frame that we forward to the output emitter. This
    // mirrors the semantics of `output_emitter.push_timed_transcript` on the
    // Python side.
    let pendingTimedTranscripts: TimedString[] = [];

    const provider = (this.opts.model ?? '').split('/')[0] ?? '';
    const textStream: WordStream | SentenceStream =
      provider === 'gradium' && !this.expressive
        ? new BufferedWordStream(splitPlainWords, 1, 1)
        : sentenceTokenizer(provider, { expressive: this.expressive }).stream();
    const eventChannel = createStreamChannel<TtsServerEvent>();
    const requestId = shortuuid('tts_request_');
    const inputSentEvent = new Event();

    // Signal for protocol-driven completion (when 'done' message is received)
    const completionFuture = new Future<void>();

    const resourceCleanup = async () => {
      if (closing) return;
      closing = true;
      textStream.close();
      // close() returns a promise; don't leak it
      await eventChannel.close();
    };

    const sendClientEvent = async (event: TtsClientEvent, ws: WebSocket, signal: AbortSignal) => {
      // Don't send events to a closed WebSocket or aborted controller
      if (signal.aborted || closing) return;

      const validatedEvent = await ttsClientEventSchema.parseAsync(event);
      if (ws.readyState !== WebSocket.OPEN) {
        this.#logger.warn('trying to send client TTS event to a closed WebSocket');
        return;
      }
      ws.send(JSON.stringify(validatedEvent));
    };

    const sendLastFrame = (segmentId: string, final: boolean) => {
      if (lastFrame) {
        this.queue.put({
          requestId,
          segmentId,
          frame: lastFrame,
          final,
          timedTranscripts:
            pendingTimedTranscripts.length > 0 ? pendingTimedTranscripts : undefined,
        });
        lastFrame = undefined;
        pendingTimedTranscripts = [];
      }
    };

    const createInputTask = async (signal: AbortSignal) => {
      for await (const data of this.input) {
        if (signal.aborted || closing) break;
        if (data === SynthesizeStream.FLUSH_SENTINEL) {
          textStream.flush();
          continue;
        }
        // only expressive turns can carry markup; without it the text is a plain
        // utterance and must reach the provider byte-for-byte
        textStream.pushText(this.expressive ? this.tts.markup.normalize(data) : data);
      }
      // Only call endInput if the stream hasn't been closed by cleanup
      if (!closing) {
        textStream.endInput();
      }
    };

    const createSendTextTask = async (ws: WebSocket, signal: AbortSignal) => {
      for await (const ev of textStream) {
        if (signal.aborted || closing) break;

        // Carry per-utterance generation config so mid-stream voice/model/language
        // changes ride the gateway's hot path (no reconnect needed on the active
        // session). The gateway also merges `extra` into the live session.
        const generationConfig: Record<string, string> = {};
        if (this.opts.voice) generationConfig.voice = this.opts.voice;
        if (this.opts.model) generationConfig.model = this.opts.model;
        if (this.opts.language) generationConfig.language = this.opts.language;

        // Re-normalize the emitted text: tags split across input chunks aren't caught by
        // the per-chunk normalize in the input task.
        const converted = this.expressive
          ? this.tts.markup.convert(this.tts.markup.normalize(ev.token))
          : ev.token;

        const extra = (this.opts.modelOptions as Record<string, unknown>) ?? {};
        const packets =
          this.tts.markup.providerKey === 'gemini'
            ? this.expressive
              ? geminiPackets(converted, extra)
              : ([[converted, { ...extra, style: String(extra.style || '') }]] as Array<
                  [string, Record<string, unknown>]
                >)
            : ([[converted, extra]] as Array<[string, Record<string, unknown>]>);

        for (const [transcript, packetExtra] of packets) {
          this.markStarted();
          await sendClientEvent(
            {
              type: 'input_transcript',
              transcript: transcript + ' ',
              generation_config: generationConfig,
              extra: packetExtra,
            },
            ws,
            signal,
          );
          inputSentEvent.set();
        }
      }

      await sendClientEvent({ type: 'session.flush' }, ws, signal);
      // needed in case empty input is sent
      inputSentEvent.set();
    };

    // Handles WebSocket message routing and error handling
    // Completes based on protocol messages, NOT on ws.close()
    const createWsListenerTask = async (
      ws: WebSocket,
      state: TtsSocketState,
      signal: AbortSignal,
    ) => {
      const onMessage = (event: TtsServerEvent) => {
        void eventChannel.write(event).catch((error) => {
          this.#logger.debug({ error }, 'failed to queue TTS server event');
        });
      };
      const onDisconnect = (error?: Error) => {
        if (closing) return;
        void resourceCleanup();
        completionFuture.reject(
          error
            ? new APIConnectionError({
                message: 'LiveKit TTS connection lost',
                options: { body: error },
              })
            : new APIStatusError({
                message: 'Gateway connection closed unexpectedly',
                options: { requestId },
              }),
        );
      };

      const onAbort = () => {
        void resourceCleanup();
        try {
          // On interruption/abort, close the websocket immediately so the server stops streaming
          // and the ws library doesn't buffer unread frames in memory.
          ws.terminate?.();
        } catch {
          // ignore
        }
        this.tts.pool.remove(ws);
        inputSentEvent.set();
        completionFuture.resolve();
      };

      state.onMessage = onMessage;
      state.onDisconnect = onDisconnect;
      if (state.sessionCreated) onMessage(state.sessionCreated);
      signal.addEventListener('abort', onAbort);
      if (ws.readyState !== WebSocket.OPEN) onDisconnect();

      try {
        // Wait for protocol-driven completion or error
        await completionFuture.await;
      } finally {
        state.onMessage = undefined;
        state.onDisconnect = undefined;
        signal.removeEventListener('abort', onAbort);
      }
    };

    const createRecvTask = async (signal: AbortSignal) => {
      let currentSessionId: string | null = null;
      const recvTimeoutMs = this.connOptions.timeoutMs;

      const bstream = new AudioByteStream(this.opts.sampleRate, NUM_CHANNELS);
      const serverEventStream = eventChannel.stream();
      const reader = serverEventStream.getReader();

      try {
        await inputSentEvent.wait();

        while (!this.closed && !signal.aborted) {
          const result = await waitUntilTimeout(
            reader.read(),
            recvTimeoutMs,
            () => new APITimeoutError({ message: 'TTS recv idle timeout' }),
          );

          if (signal.aborted) return;
          if (result.done) return;

          const parsedServerEvent = ttsKnownServerEventSchema.safeParse(result.value);
          if (!parsedServerEvent.success) {
            continue;
          }

          const serverEvent = parsedServerEvent.data;
          const sessionIdFromEvent = (serverEvent as { session_id?: string }).session_id;
          if (currentSessionId === null && sessionIdFromEvent) {
            currentSessionId = sessionIdFromEvent;
          }

          switch (serverEvent.type) {
            case 'session.created':
              currentSessionId = serverEvent.session_id;
              break;
            case 'fallback_activated': {
              const event: FallbackActivatedEvent = {
                sessionId: serverEvent.session_id,
                fallbackType: serverEvent.fallback_type,
                provider: serverEvent.provider,
                model: serverEvent.model,
                voice: serverEvent.voice,
                cause: serverEvent.cause,
              };
              if (serverEvent.fallback_type === 'system_default') {
                this.#logger.warn(
                  event,
                  `LiveKit Inference TTS: the primary model failed, so a system default voice is serving this turn (${serverEvent.model}, cause: ${serverEvent.cause}). To choose your own fallback models, see ${INFERENCE_FALLBACK_DOCS_URL}`,
                );
              } else {
                this.#logger.info(
                  event,
                  `LiveKit Inference TTS: fallback model ${serverEvent.model} is serving this turn (cause: ${serverEvent.cause}).`,
                );
              }
              // Emit after logging so a throwing listener cannot suppress the log.
              this.tts.emit('fallback_activated', event);
              break;
            }
            case 'output_audio':
              const base64Data = new Int8Array(Buffer.from(serverEvent.audio, 'base64'));
              for (const frame of bstream.write(base64Data.buffer)) {
                sendLastFrame(currentSessionId!, false);
                lastFrame = frame;
              }
              break;
            case 'output_alignment':
              let aligned: TimedString[] = [];
              if (serverEvent.words && serverEvent.words.length > 0) {
                aligned = serverEvent.words.map((w) =>
                  createTimedString({
                    text: provider === 'cartesia' ? `${w.word} ` : w.word,
                    startTime: w.start,
                    endTime: w.end,
                  }),
                );
              } else if (serverEvent.chars && serverEvent.chars.length > 0) {
                aligned = serverEvent.chars.map((c) =>
                  createTimedString({ text: c.char, startTime: c.start, endTime: c.end }),
                );
              }
              if (aligned.length > 0) {
                // the provider aligned the *converted* text, so under expressive it carries
                // native cues that were never spoken
                pendingTimedTranscripts.push(
                  ...(this.expressive ? dropBracketCues(aligned, this.heldTokens) : aligned),
                );
              }
              break;
            case 'done':
              if (this.heldTokens.length > 0) {
                // release an unclosed span, cue unresolved
                pendingTimedTranscripts.push(
                  ...dropBracketCues([], this.heldTokens, { final: true }),
                );
              }
              for (const frame of bstream.flush()) {
                sendLastFrame(currentSessionId!, false);
                lastFrame = frame;
              }
              sendLastFrame(currentSessionId!, true);
              this.queue.put(SynthesizeStream.END_OF_STREAM);
              await resourceCleanup();
              completionFuture.resolve();
              return;
            case 'session.closed':
              await resourceCleanup();
              completionFuture.resolve();
              return;
            case 'error':
              this.#logger.error(
                { 'lk.pii.event': serverEvent },
                'received error message from LiveKit TTS WebSocket',
              );
              await resourceCleanup();
              completionFuture.reject(
                new APIError(`LiveKit TTS returned error: ${formatErrorFrame(serverEvent)}`, {
                  body: serverEvent,
                  retryable: serverEvent.retryable ?? true,
                }),
              );
              return;
          }
        }
      } catch (e) {
        if (e instanceof APITimeoutError) {
          this.#logger.warn('TTS recv task timed out waiting for server message');
          await resourceCleanup();
          completionFuture.reject(e);
          return;
        }
        throw e;
      } finally {
        reader.releaseLock();
        try {
          await serverEventStream.cancel();
        } catch (e) {
          this.#logger.debug({ error: e }, 'failed to cancel inference response stream');
        }
      }
    };

    try {
      await this.tts.pool.withConnection(
        async (ws: WebSocket) => {
          const state = ttsSocketStates.get(ws)!;
          state.inUse = true;
          try {
            // IMPORTANT: don't cancel the stream's controller on normal completion,
            // otherwise the pool will remove+close the ws and every run becomes a pool miss.
            const runController = new AbortController();
            const onStreamAbort = () => runController.abort(this.abortController.signal.reason);
            this.abortController.signal.addEventListener('abort', onStreamAbort, { once: true });

            const tasks = [
              Task.from(
                async (controller) => {
                  const combined = combineSignals(runController.signal, controller.signal);
                  await createInputTask(combined);
                },
                undefined,
                'inference-tts-input',
              ),
              Task.from(
                async (controller) => {
                  const combined = combineSignals(runController.signal, controller.signal);
                  await createSendTextTask(ws, combined);
                },
                undefined,
                'inference-tts-sentence',
              ),
              Task.from(
                async (controller) => {
                  const combined = combineSignals(runController.signal, controller.signal);
                  await createWsListenerTask(ws, state, combined);
                },
                undefined,
                'inference-tts-ws-listener',
              ),
              Task.from(
                async (controller) => {
                  const combined = combineSignals(runController.signal, controller.signal);
                  await createRecvTask(combined);
                },
                undefined,
                'inference-tts-recv',
              ),
            ];

            try {
              await ThrowsPromise.all(tasks.map((t) => t.result));
            } finally {
              // Mirror python finally: unblock recv and cancel all tasks.
              inputSentEvent.set();
              await resourceCleanup();
              await cancelAndWait(tasks, 5000);
              this.abortController.signal.removeEventListener('abort', onStreamAbort);
            }
            if (!runController.signal.aborted && state.handoffId !== undefined) {
              retireTtsSocket(ws, state, this.tts.pool);
            }
          } catch (e) {
            // If aborted, don't throw - let cleanup handle it
            if (e instanceof Error && e.name === 'AbortError') {
              return;
            }
            throw e;
          } finally {
            state.inUse = false;
          }
        },
        {
          timeout: this.connOptions.timeoutMs,
        },
      );
    } catch (e) {
      // Handle connection errors
      if (e instanceof Error && e.name === 'AbortError') {
        // Abort is expected during normal shutdown
        return;
      }
      throw e;
    } finally {
      // Ensure cleanup always runs (and don't leak the promise)
      await resourceCleanup();
    }
  }
}
