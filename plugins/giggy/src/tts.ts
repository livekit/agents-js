// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  type APIConnectOptions,
  APIConnectionError,
  APIStatusError,
  AudioByteStream,
  DEFAULT_API_CONNECT_OPTIONS,
  shortuuid,
  tts,
} from '@livekit/agents';
import type { AudioFrame } from '@livekit/rtc-node';

/** Configuration for Giggy's complete-text, progressive PCM endpoint. */
export interface TTSOptions {
  /** Giggy key; defaults to GIGGY_API_KEY. */
  apiKey?: string;
  /** Giggy voice UUID; defaults to GIGGY_VOICE_ID. */
  voice?: string;
  /** Speaking speed, between 0.25 and 4 inclusive. Defaults to 1. */
  speed?: number;
  /** HTTPS API base ending in /v1; HTTP is allowed only for loopback fixtures. */
  baseURL?: string;
}

/** Giggy TTS; complete text input with progressive 24 kHz mono PCM output. */
export class TTS extends tts.TTS {
  label = 'giggy.TTS';
  private readonly options: Required<TTSOptions>;
  private readonly active = new Set<ChunkedStream>();
  private isClosed = false;

  constructor(options: TTSOptions = {}) {
    super(24000, 1, { streaming: false, alignedTranscript: false });
    const resolved = {
      apiKey: options.apiKey ?? process.env.GIGGY_API_KEY ?? '',
      voice: options.voice ?? process.env.GIGGY_VOICE_ID ?? '',
      speed: options.speed ?? 1,
      baseURL: options.baseURL ?? 'https://api.giggy.ai/v1',
    };
    if (!resolved.apiKey.trim() || /[\r\n]/.test(resolved.apiKey)) {
      throw new Error('A Giggy API key is required.');
    }
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(resolved.voice)) {
      throw new Error('A Giggy voice UUID is required.');
    }
    if (!Number.isFinite(resolved.speed) || resolved.speed < 0.25 || resolved.speed > 4) {
      throw new Error('Giggy speed must be between 0.25 and 4.');
    }
    let base: URL;
    try {
      base = new URL(resolved.baseURL);
    } catch {
      throw new Error('Giggy baseURL must be an HTTPS API URL ending in /v1.');
    }
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname);
    if (
      !(base.protocol === 'https:' || (base.protocol === 'http:' && loopback)) ||
      base.username ||
      base.password ||
      resolved.baseURL.includes('?') ||
      resolved.baseURL.includes('#') ||
      base.pathname.replace(/\/$/, '') !== '/v1'
    ) {
      throw new Error('Giggy baseURL must be HTTPS at /v1, except HTTP loopback fixtures.');
    }
    this.options = { ...resolved, baseURL: base.href.replace(/\/$/, '') };
  }

  override get model(): string {
    return 'giggyspeech';
  }
  override get provider(): string {
    return 'Giggy';
  }

  /** Submit once. Caller-requested retries are disabled to prevent duplicate paid admission. */
  synthesize(
    text: string,
    connOptions?: APIConnectOptions,
    abortSignal?: AbortSignal,
  ): ChunkedStream {
    if (this.isClosed) throw new Error('Giggy TTS is closed.');
    if (typeof text !== 'string' || !text.trim()) throw new Error('Synthesis text is required.');
    const options = { ...DEFAULT_API_CONNECT_OPTIONS, ...connOptions, maxRetry: 0 };
    if (
      !Number.isSafeInteger(options.timeoutMs) ||
      options.timeoutMs <= 0 ||
      options.timeoutMs > 2147483647
    ) {
      throw new Error('timeoutMs must be a positive integer no greater than 2147483647.');
    }
    const stream = new ChunkedStream(this, text, this.options, options, abortSignal, () =>
      this.active.delete(stream),
    );
    this.active.add(stream);
    return stream;
  }

  /** Incremental text input is unsupported; AgentSession can use its standard TTS stream adapter. */
  stream(): tts.SynthesizeStream {
    throw new Error('Giggy requires complete text per synthesis request.');
  }

  /** Abort and drain active HTTP requests, then reject new synthesis. */
  override async close(): Promise<void> {
    this.isClosed = true;
    const streams = [...this.active];
    streams.forEach((stream) => stream.close());
    await Promise.all(streams.map((stream) => stream.waitClosed()));
  }
}

