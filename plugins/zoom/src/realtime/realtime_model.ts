// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0

/**
 * Zoom Voice Agent API as a LiveKit realtime model.
 *
 * Voice Agent is a speech-to-speech service: one WebSocket carries the caller's audio in and the
 * agent's speech, transcripts and function calls out, with Zoom running recognition, the model
 * and synthesis. Protocol: https://developers.zoom.us/docs/ai-services/voice-agent/live-mode/
 *
 * Its events are those of the OpenAI Realtime API, so this model runs on the shared OpenAI
 * Realtime engine (`@livekit/agents/llm/openai_realtime`) and translates what differs:
 *
 * - Server events come in `{"type", "payload"}` envelopes, and a function result is
 *   acknowledged with `conversation.item.created`.
 * - `session.update` has Zoom's own shape (`listen` / `think` / `speak`), and the first client
 *   event must be a complete one. The session connects once the agent has supplied its
 *   instructions and tools, and sends one full update whenever any setting changes.
 * - Audio is 16 kHz PCM16 both ways.
 * - `response.create` takes no response object and Zoom echoes no client metadata, so each
 *   response is credited to the oldest reply request in flight. Only one response may be active
 *   at a time, so reply requests wait for the active response's `response.done`.
 * - Turn detection and barge-in are Zoom's and always on: there is no
 *   `input_audio_buffer.commit` or `clear`, and Zoom cancels the active response itself when the
 *   caller starts speaking.
 * - Conversation items other than function results can't be added. A chat history that exists
 *   before the session starts (an agent handoff, a reconnection after Zoom's 60-minute session
 *   limit) is sent as part of the instructions instead.
 */
import {
  type APIConnectOptions,
  APIConnectionError,
  APIError,
  APIStatusError,
  APITimeoutError,
  AudioByteStream,
  DEFAULT_API_CONNECT_OPTIONS,
  llm,
  log,
  type metrics,
  shortuuid,
} from '@livekit/agents';
import type * as api_proto from '@livekit/agents/llm/openai_realtime/api_proto';
import {
  CreateResponseHandle,
  DiscardedGeneration,
  RealtimeModel as EngineRealtimeModel,
  RealtimeSession as EngineRealtimeSession,
} from '@livekit/agents/llm/openai_realtime/realtime_model';
import { AudioFrame, AudioResampler } from '@livekit/rtc-node';
import { type MessageEvent, WebSocket } from 'ws';

/** @public */
export const DEFAULT_URL = 'wss://api.zoom.us/v2/ws/aiservices/voice-agent/live';
const SUBPROTOCOL = 'voice-agent.zoom.v2';
/** @public */
export const DEFAULT_MODEL = 'gemma-4';
/** @public */
export const DEFAULT_VOICE = 'jenna';
// Zoom names the conversation model (think.provider.model) but not its transcription model:
// listen.transcription carries only the language. Transcription usage is labeled with the
// product instead.
const TRANSCRIPTION_MODEL_NAME = 'voice-agent';
const SAMPLE_RATE = 16000; // speak.format.rate supports 16 kHz only; listen is set to match
const NUM_CHANNELS = 1;

/** How long a sent reply request may wait for its `response.created`, in milliseconds. */
const REPLY_TIMEOUT = 10000;

const HISTORY_HEADER =
  "The conversation so far, before this session started. Continue it; don't repeat it:";
// client events Zoom doesn't accept: turn detection is Zoom's, and items can't be deleted
const DROPPED_EVENTS = new Set([
  'input_audio_buffer.commit',
  'input_audio_buffer.clear',
  'conversation.item.delete',
]);

/** Every server event, unwrapped from its envelope, is emitted under this name. @public */
export const SERVER_EVENT = 'zoom_server_event_received';

/** Zoom Voice Agent voices. @public */
export type Voice =
  | 'alex'
  | 'ariel'
  | 'ava'
  | 'brooke'
  | 'hazel'
  | 'jenna'
  | 'mark'
  | 'reid'
  | 'scott'
  | 'tony';

/** Who runs the conversation model. @public */
export type LLMProvider = 'zoom' | 'openai' | 'anthropic';

type ZoomToolChoice = 'auto' | 'none' | 'required';

/** Options for the Zoom Voice Agent realtime model. @public */
export interface RealtimeModelOptions {
  /** Voice ID (`speak.voice`). Defaults to `jenna`. */
  voice?: Voice | string;
  /**
   * Conversational model (`think.provider.model`): `gemma-4` (default) for the built-in `zoom`
   * provider, or a model ID of your own provider.
   */
  model?: string;
  /** `zoom` (built-in model), or `openai` / `anthropic` to bring your own key. */
  llmProvider?: LLMProvider;
  /**
   * Headers for your own provider, e.g. `{ 'X-Api-Key': 'sk-...' }`. Required unless
   * `llmProvider` is `zoom`. Never your Zoom credentials.
   */
  providerHeaders?: Record<string, string>;
  /** Your model's limits, e.g. `{ context_window: 1000000, max_output_tokens: 128000 }`. */
  providerMetadata?: Record<string, unknown>;
  /** Names and terms that improve transcription accuracy. */
  vocabulary?: string[];
  /** Reasoning level, such as `low`. Set once per connection. */
  reasoningEffort?: string;
  /** Maximum tokens per response. Defaults to Zoom's default (`inf`). */
  responseTokenLimit?: number | 'inf';
  /**
   * `auto`, `none` or `required`. Defaults to Zoom's default (`auto`). A named function is sent as
   * `required`.
   */
  toolChoice?: llm.ToolChoice | null;
  /** Zoom AI Services API key, created at https://www.zoom.ai/. Defaults to `ZOOM_AI_API_KEY`. */
  apiKey?: string;
  /** Voice Agent WebSocket endpoint. */
  url?: string;
  /** Connection timeout and retries. */
  connOptions?: APIConnectOptions;
}

