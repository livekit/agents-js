// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  type APIConnectOptions,
  APIConnectionError,
  APIError,
  AudioByteStream,
  DEFAULT_API_CONNECT_OPTIONS,
  Future,
  intervalForRetry,
  llm,
  log,
  normalizeLanguage,
  shortuuid,
} from '@livekit/agents';
import { AudioFrame, AudioResampler, VideoBufferType, type VideoFrame } from '@livekit/rtc-node';
import type { IncomingMessage } from 'node:http';
import { ReadableStream, type ReadableStreamDefaultController } from 'node:stream/web';
import { setTimeout as delay } from 'node:timers/promises';
import sharp from 'sharp';
import { WebSocket } from 'ws';
import { GoogleSearch } from '../tools.js';

const INPUT_SAMPLE_RATE = 16_000;
const OUTPUT_SAMPLE_RATE = 24_000;
const NUM_CHANNELS = 1;
const DEFAULT_MODEL = 'gemini-live-duplex-1';
const DEFAULT_BASE_URL = 'wss://generativelanguage.googleapis.com/v1beta/interactions/live';
const KEEPALIVE_INTERVAL = 100;
const KEEPALIVE_IDLE = 200;
const KEEPALIVE_SAMPLES = INPUT_SAMPLE_RATE / 10;
const SILENCE_CHUNK = Buffer.alloc(KEEPALIVE_SAMPLES * 2 * NUM_CHANNELS).toString('base64');
const MIN_VIDEO_INTERVAL = 1000;
const CREATE_TIMEOUT = 10_000;
const STABLE_INTERACTION = 10_000;
const CLOSE_TIMEOUT = 1000;
const LIVENESS_TIMEOUT = 6000;
const WS_CLOSE_POLICY_VIOLATION = 1008;
const WS_CLOSE_INVALID_ARGUMENT = 1007;
const TERMINAL_WS_CLOSE_CODES = new Set([1002, 1003, 1007, 1008, 1009, 1010]);
const FATAL_ERROR_STATUSES = new Set([
  'INVALID_ARGUMENT',
  'UNAUTHENTICATED',
  'PERMISSION_DENIED',
  'NOT_FOUND',
  'FAILED_PRECONDITION',
]);
const FATAL_ERROR_CODES = new Set([400, 401, 403, 404]);
const FATAL_RPC_CODES = new Set([3, 5, 7, 9, 16]);
const AUTH_ERROR_STATUSES = new Set(['UNAUTHENTICATED', 'PERMISSION_DENIED']);
const AUTH_ERROR_CODES = new Set([401, 403, 7, 16]);
const SUPPORTED_LANGUAGE = 'en-US';
const MAX_LOST_CALLS = 256;
const MAX_INLINED_SCHEMA_UNITS = 50_000;
const SCHEMA_UNIT_CHARS = 16;
const MAX_INLINED_SCHEMA_DEPTH = 64;
const OUTPUT_SILENCE_RMS = 0.0007;
const STALE_ON_RECONNECT = new Set(['input.audio.append', 'input.video.append']);
const DEBUG = Number(process.env.LK_GOOGLE_DEBUG ?? 0) !== 0;
const GEMINI_API_KEY_ENV = ['GEMINI', 'API', 'KEY'].join('_');

export const DEFAULT_IMAGE_ENCODE_OPTIONS = Object.freeze({
  format: 'JPEG' as const,
  quality: 80,
  resizeOptions: Object.freeze({ width: 640, height: 640, strategy: 'scale_aspect_fit' as const }),
});

/** Models served by the Gemini Live Interactions duplex endpoint. @public */
export type GeminiLiveDuplexModels = 'gemini-live-duplex-1';
/** Background reasoning depth. @public */
export type ThinkingLevel = 'low' | 'medium' | 'high';

/** Image encoding settings used by the Gemini Live Duplex model. @public */
export interface GeminiLiveDuplexImageEncodeOptions {
  format?: 'JPEG';
  quality?: number;
  resizeOptions?: {
    width: number;
    height: number;
    strategy?: 'scale_aspect_fit';
  };
}

/** Options for the Gemini Live Interactions duplex model. @public */
export interface GeminiLiveDuplexModelOptions {
  model?: GeminiLiveDuplexModels | (string & NonNullable<unknown>);
  voice?: string;
  /** Spoken language. The endpoint currently supports only en-US. */
  language?: string;
  thinkingLevel?: ThinkingLevel | (string & NonNullable<unknown>);
  /** Falls back to GOOGLE_API_KEY, then GEMINI_API_KEY. */
  apiKey?: string;
  baseURL?: string;
  imageEncodeOptions?: GeminiLiveDuplexImageEncodeOptions;
  connOptions?: APIConnectOptions;
}

export interface InteractionCreateEvent extends GeminiLiveDuplexClientEvent {
  event_type: 'interaction.create';
  model: string;
  store: false;
  system_instruction?: string;
  tools?: GeminiLiveDuplexTool[];
  generation_config?: {
    speech_config?: Array<{ voice?: string; language?: string }>;
    thinking_level?: string;
  };
}

export interface AudioInputEvent extends GeminiLiveDuplexClientEvent {
  event_type: 'input.audio.append';
  data: string;
}

export interface VideoInputEvent extends GeminiLiveDuplexClientEvent {
  event_type: 'input.video.append';
  mime_type: 'image/jpeg';
  data: string;
}

export interface FunctionResultEvent extends GeminiLiveDuplexClientEvent {
  event_type: 'function_result';
  call_id: string;
  name: string;
  is_error: boolean;
  result: Record<string, unknown>;
}

export interface DisconnectEvent extends GeminiLiveDuplexClientEvent {
  event_type: 'interaction.disconnect';
}

/** Events accepted by the Live Interactions WebSocket. @public */
export interface GeminiLiveDuplexClientEvent {
  event_type: string;
  data?: unknown;
  mime_type?: unknown;
  [key: string]: unknown;
}

/** Events emitted by the Live Interactions WebSocket. @public */
export type GeminiLiveDuplexServerEvent = { event_type: string } & Record<string, unknown>;

export type GeminiLiveDuplexTool =
  | {
      type: 'function';
      name: string;
      description?: string;
      parameters: Record<string, unknown>;
    }
  | { type: 'google_search' };

