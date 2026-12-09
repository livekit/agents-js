// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  type APIConnectOptions,
  APIConnectionError,
  APIError,
  APIStatusError,
  AsyncIterableQueue,
  DEFAULT_API_CONNECT_OPTIONS,
  Future,
  type RealtimeModelMetrics,
  Task,
  delay,
  inference,
  intervalForRetry,
  llm,
  log,
  shortuuid,
  stream,
} from '@livekit/agents';
import { AudioFrame, AudioResampler, type VideoFrame } from '@livekit/rtc-node';
import { decode, encode } from '@msgpack/msgpack';
import { type RawData, WebSocket } from 'ws';
import type { ConverseLanguages } from '../models.js';

export type OwnSpeech = 'natural' | 'quiet';

export const SAMPLE_RATE = 24_000;
const NUM_CHANNELS = 1;
const DUPLEX_PATH = '/v1/duplex/converse';
const FRAME_MS = 20;
export const FRAME_BYTES = (SAMPLE_RATE * 2 * FRAME_MS) / 1000;
const MAX_INPUT_BUFFER_MS = 300;
const MAX_INPUT_BUFFER_BYTES = (SAMPLE_RATE * 2 * MAX_INPUT_BUFFER_MS) / 1000;
export const MAX_UNSENT_AUDIO_FRAMES = MAX_INPUT_BUFFER_MS / FRAME_MS;
const INPUT_CUSHION_BYTES = 2 * FRAME_BYTES;
const INPUT_CATCH_UP_TICKS = 10;
const JITTER_BUFFER_MS = 200;
const PLAYOUT_IDLE_MS = 250;
const AMBIENT_SILENCE_MS = 300;
const MAX_PAUSE_MS = 300;
const AMBIENT_MUTE_TIMEOUT_MS = 5_000;
const UNACKED_ITEM_TTL_MS = 5_000;
const STABLE_CONNECTION_MS = 5_000;
const FADE_OUT_MS = 30;
const CUT_RESUME_WINDOW_MS = 6_000;
const CALLER_COMMIT_WAIT_MS = 1_500;
const ASIDE_POLL_INTERVAL_MS = 100;
const DEFAULT_MAX_TEXT_BYTES = 4096;
const INVALID_REQUEST_CLOSE_CODE = 4400;
const HAS_WORDS = /\w/;
const DEFAULT_BASE_URL = 'https://api.fish.audio';
const USER_AGENT = 'LiveKit Agents';

interface RealtimeOptions {
  voice?: string;
  language?: ConverseLanguages | string;
  ownSpeech: OwnSpeech;
  backchannelStrength?: number;
  eagerTurns: boolean;
  answerAsides: boolean;
  noiseCancellation: boolean;
  playbackDelay: number;
  textRules: boolean;
  baseURL: string;
  apiKey: string;
  connOptions: APIConnectOptions;
}

type WireFrame = Record<string, unknown> & { type: string };
type ServerEvent = Record<string, unknown> & { type?: string };

interface Reply {
  id: string;
  messageId: string;
  userInitiated: boolean;
  messageChannel: stream.StreamChannel<llm.MessageGeneration>;
  functionChannel: stream.StreamChannel<llm.FunctionCall>;
  textChannel: stream.StreamChannel<string>;
  audioChannel: stream.StreamChannel<AudioFrame>;
  createdAt: number;
  eagerId?: string;
  exposed: boolean;
  cancelled: boolean;
  sentText: string;
  sentFirst: boolean;
  sentLast: boolean;
  wireStopped: boolean;
  unsentTail: string;
  continuedBy?: Reply;
  messageSent: boolean;
  started: boolean;
  done: boolean;
  closed: boolean;
  llmDone: boolean;
  pushedChars: number;
  hasAudio: boolean;
  firstAudioAt?: number;
  firstCallId?: string;
  silenceMs: number;
  heldCalls: llm.FunctionCall[];
  llmTask?: Task<void>;
  usage?: llm.CompletionUsage;
  future?: Future<llm.GenerationCreatedEvent>;
  ambient: boolean;
  resumed: boolean;
}

interface Cut {
  reply: Reply;
  unheardText: string;
  createdAt: number;
}

/** @public */
export interface ConverseModelOptions {
  /** LLM that writes replies, or a LiveKit Inference model name. */
  llm: llm.LLM | string;
  voice?: string;
  language?: ConverseLanguages | string;
  ownSpeech?: OwnSpeech;
  backchannelStrength?: number;
  eagerTurns?: boolean;
  answerAsides?: boolean;
  noiseCancellation?: boolean;
  /** Fish Audio's estimated playback delay, in milliseconds. */
  playbackDelay?: number;
  textRules?: boolean;
  apiKey?: string;
  baseURL?: string;
  connOptions?: APIConnectOptions;
}

/** Fish Audio Converse realtime model, backed by the Live 3 Duplex API. @public */
export class ConverseModel extends llm.RealtimeModel {
  readonly _options: RealtimeOptions;
  readonly _llm: llm.LLM;
  private readonly ownsLLM: boolean;
  private readonly sessions = new Set<ConverseSession>();

  constructor(options: ConverseModelOptions) {
    super({
      messageTruncation: false,
      turnDetection: true,
      userTranscription: true,
      autoToolReplyGeneration: false,
      audioOutput: true,
      supportsSay: true,
      manualFunctionCalls: true,
      supportsOverlappingSpeech: true,
      midSessionChatCtxUpdate: true,
      midSessionInstructionsUpdate: true,
      midSessionToolsUpdate: true,
      perResponseToolChoice: true,
    });

    const apiKey = options.apiKey ?? process.env.FISH_API_KEY;
    if (!apiKey) {
      throw new Error(
        'Fish Audio API key is required, either as argument or set FISH_API_KEY environment variable',
      );
    }
    if (
      options.backchannelStrength !== undefined &&
      (!Number.isInteger(options.backchannelStrength) ||
        options.backchannelStrength < 1 ||
        options.backchannelStrength > 10)
    ) {
      throw new Error('backchannelStrength must be an integer from 1 to 10');
    }
    const playbackDelay = options.playbackDelay ?? 300;
    if (!Number.isInteger(playbackDelay) || playbackDelay < 0 || playbackDelay > 2_000) {
      throw new Error('playbackDelay must be an integer from 0 to 2000');
    }

    this.ownsLLM = typeof options.llm === 'string';
    this._llm =
      typeof options.llm === 'string' ? new inference.LLM({ model: options.llm }) : options.llm;
    this._options = {
      voice: options.voice,
      language: options.language,
      ownSpeech: options.ownSpeech ?? 'natural',
      backchannelStrength: options.backchannelStrength,
      eagerTurns: options.eagerTurns ?? true,
      answerAsides: options.answerAsides ?? false,
      noiseCancellation: options.noiseCancellation ?? true,
      playbackDelay,
      textRules: options.textRules ?? true,
      baseURL: options.baseURL ?? DEFAULT_BASE_URL,
      apiKey,
      connOptions: options.connOptions ?? DEFAULT_API_CONNECT_OPTIONS,
    };
  }

