// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { AudioFrame, AudioResampler } from '@livekit/rtc-node';
import { ReadableStream } from 'node:stream/web';
import { type RawData, WebSocket } from 'ws';
import {
  APIConnectionError,
  APIStatusError,
  APITimeoutError,
  isAPIError,
} from '../../_exceptions.js';
import type { APIError } from '../../_exceptions.js';
import { AudioByteStream } from '../../audio.js';
import { normalizeLanguage, toLanguageName } from '../../language.js';
import type { LLMMetrics, RealtimeModelMetrics } from '../../metrics/base.js';
import { type StreamChannel, createStreamChannel } from '../../stream/stream_channel.js';
import type { APIConnectOptions } from '../../types.js';
import { DEFAULT_API_CONNECT_OPTIONS, intervalForRetry } from '../../types.js';
import { Task, delay, shortuuid, waitForWebSocketOpen } from '../../utils.js';
import * as llm from '../index.js';
import { abandonedCallOutput } from '../realtime.js';
import * as proto from './api_proto.js';
import { WebSearch } from './tools.js';

export const DEFAULT_URL = proto.DEFAULT_URL;
export const DEFAULT_MODEL = proto.DEFAULT_MODEL;
const USER_AGENT = 'Meta/1.0 (integration=LiveKit)';
const REPLY_TIMEOUT_MS = 10_000;
const COMMIT_SETTLE_TIMEOUT_MS = 5_000;
const SPEECH_GRACE_MS = 1_000;
const DELEGATION_TRANSCRIPT_WAIT_MS = 2_000;
const MIN_SESSION_DURATION_MS = 30_000;
const HEARTBEAT_INTERVAL_MS = 15_000;
const CLOSE_TIMEOUT_MS = 1_000;
const IDLE_SILENCE_AFTER_MS = 30_000;
const SILENCE_CHUNK_MS = 100;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const NON_BLOCKING_KEY = '__livekit_agents_tool_non_blocking';

export type Delegation = 'auto' | 'responses' | 'client' | null;

export interface RealtimeModelOptions {
  apiKey?: string;
  accessToken?: string;
  model?: string;
  url?: string;
  voice?: string;
  language?: string;
  turnDetection?: proto.TurnDetection;
  endpointingDelayMs?: number;
  delegation?: Delegation;
  responsesModel?: string;
  responsesInstructions?: string;
  reasoningEffort?: string;
  maxOutputTokens?: number;
  backendDescription?: string;
  delegationInstructions?: string;
  webSearch?: boolean;
  connOptions?: APIConnectOptions;
}

interface ResolvedOptions {
  accessToken: string;
  url: string;
  delegation: Delegation;
  session: proto.SessionConfig;
  connOptions: APIConnectOptions;
  webSearch: boolean;
}

export class RealtimeModel extends llm.RealtimeModel {
  /** @internal */ readonly _options: ResolvedOptions;
  private sessions = new Set<RealtimeSession>();

  constructor(options: RealtimeModelOptions = {}) {
    const turnDetection = options.turnDetection ?? 'native_vad';
    super({
      messageTruncation: true,
      turnDetection: turnDetection === 'native_vad',
      canDisableTurnDetection: true,
      userTranscription: true,
      autoToolReplyGeneration: true,
      audioOutput: true,
      manualFunctionCalls: false,
      midSessionChatCtxUpdate: true,
      midSessionInstructionsUpdate: true,
      midSessionToolsUpdate: true,
      perResponseToolChoice: false,
    });
    const accessToken = resolveAccessToken(options.apiKey, options.accessToken);
    const url = options.url ?? DEFAULT_URL;
    validateUrl(url);
    const model = (options.model ?? DEFAULT_MODEL).trim();
    if (!model) throw new Error('model must be non-empty');
    const delegation = options.delegation === undefined ? 'auto' : options.delegation;
    if (![null, 'auto', 'responses', 'client'].includes(delegation)) {
      throw new Error("delegation must be 'auto', 'responses', 'client' or null");
    }
    const session = proto.defaultSessionConfig({
      model,
      voice: options.voice,
      language: options.language === undefined ? undefined : languageName(options.language),
      turnDetection,
      endpointingDelayMs: options.endpointingDelayMs,
      maxOutputTokens: options.maxOutputTokens,
      responsesModel: options.responsesModel,
      responsesInstructions: options.responsesInstructions,
      reasoningEffort: options.reasoningEffort,
      backendDescription: options.backendDescription,
      delegationInstructions: options.delegationInstructions,
    });
    proto.validateSessionConfig(session);
    this._options = {
      accessToken,
      url,
      delegation,
      session,
      connOptions: options.connOptions ?? DEFAULT_API_CONNECT_OPTIONS,
      webSearch: options.webSearch ?? false,
    };
  }

  get model(): string {
    return this._options.session.model;
  }

  get provider(): string {
    return 'Meta';
  }

  label(): string {
    return 'meta.RealtimeModel';
  }

  session(options?: llm.RealtimeSessionOptions): RealtimeSession {
    const session = new RealtimeSession(this, options);
    this.sessions.add(session);
    session.once('closed', () => this.sessions.delete(session));
    return session;
  }

  updateOptions({ language }: { language?: string | null }): void {
    if (language === undefined) return;
    const name = language === null ? undefined : this.normalizeLanguage(language);
    for (const session of this.sessions) session.validateLanguage(name);
    this._options.session.language = name;
    for (const session of this.sessions) session.updateLanguage(name);
  }

  /** @internal */
  protected normalizeLanguage(language: string): string {
    return languageName(language);
  }

  async close(): Promise<void> {
    await Promise.all([...this.sessions].map((session) => session.close()));
  }
}

interface Generation {
  responseId: string;
  event: llm.GenerationCreatedEvent;
  message: StreamChannel<llm.MessageGeneration>;
  functions: StreamChannel<llm.FunctionCall>;
  text: StreamChannel<string>;
  audio: StreamChannel<AudioFrame>;
  createdAt: number;
  fromResponse: boolean;
  calls: llm.FunctionCall[];
  transcript: string;
  firstAudioAt?: number;
  done: boolean;
}

interface ReplyRequest {
  resolve: (event: llm.GenerationCreatedEvent) => void;
  reject: (error: Error) => void;
  instructions?: string;
  toolsDisabled: boolean;
  eventId?: string;
  timer?: ReturnType<typeof setTimeout>;
  discarded: boolean;
  settled: boolean;
  signal?: AbortSignal;
  abort?: () => void;
}

interface DelegationState {
  /**
   * The requested reply that started this delegation had tools turned off. The delegation can
   * outlive the reply, so its calls are refused here.
   */
  toolsDisabled: boolean;
  calls: string[];
  outputs: Map<string, string>;
  stepDone: boolean;
}

export class RealtimeSession extends llm.RealtimeSession {
  private readonly modelClient: RealtimeModel;
  private sessionConfig: proto.SessionConfig;
  private instructions?: string;
  private _chatCtx = llm.ChatContext.empty();
  private _tools = llm.ToolContext.empty();
  private configured = false;
  private configureResolve!: () => void;
  private readonly configuredPromise: Promise<void>;
  private reconfigure = false;
  private reconfigureDeferred = false;
  private connected = false;
  private connectedSignature?: string;
  private historyTaken = false;
  private typedTurns = new Set<string>();
  private delegationMode?: proto.DelegationType;
  private responsesModel?: string;
  private socket?: WebSocket;
  private incoming: string[] = [];
  private incomingWake?: () => void;
  private socketMessageHandler?: (data: RawData) => void;
  private readonly outbound: proto.ClientEvent[] = [];
  private outboundWake?: () => void;
  private readonly task: Task<void>;
  private closing = false;
  private inputRate?: number;
  private inputResampler?: AudioResampler;
  private readonly byteStream = new AudioByteStream(
    proto.SAMPLE_RATE,
    proto.NUM_CHANNELS,
    proto.SAMPLE_RATE / 20,
  );
  private lastAudioAt = 0;

