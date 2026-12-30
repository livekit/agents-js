// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { AudioFrame, AudioResampler, VideoBufferType, type VideoFrame } from '@livekit/rtc-node';
import type { IncomingMessage } from 'node:http';
import { ReadableStream, type ReadableStreamDefaultController } from 'node:stream/web';
import sharp from 'sharp';
import WebSocket from 'ws';
import { APIConnectionError, APIError, APITimeoutError } from '../_exceptions.js';
import { AudioByteStream } from '../audio.js';
import { type LanguageCode, normalizeLanguage } from '../language.js';
import { log } from '../log.js';
import { ATTR_LK_ERROR } from '../telemetry/trace_types.js';
import { type APIConnectOptions, DEFAULT_API_CONNECT_OPTIONS, intervalForRetry } from '../types.js';
import { Future, shortuuid } from '../utils.js';
import * as llm from './index.js';

const INPUT_SAMPLE_RATE = 16000;
const OUTPUT_SAMPLE_RATE = 24000;
const NUM_CHANNELS = 1;
const KEEPALIVE_INTERVAL = 100;
const KEEPALIVE_IDLE = 200;
const KEEPALIVE_SAMPLES = INPUT_SAMPLE_RATE / 10;
const SILENCE_CHUNK = Buffer.alloc(KEEPALIVE_SAMPLES * 2 * NUM_CHANNELS).toString('base64');
const MIN_VIDEO_INTERVAL = 1000;
const CREATE_TIMEOUT = 10000;
const STABLE_INTERACTION = 10000;
const CLOSE_TIMEOUT = 1000;
const DEFAULT_LIVENESS_TIMEOUT = 6000;
const WS_CLOSE_POLICY_VIOLATION = 1008;
const WS_CLOSE_INVALID_ARGUMENT = 1007;
const FATAL_MONITOR_CLOSE_CODES = new Set([1002, 1003, 1007, 1008, 1009, 1010]);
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
const MAX_INLINED_SCHEMA_UNITS = 50000;
const SCHEMA_UNIT_CHARS = 16;
const MAX_INLINED_SCHEMA_DEPTH = 64;
const OUTPUT_SILENCE_RMS = 0.0007;
const STALE_ON_RECONNECT = new Set(['input.audio.append', 'input.video.append']);

const DEFAULT_IMAGE_ENCODE_OPTIONS: GeminiLiveDuplexImageEncodeOptions = {
  format: 'JPEG',
  quality: 80,
  resizeOptions: { width: 640, height: 640, strategy: 'scale_aspect_fit' },
};

export type GeminiLiveDuplexThinkingLevel =
  | 'low'
  | 'medium'
  | 'high'
  | (string & NonNullable<unknown>);

export interface GeminiLiveDuplexImageEncodeOptions {
  format?: 'JPEG' | string;
  quality?: number;
  resizeOptions?: {
    width: number;
    height: number;
    strategy?:
      | 'center_aspect_fit'
      | 'center_aspect_cover'
      | 'scale_aspect_fit'
      | 'scale_aspect_cover'
      | 'skew';
  };
}

export interface GeminiLiveDuplexModelOptions {
  model: string;
  baseURL: string;
  apiKey?: string;
  voice?: string;
  language?: LanguageCode | string;
  thinkingLevel?: GeminiLiveDuplexThinkingLevel;
  imageEncodeOptions?: GeminiLiveDuplexImageEncodeOptions;
  connOptions?: APIConnectOptions & { livenessTimeoutMs?: number };
}

interface DuplexOptions {
  model: string;
  voice?: string;
  language?: string;
  thinkingLevel?: string;
  apiKey: string;
  baseURL: string;
  imageEncodeOptions: GeminiLiveDuplexImageEncodeOptions;
  connOptions: APIConnectOptions & { livenessTimeoutMs: number };
}

interface Transcript {
  source: 'user' | 'model';
  messageId: string;
  text: string;
  startedAt: number;
}

type WireEvent = Record<string, unknown>;

/** Gemini Live full-duplex voice model on the Live Interactions API. */
export class GeminiLiveDuplexModel extends llm.DuplexModel {
  /** @internal */
  readonly _opts: DuplexOptions;