interface DuplexOptions {
  readonly model: string;
  readonly voice?: string;
  readonly language?: string;
  readonly thinkingLevel?: string;
  readonly apiKey: string;
  readonly baseURL: string;
  readonly imageEncodeOptions: Readonly<GeminiLiveDuplexImageEncodeOptions>;
  readonly connOptions: Readonly<APIConnectOptions>;
}

/** Gemini Live Duplex full-duplex voice model for `AgentSession`. @public */
export class GeminiLiveDuplexModel extends llm.DuplexModel {
  /** @internal */
  readonly _opts: DuplexOptions;

  constructor(options: GeminiLiveDuplexModelOptions = {}) {
    super({
      userTranscription: true,
      autoToolReplyGeneration: true,
      midSessionChatCtxUpdate: false,
      midSessionInstructionsUpdate: false,
      midSessionToolsUpdate: false,
    });
    const apiKey = options.apiKey || process.env.GOOGLE_API_KEY || process.env[GEMINI_API_KEY_ENV];
    if (!apiKey) {
      throw new Error(
        'API key is required for Gemini Live Duplex: pass apiKey or set GOOGLE_API_KEY or GEMINI_API_KEY',
      );
    }
    const language =
      options.language === undefined ? undefined : normalizeLanguage(options.language);
    if (language !== undefined && language !== SUPPORTED_LANGUAGE) {
      log().warn(
        { language },
        `Gemini Live Duplex supports ${SUPPORTED_LANGUAGE} only; the server may refuse this language`,
      );
    }
    const image = options.imageEncodeOptions ?? DEFAULT_IMAGE_ENCODE_OPTIONS;
    this._opts = Object.freeze({
      model: options.model ?? DEFAULT_MODEL,
      voice: options.voice,
      language,
      thinkingLevel: options.thinkingLevel,
      apiKey,
      baseURL: options.baseURL ?? DEFAULT_BASE_URL,
      imageEncodeOptions: Object.freeze({
        ...image,
        resizeOptions: image.resizeOptions
          ? Object.freeze({ ...image.resizeOptions })
          : DEFAULT_IMAGE_ENCODE_OPTIONS.resizeOptions,
      }),
      connOptions: Object.freeze({ ...(options.connOptions ?? DEFAULT_API_CONNECT_OPTIONS) }),
    });
  }

  get model(): string {
    return this._opts.model;
  }

  get provider(): string {
    return 'Gemini';
  }

  audioGate(): llm.AudioGate {
    return new llm.FixedGate(OUTPUT_SILENCE_RMS);
  }

  session(): GeminiLiveDuplexSession {
    return new GeminiLiveDuplexSession(this);
  }

  async close(): Promise<void> {}
}

interface Transcript {
  source: 'user' | 'model';
  messageId: string;
  text: string;
  startedAt: number;
}

interface CallState {
  serverCallId: string;
  epoch: number;
}

