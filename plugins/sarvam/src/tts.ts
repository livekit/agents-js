// SPDX-FileCopyrightText: 2025 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  type APIConnectOptions,
  APIConnectionError,
  AudioByteStream,
  Future,
  log,
  normalizeLanguage,
  shortuuid,
  tokenize,
  tts,
} from '@livekit/agents';
import type { AudioFrame } from '@livekit/rtc-node';
import { type RawData, WebSocket } from 'ws';
import type {
  TTSLanguages,
  TTSModels,
  TTSOutputAudioCodec,
  TTSSampleRates,
  TTSSpeakers,
  TTSV2Speakers,
  TTSV3Speakers,
} from './models.js';

const SARVAM_TTS_SAMPLE_RATE = 24000;
const SARVAM_TTS_CHANNELS = 1;
const SARVAM_BASE_URL = 'https://api.sarvam.ai';
const SARVAM_WS_URL_PATH = '/text-to-speech/ws';
const MIN_SENTENCE_LENGTH = 8;

const CODEC_TO_MIME_TYPE: Record<TTSOutputAudioCodec, string> = {
  wav: 'audio/wav',
  linear16: 'audio/pcm',
  mulaw: 'audio/pcm',
  alaw: 'audio/pcm',
};

const TELEPHONY_CODECS = new Set<TTSOutputAudioCodec>(['mulaw', 'alaw']);

// ---------------------------------------------------------------------------
// Model-specific option types
// V2 supports pitch / loudness / enablePreprocessing
// V3 supports temperature (pitch, loudness, enablePreprocessing are NOT supported)
// ---------------------------------------------------------------------------

interface TTSBaseOptions {
  /** Sarvam API key. Defaults to $SARVAM_API_KEY */
  apiKey?: string;
  /**
   * Whether to use native WebSocket streaming for `stream()`.
   * Set to `false` to prefer non-streaming REST synthesis (used by Agent via TTS StreamAdapter).
   * Default: `true`.
   */
  streaming?: boolean;
  /** Target language code (BCP-47) */
  targetLanguageCode?: TTSLanguages | string;
  /** Speech pace. v2: 0.3–3.0, v3: 0.5–2.0 (default 1.0) */
  pace?: number;
  /** Output sample rate in Hz (default 24000) */
  sampleRate?: TTSSampleRates | number;
  /** Output audio codec. Defaults to `linear16`; `mulaw` and `alaw` are decoded to PCM. */
  outputAudioCodec?: TTSOutputAudioCodec;
  /** Base URL for the Sarvam API */
  baseURL?: string;
  /** Sentence tokenizer for streaming (default: basic sentence tokenizer) */
  sentenceTokenizer?: tokenize.SentenceTokenizer;
}

/**
 * Options specific to bulbul:v2, which Sarvam has deprecated — use bulbul:v3 (the default) instead.
 */
export interface TTSV2Options extends TTSBaseOptions {
  model: 'bulbul:v2';
  /** Speaker voice (v2 voices). Default: 'anushka' */
  speaker?: TTSV2Speakers | string;
  /** Pitch adjustment, -0.75 to 0.75 (v2 only) */
  pitch?: number;
  /** Loudness, 0.3 to 3.0 (v2 only) */
  loudness?: number;
  /** Enable text preprocessing (v2 only) */
  enablePreprocessing?: boolean;
}

/** Options specific to bulbul:v3, the default model */
export interface TTSV3Options extends TTSBaseOptions {
  model?: 'bulbul:v3';
  /** Speaker voice (v3 voices). Default: 'shubh' */
  speaker?: TTSV3Speakers | string;
  /** Temperature for voice variation, 0.01 to 2.0 (v3 only, default 0.6) */
  temperature?: number;
  /** Custom pronunciation dictionary ID (v3 only) */
  dictId?: string;
}

/** Combined options — `model: 'bulbul:v2'` selects the deprecated v2 model, otherwise bulbul:v3 */
export type TTSOptions = TTSV2Options | TTSV3Options;

