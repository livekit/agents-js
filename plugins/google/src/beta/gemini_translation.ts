// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type * as types from '@google/genai';
import { type ApiError as GenAIAPIError, GoogleGenAI, Modality } from '@google/genai';
import {
  type APIConnectOptions,
  AudioByteStream,
  DEFAULT_API_CONNECT_OPTIONS,
  beta,
  intervalForRetry,
  log,
  version,
  waitForAbort,
} from '@livekit/agents';
import { AudioFrame, AudioResampler } from '@livekit/rtc-node';
import { readFile } from 'node:fs/promises';
import { ReadableStream, type ReadableStreamDefaultController } from 'node:stream/web';

const DEFAULT_MODEL = 'gemini-3.5-live-translate-preview';
const DEFAULT_VERTEX_LOCATION = 'global';
const DEFAULT_GEMINI_API_VERSION = 'v1beta';
const DEFAULT_TRANSCRIPT_SEGMENT_TIMEOUT = 1000;
const INPUT_AUDIO_SAMPLE_RATE = 16000;
const OUTPUT_AUDIO_SAMPLE_RATE = 24000;
const NORMAL_CLOSE_CODE = 1000;
const TRAILING_PUNCTUATION = /^\s*[.?!…。？！؟।]+(?=\s|$)/u;

export type GeminiTranslationModels =
  | 'gemini-3.5-live-translate-preview'
  | 'gemini-4-live-translate';

export interface GeminiTranslationOptions {
  targetLanguage: string;
  model?: GeminiTranslationModels | string;
  echoTargetLanguage?: boolean;
  inputAudioTranscription?: types.AudioTranscriptionConfig | null;
  outputAudioTranscription?: types.AudioTranscriptionConfig | null;
  apiKey?: string;
  vertexai?: boolean;
  credentials?: object | string;
  credentialsPath?: string;
  project?: string;
  location?: string;
  httpOptions?: types.HttpOptions;
  transcriptSegmentTimeout?: number;
  connOptions?: APIConnectOptions;
}

interface ResolvedOptions extends Required<Pick<GeminiTranslationOptions, 'targetLanguage'>> {
  model: string;
  echoTargetLanguage: boolean;
  inputAudioTranscription: types.AudioTranscriptionConfig | null;
  outputAudioTranscription: types.AudioTranscriptionConfig | null;
  apiKey?: string;
  vertexai?: boolean;
  credentials?: object | string;
  credentialsPath?: string;
  project?: string;
  location?: string;
  httpOptions?: types.HttpOptions;
  transcriptSegmentTimeout: number;
  connOptions: APIConnectOptions;
}

interface AudioBlob {
  data: string;
  mimeType: string;
}

class AsyncQueue<T> {
  readonly #items: T[] = [];
  readonly #waiters: Array<(result: IteratorResult<T>) => void> = [];
  #closed = false;

  get closed(): boolean {
    return this.#closed;
  }

  get empty(): boolean {
    return this.#items.length === 0;
  }

