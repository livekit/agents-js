// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { AudioFrame, AudioResampler } from '@livekit/rtc-node';
import { ReadableStream, type ReadableStreamDefaultController } from 'node:stream/web';
import { setTimeout as delay } from 'node:timers/promises';
import type OpenAI from 'openai';
import WebSocket from 'ws';
import { APIConnectionError, APIError, APITimeoutError } from '../../_exceptions.js';
import { AudioByteStream } from '../../audio.js';
import { log } from '../../log.js';
import type * as metrics from '../../metrics/index.js';
import { ATTR_LK_ERROR } from '../../telemetry/trace_types.js';
import {
  type APIConnectOptions,
  DEFAULT_API_CONNECT_OPTIONS,
  intervalForRetry,
} from '../../types.js';
import { Future, shortuuid } from '../../utils.js';
import { _DelegatedResponse } from '../delegation.js';
import * as llm from '../index.js';
import type {
  ClientEvent,
  DecisionEventEnvelope,
  Delegation,
  DelegationTarget,
  ErrorBody,
  InputItem,
  InputRole,
  ResponsesConfig,
  ResponsesEvent,
  ServerEvent,
  DecisionsTrigger as WireDecisionsTrigger,
} from './gpt_live_types.js';

export type { DecisionEventEnvelope } from './gpt_live_types.js';

const SAMPLE_RATE = 24000;
const MIN_SILENCE_DURATION = 800;
const DEFAULT_MODEL = 'gpt-live-1';
const DEFAULT_BACKEND_MODEL = 'gpt-5.6-luna';
const SPEAK_NOW = 'Do not wait for the caller to speak first. After that, pause and listen.';
const ASK_INSTRUCTED = `Immediately follow the instruction below. ${SPEAK_NOW}`;
const ASK_TYPED = `Reply to the caller now, don't repeat what they said. ${SPEAK_NOW}`;
const ASK_BARE = `Reply to the caller now. ${SPEAK_NOW}`;
const SESSION_CLOSE_TIMEOUT = 5000;
const FATAL_ERROR_CODES = new Set([
  'insufficient_quota',
  'invalid_api_key',
  'account_deactivated',
  'billing_hard_limit_reached',
  'forbidden',
]);

/** Settings for the backend Responses model. Unset fields use the service defaults.
 * @public
 */
export interface ResponsesDelegationOptions {
  /** Defaults to gpt-5.6-luna. */
  model?: string;
  /** Backend instructions, separate from the voice persona. */
  instructions?: string;
  /** Restrict backend tool selection. Null restores automatic selection. */
  toolChoice?: llm.ToolChoice | null;
  /** Allow the backend to request multiple tools in one response. */
  parallelToolCalls?: boolean;
  /** Reasoning effort for the backend model. */
  reasoning?: ResponsesConfig['reasoning'];
  /** Text format and verbosity for backend responses. */
  text?: ResponsesConfig['text'];
  /** Processing tier for backend responses. */
  serviceTier?: ResponsesConfig['service_tier'];
  /** Maximum tokens per backend response; the service requires at least 16. */
  maxOutputTokens?: number;
}

/** Decisions model and question definitions, using the upstream Decisions schema.
 * @public
 */
export interface DecisionsOptions {
  model?: string;
  questions?: Record<string, unknown>[];
}

/** Evaluate questions when a transcript event occurs.
 * @public
 */
export interface DecisionsTrigger {
  type: 'decisions';
  eventType: string;
  decisions: DecisionsOptions;
}

/** Work handed to the application under client delegation.
 * @public
 */
export interface GPTLiveDelegation {
  /** Answer with GPTLiveSession.appendCommentary. Valid only on the connection that created it. */
  id: string;
  /** The caller's current turn, which may not yet be in the agent's chat context. */
  pendingTranscript: string;
}

/** Suggested GPT-Live voice names. Other supported names also pass through to the API. @public */
export type GPTLiveVoices = 'beacon' | 'cedar' | 'cinder' | 'marin' | 'stone' | 'vesper';

/** Options for the OpenAI GPT-Live full-duplex voice model.
 * @public
 */
export interface GPTLiveModelOptions {
  /** Voice model identifier. Defaults to gpt-live-1. */
  model?: string;
  /**
   * A named voice (marin by default), or an authorized custom voice object. Fixed at startup.
   * Names pass through unchanged.
   */
  voice?: GPTLiveVoices | (string & NonNullable<unknown>) | Record<string, unknown>;
  /** Fixed at startup. Client and Decisions delegation require an agent with no tools. */
  delegation?: DelegationTarget;
  /** Backend configuration when delegation is responses (the default). */
  responsesOptions?: ResponsesDelegationOptions;
  /** Model and questions when delegation is decisions. */
  decisionsOptions?: DecisionsOptions;
  /** Decisions configurations evaluated on transcript events, in any mode. */
  triggers?: DecisionsTrigger[];
  /**
   * Resend results the caller did not hear as commentary. Off by default.
   */
  resendUnheardResults?: boolean;
  /** Falls back to OPENAI_API_KEY. */
  apiKey?: string;
  /** Falls back to OPENAI_BASE_URL, then https://api.openai.com/v1. */
  baseURL?: string;
  /** Recycle the connection after this many milliseconds. Null (the default) disables the timer. */
  maxSessionDuration?: number | null;
  /** Connection/startup timeout and retry limits. Defaults to DEFAULT_API_CONNECT_OPTIONS. */
  connOptions?: APIConnectOptions;
}

type LiveOptions = Required<GPTLiveModelOptions>;

/** OpenAI GPT-Live full-duplex voice model, ready to pass to AgentSession.
 * @public
 */
export class GPTLiveModel extends llm.DuplexModel {
  /** @internal */
  readonly _opts: Required<GPTLiveModelOptions>;