  private generation?: Generation;
  private responseActive = false;
  private responseId?: string;
  private cancelling = false;
  private discarding = false;
  private cancelEventIds: string[] = [];
  private unackedCancels = 0;
  private replyQueue: ReplyRequest[] = [];
  private replyInflight?: ReplyRequest;
  private commitPending = false;
  private commitTimer?: ReturnType<typeof setTimeout>;
  private speechSinceCommit = false;
  private toolChoice?: llm.ToolChoice | null;
  private responseToolsDisabled = false;
  private speaking = false;
  private speechWait?: ReturnType<typeof setTimeout>;
  private skipNextBareReply = false;
  private lastItemRole?: string;
  private transcripts = new Map<string | undefined, string>();
  private turnStartedAt = new Map<string | undefined, number>();
  private lastUserText = '';
  private lastTurnUnheard = false;
  private turnItem?: string;
  private delegationsAwaitingText: Array<[string, string]> = [];
  private delegationTextTimer?: ReturnType<typeof setTimeout>;
  private unheardNote?: string;
  private heardText = new Map<string, string>();
  private callDelegation = new Map<string, string>();
  private delegations = new Map<string, DelegationState>();
  private delegationStepAt = new Map<string, number>();
  private clientDelegations = new Set<string>();
  private heldCalls = new Set<string>();
  private surfacedCalls = new Map<string, llm.FunctionCall>();
  private absorbedReplies = new Set<string>();
  private answeredCalls = new Set<string>();
  private orphanedCalls = new Set<string>();
  private warned = new Set<string>();

  constructor(model: RealtimeModel, options?: llm.RealtimeSessionOptions) {
    super(model);
    this.modelClient = model;
    this.sessionConfig = { ...model._options.session, tools: [], preseededHistory: [] };
    if (options?.turnDetectionDisabled) {
      this.sessionConfig.turnDetection = 'manual_endpointing';
      this.sessionConfig.createResponse = false;
      this.sessionConfig.endpointingDelayMs = undefined;
    }
    this.instructions = options?.instructions || undefined;
    this._chatCtx = options?.chatCtx?.copy() ?? llm.ChatContext.empty();
    this._tools = options?.tools?.copy() ?? llm.ToolContext.empty();
    this.configuredPromise = new Promise((resolve) => (this.configureResolve = resolve));
    this.task = Task.from((controller) => this.main(controller.signal), undefined, 'MetaRealtime');
  }

  get chatCtx(): llm.ChatContext {
    return this._chatCtx.copy();
  }

  get tools(): llm.ToolContext {
    return this._tools.copy();
  }

  override async _updateSession(
    instructions?: string,
    chatCtx?: llm.ChatContext,
    tools?: llm.ToolContext,
  ): Promise<void> {
    if (instructions !== undefined) this.instructions = instructions || undefined;
    if (tools !== undefined) this._tools = tools.copy();
    if (chatCtx !== undefined) await this.updateChatCtx(chatCtx);
    if (this.configured) this.maybeReconfigure();
    else this.markConfigured();
  }

  async updateInstructions(instructions: string): Promise<void> {
    this.instructions = instructions || undefined;
    this.maybeReconfigure();
  }

  async updateTools(tools: llm.ToolContext): Promise<void> {
    this._tools = tools.copy();
    this.maybeReconfigure();
  }

  updateOptions({ toolChoice }: { toolChoice?: llm.ToolChoice | null }): void {
    if (toolChoice !== undefined) this.toolChoice = toolChoice;
    if (toolChoice !== undefined && toolChoice !== null && toolChoice !== 'auto') {
      this.warnOnce('toolChoice', 'Muse Realtime Voice has no toolChoice; ignoring it');
    }
  }

  async updateChatCtx(chatCtx: llm.ChatContext): Promise<void> {
    const next = chatCtx.copy({
      excludeHandoff: true,
      excludeInstructions: true,
      excludeEmptyMessage: true,
      excludeConfigUpdate: true,
    });
    const oldIds = new Set(this._chatCtx.items.map((item) => item.id));
    const nextIds = new Set(next.items.map((item) => item.id));
    for (const id of oldIds) if (!nextIds.has(id)) this.typedTurns.delete(id);
    for (const item of next.items) {
      if (oldIds.has(item.id)) continue;
      if (item.type === 'function_call_output') this.onToolOutput(item, next);
      else if (item.type === 'message' && item.role === 'user' && this.historyTaken) {
        this.typedTurns.add(item.id);
      }
    }
    this._chatCtx = next;
  }

  /** @internal Keep unheard tool results in Muse's persistent developer context. */
  async _sendUnheardResultsNote(chatCtx: llm.ChatContext, note: string): Promise<void> {
    chatCtx.addMessage({ role: 'system', content: note });
    this.unheardNote = note;
    this.send(proto.buildDeveloperInstruction(note));
  }

  pushAudio(frame: AudioFrame): void {
    this.markConfigured();
    this.lastAudioAt = Date.now();
    for (const resampled of this.resample(frame)) {
      for (const chunk of this.byteStream.write(resampled.data)) {
        this.send(proto.buildAudioAppend(asBytes(chunk.data)));
      }
    }
  }

  async commitAudio(): Promise<void> {
    if (this.sessionConfig.turnDetection !== 'manual_endpointing') {
      this.warnOnce(
        'commit',
        'commitAudio needs manual endpointing; with native_vad the server ends turns',
      );
      return;
    }
    for (const chunk of this.byteStream.flush()) {
      this.send(proto.buildAudioAppend(asBytes(chunk.data)));
    }
    // left by a silent turn whose reply was never asked for
    this.skipNextBareReply = false;
    if (!this.speechSinceCommit) {
      if (this.speechWait) clearTimeout(this.speechWait);
      this.speechWait = setTimeout(() => this.onSpeechWaitExpired(), SPEECH_GRACE_MS);
      return;
    }
    this.sendCommit();
  }

  async clearAudio(): Promise<void> {
    this.byteStream.flush();
    // the server can't take back audio it already has, but a turn that's over isn't committed
    if (!this.speaking) this.speechSinceCommit = false;
    if (this.speechWait) {
      clearTimeout(this.speechWait);
      this.onSpeechWaitExpired();
    }
  }

  async generateReply(
    instructions?: string,
    options: { signal?: AbortSignal; toolChoice?: llm.ToolChoice; tools?: llm.ToolContext } = {},
  ): Promise<llm.GenerationCreatedEvent> {
    if (this.closing || this.task.done) {
      throw new llm.RealtimeError('Muse Realtime Voice session is closed');
    }
    const typed = this.pendingTypedTurn();
    if (typed) {
      this.typedTurns.delete(typed);
      throw new llm.RealtimeError(
        "Muse Realtime Voice takes the user's turns as speech; it can't reply to typed user input",
      );
    }
    const named = instructions
      ? [...this.absorbedReplies].filter((callId) => instructions.includes(callId))
      : [];
    if (named.length) {
      for (const callId of named) this.absorbedReplies.delete(callId);
      return emptyGeneration();
    }
    if (this.skipNextBareReply && !instructions) {
      this.skipNextBareReply = false;
      return emptyGeneration();
    }
    this.skipNextBareReply = false;
    this.markConfigured();
    return new Promise<llm.GenerationCreatedEvent>((resolve, reject) => {
      const request: ReplyRequest = {
        resolve,
        reject,
        instructions: instructions || undefined,
        toolsDisabled: (options.toolChoice ?? this.toolChoice) === 'none',
        discarded: false,
        settled: false,
        signal: options.signal,
      };
      request.abort = () => {
        if (request.settled) return;
        request.discarded = true;
        request.settled = true;
        reject(new llm.RealtimeError('generateReply interrupted'));
        const index = this.replyQueue.indexOf(request);
        if (index >= 0) this.replyQueue.splice(index, 1);
      };
      if (options.signal?.aborted) request.abort();
      else options.signal?.addEventListener('abort', request.abort, { once: true });
      if (!request.settled) {
        this.replyQueue.push(request);
        this.pumpReplies();
      }
    });
  }