  get model(): string {
    return 'live-3';
  }

  get provider(): string {
    return 'fishaudio';
  }

  override label(): string {
    return 'fishaudio.ConverseModel';
  }

  session(options?: llm.RealtimeSessionOptions): ConverseSession {
    const session = new ConverseSession(this, options);
    this.sessions.add(session);
    return session;
  }

  /** @internal */
  _removeSession(session: ConverseSession): void {
    this.sessions.delete(session);
  }

  async close(): Promise<void> {
    await Promise.all(Array.from(this.sessions, (session) => session.close()));
    this.sessions.clear();
    if (this.ownsLLM) await this._llm.aclose();
  }
}

/** Fish Audio Converse realtime session. @public */
export class ConverseSession extends llm.RealtimeSession {
  readonly _options: RealtimeOptions;
  readonly _llm: llm.LLM;
  _tools = llm.ToolContext.empty();
  _toolChoice?: llm.ToolChoice | null;
  _instructions?: string;
  _chatCtx = llm.ChatContext.empty();
  _unackedItems = new Map<string, number>();
  _connected = false;
  _wasConnected = false;
  _reconnecting = false;
  _retries = 0;
  _sessionStartedAt = 0;
  _failed = false;
  _closing = false;
  _sessionId?: string;
  _textRules: Record<string, unknown> = {};
  _maxTextBytes = DEFAULT_MAX_TEXT_BYTES;
  _sendQueue?: AsyncIterableQueue<WireFrame>;
  _pendingFrames: WireFrame[] = [];
  _lastError = '';
  _inputBuffer = Buffer.alloc(0);
  _inputFloorBytes = MAX_INPUT_BUFFER_BYTES;
  _inputFloorTicks = 0;
  _unsentAudioFrames = 0;
  _inputResampler?: AudioResampler;
  _inputRate = SAMPLE_RATE;
  _replies = new Map<string, Reply>();
  _speculative?: Reply;
  _ambient?: Reply;
  _ambientSilenceMs = 0;
  _ambientMutedAt?: number;
  _lastForwardAt = 0;
  _connTag = shortuuid();
  _turnStartedAt = new Map<string, number>();
  _cut?: Cut;
  _heldAsides: Array<[string, number]> = [];
  _lastBackchannel = '';
  _callerHeardAt?: number;
  _asideTask?: Task<void>;
  _tasks = new Set<Task<void>>();
  _connectionTask: Task<void>;

  constructor(model: ConverseModel, options?: llm.RealtimeSessionOptions) {
    super(model);
    this._options = model._options;
    this._llm = model._llm;
    this._instructions = options?.instructions;
    this._chatCtx = options?.chatCtx?.copy() ?? llm.ChatContext.empty();
    this._tools = options?.tools?.copy() ?? llm.ToolContext.empty();
    this._connectionTask = Task.from(
      ({ signal }) => this._mainConnectionTask(signal),
      undefined,
      'fishaudio-realtime',
    );
  }

  get chatCtx(): llm.ChatContext {
    return this._chatCtx.copy();
  }

  get tools(): llm.ToolContext {
    return this._tools.copy();
  }

  get sessionId(): string | undefined {
    return this._sessionId;
  }

  async updateInstructions(instructions: string): Promise<void> {
    this._instructions = instructions;
    this._cancelSpeculative();
  }

  override async _updateSession(
    instructions?: string,
    chatCtx?: llm.ChatContext,
    tools?: llm.ToolContext,
  ): Promise<void> {
    if (chatCtx !== undefined) this._unackedItems.clear();
    await super._updateSession(instructions, chatCtx, tools);
  }

  async updateChatCtx(chatCtx: llm.ChatContext): Promise<void> {
    const incoming = chatCtx.copy({
      excludeEmptyMessage: true,
      excludeHandoff: true,
      excludeConfigUpdate: true,
    });
    removeInstructions(incoming);
    const incomingIds = new Set(incoming.items.map((item) => item.id));
    this._cancelSpeculative();

    let lastAcked: llm.ChatItem | undefined;
    for (const item of this._chatCtx.items) {
      if (!this._unackedItems.has(item.id)) lastAcked = item;
    }
    const continues = lastAcked === undefined || incomingIds.has(lastAcked.id);
    const now = Date.now();
    const kept: llm.ChatItem[] = [];
    for (const item of this._chatCtx.items) {
      const addedAt = this._unackedItems.get(item.id);
      if (addedAt === undefined) continue;
      const expired = now - addedAt > UNACKED_ITEM_TTL_MS;
      if (incomingIds.has(item.id) || expired || !continues) {
        this._unackedItems.delete(item.id);
      } else {
        kept.push(item);
      }
    }
    this._chatCtx = incoming;
    for (const item of kept) this._chatCtx.insert(item);
  }

  async updateTools(tools: llm.ToolContext): Promise<void> {
    this._tools = tools.copy();
    this._cancelSpeculative();
  }

  updateOptions(options: { toolChoice?: llm.ToolChoice | null }): void {
    if (options.toolChoice !== undefined) this._toolChoice = options.toolChoice;
  }

  pushAudio(frame: AudioFrame): void {
    if (this._closing) return;
    for (const resampled of this._resampleAudio(frame)) {
      this._inputBuffer = Buffer.concat([
        this._inputBuffer,
        Buffer.from(resampled.data.buffer, resampled.data.byteOffset, resampled.data.byteLength),
      ]);
    }
    const overflow = this._inputBuffer.length - MAX_INPUT_BUFFER_BYTES;
    if (overflow > 0) this._inputBuffer = this._inputBuffer.subarray(overflow);
  }

  pushVideo(_frame: VideoFrame): void {}

  generateReply(
    instructions?: string,
    options?: { signal?: AbortSignal; toolChoice?: llm.ToolChoice; tools?: llm.ToolContext },
  ): Promise<llm.GenerationCreatedEvent> {
    if (this._closing || this._failed) {
      return Promise.reject(new llm.RealtimeError('the session is closed'));
    }
    const reply = this._newReply(true);
    reply.future = new Future();
    this._expose(reply);
    this._startLLM(reply, {
      instructions,
      toolChoice: options?.toolChoice,
      tools: options?.tools,
      signal: options?.signal,
    });
    return reply.future.await;
  }

  say(text: string | AsyncIterable<string>): Promise<llm.GenerationCreatedEvent> {
    if (this._closing || this._failed) {
      return Promise.reject(new llm.RealtimeError('the session is closed'));
    }
    const reply = this._newReply(true);
    reply.future = new Future();
    this._expose(reply);
    reply.llmTask = this._createTask((signal) => this._sayTask(reply, text, signal));
    return reply.future.await;
  }

  async commitAudio(): Promise<void> {
    log().warn("Fish Audio decides when the user's turn ends, commitUserTurn() has no effect");
  }

  async clearAudio(): Promise<void> {
    this._inputBuffer = Buffer.alloc(0);
  }