  /** Configure a voice model. Throws when no OpenAI API key is available. */
  constructor(options: GPTLiveModelOptions = {}) {
    super({
      userTranscription: true,
      autoToolReplyGeneration: true,
      midSessionChatCtxUpdate: false,
      midSessionInstructionsUpdate: false,
      midSessionToolsUpdate: (options.delegation ?? 'responses') === 'responses',
    });
    const apiKey = options.apiKey ?? process.env.OPENAI_API_KEY;
    if (!apiKey) {
      throw new Error('OpenAI API key is required: pass apiKey or set OPENAI_API_KEY');
    }
    const delegation = options.delegation ?? 'responses';
    if (delegation === 'decisions' && !options.decisionsOptions?.model)
      throw new Error('decisions delegation requires decisionsOptions.model');
    if (options.decisionsOptions !== undefined && delegation !== 'decisions')
      throw new Error("decisionsOptions requires delegation='decisions'; use triggers otherwise");
    if (options.responsesOptions !== undefined && delegation !== 'responses')
      throw new Error("responsesOptions requires delegation='responses'");
    this._opts = {
      model: options.model ?? DEFAULT_MODEL,
      voice: options.voice ?? 'marin',
      delegation,
      responsesOptions: { ...options.responsesOptions },
      decisionsOptions: { ...options.decisionsOptions },
      triggers:
        options.triggers?.map((trigger) => ({
          ...trigger,
          decisions: { ...trigger.decisions },
        })) ?? [],
      resendUnheardResults: options.resendUnheardResults ?? false,
      apiKey,
      baseURL: options.baseURL ?? process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1',
      maxSessionDuration: options.maxSessionDuration ?? null,
      connOptions: { ...(options.connOptions ?? DEFAULT_API_CONNECT_OPTIONS) },
    };
  }

  /** Voice model identifier used for sessions and metrics. */
  get model(): string {
    return this._opts.model;
  }
  /** Host of the configured API endpoint. */
  get provider(): string {
    return new URL(this._opts.baseURL).host;
  }

  /** Keep output active through short pauses in speech. */
  audioGate(): llm.AudioGate {
    return new llm.FixedGate(0.0006, { minSilenceDuration: MIN_SILENCE_DURATION });
  }

  /** Create a connection that starts after the framework configures the session. */
  session(): GPTLiveSession {
    return new GPTLiveSession(this);
  }

  /**
   * Backend tool config for a provider tool, or undefined to leave it out. Core knows no
   * provider tools; the OpenAI plugin's GPTLiveModel converts its own.
   * @internal
   */
  _providerToolConfig(_tool: llm.ProviderTool): OpenAI.Responses.Tool | undefined {
    return undefined;
  }
  /** The model owns no shared resources. Close each session to release its connection. */
  async close(): Promise<void> {}
}

type Role = 'user' | 'assistant';
interface Speech {
  messageId: string;
  text: string;
  endMs?: number;
  startedAt: number;
  quietMs: number;
}

/**
 * GPT-Live WebSocket session, accessible through Agent.duplexSession.
 * Also emits openai_server_event_received, openai_client_event_queued, delegation_created and
 * decision_event.
 * Append methods queue context without waiting for acknowledgment. The appended events arrive
 * at the estimated context-injection end and do not indicate speech completion.
 * @public
 */