/** A Gemini Live Duplex session, accessible through `Agent.duplexSession`. @public */
export class GeminiLiveDuplexSession extends llm.DuplexSession<{
  gemini_server_event_received: (event: GeminiLiveDuplexServerEvent) => void;
  gemini_client_event_queued: (event: GeminiLiveDuplexClientEvent) => void;
}> {
  private readonly modelImpl: GeminiLiveDuplexModel;
  private readonly opts: DuplexOptions;
  private readonly logger = log();
  private _tools = llm.ToolContext.empty();
  private instructions?: string;
  private queue: GeminiLiveDuplexClientEvent[] = [];
  private queueWake = new Future<void>();
  private bstream = new AudioByteStream(INPUT_SAMPLE_RATE, NUM_CHANNELS, KEEPALIVE_SAMPLES);
  private inputResampler?: AudioResampler;
  private inputRate?: number;
  private createSent = false;
  private created = new Future<void>();
  private _interactionId?: string;
  private audioSentUntil = 0;
  private lastAudioPushedAt = Number.NEGATIVE_INFINITY;
  private inputPending = false;
  private lastVideoAt = Number.NEGATIVE_INFINITY;
  private numRetries = 0;
  private createdAt?: number;
  private readonly transcripts = new Map<string, Transcript>();
  private readonly calls = new Map<string, CallState>();
  private epoch = 0;
  private unsentResult?: FunctionResultEvent;
  private readonly resultLkIds = new Map<string, string>();
  private toolsWarned = false;
  private sentTools = new Set<string>();
  private reconnecting = false;
  private betweenInteractions = true;
  private activeWs?: WebSocket;
  private activeDone?: Future<Error | undefined>;
  private ended = false;
  private audioClosed = false;
  private audioController!: ReadableStreamDefaultController<llm.DuplexAudioFrame>;
  private readonly output = new ReadableStream<llm.DuplexAudioFrame>({
    start: (controller) => {
      this.audioController = controller;
    },
    cancel: () => {
      this.audioClosed = true;
    },
  });
  private readonly mainTask: Promise<void>;
  private readonly closeController = new AbortController();

  constructor(model: GeminiLiveDuplexModel) {
    super(model);
    this.modelImpl = model;
    this.opts = {
      ...model._opts,
      connOptions: { ...model._opts.connOptions },
      imageEncodeOptions: {
        ...model._opts.imageEncodeOptions,
        resizeOptions: model._opts.imageEncodeOptions.resizeOptions
          ? { ...model._opts.imageEncodeOptions.resizeOptions }
          : undefined,
      },
    };
    this.mainTask = Promise.resolve()
      .then(() => this.main())
      .catch((error) => {
        this.logger.error({ error }, 'Gemini Live Duplex session failed');
      });
  }

  /** The service id for the current interaction. */
  get interactionId(): string | undefined {
    return this._interactionId;
  }

  get audioStream(): ReadableStream<llm.DuplexAudioFrame> {
    return this.output;
  }

  get tools(): llm.ToolContext {
    return this._tools.copy();
  }

  /** Whether this interaction still has tool calls awaiting results. */
  get backgroundWorkRunning(): boolean {
    return [...this.calls.values()].some((call) => call.epoch === this.epoch);
  }

  /** Queue a raw protocol event. */
  sendEvent(event: GeminiLiveDuplexClientEvent): void {
    if (this._closing || this.ended) return;
    this.queue.push(event);
    if (!this.queueWake.done) this.queueWake.resolve(undefined);
  }

  private takeEvent(): GeminiLiveDuplexClientEvent | undefined {
    const event = this.queue.shift();
    if (this.queue.length === 0) this.queueWake = new Future<void>();
    return event;
  }

  private createEvent(): InteractionCreateEvent {
    const tools = buildTools(this._tools.flatten(), !this.toolsWarned, this.logger);
    this.toolsWarned = true;
    this.sentTools = toolSet(tools);
    const event: InteractionCreateEvent = {
      event_type: 'interaction.create',
      model: this.opts.model.startsWith('models/') ? this.opts.model : `models/${this.opts.model}`,
      store: false,
    };
    if (this.instructions) event.system_instruction = this.instructions;
    if (tools.length) event.tools = tools;
    const speech: { voice?: string; language?: string } = {};
    if (this.opts.voice) speech.voice = this.opts.voice;
    if (this.opts.language) speech.language = this.opts.language;
    const generation: NonNullable<InteractionCreateEvent['generation_config']> = {};
    if (Object.keys(speech).length) generation.speech_config = [speech];
    if (this.opts.thinkingLevel) generation.thinking_level = this.opts.thinkingLevel;
    if (Object.keys(generation).length) event.generation_config = generation;
    return event;
  }

  private async main(): Promise<void> {
    const maxRetries = this.opts.connOptions.maxRetry;
    try {
      while (!this._closing) {
        try {
          this.betweenInteractions = true;
          const ws = await this.createWsConnection();
          if (this._closing) {
            ws.terminate();
            break;
          }
          this.betweenInteractions = false;
          await this.runWs(ws);
        } catch (error) {
          this.betweenInteractions = true;
          const createdAt = this.createdAt;
          this.createdAt = undefined;
          if (createdAt !== undefined && performance.now() - createdAt >= STABLE_INTERACTION) {
            this.numRetries = 0;
          }
          if (this._closing) break;
          if (!(error instanceof APIError)) {
            this.logger.error({ error }, 'Gemini Live Duplex session failed');
          }
          const apiError =
            error instanceof APIError
              ? error
              : new APIConnectionError({
                  message: 'Gemini Live Duplex session failed',
                  options: { retryable: false },
                });
          const canRetry = apiError.retryable && maxRetries > 0 && this.numRetries < maxRetries;
          if (!canRetry) {
            this.emitError(apiError, false);
            return;
          }
          if (createdAt !== undefined) {
            this.reconnecting = true;
            this.dropInteraction(true);
          }
          this.created = new Future<void>();
          this.emitError(apiError, true);
          const retryInterval = intervalForRetry(this.opts.connOptions, this.numRetries);
          this.logger.warn(
            { error: apiError, retryInterval },
            'Gemini Live Duplex connection failed; retrying',
          );
          await delay(retryInterval, undefined, { signal: this.closeController.signal }).catch(
            () => undefined,
          );
          this.numRetries++;
        }
      }
    } finally {
      this.ended = true;
      this.dropInteraction(false);
      this.inputResampler?.close();
      this.inputResampler = undefined;
      this.inputRate = undefined;
      if (!this.audioClosed) {
        this.audioClosed = true;
        this.audioController.close();
      }
    }
  }

  private dropInteraction(lost: boolean): void {
    for (const transcript of this.transcripts.values()) this.endTranscript(transcript);
    this.transcripts.clear();
    this.epoch++;
    while (this.calls.size > MAX_LOST_CALLS) {
      const first = this.calls.keys().next().value as string | undefined;
      if (first === undefined) break;
      this.calls.delete(first);
    }
    const queued = this.unsentResult ? [this.unsentResult, ...this.queue] : [...this.queue];
    this.unsentResult = undefined;
    this.queue = [];
    for (const event of queued) {
      if (isFunctionResultEvent(event)) this.logUnsentResult(event, lost);
      else if (lost && !STALE_ON_RECONNECT.has(event.event_type)) this.sendEvent(event);
    }
    this.resultLkIds.clear();
  }

  private logUnsentResult(event: FunctionResultEvent, lost: boolean): void {
    logDroppedResult(
      this.logger,
      event.name,
      this.resultLkIds.get(event.call_id),
      event.call_id,
      lost,
    );
    this.resultLkIds.delete(event.call_id);
  }

  private resetForReconnect(): void {
    this.logger.warn(
      { interactionId: this._interactionId },
      'Gemini Live Duplex reconnected as a new interaction; prior conversation is not remembered',
    );
    this.bstream = new AudioByteStream(INPUT_SAMPLE_RATE, NUM_CHANNELS, KEEPALIVE_SAMPLES);
    this.inputResampler?.close();
    this.inputResampler = undefined;
    this.inputRate = undefined;
    this.inputPending = false;
    this._interactionId = undefined;
  }

  private createWsConnection(): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      const started = performance.now();
      const ws = new WebSocket(this.opts.baseURL, {
        headers: { 'x-goog-api-key': this.opts.apiKey, 'User-Agent': 'LiveKit Agents' },
        handshakeTimeout: this.opts.connOptions.timeoutMs,
        autoPong: false,
      });
      this.activeWs = ws;
      let waiting = true;
      const fail = (error: Error) => {
        if (!waiting) return;
        waiting = false;
        if (this.activeWs === ws) this.activeWs = undefined;
        reject(error);
        ws.terminate();
      };
      ws.once('open', () => {
        if (!waiting) return;
        waiting = false;
        this._reportConnectionAcquired(performance.now() - started);
        resolve(ws);
      });
      ws.once('unexpected-response', (_request, response: IncomingMessage) => {
        const status = response.statusCode ?? -1;
        fail(
          new APIConnectionError({
            message: `Gemini Live Duplex handshake failed (${status})`,
            options: { retryable: !FATAL_ERROR_CODES.has(status) },
          }),
        );
      });
      ws.once('error', () =>
        fail(new APIConnectionError({ message: 'Gemini Live Duplex connection error' })),
      );
      ws.once('close', () =>
        fail(new APIConnectionError({ message: 'Gemini Live Duplex connection closed' })),
      );
    });
  }

  private async runWs(ws: WebSocket): Promise<void> {
    const done = new Future<Error | undefined>();
    const closed = new Future<void>();
    this.activeWs = ws;
    this.activeDone = done;
    let closing = false;
    let lastReceived = performance.now();
    ws.once('close', (code, reason) => {
      closed.resolve(undefined);
      if (closing || this._closing) {
        done.resolve(undefined);
        return;
      }
      let retryable = !TERMINAL_WS_CLOSE_CODES.has(code);
      if (code === WS_CLOSE_INVALID_ARGUMENT) retryable = this.created.done;
      else if (code === WS_CLOSE_POLICY_VIOLATION) retryable = false;
      done.resolve(
        new APIConnectionError({
          message: `Gemini Live Duplex connection closed unexpectedly (code ${code})${reason.length ? `: ${reason.toString()}` : ''}`,
          options: { retryable },
        }),
      );
    });
    ws.on('error', () =>
      done.resolve(new APIConnectionError({ message: 'Gemini Live Duplex connection failed' })),
    );
    ws.on('pong', () => {
      lastReceived = performance.now();
    });
    ws.on('ping', (data) => {
      lastReceived = performance.now();
      try {
        ws.pong(data);
      } catch {
        done.resolve(new APIConnectionError({ message: 'Gemini Live Duplex pong failed' }));
      }
    });
    ws.on('message', (data, isBinary) => {
      lastReceived = performance.now();
      if (isBinary || this._closing || done.done) return;
      let event: unknown;
      try {
        event = JSON.parse(data.toString());
      } catch {
        this.logger.warn('Gemini Live Duplex sent a frame that is not JSON; ignoring it');
        return;
      }
      if (!isRecord(event) || typeof event.event_type !== 'string') return;
      this.emit('gemini_server_event_received', event as GeminiLiveDuplexServerEvent);
      try {
        this.handleEvent(event as GeminiLiveDuplexServerEvent);
      } catch (error) {
        if (error instanceof APIError) done.resolve(error);
        else
          this.logger.warn(
            { eventType: event.event_type, error },
            'failed to handle Gemini Live Duplex event',
          );
      }
    });

    const connection = new AbortController();
    void done.await.then(() => connection.abort());
    const sendTask = this.sendTask(ws, done, connection.signal).catch((error: Error) =>
      done.resolve(error),
    );
    const keepaliveTask = this.keepaliveTask(done).catch((error: Error) => done.resolve(error));
    const monitor = setInterval(() => {
      if (performance.now() - lastReceived >= LIVENESS_TIMEOUT) {
        done.resolve(
          new APIConnectionError({ message: 'Gemini Live Duplex connection became unresponsive' }),
        );
        return;
      }
      if (ws.readyState === WebSocket.OPEN) ws.ping();
    }, LIVENESS_TIMEOUT / 3);
    try {
      const error = await done.await;
      if (error) throw error;
    } finally {
      closing = true;
      clearInterval(monitor);
      this.activeDone = undefined;
      this.activeWs = undefined;
      if (ws.readyState === WebSocket.OPEN) ws.close();
      const closedInTime = await Promise.race([
        closed.await.then(() => true),
        delay(CLOSE_TIMEOUT).then(() => false),
      ]);
      if (!closedInTime) ws.terminate();
      await Promise.allSettled([sendTask, keepaliveTask]);
    }
  }

  private async sendTask(
    ws: WebSocket,
    done: Future<Error | undefined>,
    signal: AbortSignal,
  ): Promise<void> {
    await Promise.race([this._configured.wait(), done.await]);
    if (this._closing || done.done) return;
    this.createSent = true;
    const createSent = await Promise.race([
      this.wsSend(ws, this.createEvent()).then(() => true),
      done.await.then(() => false),
    ]);
    if (!createSent) return;
    const created = this.created;
    const createTimer = new AbortController();
    const createdInTime = await Promise.race([
      created.await.then(() => true),
      done.await.then(() => false),
      delay(CREATE_TIMEOUT, false, { signal: createTimer.signal }),
    ]).finally(() => createTimer.abort());
    if (done.done || this._closing) return;
    if (!createdInTime)
      throw new APIConnectionError({
        message: 'Gemini Live Duplex interaction was not created',
      });
    while (!this._closing && !done.done) {
      const event = this.takeEvent();
      if (!event) {
        await untilAborted(this.queueWake.await, signal);
        continue;
      }
      const result = isFunctionResultEvent(event) ? event : undefined;
      if (result) this.unsentResult = result;
      const sent = await untilAborted(
        this.wsSend(ws, event).then(() => true),
        signal,
      );
      if (!sent) return;
      if (result) {
        this.unsentResult = undefined;
        this.resultLkIds.delete(result.call_id);
      }
    }
  }

  private async keepaliveTask(done: Future<Error | undefined>): Promise<void> {
    const created = this.created;
    await Promise.race([created.await, done.await]);
    if (done.done) return;
    while (!this._closing && !done.done) {
      const now = performance.now();
      if (now - this.lastAudioPushedAt >= KEEPALIVE_IDLE) {
        this.flushInput();
        if (now + KEEPALIVE_INTERVAL / 2 >= this.audioSentUntil) {
          this.sendAudio(SILENCE_CHUNK, KEEPALIVE_SAMPLES);
        }
      }
      await delay(KEEPALIVE_INTERVAL / 2);
    }
  }

  private wsSend(ws: WebSocket, event: GeminiLiveDuplexClientEvent): Promise<void> {
    this.emit('gemini_client_event_queued', event);
    if (
      DEBUG &&
      event.event_type !== 'input.audio.append' &&
      event.event_type !== 'input.video.append'
    )
      this.logger.debug({ 'lk.pii.event': event }, 'Gemini Live Duplex client event');
    return new Promise((resolve, reject) => {
      try {
        ws.send(JSON.stringify(event), (error) => {
          if (error && ws.readyState === WebSocket.OPEN)
            reject(new APIConnectionError({ message: 'Gemini Live Duplex send failed' }));
          else if (error) return;
          else resolve();
        });
      } catch {
        reject(new APIConnectionError({ message: 'Gemini Live Duplex send failed' }));
      }
    });
  }

  private handleEvent(event: GeminiLiveDuplexServerEvent): void {
    const type = event.event_type;
    if (DEBUG && type !== 'output.audio.append')
      this.logger.debug({ 'lk.pii.event': event }, 'Gemini Live Duplex server event');
    if (type === 'interaction.created' || type === 'interaction.connected') {
      if (this.reconnecting) {
        this.reconnecting = false;
        this.resetForReconnect();
        this.emit('session_reconnected', {});
      }
      this._interactionId =
        stringValue(event.interaction_id) ?? stringValue(event.id) ?? this._interactionId;
      this.createdAt ??= performance.now();
      if (!this.created.done) this.created.resolve(undefined);
    } else if (type === 'output.audio.append') {
      this.handleOutputAudio(event);
    } else if (type === 'output.transcript.start') {
      this.handleTranscriptStart(event);
    } else if (type === 'output.transcript.delta') {
      this.handleTranscriptDelta(event);
    } else if (type === 'output.transcript.stop') {
      const id = stringValue(event.transcript_id) ?? '';
      const transcript = this.transcripts.get(id);
      if (transcript) {
        this.transcripts.delete(id);
        this.endTranscript(transcript);
      }
    } else if (type === 'function_call') {
      this.handleFunctionCall(event);
    } else if (type === 'error') {
      this.handleError(event);
    } else if (type === 'output.audio.start' || type === 'interaction.status_update') {
      this.logger.debug({ type, status: event.status }, 'Gemini Live Duplex event');
    } else if (DEBUG) {
      this.logger.debug({ type }, 'unhandled Gemini Live Duplex event');
    }
  }

  private handleOutputAudio(event: GeminiLiveDuplexServerEvent): void {
    const encoded = stringValue(event.data) ?? '';
    const data = Buffer.from(encoded, 'base64');
    if (!data.length || this.audioClosed) return;
    const samples = new Int16Array(data.length / 2);
    for (let i = 0; i < samples.length; i++) samples[i] = data.readInt16LE(i * 2);
    this.audioController.enqueue({
      frame: new AudioFrame(samples, pcmRate(event.mime_type), NUM_CHANNELS, samples.length),
    });
  }

  private handleTranscriptStart(event: GeminiLiveDuplexServerEvent): void {
    const id = stringValue(event.transcript_id);
    if (!id) return;
    const source = String(event.source ?? '').toLowerCase() === 'user' ? 'user' : 'model';
    if (source === 'user') {
      for (const [openId, transcript] of this.transcripts) {
        if (transcript.source === 'user') {
          this.transcripts.delete(openId);
          this.endTranscript(transcript);
        }
      }
    } else {
      const previous = this.transcripts.get(id);
      if (previous) this.endTranscript(previous);
      this.transcripts.delete(id);
    }
    const transcript: Transcript = {
      source,
      messageId: shortuuid('speech_'),
      text: '',
      startedAt: Date.now(),
    };
    this.transcripts.set(id, transcript);
    if (source === 'user') this.emit('input_speech_started', {});
  }

  private handleTranscriptDelta(event: GeminiLiveDuplexServerEvent): void {
    if (String(event.transcription_type ?? '').toLowerCase() === 'interim') return;
    const text = stringValue(event.text);
    if (!text) return;
    const transcript = this.transcripts.get(stringValue(event.transcript_id) ?? '');
    if (!transcript) return;
    transcript.text += text;
    if (transcript.source === 'user') {
      this.emit('input_audio_transcription_completed', {
        itemId: transcript.messageId,
        transcript: transcript.text,
        isFinal: false,
        turnStartedAt: transcript.startedAt,
      });
    } else {
      this.emit('transcript_delta', { text });
    }
  }

  private endTranscript(transcript: Transcript): void {
    if (transcript.source !== 'user') return;
    if (transcript.text) {
      this.emit('input_audio_transcription_completed', {
        itemId: transcript.messageId,
        transcript: transcript.text,
        isFinal: true,
        turnStartedAt: transcript.startedAt,
      });
    }
    this.emit('input_speech_stopped', { userTranscriptionEnabled: false });
  }

  private handleFunctionCall(event: GeminiLiveDuplexServerEvent): void {
    const serverCallId = stringValue(event.call_id);
    const name = stringValue(event.name);
    if (!serverCallId || !name) {
      this.logger.warn(
        { callId: serverCallId, function: name },
        'Gemini Live Duplex dropping function call with missing fields',
      );
      return;
    }
    if (
      [...this.calls.values()].some(
        (call) => call.serverCallId === serverCallId && call.epoch === this.epoch,
      )
    )
      return;
    const callId = shortuuid('call_');
    this.calls.set(callId, { serverCallId, epoch: this.epoch });
    const args =
      typeof event.arguments === 'string'
        ? event.arguments
        : JSON.stringify(event.arguments ?? {}) ?? '{}';
    this.emit('function_call', new llm.FunctionCall({ callId, name, args }));
  }

  private handleError(event: GeminiLiveDuplexServerEvent): void {
    const error = event.error ?? event;
    this.logger.error({ 'lk.pii.error': error }, 'Gemini Live Duplex returned an error');
    const message = isRecord(error) ? stringValue(error.message) : undefined;
    const kind = classifyError(error, this.created.done);
    const apiError = new APIError(
      `Gemini Live Duplex returned an error: ${message ?? String(error)}`,
      {
        body: jsonErrorBody(error),
        retryable: kind !== 'fatal',
      },
    );
    if (kind !== 'request') throw apiError;
    this.emitError(apiError, true);
  }

  private emitError(error: Error, recoverable: boolean): void {
    this.emit('error', {
      type: 'realtime_model_error',
      timestamp: Date.now(),
      label: this.modelImpl.label(),
      error,
      recoverable,
    });
  }

  private acceptsInput(): boolean {
    return !this._closing && !this.ended && this.created.done && !this.created.rejected;
  }

  pushAudio(frame: AudioFrame): void {
    if (!this.acceptsInput()) return;
    this.lastAudioPushedAt = performance.now();
    this.inputPending = true;
    if (frame.channels !== NUM_CHANNELS) frame = downmix(frame);
    if (this.inputRate !== frame.sampleRate) {
      this.flushResampler();
      this.inputResampler =
        frame.sampleRate === INPUT_SAMPLE_RATE
          ? undefined
          : new AudioResampler(frame.sampleRate, INPUT_SAMPLE_RATE, NUM_CHANNELS);
      this.inputRate = frame.sampleRate;
    }
    const frames = this.inputResampler ? this.inputResampler.push(frame) : [frame];
    for (const output of frames) {
      for (const chunk of this.bstream.write(output.data)) this.sendFrame(chunk);
    }
  }

  private flushInput(): void {
    if (!this.inputPending) return;
    this.inputPending = false;
    this.flushResampler();
    for (const frame of this.bstream.flush()) this.sendFrame(frame);
  }

  private flushResampler(): void {
    if (!this.inputResampler) return;
    for (const output of this.inputResampler.flush()) {
      for (const chunk of this.bstream.write(output.data)) this.sendFrame(chunk);
    }
    this.inputResampler.close();
    this.inputResampler = undefined;
    this.inputRate = undefined;
  }

  private sendFrame(frame: AudioFrame): void {
    const data = Buffer.from(
      frame.data.buffer,
      frame.data.byteOffset,
      frame.data.byteLength,
    ).toString('base64');
    this.sendAudio(data, frame.samplesPerChannel);
  }

  private sendAudio(data: string, samples: number): void {
    const now = performance.now();
    this.audioSentUntil = Math.max(this.audioSentUntil, now) + (samples / INPUT_SAMPLE_RATE) * 1000;
    this.sendEvent({ event_type: 'input.audio.append', data });
  }

  pushVideo(frame: VideoFrame): void {
    if (!this.acceptsInput()) return;
    const now = performance.now();
    if (now - this.lastVideoAt < MIN_VIDEO_INTERVAL) return;
    this.lastVideoAt = now;
    const epoch = this.epoch;
    void this.encodeVideo(frame)
      .then((data) => {
        if (this.acceptsInput() && this.epoch === epoch)
          this.sendEvent({ event_type: 'input.video.append', mime_type: 'image/jpeg', data });
      })
      .catch((error) => this.logger.warn({ error }, 'failed to encode Gemini Live Duplex video'));
  }

  private async encodeVideo(given: VideoFrame): Promise<string> {
    const frame =
      given.type === VideoBufferType.RGBA || given.type === VideoBufferType.RGB24
        ? given
        : given.convert(VideoBufferType.RGBA);
    const channels = frame.type === VideoBufferType.RGB24 ? 3 : 4;
    let image = sharp(frame.data, {
      raw: { width: frame.width, height: frame.height, channels },
    });
    const resize = this.opts.imageEncodeOptions.resizeOptions;
    if (resize) {
      image = image.resize(resize.width, resize.height, {
        fit: 'inside',
      });
    }
    return (
      await image.jpeg({ quality: this.opts.imageEncodeOptions.quality ?? 80 }).toBuffer()
    ).toString('base64');
  }

  protected async closeConnection(): Promise<void> {
    this.closeController.abort();
    if (!this.created.done) this.created.reject(new Error('session closed'));
    if (!this.queueWake.done) this.queueWake.resolve(undefined);
    const ws = this.activeWs;
    if (ws?.readyState === WebSocket.OPEN) {
      await Promise.race([
        this.wsSend(ws, { event_type: 'interaction.disconnect' }).catch(() => undefined),
        delay(CLOSE_TIMEOUT),
      ]);
    }
    this.activeDone?.resolve(undefined);
    if (this.betweenInteractions) ws?.terminate();
    const completed = await Promise.race([
      this.mainTask.then(() => true),
      delay(CLOSE_TIMEOUT).then(() => false),
    ]);
    if (!completed) {
      this.activeWs?.terminate();
      this.activeDone?.resolve(undefined);
      await this.mainTask;
    }
  }

  async _updateInstructions(instructions: string): Promise<void> {
    if (this.createSent && instructions !== this.instructions) {
      throw new llm.RealtimeError(
        'Gemini Live Duplex instructions are immutable after the interaction starts',
      );
    }
    this.instructions = instructions;
  }

  async _updateTools(tools: llm.ToolContext): Promise<void> {
    if (
      this.createSent &&
      !setsEqual(toolSet(buildTools(tools.flatten(), false, this.logger)), this.sentTools)
    ) {
      throw new llm.RealtimeError(
        'Gemini Live Duplex tools are immutable after the interaction starts',
      );
    }
    this._tools = tools.copy();
  }

  async _appendItems(items: llm.ChatItem[]): Promise<void> {
    const dropped: string[] = [];
    for (const item of items) {
      if (item.type === 'function_call_output' && (this._closing || this.ended)) {
        const call = this.calls.get(item.callId);
        this.calls.delete(item.callId);
        logDroppedResult(this.logger, item.name, item.callId, call?.serverCallId, false);
      } else if (item.type === 'function_call_output' && this.calls.has(item.callId)) {
        const call = this.calls.get(item.callId)!;
        this.calls.delete(item.callId);
        if (call.epoch !== this.epoch) {
          logDroppedResult(this.logger, item.name, item.callId, call.serverCallId, true);
          continue;
        }
        this.resultLkIds.set(call.serverCallId, item.callId);
        if (!item.replyRequired) {
          this.logger.warn(
            { function: item.name },
            'a tool result wants no reply, but Gemini Live Duplex may speak about it anyway',
          );
        }
        this.sendEvent({
          event_type: 'function_result',
          call_id: call.serverCallId,
          name: item.name,
          is_error: item.isError,
          result: toResult(item.output),
        });
      } else if (
        item.type === 'message' ||
        item.type === 'function_call' ||
        item.type === 'function_call_output'
      ) {
        dropped.push(item.id);
      }
    }
    if (dropped.length) {
      this.logger.warn(
        { itemIds: dropped },
        'Gemini Live Duplex accepts no context besides tool results; ignoring items',
      );
    }
  }

  _updateOptions(options: { toolChoice?: llm.ToolChoice | null }): void {
    if (
      options.toolChoice !== undefined &&
      options.toolChoice !== null &&
      options.toolChoice !== 'auto'
    )
      this.logger.warn('toolChoice is not supported by Gemini Live Duplex; ignoring it');
  }
}

