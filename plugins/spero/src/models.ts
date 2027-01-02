// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0

/**
 * Default base URL for the Spero REST API.
 *
 * @see https://spero.audio/docs
 */
export const DEFAULT_BASE_URL = 'https://api.spero.audio/v1';

/**
 * Required sample rate (16 kHz) for Spero WebSocket streaming STT.
 */
export const STT_SAMPLE_RATE = 16000;

/**
 * Audio channel count (mono) used by Spero STT and TTS.
 */
export const NUM_CHANNELS = 1;

/**
 * Sample rate (24 kHz) returned by Spero streaming TTS (`stream: true`).
 */
export const TTS_STREAMING_SAMPLE_RATE = 24000;

/**
 * Maximum input character length per request for streaming TTS (`stream: true`).
 */
export const TTS_MAX_STREAM_CHARS = 600;

/**
 * Supported Spero Speech-to-Text models.
 *
 * - `odesa-1-pro`: Highest accuracy ($0.09/hr)
 * - `odesa-1-fast`: Low-latency balanced model ($0.054/hr)
 * - `odesa-1-mini`: Ultra-low-cost model ($0.036/hr)
 *
 * @see https://spero.audio/speech-to-text
 */
export type STTModel = 'odesa-1-pro' | 'odesa-1-fast' | 'odesa-1-mini';

/**
 * Default Spero STT model.
 */
export const DEFAULT_STT_MODEL: STTModel = 'odesa-1-pro';

/**
 * Default Spero STT language code.
 */
export const DEFAULT_STT_LANGUAGE = 'en';

/**
 * Transcription formatting mode for Spero STT.
 */
export type STTTranscriptionMode = 'verbatim' | 'clean' | 'verbatim_latin';

/**
 * Default Spero STT transcription mode.
 */
export const DEFAULT_STT_TRANSCRIPTION_MODE: STTTranscriptionMode = 'verbatim';

/**
 * Supported Spero Text-to-Speech models (`$20.00 / 1M chars`).
 *
 * @see https://spero.audio/text-to-speech
 */
export type TTSModel = 'spero-v1';

/**
 * Default Spero TTS model.
 */
export const DEFAULT_TTS_MODEL: TTSModel = 'spero-v1';

/**
 * Supported public Spero TTS voices. Both voices support file and streaming synthesis.
 *
 * - `spero-f1`: Female, US English (default)
 * - `spero-m1`: Male, US English
 */
export type TTSVoice = 'spero-f1' | 'spero-m1';

/**
 * Default Spero TTS voice (`spero-f1`).
 */
export const DEFAULT_TTS_VOICE: TTSVoice = 'spero-f1';

/**
 * Audio response formats supported when `stream` is `true`.
 */
export type TTSStreamingResponseFormat = 'pcm' | 'wav';

/**
 * Audio response formats supported when `stream` is `false`.
 */
export type TTSFileResponseFormat = 'mp3' | 'wav' | 'flac' | 'opus' | 'pcm' | 'ulaw';

/**
 * Supported Spero TTS response formats.
 */
export type TTSResponseFormat = TTSStreamingResponseFormat | TTSFileResponseFormat;

/**
 * Supported sample rates (Hz) for file-based Spero TTS (`stream: false`).
 * Streaming TTS (`stream: true`) always outputs 24000 Hz PCM.
 */
export type TTSSampleRate = 8000 | 16000 | 24000;