export class GPTLiveSession extends llm.DuplexSession<{
  openai_server_event_received: (event: ServerEvent) => void;
  openai_client_event_queued: (event: ClientEvent | Record<string, unknown>) => void;
  delegation_created: (event: GPTLiveDelegation) => void;
  decision_event: (event: DecisionEventEnvelope) => void;
}> {
  private readonly opts: LiveOptions;
  private readonly liveModel: GPTLiveModel;
  private readonly logger = log();
  private readonly debug = Number(process.env.LK_OPENAI_DEBUG ?? 0) !== 0;
  private readonly history = llm.ChatContext.empty();
  private readonly speech = new Map<Role, Speech>();
  // delegation id -> call ids of its response that has not completed yet; on completion the
  // call ids move to the open set, and stay there until each output is sent to the backend.
  // backendResponsePending is set once an output is sent and cleared by the response.create
  private readonly backendRunningResponses = new Map<string | null, Set<string>>();
  private readonly backendResponses = new Map<string | null, _DelegatedResponse>();
  private readonly backendOpenCalls = new Set<string>();
  private backendResponsePending = false;
  private backendContinuationRequestId?: string;
  private readonly delegationIds = new Set<string>();
  private readonly bstream = new AudioByteStream(SAMPLE_RATE, 1, SAMPLE_RATE / 10);
  private inputResampler?: AudioResampler;
  private inputRate?: number;
  private _tools = llm.ToolContext.empty();
  private instructions?: string;
  private askedItemId?: string;
  private _sessionId?: string;
  private usageSeconds = 0;
  private sessionStartSent = false;
  private sessionStarted = false;
  // The mute state requested by the app, re-applied to each session a reconnect opens.
  private inputMuted = false;
  private closing = false;
  private audioClosed = false;
  private queued: {
    event: ClientEvent | Record<string, unknown>;
    replayOnReconnect: boolean;
    context?: string;
  }[] = [];
  private ws?: WebSocket;
  private connectionDone?: Future<Error | undefined>;
  private connectionDraining = false;
  private requestConnectionClose?: () => void;
  private readonly shutdown = new AbortController();
  private readonly mainTask: Promise<void>;
  private audioController!: ReadableStreamDefaultController<llm.DuplexAudioFrame>;
  private readonly output = new ReadableStream<llm.DuplexAudioFrame>({
    start: (controller) => {
      this.audioController = controller;
    },
    cancel: () => {
      this.audioClosed = true;
    },
  });

  /** Create a session using a copy of the model configuration. */
  constructor(model: GPTLiveModel) {
    super(model);
    this.liveModel = model;
    this.opts = {
      ...model._opts,
      responsesOptions: { ...model._opts.responsesOptions },
      decisionsOptions: { ...model._opts.decisionsOptions },
      triggers: model._opts.triggers.map((trigger) => ({
        ...trigger,
        decisions: { ...trigger.decisions },
      })),
    };
    // Let the adapter attach error/metrics listeners before starting the connection.
    this.mainTask = Promise.resolve()
      .then(() => this.main())
      .catch((error) => {
        this.logger.error({ [ATTR_LK_ERROR]: error }, 'GPT-Live session failed');
      });
  }

  /** Provider session identifier. Changes when a replacement connection starts. */
  get sessionId(): string | undefined {
    return this._sessionId;
  }
  /** Mono 24 kHz PCM output, retained across reconnects and closed on shutdown. */
  get audioStream(): ReadableStream<llm.DuplexAudioFrame> {
    return this.output;
  }
  /** Copy of the tools available to the backend Responses model. */
  get tools(): llm.ToolContext {
    return this._tools.copy();
  }

  /** Queue a wire event. Commands wait for session.started before being sent. */
  sendEvent(event: ClientEvent | Record<string, unknown>): void {
    this.queueEvent(event, true);
  }

  private queueEvent(
    event: ClientEvent | Record<string, unknown>,
    replayOnReconnect: boolean,
    context?: string,
  ): void {
    if (this.closing) return;
    this.queued.push({ event, replayOnReconnect, context });
    this.flushQueued();
  }

  private flushQueued(): void {
    if (this.connectionDraining || !this.sessionStarted || this.ws?.readyState !== WebSocket.OPEN)
      return;
    while (this.queued.length) {
      const { event, context } = this.queued.shift()!;
      if (context !== undefined)
        this.history.insert(new llm.ChatMessage({ role: 'developer', content: [context] }));
      this.wsSend(this.ws, event);
    }
  }

  private wsSend(ws: WebSocket, event: ClientEvent | Record<string, unknown>): void {
    this.emit('openai_client_event_queued', event);
    if (this.debug && event.type !== 'session.input_audio.append')
      this.logger.debug({ 'lk.pii.event': event }, 'GPT-Live client event');
    const done = this.connectionDone;
    try {
      ws.send(JSON.stringify(event), (error) => {
        if (error) done?.resolve(new APIConnectionError({ message: 'GPT-Live send failed' }));
      });
    } catch {
      done?.resolve(new APIConnectionError({ message: 'GPT-Live send failed' }));
    }
  }

  private buildDelegation(): Delegation {
    if (this.opts.delegation === 'client') return { type: 'client' };
    if (this.opts.delegation === 'decisions')
      return { type: 'decisions', decisions: this.opts.decisionsOptions };
    const opts = this.opts.responsesOptions;
    const tools = this.buildTools();
    return {
      type: 'responses',
      responses: {
        model: opts.model ?? DEFAULT_BACKEND_MODEL,
        instructions: opts.instructions,
        tools: tools.length ? tools : undefined,
        tool_choice: opts.toolChoice !== undefined ? toToolChoice(opts.toolChoice) : undefined,
        parallel_tool_calls: opts.parallelToolCalls,
        reasoning: opts.reasoning,
        text: opts.text,
        service_tier: opts.serviceTier,
        max_output_tokens: opts.maxOutputTokens,
      },
    };
  }

  private buildTools(): NonNullable<ResponsesConfig['tools']> {
    return this._tools.flatten().flatMap((tool) => {
      const converted = llm.isFunctionTool(tool)
        ? toFunctionTool(tool)
        : llm.isProviderTool(tool)
          ? this.liveModel._providerToolConfig(tool)
          : undefined;
      if (converted) return [converted];
      this.logger.debug({ 'lk.pii.tool': tool.id }, 'GPT-Live delegation ignores unsupported tool');
      return [];
    });
  }

  private sessionStartEvent(): ClientEvent {
    const items = this.history.items.flatMap((item): InputItem[] => {
      const rendered = renderItem(item);
      if (!rendered) return [];
      const [role, text] = rendered;
      return [
        {
          type: 'message',
          role,
          content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }],
        },
      ];
    });
    if (items.length > 128) {
      this.logger.warn(
        { dropped: items.length - 128, kept: 128 },
        'GPT-Live startup history exceeds the message limit; dropping the oldest',
      );
    }
    return {
      type: 'session.start',
      event_id: shortuuid('session_start_'),
      session: {
        model: this.opts.model,
        instructions: this.instructions,
        input: items.length ? items.slice(-128) : undefined,
        audio: {
          format: { type: 'audio/pcm', rate: SAMPLE_RATE },
          output: { voice: this.opts.voice },
        },
        delegation: this.buildDelegation(),
        triggers: this.opts.triggers.length
          ? this.opts.triggers.map(
              (trigger): WireDecisionsTrigger => ({
                type: trigger.type,
                event_type: trigger.eventType,
                decisions: trigger.decisions,
              }),
            )
          : undefined,
      },
    };
  }

  private sendDelegationUpdate(responses: ResponsesConfig): void {
    if (this.opts.delegation !== 'responses' || !this.sessionStartSent) return;
    this.queueEvent(
      {
        type: 'session.update',
        event_id: shortuuid('delegation_update_'),
        session: { delegation: { type: 'responses', responses } },
      } satisfies ClientEvent,
      false,
    );
  }

  private async main(): Promise<void> {
    let retries = 0;
    let reconnecting = false;
    try {
      while (!this.closing) {
        try {
          await this.runConnection(
            () => {
              if (reconnecting) {
                // History and delegation settings are rebuilt in session.start.
                this.queued = this.queued.filter((command) => command.replayOnReconnect);
                this.resetInputAudio();
                this.endSpeech('user');
                this.speech.clear();
                this.endAllBackendResponses('session_reconnected');
                this.backendRunningResponses.clear();
                this.backendOpenCalls.clear();
                this.backendResponsePending = false;
                this.backendContinuationRequestId = undefined;
                this.delegationIds.clear();
                this.usageSeconds = 0;
                this._sessionId = undefined;
              }
            },
            () => {
              retries = 0;
              if (reconnecting) this.emit('session_reconnected', {});
            },
          );
        } catch (error) {
          if (this.closing) break;
          const err =
            error instanceof APIError
              ? error
              : new APIConnectionError({
                  message: 'GPT-Live session failed',
                  options: { retryable: false },
                });
          const recoverable = err.retryable && retries < this.opts.connOptions.maxRetry;
          this.emitError(err, recoverable);
          if (!recoverable) throw err;
          await delay(intervalForRetry(this.opts.connOptions, retries++), undefined, {
            signal: this.shutdown.signal,
          }).catch((error) => {
            if (!this.closing) throw error;
          });
        } finally {
          this.sessionStartSent = false;
          this.sessionStarted = false;
        }
        reconnecting = true;
      }
    } finally {
      this.endSpeech('user');
      this.delegationIds.clear();
      this.resetInputAudio();
      if (!this.audioClosed) {
        this.audioClosed = true;
        this.audioController.close();
      }
    }
  }

  /** The sessions endpoint under baseURL and the handshake headers, built per connection. */
  protected async createWsUrlAndHeaders(): Promise<{ url: URL; headers: Record<string, string> }> {
    const url = new URL(this.opts.baseURL);
    url.protocol =
      url.protocol === 'https:' ? 'wss:' : url.protocol === 'http:' ? 'ws:' : url.protocol;
    url.pathname = url.pathname.replace(/\/$/, '');
    if (!url.pathname.endsWith('/live/sessions')) url.pathname += '/live/sessions';
    url.search = '';
    url.hash = '';
    return {
      url,
      headers: { 'User-Agent': 'LiveKit Agents', Authorization: `Bearer ${this.opts.apiKey}` },
    };
  }

  /** Whether an error event ends the session instead of being reported and survived. */
  protected isFatalError(error: ErrorBody): boolean {
    return FATAL_ERROR_CODES.has(error.code || error.type || '');
  }

  private async runConnection(onOpen: () => void, onStarted: () => void): Promise<void> {
    const { url, headers } = await this.createWsUrlAndHeaders();
    if (this.closing) return;
    const done = new Future<Error | undefined>();
    this.connectionDone = done;
    const startTime = performance.now();
    const ws = new WebSocket(url, {
      headers,
      handshakeTimeout: this.opts.connOptions.timeoutMs,
    });
    this.ws = ws;
    let recycleTimer: ReturnType<typeof setTimeout> | undefined;
    let startupTimer: ReturnType<typeof setTimeout> | undefined;
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    const requestClose = () => {
      if (this.connectionDraining || done.done) return;
      this.connectionDraining = true;
      if (this.sessionStarted && ws.readyState === WebSocket.OPEN) {
        closeTimer = setTimeout(() => done.resolve(undefined), SESSION_CLOSE_TIMEOUT);
        this.wsSend(ws, { type: 'session.close' } satisfies ClientEvent);
      } else {
        done.resolve(undefined);
      }
    };
    this.requestConnectionClose = requestClose;
    const closed = new Future();
    ws.once('close', () => closed.resolve());
    ws.on('open', () => {
      this._reportConnectionAcquired(performance.now() - startTime);
      onOpen();
      void Promise.race([this._configured.wait(), done.await])
        .then(() => {
          if (this.closing || done.done) return;
          this.sessionStartSent = true;
          startupTimer = setTimeout(
            () =>
              done.resolve(new APITimeoutError({ message: 'GPT-Live session start timed out' })),
            this.opts.connOptions.timeoutMs,
          );
          this.wsSend(ws, this.sessionStartEvent());
        })
        .catch((error: Error) => done.resolve(error));
    });
    ws.on('error', () =>
      done.resolve(new APIConnectionError({ message: 'GPT-Live connection failed' })),
    );
    ws.on('close', () =>
      done.resolve(
        this.closing || this.connectionDraining
          ? undefined
          : new APIConnectionError({ message: 'OpenAI Live API connection closed unexpectedly' }),
      ),
    );
    ws.on('message', (data, isBinary) => {
      if (isBinary || done.done) return;
      try {
        const event = JSON.parse(data.toString()) as ServerEvent;
        if (event.type === 'session.delegation.created' && event.delegation?.id)
          this.delegationIds.add(event.delegation.id);
        this.emit('openai_server_event_received', event);
        if (this.debug && event.type !== 'session.output_audio.delta')
          this.logger.debug({ 'lk.pii.event': event }, 'GPT-Live server event');
        if (
          this.closing &&
          event.type !== 'session.usage.updated' &&
          event.type !== 'session.closed' &&
          event.type !== 'decision.event'
        )
          return;
        const started = event.type === 'session.started' && !this.sessionStarted;
        this.handleEvent(event);
        if (started) {
          clearTimeout(startupTimer);
          onStarted();
          if (this.opts.maxSessionDuration !== null) {
            recycleTimer = setTimeout(requestClose, this.opts.maxSessionDuration);
          }
        }
      } catch (error) {
        if (error instanceof APIError && !error.retryable) done.resolve(error);
        else this.logger.error({ [ATTR_LK_ERROR]: error }, 'failed to handle GPT-Live event');
      }
    });
    try {
      const error = await done.await;
      if (error) throw error;
    } finally {
      this.sessionStartSent = false;
      this.sessionStarted = false;
      clearTimeout(recycleTimer);
      clearTimeout(startupTimer);
      clearTimeout(closeTimer);
      this.connectionDraining = false;
      this.requestConnectionClose = undefined;
      this.ws = undefined;
      this.connectionDone = undefined;
      ws.terminate();
      await closed.await;
    }
  }

  private handleEvent(event: ServerEvent): void {
    switch (event.type) {
      case 'session.started':
        this._sessionId = event.session?.id ?? this._sessionId;
        this.sessionStarted = true;
        // A new session starts unmuted, so restore the requested state before queued input.
        if (this.inputMuted)
          this.wsSend(this.ws!, {
            type: 'session.input_audio.mute',
            event_id: shortuuid('mute_'),
          } satisfies ClientEvent);
        this.flushQueued();
        break;
      case 'session.output_audio.delta': {
        const data = Buffer.from(event.delta ?? '', 'base64');
        if (!data.length || this.audioClosed) break;
        const samples = new Int16Array(data.length / 2);
        for (let i = 0; i < samples.length; i++) samples[i] = data.readInt16LE(i * 2);
        this.audioController.enqueue({
          frame: new AudioFrame(samples, SAMPLE_RATE, 1, samples.length),
        });
        break;
      }
      case 'session.input_transcript.delta':
      case 'session.output_transcript.delta':
        this.handleTranscript(
          event.type === 'session.input_transcript.delta' ? 'user' : 'assistant',
          event,
        );
        break;
      case 'session.delegation.created': {
        const delegation = event.delegation;
        if (!delegation?.id)
          this.logger.warn('GPT-Live delegation has no id; nothing can answer it');
        else if (delegation.target === 'client')
          this.emit('delegation_created', {
            id: delegation.id,
            pendingTranscript: this.speech.get('user')?.text ?? '',
          } satisfies GPTLiveDelegation);
        break;
      }
      case 'response.event':
        this.handleResponseEvent(event.delegation_id ?? null, event.event ?? { type: '' });
        break;
      case 'decision.event':
        this.emit('decision_event', event);
        break;
      case 'session.usage.updated':
      case 'session.closed':
        if (event.type === 'session.closed')
          this.logger.debug(
            { reason: event.reason ?? null, sessionId: this._sessionId },
            'GPT-Live session closed',
          );
        if (event.context_window?.usage_ratio != null)
          this.logger.debug(
            { usageRatio: event.context_window.usage_ratio },
            'GPT-Live context window utilization',
          );
        this.handleUsage(event.usage?.seconds);
        if (event.type === 'session.closed') this.connectionDone?.resolve(undefined);
        break;
      case 'error': {
        const error = event.error ?? {};
        if (error.client_event_id === this.backendContinuationRequestId) {
          this.backendContinuationRequestId = undefined;
        }
        const recoverable = !this.isFatalError(error);
        this.logger.error({ [ATTR_LK_ERROR]: error }, 'GPT-Live returned an error');
        const apiError = new APIError('GPT-Live returned an error', {
          retryable: recoverable,
        });
        if (!recoverable) throw apiError;
        this.emitError(apiError, true);
        break;
      }
      default:
        this.logger.debug({ 'lk.pii.type': event.type }, 'GPT-Live acknowledged a command');
    }
  }

  private handleTranscript(
    role: Role,
    event: { delta?: string; start_ms?: number | null; end_ms?: number | null },
  ): void {
    if (!event.delta) return;
    let speech = this.speech.get(role);
    if (
      speech?.endMs !== undefined &&
      event.start_ms != null &&
      event.start_ms - speech.endMs > MIN_SILENCE_DURATION
    ) {
      this.endSpeech(role);
      speech = undefined;
    }
    if (!speech) {
      speech = { messageId: shortuuid('speech_'), text: '', startedAt: Date.now(), quietMs: 0 };
      this.speech.set(role, speech);
      this.history.insert(
        new llm.ChatMessage({
          id: speech.messageId,
          role,
          content: [''],
          transcriptConfidence: role === 'user' ? 1 : undefined,
        }),
      );
      if (role === 'user') this.emit('input_speech_started', {});
    }
    speech.text += event.delta;
    speech.quietMs = 0;
    if (event.end_ms != null) speech.endMs = Math.max(speech.endMs ?? 0, event.end_ms);
    const message = this.history.getById(speech.messageId);
    if (message?.type === 'message') message.content[0] = speech.text;
    if (role === 'user') {
      this.emit('input_audio_transcription_completed', {
        itemId: speech.messageId,
        transcript: speech.text,
        isFinal: false,
        turnStartedAt: speech.startedAt,
      } satisfies llm.InputTranscriptionCompleted);
    } else {
      this.emit('transcript_delta', {
        text: event.delta,
        startMs: event.start_ms ?? undefined,
        endMs: event.end_ms ?? undefined,
      } satisfies llm.DuplexOutputTranscriptDelta);
    }
  }

  private endSpeech(role: Role): void {
    const speech = this.speech.get(role);
    this.speech.delete(role);
    if (!speech || role !== 'user') return;
    this.emit('input_audio_transcription_completed', {
      itemId: speech.messageId,
      transcript: speech.text,
      isFinal: true,
      turnStartedAt: speech.startedAt,
    } satisfies llm.InputTranscriptionCompleted);
    this.emit('input_speech_stopped', {
      userTranscriptionEnabled: false,
    } satisfies llm.InputSpeechStoppedEvent);
  }

  private handleResponseEvent(delegationId: string | null, event: ResponsesEvent): void {
    switch (event.type) {
      case 'response.created':
        this.backendRunningResponses.set(delegationId, new Set());
        this.backendContinuationRequestId = undefined;
        this.endBackendResponse(delegationId, { error: 'superseded' });
        this.backendResponses.set(
          delegationId,
          new _DelegatedResponse({
            delegationId,
            provider: this.liveModel.provider,
            model: this.opts.responsesOptions.model ?? DEFAULT_BACKEND_MODEL,
            instructions: this.opts.responsesOptions.instructions,
            startedAt: Date.now(),
            endedAt: 0,
          }),
        );
        break;
      case 'response.output_item.done': {
        const item = event.item;
        if (item?.type === 'message' && item.status === 'completed') {
          const response = this.backendResponses.get(delegationId);
          if (response) {
            for (const part of item.content ?? []) response.text += part.text ?? part.refusal ?? '';
          }
        }
        if (!item || item.type !== 'function_call') return;
        if (item.status !== 'completed') {
          this.logger.debug({ status: item.status }, 'GPT-Live ignoring incomplete function call');
          return;
        }
        if (!item.call_id || !item.name || item.arguments == null) {
          this.logger.warn(
            { 'lk.pii.call_id': item.call_id, 'lk.pii.name': item.name },
            'GPT-Live dropping function call with missing fields',
          );
          return;
        }
        let calls = this.backendRunningResponses.get(delegationId);
        if (!calls) {
          this.logger.warn(
            { 'lk.pii.call_id': item.call_id, 'lk.pii.delegation_id': delegationId },
            'GPT-Live function call outside a known response',
          );
          calls = this.backendOpenCalls;
        }
        if (calls.has(item.call_id)) return;
        calls.add(item.call_id);
        const call = new llm.FunctionCall({
          id: item.id ?? shortuuid('fc_'),
          callId: item.call_id,
          name: item.name,
          args: item.arguments,
        });
        this.history.insert(call);
        this.backendResponses.get(delegationId)?.functionCalls.push(call);
        this.emit('function_call', call);
        break;
      }
      case 'response.completed': {
        const metric = this.handleResponseUsage(delegationId, event.response);
        const calls = this.backendRunningResponses.get(delegationId);
        if (calls) {
          this.backendRunningResponses.delete(delegationId);
          for (const callId of calls) this.backendOpenCalls.add(callId);
        }
        this.maybeContinueResponse();
        this.endBackendResponse(delegationId, { response: event.response, metrics: metric });
        break;
      }
      case 'response.failed':
      case 'response.incomplete': {
        const metric = this.handleResponseUsage(delegationId, event.response);
        this.logger.warn(
          {
            type: event.type,
            'lk.pii.delegation_id': delegationId,
            [ATTR_LK_ERROR]: event.response?.error,
            'lk.pii.incomplete_details': event.response?.incomplete_details,
          },
          'GPT-Live backend response did not complete',
        );
        // the service discards a failed response's calls: an output for one is refused, so it
        // goes to the voice model as context instead
        this.backendRunningResponses.delete(delegationId);
        this.maybeContinueResponse();
        const error = event.response?.error ?? {};
        const incomplete = event.response?.incomplete_details ?? {};
        this.endBackendResponse(delegationId, {
          response: event.response,
          metrics: metric,
          error:
            (typeof error.code === 'string' ? error.code : undefined) ??
            (typeof incomplete.reason === 'string' ? incomplete.reason : undefined) ??
            event.type,
        });
        break;
      }
    }
  }

  private handleResponseUsage(
    delegationId: string | null,
    response: ResponsesEvent['response'],
  ): metrics.LLMMetrics | undefined {
    const usage = response?.usage;
    if (usage) {
      const metric: metrics.LLMMetrics = {
        type: 'llm_metrics',
        label: this.duplexModel.label(),
        requestId: response?.id ?? '',
        timestamp: Date.now(),
        durationMs: Math.max(
          0,
          Date.now() - (this.backendResponses.get(delegationId)?.startedAt ?? Date.now()),
        ),
        ttftMs: -1,
        cancelled: false,
        tokensPerSecond: 0,
        promptTokens: usage.input_tokens ?? 0,
        promptCachedTokens: usage.input_tokens_details?.cached_tokens ?? 0,
        cacheCreationTokens: usage.input_tokens_details?.cache_write_tokens ?? 0,
        completionTokens: usage.output_tokens ?? 0,
        reasoningTokens: usage.output_tokens_details?.reasoning_tokens ?? 0,
        totalTokens: usage.total_tokens ?? 0,
        metadata: {
          modelName: response?.model || this.opts.responsesOptions.model || DEFAULT_BACKEND_MODEL,
          modelProvider: this.duplexModel.provider,
        },
      };
      this.emit('metrics_collected', metric);
      return metric;
    }
    return undefined;
  }

  private endBackendResponse(
    delegationId: string | null,
    options: {
      response?: ResponsesEvent['response'];
      metrics?: metrics.LLMMetrics;
      error?: string;
    },
  ): void {
    const backend = this.backendResponses.get(delegationId);
    if (!backend) return;
    this.backendResponses.delete(delegationId);
    backend.endedAt = Date.now();
    backend.metrics = options.metrics;
    backend.error = options.error;
    backend.final =
      !this.backendRunningResponses.has(delegationId) &&
      this.backendOpenCalls.size === 0 &&
      !this.backendResponsePending &&
      this.backendContinuationRequestId === undefined;
    if (options.response) {
      backend.responseId = options.response.id ?? undefined;
      backend.responseModel = options.response.model ?? undefined;
    }
    this.emit('_delegated_response', backend);
  }

  private endAllBackendResponses(error: string): void {
    for (const delegationId of [...this.backendResponses.keys()]) {
      this.endBackendResponse(delegationId, { error });
    }
  }

  private maybeContinueResponse(): void {
    // one response.create continues the chain, and only once nothing is still asking and every
    // call in the conversation has its answer: the service refuses a partial batch
    if (
      this.backendRunningResponses.size ||
      this.backendOpenCalls.size ||
      !this.backendResponsePending
    )
      return;
    this.backendResponsePending = false;
    const eventId = shortuuid('response_create_');
    this.backendContinuationRequestId = eventId;
    this.queueEvent(
      {
        type: 'response.create',
        event_id: eventId,
      } satisfies ClientEvent,
      false,
    );
  }

  private handleUsage(seconds: number | undefined): void {
    if (seconds === undefined || !Number.isFinite(seconds) || seconds < this.usageSeconds) return;
    const previous = this.usageSeconds;
    this.usageSeconds = seconds;
    this.emit('metrics_collected', {
      type: 'realtime_model_metrics',
      label: this.duplexModel.label(),
      requestId: this._sessionId ?? '',
      timestamp: Date.now(),
      durationMs: 0,
      ttftMs: -1,
      cancelled: false,
      sessionDurationMs: Math.max(0, seconds - previous) * 1000,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      tokensPerSecond: 0,
      inputTokenDetails: { audioTokens: 0, textTokens: 0, imageTokens: 0, cachedTokens: 0 },
      outputTokenDetails: { audioTokens: 0, textTokens: 0, imageTokens: 0 },
      metadata: { modelName: this.duplexModel.model, modelProvider: this.duplexModel.provider },
    } satisfies metrics.RealtimeModelMetrics);
  }

  private emitError(error: Error, recoverable: boolean): void {
    this.emit('error', {
      type: 'realtime_model_error',
      timestamp: Date.now(),
      label: this.duplexModel.label(),
      error,
      recoverable,
    } satisfies llm.RealtimeModelError);
  }

  /** Buffer microphone audio, mixing to mono and resampling to 24 kHz as needed. */
  pushAudio(frame: AudioFrame): void {
    if (this.closing) return;
    const speech = this.speech.get('user');
    if (speech) {
      speech.quietMs += Math.round((frame.samplesPerChannel / frame.sampleRate) * 1000);
      if (speech.quietMs >= MIN_SILENCE_DURATION) this.endSpeech('user');
    }
    if (frame.channels !== 1) {
      const mono = new Int16Array(frame.samplesPerChannel);
      for (let i = 0; i < mono.length; i++) {
        let sum = 0;
        for (let channel = 0; channel < frame.channels; channel++)
          sum += frame.data[i * frame.channels + channel]!;
        mono[i] = Math.round(sum / frame.channels);
      }
      frame = new AudioFrame(mono, frame.sampleRate, 1, mono.length);
    }
    if (this.inputRate !== frame.sampleRate) {
      this.inputResampler?.close();
      this.inputResampler =
        frame.sampleRate === SAMPLE_RATE
          ? undefined
          : new AudioResampler(frame.sampleRate, SAMPLE_RATE, 1);
      this.inputRate = frame.sampleRate;
    }
    for (const resampled of this.inputResampler ? this.inputResampler.push(frame) : [frame]) {
      for (const chunk of this.bstream.write(resampled.data)) {
        this.sendEvent({
          type: 'session.input_audio.append',
          audio: Buffer.from(
            chunk.data.buffer,
            chunk.data.byteOffset,
            chunk.data.byteLength,
          ).toString('base64'),
        } satisfies ClientEvent);
      }
    }
  }

  private resetInputAudio(): void {
    // Discard partial samples from the old session, including the resampler's filter history.
    this.bstream.flush();
    this.inputResampler?.close();
    this.inputResampler = undefined;
    this.inputRate = undefined;
  }

  /** Add a standing rule retained in reconnect history. The service caps each append at 500 tokens. */
  appendInstructions(text: string, options: { delegationId?: string | null } = {}): void {
    this.append('session.instructions.append', text, options.delegationId ?? null, {
      persist: true,
    });
  }
  /** Add silent context retained in reconnect history. The service caps each append at 500 tokens. */
  appendThinking(text: string, options: { delegationId?: string | null } = {}): void {
    this.append('session.thinking.append', text, options.delegationId ?? null, { persist: true });
  }
  /** Give the model text to paraphrase aloud, or answer a client delegation. Capped at 500 tokens by the service. */
  appendCommentary(text: string, options: { delegationId?: string | null } = {}): void {
    this.append('session.commentary.append', text, options.delegationId ?? null);
  }
  private append(
    type: 'session.instructions.append' | 'session.thinking.append' | 'session.commentary.append',
    content: string,
    delegationId: string | null,
    options: { replayOnReconnect?: boolean; persist?: boolean } = {},
  ): void {
    if (delegationId !== null && !this.delegationIds.has(delegationId)) {
      this.logger.debug('GPT-Live ignoring append for an inactive delegation');
      return;
    }
    this.queueEvent(
      {
        type,
        event_id: shortuuid('append_'),
        delegation_id: delegationId,
        content,
      } satisfies ClientEvent,
      delegationId === null && (options.replayOnReconnect ?? true),
      options.persist ? content : undefined,
    );
  }
  /**
   * Replace microphone input with silence while the model continues speaking.
   * The state is remembered and re-applied to any session a reconnect opens.
   */
  muteInput(): void {
    this.inputMuted = true;
    this.sendEvent({
      type: 'session.input_audio.mute',
      event_id: shortuuid('mute_'),
    } satisfies ClientEvent);
  }
  /** Restore microphone input. */
  unmuteInput(): void {
    this.inputMuted = false;
    this.sendEvent({
      type: 'session.input_audio.unmute',
      event_id: shortuuid('unmute_'),
    } satisfies ClientEvent);
  }

  /**
   * Evaluate the Decisions delegation's questions on the current connection.
   * Returns the command event id. Requests are not replayed after reconnecting.
   * Throws if the connection is draining or the session is closing or closed.
   */
  createDecision(): string {
    if (this.opts.delegation !== 'decisions')
      throw new Error('manual evaluation requires Decisions delegation');
    if (this.closing || this.connectionDraining)
      throw new Error('manual evaluation is unavailable while the session is closing or closed');
    const eventId = shortuuid('decision_');
    this.queueEvent({ type: 'decision.create', event_id: eventId } satisfies ClientEvent, false);
    return eventId;
  }

  /** Drain final provider usage, then close the transport and output stream. */
  protected async closeConnection(): Promise<void> {
    if (!this.closing) {
      this.closing = true;
      this.shutdown.abort();
      this.requestConnectionClose?.();
    }
    await this.mainTask;
    this.endAllBackendResponses('session_closed');
  }

  /** Set the initial voice instructions. Changes after session.start are rejected. */
  async _updateInstructions(instructions: string): Promise<void> {
    if (this.sessionStartSent && instructions !== this.instructions) {
      throw new llm.RealtimeError(
        'gpt-live voice instructions are immutable after session start; use appendInstructions for a standing rule',
      );
    }
    this.instructions = instructions;
  }
  /** Update backend tools. Non-Responses delegation requires an empty tool context. */
  async _updateTools(tools: llm.ToolContext): Promise<void> {
    if (this.opts.delegation !== 'responses' && tools.flatten().length) {
      throw new llm.RealtimeError(
        `gpt-live ${this.opts.delegation} delegation has no tool channel, so the model can never call ${tools
          .flatten()
          .map((tool) => tool.id)
          .sort()
          .join(
            ', ',
          )}. Leave the agent's tools empty and answer delegation_created with appendCommentary, or pass delegation="responses" to run tools on the backend model.`,
      );
    }
    this._tools = tools.copy();
    this.sendDelegationUpdate({ tools: this.buildTools() });
  }
  /** Retain framework chat items for reconnects and send their context or tool results. */
  async _appendItems(items: llm.ChatItem[]): Promise<void> {
    this.history.insert(items);
    if (!this.sessionStartSent) return;
    const outputs: llm.FunctionCallOutput[] = [];
    const lines: string[] = [];
    for (const item of items) {
      if (item.type === 'message' && (item.role === 'system' || item.role === 'developer')) {
        if (item.textContent)
          this.append('session.instructions.append', item.textContent, null, {
            replayOnReconnect: false,
          });
      } else if (
        item.type === 'function_call_output' &&
        (this.backendOpenCalls.has(item.callId) ||
          [...this.backendRunningResponses.values()].some((calls) => calls.has(item.callId)))
      ) {
        outputs.push(item);
      } else {
        const rendered = renderItem(item);
        if (rendered) lines.push(`${rendered[0]}: ${rendered[1]}`);
      }
    }
    if (lines.length)
      this.append('session.thinking.append', lines.join('\n'), null, { replayOnReconnect: false });
    for (const output of outputs) {
      this.queueEvent(
        {
          type: 'response.item.create',
          event_id: shortuuid('tool_output_'),
          item: { type: 'function_call_output', call_id: output.callId, output: output.output },
        } satisfies ClientEvent,
        false,
      );
      this.backendOpenCalls.delete(output.callId);
      for (const calls of this.backendRunningResponses.values()) calls.delete(output.callId);
    }
    if (outputs.length) {
      this.backendResponsePending = true;
      this.maybeContinueResponse();
    }
  }
  /** Resend unheard results as one-time commentary when enabled. */
  override _sendUnheardResultsNote(note: string): void {
    if (!this.opts.resendUnheardResults) return;
    this.logger.info({ 'lk.pii.text': note }, 'gpt-live resending results the caller did not hear');
    this.appendCommentary(note);
  }
  /** Prompt an immediate spoken reply to instructions or the newest typed user message. */
  _generateReply(instructions?: string): void {
    if (instructions !== undefined) {
      this.appendCommentary(`${ASK_INSTRUCTED}\n\n${instructions}`);
      return;
    }
    const newest = this.history.items.at(-1);
    const typed =
      newest?.type === 'message' &&
      newest.role === 'user' &&
      newest.transcriptConfidence === undefined &&
      newest.id !== this.askedItemId
        ? newest.textContent
        : undefined;
    this.askedItemId = newest?.id;
    this.appendCommentary(typed ? `${ASK_TYPED}\n\n${typed}` : ASK_BARE);
  }
  /** Update backend tool selection for this session and future reconnects. */
  _updateOptions(options: { toolChoice?: llm.ToolChoice | null }): void {
    if (options.toolChoice !== undefined) {
      this.opts.responsesOptions.toolChoice = options.toolChoice;
      this.sendDelegationUpdate({ tool_choice: toToolChoice(options.toolChoice) });
    }
  }
}

function toFunctionTool(tool: llm.FunctionTool): OpenAI.Responses.FunctionTool {
  return {
    type: 'function',
    name: tool.name,
    description: tool.description,
    parameters: llm.toJsonSchema(
      tool.parameters,
      true,
      false,
    ) as unknown as OpenAI.Responses.FunctionTool['parameters'],
  } as OpenAI.Responses.FunctionTool;
}

function toToolChoice(choice: llm.ToolChoice | null): NonNullable<ResponsesConfig['tool_choice']> {
  return typeof choice === 'string'
    ? choice
    : choice?.type === 'function'
      ? { type: 'function', name: choice.function.name }
      : 'auto';
}

function renderItem(item: llm.ChatItem): [InputRole, string] | undefined {
  if (item.type === 'message') {
    if (item.textContent)
      return [item.role === 'system' ? 'developer' : item.role, item.textContent];
  } else if (item.type === 'function_call') {
    return ['developer', `Called tool ${item.name} with ${item.args}`];
  } else if (item.type === 'function_call_output') {
    return [
      'developer',
      `Tool ${item.name || item.callId} ${item.isError ? 'failed with' : 'returned'} ${item.output}`,
    ];
  }
  return undefined;
}