// ---------------------------------------------------------------------------
// Resolved (internal) options — flat union of all fields
// ---------------------------------------------------------------------------

interface ResolvedTTSOptions {
  apiKey: string;
  streaming: boolean;
  model: TTSModels;
  speaker: TTSSpeakers | string;
  targetLanguageCode: string;
  pace: number;
  sampleRate: number;
  outputAudioCodec: TTSOutputAudioCodec;
  baseURL: string;
  sentenceTokenizer: tokenize.SentenceTokenizer;
  // V2 only
  pitch?: number;
  loudness?: number;
  enablePreprocessing?: boolean;
  // V3 only
  temperature?: number;
  dictId?: string;
}

// ---------------------------------------------------------------------------
// Defaults per model
// ---------------------------------------------------------------------------

const V2_DEFAULTS = {
  speaker: 'anushka' as const,
  pitch: 0,
  pace: 1.0,
  loudness: 1.0,
  enablePreprocessing: false,
};

const V3_DEFAULTS = {
  speaker: 'shubh' as const,
  pace: 1.0,
  temperature: 0.6,
};

// ---------------------------------------------------------------------------
// Resolve caller options into a fully-populated internal struct
// ---------------------------------------------------------------------------

function resolveOptions(opts: Partial<TTSOptions>): ResolvedTTSOptions {
  const apiKey = opts.apiKey ?? process.env.SARVAM_API_KEY;
  if (!apiKey) {
    throw new Error('Sarvam API key is required, whether as an argument or as $SARVAM_API_KEY');
  }

  const model: TTSModels = opts.model ?? 'bulbul:v3';
  const isV3 = model === 'bulbul:v3';

  const base: ResolvedTTSOptions = {
    apiKey,
    streaming: opts.streaming ?? true,
    model,
    speaker: opts.speaker ?? (isV3 ? V3_DEFAULTS.speaker : V2_DEFAULTS.speaker),
    targetLanguageCode: normalizeLanguage(opts.targetLanguageCode ?? 'en-IN'),
    pace: opts.pace ?? (isV3 ? V3_DEFAULTS.pace : V2_DEFAULTS.pace),
    sampleRate: opts.sampleRate ?? SARVAM_TTS_SAMPLE_RATE,
    outputAudioCodec: opts.outputAudioCodec ?? 'linear16',
    baseURL: opts.baseURL ?? SARVAM_BASE_URL,
    sentenceTokenizer:
      opts.sentenceTokenizer ??
      new tokenize.basic.SentenceTokenizer({ minSentenceLength: MIN_SENTENCE_LENGTH }),
  };

  if (isV3) {
    const v3 = opts as TTSV3Options;
    base.temperature = v3.temperature ?? V3_DEFAULTS.temperature;
    base.dictId = v3.dictId;
  } else {
    const v2 = opts as TTSV2Options;
    base.pitch = v2.pitch ?? V2_DEFAULTS.pitch;
    base.loudness = v2.loudness ?? V2_DEFAULTS.loudness;
    base.enablePreprocessing = v2.enablePreprocessing ?? V2_DEFAULTS.enablePreprocessing;
  }

  return base;
}

function codecToMimeType(codec: TTSOutputAudioCodec): string {
  return CODEC_TO_MIME_TYPE[codec];
}

function buildMuLawTable(): Int16Array {
  const table = new Int16Array(256);
  for (let i = 0; i < 256; i++) {
    const u = ~i & 0xff;
    const sign = u & 0x80 ? -1 : 1;
    const exponent = (u >> 4) & 0x07;
    const mantissa = u & 0x0f;
    const sample = ((mantissa << 3) + 0x84) << exponent;
    table[i] = sign * (sample - 0x84);
  }
  return table;
}