/** @internal */
export interface ZoomOptions {
  apiKey: string;
  url: string;
  model: string;
  voice: string;
  llmProvider: LLMProvider;
  providerHeaders?: Record<string, string>;
  providerMetadata?: Record<string, unknown>;
  vocabulary?: string[];
  reasoningEffort?: string;
  responseTokenLimit?: number | 'inf';
  toolChoice: llm.ToolChoice | null;
  connOptions: APIConnectOptions;
}

/**
 * Zoom Voice Agent, ready to pass to `AgentSession({ llm })` or `Agent({ llm })`.
 *
 * Zoom detects turns and handles barge-in itself, so no VAD, STT or TTS is needed.
 *
 * @example
 * ```ts
 * import { voice } from '@livekit/agents';
 * import * as zoom from '@livekit/agents-plugin-zoom';
 *
 * const session = new voice.AgentSession({
 *   llm: new zoom.realtime.RealtimeModel({ voice: 'jenna' }),
 * });
 * ```
 *
 * @public
 */
export class RealtimeModel extends EngineRealtimeModel {
  /** @internal */
  _zoomOptions: ZoomOptions;
  #sessions = new Set<RealtimeSession>();

  constructor(options: RealtimeModelOptions = {}) {
    const apiKey = options.apiKey || process.env.ZOOM_AI_API_KEY;
    if (!apiKey) {
      throw new Error('Zoom AI API key is required: pass apiKey or set ZOOM_AI_API_KEY');
    }
    const llmProvider = options.llmProvider ?? 'zoom';
    const model = options.model ?? DEFAULT_MODEL;
    if (
      llmProvider !== 'zoom' &&
      !(options.providerHeaders && Object.keys(options.providerHeaders).length > 0)
    ) {
      throw new Error(
        `llmProvider '${llmProvider}' needs providerHeaders with your ${llmProvider} API key`,
      );
    }
    if (llmProvider !== 'zoom' && model === DEFAULT_MODEL) {
      // Zoom would refuse it as the provider's model id and end the session at startup
      throw new Error(
        `llmProvider '${llmProvider}' needs model set to one of your ${llmProvider} model IDs; ` +
          `'${DEFAULT_MODEL}' is Zoom's built-in model`,
      );
    }
    const url = options.url ?? DEFAULT_URL;
    if (!url.startsWith('wss://') && !url.startsWith('ws://')) {
      throw new Error(`url must be a ws(s):// URL, got ${JSON.stringify(url)}`);
    }
    const voice = options.voice ?? DEFAULT_VOICE;
    const connOptions = options.connOptions ?? DEFAULT_API_CONNECT_OPTIONS;

    super({
      model,
      voice,
      modalities: ['audio'],
      toolChoice: options.toolChoice ?? undefined,
      apiKey,
      baseURL: url,
      // Zoom ends a session after 60 minutes itself; the engine then reconnects
      maxSessionDuration: null,
      connOptions,
    });

    this._zoomOptions = {
      apiKey,
      url,
      model,
      voice,
      llmProvider,
      providerHeaders: options.providerHeaders ? { ...options.providerHeaders } : undefined,
      providerMetadata: options.providerMetadata ? { ...options.providerMetadata } : undefined,
      vocabulary: options.vocabulary?.length ? [...options.vocabulary] : undefined,
      reasoningEffort: options.reasoningEffort,
      responseTokenLimit: options.responseTokenLimit,
      toolChoice: options.toolChoice ?? null,
      connOptions,
    };

    Object.assign(this.capabilities, {
      messageTruncation: true,
      turnDetection: true,
      canDisableTurnDetection: false,
      userTranscription: true,
      autoToolReplyGeneration: false,
      audioOutput: true,
      manualFunctionCalls: false,
      midSessionChatCtxUpdate: false,
      midSessionInstructionsUpdate: true,
      midSessionToolsUpdate: true,
      perResponseToolChoice: false,
    } satisfies llm.RealtimeCapabilities);
  }

  override get provider(): string {
    return 'Zoom';
  }

  override label(): string {
    return 'zoom.RealtimeModel';
  }

  /**
   * Change options for this model and its live sessions. Instructions and tools follow the agent.
   */
  updateOptions(options: {
    voice?: Voice | string;
    toolChoice?: llm.ToolChoice | null;
    vocabulary?: string[] | null;
  }): void {
    if (options.voice !== undefined) this._zoomOptions.voice = options.voice;
    if ('toolChoice' in options) this._zoomOptions.toolChoice = options.toolChoice ?? null;
    if ('vocabulary' in options) {
      this._zoomOptions.vocabulary = options.vocabulary?.length
        ? [...options.vocabulary]
        : undefined;
    }
    for (const session of this.#sessions) {
      session.updateOptions(options);
    }
  }

  override session(options?: llm.RealtimeSessionOptions): RealtimeSession {
    if (options?.turnDetectionDisabled) {
      log().warn(
        'Zoom Voice Agent turn detection is server-side and always on; turnDetectionDisabled is ignored',
      );
    }
    const session = new RealtimeSession(this, options);
    this.#sessions.add(session);
    return session;
  }

  /** @internal */
  _removeSession(session: RealtimeSession): void {
    this.#sessions.delete(session);
  }
}

/**
 * One Zoom Voice Agent conversation.
 *
 * Also emits `zoom_server_event_received` with every server event (unwrapped from its envelope).
 * `sessionId` holds Zoom's session ID once the session is configured.
 *
 * @public
 */
export class RealtimeSession extends EngineRealtimeSession {
  /** @internal How long a sent reply request may wait for its `response.created`. */
  static _replyTimeoutMs = REPLY_TIMEOUT;

  /** Zoom's session ID, once Zoom has accepted the configuration. */
  sessionId?: string;