function buildTools(
  tools: llm.Tool[],
  warn: boolean,
  logger: ReturnType<typeof log>,
): GeminiLiveDuplexTool[] {
  const out: GeminiLiveDuplexTool[] = [];
  for (const tool of tools) {
    if (llm.isFunctionTool(tool)) {
      const schema = llm.toJsonSchema(tool.parameters, false, false) as Record<string, unknown>;
      out.push({
        type: 'function',
        name: tool.name,
        description: tool.description || undefined,
        parameters: portableParameters(schema, tool.name, warn, logger),
      });
    } else if (tool instanceof GoogleSearch) {
      if (
        warn &&
        ['excludeDomains', 'blockingConfidence', 'timeRangeFilter'].some(
          (key) => (tool.options as unknown as Record<string, unknown>)[key] !== undefined,
        )
      ) {
        logger.warn(
          'Gemini Live Duplex sends GoogleSearch without its options; options are ignored',
        );
      }
      out.push({ type: 'google_search' });
    } else if (warn) {
      logger.warn({ tool: tool.constructor.name }, 'Gemini Live Duplex ignores unsupported tool');
    }
  }
  return out;
}

function logDroppedResult(
  logger: ReturnType<typeof log>,
  name: unknown,
  callId: string | undefined,
  serverCallId: string | undefined,
  lost: boolean,
): void {
  const fields = { function: name, callId, serverCallId };
  if (lost)
    logger.warn(
      fields,
      'Gemini Live Duplex dropping a tool result: its interaction was lost to a reconnect',
    );
  else logger.debug(fields, 'Gemini Live Duplex discarding a tool result: the session is closed');
}

