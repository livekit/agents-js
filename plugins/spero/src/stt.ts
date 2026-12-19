// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  type APIConnectOptions,
  APIConnectionError,
  APIStatusError,
  type AudioBuffer,
  AudioByteStream,
  DEFAULT_API_CONNECT_OPTIONS,
  asError,
  asLanguageCode,
  calculateAudioDurationSeconds,
  log,
  mergeFrames,
  normalizeLanguage,
  shortuuid,
  stt,
} from '@livekit/agents';
import { AudioFrame } from '@livekit/rtc-node';
import type { IncomingMessage } from 'node:http';
import { WebSocket } from 'ws';
import {
  DEFAULT_BASE_URL,
  DEFAULT_STT_LANGUAGE,
  DEFAULT_STT_MODEL,
  DEFAULT_STT_TRANSCRIPTION_MODE,
  NUM_CHANNELS,
  type STTTranscriptionMode,
  STT_SAMPLE_RATE,
} from './models.js';
import type {
  STTOptions,
  SperoSTTClientControl,
  SperoSTTServerEvent,
  SperoTranscriptionResponse,
} from './types.js';

const DRAIN_TIMEOUT_MS = 5000;
const KEEPALIVE_INTERVAL_MS = 30_000;
const DEFAULT_AUDIO_CHUNK_DURATION_MS = 100;

const VALID_TRANSCRIPTION_MODES = new Set<STTTranscriptionMode>([
  'verbatim',
  'clean',
  'verbatim_latin',
]);

const CLOSE_CODE_TO_HTTP_STATUS: Record<number, number> = {
  4400: 400,
  4401: 401,
  4402: 402,
  4429: 429,
  4503: 503,
};

const sanitizedErrorName = (error: Error): string => {
  if (error instanceof SyntaxError) return 'SyntaxError';
  if (error instanceof TypeError) return 'TypeError';
  if (error instanceof RangeError) return 'RangeError';
  if (error instanceof AggregateError) return 'AggregateError';
  return 'Error';
};

function validateSTTOptions(opts: STTOptions): void {
  if (!VALID_TRANSCRIPTION_MODES.has(opts.transcriptionMode)) {
    throw new Error(
      `Invalid transcriptionMode '${opts.transcriptionMode}'. Expected 'verbatim', 'clean', or 'verbatim_latin'.`,
    );
  }
  if (!Number.isInteger(opts.vadSilenceMs) || opts.vadSilenceMs < 200 || opts.vadSilenceMs > 3000) {
    throw new Error(
      `vadSilenceMs must be an integer between 200 and 3000, got ${opts.vadSilenceMs}`,
    );
  }
  if (!Number.isInteger(opts.partialMs) || opts.partialMs < 150 || opts.partialMs > 2000) {
    throw new Error(`partialMs must be an integer between 150 and 2000, got ${opts.partialMs}`);
  }
  if (!Number.isFinite(opts.vadRms) || opts.vadRms < 0.001 || opts.vadRms > 0.2) {
    throw new Error(`vadRms must be between 0.001 and 0.2, got ${opts.vadRms}`);
  }
  if (!Number.isFinite(opts.maxTurnInS) || opts.maxTurnInS < 3.0 || opts.maxTurnInS > 30.0) {
    throw new Error(`maxTurnInS must be between 3.0 and 30.0, got ${opts.maxTurnInS}`);
  }
  if (!Number.isInteger(opts.audioChunkDurationMs) || opts.audioChunkDurationMs < 10) {
    throw new Error(
      `audioChunkDurationMs must be an integer of at least 10, got ${opts.audioChunkDurationMs}`,
    );
  }
}

function resolveLanguageOption(language: string): string {
  const trimmed = language.trim();
  if (!trimmed) return DEFAULT_STT_LANGUAGE;
  if (trimmed.toLowerCase() === 'auto') return 'auto';
  return normalizeLanguage(trimmed);
}