  // The engine's constructor calls overridden methods before the fields below exist (reading a
  // #private field then throws); they check this plain property first.
  private zoomReady?: true;
  #model: RealtimeModel;
  #opts: ZoomOptions;
  #logger = log();
  #instructions?: string;
  #toolCtx: llm.ToolContext = llm.ToolContext.empty();
  #zoomTools: api_proto.Tool[] = [];
  // set once the agent has supplied its configuration (or audio or a reply request arrives
  // without one); the session connects then
  #configured = false;
  #onConfigured: (() => void)[] = [];
  #closing = false;
  // the history carried over in the instructions (handoff, reconnection)
  #history?: string;
  #conversationStarted = false;
  // optional settings sent on the current connection, which need a reset to clear
  #sentOptional = new Set<string>();
  // an error before the connection's first session.updated is a configuration error
  #awaitingConfigAck = false;
  // connections in a row that ended before Zoom accepted the configuration
  #unconfiguredConns = 0;
  // reply requests (response.create event ids) not yet sent, and sent but not yet created
  #queue: string[] = [];
  #inflight: string[] = [];
  #activeResponse?: string;
  // the active response is already being cancelled, by us or by Zoom's barge-in
  #activeCancelled = false;
  // response-created timeouts of the requests in flight, started when each is sent
  #replyTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // the current connection, closed to reconnect when Zoom stops answering requests
  #ws?: ZoomSocket;
  #sentOutputs = new Set<string>();
  // function results sent but not yet acknowledged (not in chatCtx), by callId
  #unackedOutputs = new Map<string, llm.FunctionCallOutput>();
  #warned = new Set<string>();
  // what the caller heard of each interrupted message, which response.done mustn't overwrite
  #truncatedTranscripts = new Map<string, string>();
  #bstream = new AudioByteStream(SAMPLE_RATE, NUM_CHANNELS, SAMPLE_RATE / 10);
  #resampler?: AudioResampler;
  #inputRate?: number;

  constructor(realtimeModel: RealtimeModel, options?: llm.RealtimeSessionOptions) {
    // The engine would send its own session update and replay the chat context; the initial
    // configuration is applied below instead and sent whole when the session starts.
    super(realtimeModel);
    this.#model = realtimeModel;
    const opts = realtimeModel._zoomOptions;
    this.#opts = {
      ...opts,
      vocabulary: opts.vocabulary ? [...opts.vocabulary] : undefined,
    };
    this.zoomReady = true;

    if (options?.instructions !== undefined) this.#instructions = options.instructions;
    if (options?.tools !== undefined) this.#setTools(options.tools);
    if (options?.chatCtx !== undefined) this.#applyChatCtx(options.chatCtx, false);

    this.on('openai_server_event_received', (event: Record<string, unknown>) =>
      this.#onServerEvent(event),
    );
    this.on('session_reconnected', () => this.#onReconnected());
  }

  override get tools(): llm.ToolContext {
    return this.#toolCtx.copy();
  }

  // ------------------------------------------------------------------ framework API

  override async _updateSession(
    instructions?: string,
    chatCtx?: llm.ChatContext,
    tools?: llm.ToolContext,
  ): Promise<void> {
    // The framework's default sends instructions, history and tools one by one. Zoom's first
    // session.update must be complete, so collect all three and send one update.
    if (instructions !== undefined) this.#instructions = instructions;
    if (tools !== undefined) this.#setTools(tools);
    if (chatCtx !== undefined) this.#applyChatCtx(chatCtx, false);
    if (this.#configured) {
      this.#sendSessionUpdate();
    } else {
      this.#start();
    }
  }

  override async updateInstructions(instructions: string): Promise<void> {
    this.#instructions = instructions;
    this.#sendSessionUpdate();
  }

  override async updateTools(tools: llm.ToolContext): Promise<void> {
    this.#setTools(tools);
    this.#sendSessionUpdate();
  }

  override async updateChatCtx(chatCtx: llm.ChatContext): Promise<void> {
    this.#applyChatCtx(chatCtx, true);
  }