  constructor(options: GeminiLiveDuplexModelOptions) {
    super({
      userTranscription: true,
      autoToolReplyGeneration: true,
      midSessionChatCtxUpdate: false,
      midSessionInstructionsUpdate: false,
      midSessionToolsUpdate: false,
    });
    const language =
      options.language === undefined ? undefined : normalizeLanguage(options.language);
    if (language !== undefined && language !== SUPPORTED_LANGUAGE) {
      log().warn(
        { language },
        `Gemini Live Duplex supports ${SUPPORTED_LANGUAGE} only; the server may refuse the language`,
      );
    }
    const connOptions = options.connOptions ?? DEFAULT_API_CONNECT_OPTIONS;
    this._opts = {
      model: options.model,
      voice: options.voice,
      language,
      thinkingLevel: options.thinkingLevel,
      apiKey: options.apiKey ?? '',
      baseURL: options.baseURL,
      imageEncodeOptions: {
        ...DEFAULT_IMAGE_ENCODE_OPTIONS,
        ...options.imageEncodeOptions,
        resizeOptions: {
          ...DEFAULT_IMAGE_ENCODE_OPTIONS.resizeOptions!,
          ...options.imageEncodeOptions?.resizeOptions,
        },
      },
      connOptions: {
        ...DEFAULT_API_CONNECT_OPTIONS,
        ...connOptions,
        livenessTimeoutMs: options.connOptions?.livenessTimeoutMs ?? DEFAULT_LIVENESS_TIMEOUT,
      },
    };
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

/** A Gemini Live Duplex session, including raw Gemini wire-event callbacks. */
export class GeminiLiveDuplexSession extends llm.DuplexSession<{
  gemini_server_event_received: (event: WireEvent) => void;
  gemini_client_event_queued: (event: WireEvent) => void;
}> {
  private readonly liveModel: GeminiLiveDuplexModel;
  private readonly opts: DuplexOptions;
  private readonly logger = log();
  private readonly debug = Number(process.env.LK_GOOGLE_DEBUG ?? 0) !== 0;
  private _tools = llm.ToolContext.empty();
  private instructions?: string;
  private queue: WireEvent[] = [];
  private queueWaiters: Array<() => void> = [];
  private queueClosed = false;
  private audioController!: ReadableStreamDefaultController<llm.DuplexAudioFrame>;
  private audioClosed = false;
  private readonly output = new ReadableStream<llm.DuplexAudioFrame>({
    start: (controller) => {
      this.audioController = controller;
    },
    cancel: () => {
      this.audioClosed = true;
    },
  });
  private inputResampler?: AudioResampler;
  private inputRate?: number;
  private bstream = new AudioByteStream(INPUT_SAMPLE_RATE, NUM_CHANNELS, KEEPALIVE_SAMPLES);
  private createSent = false;
  private created = new Future<boolean>();
  private _interactionId?: string;
  private audioSentUntil = 0;
  private lastAudioPushedAt = -Infinity;
  private inputPending = false;
  private lastVideoAt = 0;
  private numRetries = 0;
  private createdAt?: number;
  private readonly transcripts = new Map<string, Transcript>();
  private readonly calls = new Map<string, [string, number]>();
  private epoch = 0;
  private unsentResult?: WireEvent;
  private readonly resultLkIds = new Map<string, string>();
  private toolsWarned = false;
  private sentTools = new Set<string>();
  private reconnecting = false;
  private betweenInteractions = true;
  private activeWs?: WebSocket;
  private readonly shutdown = new AbortController();
  private readonly mainTask: Promise<void>;

  constructor(model: GeminiLiveDuplexModel) {
    super(model);
    this.liveModel = model;
    this.opts = {
      ...model._opts,
      imageEncodeOptions: {
        ...model._opts.imageEncodeOptions,
        resizeOptions: { ...model._opts.imageEncodeOptions.resizeOptions! },
      },
      connOptions: { ...model._opts.connOptions },
    };
    this.mainTask = Promise.resolve()
      .then(() => this.main())
      .catch((error: unknown) => {
        if (!this._closing) {
          this.logger.error({ [ATTR_LK_ERROR]: error }, 'Gemini Live Duplex session failed');
        }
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

  get backgroundWorkRunning(): boolean {
    return [...this.calls.values()].some(([, epoch]) => epoch === this.epoch);
  }

  /** Queue a raw Live Interactions client event. */
  sendEvent(event: WireEvent): void {
    if (this.queueClosed) return;
    this.queue.push(event);
    this.wakeQueue();
  }

  private wakeQueue(): void {
    for (const wake of this.queueWaiters.splice(0)) wake();
  }

  private async nextEvent(signal: AbortSignal): Promise<WireEvent | undefined> {
    while (!this.queue.length && !this.queueClosed && !signal.aborted) {
      await new Promise<void>((resolve) => {
        const wake = () => {
          signal.removeEventListener('abort', wake);
          resolve();
        };
        this.queueWaiters.push(wake);
        signal.addEventListener('abort', wake, { once: true });
      });
    }
    return this.queue.shift();
  }

  private createEvent(): WireEvent {
    const model = this.opts.model;
    const event: WireEvent = {
      event_type: 'interaction.create',
      model: model.startsWith('models/') ? model : `models/${model}`,
      store: false,
    };
    if (this.instructions) event.system_instruction = this.instructions;
    const tools = buildTools(
      this._tools.flatten(),
      !this.toolsWarned,
      (tool, warn) => this.providerToolSchema(tool, warn),
      this.logger,
    );
    if (tools.length) event.tools = tools;
    this.toolsWarned = true;
    this.sentTools = toolSet(tools);

    const generationConfig: WireEvent = {};
    if (this.opts.voice || this.opts.language) {
      const speech: Record<string, string> = {};
      if (this.opts.voice) speech.voice = this.opts.voice;
      if (this.opts.language) speech.language = this.opts.language;
      generationConfig.speech_config = [speech];
    }
    if (this.opts.thinkingLevel) generationConfig.thinking_level = this.opts.thinkingLevel;
    if (Object.keys(generationConfig).length) event.generation_config = generationConfig;
    return event;
  }

  private async main(): Promise<void> {
    const maxRetries = this.opts.connOptions.maxRetry;
    try {
      while (!this.queueClosed) {
        try {
          this.betweenInteractions = true;
          const ws = await this.createWsConnection();
          if (this._closing) {
            await closeQuietly(ws);
            return;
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
          if (this._closing) return;
          if (!(error instanceof APIError)) {
            this.logger.error({ [ATTR_LK_ERROR]: error }, 'Gemini Live Duplex session failed');
            this.emitError(
              new APIConnectionError({
                message: 'Gemini Live Duplex session failed',
                options: { retryable: false },
              }),
              false,
            );
            return;
          }
          const retriesLeft = maxRetries > 0 && this.numRetries < maxRetries;
          if (!(error.retryable && retriesLeft)) {
            this.emitError(error, false);
            if (error.retryable && maxRetries > 0) {
              throw new APIConnectionError({
                message: `Gemini Live Duplex connection failed after ${this.numRetries} attempts`,
                options: { retryable: false },
              });
            }
            throw error;
          }
          if (createdAt !== undefined) {
            this.reconnecting = true;
            this.dropInteraction(true);
          }
          this.created = new Future<boolean>();
          this.emitError(error, true);
          const interval = intervalForRetry(this.opts.connOptions, this.numRetries);
          this.logger.warn(
            { [ATTR_LK_ERROR]: error, retryInterval: interval },
            'Gemini Live Duplex connection failed, retrying',
          );
          await wait(interval, this.shutdown.signal);
          this.numRetries += 1;
        }
      }
    } finally {
      this.queueClosed = true;
      this.wakeQueue();
      this.dropInteraction(false);
      this.inputResampler?.close();
      this.inputResampler = undefined;
      if (!this.audioClosed) {
        this.audioClosed = true;
        this.audioController.close();
      }
    }
  }

  private dropInteraction(lost: boolean): void {
    for (const transcript of this.transcripts.values()) this.endTranscript(transcript);
    this.transcripts.clear();
    this.epoch += 1;
    while (this.calls.size > MAX_LOST_CALLS) this.calls.delete(this.calls.keys().next().value!);
    const queued = this.unsentResult ? [this.unsentResult, ...this.queue] : [...this.queue];
    this.unsentResult = undefined;
    this.queue = [];
    for (const event of queued) {
      if (event.event_type === 'function_result') this.logUnsentResult(event, lost);
      else if (lost && !STALE_ON_RECONNECT.has(String(event.event_type ?? ''))) {
        this.sendEvent(event);
      }
    }
    this.resultLkIds.clear();
  }

  private logUnsentResult(event: WireEvent, lost: boolean): void {
    const callId = typeof event.call_id === 'string' ? event.call_id : '';
    logDroppedResult(this.logger, event.name, this.resultLkIds.get(callId), callId, lost);
    this.resultLkIds.delete(callId);
  }

  private resetForReconnect(): void {
    this.logger.warn(
      { interactionId: this._interactionId },
      'Gemini Live Duplex reconnected as a new interaction; the model does not remember the conversation so far',
    );
    this.bstream = new AudioByteStream(INPUT_SAMPLE_RATE, NUM_CHANNELS, KEEPALIVE_SAMPLES);
    this.inputResampler?.close();
    this.inputResampler = undefined;
    this.inputRate = undefined;
    this.inputPending = false;
    this._interactionId = undefined;
  }

  /** The endpoint and headers for each new connection. Plugins may override this. */
  protected async createWsUrlAndHeaders(): Promise<{
    url: string | URL;
    headers: Record<string, string>;
  }> {
    return {
      url: this.opts.baseURL,
      headers: { 'x-goog-api-key': this.opts.apiKey, 'User-Agent': 'LiveKit Agents' },
    };
  }

  /** Convert a provider tool, or return undefined when this engine does not support it. */
  protected providerToolSchema(_tool: llm.ProviderTool, _warn: boolean): WireEvent | undefined {
    return undefined;
  }

  /** Convert a refused WebSocket upgrade into the provider-specific API error. */
  protected createWsHandshakeError(response: IncomingMessage): APIError {
    const status = response.statusCode ?? -1;
    return new APIConnectionError({
      message: `Gemini Live Duplex handshake failed (${status})`,
      options: { retryable: !FATAL_ERROR_CODES.has(status) },
    });
  }

  protected async createWsConnection(): Promise<WebSocket> {
    const { url, headers } = await this.createWsUrlAndHeaders();
    // an abort during that await has already fired, so the listener below would miss it
    if (this.shutdown.signal.aborted) {
      throw new APIConnectionError({ message: 'Gemini Live Duplex connection closed' });
    }
    const started = performance.now();
    return await new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(url, { headers, handshakeTimeout: this.opts.connOptions.timeoutMs });
      let waiting = true;
      const finish = (error?: Error) => {
        if (!waiting) return;
        waiting = false;
        cleanup();
        if (error) reject(error);
        else {
          this._reportConnectionAcquired(performance.now() - started);
          resolve(ws);
        }
      };
      const onOpen = () => finish();
      const onUnexpectedResponse = (_request: unknown, response: IncomingMessage) => {
        response.resume();
        finish(this.createWsHandshakeError(response));
        terminateQuietly(ws);
      };
      const onError = () =>
        finish(new APIConnectionError({ message: 'Gemini Live Duplex connection error' }));
      const onClose = () =>
        finish(new APIConnectionError({ message: 'Gemini Live Duplex connection error' }));
      const onAbort = () => {
        terminateQuietly(ws);
        finish(new APIConnectionError({ message: 'Gemini Live Duplex connection closed' }));
      };
      const cleanup = () => {
        ws.off('open', onOpen);
        ws.off('unexpected-response', onUnexpectedResponse);
        ws.off('error', onError);
        ws.off('close', onClose);
        this.shutdown.signal.removeEventListener('abort', onAbort);
      };
      ws.once('open', onOpen);
      ws.once('unexpected-response', onUnexpectedResponse);
      ws.once('error', onError);
      ws.once('close', onClose);
      this.shutdown.signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private async runWs(ws: WebSocket): Promise<void> {
    this.activeWs = ws;
    const done = new Future<Error | undefined>();
    const connection = new AbortController();
    let closing = false;
    let lastReceived = performance.now();
    let pingSent = false;
    const touch = () => {
      lastReceived = performance.now();
      pingSent = false;
    };
    const closed = new Future<void>();
    const onClose = (code: number, reason: Buffer) => {
      closed.resolve();
      if (closing || this._closing) done.resolve(undefined);
      else done.resolve(this.closedError(code, reason.toString()));
    };
    const onError = () => {
      if (!closing && !this._closing) {
        done.resolve(new APIConnectionError({ message: 'Gemini Live Duplex receive failed' }));
      }
    };
    const onMessage = (data: WebSocket.RawData, _isBinary: boolean) => {
      touch();
      if (done.done) return;
      let event: unknown;
      try {
        event = JSON.parse(rawDataToBuffer(data).toString());
      } catch {
        this.logger.warn('Gemini Live Duplex sent a frame that is not JSON; ignoring it');
        return;
      }
      if (!isRecord(event) || this._closing) return;
      this.emit('gemini_server_event_received', event);
      try {
        this.handleEvent(event);
      } catch (error) {
        if (error instanceof APIError) done.resolve(error);
        else {
          this.logger.warn(
            { type: event.event_type, errorType: errorName(error) },
            'failed to handle Gemini Live Duplex event',
          );
        }
      }
    };
    ws.on('message', onMessage);
    ws.on('ping', touch);
    ws.on('pong', touch);
    ws.on('close', onClose);
    ws.on('error', onError);

    const liveness = setInterval(
      () => {
        const idle = performance.now() - lastReceived;
        if (idle >= this.opts.connOptions.livenessTimeoutMs) {
          done.resolve(new APIConnectionError({ message: 'Gemini Live Duplex receive failed' }));
        } else if (!pingSent && idle >= this.opts.connOptions.livenessTimeoutMs / 3) {
          pingSent = true;
          try {
            ws.ping();
          } catch {
            done.resolve(new APIConnectionError({ message: 'Gemini Live Duplex receive failed' }));
          }
        }
      },
      Math.max(10, this.opts.connOptions.livenessTimeoutMs / 3),
    );

    const sendTask = (async () => {
      await Promise.race([this._configured.wait(), abortPromise(connection.signal)]);
      if (this._closing || connection.signal.aborted) {
        closing = true;
        done.resolve(undefined);
        return;
      }
      this.createSent = true;
      await this.wsSend(ws, this.createEvent());
      const created = await Promise.race([
        this.created.await,
        wait(CREATE_TIMEOUT, connection.signal).then(() => undefined),
      ]).catch((error: Error) => {
        done.resolve(error);
        return undefined;
      });
      if (done.done) return;
      if (connection.signal.aborted) return;
      if (created === false) {
        closing = true;
        done.resolve(undefined);
        return;
      }
      if (created !== true) {
        throw new APIConnectionError({
          message: 'Gemini Live Duplex interaction was not created',
        });
      }
      while (!connection.signal.aborted) {
        const event = await this.nextEvent(connection.signal);
        if (!event) break;
        if (this._closing) {
          if (event.event_type === 'function_result') this.logUnsentResult(event, false);
          break;
        }
        const isResult = event.event_type === 'function_result';
        if (isResult) this.unsentResult = event;
        await this.wsSend(ws, event);
        if (isResult) {
          this.unsentResult = undefined;
          this.resultLkIds.delete(typeof event.call_id === 'string' ? event.call_id : '');
        }
      }
      closing = true;
      if (ws.readyState === WebSocket.OPEN) {
        await withTimeout(
          this.wsSend(ws, { event_type: 'interaction.disconnect' }),
          CLOSE_TIMEOUT,
        ).catch(() => undefined);
      }
      done.resolve(undefined);
    })().catch((error: unknown) => {
      done.resolve(
        // wsSend reports send failures as API errors; anything else can't be fixed by a retry
        error instanceof Error
          ? error
          : new APIConnectionError({ message: 'Gemini Live Duplex send failed' }),
      );
    });

    const keepalive = setInterval(() => {
      if (!this.created.done || this.created.result !== true || connection.signal.aborted) return;
      const now = performance.now();
      if (now - this.lastAudioPushedAt >= KEEPALIVE_IDLE) {
        this.flushInput();
        if (now + KEEPALIVE_INTERVAL / 2 >= this.audioSentUntil) {
          this.sendAudio(SILENCE_CHUNK, KEEPALIVE_SAMPLES);
        }
      }
    }, KEEPALIVE_INTERVAL / 2);

    try {
      const error = await done.await;
      if (error) throw error;
    } finally {
      connection.abort();
      clearInterval(liveness);
      clearInterval(keepalive);
      ws.off('message', onMessage);
      ws.off('ping', touch);
      ws.off('pong', touch);
      ws.off('error', onError);
      if (!closed.done) {
        ws.terminate();
        await Promise.race([closed.await, wait(CLOSE_TIMEOUT)]).catch(() => undefined);
      }
      ws.off('close', onClose);
      await sendTask;
      if (this.activeWs === ws) this.activeWs = undefined;
    }
  }

  private closedError(code: number, reason: string): APIConnectionError {
    let retryable = !FATAL_MONITOR_CLOSE_CODES.has(code);
    if (code === WS_CLOSE_INVALID_ARGUMENT) retryable = this.created.done && this.created.result;
    else if (code === WS_CLOSE_POLICY_VIOLATION) retryable = false;
    return new APIConnectionError({
      message:
        `Gemini Live Duplex connection closed unexpectedly (code ${code})` +
        (reason ? `: ${reason}` : ''),
      options: { retryable },
    });
  }

  private async wsSend(ws: WebSocket, event: WireEvent): Promise<void> {
    this.emit('gemini_client_event_queued', event);
    const type = event.event_type;
    if (this.debug && type !== 'input.audio.append' && type !== 'input.video.append') {
      this.logger.debug({ 'lk.pii.event': event }, 'Gemini Live Duplex client event');
    }
    await new Promise<void>((resolve, reject) => {
      try {
        ws.send(JSON.stringify(event), (error) => {
          if (error) reject(new APIConnectionError({ message: 'Gemini Live Duplex send failed' }));
          else resolve();
        });
      } catch {
        reject(new APIConnectionError({ message: 'Gemini Live Duplex send failed' }));
      }
    });
  }

  private handleEvent(event: WireEvent): void {
    const type = typeof event.event_type === 'string' ? event.event_type : '';
    if (this.debug && type !== 'output.audio.append') {
      this.logger.debug({ 'lk.pii.event': event }, 'Gemini Live Duplex server event');
    }
    if (type === 'interaction.created' || type === 'interaction.connected') {
      if (this.reconnecting) {
        this.reconnecting = false;
        this.resetForReconnect();
        this.emit('session_reconnected', {});
      }
      const id = event.interaction_id ?? event.id;
      if (typeof id === 'string') this._interactionId = id;
      if (this.createdAt === undefined) this.createdAt = performance.now();
      if (!this.created.done) this.created.resolve(true);
    } else if (type === 'output.audio.append') this.handleOutputAudio(event);
    else if (type === 'output.transcript.start') this.handleTranscriptStart(event);
    else if (type === 'output.transcript.delta') this.handleTranscriptDelta(event);
    else if (type === 'output.transcript.stop') {
      const id = typeof event.transcript_id === 'string' ? event.transcript_id : '';
      const transcript = this.transcripts.get(id);
      if (transcript) {
        this.transcripts.delete(id);
        this.endTranscript(transcript);
      }
    } else if (type === 'function_call') this.handleFunctionCall(event);
    else if (type === 'error') this.handleError(event);
    else if (type === 'output.audio.start' || type === 'interaction.status_update') {
      this.logger.debug({ type, status: event.status }, 'Gemini Live Duplex event');
    } else if (this.debug) {
      this.logger.debug({ type }, 'unhandled Gemini Live Duplex event');
    }
  }

  private handleOutputAudio(event: WireEvent): void {
    const data = Buffer.from(typeof event.data === 'string' ? event.data : '', 'base64');
    if (!data.length || this.audioClosed) return;
    const samples = new Int16Array(Math.floor(data.length / 2));
    for (let i = 0; i < samples.length; i++) samples[i] = data.readInt16LE(i * 2);
    this.audioController.enqueue({
      frame: new AudioFrame(samples, pcmRate(event.mime_type), NUM_CHANNELS, samples.length),
    });
  }

  private handleTranscriptStart(event: WireEvent): void {
    const id = typeof event.transcript_id === 'string' ? event.transcript_id : '';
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
      if (previous) {
        this.transcripts.delete(id);
        this.endTranscript(previous);
      }
    }
    this.transcripts.set(id, {
      source,
      messageId: shortuuid('speech_'),
      text: '',
      startedAt: Date.now(),
    });
    if (source === 'user') this.emit('input_speech_started', {});
  }

  private handleTranscriptDelta(event: WireEvent): void {
    if (String(event.transcription_type ?? '').toLowerCase() === 'interim') return;
    if (typeof event.text !== 'string' || !event.text) return;
    const id = typeof event.transcript_id === 'string' ? event.transcript_id : '';
    const transcript = this.transcripts.get(id);
    if (!transcript) return;
    transcript.text += event.text;
    if (transcript.source === 'user') {
      this.emit('input_audio_transcription_completed', {
        itemId: transcript.messageId,
        transcript: transcript.text,
        isFinal: false,
        turnStartedAt: transcript.startedAt,
      });
    } else this.emit('transcript_delta', { text: event.text });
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

  private handleFunctionCall(event: WireEvent): void {
    const callId = typeof event.call_id === 'string' ? event.call_id : '';
    const name = typeof event.name === 'string' ? event.name : '';
    if (!callId || !name) {
      this.logger.warn(
        { 'lk.pii.call_id': callId, 'lk.pii.function': name },
        'Gemini Live Duplex dropping function call with missing fields',
      );
      return;
    }
    if ([...this.calls.values()].some(([id, epoch]) => id === callId && epoch === this.epoch)) {
      return;
    }
    const lkCallId = shortuuid('call_');
    this.calls.set(lkCallId, [callId, this.epoch]);
    const args =
      typeof event.arguments === 'string' ? event.arguments : JSON.stringify(event.arguments ?? {});
    this.emit('function_call', new llm.FunctionCall({ callId: lkCallId, name, args }));
  }

  private handleError(event: WireEvent): void {
    const error = event.error ?? event;
    this.logger.error({ [ATTR_LK_ERROR]: error }, 'Gemini Live Duplex returned an error');
    const message =
      isRecord(error) && typeof error.message === 'string' ? error.message : undefined;
    const kind = classifyError(error, this.created.done && this.created.result);
    const apiError = new APIError(
      `Gemini Live Duplex returned an error: ${message ?? stringify(error)}`,
      { body: jsonBody(error), retryable: kind !== 'fatal' },
    );
    if (kind !== 'request') throw apiError;
    this.emitError(apiError, true);
  }

  private emitError(error: Error, recoverable: boolean): void {
    this.emit('error', {
      type: 'realtime_model_error',
      timestamp: Date.now(),
      label: this.liveModel.label(),
      error,
      recoverable,
    });
  }

  private acceptsInput(): boolean {
    return !this.queueClosed && this.created.done && this.created.result;
  }

  pushAudio(frame: AudioFrame): void {
    if (!this.acceptsInput()) return;
    this.lastAudioPushedAt = performance.now();
    this.inputPending = true;
    if (frame.channels !== NUM_CHANNELS) frame = downmix(frame);
    if (this.inputResampler && frame.sampleRate !== this.inputRate) this.flushResampler();
    if (!this.inputResampler && frame.sampleRate !== INPUT_SAMPLE_RATE) {
      this.inputResampler = new AudioResampler(frame.sampleRate, INPUT_SAMPLE_RATE, NUM_CHANNELS);
      this.inputRate = frame.sampleRate;
    }
    for (const resampled of this.inputResampler ? this.inputResampler.push(frame) : [frame]) {
      for (const chunk of this.bstream.write(resampled.data)) this.sendFrame(chunk);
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
    for (const frame of this.inputResampler.flush()) {
      for (const chunk of this.bstream.write(frame.data)) this.sendFrame(chunk);
    }
    this.inputResampler.close();
    this.inputResampler = undefined;
    this.inputRate = undefined;
  }

  private sendFrame(frame: AudioFrame): void {
    const data = Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength);
    this.sendAudio(data.toString('base64'), frame.samplesPerChannel);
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
    void encodeJpeg(frame, this.opts.imageEncodeOptions)
      .then((encoded) => {
        if (epoch !== this.epoch || !this.acceptsInput()) return;
        this.sendEvent({
          event_type: 'input.video.append',
          mime_type: 'image/jpeg',
          data: encoded.toString('base64'),
        });
      })
      .catch((error: unknown) => {
        this.logger.warn({ [ATTR_LK_ERROR]: error }, 'failed to encode Gemini Live Duplex video');
      });
  }

  protected async closeConnection(): Promise<void> {
    if (!this.created.done) this.created.resolve(false);
    this.queueClosed = true;
    this.wakeQueue();
    if (this.betweenInteractions) this.shutdown.abort();
    let finished = false;
    await Promise.race([
      this.mainTask.then(() => {
        finished = true;
      }),
      wait(CLOSE_TIMEOUT),
    ]);
    if (!finished) this.activeWs?.terminate();
    this.shutdown.abort();
    await this.mainTask;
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
    const newTools = tools.copy();
    if (
      this.createSent &&
      !setsEqual(
        toolSet(
          buildTools(
            newTools.flatten(),
            false,
            (tool, warn) => this.providerToolSchema(tool, warn),
            this.logger,
          ),
        ),
        this.sentTools,
      )
    ) {
      throw new llm.RealtimeError(
        'Gemini Live Duplex tools are immutable after the interaction starts',
      );
    }
    this._tools = newTools;
  }

  async _appendItems(items: llm.ChatItem[]): Promise<void> {
    const dropped: string[] = [];
    for (const item of items) {
      if (item.type === 'function_call_output' && (this._closing || this.queueClosed)) {
        const call = this.calls.get(item.callId);
        this.calls.delete(item.callId);
        logDroppedResult(this.logger, item.name, item.callId, call?.[0], false);
      } else if (item.type === 'function_call_output' && this.calls.has(item.callId)) {
        const [callId, epoch] = this.calls.get(item.callId)!;
        this.calls.delete(item.callId);
        if (epoch !== this.epoch) {
          logDroppedResult(this.logger, item.name, item.callId, callId, true);
          continue;
        }
        this.resultLkIds.set(callId, item.callId);
        if (!item.replyRequired) {
          this.logger.warn(
            { function: item.name },
            'a tool result wants no reply, but Gemini Live Duplex may speak about it anyway: the API has no way to send a result silently',
          );
        }
        this.sendEvent({
          event_type: 'function_result',
          call_id: callId,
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
    ) {
      this.logger.warn('toolChoice is not supported by Gemini Live Duplex, ignoring');
    }
  }
}

function buildTools(
  tools: llm.Tool[],
  warn: boolean,
  providerTool: (tool: llm.ProviderTool, warn: boolean) => WireEvent | undefined,
  logger: ReturnType<typeof log>,
): WireEvent[] {
  const out: WireEvent[] = [];
  for (const tool of tools) {
    if (llm.isFunctionTool(tool)) {
      out.push({
        type: 'function',
        name: tool.name,
        description: tool.description,
        parameters: portableParameters(
          llm.toJsonSchema(tool.parameters, false, false) as WireEvent,
          tool.name,
          warn,
          logger,
        ),
      });
    } else if (llm.isProviderTool(tool)) {
      const wire = providerTool(tool, warn);
      if (wire) out.push(wire);
      else if (warn) {
        logger.warn({ tool: tool.constructor.name }, 'Gemini Live Duplex ignores unsupported tool');
      }
    } else if (warn) {
      logger.warn({ tool: typeof tool }, 'Gemini Live Duplex ignores unsupported tool');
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
  const data = { function: name, callId, serverCallId };
  if (lost) {
    logger.warn(
      data,
      'Gemini Live Duplex dropping a tool result: the interaction that made the call was lost to a reconnect',
    );
  } else logger.debug(data, 'Gemini Live Duplex discarding a tool result: the session is closed');
}

function toolSet(tools: WireEvent[]): Set<string> {
  return new Set(tools.map(stableStringify));
}

function setsEqual(left: Set<string>, right: Set<string>): boolean {
  return left.size === right.size && [...left].every((value) => right.has(value));
}

class TooLarge extends Error {}
class TooDeep extends Error {}
const MISSING = Symbol('missing');
const SCHEMA_DEFS = new Set(['$defs', 'definitions']);
const SCHEMA_MAPS = new Set(['properties', 'patternProperties']);
const SCHEMA_LITERALS = new Set(['default', 'enum', 'const', 'examples']);

function portableParameters(
  schema: WireEvent,
  name: unknown,
  warn: boolean,
  logger: ReturnType<typeof log>,
): WireEvent {
  // the dialect marker isn't part of the parameters, and some endpoints refuse it
  schema = Object.fromEntries(Object.entries(schema).filter(([key]) => key !== '$schema'));
  let portable: unknown;
  try {
    portable = portableSchema(schema, logger);
  } catch (error) {
    if (warn) {
      logger.warn(
        { function: name, [ATTR_LK_ERROR]: error },
        "Gemini Live Duplex sends a tool's parameters with open $refs because they could not be inlined",
      );
    }
    return isObjectSchema(schema) ? schema : { ...schema, type: 'object' };
  }
  if (!isRecord(portable) || !isObjectSchema(portable, true)) {
    logger.debug('Gemini Live Duplex sends tool parameters that are not an object as empty');
    return { type: 'object', properties: {} };
  }
  return 'type' in portable ? portable : { ...portable, type: 'object' };
}

function portableSchema(schema: WireEvent, logger: ReturnType<typeof log>): unknown {
  const expanded = new Map<string, { value: unknown; size: number; height: number }>();
  const targets = new Map<string, unknown>();
  let nodes = 0;
  let reached = 0;
  const count = (amount: number) => {
    nodes += amount;
    if (nodes > MAX_INLINED_SCHEMA_UNITS) throw new TooLarge();
  };
  const weight = (value: unknown) =>
    typeof value === 'string' ? 1 + Math.floor(value.length / SCHEMA_UNIT_CHARS) : 1;
  const countLiteral = (value: unknown): number => {
    if (Array.isArray(value)) return 1 + value.reduce((sum, item) => sum + countLiteral(item), 0);
    if (isRecord(value)) {
      return (
        1 +
        Object.entries(value).reduce(
          (sum, [key, item]) => sum + weight(key) + countLiteral(item),
          0,
        )
      );
    }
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
    for (const raw of pointer ? pointer.slice(1).split('/') : []) {
      const part = raw.replace(/~1/g, '/').replace(/~0/g, '~');
      if (isRecord(node) && part in node) node = node[part];
      else if (Array.isArray(node) && isArrayIndex(part) && Number(part) < node.length)
        node = node[Number(part)];
      else return MISSING;
    }
    return node;
  };
  const pointer = (ref: string) => {
    if (!targets.has(ref)) targets.set(ref, follow(ref));
    return targets.get(ref);
  };
  const walk = (node: unknown, path: Set<string>, depth: number): [unknown, Set<string>] => {
    if (depth > MAX_INLINED_SCHEMA_DEPTH) throw new TooDeep();
    reached = Math.max(reached, depth);
    if (Array.isArray(node)) {
      count(1);
      const cut = new Set<string>();
      const items = node.map((item) => {
        const [value, itemCut] = walk(item, path, depth + 1);
        for (const ref of itemCut) cut.add(ref);
        return value;
      });
      return [items, cut];
    }
    if (!isRecord(node)) {
      count(weight(node));
      return [node, new Set()];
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
          [resolved, cut] = walk(target, new Set([...path, ref]), depth + 1);
          const height = reached - (depth + 1);
          reached = Math.max(outerReached, reached);
          cut.delete(ref);
          if (!cut.size) expanded.set(ref, { value: resolved, size: nodes - before, height });
        }
      }
      const siblingsNode = Object.fromEntries(
        Object.entries(node).filter(([key]) => key !== '$ref'),
      );
      const [siblings, siblingCut] = walk(siblingsNode, path, depth);
      for (const item of siblingCut) cut.add(item);
      if (isRecord(siblings) && !Object.keys(siblings).length) return [resolved, cut];
      if (!isRecord(resolved)) return [resolved === true ? siblings : resolved, cut];
      return [{ ...resolved, ...(isRecord(siblings) ? siblings : {}) }, cut];
    }
    count(1);
    const out: WireEvent = {};
    const cut = new Set<string>();
    for (const [key, value] of Object.entries(node)) {
      if (SCHEMA_DEFS.has(key) || key === 'title' || key === 'discriminator') continue;
      count(weight(key));
      if (SCHEMA_LITERALS.has(key)) {
        count(countLiteral(value));
        out[key] = value;
      } else if (SCHEMA_MAPS.has(key) && isRecord(value)) {
        count(1);
        const properties: WireEvent = {};
        for (const [name, property] of Object.entries(value)) {
          count(weight(name));
          const [converted, propertyCut] = walk(property, path, depth + 1);
          properties[name] = converted;
          for (const item of propertyCut) cut.add(item);
        }
        out[key] = properties;
      } else {
        const [converted, valueCut] = walk(value, path, depth + 1);
        out[key] = converted;
        for (const item of valueCut) cut.add(item);
      }
    }
    return [out, cut];
  };
  return walk(schema, new Set(), 0)[0];
}

function isArrayIndex(part: string): boolean {
  return part === '0' || (/^[1-9][0-9]*$/.test(part) && Number.isSafeInteger(Number(part)));
}

function isObjectSchema(schema: WireEvent, defaultValue = false): boolean {
  const type = schema.type;
  if (type === undefined) return defaultValue;
  return type === 'object' || (Array.isArray(type) && type.includes('object'));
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

function toResult(output: string): WireEvent {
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
  if (!created) {
    if (
      (typeof status === 'string' && FATAL_ERROR_STATUSES.has(status)) ||
      (typeof code === 'number' && (FATAL_ERROR_CODES.has(code) || FATAL_RPC_CODES.has(code)))
    )
      return 'fatal';
    return 'retry';
  }
  if (
    (typeof status === 'string' && AUTH_ERROR_STATUSES.has(status)) ||
    (typeof code === 'number' && AUTH_ERROR_CODES.has(code))
  )
    return 'fatal';
  return 'request';
}

function downmix(frame: AudioFrame): AudioFrame {
  const mono = new Int16Array(frame.samplesPerChannel);
  for (let i = 0; i < mono.length; i++) {
    let sum = 0;
    for (let channel = 0; channel < frame.channels; channel++) {
      sum += frame.data[i * frame.channels + channel]!;
    }
    mono[i] = Math.trunc(sum / frame.channels);
  }
  return new AudioFrame(mono, frame.sampleRate, NUM_CHANNELS, mono.length);
}

async function encodeJpeg(
  input: VideoFrame,
  options: GeminiLiveDuplexImageEncodeOptions,
): Promise<Buffer> {
  const frame =
    input.type === VideoBufferType.RGBA || input.type === VideoBufferType.RGB24
      ? input
      : input.convert(VideoBufferType.RGBA);
  const channels = frame.type === VideoBufferType.RGB24 ? 3 : 4;
  let image = sharp(frame.data, {
    raw: { width: frame.width, height: frame.height, channels },
  });
  const resize = options.resizeOptions;
  if (resize) {
    const strategy = resize.strategy ?? 'scale_aspect_fit';
    if (strategy === 'skew') {
      image = image.resize(resize.width, resize.height, { fit: 'fill' });
    } else if (strategy === 'center_aspect_fit') {
      image = image.resize(resize.width, resize.height, {
        fit: 'contain',
        background: { r: 0, g: 0, b: 0 },
      });
    } else if (strategy === 'center_aspect_cover') {
      image = image.resize(resize.width, resize.height, { fit: 'cover', position: 'centre' });
    } else if (strategy === 'scale_aspect_cover') {
      image = image.resize(resize.width, resize.height, { fit: 'outside' });
    } else {
      image = image.resize(resize.width, resize.height, { fit: 'inside' });
    }
  }
  return await image.jpeg({ quality: options.quality ?? 80 }).toBuffer();
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function isRecord(value: unknown): value is WireEvent {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringify(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value) ?? String(value);
}

function jsonBody(value: unknown): object | string | number | boolean | null {
  if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) {
    return value as string | number | boolean | null;
  }
  return isRecord(value) ? value : stringify(value);
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

function abortPromise(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) =>
    signal.addEventListener('abort', () => resolve(), { once: true }),
  );
}

async function wait(duration: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(finish, duration);
    const onAbort = () => finish();
    function finish() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function withTimeout<T>(promise: Promise<T>, timeout: number): Promise<T> {
  return await Promise.race([
    promise,
    wait(timeout).then(() => {
      throw new APITimeoutError({});
    }),
  ]);
}

async function closeQuietly(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.CLOSED) return;
  const closed = new Promise<void>((resolve) => ws.once('close', () => resolve()));
  try {
    ws.close();
    await Promise.race([closed, wait(CLOSE_TIMEOUT)]);
  } catch {
    // Closing is best effort.
  } finally {
    if ((ws.readyState as number) !== WebSocket.CLOSED) terminateQuietly(ws);
  }
}

function rawDataToBuffer(data: WebSocket.RawData): Buffer {
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

function terminateQuietly(ws: WebSocket): void {
  ws.once('error', () => {});
  ws.terminate();
}