function toolSet(tools: GeminiLiveDuplexTool[]): Set<string> {
  return new Set(tools.map((tool) => stableStringify(tool)));
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (isRecord(value))
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
      .join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}

function setsEqual(left: Set<string>, right: Set<string>): boolean {
  return left.size === right.size && [...left].every((item) => right.has(item));
}

const SCHEMA_DEFS = new Set(['$defs', 'definitions']);
const SCHEMA_MAPS = new Set(['properties', 'patternProperties']);
const SCHEMA_LITERALS = new Set(['default', 'enum', 'const', 'examples']);
const MISSING = Symbol('missing');

class TooLarge extends Error {}
class TooDeep extends Error {}

function portableParameters(
  schema: Record<string, unknown>,
  name: unknown,
  warn: boolean,
  logger: ReturnType<typeof log>,
): Record<string, unknown> {
  // the dialect marker isn't part of the parameters, and some endpoints refuse it
  schema = Object.fromEntries(Object.entries(schema).filter(([key]) => key !== '$schema'));
  let portable: unknown;
  try {
    portable = portableSchema(schema, logger);
  } catch (error) {
    if (warn) {
      if (error instanceof TooLarge)
        logger.warn(
          { function: name },
          "Gemini Live Duplex sends a tool's parameters with their $refs: too large to inline",
        );
      else if (error instanceof TooDeep)
        logger.warn(
          { function: name },
          "Gemini Live Duplex sends a tool's parameters with their $refs: nested too deep to inline",
        );
      else
        logger.warn(
          { function: name },
          "Gemini Live Duplex sends a tool's parameters with their $refs: not inlinable",
        );
    }
    return isObjectSchema(schema) ? schema : { ...schema, type: 'object' };
  }
  if (!isRecord(portable) || !isObjectSchema(portable, true)) {
    logger.debug('Gemini Live Duplex sends non-object tool parameters as an empty object');
    return { type: 'object', properties: {} };
  }
  return 'type' in portable ? portable : { ...portable, type: 'object' };
}