  async interrupt(): Promise<void> {
    for (const reply of Array.from(this._replies.values())) {
      if (reply.exposed && !reply.done && !reply.ambient) this._cancelReply(reply);
    }
    this._dropCut();
  }

  async truncate(_options: {
    messageId: string;
    audioEndMs: number;
    modalities?: ('text' | 'audio')[];
    audioTranscript?: string;
  }): Promise<void> {}

  override async close(): Promise<void> {
    if (this._closing) return;
    this._closing = true;
    await super.close();
    await this._connectionTask.cancelAndWait().catch(() => undefined);
    this._resetReplies('the session closed');
    await this._asideTask?.cancelAndWait().catch(() => undefined);
    await Promise.all(
      Array.from(this._tasks, (task) => task.cancelAndWait().catch(() => undefined)),
    );
    (this._realtimeModel as ConverseModel)._removeSession(this);
  }

  async _mainConnectionTask(signal: AbortSignal): Promise<void> {
    while (!this._closing && !signal.aborted) {
      try {
        await this._runConnection(signal);
      } catch (error) {
        if (signal.aborted || this._closing) return;
        const err = error instanceof Error ? error : new Error(String(error));
        if (this._wasConnected) {
          if (Date.now() - this._sessionStartedAt >= STABLE_CONNECTION_MS) this._retries = 0;
        }
        const retryable = !(err instanceof APIError) || err.retryable;
        const recoverable = retryable && this._retries < this._options.connOptions.maxRetry;
        if (this._wasConnected) {
          this._wasConnected = false;
          this._reconnecting = true;
          this._resetReplies('the connection to Fish Audio was lost');
        }
        this._emitError(err, recoverable);
        if (!recoverable) {
          this._failed = true;
          this._resetReplies('the connection to Fish Audio failed');
          return;
        }
        const retryInterval = intervalForRetry(this._options.connOptions, this._retries++);
        log().warn(
          { error: err, attempt: this._retries, maxRetries: this._options.connOptions.maxRetry },
          `Fish Audio connection failed, retrying in ${retryInterval}ms`,
        );
        await delay(retryInterval, { signal });
      }
    }
  }

  async _runConnection(signal: AbortSignal): Promise<void> {
    const connectStartedAt = Date.now();
    const ws = await this._connectWebSocket(signal);
    this._connTag = shortuuid();
    this._lastError = '';
    const sendQueue = new AsyncIterableQueue<WireFrame>();
    this._sendQueue = sendQueue;
    sendQueue.put(this._sessionStartFrame());
    this._unsentAudioFrames = 0;
    const connectionController = new AbortController();
    const onParentAbort = () => connectionController.abort(signal.reason);
    signal.addEventListener('abort', onParentAbort, { once: true });

    const sendTask = Task.from(async ({ signal: taskSignal }) => {
      for await (const frame of sendQueue) {
        taskSignal.throwIfAborted();
        await sendWebSocket(ws, encode(frame), taskSignal);
        if (frame.type === 'audio') this._unsentAudioFrames--;
      }
    }, connectionController);
    const pumpTask = Task.from(async ({ signal: taskSignal }) => {
      let nextAt = Date.now();
      while (!taskSignal.aborted) {
        if (this._connected && this._unsentAudioFrames < MAX_UNSENT_AUDIO_FRAMES) {
          for (const chunk of this._takeCallerAudio()) {
            this._unsentAudioFrames++;
            sendQueue.put({ type: 'audio', data: chunk });
          }
        }
        nextAt += FRAME_MS;
        let wait = nextAt - Date.now();
        if (wait < -100) {
          nextAt = Date.now();
          wait = 0;
        }
        await delay(Math.max(wait, 0), { signal: taskSignal });
      }
    }, connectionController);
    const receiveTask = Task.from(
      ({ signal: taskSignal }) => this._receiveTask(ws, connectStartedAt, taskSignal),
      connectionController,
    );
    const startedTask = Task.from(async ({ signal: taskSignal }) => {
      const startedAt = Date.now();
      while (!this._connected) {
        if (Date.now() - startedAt >= this._options.connOptions.timeoutMs) {
          throw new APIConnectionError({
            message: 'Fish Audio did not start the session in time',
          });
        }
        await delay(100, { signal: taskSignal });
      }
      await new Promise<void>((_resolve, reject) => {
        taskSignal.addEventListener('abort', () => reject(taskSignal.reason), { once: true });
      });
    }, connectionController);
    const tasks = [sendTask, pumpTask, receiveTask, startedTask];
    try {
      await Promise.race(tasks.map((task) => task.result));
    } finally {
      this._connected = false;
      this._sendQueue = undefined;
      sendQueue.close();
      connectionController.abort();
      await Promise.all(tasks.map((task) => task.result.catch(() => undefined)));
      signal.removeEventListener('abort', onParentAbort);
      ws.close();
    }
  }