function buildAuthHeaders(opts: STTOptions): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${opts.apiKey}`,
  };
  if (opts.zeroDataRetention) {
    headers['X-Data-Retention'] = 'zero';
  }
  return headers;
}

/**
 * Build the WebSocket streaming URL for Spero STT without placing credentials in query params.
 *
 * @internal
 */
export function _buildSperoSttWsUrl(opts: STTOptions): string {
  const base = opts.baseUrl.replace(/\/+$/, '');
  const url = new URL(`${base}/audio/stream`);
  if (url.protocol === 'https:') {
    url.protocol = 'wss:';
  } else if (url.protocol === 'http:') {
    url.protocol = 'ws:';
  }

  url.searchParams.set('model', opts.model);
  url.searchParams.set('language', opts.language);
  if (opts.smartFormat !== undefined) {
    url.searchParams.set('smart_format', String(opts.smartFormat));
  }
  url.searchParams.set('transcription_mode', opts.transcriptionMode);
  url.searchParams.set('vad_silence_ms', String(opts.vadSilenceMs));
  url.searchParams.set('partial_ms', String(opts.partialMs));
  url.searchParams.set('vad_rms', String(opts.vadRms));
  url.searchParams.set('max_turn_s', String(opts.maxTurnInS));
  return url.toString();
}

function toMonoAudioFrame(frame: AudioFrame): AudioFrame {
  if (frame.channels <= 1) {
    return frame;
  }
  const channels = frame.channels;
  const samplesPerChannel = frame.samplesPerChannel;
  const mono = new Int16Array(samplesPerChannel);
  for (let i = 0; i < samplesPerChannel; i++) {
    let sum = 0;
    const offset = i * channels;
    for (let ch = 0; ch < channels; ch++) {
      sum += frame.data[offset + ch]!;
    }
    mono[i] = Math.round(sum / channels);
  }
  return new AudioFrame(mono, frame.sampleRate, NUM_CHANNELS, samplesPerChannel);
}

function createWavBuffer(frame: AudioFrame): Buffer {
  const bitsPerSample = 16;
  const byteRate = (frame.sampleRate * frame.channels * bitsPerSample) / 8;
  const blockAlign = (frame.channels * bitsPerSample) / 8;
  const pcmData = Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength);

  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcmData.byteLength, 4);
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
  header.writeUInt32LE(pcmData.byteLength, 40);
  return Buffer.concat([header, pcmData]);
}

function mergeSTTOptions(base: STTOptions, override: Partial<STTOptions>): STTOptions {
  return {
    apiKey: override.apiKey ?? base.apiKey,
    baseUrl: override.baseUrl ?? base.baseUrl,
    model: override.model ?? base.model,
    language:
      override.language !== undefined ? resolveLanguageOption(override.language) : base.language,
    smartFormat: override.smartFormat !== undefined ? override.smartFormat : base.smartFormat,
    transcriptionMode: override.transcriptionMode ?? base.transcriptionMode,
    vadSilenceMs: override.vadSilenceMs ?? base.vadSilenceMs,
    partialMs: override.partialMs ?? base.partialMs,
    vadRms: override.vadRms ?? base.vadRms,
    maxTurnInS: override.maxTurnInS ?? base.maxTurnInS,
    audioChunkDurationMs: override.audioChunkDurationMs ?? base.audioChunkDurationMs,
    prompt: override.prompt !== undefined ? override.prompt : base.prompt,
    temperature: override.temperature !== undefined ? override.temperature : base.temperature,
    zeroDataRetention: override.zeroDataRetention ?? base.zeroDataRetention,
  };
}

/**
 * Spero Speech-to-Text adapter supporting real-time WebSocket streaming and batch REST recognition.
 *
 * @see https://spero.audio/speech-to-text
 *
 * @example
 * ```typescript
 * import { voice } from '@livekit/agents';
 * import * as spero from '@livekit/agents-plugin-spero';
 *
 * const session = new voice.AgentSession({
 *   stt: new spero.STT({ model: 'odesa-1-pro', language: 'en' }),
 *   // ... llm, tts, etc.
 * });
 * ```
 */
export class STT extends stt.STT {
  #opts: STTOptions;

  constructor(opts: Partial<STTOptions> = {}) {
    super({
      streaming: true,
      interimResults: true,
      manualFlush: true,
      alignedTranscript: false,
      diarization: false,
    });

    const apiKey = opts.apiKey ?? process.env.SPERO_API_KEY;
    if (!apiKey) {
      throw new Error('Spero API key is required, whether as an argument or as $SPERO_API_KEY');
    }

    const defaults: STTOptions = {
      apiKey,
      baseUrl: DEFAULT_BASE_URL,
      model: DEFAULT_STT_MODEL,
      language: DEFAULT_STT_LANGUAGE,
      transcriptionMode: DEFAULT_STT_TRANSCRIPTION_MODE,
      vadSilenceMs: 600,
      partialMs: 320,
      vadRms: 0.012,
      maxTurnInS: 16.0,
      audioChunkDurationMs: DEFAULT_AUDIO_CHUNK_DURATION_MS,
      zeroDataRetention: false,
    };

    const resolved = mergeSTTOptions(defaults, { ...opts, apiKey });
    validateSTTOptions(resolved);
    this.#opts = resolved;
  }

  override get label(): string {
    return 'spero.STT';
  }

  override get model(): string {
    return this.#opts.model;
  }

  override get provider(): string {
    return 'Spero';
  }

  /**
   * Update STT options for subsequent streams and batch recognitions.
   */
  updateOptions(opts: Partial<STTOptions>): void {
    const updated = mergeSTTOptions(this.#opts, opts);
    if (!updated.apiKey) {
      throw new Error('Spero API key cannot be empty');
    }
    validateSTTOptions(updated);
    this.#opts = updated;
  }

  protected override async _recognize(
    frame: AudioBuffer,
    abortSignal?: AbortSignal,
  ): Promise<stt.SpeechEvent> {
    const opts = this.#opts;
    const merged = mergeFrames(frame);
    const wavBuffer = createWavBuffer(merged);

    const formData = new FormData();
    formData.append(
      'file',
      new Blob([new Uint8Array(wavBuffer)], { type: 'audio/wav' }),
      'audio.wav',
    );
    formData.append('model', opts.model);
    formData.append('language', opts.language);
    formData.append('response_format', 'json');
    if (opts.smartFormat !== undefined) {
      formData.append('smart_format', String(opts.smartFormat));
    }
    formData.append('transcription_mode', opts.transcriptionMode);
    if (opts.prompt !== undefined) {
      formData.append('prompt', opts.prompt);
    }
    if (opts.temperature !== undefined) {
      formData.append('temperature', String(opts.temperature));
    }

    const url = `${opts.baseUrl.replace(/\/+$/, '')}/audio/transcriptions`;
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: buildAuthHeaders(opts),
        body: formData,
        signal: abortSignal,
      });
    } catch (error) {
      if (abortSignal?.aborted) {
        throw asError(error);
      }
      throw new APIConnectionError({
        message: sanitizedErrorName(asError(error)),
        options: { retryable: true },
      });
    }

    const requestId = response.headers.get('x-request-id') ?? shortuuid();
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new APIStatusError({
        message: `Spero STT batch request failed with status ${response.status}`,
        options: {
          statusCode: response.status,
          requestId,
        },
      });
    }

    const data = (await response.json()) as SperoTranscriptionResponse;
    const detectedLanguage = data.language ?? (opts.language === 'auto' ? '' : opts.language);

    return {
      type: stt.SpeechEventType.FINAL_TRANSCRIPT,
      requestId,
      alternatives: [
        {
          text: data.text ?? '',
          language: detectedLanguage ? normalizeLanguage(detectedLanguage) : asLanguageCode(''),
          startTime: 0,
          endTime: data.duration ?? 0,
          confidence: 0,
        },
      ],
    };
  }

  override stream(options?: { connOptions?: APIConnectOptions }): SpeechStream {
    return new SpeechStream(this, this.#opts, options?.connOptions);
  }
}

/**
 * Streaming WebSocket session for Spero Speech-to-Text (`wss://api.spero.audio/v1/audio/stream`).
 */