  async interrupt(): Promise<void> {
    this.cancelResponse();
    for (const request of this.replyQueue) this.rejectRequest(request, 'generateReply interrupted');
    this.replyQueue = [];
    if (this.replyInflight) {
      // its timer keeps running: it frees the slot if the server never answers the request
      this.replyInflight.discarded = true;
      this.rejectRequest(this.replyInflight, 'generateReply interrupted');
    }
  }

  async truncate(options: {
    messageId: string;
    audioEndMs: number;
    modalities?: ('text' | 'audio')[];
    audioTranscript?: string;
  }): Promise<void> {
    if (options.audioTranscript === undefined) return;
    const item = this._chatCtx.getById(options.messageId);
    if (!item) {
      if (this.generation?.responseId === options.messageId) {
        this.heardText.set(options.messageId, options.audioTranscript);
      }
      return;
    }
    if (!options.audioTranscript) this._chatCtx.remove(item);
    else if (item.type === 'message') item.content = [options.audioTranscript];
  }

  override async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    this.markConfigured();
    this.socket?.close();
    clearTimeout(this.speechWait);
    clearTimeout(this.delegationTextTimer);
    clearTimeout(this.commitTimer);
    this.inputResampler?.close();
    this.inputResampler = undefined;
    // a send to a peer that stopped reading only settles once the socket is gone
    const socket = this.socket;
    const terminate = setTimeout(() => socket?.terminate(), CLOSE_TIMEOUT_MS);
    await this.task.cancelAndWait().catch(() => undefined);
    clearTimeout(terminate);
    await super.close();
    this.finishGeneration('cancelled');
    this.failReplies('Muse Realtime Voice session closed');
    this.emit('closed');
  }

  /** @internal */ validateLanguage(language?: string): void {
    proto.validateSessionConfig({ ...this.buildSessionConfig(), language });
  }

  /** @internal */ updateLanguage(language?: string): void {
    this.sessionConfig.language = language;
    this.maybeReconfigure();
  }

  /** @internal Used by hermetic protocol tests. */
  protected createWebSocket(url: string, headers: Record<string, string>): WebSocket {
    return new WebSocket(url, { headers });
  }

  /** @internal Used by hosted clients to authenticate each connection attempt. */
  protected async webSocketHeaders(
    headers: Record<string, string>,
  ): Promise<Record<string, string>> {
    return headers;
  }

  private markConfigured(): void {
    if (this.configured) return;
    this.configured = true;
    this.configureResolve();
  }

  private buildSessionConfig(): proto.SessionConfig {
    const config: proto.SessionConfig = {
      ...this.sessionConfig,
      instructions: this.instructions,
      tools: [],
      webSearch: false,
      preseededHistory: this.history(),
    };
    let webSearch = this.modelClient._options.webSearch;
    for (const tool of this._tools.providerTools) {
      if (tool instanceof WebSearch) webSearch = true;
      else {
        this.warnOnce(
          `provider:${tool.id}`,
          `Muse Realtime Voice doesn't support the provider tool ${tool.id}; ignoring it`,
        );
      }
    }
    const schemas: proto.FunctionToolSchema[] = Object.values(this._tools.functionTools).map(
      (tool) => ({
        type: 'function',
        name: tool.name,
        description: tool.description || undefined,
        parameters: llm.toJsonSchema(tool.parameters, false) as proto.JsonSchema,
      }),
    );
    config.delegation = this.delegationType(schemas, webSearch);
    if (config.delegation === 'RESPONSES') {
      config.tools = schemas.filter((tool) => tool.name !== proto.CLIENT_DELEGATE_TOOL);
      config.webSearch = webSearch;
    } else if (webSearch) {
      this.warnOnce(
        'webSearch',
        'web search needs RESPONSES delegation; ignoring it in this session',
      );
    }
    if (config.delegation === 'CLIENT' && !config.backendDescription) {
      config.backendDescription = schemas.find(
        (tool) => tool.name === proto.CLIENT_DELEGATE_TOOL,
      )?.description;
    }
    return config;
  }

  private delegationType(
    schemas: proto.FunctionToolSchema[],
    webSearch: boolean,
  ): proto.DelegationType | undefined {
    const mode = this.modelClient._options.delegation;
    if (mode !== 'auto') {
      return mode === 'responses' ? 'RESPONSES' : mode === 'client' ? 'CLIENT' : undefined;
    }
    const names = schemas.map((tool) => tool.name);
    if (names.length === 1 && names[0] === proto.CLIENT_DELEGATE_TOOL) return 'CLIENT';
    return names.length || webSearch ? 'RESPONSES' : undefined;
  }

  private history(): proto.HistoryItem[] {
    return this._chatCtx.items.flatMap((item) => {
      if (
        item.type === 'message' &&
        (item.role === 'user' || item.role === 'assistant') &&
        item.textContent
      ) {
        return [[item.role, item.textContent] as proto.HistoryItem];
      }
      return [];
    });
  }

  private signature(config = this.buildSessionConfig()): string {
    return JSON.stringify([
      proto.sessionInstructions(config),
      config.delegation,
      proto.responsesTools(config),
      proto.delegationInstructions(config),
    ]);
  }

  private maybeReconfigure(): void {
    if (!this.connectedSignature || this.reconfigure) return;
    if (this.signature() === this.connectedSignature) {
      this.reconfigureDeferred = false;
      return;
    }
    if (this.responseActive) {
      this.reconfigureDeferred = true;
      return;
    }
    this.reconfigureDeferred = false;
    this.reconfigure = true;
    this.socket?.close();
  }

  private async main(signal: AbortSignal): Promise<void> {
    try {
      await this.runConnections(signal);
    } finally {
      this.failReplies(
        this.closing ? 'Muse Realtime Voice session closed' : 'Muse Realtime Voice session failed',
      );
    }
  }

  private async runConnections(signal: AbortSignal): Promise<void> {
    await Promise.race([
      this.configuredPromise,
      new Promise<void>((_, reject) =>
        signal.addEventListener('abort', () => reject(abortError()), { once: true }),
      ),
    ]);
    let failedAttempts = 0;
    let shortSessions = 0;
    let reconnecting = false;
    while (!this.closing && !signal.aborted) {
      this.reconfigure = false;
      let socket: WebSocket;
      try {
        socket = await this.connect(signal);
      } catch (error) {
        if (this.closing || signal.aborted) break;
        this.historyTaken = false;
        this.dropQueuedEvents();
        const apiError = isAPIError(error)
          ? error
          : new APIConnectionError({ message: 'Muse Realtime Voice connection failed' });
        if (
          !apiError.retryable ||
          failedAttempts >= this.modelClient._options.connOptions.maxRetry
        ) {
          this.emitError(apiError, false);
          break;
        }
        this.emitError(apiError, true);
        await delay(intervalForRetry(this.modelClient._options.connOptions, failedAttempts), {
          signal,
        });
        failedAttempts++;
        continue;
      }
      failedAttempts = 0;
      const startedAt = Date.now();
      await this.runConnection(socket, reconnecting, signal);
      if (this.closing || signal.aborted) break;
      reconnecting = true;
      if (this.reconfigure) continue;
      if (Date.now() - startedAt >= MIN_SESSION_DURATION_MS) {
        shortSessions = 0;
        continue;
      }
      shortSessions++;
      if (shortSessions > this.modelClient._options.connOptions.maxRetry) {
        this.emitError(
          new APIConnectionError({
            message: `Muse Realtime Voice closed ${shortSessions} sessions in a row within 30s`,
            options: { retryable: false },
          }),
          false,
        );
        break;
      }
      await delay(intervalForRetry(this.modelClient._options.connOptions, shortSessions - 1), {
        signal,
      });
    }
  }

  private async connect(signal: AbortSignal): Promise<WebSocket> {
    const startedAt = Date.now();
    const config = this.buildSessionConfig();
    let handshake: Record<string, unknown>;
    try {
      handshake = proto.buildHandshake(config, this.modelClient._options.accessToken);
    } catch (error) {
      throw new APIConnectionError({
        message: `invalid Muse Realtime Voice session: ${(error as Error).message}`,
        options: { retryable: false },
      });
    }
    const history = proto.trimHistory(config.preseededHistory);
    this.lastItemRole = history.at(-1)?.[0];
    this.typedTurns.clear();
    this.historyTaken = true;
    this.delegationMode = config.delegation;
    const url = withQuery(this.modelClient._options.url, 'session_id', `lk_${shortuuid()}`);
    const headers = await this.webSocketHeaders({ 'User-Agent': USER_AGENT });
    // closing during that await found no socket to close
    signal.throwIfAborted();
    if (this.closing) throw abortError();
    const socket = this.createWebSocket(url, headers);
    this.socket = socket;
    const timeoutMs = this.modelClient._options.connOptions.timeoutMs;
    try {
      await withTimeout(waitForWebSocketOpen(socket, 'Muse Realtime Voice'), timeoutMs, () => {
        socket.terminate();
      });
    } catch (error) {
      if ((error as Error).name === 'TimeoutError') {
        throw new APITimeoutError({
          message: 'Muse Realtime Voice connection timed out',
        });
      }
      throw error;
    }
    if (signal.aborted) {
      socket.close();
      throw abortError();
    }
    this.incoming = [];
    this.socketMessageHandler = (data: RawData) => {
      this.incoming.push(typeof data === 'string' ? data : data.toString());
      this.incomingWake?.();
      this.incomingWake = undefined;
    };
    socket.on('message', this.socketMessageHandler);
    let event: proto.ServerEvent;
    try {
      await sendWebSocket(socket, proto.encode(handshake));
      const raw = await withTimeout(
        this.nextIncoming(socket, signal),
        Math.min(timeoutMs, proto.HANDSHAKE_TIMEOUT_MS),
        () => socket.close(),
      );
      event = proto.parseServerMessage(raw);
    } catch (error) {
      if (this.socketMessageHandler) socket.off('message', this.socketMessageHandler);
      this.socketMessageHandler = undefined;
      socket.close();
      if ((error as Error).name === 'TimeoutError') {
        throw new APITimeoutError({
          message: withVoiceHint('Muse Realtime Voice handshake timed out', config.voice),
        });
      }
      throw error;
    }
    if (event.kind !== 'sessionStarted') {
      if (this.socketMessageHandler) socket.off('message', this.socketMessageHandler);
      this.socketMessageHandler = undefined;
      socket.close();
      throw handshakeError(event, config.voice);
    }
    this.connectedSignature = this.signature(config);
    this.responsesModel = event.responsesModel ?? config.responsesModel;
    const acquiredAt = Date.now();
    this.emit('metrics_collected', {
      type: 'realtime_model_metrics',
      label: this.modelClient.label(),
      requestId: '',
      timestamp: startedAt,
      durationMs: acquiredAt - startedAt,
      acquireTimeMs: acquiredAt - startedAt,
      ttftMs: -1,
      cancelled: false,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      tokensPerSecond: 0,
      inputTokenDetails: { audioTokens: 0, textTokens: 0, imageTokens: 0, cachedTokens: 0 },
      outputTokenDetails: { audioTokens: 0, textTokens: 0, imageTokens: 0 },
      metadata: { modelName: this.modelClient.model, modelProvider: this.modelClient.provider },
    } satisfies RealtimeModelMetrics);
    return socket;
  }

  private async runConnection(
    socket: WebSocket,
    reconnecting: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    this.connected = true;
    if (reconnecting) this.emit('session_reconnected', {} as llm.RealtimeSessionReconnectedEvent);
    this.maybeReconfigure();
    this.pumpReplies();
    this.lastAudioAt = Date.now();
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener('abort', abort, { once: true });
    const onEnd = () => controller.abort();
    socket.once('close', onEnd);
    socket.once('error', onEnd);
    const send = this.sendLoop(socket, controller.signal);
    const receive = this.receiveLoop(
      this.incoming,
      () =>
        new Promise<void>((resolve) => {
          const onAbort = () => resolve();
          this.incomingWake = () => {
            controller.signal.removeEventListener('abort', onAbort);
            resolve();
          };
          controller.signal.addEventListener('abort', onAbort, { once: true });
        }),
      controller.signal,
    );
    const silence = this.silenceLoop(controller.signal);
    const heartbeat = this.heartbeatLoop(socket, controller.signal);
    await Promise.race([send, receive, silence, heartbeat]).catch(() => undefined);
    controller.abort();
    await Promise.allSettled([send, receive, silence, heartbeat]);
    if (this.socketMessageHandler) socket.off('message', this.socketMessageHandler);
    this.socketMessageHandler = undefined;
    socket.off('close', onEnd);
    socket.off('error', onEnd);
    signal.removeEventListener('abort', abort);
    this.connected = false;
    socket.close();
    this.onDisconnected();
  }

  private async sendLoop(socket: WebSocket, signal: AbortSignal): Promise<void> {
    while (!signal.aborted && socket.readyState === WebSocket.OPEN) {
      if (!this.outbound.length) {
        await new Promise<void>((resolve) => {
          const onAbort = () => resolve();
          this.outboundWake = () => {
            signal.removeEventListener('abort', onAbort);
            resolve();
          };
          signal.addEventListener('abort', onAbort, { once: true });
        });
      }
      const event = this.outbound.shift();
      if (event && socket.readyState === WebSocket.OPEN) {
        await sendWebSocket(socket, proto.encode(event));
      }
    }
  }

  private nextIncoming(socket: WebSocket, signal: AbortSignal): Promise<string> {
    const immediate = this.incoming.shift();
    if (immediate !== undefined) return Promise.resolve(immediate);
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        socket.off('close', onClose);
        socket.off('error', onError);
        signal.removeEventListener('abort', onAbort);
      };
      const settle = () => {
        const raw = this.incoming.shift();
        if (raw === undefined) return false;
        cleanup();
        resolve(raw);
        return true;
      };
      const onClose = (code: number) => {
        if (settle()) return;
        cleanup();
        reject(
          new APIStatusError({
            message: 'Muse Realtime Voice connection closed',
            options: { statusCode: code, retryable: code !== 1008 },
          }),
        );
      };
      const onError = () => {
        cleanup();
        reject(new APIConnectionError({ message: 'Muse Realtime Voice connection failed' }));
      };
      const onAbort = () => {
        cleanup();
        reject(abortError());
      };
      this.incomingWake = () => {
        settle();
      };
      socket.once('close', onClose);
      socket.once('error', onError);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private async receiveLoop(
    incoming: string[],
    wait: () => Promise<void>,
    signal: AbortSignal,
  ): Promise<void> {
    while (!signal.aborted) {
      if (!incoming.length) await wait();
      const raw = incoming.shift();
      if (raw !== undefined) this.handle(proto.parseServerMessage(raw));
    }
  }

  private async silenceLoop(signal: AbortSignal): Promise<void> {
    const silence = new Uint8Array((proto.SAMPLE_RATE * SILENCE_CHUNK_MS * 2) / 1000);
    let idle = false;
    while (!signal.aborted) {
      const idleFor = Date.now() - this.lastAudioAt;
      if (idleFor < IDLE_SILENCE_AFTER_MS) {
        idle = false;
        await delay(IDLE_SILENCE_AFTER_MS - idleFor, { signal });
        continue;
      }
      if (!idle) {
        idle = true;
        for (const frame of this.byteStream.flush()) {
          this.send(proto.buildAudioAppend(asBytes(frame.data)));
        }
      }
      this.send(proto.buildAudioAppend(silence));
      await delay(SILENCE_CHUNK_MS, { signal });
    }
  }

  private async heartbeatLoop(socket: WebSocket, signal: AbortSignal): Promise<void> {
    let receivedPong = true;
    const onPong = () => (receivedPong = true);
    socket.on('pong', onPong);
    try {
      while (!signal.aborted) {
        await delay(HEARTBEAT_INTERVAL_MS, { signal });
        if (signal.aborted || socket.readyState !== WebSocket.OPEN) return;
        if (!receivedPong) {
          socket.terminate();
          return;
        }
        receivedPong = false;
        // not awaited: a peer that stopped reading never lets the ping flush, and it is the
        // missing pong that must end the connection
        socket.ping(() => undefined);
      }
    } finally {
      socket.off('pong', onPong);
    }
  }

  private onDisconnected(): void {
    this.connectedSignature = undefined;
    this.historyTaken = false;
    this.reconfigureDeferred = false;
    this.finishGeneration('cancelled');
    this.responseActive = false;
    this.responseId = undefined;
    this.cancelling = false;
    this.discarding = false;
    this.unackedCancels = 0;
    this.transcripts.clear();
    this.turnStartedAt.clear();
    clearTimeout(this.commitTimer);
    this.commitTimer = undefined;
    this.commitPending = false;
    this.speechSinceCommit = false;
    this.speaking = false;
    clearTimeout(this.speechWait);
    this.speechWait = undefined;
    this.turnItem = undefined;
    this.callDelegation.clear();
    this.delegations.clear();
    this.delegationStepAt.clear();
    this.clientDelegations.clear();
    clearTimeout(this.delegationTextTimer);
    this.delegationTextTimer = undefined;
    this.delegationsAwaitingText = [];
    if (this.replyInflight) {
      const request = this.replyInflight;
      this.replyInflight = undefined;
      clearTimeout(request.timer);
      request.timer = undefined;
      if (!request.discarded && !request.settled) this.replyQueue.unshift(request);
    }
    this.dropQueuedEvents();
    if (this.unheardNote) this.send(proto.buildDeveloperInstruction(this.unheardNote));
  }

  private handle(event: proto.ServerEvent): void {
    switch (event.kind) {
      case 'speechStarted':
        this.speechSinceCommit = true;
        this.speaking = true;
        if (event.itemId) this.turnItem = event.itemId;
        this.turnStartedAt.set(event.itemId, Date.now());
        if (this.speechWait) {
          clearTimeout(this.speechWait);
          this.speechWait = undefined;
          this.sendCommit();
        } else this.emit('input_speech_started', {} as llm.InputSpeechStartedEvent);
        break;
      case 'speechStopped':
        this.speaking = false;
        this.emit('input_speech_stopped', {
          userTranscriptionEnabled: true,
        } as llm.InputSpeechStoppedEvent);
        break;
      case 'inputTranscript':
        this.onInputTranscript(event);
        break;
      case 'inputTranscriptFailed':
        this.transcripts.delete(event.itemId);
        this.turnStartedAt.delete(event.itemId);
        if (event.itemId) this.releaseDelegations(event.itemId, '');
        if (event.itemId && event.itemId === this.turnItem) {
          this.turnItem = undefined;
          this.lastTurnUnheard = true;
        }
        this.onCommitSettled();
        break;
      case 'itemDeleted':
        this.transcripts.delete(event.itemId);
        this.turnStartedAt.delete(event.itemId);
        break;
      case 'itemAdded':
        if (event.role) this.lastItemRole = event.role;
        break;
      case 'responseStarted':
        this.onResponseStarted(event.responseId);
        break;
      case 'audioDelta':
        this.onAudioDelta(event);
        break;
      case 'outputTranscriptDelta': {
        if (!event.delta || this.discarding) break;
        const generation = this.currentGeneration(event.responseId);
        generation.transcript += event.delta;
        void generation.text.write(event.delta);
        break;
      }
      case 'responseDone':
        this.onResponseDone(event);
        break;
      case 'delegationToolCall': {
        const call = new llm.FunctionCall({
          callId: event.callId,
          name: event.name,
          args: event.arguments,
        });
        const delegation = this.trackDelegation(event.delegationId);
        delegation.calls.push(event.callId);
        if (delegation.toolsDisabled) {
          this.logger.warn(
            { function: event.name },
            "refusing a tool call of a reply with toolChoice set to 'none'",
          );
          delegation.outputs.set(event.callId, abandonedCallOutput(call, true).output);
          break;
        }
        this.callDelegation.set(event.callId, event.delegationId);
        this.surfaceCall(call);
        break;
      }
      case 'delegationCreated':
        if (!this.delegationStepAt.has(event.delegationId)) {
          this.delegationStepAt.set(event.delegationId, Date.now());
        }
        if (this.delegationMode === 'RESPONSES') this.trackDelegation(event.delegationId);
        else this.onClientDelegation(event.delegationId);
        break;
      case 'delegationDone':
        this.onDelegationDone(event);
        break;
      case 'safetyViolation':
        this.logger.warn(
          { violationType: event.violationType },
          'Muse Realtime Voice safety check blocked the turn',
        );
        break;
      case 'error':
        this.onErrorEvent(event);
        break;
      case 'unknown':
        if (event.type && !proto.IGNORED_EVENTS.has(event.type)) {
          this.logger.debug({ eventType: event.type }, 'unhandled Muse Realtime Voice event');
        }
        break;
      default:
        break;
    }
  }

  private onInputTranscript(event: Extract<proto.ServerEvent, { kind: 'inputTranscript' }>): void {
    const turnStartedAt = this.turnStartedAt.get(event.itemId);
    let text: string;
    if (event.final) {
      text = event.text.trim();
      this.transcripts.delete(event.itemId);
    } else {
      const accumulated = (this.transcripts.get(event.itemId) ?? '') + event.text;
      this.transcripts.set(event.itemId, accumulated);
      text = accumulated.trimStart();
    }
    const itemId = event.itemId ?? shortuuid('MUSE_IN_');
    this.emit('input_audio_transcription_completed', {
      itemId,
      transcript: text,
      isFinal: event.final,
      turnStartedAt,
    } as llm.InputTranscriptionCompleted);
    if (text) {
      this.lastUserText = text;
      this.lastTurnUnheard = false;
    }
    if (event.final && text && !this._chatCtx.getById(itemId)) {
      this._chatCtx.addMessage({
        role: 'user',
        content: text,
        id: itemId,
        createdAt: turnStartedAt,
      });
    }
    if (event.final) {
      this.turnStartedAt.delete(event.itemId);
      if (event.itemId) this.releaseDelegations(event.itemId, text);
      if (event.itemId === this.turnItem) {
        this.turnItem = undefined;
        // a delegation that follows mustn't act on the turn before's request
        if (!text) this.lastTurnUnheard = true;
      }
      this.onCommitSettled();
    }
  }

  private onResponseStarted(responseId: string): void {
    this.responseActive = true;
    this.responseId = responseId || undefined;
    this.cancelling = false;
    const request = this.replyInflight;
    this.replyInflight = undefined;
    clearTimeout(request?.timer);
    this.responseToolsDisabled = request?.toolsDisabled ?? false;
    if (request?.discarded) {
      this.discarding = true;
      this.cancelResponse();
      return;
    }
    this.discarding = false;
    this.startGeneration(responseId, true, request);
  }

  private onAudioDelta(event: Extract<proto.ServerEvent, { kind: 'audioDelta' }>): void {
    const length = event.audio.byteLength - (event.audio.byteLength % 2);
    if (!length || this.discarding) return;
    const generation = this.currentGeneration(event.responseId);
    generation.firstAudioAt ??= Date.now();
    const data = new Int16Array(event.audio.buffer, event.audio.byteOffset, length / 2);
    void generation.audio.write(
      new AudioFrame(data, proto.SAMPLE_RATE, proto.NUM_CHANNELS, data.length),
    );
  }

  private onResponseDone(event: Extract<proto.ServerEvent, { kind: 'responseDone' }>): void {
    if (this.cancelling && event.reason !== 'client_cancelled') this.unackedCancels++;
    this.responseActive = false;
    this.responseId = undefined;
    this.cancelling = false;
    if (this.reconfigureDeferred) this.maybeReconfigure();
    if (this.discarding) this.discarding = false;
    else {
      if (event.status === 'failed') {
        this.emitError(
          new llm.RealtimeError(withDetail('Muse Realtime Voice response failed', event.error)),
          true,
        );
      }
      this.finishGeneration(event.status, event.usage);
    }
    this.pumpReplies();
  }

  private onDelegationDone(event: Extract<proto.ServerEvent, { kind: 'delegationDone' }>): void {
    this.reportDelegationUsage(event);
    const delegation = this.delegations.get(event.delegationId);
    if (event.status === 'completed' && delegation?.calls.length) {
      delegation.stepDone = true;
      this.stepDelegation(event.delegationId);
      return;
    }
    this.endDelegation(event.delegationId);
    if (event.status === 'failed') {
      this.emitError(
        new llm.RealtimeError(withDetail('Muse Realtime Voice delegation failed', event.error)),
        true,
      );
    }
  }

  private onErrorEvent(event: Extract<proto.ServerEvent, { kind: 'error' }>): void {
    let message = event.message || event.type;
    if (event.param && !message.includes(event.param)) message = `${event.param}: ${message}`;
    if (
      (event.eventId && this.cancelEventIds.includes(event.eventId)) ||
      (!event.eventId && this.unackedCancels > 0 && message.toLowerCase().includes('cancel'))
    ) {
      this.unackedCancels = Math.max(0, this.unackedCancels - 1);
      return;
    }
    const request = this.replyInflight;
    if (request && (event.eventId === undefined || event.eventId === request.eventId)) {
      this.replyInflight = undefined;
      clearTimeout(request.timer);
      this.rejectRequest(request, message);
      this.pumpReplies();
    }
    this.emitError(new llm.RealtimeError(message, { code: event.code ?? event.type }), true);
  }

  private startGeneration(
    responseId?: string,
    fromResponse = true,
    request?: ReplyRequest,
  ): Generation {
    if (this.generation && !this.generation.done) this.finishGeneration('completed');
    responseId ||= shortuuid('MUSE_RESP_');
    const message = createStreamChannel<llm.MessageGeneration>();
    const functions = createStreamChannel<llm.FunctionCall>();
    const text = createStreamChannel<string>();
    const audio = createStreamChannel<AudioFrame>();
    const event: llm.GenerationCreatedEvent = {
      messageStream: message.stream(),
      functionStream: functions.stream(),
      userInitiated: false,
      responseId,
    };
    const generation: Generation = {
      responseId,
      event,
      message,
      functions,
      text,
      audio,
      createdAt: Date.now(),
      fromResponse,
      calls: [],
      transcript: '',
      done: false,
    };
    this.generation = generation;
    if (fromResponse) {
      void message.write({
        messageId: responseId,
        textStream: text.stream(),
        audioStream: audio.stream(),
        modalities: Promise.resolve<('audio' | 'text')[]>(['audio', 'text']),
      });
    }
    if (request && !request.settled) {
      event.userInitiated = true;
      request.settled = true;
      request.signal?.removeEventListener('abort', request.abort!);
      request.resolve(event);
    }
    this.emit('generation_created', event);
    return generation;
  }

  private currentGeneration(responseId?: string): Generation {
    if (
      this.generation &&
      (this.generation.responseId === responseId || (!responseId && !this.generation.done))
    ) {
      return this.generation;
    }
    return this.startGeneration(responseId);
  }

  private finishGeneration(status: string, usage: proto.Usage = zeroUsage()): void {
    const generation = this.generation;
    if (!generation || generation.done) return;
    generation.done = true;
    const text = this.heardText.get(generation.responseId) ?? generation.transcript;
    this.heardText.delete(generation.responseId);
    if (status === 'completed' && text && this.unheardNote) {
      this.unheardNote = undefined;
      this.send(proto.buildDeveloperInstruction(proto.UNHEARD_RESULTS_HEARD_INSTRUCTION));
      this.lastItemRole = 'developer';
    }
    if (text && !this._chatCtx.getById(generation.responseId)) {
      this._chatCtx.addMessage({
        role: 'assistant',
        content: text,
        id: generation.responseId,
        createdAt: generation.createdAt,
      });
    }
    for (const call of generation.calls) {
      if (!this._chatCtx.getById(call.id)) this._chatCtx.insert(call);
    }
    void generation.text.close();
    void generation.audio.close();
    void generation.functions.close();
    void generation.message.close();
    if (!generation.fromResponse) return;
    const durationMs = Date.now() - generation.createdAt;
    const metrics: RealtimeModelMetrics = {
      type: 'realtime_model_metrics',
      label: this.modelClient.label(),
      requestId: generation.responseId,
      timestamp: generation.createdAt,
      durationMs,
      ttftMs: generation.firstAudioAt ? generation.firstAudioAt - generation.createdAt : -1,
      cancelled: status === 'cancelled',
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      totalTokens: usage.totalTokens,
      tokensPerSecond: durationMs > 0 ? usage.outputTokens / (durationMs / 1000) : 0,
      inputTokenDetails: { audioTokens: 0, textTokens: 0, imageTokens: 0, cachedTokens: 0 },
      outputTokenDetails: { audioTokens: 0, textTokens: 0, imageTokens: 0 },
      metadata: { modelName: this.modelClient.model, modelProvider: this.modelClient.provider },
    };
    this.emit('metrics_collected', metrics);
  }

  private surfaceCall(call: llm.FunctionCall): void {
    this.surfacedCalls.set(call.callId, call);
    if (this.generation && !this.generation.done && this.generation.fromResponse) {
      this.generation.calls.push(call);
      // an interrupted reply stopped reading its calls, so nothing would answer this one
      this.generation.functions
        .write(call)
        .catch(() => this._answerAbandonedCalls([abandonedCallOutput(call)]));
      return;
    }
    const generation = this.startGeneration(shortuuid('MUSE_DLG_'), false);
    generation.calls.push(call);
    void generation.functions.write(call);
    this.finishGeneration('completed');
  }

  private onClientDelegation(delegationId: string): void {
    if (!this._tools.getFunctionTool(proto.CLIENT_DELEGATE_TOOL)) {
      this.send(proto.buildDelegationOutput(delegationId, 'No backend is available.'));
      this.send(proto.buildResponseCreate());
      return;
    }
    this.clientDelegations.add(delegationId);
    if (this.turnItem) {
      this.delegationsAwaitingText.push([delegationId, this.turnItem]);
      this.delegationTextTimer ??= setTimeout(
        () => this.releaseDelegations(),
        DELEGATION_TRANSCRIPT_WAIT_MS,
      );
      return;
    }
    if (this.lastTurnUnheard) this.refuseUnheardDelegation(delegationId);
    else this.surfaceDelegateCall(delegationId, this.lastUserText);
  }

  private surfaceDelegateCall(delegationId: string, request: string): void {
    this.surfaceCall(
      new llm.FunctionCall({
        callId: delegationId,
        name: proto.CLIENT_DELEGATE_TOOL,
        args: JSON.stringify({ request }),
      }),
    );
  }

  private refuseUnheardDelegation(delegationId: string): void {
    this.clientDelegations.delete(delegationId);
    this.send(
      proto.buildDelegationOutput(
        delegationId,
        "The request wasn't heard clearly, so it wasn't handled. Ask the user to repeat it.",
      ),
    );
    this.send(proto.buildResponseCreate());
  }

  private releaseDelegations(itemId?: string, finalText?: string): void {
    const waiting = this.delegationsAwaitingText;
    this.delegationsAwaitingText = [];
    for (const [delegationId, turnItem] of waiting) {
      if (itemId && turnItem !== itemId) {
        this.delegationsAwaitingText.push([delegationId, turnItem]);
        continue;
      }
      if (!this.clientDelegations.has(delegationId)) continue;
      const request =
        finalText !== undefined && turnItem === itemId
          ? finalText
          : (this.transcripts.get(turnItem) ?? '').trim();
      if (request) this.surfaceDelegateCall(delegationId, request);
      else this.refuseUnheardDelegation(delegationId);
    }
    if (!this.delegationsAwaitingText.length) {
      clearTimeout(this.delegationTextTimer);
      this.delegationTextTimer = undefined;
    }
  }

  /** @internal Let a delegation go on after the user interrupted one of its calls. */
  override async _answerAbandonedCalls(outputs: llm.FunctionCallOutput[]): Promise<void> {
    for (const output of outputs) this.onToolOutput(output, this._chatCtx);
  }

  private onToolOutput(item: llm.FunctionCallOutput, chatCtx: llm.ChatContext): void {
    let callId = item.callId;
    const [baseId, suffix] = splitToolCallId(callId);
    if (suffix && this.isProgressCall(baseId, chatCtx)) {
      if (item.replyRequired) this.absorbedReplies.add(callId);
      if (suffix === 'update') return;
      if (this.orphanedCalls.delete(baseId)) {
        this.surfacedCalls.delete(baseId);
        return;
      }
      if (!this.heldCalls.delete(baseId)) this.answeredCalls.add(baseId);
      this.surfacedCalls.delete(baseId);
      callId = baseId;
    } else if (!suffix && this.answeredCalls.delete(callId)) return;
    else if (!suffix && this.orphanedCalls.has(callId)) {
      if (!this.isFlagged(callId, chatCtx)) {
        this.orphanedCalls.delete(callId);
        this.surfacedCalls.delete(callId);
      }
      return;
    } else if (!suffix && this.isPending(callId) && this.isFlagged(callId, chatCtx)) {
      this.heldCalls.add(callId);
      this.surfacedCalls.delete(callId);
      return;
    } else this.surfacedCalls.delete(callId);
    if (this.clientDelegations.delete(callId)) {
      this.checkItemLength('delegate result', item.output);
      this.send(proto.buildDelegationOutput(callId, item.output));
      if (item.replyRequired) this.send(proto.buildResponseCreate());
      return;
    }
    const delegationId = this.callDelegation.get(callId);
    if (!delegationId) return;
    this.callDelegation.delete(callId);
    const delegation = this.delegations.get(delegationId);
    if (!delegation) return;
    delegation.outputs.set(callId, item.output);
    this.stepDelegation(delegationId);
  }

  private isPending(callId: string): boolean {
    return this.clientDelegations.has(callId) || this.callDelegation.has(callId);
  }

  private isFlagged(callId: string, chatCtx: llm.ChatContext): boolean {
    const contextCall = [...chatCtx.items]
      .reverse()
      .find((item) => item.type === 'function_call' && item.callId === callId);
    return [this.surfacedCalls.get(callId), contextCall].some(
      (call) => call?.type === 'function_call' && !!call.extra[NON_BLOCKING_KEY],
    );
  }

  private isProgressCall(callId: string, chatCtx: llm.ChatContext): boolean {
    return (
      this.heldCalls.has(callId) ||
      this.orphanedCalls.has(callId) ||
      (this.isPending(callId) && this.isFlagged(callId, chatCtx))
    );
  }

  private trackDelegation(delegationId: string): DelegationState {
    let delegation = this.delegations.get(delegationId);
    if (!delegation) {
      delegation = {
        toolsDisabled: this.responseActive && this.responseToolsDisabled,
        calls: [],
        outputs: new Map(),
        stepDone: false,
      };
      this.delegations.set(delegationId, delegation);
    }
    return delegation;
  }

  private stepDelegation(delegationId: string): void {
    const delegation = this.delegations.get(delegationId);
    if (!delegation?.stepDone || delegation.calls.some((id) => !delegation.outputs.has(id))) {
      return;
    }
    for (const callId of delegation.calls) {
      this.send(proto.buildDelegationToolOutput(callId, delegation.outputs.get(callId)!));
    }
    delegation.calls = [];
    delegation.outputs.clear();
    delegation.stepDone = false;
    this.send(proto.buildDelegationResponseCreate());
    this.delegationStepAt.set(delegationId, Date.now());
  }

  private endDelegation(delegationId: string): void {
    this.delegationStepAt.delete(delegationId);
    const delegation = this.delegations.get(delegationId);
    this.delegations.delete(delegationId);
    if (!delegation) return;
    for (const callId of delegation.calls.filter((id) => !delegation.outputs.has(id))) {
      this.callDelegation.delete(callId);
      if (this.answeredCalls.has(callId)) continue;
      this.heldCalls.delete(callId);
      this.orphanedCalls.add(callId);
    }
  }

  private reportDelegationUsage(
    event: Extract<proto.ServerEvent, { kind: 'delegationDone' }>,
  ): void {
    const started = this.delegationStepAt.get(event.delegationId);
    this.delegationStepAt.delete(event.delegationId);
    const usage = event.usage;
    if (!usage || !(usage.inputTokens || usage.outputTokens || usage.totalTokens)) return;
    const now = Date.now();
    const durationMs = started === undefined ? 0 : now - started;
    const metrics: LLMMetrics = {
      type: 'llm_metrics',
      label: this.modelClient.label(),
      requestId: event.delegationId,
      timestamp: started ?? now,
      durationMs,
      ttftMs: -1,
      cancelled: event.status === 'cancelled',
      completionTokens: usage.outputTokens,
      promptTokens: usage.inputTokens,
      promptCachedTokens: usage.cachedTokens,
      cacheCreationTokens: usage.cacheWriteTokens,
      reasoningTokens: usage.reasoningTokens,
      totalTokens: usage.totalTokens || usage.inputTokens + usage.outputTokens,
      tokensPerSecond: durationMs > 0 ? usage.outputTokens / (durationMs / 1000) : 0,
      metadata: {
        modelName: this.responsesModel ?? 'unknown',
        modelProvider: this.modelClient.provider,
      },
    };
    this.emit('metrics_collected', metrics);
  }

  private pumpReplies(): void {
    if (
      !this.connected ||
      this.responseActive ||
      this.replyInflight ||
      this.commitPending ||
      this.speechWait ||
      this.reconfigure ||
      this.reconfigureDeferred
    )
      return;
    while (this.replyQueue.length) {
      const request = this.replyQueue.shift()!;
      if (request.settled) continue;
      const instruction = request.instructions ?? proto.replyNudge(this.lastItemRole);
      if (instruction) {
        this.checkItemLength('reply instruction', instruction);
        this.send(proto.buildDeveloperInstruction(instruction));
        this.lastItemRole = 'developer';
      }
      const event = proto.buildResponseCreate();
      request.eventId = event.event_id;
      this.send(event);
      this.replyInflight = request;
      request.timer = setTimeout(() => {
        if (this.replyInflight === request) this.replyInflight = undefined;
        this.rejectRequest(request, 'generateReply timed out');
        this.pumpReplies();
      }, REPLY_TIMEOUT_MS);
      return;
    }
  }

  private rejectRequest(request: ReplyRequest, message: string): void {
    if (request.settled) return;
    request.settled = true;
    if (request.abort) request.signal?.removeEventListener('abort', request.abort);
    request.reject(new llm.RealtimeError(message));
  }

  private failReplies(message: string): void {
    const requests = [...this.replyQueue];
    if (this.replyInflight) requests.push(this.replyInflight);
    this.replyQueue = [];
    this.replyInflight = undefined;
    for (const request of requests) {
      clearTimeout(request.timer);
      this.rejectRequest(request, message);
    }
  }

  private cancelResponse(): void {
    if (!this.responseActive || this.cancelling) return;
    this.cancelling = true;
    const event = proto.buildResponseCancel(this.responseId);
    this.cancelEventIds.push(event.event_id);
    this.cancelEventIds = this.cancelEventIds.slice(-16);
    this.send(event);
  }

  private sendCommit(): void {
    this.skipNextBareReply = false;
    this.speechSinceCommit = false;
    this.send(proto.buildCommit());
    this.lastItemRole = 'user';
    this.commitPending = true;
    clearTimeout(this.commitTimer);
    this.commitTimer = setTimeout(() => this.onCommitSettled(), COMMIT_SETTLE_TIMEOUT_MS);
  }

  private onCommitSettled(): void {
    clearTimeout(this.commitTimer);
    this.commitTimer = undefined;
    if (this.commitPending) {
      this.commitPending = false;
      this.pumpReplies();
    }
  }

  private onSpeechWaitExpired(): void {
    this.speechWait = undefined;
    let answered = false;
    for (const request of [...this.replyQueue]) {
      if (!request.instructions && !request.settled) {
        this.replyQueue.splice(this.replyQueue.indexOf(request), 1);
        request.settled = true;
        if (request.abort) request.signal?.removeEventListener('abort', request.abort);
        request.resolve(emptyGeneration());
        answered = true;
      }
    }
    this.skipNextBareReply = !answered;
    this.pumpReplies();
  }

  private pendingTypedTurn(): string | undefined {
    for (let i = this._chatCtx.items.length - 1; i >= 0; i--) {
      const item = this._chatCtx.items[i]!;
      if (
        item.type === 'message' &&
        (item.role === 'user' || item.role === 'assistant') &&
        item.textContent
      )
        return this.typedTurns.has(item.id) ? item.id : undefined;
    }
    return undefined;
  }

  private send(event: proto.ClientEvent): void {
    if (this.closing) return;
    this.outbound.push(event);
    this.outboundWake?.();
    this.outboundWake = undefined;
  }

  private dropQueuedEvents(): void {
    const audio = this.outbound.filter((event) => event.type === 'input_audio_buffer.append');
    this.outbound.splice(0, this.outbound.length, ...audio);
  }

  private *resample(frame: AudioFrame): Generator<AudioFrame> {
    if (frame.channels !== proto.NUM_CHANNELS) {
      const mono = new Int16Array(frame.samplesPerChannel);
      for (let i = 0; i < mono.length; i++) {
        let sum = 0;
        for (let channel = 0; channel < frame.channels; channel++) {
          sum += frame.data[i * frame.channels + channel]!;
        }
        mono[i] = Math.trunc(sum / frame.channels);
      }
      frame = new AudioFrame(mono, frame.sampleRate, 1, mono.length);
    }
    if (this.inputRate !== frame.sampleRate) {
      this.inputResampler?.close();
      this.inputResampler =
        frame.sampleRate === proto.SAMPLE_RATE
          ? undefined
          : new AudioResampler(frame.sampleRate, proto.SAMPLE_RATE, 1);
      this.inputRate = frame.sampleRate;
    }
    if (this.inputResampler) yield* this.inputResampler.push(frame);
    else yield frame;
  }

  private emitError(error: Error, recoverable: boolean): void {
    this.emit('error', {
      type: 'realtime_model_error',
      timestamp: Date.now(),
      label: this.modelClient.label(),
      error,
      recoverable,
    } as llm.RealtimeModelError);
  }

  private warnOnce(key: string, message: string): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.logger.warn(message);
  }

  private checkItemLength(kind: string, text: string): void {
    const tokens = proto.estimateTokens(text);
    if (tokens > proto.MAX_ITEM_TOKENS) {
      this.logger.warn(
        { kind, tokens, limit: proto.MAX_ITEM_TOKENS },
        'cutting a long item for Muse Realtime Voice',
      );
    }
  }
}