function weight(value: unknown): number {
  return typeof value === 'string' ? 1 + Math.floor(value.length / SCHEMA_UNIT_CHARS) : 1;
}

function isObjectSchema(schema: Record<string, unknown>, defaultValue = false): boolean {
  const kind = schema.type;
  if (kind === undefined) return defaultValue;
  return kind === 'object' || (Array.isArray(kind) && kind.includes('object'));
}

function portableSchema(schema: Record<string, unknown>, logger: ReturnType<typeof log>): unknown {
  const expanded = new Map<string, { value: unknown; size: number; height: number }>();
  const targets = new Map<string, unknown>();
  let nodes = 0;
  let reached = 0;

  const count = (amount: number) => {
    nodes += amount;
    if (nodes > MAX_INLINED_SCHEMA_UNITS) throw new TooLarge();
  };
  const countLiteral = (value: unknown): number => {
    if (Array.isArray(value)) return 1 + value.reduce((sum, item) => sum + countLiteral(item), 0);
    if (isRecord(value))
      return (
        1 +
        Object.entries(value).reduce(
          (sum, [key, item]) => sum + weight(key) + countLiteral(item),
          0,
        )
      );
    return weight(value);
  };
  const follow = (ref: string): unknown => {
    let pointer: string | undefined;
    try {
      pointer = ref.startsWith('#') ? decodeURIComponent(ref.slice(1)) : undefined;
    } catch {
      return MISSING;
    }
    if (pointer === undefined || (pointer && !pointer.startsWith('/'))) return MISSING;
    let node: unknown = schema;
    for (const encoded of pointer ? pointer.slice(1).split('/') : []) {
      const part = encoded.replaceAll('~1', '/').replaceAll('~0', '~');
      if (isRecord(node) && part in node) node = node[part];
      else if (
        Array.isArray(node) &&
        /^(?:0|[1-9][0-9]*)$/.test(part) &&
        Number(part) < node.length
      )
        node = node[Number(part)];
      else return MISSING;
    }
    return node;
  };
  const pointer = (ref: string): unknown => {
    if (!targets.has(ref)) targets.set(ref, follow(ref));
    return targets.get(ref);
  };
  const walk = (
    node: unknown,
    path: ReadonlySet<string>,
    depth: number,
  ): { value: unknown; cut: Set<string> } => {
    if (depth > MAX_INLINED_SCHEMA_DEPTH) throw new TooDeep();
    reached = Math.max(reached, depth);
    if (Array.isArray(node)) {
      count(1);
      const values: unknown[] = [];
      const cut = new Set<string>();
      for (const item of node) {
        const walked = walk(item, path, depth + 1);
        values.push(walked.value);
        for (const ref of walked.cut) cut.add(ref);
      }
      return { value: values, cut };
    }
    if (!isRecord(node)) {
      count(weight(node));
      return { value: node, cut: new Set() };
    }
    const ref = node.$ref;
    if (typeof ref === 'string') {
      let resolved: unknown;
      let cut = new Set<string>();
      const cached = expanded.get(ref);
      if (cached) {
        if (depth + 1 + cached.height > MAX_INLINED_SCHEMA_DEPTH) throw new TooDeep();
        reached = Math.max(reached, depth + 1 + cached.height);
        count(cached.size);
        resolved = cached.value;
      } else if (path.has(ref)) {
        resolved = {};
        cut.add(ref);
      } else {
        const target = pointer(ref);
        if (target === MISSING) {
          logger.debug({ ref }, 'Gemini Live Duplex leaves a tool schema $ref open');
          resolved = {};
        } else {
          const before = nodes;
          const outerReached = reached;
          reached = depth + 1;
          const nextPath = new Set(path);
          nextPath.add(ref);
          const walked = walk(target, nextPath, depth + 1);
          resolved = walked.value;
          cut = walked.cut;
          const height = reached - (depth + 1);
          reached = Math.max(outerReached, reached);
          cut.delete(ref);
          if (cut.size === 0) expanded.set(ref, { value: resolved, size: nodes - before, height });
        }
      }
      const siblingNode = Object.fromEntries(
        Object.entries(node).filter(([key]) => key !== '$ref'),
      );
      const siblings = walk(siblingNode, path, depth);
      for (const item of siblings.cut) cut.add(item);
      if (isRecord(siblings.value) && Object.keys(siblings.value).length === 0)
        return { value: resolved, cut };
      if (!isRecord(resolved)) return { value: resolved === true ? siblings.value : resolved, cut };
      return {
        value: { ...resolved, ...(isRecord(siblings.value) ? siblings.value : {}) },
        cut,
      };
    }
    count(1);
    const out: Record<string, unknown> = {};
    const cut = new Set<string>();
    for (const [key, value] of Object.entries(node)) {
      if (SCHEMA_DEFS.has(key) || key === 'title' || key === 'discriminator') continue;
      count(weight(key));
      if (SCHEMA_LITERALS.has(key)) {
        count(countLiteral(value));
        out[key] = value;
      } else if (SCHEMA_MAPS.has(key) && isRecord(value)) {
        count(1);
        const properties: Record<string, unknown> = {};
        for (const [name, property] of Object.entries(value)) {
          count(weight(name));
          const walked = walk(property, path, depth + 1);
          properties[name] = walked.value;
          for (const item of walked.cut) cut.add(item);
        }
        out[key] = properties;
      } else {
        const walked = walk(value, path, depth + 1);
        out[key] = walked.value;
        for (const item of walked.cut) cut.add(item);
      }
    }
    return { value: out, cut };
  };
  return walk(schema, new Set(), 0).value;
}