export class SpeechStream extends stt.SpeechStream {
  #opts: STTOptions;
  #logger = log();
  #ws: WebSocket | null = null;
  #requestId: string | undefined;
  #speaking = false;
  #currentTranscript = '';
  #speechDuration = 0;
  #reportedAudioS = 0;
  #receivedUsageEvent = false;
  #closingWs = false;
  #connectTimeout: number;

  constructor(sttInstance: STT, opts: STTOptions, connOptions?: APIConnectOptions) {
    super(sttInstance, STT_SAMPLE_RATE, connOptions);
    this.#opts = { ...opts };
    this.#connectTimeout = connOptions?.timeoutMs ?? DEFAULT_API_CONNECT_OPTIONS.timeoutMs;
  }

  override get label(): string {
    return 'spero.SpeechStream';
  }

  protected override async run(): Promise<void> {
    if (this.closed) {
      this.close();
      return;
    }

    this.#speaking = false;
    this.#currentTranscript = '';
    this.#speechDuration = 0;
    this.#reportedAudioS = 0;
    this.#receivedUsageEvent = false;
    this.#closingWs = false;

    let keepaliveInterval: NodeJS.Timeout | undefined;
    const runAbortController = new AbortController();
    const onStreamAbort = () => {
      runAbortController.abort();
      if (this.#ws?.readyState === WebSocket.OPEN) {
        this.#ws.close();
      }
    };
    this.abortSignal.addEventListener('abort', onStreamAbort, { once: true });

    try {
      this.#logger.debug('connecting to Spero STT');

      let ws: WebSocket;
      try {
        const url = _buildSperoSttWsUrl(this.#opts);
        ws = new WebSocket(url, {
          handshakeTimeout: this.#connectTimeout,
          headers: buildAuthHeaders(this.#opts),
        });
      } catch (error) {
        throw new APIConnectionError({
          message: sanitizedErrorName(asError(error)),
          options: { retryable: true },
        });
      }
      this.#ws = ws;

      ws.once('upgrade', (response: IncomingMessage) => {
        const headerValue = response.headers['x-request-id'];
        const requestId = Array.isArray(headerValue) ? headerValue[0] : headerValue;
        if (requestId) {
          this.#requestId = requestId;
          this.#logger.debug({ requestId }, 'Spero STT WebSocket connected');
        }
      });

      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          ws.off('open', onOpen);
          ws.off('unexpected-response', onUnexpectedResponse);
          ws.off('error', onError);
          runAbortController.signal.removeEventListener('abort', onAbort);
        };
        const onAbort = () => {
          cleanup();
          ws.on('error', () => {});
          ws.terminate();
          resolve();
        };
        const onOpen = () => {
          cleanup();
          resolve();
        };
        const onUnexpectedResponse = (_request: unknown, response: { statusCode?: number }) => {
          cleanup();
          ws.on('error', () => {});
          ws.close();
          const statusCode = response.statusCode ?? -1;
          reject(
            new APIStatusError({
              message: `Spero WebSocket connection rejected with status ${statusCode}`,
              options: { statusCode },
            }),
          );
        };
        const onError = (err: Error) => {
          cleanup();
          reject(
            new APIConnectionError({
              message: sanitizedErrorName(err),
              options: { retryable: true },
            }),
          );
        };

        if (runAbortController.signal.aborted) {
          onAbort();
          return;
        }
        runAbortController.signal.addEventListener('abort', onAbort, { once: true });
        ws.once('open', onOpen);
        ws.once('unexpected-response', onUnexpectedResponse);
        ws.once('error', onError);
      });

      if (runAbortController.signal.aborted || this.abortSignal.aborted) {
        return;
      }

      let firstError: unknown;
      const stopPeer = (err: unknown) => {
        if (firstError === undefined) firstError = err;
        runAbortController.abort();
        if (ws.readyState === WebSocket.OPEN) {
          ws.close();
        }
      };

      const sendPromise = this.#sendTask(ws, runAbortController.signal).catch(stopPeer);
      const recvPromise = this.#recvTask(ws).catch(stopPeer);

      keepaliveInterval = setInterval(() => {
        try {
          if (ws.readyState === WebSocket.OPEN) {
            ws.ping();
          }
        } catch {
          // ignore
        }
      }, KEEPALIVE_INTERVAL_MS);

      await Promise.all([sendPromise, recvPromise]);
      if (firstError !== undefined) throw firstError;
    } catch (error) {
      if (!this.abortSignal.aborted) {
        this.#logger.error({ error }, 'Spero STT stream error');
      }
      throw error;
    } finally {
      this.abortSignal.removeEventListener('abort', onStreamAbort);
      runAbortController.abort();
      if (keepaliveInterval) clearInterval(keepaliveInterval);
      if (this.#ws?.readyState === WebSocket.OPEN) {
        this.#ws.close();
      }
      this.#finishSpeaking(false);
      this.#ws = null;
    }