  override updateOptions(options: {
    toolChoice?: llm.ToolChoice | null;
    voice?: Voice | string;
    vocabulary?: string[] | null;
  }): void {
    let changed = false;
    if (options.voice !== undefined && options.voice !== this.#opts.voice) {
      this.#opts.voice = options.voice;
      changed = true;
    }
    if ('toolChoice' in options) {
      // AgentActivity's own tool choice starts unset, so after overriding it for a tool reply it
      // restores null: that means the model's configured choice, not Zoom's default.
      const toolChoice = options.toolChoice ?? this.#model._zoomOptions.toolChoice;
      // The framework sets "auto" for a tool reply and restores the previous choice after; when
      // both are "auto" for Zoom, nothing is sent.
      if (effectiveToolChoice(toolChoice) !== effectiveToolChoice(this.#opts.toolChoice)) {
        changed = true;
      }
      this.#opts.toolChoice = toolChoice;
    }
    if ('vocabulary' in options) {
      const vocabulary = options.vocabulary?.length ? [...options.vocabulary] : undefined;
      if (JSON.stringify(vocabulary) !== JSON.stringify(this.#opts.vocabulary)) {
        this.#opts.vocabulary = vocabulary;
        changed = true;
      }
    }
    if (changed) this.#sendSessionUpdate();
  }

  override pushAudio(frame: AudioFrame): void {
    for (const f of this.#resampleAudio(frame)) {
      this.#appendAudio(this.#bstream.write(f.data));
    }
  }

  override async commitAudio(): Promise<void> {
    // Zoom ends each turn itself; there is no commit event. Send the partial chunk.
    this.#appendAudio(this.#bstream.flush());
  }

  override async clearAudio(): Promise<void> {
    // Zoom has no clear event; drop only what hasn't been sent yet.
    this.#bstream.flush();
  }

  override async generateReply(
    instructions?: string,
    options: { signal?: AbortSignal; toolChoice?: llm.ToolChoice; tools?: llm.ToolContext } = {},
  ): Promise<llm.GenerationCreatedEvent> {
    if (instructions) {
      this.#warnOnce(
        'reply_instructions',
        "Zoom Voice Agent doesn't take per-reply instructions; the reply uses the session " +
          "instructions. Put greetings and the like in the agent's instructions.",
      );
    }
    // toolChoice and tools per reply aren't supported either (perResponseToolChoice is false);
    // response.create goes out without a response object.
    //
    // Not the engine's generateReply: its timeout starts right away, but a request here can
    // wait locally behind an active response for as long as that response lasts. The timeout
    // starts when #pumpReplies sends the request instead.
    const eventId = shortuuid('response_create_');
    const handle = new CreateResponseHandle({});
    this.responseCreatedFutures[eventId] = handle;

    const onAbort = () => {
      if (handle.doneFut.done) return;
      // skipped if still queued; its response is cancelled when it arrives if sent
      this.discardedEventIds.add(eventId);
      handle.doneFut.reject(new Error('generateReply aborted'));
    };
    if (options.signal?.aborted) {
      onAbort();
    } else {
      options.signal?.addEventListener('abort', onAbort, { once: true });
    }
    if (!handle.doneFut.done) {
      this.sendEvent({ type: 'response.create', event_id: eventId });
    }

    try {
      return await handle.doneFut.await;
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
      if (!this.#inflight.includes(eventId)) {
        // A sent request keeps its timer even once aborted: if Zoom never answers it, it would
        // take the next response, so the timeout reconnects. A response or a refusal for it
        // stops the timer.
        this.#stopReplyTimer(eventId);
      }
      if (this.responseCreatedFutures[eventId] === handle) {
        delete this.responseCreatedFutures[eventId];
      }
    }
  }

  override async interrupt(): Promise<void> {
    if (this.#activeResponse) {
      this.sendEvent({ type: 'response.cancel', response_id: this.#activeResponse });
      return;
    }
    // requested but not created yet: the engine cancels each one by id when it arrives
    for (const eventId of this.#inflight) {
      this.discardedEventIds.add(eventId);
      const handle = this.responseCreatedFutures[eventId];
      delete this.responseCreatedFutures[eventId];
      if (handle && !handle.doneFut.done) {
        handle.doneFut.reject(new llm.RealtimeError('generateReply interrupted'));
      }
    }
  }

  override async truncate(options: {
    messageId: string;
    audioEndMs: number;
    modalities?: ('text' | 'audio')[];
    audioTranscript?: string;
  }): Promise<void> {
    if (!options.modalities || options.modalities.includes('audio')) {
      const audioEndMs = Number.isFinite(options.audioEndMs)
        ? Math.max(0, Math.floor(options.audioEndMs))
        : 0;
      this.sendEvent({
        type: 'conversation.item.truncate',
        item_id: options.messageId,
        content_index: 0,
        audio_end_ms: audioEndMs,
      });
    }
    if (options.audioTranscript !== undefined) {
      // stored now, so a reconnection before response.done carries it over
      const remote = this.remoteChatCtx.get(options.messageId);
      if (remote && remote.item.type === 'message') {
        remote.item.content = options.audioTranscript ? [options.audioTranscript] : [];
      }
      const generation = this.currentGeneration;
      if (
        generation &&
        !(generation instanceof DiscardedGeneration) &&
        generation.messages.has(options.messageId)
      ) {
        // The response is still running (Zoom ends a cancelled one with response.done), and the
        // engine appends the generated transcript then: have it append what was heard instead.
        this.#truncatedTranscripts.set(options.messageId, options.audioTranscript);
      }
    }
  }

  override async close(): Promise<void> {
    this.#closing = true;
    // let a session that never started exit: createWsConn resumes after the engine has
    // cancelled its task
    const closed = super.close();
    this.#markConfigured();
    try {
      await closed;
    } finally {
      for (const timer of this.#replyTimers.values()) clearTimeout(timer);
      this.#replyTimers.clear();
      this.#resampler?.close();
      this.#resampler = undefined;
      this.#model._removeSession(this);
    }
  }

  // ------------------------------------------------------------------ outgoing

  override sendEvent(event: api_proto.ClientEvent): void {
    if (!this.zoomReady) return; // the engine's constructor: the session starts in #start
    const type = event.type;
    if (type === 'session.update' || DROPPED_EVENTS.has(type)) {
      // session updates are built whole by #sessionUpdate and sent directly
      return;
    }
    if (type === 'conversation.item.create' && event.item.type !== 'function_call_output') {
      return;
    }
    if (type === 'response.cancel') {
      const responseId = event.response_id;
      if (!responseId) {
        // The engine sends this when a reply is cancelled before its response exists; a bare
        // cancel would hit whatever response is active. The response is cancelled by id when
        // it arrives instead.
        return;
      }
      if (responseId === this.#activeResponse) {
        if (this.#activeCancelled) return; // already being cancelled, by us or by barge-in
        this.#activeCancelled = true;
      }
    }

    // anything else needs the session: start it with its configuration first
    this.#start();
    if (type === 'response.create') {
      this.#queue.push(event.event_id ?? shortuuid('response_create_'));
      this.#pumpReplies();
      return;
    }
    super.sendEvent(event);
  }

  #appendAudio(frames: AudioFrame[]): void {
    for (const f of frames) {
      this.sendEvent({
        type: 'input_audio_buffer.append',
        audio: Buffer.from(f.data.buffer, f.data.byteOffset, f.data.byteLength).toString('base64'),
      });
    }
  }

  *#resampleAudio(frame: AudioFrame): Generator<AudioFrame> {
    if (frame.channels !== NUM_CHANNELS) {
      const mono = new Int16Array(frame.samplesPerChannel);
      for (let i = 0; i < mono.length; i++) {
        let sum = 0;
        for (let channel = 0; channel < frame.channels; channel++) {
          sum += frame.data[i * frame.channels + channel]!;
        }
        mono[i] = Math.round(sum / frame.channels);
      }
      frame = new AudioFrame(mono, frame.sampleRate, NUM_CHANNELS, mono.length);
    }
    if (this.#inputRate !== frame.sampleRate) {
      this.#resampler?.close();
      this.#resampler =
        frame.sampleRate === SAMPLE_RATE
          ? undefined
          : new AudioResampler(frame.sampleRate, SAMPLE_RATE, NUM_CHANNELS);
      this.#inputRate = frame.sampleRate;
    }
    if (this.#resampler) {
      yield* this.#resampler.push(frame);
    } else {
      yield frame;
    }
  }

  #start(): void {
    if (this.#configured) return;
    this.#markConfigured();
    // the connection's first client event
    super.sendEvent(this.#sessionUpdate(true));
  }

  #markConfigured(): void {
    this.#configured = true;
    for (const resolve of this.#onConfigured.splice(0)) resolve();
  }

  #sendSessionUpdate(): void {
    if (this.#configured) super.sendEvent(this.#sessionUpdate(false));
  }

  protected override createSessionUpdateEvent(): api_proto.SessionUpdateEvent {
    // A connection's first update: unused at start-up (the session starts in #start) and sent
    // first on a reconnection.
    if (!this.zoomReady) {
      return { type: 'session.update', session: {} } as api_proto.SessionUpdateEvent;
    }
    if (this.#conversationStarted) {
      // The new server session knows nothing: carry the conversation over, with the function
      // results the old one never acknowledged, which chatCtx lacks.
      this.#history = renderHistory([...this.chatCtx.items, ...this.#unackedOutputs.values()]);
    }
    return this.#sessionUpdate(true);
  }

  protected override createToolsUpdateEvent(_tools: llm.ToolContext): api_proto.SessionUpdateEvent {
    // The session update already carries the tools; the socket drops this one as unchanged.
    return this.#sessionUpdate(false);
  }

  protected override async createChatCtxUpdateEvents(
    chatCtx: llm.ChatContext,
  ): Promise<(api_proto.ConversationItemCreateEvent | api_proto.ConversationItemDeleteEvent)[]> {
    // Only a reconnection gets here (updateChatCtx and truncate are overridden). The new server
    // session has the conversation in its instructions; keep it as the history.
    let previous: string | undefined;
    for (const item of chatCtx.items) {
      try {
        this.remoteChatCtx.insert(previous, item);
        previous = item.id;
      } catch {
        // already there
      }
    }
    return [];
  }

  #sessionUpdate(first: boolean): api_proto.SessionUpdateEvent {
    const opts = this.#opts;
    if (first) this.#sentOptional.clear();

    // Optional settings are left out of a connection's first update so Zoom's defaults apply. A
    // session.update only changes the fields it carries, so once a setting has been sent on this
    // connection, clearing it has to send its reset value.
    const optional = <T>(key: string, value: T | undefined, reset: T): T | undefined => {
      if (value !== undefined) {
        this.#sentOptional.add(key);
        return value;
      }
      return this.#sentOptional.has(key) ? reset : undefined;
    };

    const listen: Record<string, unknown> = { format: { type: 'pcm16', rate: SAMPLE_RATE } };
    const phrases = optional<string[]>('vocabulary', opts.vocabulary, []);
    if (phrases !== undefined) listen.transcription = { vocabulary: { phrases } };

    const provider: Record<string, unknown> = { type: opts.llmProvider, model: opts.model };
    if (opts.providerHeaders) provider.headers = opts.providerHeaders;
    if (opts.providerMetadata) provider.metadata = opts.providerMetadata;
    const think: Record<string, unknown> = { provider, tools: this.#zoomTools };
    const instructions = [this.#instructions, this.#history].filter((p) => p).join('\n\n');
    const optionalThink: Record<string, unknown> = {
      instructions: optional('instructions', instructions || undefined, ''),
      tool_choice: optional<ZoomToolChoice>(
        'tool_choice',
        opts.toolChoice !== null ? toZoomToolChoice(opts.toolChoice) : undefined,
        'auto',
      ),
      response_token_limit: optional<number | 'inf'>(
        'response_token_limit',
        // JSON.stringify sends Infinity as null
        opts.responseTokenLimit === Infinity ? 'inf' : opts.responseTokenLimit,
        'inf',
      ),
    };
    for (const [key, value] of Object.entries(optionalThink)) {
      if (value !== undefined) think[key] = value;
    }
    if (first && opts.reasoningEffort) {
      // "Set the reasoning level in your first session.update"
      think.reasoning = { effort: opts.reasoningEffort };
    }

    const speak = { format: { type: 'pcm16' }, voice: opts.voice };
    return {
      type: 'session.update',
      session: { listen, think, speak },
    } as unknown as api_proto.SessionUpdateEvent;
  }

  #setTools(tools: llm.ToolContext): void {
    const zoomTools = this.convertToolsToOai(tools);
    const names = new Set(zoomTools.map((t) => t.name));
    for (const tool of tools.flatten()) {
      if (!llm.isFunctionTool(tool)) {
        this.#logger.warn(
          { tool: tool.constructor?.name },
          'Zoom Voice Agent supports function tools only; skipping a tool',
        );
      }
    }
    this.#zoomTools = zoomTools.map((t) => ({
      type: 'function',
      name: t.name,
      description: t.description ?? '',
      parameters: t.parameters ?? { type: 'object', properties: {} },
    }));
    this.#toolCtx = new llm.ToolContext(
      tools.tools.filter((entry) => !llm.isFunctionTool(entry) || names.has(entry.name)),
    );
  }

  #applyChatCtx(chatCtx: llm.ChatContext, sendUpdate: boolean): void {
    if (!this.#conversationStarted) {
      // Nothing has been said in this session yet, so the history can still be given as part of
      // the instructions. The given context replaces the history whole, so removed and edited
      // items are dropped too.
      const history = chatCtx.items.filter(
        (item) =>
          (item.type === 'message' && item.role !== 'system' && item.role !== 'developer') ||
          item.type === 'function_call' ||
          item.type === 'function_call_output',
      );
      this.remoteChatCtx = new llm.RemoteChatContext();
      let previous: string | undefined;
      for (const item of history) {
        this.remoteChatCtx.insert(previous, item);
        previous = item.id;
      }
      const rendered = renderHistory(history);
      if (rendered !== this.#history) {
        this.#history = rendered;
        if (sendUpdate) this.#sendSessionUpdate();
      }
      return;
    }

    // Mid-conversation only function results can be added. Zoom gives the item its own id, so a
    // result is known by its callId.
    const known = new Set(this.#sentOutputs);
    for (const item of this.chatCtx.items) {
      if (item.type === 'function_call_output') known.add(item.callId);
    }
    for (const item of chatCtx.items) {
      if (this.remoteChatCtx.get(item.id)) continue;
      if (item.type === 'function_call_output') {
        if (known.has(item.callId)) continue;
        this.#sentOutputs.add(item.callId);
        this.#unackedOutputs.set(item.callId, item);
        this.sendEvent({
          type: 'conversation.item.create',
          item: {
            type: 'function_call_output',
            call_id: item.callId,
            output: item.output,
          },
        } as api_proto.ConversationItemCreateEvent);
      } else if (item.type === 'message' && (item.role === 'system' || item.role === 'developer')) {
        continue;
      } else if (item.type === 'message' || item.type === 'function_call') {
        this.#warnOnce(
          'chat_ctx',
          "Zoom Voice Agent can't add messages to a running conversation; only function " +
            'results are sent. Use instructions to give the agent context.',
        );
      }
    }
  }

  /** Send the next queued response.create once no response is active. */
  #pumpReplies(): void {
    if (this.#activeResponse || this.#inflight.length > 0) return;
    while (this.#queue.length > 0) {
      const eventId = this.#queue.shift()!;
      if (this.discardedEventIds.has(eventId)) {
        // aborted or timed out before it went out
        this.discardedEventIds.delete(eventId);
        continue;
      }
      if (!(eventId in this.responseCreatedFutures)) continue;
      this.#inflight.push(eventId);
      this.#startReplyTimer(eventId);
      super.sendEvent({ type: 'response.create', event_id: eventId });
      return;
    }
  }

  #startReplyTimer(eventId: string): void {
    this.#stopReplyTimer(eventId);
    const timeoutMs = RealtimeSession._replyTimeoutMs;
    const timer = setTimeout(() => {
      this.#replyTimers.delete(eventId);
      const handle = this.responseCreatedFutures[eventId];
      delete this.responseCreatedFutures[eventId];
      if (handle && !handle.doneFut.done) {
        // discard the response if Zoom still creates it after the timeout
        this.discardedEventIds.add(eventId);
        handle.doneFut.reject(new llm.RealtimeError('generateReply timed out.'));
      }
      if (this.#inflight.includes(eventId)) {
        // Zoom answered neither with a response nor an error. Nothing tells a late response to
        // this request from one to the next (Zoom echoes no client id), so the next request
        // can't go out on this connection: start a new one. The reconnection fails the queued
        // requests and replays the conversation.
        this.#reconnect(`Zoom Voice Agent didn't answer a reply request within ${timeoutMs}ms`);
      }
    }, timeoutMs);
    this.#replyTimers.set(eventId, timer);
  }

  #stopReplyTimer(eventId: string): void {
    const timer = this.#replyTimers.get(eventId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.#replyTimers.delete(eventId);
    }
  }

  #reconnect(reason: string): void {
    const ws = this.#ws;
    if (this.#closing || !ws || ws.aborted) return;
    this.#logger.warn({ reason }, 'reconnecting to Zoom Voice Agent');
    ws.abort(reason);
  }

  // ------------------------------------------------------------------ connection

  protected override async createWsConn(): Promise<WebSocket> {
    // The engine's constructor starts its task, which calls this, before this class's fields
    // exist; they do once the constructor returns.
    await Promise.resolve();
    if (!this.#configured) {
      await new Promise<void>((resolve) => this.#onConfigured.push(resolve));
    }
    if (this.#closing) {
      // closed before the session started; the engine's task has been cancelled
      return CLOSED_SOCKET;
    }
    // The engine starts counting retries again after every handshake, so a server that accepts
    // and closes straight away would be retried forever. Count the connections that never got as
    // far as session.updated instead.
    if (this.#unconfiguredConns > this.#opts.connOptions.maxRetry) {
      throw new APIConnectionError({
        message:
          `Zoom Voice Agent closed ${this.#unconfiguredConns} connections in a row before ` +
          'accepting the session',
        options: { retryable: false },
      });
    }

    const trackingId = shortuuid('zoom_ai_community_livekit_');
    const headers = {
      Authorization: `Bearer ${this.#opts.apiKey}`,
      'User-Agent': `livekit-agents-plugin-zoom/${__PACKAGE_VERSION__}`,
      'x-zm-trackingid': trackingId,
    };
    const ws = await new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(this.#opts.url, SUBPROTOCOL, { headers });
      let waiting = true;
      const fail = (error: APIConnectionError | APIStatusError) => {
        if (!waiting) return;
        waiting = false;
        clearTimeout(timeout);
        reject(error);
      };
      const timeout = setTimeout(() => {
        fail(new APITimeoutError({ message: 'Zoom Voice Agent connection timed out' }));
        ws.terminate();
      }, this.#opts.connOptions.timeoutMs);
      ws.once('open', () => {
        if (!waiting) return;
        waiting = false;
        clearTimeout(timeout);
        resolve(ws);
      });
      ws.once('unexpected-response', (_request, response) => {
        const statusCode = response.statusCode ?? -1;
        fail(
          new APIStatusError({
            message: `Zoom refused the Voice Agent connection (HTTP ${statusCode})`,
            options: { statusCode, requestId: trackingId },
          }),
        );
        ws.terminate();
      });
      // an unhandled handshake error would otherwise throw out of the process
      ws.once('error', (error) => {
        fail(
          new APIConnectionError({
            message: `failed to connect to Zoom Voice Agent: ${error.message}`,
          }),
        );
      });
      ws.once('close', () => {
        fail(new APIConnectionError({ message: 'Zoom Voice Agent connection closed' }));
      });
    });
    this.#awaitingConfigAck = true;
    this.#unconfiguredConns += 1;
    this.#ws = new ZoomSocket(ws);
    return this.#ws as unknown as WebSocket;
  }

  #onReconnected(): void {
    // The engine failed the pending reply requests; what was in flight on the old connection is
    // gone.
    this.#queue = [];
    this.#inflight = [];
    for (const timer of this.#replyTimers.values()) clearTimeout(timer);
    this.#replyTimers.clear();
    this.#activeResponse = undefined;
    this.#activeCancelled = false;
    this.#truncatedTranscripts.clear();
    // Events queued for the old connection refer to its responses and items (cancels,
    // truncations, function results, which the instructions now carry) and would be refused by
    // the new session. Keep only the caller's audio.
    const queued = this.messageChannel.items;
    const audio = queued.filter((event) => event.type === 'input_audio_buffer.append');
    queued.length = 0;
    queued.push(...audio);
  }

  // ------------------------------------------------------------------ incoming

  #onServerEvent(event: Record<string, unknown>): void {
    // Runs on the parsed event before the engine handles it, so fixes made here are what the
    // engine sees.
    this.emit(SERVER_EVENT, event);
    switch (event.type) {
      case 'session.updated': {
        this.#awaitingConfigAck = false;
        this.#unconfiguredConns = 0;
        const session = event.session as Record<string, unknown> | undefined;
        if (session && typeof session.id === 'string') this.sessionId = session.id;
        break;
      }
      case 'input_audio_buffer.speech_started':
        // Zoom's barge-in cancels the active response itself
        if (this.#activeResponse) this.#activeCancelled = true;
        break;
      case 'conversation.item.added':
      case 'conversation.item.created': {
        this.#conversationStarted = true;
        // The first item of a connection has no previous_item_id, which the engine reads as
        // "insert at the head"; it follows a history carried over from before.
        if (!event.previous_item_id) {
          const tail = this.remoteChatCtx.toChatCtx().items.at(-1)?.id;
          if (tail) event.previous_item_id = tail;
        }
        const item = event.item as Record<string, unknown> | undefined;
        if (item?.type === 'function_call_output') {
          this.#unackedOutputs.delete(String(item.call_id));
        }
        break;
      }
      case 'conversation.item.input_audio_transcription.completed':
        this.#conversationStarted = true;
        this.#emitTranscriptionMetrics(event);
        break;
      case 'response.created':
        this.#conversationStarted = true;
        this.#claimResponse(event);
        break;
      case 'response.done':
        this.#activeResponse = undefined;
        this.#activeCancelled = false;
        this.#pumpReplies();
        break;
    }
  }

  protected override handleResponseDone(event: api_proto.ResponseDoneEvent): void {
    // The engine appends each message's generated transcript here; for a message truncate()
    // already stored what was heard of, it appends that instead. The engine ends the current
    // response at any response.done, whatever its id, so this applies to that response too.
    const heard = new Map<string, string>();
    const generation = this.currentGeneration;
    if (generation && !(generation instanceof DiscardedGeneration)) {
      for (const [messageId, message] of generation.messages) {
        const text = this.#truncatedTranscripts.get(messageId);
        if (text === undefined) continue;
        heard.set(messageId, text);
        message.audioTranscript = text;
        this.#setContent(messageId, []);
      }
      this.#truncatedTranscripts.clear();
    }
    super.handleResponseDone(event);
    for (const [messageId, text] of heard) {
      // nothing was heard: keep the message empty, not ['']
      if (!text) this.#setContent(messageId, []);
    }
  }

  #setContent(messageId: string, content: llm.ChatContent[]): void {
    const remote = this.remoteChatCtx.get(messageId);
    if (remote && remote.item.type === 'message') remote.item.content = content;
  }

  #claimResponse(event: Record<string, unknown>): void {
    const response = event.response as Record<string, unknown> | undefined;
    if (!response || typeof response !== 'object') return;
    this.#activeResponse = typeof response.id === 'string' ? response.id : undefined;
    this.#activeCancelled = false;
    // Zoom doesn't echo a client id on responses; the oldest reply request in flight is the one
    // this answers (only one is ever sent while no response is active). The engine resolves the
    // request by this id, or cancels the response if the request was aborted meanwhile.
    const eventId = this.#inflight.shift();
    if (eventId !== undefined) {
      this.#stopReplyTimer(eventId);
      const metadata = response.metadata;
      response.metadata = {
        ...(metadata && typeof metadata === 'object' ? metadata : {}),
        client_event_id: eventId,
      };
    }
  }

  protected override handleResponseAudioDelta(event: api_proto.ResponseAudioDeltaEvent): void {
    const generation = this.currentGeneration;
    if (!generation || generation instanceof DiscardedGeneration) return;
    const message = generation.messages.get(event.item_id);
    if (!message) return;
    if (generation._firstTokenTimestamp === undefined) {
      generation._firstTokenTimestamp = Date.now();
    }
    if (!message.modalities.done) message.modalities.resolve(['audio', 'text']);
    const data = Buffer.from(event.delta, 'base64');
    const samples = Math.floor(data.length / 2);
    if (samples === 0) return;
    const pcm = new Int16Array(samples);
    for (let i = 0; i < samples; i++) pcm[i] = data.readInt16LE(i * 2);
    message.audioChannel.write(new AudioFrame(pcm, SAMPLE_RATE, NUM_CHANNELS, samples));
  }

  #emitTranscriptionMetrics(event: Record<string, unknown>): void {
    // Zoom reports transcription as seconds of caller audio
    const usage = event.usage as Record<string, unknown> | undefined;
    const seconds = usage?.seconds;
    if (typeof seconds !== 'number') return;
    const sttMetrics: metrics.STTMetrics = {
      type: 'stt_metrics',
      label: this.#model.label(),
      requestId: typeof event.event_id === 'string' ? event.event_id : '',
      timestamp: Date.now(),
      durationMs: 0,
      audioDurationMs: seconds * 1000,
      streamed: true,
      metadata: { modelName: TRANSCRIPTION_MODEL_NAME, modelProvider: this.#model.provider },
    };
    this.emit('metrics_collected', sttMetrics);
  }

  protected override handleError(event: api_proto.ErrorEvent): void {
    const error = (event.error ?? {}) as Partial<api_proto.ErrorEvent['error']>;
    const message =
      typeof error.message === 'string' && error.message ? error.message : 'unknown error';
    const lowered = message.toLowerCase();
    if (lowered.includes('no active response')) {
      // a response.cancel that crossed the response's own end
      this.#logger.debug({ message }, 'Zoom Voice Agent ignored a cancel');
      return;
    }
    if (lowered.includes('active response')) {
      // Our response.create reached the server while a response it started itself was active.
      // That response was credited to the request if it was created after the request went
      // out; otherwise ask again after its response.done.
      const eventId = this.#inflight.shift();
      if (eventId !== undefined) {
        // waiting locally again, or done: the timeout restarts if it is resent
        this.#stopReplyTimer(eventId);
        if (this.discardedEventIds.has(eventId)) {
          // aborted meanwhile, and nothing was created for it
          this.discardedEventIds.delete(eventId);
        } else {
          this.#queue.unshift(eventId);
        }
      } else {
        this.#logger.debug('reply request answered by the already active response');
      }
      return;
    }
    if (this.#awaitingConfigAck) {
      // Zoom keeps the socket open after rejecting a session.update, but the agent can't work
      // with a configuration it refused (unknown voice, bad provider key...)
      throw new APIError(`Zoom Voice Agent rejected the session configuration: ${message}`, {
        body: (event.error as object | undefined) ?? null,
        retryable: false,
      });
    }
    // A reply request refused for another reason gets no response.created. The engine fails it
    // by the error's event_id; it has to leave the in-flight queue too, or no later request
    // would be sent.
    const rejectedId = error.event_id;
    let rejected = false;
    if (typeof rejectedId === 'string' && this.#inflight.includes(rejectedId)) {
      rejected = true;
      this.#inflight.splice(this.#inflight.indexOf(rejectedId), 1);
      this.#stopReplyTimer(rejectedId);
      this.discardedEventIds.delete(rejectedId); // nothing will be created for it
    }
    super.handleError({ ...event, error: { ...error, message } as api_proto.ErrorEvent['error'] });
    if (rejected) this.#pumpReplies();
  }

  #warnOnce(key: string, message: string): void {
    if (this.#warned.has(key)) return;
    this.#warned.add(key);
    this.#logger.warn(message);
  }
}