function resolveAccessToken(apiKey?: string, accessToken?: string): string {
  if (accessToken !== undefined) {
    if (!accessToken.trim()) throw new Error('accessToken must be non-empty');
    return accessToken;
  }
  const resolved =
    apiKey !== undefined
      ? apiKey.trim()
      : process.env.MODEL_API_KEY?.trim() || process.env.META_API_KEY?.trim() || '';
  if (!resolved) {
    throw new Error(
      'Meta Model API key is required. Pass apiKey or set MODEL_API_KEY or META_API_KEY',
    );
  }
  const match = /^bearer(?:\s+(.*))?$/i.exec(resolved);
  if (match) {
    const token = match[1]?.trim();
    if (!token) throw new Error('Meta Model API key must include a token after Bearer');
    return token;
  }
  return resolved;
}

function validateUrl(value: string): void {
  const message =
    'url must be an absolute wss:// URL without credentials or a fragment ' +
    '(ws:// is accepted for localhost only)';
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(message);
  }
  if (
    !url.hostname ||
    url.username ||
    url.password ||
    url.hash ||
    (url.protocol !== 'wss:' && !(url.protocol === 'ws:' && LOCAL_HOSTS.has(url.hostname)))
  ) {
    throw new Error(message);
  }
}

function languageName(language: string): string {
  const value = language.trim();
  if (!value) throw new Error('language must be non-empty');
  const normalized = normalizeLanguage(value);
  const known = toLanguageName(normalized);
  if (!known) return normalized;
  const display = known.charAt(0).toUpperCase() + known.slice(1);
  return normalized.includes('-') ? `${display} (${normalized})` : display;
}