    this.close();
  }

  #sendControl(ws: WebSocket, control: SperoSTTClientControl): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(control));
    }
  }

  async #sendTask(ws: WebSocket, abortSignal: AbortSignal): Promise<void> {
    const samplesPerChunk = Math.floor((STT_SAMPLE_RATE * this.#opts.audioChunkDurationMs) / 1000);
    const audioBstream = new AudioByteStream(STT_SAMPLE_RATE, NUM_CHANNELS, samplesPerChunk);

    let hasEnded = false;
    const nextInput = async () => {
      try {
        return await this.input.next({ signal: abortSignal });
      } catch (e) {
        if (abortSignal.aborted) return undefined;
        throw e;
      }
    };

    while (true) {
      const result = await nextInput();
      if (result === undefined) return;

      if (result.done) {
        hasEnded = true;
        for (const frame of audioBstream.flush()) {
          this.#speechDuration += calculateAudioDurationSeconds(frame);
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength));
          }
        }
      } else {
        const data = result.value;
        const frames: AudioFrame[] = [];
        let flushed = false;

        if (data === SpeechStream.FLUSH_SENTINEL) {
          flushed = true;
          frames.push(...audioBstream.flush());
        } else {
          const monoFrame = toMonoAudioFrame(data);
          frames.push(...audioBstream.write(monoFrame.data));
        }

        for (const frame of frames) {
          this.#speechDuration += calculateAudioDurationSeconds(frame);
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength));
          }
        }

        if (flushed) {
          this.#sendControl(ws, { type: 'flush' });
        }
      }

      if (hasEnded) break;
    }

    if (ws.readyState === WebSocket.OPEN) {
      this.#closingWs = true;
      this.#logger.debug('sending stop control frame to Spero STT');
      this.#sendControl(ws, { type: 'stop' });

      const drainTimer = setTimeout(() => {
        this.#logger.warn(
          { drainTimeoutMs: DRAIN_TIMEOUT_MS },
          'Spero STT did not close after stop; forcing close',
        );
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CLOSING) {
          ws.terminate();
        }
      }, DRAIN_TIMEOUT_MS);
      ws.once('close', () => clearTimeout(drainTimer));
    }
  }

  #finishSpeaking(promoteInterim: boolean): void {
    if (!this.#speaking) return;

    if (promoteInterim && this.#currentTranscript) {
      this.#emitTranscript(stt.SpeechEventType.FINAL_TRANSCRIPT, this.#currentTranscript);
    }
    if (!this.queue.closed && !this.closed && !this.abortSignal.aborted) {
      this.queue.put({
        type: stt.SpeechEventType.END_OF_SPEECH,
        requestId: this.#requestId,
      });
    }
    this.#speaking = false;
    this.#currentTranscript = '';
  }

  async #recvTask(ws: WebSocket): Promise<void> {
    let pendingError: Error | undefined;
    let settled = false;

    return new Promise<void>((resolve, reject) => {
      const settle = (err?: Error) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve();
      };

      ws.on('message', (data: Buffer, isBinary: boolean) => {
        if (settled) return;
        if (isBinary) {
          this.#logger.warn('received unexpected binary message from Spero STT');
          return;
        }
        let msg: SperoSTTServerEvent;
        try {
          msg = JSON.parse(data.toString()) as SperoSTTServerEvent;
        } catch (error) {
          this.#logger.debug({ error }, 'failed to parse Spero STT message');
          return;
        }

        try {
          if (msg.type === 'error') {
            const statusCode =
              msg.status_code ??
              msg.status ??
              (typeof msg.code === 'number' ? msg.code : undefined);
            const message = msg.message ?? msg.error ?? 'Spero STT server error';
            this.#logger.error(
              { statusCode, 'lk.pii.message': message },
              'Spero STT sent an error',
            );

            if (statusCode === undefined || statusCode >= 500 || statusCode === 429) {
              pendingError =
                statusCode !== undefined
                  ? new APIStatusError({
                      message: `Spero STT error: ${message}`,
                      options: { statusCode },
                    })
                  : new APIConnectionError({
                      message: `Spero STT error: ${message}`,
                      options: { retryable: true },
                    });
              ws.close();
              return;
            }

            pendingError = new APIStatusError({
              message: `Spero STT error: ${message}`,
              options: { statusCode },
            });
            ws.close();
            return;
          }

          this.#processEvent(msg);
        } catch (error) {
          this.#logger.debug({ error }, 'failed to process Spero STT message');
        }
      });

      ws.on('close', (code: number, reason: Buffer) => {
        if (settled) return;
        const mappedStatus = CLOSE_CODE_TO_HTTP_STATUS[code];
        const isCleanClientClose =
          !pendingError &&
          mappedStatus === undefined &&
          this.#closingWs &&
          !this.closed &&
          !this.abortSignal.aborted;

        this.#finishSpeaking(isCleanClientClose);

        if (!this.#receivedUsageEvent && this.#speechDuration > 0 && !this.queue.closed) {
          this.queue.put({
            type: stt.SpeechEventType.RECOGNITION_USAGE,
            requestId: this.#requestId ?? shortuuid(),
            recognitionUsage: { audioDuration: this.#speechDuration },
          });
          this.#speechDuration = 0;
        }

        if (pendingError) {
          settle(pendingError);
          return;
        }

        if (mappedStatus !== undefined) {
          settle(
            new APIStatusError({
              message: `Spero STT connection closed with code ${code}`,
              options: { statusCode: mappedStatus },
            }),
          );
          return;
        }

        if (this.#closingWs || this.closed || this.abortSignal.aborted) {
          settle();
          return;
        }

        this.#logger.warn(
          { code, 'lk.pii.reason': reason.toString() },
          'Spero STT WebSocket closed unexpectedly',
        );
        settle(
          new APIConnectionError({
            message: `Spero STT connection closed unexpectedly (code=${code})`,
            options: { retryable: true },
          }),
        );
      });

      ws.on('error', (err: Error) => {
        if (settled) return;
        this.#finishSpeaking(false);
        if (this.closed || this.abortSignal.aborted) {
          settle();
          return;
        }
        settle(
          new APIConnectionError({
            message: sanitizedErrorName(err),
            options: { retryable: true },
          }),
        );
      });
    });
  }

  #processEvent(event: Exclude<SperoSTTServerEvent, { type: 'error' }>): void {
    switch (event.type) {
      case 'ready': {
        this.#requestId = event.request_id ?? event.session_id ?? this.#requestId ?? shortuuid();
        return;
      }

      case 'partial': {
        const text = event.text || event.stable || '';
        if (!text) return;
        this.markProviderProgress();

        if (!this.#speaking) {
          this.#speaking = true;
          if (!this.queue.closed) {
            this.queue.put({
              type: stt.SpeechEventType.START_OF_SPEECH,
              requestId: this.#requestId,
            });
          }
          this.#logger.debug('Spero STT START_OF_SPEECH');
        }

        if (this.#currentTranscript === text) return;
        this.#currentTranscript = text;
        this.#emitTranscript(stt.SpeechEventType.INTERIM_TRANSCRIPT, text, {
          audioSeconds: event.audio_s,
          latencyMs: event.latency_ms,
        });
        return;
      }

      case 'final': {
        const text = event.text ?? '';
        if (!this.#speaking && !text) return;
        this.markProviderProgress();

        if (!this.#speaking) {
          this.#speaking = true;
          if (!this.queue.closed) {
            this.queue.put({
              type: stt.SpeechEventType.START_OF_SPEECH,
              requestId: this.#requestId,
            });
          }
          this.#logger.debug('Spero STT START_OF_SPEECH');
        }

        if (text) {
          this.#emitTranscript(stt.SpeechEventType.FINAL_TRANSCRIPT, text, {
            audioSeconds: event.audio_s,
            latencyMs: event.latency_ms,
            turnId: event.turn_id,
            language: event.language,
          });
        }

        this.#speaking = false;
        this.#currentTranscript = '';
        if (!this.queue.closed) {
          this.queue.put({
            type: stt.SpeechEventType.END_OF_SPEECH,
            requestId: this.#requestId,
          });
        }
        this.#logger.debug('Spero STT END_OF_SPEECH');
        return;
      }

      case 'usage': {
        this.#receivedUsageEvent = true;
        let audioDuration = 0;
        if (typeof event.total_audio_s === 'number') {
          if (event.total_audio_s > this.#reportedAudioS) {
            audioDuration = event.total_audio_s - this.#reportedAudioS;
            this.#reportedAudioS = event.total_audio_s;
          }
        } else if (typeof event.audio_s === 'number' && event.audio_s > 0) {
          audioDuration = event.audio_s;
          this.#reportedAudioS += audioDuration;
        } else if (typeof event.duration_s === 'number' && event.duration_s > 0) {
          audioDuration = event.duration_s;
          this.#reportedAudioS += audioDuration;
        }

        if (audioDuration > 0 && !this.queue.closed) {
          this.queue.put({
            type: stt.SpeechEventType.RECOGNITION_USAGE,
            requestId: this.#requestId ?? shortuuid(),
            recognitionUsage: { audioDuration },
          });
        }
        return;
      }

      case 'session_summary': {
        this.#receivedUsageEvent = true;
        if (
          typeof event.total_audio_s === 'number' &&
          event.total_audio_s > this.#reportedAudioS &&
          !this.queue.closed
        ) {
          const remaining = event.total_audio_s - this.#reportedAudioS;
          this.#reportedAudioS = event.total_audio_s;
          this.queue.put({
            type: stt.SpeechEventType.RECOGNITION_USAGE,
            requestId: this.#requestId ?? shortuuid(),
            recognitionUsage: { audioDuration: remaining },
          });
        }
        return;
      }
    }
  }

  #emitTranscript(
    type: stt.SpeechEventType.INTERIM_TRANSCRIPT | stt.SpeechEventType.FINAL_TRANSCRIPT,
    text: string,
    extra: {
      audioSeconds?: number;
      latencyMs?: number;
      turnId?: string | number;
      language?: string;
    } = {},
  ): void {
    const lang = extra.language ?? (this.#opts.language === 'auto' ? '' : this.#opts.language);
    const metadata: Record<string, unknown> = {};
    if (extra.turnId !== undefined) metadata.turnId = extra.turnId;
    if (extra.latencyMs !== undefined) metadata.latencyMs = extra.latencyMs;
    if (extra.audioSeconds !== undefined) metadata.audioSeconds = extra.audioSeconds;

    const speechData: stt.SpeechData = {
      language: lang ? normalizeLanguage(lang) : asLanguageCode(''),
      text,
      startTime: 0,
      endTime: 0,
      confidence: 0,
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    };

    if (!this.queue.closed) {
      this.queue.put({
        type,
        requestId: this.#requestId ?? shortuuid(),
        alternatives: [speechData],
      });
    }
  }
}