function buildALawTable(): Int16Array {
  const table = new Int16Array(256);
  for (let i = 0; i < 256; i++) {
    const a = i ^ 0x55;
    const sign = a & 0x80 ? 1 : -1;
    const exponent = (a >> 4) & 0x07;
    const mantissa = a & 0x0f;
    const sample =
      exponent === 0 ? (mantissa << 4) + 8 : ((mantissa << 4) + 0x108) << (exponent - 1);
    table[i] = sign * sample;
  }
  return table;
}

const MULAW_TABLE = buildMuLawTable();
const ALAW_TABLE = buildALawTable();

function decodeTelephony(codec: TTSOutputAudioCodec, data: Buffer): Buffer {
  const table = codec === 'mulaw' ? MULAW_TABLE : ALAW_TABLE;
  const pcm = Buffer.allocUnsafe(data.byteLength * 2);
  for (let i = 0; i < data.byteLength; i++) {
    pcm.writeInt16LE(table[data[i]!]!, i * 2);
  }
  return pcm;
}

function decodeAudio(codec: TTSOutputAudioCodec, data: Buffer): Buffer {
  const mimeType = codecToMimeType(codec);
  if (TELEPHONY_CODECS.has(codec)) {
    return decodeTelephony(codec, data);
  }
  if (mimeType === 'audio/wav') {
    return data.subarray(44);
  }
  return data;
}

function isClosedTransportError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /close|closing|closed|not open/i.test(message);
}

function sendWsJson(ws: WebSocket, payload: unknown, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  if (ws.readyState !== WebSocket.OPEN) {
    throw new APIConnectionError({ message: 'Sarvam TTS WebSocket is closed' });
  }

  return new Promise<void>((resolve, reject) => {
    ws.send(JSON.stringify(payload), (error) => {
      if (!error || signal.aborted) {
        resolve();
        return;
      }
      reject(error);
    });
  });
}

// ---------------------------------------------------------------------------
// Build the API request body — only sends model-relevant fields
// ---------------------------------------------------------------------------

function buildRequestBody(text: string, opts: ResolvedTTSOptions): Record<string, unknown> {
  const body: Record<string, unknown> = {
    text,
    target_language_code: opts.targetLanguageCode,
    speaker: opts.speaker,
    model: opts.model,
    pace: opts.pace,
    speech_sample_rate: String(opts.sampleRate),
    output_audio_codec: opts.outputAudioCodec,
  };

  if (opts.model === 'bulbul:v3') {
    if (opts.temperature != null) body.temperature = opts.temperature;
    if (opts.dictId != null) body.dict_id = opts.dictId;
  } else {
    if (opts.pitch != null) body.pitch = opts.pitch;
    if (opts.loudness != null) body.loudness = opts.loudness;
    if (opts.enablePreprocessing != null) body.enable_preprocessing = opts.enablePreprocessing;
  }

  return body;
}

// ---------------------------------------------------------------------------
// Build WS config message (sent as first message after connection)
// ---------------------------------------------------------------------------

function buildWsConfigMessage(opts: ResolvedTTSOptions): Record<string, unknown> {
  const data: Record<string, unknown> = {
    target_language_code: opts.targetLanguageCode,
    speaker: opts.speaker,
    model: opts.model,
    pace: opts.pace,
    speech_sample_rate: String(opts.sampleRate),
    output_audio_codec: opts.outputAudioCodec,
  };

  if (opts.model === 'bulbul:v3') {
    if (opts.temperature != null) data.temperature = opts.temperature;
    if (opts.dictId != null) data.dict_id = opts.dictId;
  } else {
    if (opts.pitch != null) data.pitch = opts.pitch;
    if (opts.loudness != null) data.loudness = opts.loudness;
    if (opts.enablePreprocessing != null) data.enable_preprocessing = opts.enablePreprocessing;
  }

  return { type: 'config', data };
}

// ---------------------------------------------------------------------------
// TTS class
// ---------------------------------------------------------------------------

export class TTS extends tts.TTS {
  #opts: ResolvedTTSOptions;
  label = 'sarvam.TTS';