function withQuery(value: string, key: string, replacement: string): string {
  const url = new URL(value);
  url.searchParams.set(key, replacement);
  return url.toString();
}

function withVoiceHint(message: string, voice?: string): string {
  if (!voice || message.includes(voice)) return message;
  return (
    `${message} (if Muse Realtime Voice doesn't offer voice '${voice}', the server refuses ` +
    'the session; check the name)'
  );
}

function handshakeError(event: proto.ServerEvent, voice?: string): APIError {
  if (event.kind === 'error') {
    const detail = event.param ? `${event.param}: ${event.message}` : event.message;
    const message = withDetail(`Muse Realtime Voice rejected the session (${event.type})`, detail);
    return new APIConnectionError({
      message: event.param ? message : withVoiceHint(message, voice),
      options: { retryable: event.type === 'server_error' },
    });
  }
  return new APIStatusError({
    message: 'Muse Realtime Voice closed the connection during the handshake',
    options: { statusCode: -1, retryable: false },
  });
}

function withDetail(message: string, detail?: string): string {
  return detail ? `${message}: ${detail}` : message;
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  expired: () => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          expired();
          const error = new Error('timed out');
          error.name = 'TimeoutError';
          reject(error);
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function sendWebSocket(socket: WebSocket, data: string): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.send(data, (error?: Error) => (error ? reject(error) : resolve()));
  });
}

function asBytes(data: Int16Array): Uint8Array {
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

function splitToolCallId(callId: string): [string, 'final' | 'update' | undefined] {
  if (callId.endsWith('_final')) return [callId.slice(0, -'_final'.length), 'final'];
  const match = /^(.*)_update_\d+$/.exec(callId);
  return match?.[1] ? [match[1], 'update'] : [callId, undefined];
}

function emptyGeneration(): llm.GenerationCreatedEvent {
  return {
    messageStream: new ReadableStream({ start: (controller) => controller.close() }),
    functionStream: new ReadableStream({ start: (controller) => controller.close() }),
    userInitiated: true,
  };
}

function zeroUsage(): proto.Usage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cachedTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
  };
}

function abortError(): Error {
  const error = new Error('aborted');
  error.name = 'AbortError';
  return error;
}