  async _connectWebSocket(signal: AbortSignal): Promise<WebSocket> {
    const url = `${this._options.baseURL.replace(/^http/, 'ws')}${DUPLEX_PATH}`;
    const ws = new WebSocket(url, {
      headers: { Authorization: `Bearer ${this._options.apiKey}`, 'User-Agent': USER_AGENT },
      handshakeTimeout: this._options.connOptions.timeoutMs,
    });
    return await new Promise<WebSocket>((resolve, reject) => {
      const cleanup = () => {
        ws.off('open', onOpen);
        ws.off('unexpected-response', onUnexpectedResponse);
        ws.off('error', onError);
        signal.removeEventListener('abort', onAbort);
      };
      const onOpen = () => {
        cleanup();
        resolve(ws);
      };
      const onUnexpectedResponse = (
        _request: unknown,
        response: {
          statusCode?: number;
          headers: Record<string, string | string[] | undefined>;
          resume(): void;
        },
      ) => {
        cleanup();
        response.resume();
        const status = response.statusCode ?? -1;
        const code = response.headers['x-fish-error-code'];
        reject(
          new APIStatusError({
            message:
              `Fish Audio refused the connection: ${status} ${Array.isArray(code) ? code[0] : code ?? ''}`.trim(),
            options: { statusCode: status, retryable: status === 429 || status >= 500 },
          }),
        );
      };
      const onError = (error: Error) => {
        cleanup();
        reject(
          new APIConnectionError({
            message: `Fish Audio connection failed: ${error.message}`,
            options: { retryable: true },
          }),
        );
      };
      const onAbort = () => {
        cleanup();
        ws.once('error', () => {});
        ws.terminate();
        reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      ws.once('open', onOpen);
      ws.once('unexpected-response', onUnexpectedResponse);
      ws.once('error', onError);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private async _receiveTask(ws: WebSocket, connectStartedAt: number, signal: AbortSignal) {
    const events = new AsyncIterableQueue<
      | { kind: 'message'; data: RawData }
      | { kind: 'close'; code: number }
      | { kind: 'error'; error: Error }
    >();
    const onMessage = (data: RawData) => events.put({ kind: 'message', data });
    const onClose = (code: number) => events.put({ kind: 'close', code });
    const onError = (error: Error) => events.put({ kind: 'error', error });
    const onAbort = () => events.put({ kind: 'error', error: new Error('aborted') });
    ws.on('message', onMessage);
    ws.once('close', onClose);
    ws.once('error', onError);
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      for await (const item of events) {
        signal.throwIfAborted();
        if (item.kind === 'close') {
          const detail = this._lastError || 'no error reported';
          if (item.code === INVALID_REQUEST_CLOSE_CODE) {
            throw new APIStatusError({
              message: `Fish Audio refused the session: ${detail}`,
              options: { statusCode: item.code, retryable: false },
            });
          }
          throw new APIConnectionError({ message: `Fish Audio closed the session: ${detail}` });
        }
        if (item.kind === 'error') {
          throw new APIConnectionError({
            message: 'Fish Audio connection lost',
            options: { retryable: true },
          });
        }
        const decoded = decode(toUint8Array(item.data)) as ServerEvent;
        if (decoded.type === 'audio') {
          this._onAudio(toUint8Array(decoded.data as Uint8Array));
          continue;
        }
        if (decoded.type === 'session.started' && !this._connected) {
          this.emitConnectionMetrics(Date.now() - connectStartedAt);
        }
        this._handleEvent(decoded);
      }
    } finally {
      ws.off('message', onMessage);
      ws.off('close', onClose);
      ws.off('error', onError);
      signal.removeEventListener('abort', onAbort);
      events.close();
    }
  }

  _sessionStartFrame(): WireFrame {
    return {
      type: 'session.start',
      audio: {
        encoding: 'pcm_s16le',
        sample_rate: SAMPLE_RATE,
        noise_cancellation: this._options.noiseCancellation,
      },
      turns: {
        eager: this._options.eagerTurns,
        backchannel: true,
        interim: true,
        speech_started: true,
      },
      own_speech: this._options.ownSpeech,
      playback: { delay_ms: this._options.playbackDelay },
      ...(this._options.backchannelStrength !== undefined
        ? { backchannel: { strength: this._options.backchannelStrength } }
        : {}),
      ...(this._options.voice !== undefined
        ? { voice: { reference_id: this._options.voice } }
        : {}),
      ...(this._options.language !== undefined ? { language: this._options.language } : {}),
    };
  }

  _takeCallerAudio(): Buffer[] {
    if (this._inputBuffer.length < FRAME_BYTES) {
      this._inputFloorBytes = MAX_INPUT_BUFFER_BYTES;
      this._inputFloorTicks = 0;
      return [Buffer.alloc(FRAME_BYTES)];
    }
    const frames = [this._takeCallerFrame()];
    this._inputFloorBytes = Math.min(this._inputFloorBytes, this._inputBuffer.length);
    this._inputFloorTicks++;
    if (this._inputFloorTicks < INPUT_CATCH_UP_TICKS) return frames;
    if (this._inputFloorBytes >= INPUT_CUSHION_BYTES) frames.push(this._takeCallerFrame());
    this._inputFloorBytes = MAX_INPUT_BUFFER_BYTES;
    this._inputFloorTicks = 0;
    return frames;
  }

  private _takeCallerFrame(): Buffer {
    const frame = this._inputBuffer.subarray(0, FRAME_BYTES);
    this._inputBuffer = this._inputBuffer.subarray(FRAME_BYTES);
    return frame;
  }

  _send(frame: WireFrame): void {
    if (this._connected && this._sendQueue) {
      this._sendQueue.put(frame);
    } else if (!this._closing) {
      this._pendingFrames.push(frame);
    }
  }

  private _emitError(error: Error, recoverable: boolean): void {
    this.emit('error', {
      type: 'realtime_model_error',
      timestamp: Date.now(),
      label: this._realtimeModel.label(),
      error,
      recoverable,
    } satisfies llm.RealtimeModelError);
  }

  private _resampleAudio(frame: AudioFrame): AudioFrame[] {
    if (frame.channels !== NUM_CHANNELS) frame = toMono(frame);
    if (frame.sampleRate === SAMPLE_RATE) return [frame];
    if (!this._inputResampler || this._inputRate !== frame.sampleRate) {
      this._inputRate = frame.sampleRate;
      this._inputResampler = new AudioResampler(frame.sampleRate, SAMPLE_RATE, NUM_CHANNELS);
    }
    return this._inputResampler.push(frame);
  }

  private _audioOwner(): Reply | undefined {
    let pending: Reply | undefined;
    let speaking: Reply | undefined;
    for (const reply of this._replies.values()) {
      if (!reply.exposed || reply.done || reply.ambient) continue;
      if (reply.started) speaking = reply;
      else if (reply.sentFirst && !reply.closed) pending = reply;
    }
    return speaking ?? pending;
  }

  _onAudio(data: Uint8Array): void {
    const silent = data.every((byte) => byte === 0);
    const durationMs = (data.byteLength / 2 / SAMPLE_RATE) * 1000;
    const owner = this._audioOwner();
    if (owner) {
      this._closeAmbient();
      if (owner.closed) return;
      if (!silent) {
        owner.silenceMs = 0;
        this._forwardAudio(owner, data);
      } else if (owner.hasAudio && owner.silenceMs < MAX_PAUSE_MS) {
        owner.silenceMs += durationMs;
        this._forwardAudio(owner, data);
      }
      return;
    }

    let ambient = this._ambient;
    if (this._replyInFlight()) {
      this._closeAmbient();
      return;
    }
    if (this._ambientMuted()) {
      if (ambient) {
        if (!silent) this._forwardAudio(ambient, fadeOut(data));
        this._closeAmbient();
      }
      return;
    }
    if (silent) {
      if (!ambient) return;
      this._ambientSilenceMs += durationMs;
      if (this._ambientSilenceMs >= AMBIENT_SILENCE_MS) {
        this._closeAmbient();
      } else {
        this._forwardAudio(ambient, data);
      }
      return;
    }
    if (!ambient) {
      ambient = this._newReply(false);
      ambient.ambient = true;
      this._ambient = ambient;
      this._expose(ambient, ['audio']);
    }
    this._ambientSilenceMs = 0;
    this._forwardAudio(ambient, data);
  }

  private _forwardAudio(reply: Reply, data: Uint8Array): void {
    if (reply.audioChannel.closed) return;
    const now = Date.now();
    if (now - this._lastForwardAt > PLAYOUT_IDLE_MS) {
      void reply.audioChannel.write(
        audioFrame(new Uint8Array((SAMPLE_RATE * JITTER_BUFFER_MS * 2) / 1000)),
      );
    }
    this._lastForwardAt = now;
    if (!reply.hasAudio) {
      reply.hasAudio = true;
      reply.firstAudioAt = now;
    }
    void reply.audioChannel.write(audioFrame(data));
  }

  private _ambientMuted(): boolean {
    if (this._ambientMutedAt === undefined) return false;
    if (Date.now() - this._ambientMutedAt > AMBIENT_MUTE_TIMEOUT_MS) {
      this._ambientMutedAt = undefined;
      return false;
    }
    return true;
  }

  private _closeAmbient(): void {
    const ambient = this._ambient;
    if (!ambient) return;
    this._ambient = undefined;
    this._ambientSilenceMs = 0;
    ambient.done = true;
    this._closeGeneration(ambient);
    this._replies.delete(ambient.id);
  }

  _handleEvent(event: ServerEvent): void {
    this.emit('fishaudio_server_event_received', event);
    switch (event.type) {
      case 'session.started':
        this._onSessionStarted(event);
        break;
      case 'turn.speech_started': {
        const now = Date.now();
        this._turnStartedAt.set(String(event.turn_id), now);
        this._callerHeardAt = now;
        this._ambientMutedAt = undefined;
        this.emit('input_speech_started', {});
        break;
      }
      case 'turn.speech_ended':
        this.emit('input_speech_stopped', { userTranscriptionEnabled: true });
        break;
      case 'turn.interim':
        this._onTurnInterim(event);
        break;
      case 'turn.eager':
        this._onTurnEager(event);
        break;
      case 'turn.resumed':
        this._onTurnResumed(event);
        break;
      case 'turn.committed':
        this._onTurnCommitted(event);
        break;
      case 'turn.dropped':
        this._onTurnDropped(event);
        break;
      case 'turn.backchannel':
        this._lastBackchannel = String(event.text ?? '').trim();
        break;
      case 'reply.started':
        this._onReplyStarted(event);
        break;
      case 'reply.progress':
        this._onReplyProgress(event);
        break;
      case 'reply.interrupted':
        this._onReplyInterrupted(event);
        break;
      case 'reply.done':
        this._onReplyDone(event);
        break;
      case 'error':
        this._onServerError(event);
        break;
    }
  }

  private _onSessionStarted(event: ServerEvent): void {
    this._sessionId = typeof event.session_id === 'string' ? event.session_id : undefined;
    this._textRules = isRecord(event.text_rules) ? event.text_rules : {};
    const limits = isRecord(event.limits) ? event.limits : {};
    this._maxTextBytes = Number(limits.max_text_bytes) || DEFAULT_MAX_TEXT_BYTES;
    this._connected = true;
    this._wasConnected = true;
    this._sessionStartedAt = Date.now();
    this._inputBuffer = Buffer.alloc(0);
    if (this._reconnecting) {
      this._reconnecting = false;
      this.emit('session_reconnected', {});
    }
    const pending = this._pendingFrames;
    this._pendingFrames = [];
    for (const frame of pending) this._send(frame);
  }

  private _onServerError(event: ServerEvent): void {
    this._lastError = `${String(event.code)}: ${String(event.message)}`;
    if (event.recoverable) {
      log().warn({ error: this._lastError }, 'Fish Audio reported an error');
      this._emitError(new APIError(`Fish Audio error: ${this._lastError}`), true);
    } else {
      log().error({ error: this._lastError }, 'Fish Audio ended the session');
    }
  }

  private _itemId(turnId: string): string {
    return `fish_${this._connTag}_${turnId}`;
  }

  private _onTurnInterim(event: ServerEvent): void {
    this._callerHeardAt = Date.now();
    this.emit('input_audio_transcription_completed', {
      itemId: this._itemId(String(event.turn_id)),
      transcript: String(event.text ?? ''),
      isFinal: false,
    } satisfies llm.InputTranscriptionCompleted);
  }

  private _onTurnEager(event: ServerEvent): void {
    const eagerId = String(event.eager_id ?? '');
    const text = String(event.text ?? '').trim();
    if (!eagerId || !text) return;
    this._callerHeardAt = Date.now();
    this._cancelSpeculative();
    const reply = this._newReply(false);
    reply.eagerId = eagerId;
    this._speculative = reply;
    this._startLLM(reply, { userTexts: [...this._heldAsides.map(([value]) => value), text] });
  }

  private _onTurnResumed(event: ServerEvent): void {
    this._callerHeardAt = Date.now();
    if (this._speculative?.eagerId === event.eager_id) this._cancelSpeculative();
  }

  private _onTurnCommitted(event: ServerEvent): void {
    const turnId = String(event.turn_id ?? '');
    const text = String(event.text ?? '').trim();
    const startedAt = this._turnStartedAt.get(turnId);
    this._turnStartedAt.delete(turnId);
    this._callerHeardAt = undefined;
    if (!text) {
      this._cancelSpeculative();
      this._resumeCut();
      return;
    }
    if (event.kind === 'aside') {
      this._onAside(text);
      return;
    }
    this._dropCut();
    for (const reply of Array.from(this._replies.values())) {
      if (reply.exposed && !reply.done && !reply.ambient) this._cancelReply(reply);
    }
    this._takeHeldAsides();
    this._addUserTurn(this._itemId(turnId), text, startedAt);
    const speculative = this._speculative;
    if (speculative && event.approved_eager_id && speculative.eagerId === event.approved_eager_id) {
      this._speculative = undefined;
      this._expose(speculative);
      return;
    }
    this._cancelSpeculative();
    const reply = this._newReply(false);
    this._expose(reply);
    this._startLLM(reply);
  }

  private _onAside(text: string): void {
    const overReply = this._replyInFlight();
    this._cancelSpeculative();
    const backchannel = text === this._lastBackchannel;
    this._lastBackchannel = '';
    const answerable = this._options.answerAsides && HAS_WORDS.test(text) && !backchannel;
    if ((overReply || this._heldAsides.length > 0) && answerable) {
      this._heldAsides.push([text, Date.now()]);
      if (!this._asideTask || this._asideTask.done) {
        this._asideTask = Task.from(({ signal }) => this._releaseAsidesTask(signal));
      }
      return;
    }
    this._resumeCut();
  }

  private _onTurnDropped(event: ServerEvent): void {
    this._turnStartedAt.delete(String(event.turn_id ?? ''));
    this._callerHeardAt = undefined;
    this._cancelSpeculative();
    this._resumeCut();
  }

  private _onReplyStarted(event: ServerEvent): void {
    const reply = this._replies.get(String(event.reply_id));
    if (!reply) return;
    reply.started = true;
    this._ambientMutedAt = undefined;
  }

  private _onReplyProgress(event: ServerEvent): void {
    const reply = this._replies.get(String(event.reply_id));
    if (reply) this._pushHeardText(reply, reply.sentText.slice(0, Number(event.spoken_chars) || 0));
  }

  private _onReplyInterrupted(event: ServerEvent): void {
    const reply = this._replies.get(String(event.reply_id));
    if (!reply) return;
    reply.wireStopped = true;
    if (event.by === 'caller') this._callerHeardAt = Date.now();
    this._pushHeardText(reply, String(event.heard_text ?? ''));
  }

  private _onReplyDone(event: ServerEvent): void {
    const reply = this._replies.get(String(event.reply_id));
    if (!reply) return;
    this._replies.delete(reply.id);
    reply.done = true;
    reply.wireStopped = true;
    if (reply === this._speculative) this._speculative = undefined;
    const status = String(event.status ?? '');
    const heardText = String(event.heard_text ?? '');
    const unheardText = String(event.unheard_text ?? '');
    if (heardText.trim()) {
      this._pushHeardText(reply, heardText);
      this._insertMessage(
        reply,
        llm.ChatMessage.create({
          id: reply.messageId,
          role: 'assistant',
          content: [heardText],
          createdAt: reply.firstAudioAt ?? Date.now(),
          interrupted: status === 'interrupted',
        }),
      );
    }
    if (status === 'failed') {
      log().warn({ reason: event.reason, replyId: reply.id }, 'Fish Audio could not speak a reply');
    }
    const cutByCaller = status === 'interrupted' && event.by === 'caller';
    const stoppedEarly = status === 'partial';
    if ((cutByCaller || stoppedEarly) && reply.exposed && !reply.cancelled) {
      if (this._cut) this._stopWriting(this._cut);
      this._cut = { reply, unheardText, createdAt: Date.now() };
      if (stoppedEarly) {
        if (reply.resumed) this._dropCut();
        else this._resumeCut();
      }
    }
    this._closeGeneration(reply);
  }

  private _newReply(userInitiated: boolean): Reply {
    const reply: Reply = {
      id: shortuuid('reply_'),
      messageId: shortuuid('item_'),
      userInitiated,
      messageChannel: stream.createStreamChannel(),
      functionChannel: stream.createStreamChannel(),
      textChannel: stream.createStreamChannel(),
      audioChannel: stream.createStreamChannel(),
      createdAt: Date.now(),
      exposed: false,
      cancelled: false,
      sentText: '',
      sentFirst: false,
      sentLast: false,
      wireStopped: false,
      unsentTail: '',
      messageSent: false,
      started: false,
      done: false,
      closed: false,
      llmDone: false,
      pushedChars: 0,
      hasAudio: false,
      silenceMs: 0,
      heldCalls: [],
      ambient: false,
      resumed: false,
    };
    this._replies.set(reply.id, reply);
    return reply;
  }

  private _expose(reply: Reply, modalities?: ('text' | 'audio')[]): void {
    reply.exposed = true;
    reply.eagerId = undefined;
    const event: llm.GenerationCreatedEvent = {
      messageStream: reply.messageChannel.stream(),
      functionStream: reply.functionChannel.stream(),
      userInitiated: reply.userInitiated,
      responseId: reply.id,
    };
    if (reply.future && !reply.future.done) reply.future.resolve(event);
    this.emit('generation_created', event);
    if (reply.sentFirst || modalities) this._sendMessage(reply, modalities);
    const heldCalls = reply.heldCalls;
    reply.heldCalls = [];
    for (const call of heldCalls) this._deliverCall(reply, call);
    this._maybeClose(reply);
  }

  private _sendMessage(reply: Reply, modalities?: ('text' | 'audio')[]): void {
    if (reply.messageSent || reply.messageChannel.closed) return;
    reply.messageSent = true;
    void reply.messageChannel.write({
      messageId: reply.messageId,
      textStream: reply.textChannel.stream(),
      audioStream: reply.audioChannel.stream(),
      modalities: Promise.resolve(modalities ?? ['audio', 'text']),
    });
  }

  private _pushHeardText(reply: Reply, heardText: string): void {
    if (reply.textChannel.closed) return;
    const delta = heardText.slice(reply.pushedChars);
    if (!delta) return;
    reply.pushedChars = heardText.length;
    void reply.textChannel.write(delta);
  }

  private _deliverCall(reply: Reply, call: llm.FunctionCall): void {
    if (reply.functionChannel.closed) {
      log().warn(
        { function: call.name, replyId: reply.id },
        'dropping a tool call from a reply that already ended',
      );
      return;
    }
    call.createdAt = Date.now();
    call.groupId = reply.messageId;
    reply.firstCallId ??= call.id;
    this._insertItem(call);
    void reply.functionChannel.write(call);
    if (!reply.sentFirst) this._ambientMutedAt = Date.now();
  }

  private _maybeClose(reply: Reply): void {
    const nothingToSay = reply.llmDone && !reply.sentFirst;
    if (reply.exposed && (reply.done || nothingToSay)) {
      reply.done = true;
      this._closeGeneration(reply);
      this._replies.delete(reply.id);
    }
  }

  private _closeGeneration(reply: Reply): void {
    if (reply.closed) return;
    reply.closed = true;
    void Promise.all([
      reply.textChannel.close(),
      reply.audioChannel.close(),
      reply.messageChannel.close(),
      reply.functionChannel.close(),
    ]);
    if (reply.future && !reply.future.done) {
      reply.future.reject(new llm.RealtimeError('the reply ended before it started'));
    }
    if (reply.exposed && !reply.ambient) this._emitMetrics(reply);
  }

  private _cancelReply(reply: Reply): void {
    reply.cancelled = true;
    reply.llmTask?.cancel();
    if (reply.sentFirst && !reply.done) this._send({ type: 'reply.cancel', reply_id: reply.id });
    reply.wireStopped = true;
    this._closeGeneration(reply);
    if (!reply.sentFirst) this._replies.delete(reply.id);
  }

  private _cancelSpeculative(): void {
    if (!this._speculative) return;
    const speculative = this._speculative;
    this._speculative = undefined;
    this._cancelReply(speculative);
  }

  private _replyInFlight(): boolean {
    return Array.from(this._replies.values()).some(
      (reply) => reply.exposed && !reply.done && !reply.ambient,
    );
  }

  private _resetReplies(reason: string): void {
    for (const reply of this._replies.values()) {
      reply.cancelled = true;
      reply.llmTask?.cancel();
      if (reply.future && !reply.future.done) reply.future.reject(new llm.RealtimeError(reason));
      this._closeGeneration(reply);
    }
    this._replies.clear();
    this._speculative = undefined;
    this._ambient = undefined;
    this._ambientMutedAt = undefined;
    this._dropCut();
    this._heldAsides = [];
    this._lastBackchannel = '';
    this._pendingFrames = [];
    this._turnStartedAt.clear();
    this._callerHeardAt = undefined;
  }

  private _createTask(fn: (signal: AbortSignal) => Promise<void>): Task<void> {
    const task = Task.from(({ signal }) => fn(signal));
    this._tasks.add(task);
    task.addDoneCallback(() => this._tasks.delete(task));
    return task;
  }

  private _startLLM(
    reply: Reply,
    options: {
      userTexts?: string[];
      instructions?: string;
      toolChoice?: llm.ToolChoice;
      tools?: llm.ToolContext;
      signal?: AbortSignal;
    } = {},
  ): void {
    const chatCtx = this._buildLLMChatCtx(options.userTexts, options.instructions);
    const toolChoice = options.toolChoice ?? this._toolChoice ?? undefined;
    const tools = options.tools ?? this._tools;
    const task = this._createTask((signal) =>
      this._llmTask(reply, chatCtx, tools, toolChoice, signal),
    );
    reply.llmTask = task;
    if (options.signal) {
      if (options.signal.aborted) {
        task.cancel();
      } else {
        const onAbort = () => task.cancel();
        options.signal.addEventListener('abort', onAbort, { once: true });
        task.addDoneCallback(() => options.signal?.removeEventListener('abort', onAbort));
      }
    }
  }

  private _buildLLMChatCtx(userTexts?: string[], instructions?: string): llm.ChatContext {
    const chatCtx = this._chatCtx.copy();
    const systemParts: string[] = [];
    if (this._instructions) systemParts.push(this._instructions);
    if (this._options.textRules) systemParts.push(textRulesPrompt(this._textRules));
    if (systemParts.length > 0) {
      chatCtx.items.unshift(
        llm.ChatMessage.create({
          role: 'system',
          content: [systemParts.join('\n\n')],
          createdAt: 0,
        }),
      );
    }
    for (const text of userTexts ?? []) chatCtx.addMessage({ role: 'user', content: text });
    if (instructions) chatCtx.addMessage({ role: 'system', content: instructions });
    return chatCtx;
  }

  private async _llmTask(
    reply: Reply,
    chatCtx: llm.ChatContext,
    tools: llm.ToolContext,
    toolChoice: llm.ToolChoice | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    const llmStream = this._llm.chat({
      chatCtx,
      toolCtx: tools,
      toolChoice,
      connOptions: this._options.connOptions,
    });
    const abort = () => llmStream.close();
    signal.addEventListener('abort', abort, { once: true });
    try {
      for await (const chunk of llmStream) {
        if (chunk.usage) reply.usage = chunk.usage;
        if (chunk.delta?.content) this._sendReplyText(reply, chunk.delta.content);
        for (const call of chunk.delta?.toolCalls ?? []) this._onToolCall(reply, call);
      }
    } catch (error) {
      if (!signal.aborted)
        this._emitError(error instanceof Error ? error : new Error(String(error)), true);
    } finally {
      signal.removeEventListener('abort', abort);
    }
    if (!signal.aborted) this._finishWriting(reply);
  }

  private async _sayTask(
    reply: Reply,
    text: string | AsyncIterable<string>,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      if (typeof text === 'string') {
        this._sendReplyText(reply, text);
      } else {
        const iterator = text[Symbol.asyncIterator]();
        try {
          while (true) {
            const next = iterator.next();
            const result = await new Promise<IteratorResult<string>>((resolve, reject) => {
              const onAbort = () =>
                reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
              signal.addEventListener('abort', onAbort, { once: true });
              void next.then(resolve, reject).finally(() => {
                signal.removeEventListener('abort', onAbort);
              });
            });
            if (result.done) break;
            this._sendReplyText(reply, result.value);
          }
        } finally {
          if (signal.aborted) void iterator.return?.();
        }
      }
    } catch (error) {
      if (!signal.aborted)
        this._emitError(error instanceof Error ? error : new Error(String(error)), true);
    }
    if (!signal.aborted) this._finishWriting(reply);
  }

  private _finishWriting(reply: Reply): void {
    let writing: Reply | undefined = reply;
    while (writing) {
      writing.llmDone = true;
      this._endReplyText(writing);
      this._maybeClose(writing);
      writing = writing.continuedBy;
    }
  }

  private _onToolCall(reply: Reply, toolCall: llm.FunctionCall): void {
    if (reply.continuedBy) {
      this._onToolCall(reply.continuedBy, toolCall);
      return;
    }
    const call = llm.FunctionCall.create({
      callId: toolCall.callId,
      name: toolCall.name,
      args: toolCall.args,
      extra: toolCall.extra,
    });
    if (reply.wireStopped || !reply.exposed) {
      reply.heldCalls.push(call);
      return;
    }
    if (reply.sentFirst) {
      this._send({ type: 'reply.text', reply_id: reply.id, text: '', flush: true });
    }
    this._deliverCall(reply, call);
  }

  private _sendReplyText(reply: Reply, text: string): void {
    if (!text) return;
    if (reply.continuedBy) {
      this._sendReplyText(reply.continuedBy, text);
      return;
    }
    if (reply.wireStopped) {
      reply.unsentTail += text;
      return;
    }
    for (const piece of splitUtf8(text, this._maxTextBytes)) {
      const frame: WireFrame = { type: 'reply.text', reply_id: reply.id, text: piece };
      if (!reply.sentFirst) {
        reply.sentFirst = true;
        if (reply.eagerId) frame.for = reply.eagerId;
      }
      this._send(frame);
    }
    reply.sentText += text;
    if (reply.exposed) this._sendMessage(reply);
  }

  private _endReplyText(reply: Reply): void {
    if (!reply.sentFirst || reply.sentLast || reply.wireStopped) return;
    reply.sentLast = true;
    this._send({ type: 'reply.text', reply_id: reply.id, text: '', last: true });
  }

  private _addUserTurn(itemId: string, text: string, startedAt?: number): void {
    const message = llm.ChatMessage.create({
      id: itemId,
      role: 'user',
      content: [text],
      createdAt: startedAt ?? Date.now(),
    });
    this._insertItem(message);
    this.emit('input_audio_transcription_completed', {
      itemId,
      transcript: text,
      isFinal: true,
      turnStartedAt: startedAt,
    } satisfies llm.InputTranscriptionCompleted);
  }

  private _insertItem(item: llm.ChatItem): void {
    const now = Date.now();
    for (const [itemId, addedAt] of this._unackedItems) {
      if (now - addedAt > UNACKED_ITEM_TTL_MS) this._unackedItems.delete(itemId);
    }
    this._unackedItems.set(item.id, now);
    this._chatCtx.insert(item);
  }

  private _insertMessage(reply: Reply, message: llm.ChatMessage): void {
    const firstCall = reply.firstCallId ? this._chatCtx.getById(reply.firstCallId) : undefined;
    if (!(firstCall instanceof llm.FunctionCall)) {
      this._insertItem(message);
      return;
    }
    message.createdAt = Math.min(message.createdAt, firstCall.createdAt);
    this._unackedItems.set(message.id, Date.now());
    const index = this._chatCtx.items.indexOf(firstCall);
    this._chatCtx.items.splice(index, 0, message);
  }

  private _resumeCut(): void {
    const cut = this._cut;
    this._cut = undefined;
    if (!cut || this._closing) return;
    if (Date.now() - cut.createdAt > CUT_RESUME_WINDOW_MS) {
      this._stopWriting(cut);
      return;
    }
    const cutReply = cut.reply;
    const stillWriting = cutReply.llmTask !== undefined && !cutReply.llmTask.done;
    const text = cut.unheardText + cutReply.unsentTail;
    const calls = cutReply.heldCalls;
    cutReply.unsentTail = '';
    cutReply.heldCalls = [];
    if (!stillWriting && !text.trim() && calls.length === 0) return;
    const reply = this._newReply(false);
    reply.resumed = true;
    this._expose(reply);
    this._sendReplyText(reply, text);
    for (const call of calls) this._deliverCall(reply, call);
    if (stillWriting) {
      cutReply.continuedBy = reply;
      reply.llmTask = cutReply.llmTask;
    } else {
      this._finishWriting(reply);
    }
  }

  private _dropCut(): void {
    const cut = this._cut;
    this._cut = undefined;
    if (cut) this._stopWriting(cut);
  }

  private _stopWriting(cut: Cut): void {
    cut.reply.llmTask?.cancel();
  }

  private _takeHeldAsides(): void {
    const held = this._heldAsides;
    this._heldAsides = [];
    for (const [text, heardAt] of held) this._addUserTurn(shortuuid('fish_aside_'), text, heardAt);
  }

  private async _releaseAsidesTask(signal: AbortSignal): Promise<void> {
    while (this._heldAsides.length > 0) {
      await delay(ASIDE_POLL_INTERVAL_MS, { signal });
      const callerMayCommit =
        this._callerHeardAt !== undefined &&
        Date.now() - this._callerHeardAt < CALLER_COMMIT_WAIT_MS;
      if (callerMayCommit || this._replyInFlight() || this._speculative) continue;
      if (this._heldAsides.length === 0) return;
      this._dropCut();
      this._takeHeldAsides();
      const reply = this._newReply(false);
      this._expose(reply);
      this._startLLM(reply);
    }
  }

  private _emitMetrics(reply: Reply): void {
    const durationMs = Date.now() - reply.createdAt;
    const ttftMs = reply.firstAudioAt === undefined ? -1 : reply.firstAudioAt - reply.createdAt;
    const inputTokens = reply.usage?.promptTokens ?? 0;
    const outputTokens = reply.usage?.completionTokens ?? 0;
    const cachedTokens = reply.usage?.promptCachedTokens ?? 0;
    this.emit('metrics_collected', {
      type: 'realtime_model_metrics',
      requestId: reply.id,
      timestamp: reply.createdAt,
      label: this._realtimeModel.label(),
      durationMs,
      ttftMs,
      cancelled: reply.cancelled,
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      tokensPerSecond: durationMs > 0 ? outputTokens / (durationMs / 1000) : 0,
      inputTokenDetails: {
        audioTokens: 0,
        textTokens: inputTokens,
        imageTokens: 0,
        cachedTokens,
      },
      outputTokenDetails: { audioTokens: 0, textTokens: outputTokens, imageTokens: 0 },
      metadata: { modelName: this._llm.model, modelProvider: this._llm.provider },
    } satisfies RealtimeModelMetrics);
  }

  private emitConnectionMetrics(acquireTimeMs: number): void {
    this.emit('metrics_collected', {
      type: 'realtime_model_metrics',
      requestId: '',
      timestamp: Date.now(),
      label: this._realtimeModel.label(),
      durationMs: 0,
      ttftMs: -1,
      cancelled: false,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      tokensPerSecond: 0,
      acquireTimeMs,
      connectionReused: false,
      inputTokenDetails: {
        audioTokens: 0,
        textTokens: 0,
        imageTokens: 0,
        cachedTokens: 0,
      },
      outputTokenDetails: { audioTokens: 0, textTokens: 0, imageTokens: 0 },
      metadata: { modelName: this.realtimeModel.model, modelProvider: this.realtimeModel.provider },
    } satisfies RealtimeModelMetrics);
  }
}

function audioFrame(data: Uint8Array): AudioFrame {
  const copy = new Uint8Array(data);
  return new AudioFrame(
    new Int16Array(copy.buffer, copy.byteOffset, Math.floor(copy.byteLength / 2)),
    SAMPLE_RATE,
    NUM_CHANNELS,
    Math.floor(copy.byteLength / 2),
  );
}

function toMono(frame: AudioFrame): AudioFrame {
  const mono = new Int16Array(frame.samplesPerChannel);
  for (let sample = 0; sample < frame.samplesPerChannel; sample++) {
    let total = 0;
    for (let channel = 0; channel < frame.channels; channel++) {
      total += frame.data[sample * frame.channels + channel] ?? 0;
    }
    mono[sample] = Math.trunc(total / frame.channels);
  }
  return new AudioFrame(mono, frame.sampleRate, NUM_CHANNELS, mono.length);
}

function fadeOut(data: Uint8Array): Uint8Array {
  const input = new Int16Array(data.buffer, data.byteOffset, Math.floor(data.byteLength / 2));
  const count = Math.min(input.length, (SAMPLE_RATE * FADE_OUT_MS) / 1000);
  const output = new Int16Array(count);
  for (let index = 0; index < count; index++) {
    output[index] = Math.trunc((input[index] ?? 0) * (1 - index / Math.max(count - 1, 1)));
  }
  return new Uint8Array(output.buffer);
}

export function splitUtf8(text: string, maxBytes: number): string[] {
  if (Buffer.byteLength(text) <= maxBytes) return [text];
  const pieces: string[] = [];
  let piece = '';
  let pieceBytes = 0;
  for (const char of text) {
    const charBytes = Buffer.byteLength(char);
    if (piece && pieceBytes + charBytes > maxBytes) {
      pieces.push(piece);
      piece = '';
      pieceBytes = 0;
    }
    piece += char;
    pieceBytes += charBytes;
  }
  if (piece) pieces.push(piece);
  return pieces;
}

export function textRulesPrompt(textRules: Record<string, unknown>): string {
  const lines = [
    'Your replies are spoken aloud word for word by a voice model.',
    '- Write only the words to say. No markdown, lists, emojis or stage directions.',
    '- Chat history shows only what the user heard of your replies before interrupting.',
  ];
  if (textRules.numbers === 'spoken') {
    lines.push("- Write numbers as spoken words, for example 'twenty five'.");
  }
  if (textRules.ack_in_t === false) {
    lines.push(
      "- Do not open a reply with an acknowledgement such as 'Okay,', 'Sure,' or 'Got it,'. The voice adds its own.",
    );
  }
  const avoid = Array.isArray(textRules.avoid) ? textRules.avoid : [];
  if (avoid.includes('colon'))
    lines.push('- Do not put a colon after a word. Use a comma instead.');
  if (avoid.includes('semicolon'))
    lines.push('- Do not use semicolons. Use commas or separate sentences.');
  if (avoid.includes('spaced_dash'))
    lines.push('- Do not use dashes between words. Use commas instead.');
  return lines.join('\n');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function removeInstructions(chatCtx: llm.ChatContext): void {
  const instructionsId = 'lk.agent_task.instructions';
  let index = chatCtx.indexById(instructionsId);
  while (index !== undefined) {
    chatCtx.items.splice(index, 1);
    index = chatCtx.indexById(instructionsId);
  }
}

function toUint8Array(data: RawData | Uint8Array): Uint8Array {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data));
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

async function sendWebSocket(ws: WebSocket, data: Uint8Array, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    ws.send(data, (error) => {
      signal.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve();
    });
  });
}