  /**
   * Create a new instance of Sarvam AI TTS.
   *
   * @remarks
   * `apiKey` must be set to your Sarvam API key, either using the argument or by setting the
   * `SARVAM_API_KEY` environment variable.
   */
  constructor(opts: Partial<TTSOptions> = {}) {
    const resolved = resolveOptions(opts);
    super(resolved.sampleRate, SARVAM_TTS_CHANNELS, { streaming: resolved.streaming });
    this.#opts = resolved;
  }

  /**
   * Update TTS options after initialization.
   *
   * @remarks
   * When the model changes, only truly shared fields (apiKey,
   * targetLanguageCode, pace, sampleRate, baseURL) carry over.
   * Model-specific fields (speaker, pitch, loudness, temperature,
   * dictId, enablePreprocessing) are dropped so resolveOptions re-applies
   * the correct defaults for the new model.
   */
  updateOptions(opts: Partial<TTSOptions>) {
    const modelChanging = opts.model != null && opts.model !== this.#opts.model;

    const base: Partial<TTSOptions> = modelChanging
      ? {
          apiKey: this.#opts.apiKey,
          streaming: this.#opts.streaming,
          targetLanguageCode: this.#opts.targetLanguageCode as TTSLanguages,
          pace: this.#opts.pace,
          sampleRate: this.#opts.sampleRate as TTSSampleRates,
          outputAudioCodec: this.#opts.outputAudioCodec,
          baseURL: this.#opts.baseURL,
          sentenceTokenizer: this.#opts.sentenceTokenizer,
        }
      : ({ ...this.#opts } as Partial<TTSOptions>);

    this.#opts = resolveOptions({ ...base, ...opts } as TTSOptions);
  }

  /**
   * Synthesize text to audio using Sarvam AI TTS.
   *
   * @param text - Text to synthesize (max 2500 chars for v3, 1500 for v2)
   * @param connOptions - API connection options
   * @param abortSignal - Abort signal for cancellation
   * @returns A chunked stream of synthesized audio
   */
  synthesize(
    text: string,
    connOptions?: APIConnectOptions,
    abortSignal?: AbortSignal,
  ): ChunkedStream {
    return new ChunkedStream(this, text, this.#opts, connOptions, abortSignal);
  }

  stream(): tts.SynthesizeStream {
    if (!this.capabilities.streaming) {
      throw new Error(
        'Sarvam TTS streaming is disabled (`streaming: false`). Use synthesize() for REST or wrap with tts.StreamAdapter for streaming behavior.',
      );
    }
    return new SynthesizeStream(this, this.#opts);
  }
}

// ---------------------------------------------------------------------------
// Chunked stream (non-streaming synthesis)
// ---------------------------------------------------------------------------

/** Chunked stream for Sarvam AI TTS that processes a single synthesis request. */
export class ChunkedStream extends tts.ChunkedStream {
  label = 'sarvam.ChunkedStream';
  private opts: ResolvedTTSOptions;

  /** @internal */
  constructor(
    tts: TTS,
    text: string,
    opts: ResolvedTTSOptions,
    connOptions?: APIConnectOptions,
    abortSignal?: AbortSignal,
  ) {
    super(text, tts, connOptions, abortSignal);
    this.opts = opts;
  }

  protected async run() {
    const requestId = shortuuid();

    const response = await fetch(`${this.opts.baseURL}/text-to-speech`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'api-subscription-key': this.opts.apiKey,
      },
      body: JSON.stringify(buildRequestBody(this.inputText, this.opts)),
      signal: this.abortSignal,
    });

    if (!response.ok) {
      const errorBody = await response.text();
      throw new Error(`Sarvam TTS API error ${response.status}: ${errorBody}`);
    }

    const data = (await response.json()) as { audios: string[] };
    const audioBase64 = data.audios[0];
    if (!audioBase64) {
      throw new Error('Sarvam TTS returned empty audio');
    }

    const raw = Buffer.from(audioBase64, 'base64');
    const pcmData = decodeAudio(this.opts.outputAudioCodec, raw);

    const audioByteStream = new AudioByteStream(this.opts.sampleRate, SARVAM_TTS_CHANNELS);
    const frames = [...audioByteStream.write(pcmData), ...audioByteStream.flush()];

    let lastFrame: AudioFrame | undefined;
    const sendLastFrame = (segmentId: string, final: boolean) => {
      if (lastFrame) {
        this.queue.put({ requestId, segmentId, frame: lastFrame, final });
        lastFrame = undefined;
      }
    };

    for (const frame of frames) {
      sendLastFrame(requestId, false);
      lastFrame = frame;
    }
    sendLastFrame(requestId, true);

    this.queue.close();
  }
}

// ---------------------------------------------------------------------------
// WebSocket streaming synthesis
// ---------------------------------------------------------------------------

export class SynthesizeStream extends tts.SynthesizeStream {
  private opts: ResolvedTTSOptions;
  #logger = log();
  label = 'sarvam.SynthesizeStream';

  constructor(tts: TTS, opts: ResolvedTTSOptions) {
    super(tts);
    this.opts = opts;
  }

  private async closeWebSocket(ws: WebSocket): Promise<void> {
    try {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'flush' }));

        try {
          await new Promise<void>((resolve) => {
            const timeout = setTimeout(() => resolve(), 1000);

            ws.once('message', () => {
              clearTimeout(timeout);
              resolve();
            });
            ws.once('close', () => {
              clearTimeout(timeout);
              resolve();
            });
            ws.once('error', () => {
              clearTimeout(timeout);
              resolve();
            });
          });
        } catch {
          // Ignore timeout or other errors during close sequence
        }
      }
    } catch (e) {
      this.#logger.warn({ error: e }, 'failed to complete WebSocket close handshake');
    } finally {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    }
  }

  protected async run() {
    const requestId = shortuuid();
    const segmentId = shortuuid();
    const tokenizer = this.opts.sentenceTokenizer.stream();

    // Build WS URL: wss://api.sarvam.ai/text-to-speech/ws?model=...&send_completion_event=true
    const wsBaseUrl = this.opts.baseURL.replace(/^http/, 'ws');
    const url = new URL(`${wsBaseUrl}${SARVAM_WS_URL_PATH}`);
    url.searchParams.set('model', this.opts.model);
    url.searchParams.set('send_completion_event', 'true');

    const ws = new WebSocket(url, {
      headers: {
        'api-subscription-key': this.opts.apiKey,
      },
    });

    await new Promise<void>((resolve, reject) => {
      const onOpen = () => {
        cleanup();
        resolve();
      };
      const onError = (error: Error) => {
        cleanup();
        reject(new Error(`Sarvam TTS WS connection error: ${error.message}`));
      };
      const onClose = (code: number) => {
        cleanup();
        reject(new Error(`Sarvam TTS WS closed during connect: ${code}`));
      };
      const cleanup = () => {
        ws.removeListener('open', onOpen);
        ws.removeListener('error', onError);
        ws.removeListener('close', onClose);
      };
      ws.on('open', onOpen);
      ws.on('error', onError);
      ws.on('close', onClose);
    });

    // Send config message immediately after connection. This always includes
    // output_audio_codec so Sarvam does not fall back to model-specific defaults.
    await sendWsJson(ws, buildWsConfigMessage(this.opts), this.abortController.signal);

    const inputTask = async () => {
      for await (const data of this.input) {
        if (data === SynthesizeStream.FLUSH_SENTINEL) {
          tokenizer.flush();
          continue;
        }
        tokenizer.pushText(data);
      }
      tokenizer.endInput();
      tokenizer.close();
    };

    const sendTask = async () => {
      for await (const event of tokenizer) {
        if (this.abortController.signal.aborted) break;

        const text = event.token;
        this.markStarted();
        await sendWsJson(ws, { type: 'text', data: { text } }, this.abortController.signal);
      }

      if (!this.abortController.signal.aborted) {
        await sendWsJson(ws, { type: 'flush' }, this.abortController.signal);
      }
    };

    const receiveDone = new Future<void>();
    const bstream = new AudioByteStream(this.opts.sampleRate, SARVAM_TTS_CHANNELS);
    let lastFrame: AudioFrame | undefined;
    let audioQueued = false;

    const sendLastFrame = (final: boolean) => {
      if (lastFrame && !this.queue.closed) {
        this.queue.put({ requestId, segmentId, frame: lastFrame, final });
        audioQueued = true;
        lastFrame = undefined;
      }
    };

    const drain = () => {
      if (receiveDone.done) return;
      if (!this.abortSignal.aborted) {
        for (const frame of bstream.flush()) {
          sendLastFrame(false);
          lastFrame = frame;
        }
        sendLastFrame(true);

        if (!this.queue.closed) {
          this.queue.put(SynthesizeStream.END_OF_STREAM);
        }
      }
      receiveDone.resolve();
    };

    const onMessage = (data: RawData) => {
      if (receiveDone.done || this.abortSignal.aborted) return;
      let msg: { type: string; data?: Record<string, unknown> };
      try {
        msg = JSON.parse(data.toString());
      } catch {
        this.#logger.warn('Sarvam WS: received non-JSON message');
        return;
      }

      switch (msg.type) {
        case 'audio': {
          const audioB64 = (msg.data?.audio as string) ?? '';
          if (!audioB64) break;

          try {
            const raw = Buffer.from(audioB64, 'base64');
            const pcm = decodeAudio(this.opts.outputAudioCodec, raw);
            for (const frame of bstream.write(pcm)) {
              sendLastFrame(false);
              lastFrame = frame;
            }
          } catch (error) {
            receiveDone.reject(error instanceof Error ? error : new Error(String(error)));
          }
          break;
        }

        case 'event':
          if (msg.data?.event_type === 'final') drain();
          break;

        case 'error': {
          const errMsg = (msg.data?.message as string) ?? 'Unknown Sarvam WS error';
          const errCode = msg.data?.code as number | undefined;
          receiveDone.reject(new Error(`Sarvam WS error ${errCode ?? ''}: ${errMsg}`));
          break;
        }
      }
    };

    ws.on('message', onMessage);
    ws.once('close', (code) => {
      if (receiveDone.done) return;
      if (audioQueued) {
        drain();
        return;
      }
      // Nothing reached the output, so fail the attempt and let the base class replay the input.
      receiveDone.reject(new Error(`Sarvam TTS WS closed before audio: ${code}`));
    });
    ws.on('error', (error) => {
      if (receiveDone.done) return;
      if (this.abortSignal.aborted && isClosedTransportError(error)) {
        receiveDone.resolve();
        return;
      }
      receiveDone.reject(error);
    });

    // A closed stream wants no more audio: stop waiting for the provider and drop the socket.
    const onAbort = () => {
      if (!receiveDone.done) receiveDone.resolve();
      if (ws.readyState === WebSocket.OPEN) ws.close();
    };
    if (this.abortSignal.aborted) onAbort();
    else this.abortSignal.addEventListener('abort', onAbort, { once: true });

    const tasks = [inputTask(), sendTask(), receiveDone.await];
    try {
      await Promise.all(tasks);
    } catch (e) {
      // Disable output from this attempt before the socket acknowledges the close.
      if (!receiveDone.done) receiveDone.resolve();
      if (!this.input.closed) this.input.close();
      tokenizer.close();
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
      await Promise.allSettled(tasks);

      if (this.abortController.signal.aborted) return;
      const msg = e instanceof Error ? e.message : String(e);
      throw new APIConnectionError({ message: `Sarvam TTS streaming failed: ${msg}` });
    } finally {
      this.abortSignal.removeEventListener('abort', onAbort);
      ws.off('message', onMessage);
      tokenizer.close();
      await this.closeWebSocket(ws);
    }
  }
}