/** One progressive HTTP response. No request replay, redirects or whole-response buffering. */
export class ChunkedStream extends tts.ChunkedStream {
  label = 'giggy.ChunkedStream';
  private readonly done: Promise<void>;
  private finish!: () => void;
  private readonly callerAbort = () => this.close();

  constructor(
    parent: TTS,
    private readonly text: string,
    private readonly options: Required<TTSOptions>,
    private readonly connection: APIConnectOptions,
    private readonly callerSignal: AbortSignal | undefined,
    private readonly onDone: () => void,
  ) {
    super(text, parent, { ...connection, maxRetry: 0 });
    this.done = new Promise((resolve) => {
      this.finish = resolve;
    });
    callerSignal?.addEventListener('abort', this.callerAbort, { once: true });
    if (callerSignal?.aborted) this.close();
  }

  /** Wait for HTTP cleanup after cancellation or completion. */
  waitClosed(): Promise<void> {
    return this.done;
  }

  protected async run(): Promise<void> {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, this.abortSignal]);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const bounded = async <T>(operation: Promise<T>): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let abort: (() => void) | undefined;
      try {
        return await Promise.race([
          operation,
          new Promise<never>((_resolve, reject) => {
            abort = () => reject(new Error('Giggy request aborted.'));
            signal.addEventListener('abort', abort, { once: true });
            if (signal.aborted) abort();
            timer = setTimeout(() => {
              controller.abort();
              reject(new Error('Giggy request timed out.'));
            }, this.connection.timeoutMs);
          }),
        ]);
      } finally {
        clearTimeout(timer);
        if (abort) signal.removeEventListener('abort', abort);
      }
    };
    try {
      if (signal.aborted) return;
      const response = await bounded(
        fetch(`${this.options.baseURL}/audio/speech`, {
          method: 'POST',
          redirect: 'manual',
          credentials: 'omit',
          signal,
          headers: {
            Authorization: `Bearer ${this.options.apiKey}`,
            'Content-Type': 'application/json',
            Accept: 'application/octet-stream',
          },
          body: JSON.stringify({
            model: 'giggyspeech',
            input: this.text,
            voice: this.options.voice,
            response_format: 'pcm',
            sample_rate: 24000,
            speed: this.options.speed,
          }),
        }),
      );
      reader = response.body?.getReader();
      if (response.status !== 200)
        throw new APIStatusError({
          message: 'Giggy TTS HTTP request failed.',
          options: { statusCode: response.status, retryable: false },
        });
      const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
      if (!reader || !['application/octet-stream', 'audio/pcm'].includes(contentType ?? '')) {
        throw new APIConnectionError({
          message: 'Giggy returned an unexpected audio format.',
          options: { retryable: false },
        });
      }
      const requestId = response.headers.get('x-request-id') || shortuuid();
      const bytes = new AudioByteStream(24000, 1, 480);
      let last: AudioFrame | undefined;
      let total = 0;
      const emit = (frame: AudioFrame) => {
        if (last && !this.queue.closed)
          this.queue.put({ requestId, segmentId: requestId, frame: last, final: false });
        last = frame;
      };
      while (true) {
        const chunk = await bounded(reader.read());
        if (chunk.done) break;
        total += chunk.value.length;
        for (const frame of bytes.write(chunk.value)) emit(frame);
      }
      if (total === 0 || total % 2 !== 0)
        throw new APIConnectionError({
          message: 'Giggy returned empty or incomplete PCM audio.',
          options: { retryable: false },
        });
      for (const frame of bytes.flush()) emit(frame);
      if (last && !this.queue.closed)
        this.queue.put({ requestId, segmentId: requestId, frame: last, final: true });
    } catch (error) {
      if (!this.abortSignal.aborted) {
        if (error instanceof APIStatusError || error instanceof APIConnectionError) throw error;
        // Fetch errors can include transport details. Never attach their cause or request headers.
        throw new APIConnectionError({
          message: 'Giggy TTS request failed or timed out; no retry was made.',
          options: { retryable: false },
        });
      }
    } finally {
      controller.abort();
      if (reader) {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
      this.callerSignal?.removeEventListener('abort', this.callerAbort);
      this.onDone();
      this.finish();
    }
  }
}
