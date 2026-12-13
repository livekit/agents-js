// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  type APIConnectOptions,
  APIConnectionError,
  APIError,
  APIStatusError,
  APITimeoutError,
  AsyncIterableQueue,
  AudioByteStream,
  DEFAULT_API_CONNECT_OPTIONS,
  asError,
  log,
  shortuuid,
  tokenize,
  tts,
} from '@livekit/agents';
import type { AudioFrame } from '@livekit/rtc-node';
import {
  DEFAULT_BASE_URL,
  DEFAULT_TTS_MODEL,
  DEFAULT_TTS_VOICE,
  NUM_CHANNELS,
  type TTSSampleRate,
  type TTSStreamingResponseFormat,
  TTS_MAX_STREAM_CHARS,
  TTS_STREAMING_SAMPLE_RATE,
} from './models.js';
import type { SperoTTSRequest, TTSOptions } from './types.js';

const VALID_SAMPLE_RATES = new Set<number>([8000, 16000, 24000]);
const VALID_STREAMING_FORMATS = new Set<TTSStreamingResponseFormat>(['pcm', 'wav']);
const FRAME_DURATION_MS = 20;

const sanitizedErrorName = (error: Error): string => {
  if (error instanceof SyntaxError) return 'SyntaxError';
  if (error instanceof TypeError) return 'TypeError';
  if (error instanceof RangeError) return 'RangeError';
  if (error instanceof AggregateError) return 'AggregateError';
  return 'Error';
};

function validateTTSOptions(opts: TTSOptions): void {
  if (!VALID_SAMPLE_RATES.has(opts.sampleRate)) {
    throw new Error(`Spero TTS sampleRate must be 8000, 16000, or 24000, got ${opts.sampleRate}`);
  }
  if (!VALID_STREAMING_FORMATS.has(opts.responseFormat)) {
    throw new Error(
      `Spero TTS responseFormat must be 'pcm' or 'wav' for LiveKit playback, got ${opts.responseFormat}`,
    );
  }
  if (opts.stream && opts.sampleRate !== TTS_STREAMING_SAMPLE_RATE) {
    throw new Error(
      `Spero streaming TTS only supports sampleRate ${TTS_STREAMING_SAMPLE_RATE}; set stream: false for ${opts.sampleRate} Hz`,
    );
  }
  if (opts.speed !== undefined) {
    if (!Number.isFinite(opts.speed) || opts.speed < 0.9 || opts.speed > 1.1) {
      throw new Error(`Spero TTS speed must be between 0.9 and 1.1, got ${opts.speed}`);
    }
    if (opts.stream) {
      log().warn('Spero TTS speed is only supported when stream is false; omitting speed');
    }
  }
}