function pcmRate(mimeType: unknown): number {
  if (typeof mimeType === 'string') {
    for (const parameter of mimeType.split(';').slice(1)) {
      const [key, value] = parameter.trim().split('=', 2);
      if (key === 'rate' && value && /^[0-9]+$/.test(value) && Number(value) > 0)
        return Number(value);
    }
  }
  return OUTPUT_SAMPLE_RATE;
}

/**
 * Wait for `promise`, or for `signal` to abort, which gives undefined. Unlike a race against
 * a promise that lasts as long as the connection, it leaves nothing behind on the signal.
 */
async function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  let onAbort!: () => void;
  const aborted = new Promise<undefined>((resolve) => {
    onAbort = () => resolve(undefined);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

function toResult(output: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(output);
    if (isRecord(parsed)) return parsed;
    // tool results are serialized: decode strings and lists, but keep a scalar's exact text
    return { result: typeof parsed === 'string' || Array.isArray(parsed) ? parsed : output };
  } catch {
    return { result: output };
  }
}

function classifyError(error: unknown, created: boolean): 'fatal' | 'retry' | 'request' {
  let status: unknown;
  let code: unknown;
  if (isRecord(error)) {
    status = error.status;
    code = error.code;
    if (typeof code === 'string') {
      status = status || code;
      code = undefined;
    }
  }
  status = typeof status === 'string' ? status.toUpperCase() : undefined;
  code = typeof code === 'number' && Number.isInteger(code) ? code : undefined;
  const matches = (statuses: Set<string>, codes: Set<number>) =>
    (typeof status === 'string' && statuses.has(status)) ||
    (typeof code === 'number' && codes.has(code));
  if (!created) {
    return matches(FATAL_ERROR_STATUSES, new Set([...FATAL_ERROR_CODES, ...FATAL_RPC_CODES]))
      ? 'fatal'
      : 'retry';
  }
  return matches(AUTH_ERROR_STATUSES, AUTH_ERROR_CODES) ? 'fatal' : 'request';
}

function downmix(frame: AudioFrame): AudioFrame {
  const mono = new Int16Array(frame.samplesPerChannel);
  for (let sample = 0; sample < mono.length; sample++) {
    let sum = 0;
    for (let channel = 0; channel < frame.channels; channel++)
      sum += frame.data[sample * frame.channels + channel]!;
    mono[sample] = Math.trunc(sum / frame.channels);
  }
  return new AudioFrame(mono, frame.sampleRate, NUM_CHANNELS, mono.length);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFunctionResultEvent(event: GeminiLiveDuplexClientEvent): event is FunctionResultEvent {
  return (
    event.event_type === 'function_result' &&
    typeof event.call_id === 'string' &&
    typeof event.name === 'string'
  );
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function jsonErrorBody(value: unknown): object | string | number | boolean | null {
  if (value === null || ['string', 'number', 'boolean'].includes(typeof value))
    return value as string | number | boolean | null;
  return isRecord(value) ? value : String(value);
}
