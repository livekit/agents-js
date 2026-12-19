// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { tokenize } from '@livekit/agents';
import type {
  STTModel,
  STTTranscriptionMode,
  TTSModel,
  TTSResponseFormat,
  TTSSampleRate,
  TTSStreamingResponseFormat,
  TTSVoice,
} from './models.js';

/**
 * Configuration options for Spero {@link STT}.
 */
export interface STTOptions {
  /** Spero API key. Defaults to `$SPERO_API_KEY`. */
  apiKey?: string;
  /** Base URL for the Spero REST API. Defaults to `https://api.spero.audio/v1`. */
  baseUrl: string;
  /** Spero STT model (`odesa-1-pro`, `odesa-1-fast`, or `odesa-1-mini`). */
  // eslint-disable-next-line @typescript-eslint/ban-types
  model: STTModel | (string & {});
  /** ISO language code (36 supported languages) or `'auto'`. Defaults to `'en'`. */
  language: string;
  /** Enable smart punctuation/formatting (`smart_format`). */
  smartFormat?: boolean;
  /** Transcription mode (`verbatim`, `clean`, or `verbatim_latin`). Defaults to `'verbatim'`. */
  transcriptionMode: STTTranscriptionMode;
  /** Silence duration in milliseconds to end a turn (`200`–`3000`). Defaults to `600`. */
  vadSilenceMs: number;
  /** Partial transcript emission interval in milliseconds (`150`–`2000`). Defaults to `320`. */
  partialMs: number;
  /** VAD RMS energy threshold (`0.001`–`0.2`). Defaults to `0.012`. */
  vadRms: number;
  /** Maximum turn duration in seconds (`3.0`–`30.0`). Defaults to `16.0`. */
  maxTurnInS: number;
  /** Chunk duration in milliseconds for outbound PCM16 WebSocket frames. Defaults to `100`. */
  audioChunkDurationMs: number;
  /** Optional prompt for batch REST transcription (`POST /v1/audio/transcriptions`). */
  prompt?: string;
  /** Optional sampling temperature for batch REST transcription. */
  temperature?: number;
  /** Send `X-Data-Retention: zero` header on REST and WebSocket requests. */
  zeroDataRetention: boolean;
}

/**
 * Configuration options for Spero {@link TTS}.
 */
export interface TTSOptions {
  /** Spero API key. Defaults to `$SPERO_API_KEY`. */
  apiKey?: string;
  /** Base URL for the Spero REST API. Defaults to `https://api.spero.audio/v1`. */
  baseUrl: string;
  /** Spero TTS model. Defaults to `'spero-v1'`. */
  // eslint-disable-next-line @typescript-eslint/ban-types
  model: TTSModel | (string & {});
  /** Public Spero voice (`spero-f1` or `spero-m1`). Defaults to `'spero-f1'`. */
  // eslint-disable-next-line @typescript-eslint/ban-types
  voice: TTSVoice | (string & {});
  /**
   * Output audio format. Defaults to `'pcm'`.
   *
   * @remarks
   * LiveKit `AudioFrame` playback expects uncompressed `'pcm'` (or `'wav'`, whose 44-byte header
   * is stripped automatically). Streaming mode supports `'pcm'` and `'wav'`.
   */
  responseFormat: TTSStreamingResponseFormat;
  /**
   * Enable streaming synthesis (`stream: true`). Defaults to `true`.
   *
   * @remarks
   * Streaming synthesis returns 24 kHz 16-bit signed little-endian mono PCM and omits `speed` and
   * `sample_rate` from the request body. Set `stream: false` to pass `speed` or custom
   * `sampleRate` in `synthesize()`.
   */
  stream: boolean;
  /** Playback speed (`0.9`–`1.1`). Supported only when `stream` is `false`. */
  speed?: number;
  /**
   * Output sample rate in Hz (`8000`, `16000`, or `24000`). Defaults to `24000`.
   * Streaming mode (`stream: true`) only supports `24000`.
   */
  sampleRate: TTSSampleRate;
  /** Sentence tokenizer used by {@link TTS.stream} to split streamed LLM text. */
  sentenceTokenizer: tokenize.SentenceTokenizer;
  /** Send `X-Data-Retention: zero` header on REST requests. */
  zeroDataRetention: boolean;
}

/**
 * WebSocket `ready` event emitted by Spero STT.
 */
export interface SperoSTTReadyEvent {
  type: 'ready';
  session_id?: string;
  request_id?: string;
  model?: string;
  language?: string;
}

/**
 * WebSocket `partial` transcript event emitted by Spero STT.
 */
export interface SperoSTTPartialEvent {
  type: 'partial';
  text: string;
  stable?: string;
  audio_s?: number;
  latency_ms?: number;
}

/**
 * WebSocket `final` transcript event emitted by Spero STT.
 */
export interface SperoSTTFinalEvent {
  type: 'final';
  turn_id?: string | number;
  text: string;
  audio_s?: number;
  total_audio_s?: number;
  latency_ms?: number;
  language?: string;
}

/**
 * WebSocket `usage` event emitted by Spero STT.
 */
export interface SperoSTTUsageEvent {
  type: 'usage';
  audio_s?: number;
  total_audio_s?: number;
  duration_s?: number;
}

/**
 * WebSocket `session_summary` event emitted by Spero STT.
 */
export interface SperoSTTSessionSummaryEvent {
  type: 'session_summary';
  total_audio_s?: number;
  turns?: number;
}

/**
 * WebSocket `error` event emitted by Spero STT.
 */
export interface SperoSTTErrorEvent {
  type: 'error';
  message?: string;
  error?: string;
  code?: string | number;
  status?: number;
  status_code?: number;
}

/**
 * Union of server-sent JSON events on `wss://api.spero.audio/v1/audio/stream`.
 */
export type SperoSTTServerEvent =
  | SperoSTTReadyEvent
  | SperoSTTPartialEvent
  | SperoSTTFinalEvent
  | SperoSTTUsageEvent
  | SperoSTTSessionSummaryEvent
  | SperoSTTErrorEvent;

/**
 * Client-sent JSON control frame on `wss://api.spero.audio/v1/audio/stream`.
 */
export type SperoSTTClientControl = { type: 'flush' } | { type: 'stop' };

/**
 * JSON response from `POST /v1/audio/transcriptions`.
 */
export interface SperoTranscriptionResponse {
  text: string;
  language?: string;
  duration?: number;
}

/**
 * JSON request body for `POST /v1/audio/speech`.
 */
export interface SperoTTSRequest {
  model: string;
  input: string;
  voice: string;
  response_format: TTSResponseFormat;
  stream: boolean;
  speed?: number;
  sample_rate?: TTSSampleRate;
}