  put(item: T): void {
    if (this.#closed) return;
    const waiter = this.#waiters.shift();
    if (waiter) waiter({ value: item, done: false });
    else this.#items.push(item);
  }

  async next(signal?: AbortSignal): Promise<IteratorResult<T>> {
    const item = this.#items.shift();
    if (item !== undefined) return { value: item, done: false };
    if (this.#closed) return { value: undefined, done: true };

    return await new Promise<IteratorResult<T>>((resolve, reject) => {
      const waiter = (result: IteratorResult<T>) => {
        signal?.removeEventListener('abort', onAbort);
        resolve(result);
      };
      const onAbort = () => {
        const index = this.#waiters.indexOf(waiter);
        if (index !== -1) this.#waiters.splice(index, 1);
        reject(signal?.reason ?? new Error('aborted'));
      };
      if (signal?.aborted) return onAbort();
      signal?.addEventListener('abort', onAbort, { once: true });
      this.#waiters.push(waiter);
    });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const waiter of this.#waiters.splice(0)) waiter({ value: undefined, done: true });
  }
}

class OutputBuffer<T> {
  readonly #items: T[] = [];
  #controller?: ReadableStreamDefaultController<T>;
  #closed = false;
  readonly stream = new ReadableStream<T>(
    {
      pull: (controller) => {
        const item = this.#items.shift();
        if (item !== undefined) controller.enqueue(item);
        else if (this.#closed) controller.close();
        else this.#controller = controller;
      },
      cancel: () => {
        this.#closed = true;
        this.#items.length = 0;
        this.#controller = undefined;
      },
    },
    { highWaterMark: 0 },
  );

  put(item: T): void {
    if (this.#closed) return;
    if (this.#controller) {
      const controller = this.#controller;
      this.#controller = undefined;
      controller.enqueue(item);
    } else {
      this.#items.push(item);
    }
  }

  clear(): void {
    this.#items.length = 0;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#controller) {
      this.#controller.close();
      this.#controller = undefined;
    }
  }
}

class TranscriptSegmenter {
  #timer?: ReturnType<typeof setTimeout>;
  #language?: string;
  #text = '';
  #quietEndedAt?: number;

  constructor(
    readonly timeout: number,
    readonly onText: (delta: string, text: string, language?: string) => void,
    readonly onFinal: (text: string, language?: string) => void,
  ) {}

  push(text: string, language: string | undefined, finished: boolean): void {
    if (!this.#timer && text) text = this.#stripTrailingPunctuation(text).trimStart();
    if (language) this.#language = language;
    if (text) {
      this.#text += text;
      this.onText(text, this.#text, this.#language);
      if (this.#timer) clearTimeout(this.#timer);
      this.#timer = setTimeout(() => {
        this.#quietEndedAt = Date.now();
        this.flush(true);
      }, this.timeout);
    }
    if (finished) this.flush();
  }

  #stripTrailingPunctuation(text: string): string {
    const endedAt = this.#quietEndedAt;
    this.#quietEndedAt = undefined;
    if (endedAt === undefined || Date.now() - endedAt > this.timeout) return text;
    return text.replace(TRAILING_PUNCTUATION, '');
  }

  flush(quiet = false): void {
    if (!quiet) this.#quietEndedAt = undefined;
    if (!this.#timer) return;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const text = this.#text;
    const language = this.#language;
    this.#text = '';
    this.#language = undefined;
    this.onFinal(text, language);
  }
}

export class GeminiTranslationModel extends beta.translation.TranslationModel {
  readonly #opts: ResolvedOptions;

  constructor(options: GeminiTranslationOptions) {
    const inputAudioTranscription =
      options.inputAudioTranscription === undefined ? {} : options.inputAudioTranscription;
    const outputAudioTranscription =
      options.outputAudioTranscription === undefined ? {} : options.outputAudioTranscription;
    super({
      capabilities: new beta.translation.TranslationCapabilities({
        inputTranscription: inputAudioTranscription !== null,
        outputTranscription: outputAudioTranscription !== null,
        retargetable: true,
      }),
      targetLanguage: options.targetLanguage,
    });
    this.#opts = {
      ...options,
      model: options.model ?? DEFAULT_MODEL,
      echoTargetLanguage: options.echoTargetLanguage ?? false,
      inputAudioTranscription,
      outputAudioTranscription,
      transcriptSegmentTimeout:
        options.transcriptSegmentTimeout ?? DEFAULT_TRANSCRIPT_SEGMENT_TIMEOUT,
      connOptions: options.connOptions ?? DEFAULT_API_CONNECT_OPTIONS,
    };
  }

  get model(): string {
    return this.#opts.model;
  }

  get provider(): string {
    return this.#resolveVertex() ? 'Vertex AI' : 'Gemini';
  }

  updateOptions(options: { targetLanguage: string }): void {
    super.updateOptions(options);
    this.#opts.targetLanguage = options.targetLanguage;
  }

  session(): GeminiTranslationSession {
    return new GeminiTranslationSession(this, { ...this.#opts });
  }

  async close(): Promise<void> {}

  #resolveVertex(): boolean | undefined {
    if (this.#opts.vertexai !== undefined) return this.#opts.vertexai;
    const envVertex = process.env.GOOGLE_GENAI_USE_VERTEXAI;
    if (envVertex !== undefined) return ['true', '1'].includes(envVertex.toLowerCase());
    if (this.#opts.apiKey !== undefined) return false;
    if (
      this.#opts.credentials ||
      this.#opts.credentialsPath ||
      this.#opts.project ||
      this.#opts.location
    ) {
      return true;
    }
    return undefined;
  }
}

export class GeminiTranslationSession extends beta.translation.TranslationModelSession {
  readonly #model: GeminiTranslationModel;
  readonly #opts: ResolvedOptions;
  readonly #logger = log();
  readonly #messages = new AsyncQueue<AudioBlob>();
  readonly #audio = new OutputBuffer<
    beta.translation.TranslatedAudioFrame | beta.translation.OutputSpeechStopped
  >();
  readonly #byteStream = new AudioByteStream(INPUT_AUDIO_SAMPLE_RATE, 1);
  readonly #inputSegmenter: TranscriptSegmenter;
  readonly #outputSegmenter: TranscriptSegmenter;
  #inputResampler?: AudioResampler;
  #inputRate?: number;
  #speaking = false;
  #closing = false;
  #closed = false;
  #restart = new AbortController();
  #shutdown = new AbortController();
  #numRetries = 0;
  #outputLanguage: string;
  #unsentAudio?: AudioBlob;
  readonly #mainTask: Promise<void>;

  constructor(model: GeminiTranslationModel, opts: ResolvedOptions) {
    super(model);
    this.#model = model;
    this.#opts = opts;
    this.#outputLanguage = opts.targetLanguage;
    this.#inputSegmenter = new TranscriptSegmenter(
      opts.transcriptSegmentTimeout,
      (_delta, text, language) => this.emit('input_transcript', { text, isFinal: false, language }),
      (text, language) => this.emit('input_transcript', { text, isFinal: true, language }),
    );
    this.#outputSegmenter = new TranscriptSegmenter(
      opts.transcriptSegmentTimeout,
      (delta, _text, language) =>
        this.emit('output_transcript', {
          text: delta,
          isFinal: false,
          language: language ?? this.#outputLanguage,
        }),
      (_text, language) =>
        this.emit('output_transcript', {
          text: '',
          isFinal: true,
          language: language ?? this.#outputLanguage,
        }),
    );
    this.#mainTask = this.#mainLoop();
  }

  get audioStream(): ReadableStream<
    beta.translation.TranslatedAudioFrame | beta.translation.OutputSpeechStopped
  > {
    return this.#audio.stream;
  }

  pushAudio(frame: AudioFrame): void {
    for (const output of this.#resample(frame)) this.#writeAudio(output.data);
  }

  clearAudio(): void {
    this.#audio.clear();
  }

  updateOptions(options: { targetLanguage: string }): void {
    if (options.targetLanguage === this.#opts.targetLanguage) return;
    this.#opts.targetLanguage = options.targetLanguage;
    this.#restart.abort(new Error('translation target changed'));
  }

  async close(): Promise<void> {
    if (!this.#closing) {
      this.#closing = true;
      this.#flushInputAudio();
      this.#messages.close();
      this.#shutdown.abort(new Error('translation session closed'));
    }
    await this.#mainTask.catch(() => {});
  }

  async #createClient(): Promise<GoogleGenAI> {
    let vertexai = this.#opts.vertexai;
    if (vertexai === undefined) {
      const envVertex = process.env.GOOGLE_GENAI_USE_VERTEXAI;
      if (envVertex !== undefined) vertexai = ['true', '1'].includes(envVertex.toLowerCase());
      else if (this.#opts.apiKey !== undefined) vertexai = false;
      else if (
        this.#opts.credentials ||
        this.#opts.credentialsPath ||
        this.#opts.project ||
        this.#opts.location
      ) {
        vertexai = true;
      }
    }

    let credentials: object | undefined;
    let project = this.#opts.project;
    if (vertexai && this.#opts.credentials) {
      credentials =
        typeof this.#opts.credentials === 'string'
          ? (JSON.parse(this.#opts.credentials) as object)
          : this.#opts.credentials;
      if (!project && 'project_id' in credentials)
        project = (credentials as { project_id?: string }).project_id;
    } else if (vertexai && this.#opts.credentialsPath) {
      credentials = JSON.parse(await readFile(this.#opts.credentialsPath, 'utf8')) as object;
      if (!project && 'project_id' in credentials)
        project = (credentials as { project_id?: string }).project_id;
    }

    const headers = { ...this.#opts.httpOptions?.headers } as Record<string, string>;
    headers['x-goog-api-client'] = `livekit-agents/${version}`;
    const httpOptions: types.HttpOptions = {
      ...this.#opts.httpOptions,
      timeout: this.#opts.httpOptions?.timeout ?? this.#opts.connOptions.timeoutMs,
      headers,
    };
    if (!vertexai && !httpOptions.apiVersion) {
      httpOptions.apiVersion = Reflect.get(process.env, 'GOOGLE_GENAI_API_VERSION')
        ? undefined
        : DEFAULT_GEMINI_API_VERSION;
    }

    const clientOptions: types.GoogleGenAIOptions = { apiKey: this.#opts.apiKey, httpOptions };
    // Always pass an explicit choice so the SDK's environment variables cannot override it.
    if (vertexai !== undefined) clientOptions.enterprise = vertexai;
    if (vertexai) {
      clientOptions.project = project;
      clientOptions.location = this.#opts.location ?? DEFAULT_VERTEX_LOCATION;
      if (credentials) {
        clientOptions.googleAuthOptions = {
          credentials,
          scopes: ['https://www.googleapis.com/auth/cloud-platform'],
        };
      }
    }
    return new GoogleGenAI(clientOptions);
  }

  #connectConfig(): types.LiveConnectConfig {
    return {
      responseModalities: [Modality.AUDIO],
      inputAudioTranscription: this.#opts.inputAudioTranscription ?? undefined,
      outputAudioTranscription: this.#opts.outputAudioTranscription ?? undefined,
      translationConfig: {
        targetLanguageCode: this.#opts.targetLanguage,
        echoTargetLanguage: this.#opts.echoTargetLanguage,
      },
    };
  }

  async #mainLoop(): Promise<void> {
    const client = await this.#createClient().catch((error: unknown) => {
      this.#emitError(asError(error), false);
      return undefined;
    });
    if (!client) {
      this.#audio.close();
      return;
    }

    try {
      while (!this.#closed) {
        if (this.#messages.closed && this.#messages.empty && !this.#unsentAudio) break;
        const restart = this.#restart;
        let connected = false;
        try {
          const language = this.#opts.targetLanguage;
          await this.#runConnection(client, restart.signal, () => {
            connected = true;
            this.#outputLanguage = language;
          });
          if (restart.signal.aborted) this.#restart = new AbortController();
          if (!this.#closing) continue;
        } catch (error) {
          if (this.#closing) break;
          const err = asError(error);
          if (
            (!connected && isSetupError(err)) ||
            this.#opts.connOptions.maxRetry === 0 ||
            this.#numRetries === this.#opts.connOptions.maxRetry
          ) {
            this.#emitError(err, false);
            break;
          }
          this.#emitError(err, true);
          const delay = intervalForRetry(this.#opts.connOptions, this.#numRetries++);
          this.#logger.warn({ error: err, delay }, 'Gemini Live translation failed, retrying');
          await new Promise((resolve) => setTimeout(resolve, delay));
        } finally {
          this.#inputSegmenter.flush();
          this.#outputSegmenter.flush();
          this.#endOutputSpeech();
        }
      }
    } finally {
      this.#closed = true;
      this.#audio.close();
    }
  }

  async #runConnection(
    client: GoogleGenAI,
    restart: AbortSignal,
    onConnected: () => void,
  ): Promise<void> {
    let settleReceive!: () => void;
    let rejectReceive!: (error: unknown) => void;
    let goAway = false;
    const receiveDone = new Promise<void>((resolve, reject) => {
      settleReceive = resolve;
      rejectReceive = reject;
    });
    // The SDK never settles `live.connect()` when the handshake/setup fails and only invokes the
    // callbacks, so failures are observed from the very start of the attempt.
    receiveDone.catch(() => {});
    const connectTimeout = new AbortController();
    const timer = setTimeout(
      () => connectTimeout.abort(new Error('Gemini Live connection timed out')),
      this.#opts.connOptions.timeoutMs,
    );
    const connecting = client.live.connect({
      model: this.#opts.model,
      config: this.#connectConfig(),
      callbacks: {
        onopen: () => {},
        onmessage: (message: types.LiveServerMessage) => {
          this.#numRetries = 0;
          if (message.serverContent) this.#handleServerContent(message.serverContent);
          if (message.goAway) {
            goAway = true;
            settleReceive();
          }
        },
        onerror: (event: ErrorEvent) => rejectReceive(event.error ?? new Error(event.message)),
        onclose: (event: CloseEvent) => {
          if (this.#closing || goAway || event.code === NORMAL_CLOSE_CODE) settleReceive();
          else rejectReceive(closeError(event));
        },
      },
    });
    const timedOut = waitForAbort(connectTimeout.signal).then(() => 'timeout' as const);
    const shutdown = waitForAbort(this.#shutdown.signal).then(() => 'shutdown' as const);
    const stopForRestart = waitForAbort(restart).then(() => 'restart' as const);
    let session: types.Session;
    try {
      const first = await Promise.race([
        connecting.then((s) => ({ session: s })),
        receiveDone.then(() => 'closed' as const),
        timedOut,
        shutdown,
        stopForRestart,
      ]);
      if (typeof first === 'string') {
        // Connect is abandoned: close whatever transport it eventually produces.
        connecting.then((s) => s.close()).catch(() => {});
        if (first === 'timeout') throw connectTimeout.signal.reason;
        if (first === 'closed') throw new Error('Gemini Live connection closed during setup');
        // Unsent audio is discarded: retrying would spin against the aborted shutdown signal.
        if (first === 'shutdown') throw this.#shutdown.signal.reason;
        return;
      }
      session = first.session;
    } finally {
      clearTimeout(timer);
    }
    onConnected();
    const attempt = new AbortController();
    const send = this.#sendLoop(session, attempt.signal).then(() => 'send' as const);
    try {
      const first = await Promise.race([
        send,
        receiveDone.then(() => 'receive' as const),
        stopForRestart,
      ]);
      if (first === 'receive') await receiveDone;
    } finally {
      attempt.abort(new Error('connection replaced'));
      await send.catch(() => {});
      await session.close();
    }
  }

  async #sendLoop(session: types.Session, signal: AbortSignal): Promise<void> {
    if (this.#unsentAudio) {
      const audio = this.#unsentAudio;
      this.#unsentAudio = undefined;
      this.#sendOrKeep(session, audio);
    }
    while (!signal.aborted) {
      const next = await this.#messages.next(signal);
      if (next.done) return;
      this.#sendOrKeep(session, next.value);
    }
  }

  #sendOrKeep(session: types.Session, audio: AudioBlob): void {
    try {
      session.sendRealtimeInput({ audio });
    } catch (error) {
      this.#unsentAudio = audio;
      throw error;
    }
  }

  #handleServerContent(content: types.LiveServerContent): void {
    for (const part of content.modelTurn?.parts ?? []) {
      if (part.inlineData?.data) this.#handleOutputAudio(part.inlineData.data);
    }
    if (content.inputTranscription) {
      const transcript = content.inputTranscription;
      this.#inputSegmenter.push(
        transcript.text ?? '',
        transcript.languageCode,
        Boolean(transcript.finished),
      );
    }
    if (content.outputTranscription) {
      const transcript = content.outputTranscription;
      this.#outputSegmenter.push(
        transcript.text ?? '',
        transcript.languageCode,
        Boolean(transcript.finished),
      );
    }
    if (content.generationComplete || content.turnComplete) this.#endOutputSpeech();
  }

  #handleOutputAudio(encoded: string): void {
    const bytes = Buffer.from(encoded, 'base64');
    const samples = Math.floor(bytes.byteLength / 2);
    if (!samples) return;
    const data = new Int16Array(bytes.buffer, bytes.byteOffset, samples);
    const copy = new Int16Array(data);
    this.#audio.put({
      frame: new AudioFrame(copy, OUTPUT_AUDIO_SAMPLE_RATE, 1, samples),
      language: this.#outputLanguage,
    });
    this.#speaking = true;
  }

  #endOutputSpeech(): void {
    if (!this.#speaking) return;
    this.#speaking = false;
    this.#audio.put(new beta.translation.OutputSpeechStopped());
  }

  *#resample(frame: AudioFrame): Iterable<AudioFrame> {
    if (this.#inputResampler && frame.sampleRate !== this.#inputRate) {
      yield* this.#inputResampler.flush();
      this.#inputResampler = undefined;
      this.#inputRate = undefined;
    }
    const mono = downmixToMono(frame);
    if (!this.#inputResampler && mono.sampleRate !== INPUT_AUDIO_SAMPLE_RATE) {
      this.#inputResampler = new AudioResampler(mono.sampleRate, INPUT_AUDIO_SAMPLE_RATE, 1);
      this.#inputRate = mono.sampleRate;
    }
    if (this.#inputResampler) yield* this.#inputResampler.push(mono);
    else yield mono;
  }

  #writeAudio(data: ArrayBufferView): void {
    for (const frame of this.#byteStream.write(data)) {
      const bytes = Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength);
      this.#messages.put({
        data: bytes.toString('base64'),
        mimeType: `audio/pcm;rate=${INPUT_AUDIO_SAMPLE_RATE}`,
      });
    }
  }

  #flushInputAudio(): void {
    if (this.#inputResampler) {
      for (const frame of this.#inputResampler.flush()) this.#writeAudio(frame.data);
      this.#inputResampler = undefined;
      this.#inputRate = undefined;
    }
    for (const frame of this.#byteStream.flush()) {
      const bytes = Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength);
      this.#messages.put({
        data: bytes.toString('base64'),
        mimeType: `audio/pcm;rate=${INPUT_AUDIO_SAMPLE_RATE}`,
      });
    }
  }

  #emitError(error: Error, recoverable: boolean): void {
    // Node reserves an unhandled `error` event for throwing; model errors are optional events.
    if (this.listenerCount('error') === 0) return;
    this.emit('error', {
      type: 'translation_model_error',
      timestamp: Date.now(),
      label: this.#model.label,
      error,
      recoverable,
    });
  }
}

/** Averages interleaved channels into a mono frame; mono frames are returned unchanged. */
function downmixToMono(frame: AudioFrame): AudioFrame {
  const channels = frame.channels;
  if (channels <= 1) return frame;
  const mono = new Int16Array(frame.samplesPerChannel);
  for (let i = 0; i < mono.length; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) sum += frame.data[i * channels + c]!;
    mono[i] = Math.round(sum / channels);
  }
  return new AudioFrame(mono, frame.sampleRate, 1, frame.samplesPerChannel);
}

function closeError(event: CloseEvent): Error & { status?: number } {
  const error = new Error(event.reason || `WebSocket closed with code ${event.code}`) as Error & {
    status?: number;
  };
  error.status = event.code;
  return error;
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function isSetupError(error: Error): boolean {
  const status = Number(
    (error as GenAIAPIError).status ?? (error as Error & { code?: number }).code ?? -1,
  );
  if ([429, 499].includes(status)) return false;
  if ([1007, 1008].includes(status)) return true;
  if (status >= 400 && status < 500) return true;
  return error instanceof TypeError || error instanceof SyntaxError;
}

export { isSetupError as _isSetupError };