/** A socket for a session closed before it connected; the engine only closes it. */
const CLOSED_SOCKET = {
  readyState: WebSocket.CLOSED,
  close() {},
} as unknown as WebSocket;

/**
 * The Voice Agent WebSocket as the engine expects it.
 *
 * Unwraps server events from their envelopes and drops a session update that would change
 * nothing.
 *
 * @internal
 */
export class ZoomSocket {
  #ws: WebSocket;
  #lastSessionUpdate?: string;
  #aborted = false;

  constructor(ws: WebSocket) {
    this.#ws = ws;
  }

  get readyState(): number {
    return this.#ws.readyState;
  }

  get aborted(): boolean {
    return this.#aborted;
  }

  /** Close the connection so the engine reconnects, reporting `reason` as a recoverable error. */
  abort(reason: string): void {
    this.#aborted = true;
    // the engine ends the connection with the first of its error and close handlers to run
    this.#ws.onerror?.({ message: reason, type: 'error', error: undefined, target: this.#ws });
    this.#ws.close();
  }

  close(): void {
    this.#ws.close();
  }

  send(data: string): void {
    if (data.startsWith('{"type":"session.update"')) {
      if (data === this.#lastSessionUpdate) return;
      this.#lastSessionUpdate = data;
    }
    this.#ws.send(data);
  }

  get onerror(): WebSocket['onerror'] {
    return this.#ws.onerror;
  }

  set onerror(handler: WebSocket['onerror']) {
    this.#ws.onerror = handler;
  }

  get onclose(): WebSocket['onclose'] {
    return this.#ws.onclose;
  }

  set onclose(handler: WebSocket['onclose']) {
    this.#ws.onclose = handler;
  }

  get onmessage(): WebSocket['onmessage'] {
    return this.#ws.onmessage;
  }

  set onmessage(handler: WebSocket['onmessage']) {
    if (!handler) {
      this.#ws.onmessage = null;
      return;
    }
    this.#ws.onmessage = (message: MessageEvent) => {
      const data = unwrapMessage(message.data);
      if (data === undefined) return;
      handler.call(this.#ws, { ...message, data } as MessageEvent);
    };
  }
}

/** Server events come as `{"type", "payload"}`; the payload is the full event. */
export function unwrapMessage(raw: unknown): string | undefined {
  const text =
    typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : undefined;
  if (text === undefined) return undefined;
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    data = undefined;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    log().warn('invalid JSON from Zoom Voice Agent');
    return undefined;
  }
  const envelope = data as Record<string, unknown>;
  let event = envelope;
  const payload = envelope.payload;
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    event = payload as Record<string, unknown>;
    if (!('type' in event) && typeof envelope.type === 'string') {
      event = { ...event, type: envelope.type };
    }
  }
  return JSON.stringify(event);
}

function effectiveToolChoice(toolChoice: llm.ToolChoice | null): ZoomToolChoice {
  // unset is Zoom's default, "auto"
  return toolChoice !== null ? toZoomToolChoice(toolChoice) : 'auto';
}

function toZoomToolChoice(toolChoice: llm.ToolChoice): ZoomToolChoice {
  if (toolChoice === 'auto' || toolChoice === 'none' || toolChoice === 'required') {
    return toolChoice;
  }
  // Zoom can't force a specific function; requiring a tool call is the closest.
  return 'required';
}

/** @internal */
export function renderHistory(items: llm.ChatItem[]): string | undefined {
  const lines: string[] = [];
  for (const item of items) {
    if (item.type === 'message' && (item.role === 'user' || item.role === 'assistant')) {
      const text = (item.textContent ?? '').trim();
      if (text) lines.push(`${item.role}: ${text}`);
    } else if (item.type === 'function_call') {
      lines.push(`assistant called ${item.name}(${item.args})`);
    } else if (item.type === 'function_call_output') {
      lines.push(`${item.name || 'function'} returned: ${item.output}`);
    }
  }
  if (lines.length === 0) return undefined;
  return `${HISTORY_HEADER}\n${lines.join('\n')}`;
}