function buildAuthHeaders(opts: TTSOptions): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${opts.apiKey}`,
    'Content-Type': 'application/json',
  };
  if (opts.zeroDataRetention) {
    headers['X-Data-Retention'] = 'zero';
  }
  return headers;
}

/**
 * Build the JSON body for `POST /v1/audio/speech`.
 *
 * @remarks
 * Per the Spero wire protocol, `speed` and `sample_rate` are strictly omitted when `stream` is
 * `true`.
 *
 * @internal
 */
export function _buildSperoTtsPayload(
  opts: TTSOptions,
  text: string,
  stream = opts.stream,
): SperoTTSRequest {
  const payload: SperoTTSRequest = {
    model: opts.model,
    input: text,
    voice: opts.voice,
    response_format: opts.responseFormat,
    stream,
  };

  if (!stream) {
    if (opts.speed !== undefined) {
      payload.speed = opts.speed;
    }
    if (opts.sampleRate !== undefined) {
      payload.sample_rate = opts.sampleRate;
    }
  }

  return payload;
}

function splitLongParagraph(paragraph: string, maxChars: number): string[] {
  const chunks: string[] = [];
  const sentences = paragraph.split(/(?<=[.!?])\s+/);
  let current = '';

  const pushWordSplit = (segment: string) => {
    const words = segment.split(/\s+/).filter(Boolean);
    let buf = '';
    for (const word of words) {
      if (word.length > maxChars) {
        if (buf) {
          chunks.push(buf);
          buf = '';
        }
        for (let i = 0; i < word.length; i += maxChars) {
          chunks.push(word.slice(i, i + maxChars));
        }
        continue;
      }
      const next = buf ? `${buf} ${word}` : word;
      if (next.length > maxChars) {
        chunks.push(buf);
        buf = word;
      } else {
        buf = next;
      }
    }
    if (buf) {
      chunks.push(buf);
    }
  };

  for (const sentence of sentences) {
    if (!sentence) continue;
    if (sentence.length > maxChars) {
      if (current) {
        chunks.push(current);
        current = '';
      }
      pushWordSplit(sentence);
      continue;
    }
    const next = current ? `${current} ${sentence}` : sentence;
    if (next.length > maxChars) {
      chunks.push(current);
      current = sentence;
    } else {
      current = next;
    }
  }

  if (current) {
    chunks.push(current);
  }
  return chunks;
}

/**
 * Split text into single-paragraph chunks of at most `maxChars` characters for Spero streaming TTS.
 *
 * @internal
 */
export function _splitTextForStreaming(text: string, maxChars = TTS_MAX_STREAM_CHARS): string[] {
  const chunks: string[] = [];
  const paragraphs = text.split(/\r?\n+/);
  for (const raw of paragraphs) {
    const paragraph = raw.trim();
    if (!paragraph) continue;
    if (paragraph.length <= maxChars) {
      chunks.push(paragraph);
    } else {
      chunks.push(...splitLongParagraph(paragraph, maxChars));
    }
  }
  return chunks;
}

function findWavDataOffset(header: Uint8Array): number {
  if (
    header.length >= 12 &&
    header[0] === 0x52 && // R
    header[1] === 0x49 && // I
    header[2] === 0x46 && // F
    header[3] === 0x46 && // F
    header[8] === 0x57 && // W
    header[9] === 0x41 && // A
    header[10] === 0x56 && // V
    header[11] === 0x45 // E
  ) {
    let offset = 12;
    while (offset + 8 <= header.length) {
      const id0 = header[offset];
      const id1 = header[offset + 1];
      const id2 = header[offset + 2];
      const id3 = header[offset + 3];
      if (id0 === 0x64 && id1 === 0x61 && id2 === 0x74 && id3 === 0x61) {
        return offset + 8;
      }
      const size =
        header[offset + 4]! |
        (header[offset + 5]! << 8) |
        (header[offset + 6]! << 16) |
        (header[offset + 7]! << 24);
      offset += 8 + Math.max(0, size);
    }
    return Math.min(44, header.length);
  }
  return 0;
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => void,
  message: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          onTimeout();
          reject(new APITimeoutError({ message }));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function* fetchSpeechPcmChunks(
  opts: TTSOptions,
  text: string,
  options: {
    signal: AbortSignal;
    timeoutMs: number;
    onRequestId?: (requestId: string) => void;
  },
): AsyncGenerator<Uint8Array> {
  const url = `${opts.baseUrl.replace(/\/+$/, '')}/audio/speech`;
  const controller = new AbortController();
  const combinedSignal = AbortSignal.any([options.signal, controller.signal]);
  const payload = _buildSperoTtsPayload(opts, text, opts.stream);

  let response: Response;
  try {
    response = await withTimeout(
      fetch(url, {
        method: 'POST',
        headers: buildAuthHeaders(opts),
        body: JSON.stringify(payload),
        signal: combinedSignal,
      }),
      options.timeoutMs,
      () => controller.abort(),
      'Spero TTS request timed out',
    );
  } catch (error) {
    if (error instanceof APIError) throw error;
    if (options.signal.aborted) return;
    throw new APIConnectionError({
      message: sanitizedErrorName(asError(error)),
      options: { retryable: true },
    });
  }

  const requestId = response.headers.get('x-request-id');
  if (requestId) {
    options.onRequestId?.(requestId);
  }

  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new APIStatusError({
      message: `Spero TTS request failed with status ${response.status}`,
      options: { statusCode: response.status, requestId },
    });
  }

  if (!response.body) {
    throw new APIConnectionError({
      message: 'Spero TTS response body is empty',
      options: { retryable: true },
    });
  }

  const reader = response.body.getReader();
  let wavHeaderHandled = opts.responseFormat !== 'wav';
  let pendingHeaderBytes = new Uint8Array(0);

  try {
    while (true) {
      const { done, value } = await withTimeout(
        reader.read(),
        options.timeoutMs,
        () => controller.abort(),
        'Spero TTS stream read timed out',
      );
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      if (!wavHeaderHandled) {
        const combined = new Uint8Array(pendingHeaderBytes.length + value.length);
        combined.set(pendingHeaderBytes, 0);
        combined.set(value, pendingHeaderBytes.length);

        if (combined.length < 44) {
          pendingHeaderBytes = combined;
          continue;
        }
        const offset = findWavDataOffset(combined);
        wavHeaderHandled = true;
        pendingHeaderBytes = new Uint8Array(0);
        const pcm = combined.subarray(offset);
        if (pcm.byteLength > 0) yield pcm;
      } else {
        yield value;
      }
    }

    if (!wavHeaderHandled && pendingHeaderBytes.byteLength > 0) {
      const offset = findWavDataOffset(pendingHeaderBytes);
      const pcm = pendingHeaderBytes.subarray(offset);
      if (pcm.byteLength > 0) yield pcm;
    }
  } catch (error) {
    if (error instanceof APIError) throw error;
    if (options.signal.aborted) return;
    throw new APIConnectionError({
      message: sanitizedErrorName(asError(error)),
      options: { retryable: true },
    });
  } finally {
    controller.abort();
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

type AudioQueue = Pick<AsyncIterableQueue<tts.SynthesizedAudio>, 'closed' | 'put'>;

const notRetryable = (error: APIError): APIError => {
  const options = { body: error.body, retryable: false };
  if (error instanceof APIStatusError) {
    return new APIStatusError({
      message: error.message,
      options: { ...options, statusCode: error.statusCode, requestId: error.requestId },
    });
  }
  if (error instanceof APITimeoutError) {
    return new APITimeoutError({ message: error.message, options });
  }
  if (error instanceof APIConnectionError) {
    return new APIConnectionError({ message: error.message, options });
  }
  return new APIError(error.message, options);
};

class FrameEmitter {
  #queue: AudioQueue;
  #requestId: string;
  #sampleRate: number;
  #resumeMode: boolean;
  #held?: { frame: AudioFrame; segmentId: string };
  #emittedAny = false;

  constructor(
    queue: AudioQueue,
    requestId: string,
    sampleRate: number,
    options: { resumeMode?: boolean } = {},
  ) {
    this.#queue = queue;
    this.#requestId = requestId;
    this.#sampleRate = sampleRate;
    this.#resumeMode = options.resumeMode ?? false;
  }

  get emittedAny(): boolean {
    return this.#emittedAny;
  }

  async play(
    chunks: AsyncIterable<Uint8Array>,
    segmentId: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    const samplesPerFrame = Math.floor((this.#sampleRate * FRAME_DURATION_MS) / 1000);
    const bytes = new AudioByteStream(this.#sampleRate, NUM_CHANNELS, samplesPerFrame);
    const priorHeld = this.#held;
    let emittedCurrentChunk = false;

    const pushFrame = (frame: AudioFrame) => {
      const releasingCurrentChunk = this.#held !== undefined && this.#held !== priorHeld;
      if (this.#release() && releasingCurrentChunk) {
        emittedCurrentChunk = true;
      }
      this.#held = { frame, segmentId };
    };

    try {
      for await (const chunk of chunks) {
        if (signal.aborted) return false;
        for (const frame of bytes.write(chunk)) {
          pushFrame(frame);
        }
      }
    } catch (error) {
      if (signal.aborted) return false;
      // Discard any held frame from this failed attempt while preserving any held frame
      // from a prior succeeded chunk.
      if (this.#held !== priorHeld) {
        this.#held = undefined;
      }
      const alreadyEmitted = this.#resumeMode ? emittedCurrentChunk : this.#emittedAny;
      if (alreadyEmitted && error instanceof APIError && error.retryable) {
        throw notRetryable(error);
      }
      throw error;
    }

    for (const frame of bytes.flush()) {
      pushFrame(frame);
    }
    return true;
  }

  endSegment(): void {
    this.#release(true);
  }

  #release(final = false): boolean {
    const held = this.#held;
    if (!held) return false;
    this.#held = undefined;
    if (this.#queue.closed) return false;
    this.#emittedAny = true;
    this.#queue.put({
      requestId: this.#requestId,
      segmentId: held.segmentId,
      frame: held.frame,
      final,
    });
    return true;
  }
}

/**
 * Spero Text-to-Speech adapter using `POST /v1/audio/speech`.
 *
 * @see https://spero.audio/text-to-speech
 *
 * @example
 * ```typescript
 * import { voice } from '@livekit/agents';
 * import * as spero from '@livekit/agents-plugin-spero';
 *
 * const session = new voice.AgentSession({
 *   tts: new spero.TTS({ model: 'spero-v1', voice: 'spero-f1' }),
 *   // ... stt, llm, etc.
 * });
 * ```
 */
export class TTS extends tts.TTS {
  #opts: TTSOptions;
  label = 'spero.TTS';

  constructor(opts: Partial<TTSOptions> = {}) {
    const apiKey = opts.apiKey ?? process.env.SPERO_API_KEY;
    if (!apiKey) {
      throw new Error('Spero API key is required, whether as an argument or as $SPERO_API_KEY');
    }

    const stream = opts.stream ?? true;
    const sampleRate: TTSSampleRate = opts.sampleRate ?? TTS_STREAMING_SAMPLE_RATE;

    const resolved: TTSOptions = {
      apiKey,
      baseUrl: opts.baseUrl ?? DEFAULT_BASE_URL,
      model: opts.model ?? DEFAULT_TTS_MODEL,
      voice: opts.voice ?? DEFAULT_TTS_VOICE,
      responseFormat: opts.responseFormat ?? 'pcm',
      stream,
      speed: opts.speed,
      sampleRate,
      sentenceTokenizer: opts.sentenceTokenizer ?? new tokenize.basic.SentenceTokenizer(),
      zeroDataRetention: opts.zeroDataRetention ?? false,
    };

    validateTTSOptions(resolved);
    super(resolved.sampleRate, NUM_CHANNELS, { streaming: true });
    this.#opts = resolved;
  }

  override get model(): string {
    return this.#opts.model;
  }

  override get provider(): string {
    return 'Spero';
  }

  /**
   * Update TTS options for subsequent streams and syntheses.
   */
  updateOptions(
    opts: Partial<
      Pick<
        TTSOptions,
        'model' | 'voice' | 'speed' | 'responseFormat' | 'stream' | 'zeroDataRetention'
      >
    >,
  ): void {
    const updated: TTSOptions = {
      ...this.#opts,
      ...opts,
    };
    validateTTSOptions(updated);
    this.#opts = updated;
  }

  override synthesize(
    text: string,
    connOptions?: APIConnectOptions,
    abortSignal?: AbortSignal,
  ): ChunkedStream {
    return new ChunkedStream(this, text, { ...this.#opts }, connOptions, abortSignal);
  }

  override stream(options?: { connOptions?: APIConnectOptions }): SynthesizeStream {
    return new SynthesizeStream(this, { ...this.#opts }, options?.connOptions);
  }
}

/**
 * One-shot Spero TTS stream for synthesizing a single text input.
 */
export class ChunkedStream extends tts.ChunkedStream {
  label = 'spero.ChunkedStream';
  #opts: TTSOptions;
  #timeoutMs: number;

  constructor(
    ttsInstance: TTS,
    text: string,
    opts: TTSOptions,
    connOptions?: APIConnectOptions,
    abortSignal?: AbortSignal,
  ) {
    super(text, ttsInstance, connOptions, abortSignal);
    this.#opts = opts;
    this.#timeoutMs = (connOptions ?? DEFAULT_API_CONNECT_OPTIONS).timeoutMs;
  }

  protected override async run(): Promise<void> {
    const requestId = shortuuid();
    const segmentId = requestId;
    const emitter = new FrameEmitter(this.queue, requestId, this.#opts.sampleRate);
    const chunksToSpeak = this.#opts.stream
      ? _splitTextForStreaming(this.inputText, TTS_MAX_STREAM_CHARS)
      : this.inputText.trim()
        ? [this.inputText]
        : [];

    for (const chunkText of chunksToSpeak) {
      if (this.abortSignal.aborted) return;
      const audioChunks = fetchSpeechPcmChunks(this.#opts, chunkText, {
        signal: this.abortSignal,
        timeoutMs: this.#timeoutMs,
      });
      if (!(await emitter.play(audioChunks, segmentId, this.abortSignal))) {
        return;
      }
    }
    emitter.endSegment();
  }
}

type Work = { kind: 'chunk'; segmentId: string; text: string } | { kind: 'segmentEnd' };

/**
 * Streaming Spero TTS session that tokenizes input into sentences (and `<= 600` char paragraphs)
 * and streams 24 kHz 16-bit PCM audio frames as they arrive.
 */
export class SynthesizeStream extends tts.SynthesizeStream {
  label = 'spero.SynthesizeStream';
  protected override readonly inputRetryMode = 'resume';
  #opts: TTSOptions;
  #work = new AsyncIterableQueue<Work>();
  #inputFailure?: { error: unknown };
  #current?: Work;
  #emitter: FrameEmitter;

  constructor(ttsInstance: TTS, opts: TTSOptions, connOptions?: APIConnectOptions) {
    super(ttsInstance, connOptions);
    this.#opts = opts;
    this.#emitter = new FrameEmitter(this.queue, shortuuid(), opts.sampleRate, {
      resumeMode: true,
    });
    this.abortSignal.addEventListener(
      'abort',
      () => {
        if (!this.#work.closed) this.#work.close();
      },
      { once: true },
    );
    void this.#readInput();
  }

  protected override async run(): Promise<void> {
    while (!this.abortSignal.aborted && !this.#inputFailure) {
      if (!this.#current) {
        const next = await this.#work.next();
        if (next.done) break;
        this.#current = next.value;
      }

      if (this.#current.kind === 'segmentEnd') {
        this.#emitter.endSegment();
      } else {
        const completed = await this.#synthesizeChunk(this.#current.text, this.#current.segmentId);
        if (!completed) return;
      }
      this.#current = undefined;
    }

    if (this.#inputFailure) {
      throw this.#inputFailure.error;
    }

    if (!this.abortSignal.aborted && !this.queue.closed) {
      this.queue.put(SynthesizeStream.END_OF_STREAM);
    }
  }

  async #readInput(): Promise<void> {
    let sentences: tokenize.SentenceStream | undefined;
    try {
      let segmentId = shortuuid();
      sentences = this.#opts.sentenceTokenizer.stream();
      let queued = this.#queueSentences(sentences, segmentId);

      for await (const data of this.input) {
        if (this.#inputFailure || this.abortSignal.aborted) return;
        if (data !== SynthesizeStream.FLUSH_SENTINEL) {
          sentences.pushText(data);
          continue;
        }
        sentences.endInput();
        await queued;
        if (this.#inputFailure || this.abortSignal.aborted) return;
        if (!this.#work.closed) this.#work.put({ kind: 'segmentEnd' });

        segmentId = shortuuid();
        sentences = this.#opts.sentenceTokenizer.stream();
        queued = this.#queueSentences(sentences, segmentId);
      }

      if (this.#inputFailure || this.abortSignal.aborted) return;
      sentences.endInput();
      await queued;
      if (this.#inputFailure || this.abortSignal.aborted) return;
      if (!this.#work.closed) this.#work.put({ kind: 'segmentEnd' });
    } catch (error) {
      this.#failInput(error);
    } finally {
      if (this.#inputFailure || this.abortSignal.aborted) sentences?.close();
      if (!this.#work.closed) this.#work.close();
    }
  }

  async #queueSentences(sentences: tokenize.SentenceStream, segmentId: string): Promise<void> {
    try {
      for await (const { token } of sentences) {
        if (this.#inputFailure || this.abortSignal.aborted) return;
        const chunks = this.#opts.stream
          ? _splitTextForStreaming(token, TTS_MAX_STREAM_CHARS)
          : token.trim()
            ? [token.trim()]
            : [];
        for (const chunk of chunks) {
          if (!this.#work.closed) {
            this.#work.put({ kind: 'chunk', segmentId, text: chunk });
          }
        }
      }
    } catch (error) {
      this.#failInput(error);
    }
  }

  #failInput(error: unknown): void {
    this.#inputFailure ??= { error };
    if (!this.#work.closed) this.#work.close();
  }

  async #synthesizeChunk(text: string, segmentId: string): Promise<boolean> {
    this.markStarted();
    const audioChunks = fetchSpeechPcmChunks(this.#opts, text, {
      signal: this.abortSignal,
      timeoutMs: this.connOptions.timeoutMs,
      onRequestId: (requestId) => this.noteProviderRequestId(requestId),
    });
    return this.#emitter.play(audioChunks, segmentId, this.abortSignal);
  }
}
