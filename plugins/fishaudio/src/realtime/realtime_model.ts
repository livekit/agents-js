// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  type APIConnectOptions,
  APIConnectionError,
  APIError,
  APIStatusError,
  APITimeoutError,
  DEFAULT_API_CONNECT_OPTIONS,
  llm,
  log,
  normalizeLanguage,
  shortuuid,
} from '@livekit/agents';
import { realtime } from '@livekit/agents-plugin-openai';
import type { IncomingMessage } from 'node:http';
import { WebSocket } from 'ws';
import type { RealtimeClock, RealtimeModels } from '../models.js';
import { USER_AGENT } from '../user_agent.js';

const FISH_REALTIME_BASE_URL = 'wss://api.fish.audio/v1/realtime';
const DEFAULT_MODEL: RealtimeModels = 'realtime-1-mini';
const REFUSALS: Record<number, string> = {
  401: 'the API key is missing or invalid',
  402: 'not enough API credit, or the API key reached its spend limit',
  403: 'the API key does not have access',
};

/** @public */
export interface RealtimeModelOptions {
  model?: RealtimeModels | string;
  voice?: string;
  /** BCP-47 language tag or language name. Omit to detect each sentence. */
  language?: string;
  clock?: RealtimeClock;
  inputTranscription?: boolean;
  turnDetection?: realtime.TurnDetectionType | null;
  apiKey?: string;
  baseURL?: string;
  /** Milliseconds before recycling the connection. `null` disables recycling. */
  maxSessionDuration?: number | null;
  connOptions?: APIConnectOptions;
}

/** Fish Audio Realtime API model, ready to pass to `AgentSession`. @public */
export class RealtimeModel extends realtime.RealtimeModel {
  /** @internal */
  readonly fishLanguage?: string;
  /** @internal */
  readonly fishClock: RealtimeClock;

  constructor(options: RealtimeModelOptions = {}) {
    const apiKey = options.apiKey || process.env.FISH_API_KEY;
    if (!apiKey) {
      throw new Error(
        'The apiKey option must be set either by passing apiKey or by setting the FISH_API_KEY environment variable',
      );
    }

    const inputTranscription = options.inputTranscription ?? true;
    super({
      model: options.model ?? DEFAULT_MODEL,
      voice: options.voice ?? '',
      apiKey,
      baseURL: options.baseURL ?? FISH_REALTIME_BASE_URL,
      modalities: ['audio', 'text'],
      inputAudioTranscription: inputTranscription ? ({} as realtime.InputAudioTranscription) : null,
      turnDetection:
        options.turnDetection === undefined ? { type: 'semantic_vad' } : options.turnDetection,
      maxSessionDuration: options.maxSessionDuration ?? null,
      connOptions: options.connOptions ?? DEFAULT_API_CONNECT_OPTIONS,
    });
    this.fishLanguage =
      options.language === undefined ? undefined : normalizeLanguage(options.language);
    this.fishClock = options.clock ?? 'wall';
    this.capabilities.autoToolReplyGeneration = true;
    this.capabilities.perResponseToolChoice = false;
    this.capabilities.canDisableTurnDetection = options.turnDetection === undefined;
  }

  override label(): string {
    return 'fishaudio.RealtimeModel';
  }

  override session(options?: llm.RealtimeSessionOptions): RealtimeSession {
    return new RealtimeSession(this, options);
  }
}

type DeferredEvent = {
  responseId: string;
  handler: (event: never) => void;
  event: unknown;
};

/** A session on the Fish Audio Realtime API. @public */
export class RealtimeSession extends realtime.RealtimeSession {
  private activeResponseId?: string;
  private deferredResponseIds = new Set<string>();
  private deferredEvents: DeferredEvent[] = [];
  private pendingCallIds = new Set<string>();
  private userTurnAfterToolCall = false;
  private skipsToolWait = new Map<string, boolean>();
  private clientItemIds = new Set<string>();
  private droppedReplies = new Map<string, string[]>();
  private activeItemIds = new Set<string>();
  private cutItemIds = new Set<string>();
  private unheardItemIds = new Set<string>();

  protected override resetInputTurnState(): void {
    super.resetInputTurnState();
    this.activeResponseId = undefined;
    this.deferredResponseIds.clear();
    this.deferredEvents = [];
    this.pendingCallIds.clear();
    this.userTurnAfterToolCall = false;
    this.skipsToolWait.clear();
    this.clientItemIds.clear();
    this.droppedReplies.clear();
    this.activeItemIds.clear();
    this.cutItemIds.clear();
    this.unheardItemIds.clear();
  }

  override sendEvent(event: realtime.ClientEvent): void {
    if (event.type === 'conversation.item.create' && event.item.id) {
      this.clientItemIds.add(event.item.id);
    }
    super.sendEvent(event);
  }

  protected override createSessionUpdateEvent(): realtime.SessionUpdateEvent {
    return this.wrapSessionUpdate(super.createSessionUpdateEvent());
  }

  protected override createToolsUpdateEvent(tools: llm.ToolContext): realtime.SessionUpdateEvent {
    return this.wrapSessionUpdate(super.createToolsUpdateEvent(tools));
  }

  override async updateInstructions(instructions: string): Promise<void> {
    const update = this.wrapSessionUpdate({
      type: 'session.update',
      event_id: shortuuid('instructions_update_'),
      session: { type: 'realtime', instructions },
    });
    this.sendEvent(update);
    this.instructions = instructions;
  }

  private wrapSessionUpdate(event: realtime.SessionUpdateEvent): realtime.SessionUpdateEvent {
    const given = event.session;
    const session: Record<string, unknown> = { type: 'realtime' };
    if (given.instructions !== undefined) session.instructions = given.instructions;
    if (given.tools !== undefined) session.tools = given.tools;

    if (given.audio) {
      const audio: Record<string, unknown> = {};
      if (given.audio.input) {
        const input: Record<string, unknown> = {};
        if (given.audio.input.format !== undefined) input.format = given.audio.input.format;
        if ('turn_detection' in given.audio.input) {
          input.turn_detection = given.audio.input.turn_detection;
        }
        if ('transcription' in given.audio.input) {
          input.transcription = given.audio.input.transcription;
        }
        audio.input = input;
      }
      if (given.audio.output) {
        const output: Record<string, unknown> = {};
        if (given.audio.output.format !== undefined) output.format = given.audio.output.format;
        if (given.audio.output.voice) output.voice = given.audio.output.voice;
        audio.output = output;
      }
      session.audio = audio;
    }

    const model = this.realtimeModel as RealtimeModel;
    session.fish = {
      clock: model.fishClock,
      ...(model.fishLanguage === undefined ? {} : { language: model.fishLanguage }),
    };
    return {
      type: 'session.update',
      event_id: event.event_id ?? shortuuid('session_update_'),
      session,
    } as realtime.SessionUpdateEvent;
  }

  protected override async createWsConn(): Promise<WebSocket> {
    const opts = this.realtimeOptions;
    const url = realtime.processBaseURL({
      baseURL: opts.baseURL,
      model: opts.model,
      isAzure: false,
    });
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, {
        headers: { Authorization: `Bearer ${opts.apiKey}`, 'User-Agent': USER_AGENT },
      });
      let waiting = true;
      const fail = (error: Error) => {
        if (!waiting) return;
        waiting = false;
        clearTimeout(timeout);
        reject(error);
      };
      const timeout = setTimeout(() => {
        fail(new APITimeoutError({ message: 'Fish Audio Realtime API connection timed out' }));
        ws.terminate();
      }, opts.connOptions.timeoutMs);
      ws.once('open', () => {
        if (!waiting) return;
        waiting = false;
        clearTimeout(timeout);
        resolve(ws);
      });
      ws.once('unexpected-response', (_request, response: IncomingMessage) => {
        const statusCode = response.statusCode ?? -1;
        const reason = REFUSALS[statusCode];
        const code = response.headers['x-fish-error-code'];
        fail(
          new APIStatusError({
            message: reason
              ? `Fish Audio Realtime API refused the connection: ${reason} (${String(code)})`
              : `Fish Audio Realtime API refused the connection: ${statusCode}`,
            options: {
              statusCode,
              body: reason ? { code: typeof code === 'string' ? code : null } : null,
              retryable: reason === undefined,
            },
          }),
        );
        ws.terminate();
      });
      ws.once('error', (error) =>
        fail(
          new APIConnectionError({
            message: `Fish Audio Realtime API connection failed: ${error.message}`,
          }),
        ),
      );
      ws.once('close', () =>
        fail(new APIConnectionError({ message: 'Fish Audio Realtime API connection closed' })),
      );
    });
  }

  protected override handleConversationItemCreated(
    event: realtime.ConversationItemCreatedEvent,
  ): void {
    const itemId = event.item.id;
    const fromClient = itemId ? this.clientItemIds.delete(itemId) : false;
    const turnDetection = this.realtimeOptions.turnDetection;
    const serverAnswers = turnDetection !== null && turnDetection?.create_response !== false;
    if (
      serverAnswers &&
      !fromClient &&
      this.pendingCallIds.size > 0 &&
      event.item.type === 'message' &&
      event.item.role === 'user'
    ) {
      this.userTurnAfterToolCall = true;
    }
    const previousItemId =
      event.previous_item_id == null
        ? this.remoteChatCtx.toChatCtx().items.at(-1)?.id ?? ''
        : event.previous_item_id;
    super.handleConversationItemCreated({ ...event, previous_item_id: previousItemId });
  }

  protected override async createChatCtxUpdateEvents(
    chatCtx: llm.ChatContext,
    addMockAudio: boolean = false,
  ): Promise<(realtime.ConversationItemCreateEvent | realtime.ConversationItemDeleteEvent)[]> {
    const events = await super.createChatCtxUpdateEvents(chatCtx, addMockAudio);
    for (const event of events) {
      if (event.type !== 'conversation.item.create') continue;
      const item = chatCtx.getById(event.item.id);
      if (item instanceof llm.FunctionCall || item instanceof llm.FunctionCallOutput) {
        (event.item as realtime.FunctionCallItem | realtime.FunctionCallOutputItem).call_id =
          item.callId;
      }
      if (item instanceof llm.FunctionCallOutput) this.pendingCallIds.delete(item.callId);
    }
    return events;
  }

  override async updateChatCtx(chatCtx: llm.ChatContext): Promise<void> {
    try {
      await super.updateChatCtx(chatCtx);
    } finally {
      if (this.activeResponseId === undefined && this.pendingCallIds.size === 0) {
        try {
          this.replayDeferred();
        } catch (error) {
          if (error instanceof APIError) this.emitError({ error, recoverable: false });
          else throw error;
        }
      }
    }
  }

  override async truncate(options: {
    messageId: string;
    audioEndMs: number;
    modalities?: realtime.Modality[];
    audioTranscript?: string;
  }): Promise<void> {
    if ((options.modalities?.includes('audio') ?? true) && options.audioEndMs <= 0) {
      const read = Boolean(options.audioTranscript);
      if (this.activeItemIds.has(options.messageId) && !read) {
        this.unheardItemIds.add(options.messageId);
      }
      const serverCuts =
        this.activeItemIds.has(options.messageId) || this.cutItemIds.has(options.messageId);
      this.cutItemIds.delete(options.messageId);
      if (serverCuts || read) return;
    }
    await super.truncate(options);
  }

  protected override hasInflightResponse(): boolean {
    return super.hasInflightResponse() || this.deferredResponseIds.size > 0;
  }

  override async interrupt(): Promise<void> {
    await super.interrupt();
    if (this.deferredResponseIds.size === 0) return;
    const dropped = this.deferredResponseIds;
    for (const responseId of dropped) {
      this.droppedReplies.set(responseId, []);
      this.skipsToolWait.delete(responseId);
    }
    const held = this.deferredEvents;
    this.deferredEvents = held.filter(({ responseId }) => !dropped.has(responseId));
    this.deferredResponseIds = new Set();
    for (const deferred of held) {
      if (dropped.has(deferred.responseId)) this.dropEvent(deferred.responseId, deferred.event);
    }
  }

  private deleteItem(itemId: string): void {
    this.sendEvent({
      type: 'conversation.item.delete',
      item_id: itemId,
      event_id: shortuuid('chat_ctx_delete_'),
    });
  }

  private failWaitingReply(event: realtime.ResponseCreatedEvent): void {
    this.rejectPendingResponse(
      event.response.metadata?.client_event_id,
      new llm.RealtimeError('generateReply interrupted'),
    );
  }

  private dropEvent(responseId: string, event: unknown): void {
    const typed = event as { type?: string };
    if (typed.type === 'response.created') {
      this.failWaitingReply(event as realtime.ResponseCreatedEvent);
    } else if (typed.type === 'response.output_item.added') {
      const added = event as realtime.ResponseOutputItemAddedEvent;
      if (added.item.type === 'message' && added.item.id) {
        this.droppedReplies.get(responseId)?.push(added.item.id);
      }
    } else if (typed.type === 'response.done') {
      const done = event as realtime.ResponseDoneEvent;
      const itemIds = this.droppedReplies.get(responseId) ?? [];
      this.droppedReplies.delete(responseId);
      if (done.response.status === 'completed') itemIds.forEach((id) => this.deleteItem(id));
    }
  }

  private defer<T>(responseId: string | undefined, handler: (event: T) => void, event: T): boolean {
    if (responseId && this.droppedReplies.has(responseId)) {
      this.dropEvent(responseId, event);
      return true;
    }
    if (!responseId || !this.deferredResponseIds.has(responseId)) return false;
    this.deferredEvents.push({
      responseId,
      handler: handler as (event: never) => void,
      event,
    });
    return true;
  }

  private replayDeferred(): void {
    const events = this.deferredEvents;
    this.deferredEvents = [];
    this.deferredResponseIds.clear();
    const cancelled = new Set(
      events
        .filter(
          ({ event }) =>
            (event as { type?: string }).type === 'response.done' &&
            (event as realtime.ResponseDoneEvent).response.status === 'cancelled',
        )
        .map(({ responseId }) => responseId),
    );
    cancelled.forEach((id) => this.skipsToolWait.delete(id));
    const failed = new Set<string>();
    for (const { responseId, handler, event } of events) {
      if (cancelled.has(responseId)) {
        if ((event as { type?: string }).type === 'response.created') {
          this.failWaitingReply(event as realtime.ResponseCreatedEvent);
        }
        continue;
      }
      try {
        handler(event as never);
      } catch (error) {
        if (error instanceof APIError && !error.retryable) throw error;
        if (!failed.has(responseId)) {
          failed.add(responseId);
          log().error({ error, responseId }, 'failed to replay a Fish Audio response event');
        }
      }
    }
  }

  protected override handleResponseCreated(event: realtime.ResponseCreatedEvent): void {
    const responseId = event.response.id;
    let skipsToolWait = responseId ? this.skipsToolWait.get(responseId) : undefined;
    if (skipsToolWait === undefined) {
      skipsToolWait =
        this.userTurnAfterToolCall ||
        this.isResponseCreatePending(event.response.metadata?.client_event_id);
      this.userTurnAfterToolCall = false;
      if (responseId) this.skipsToolWait.set(responseId, skipsToolWait);
    }
    const held =
      this.activeResponseId !== undefined || (this.pendingCallIds.size > 0 && !skipsToolWait);
    if (held && responseId) {
      this.deferredResponseIds.add(responseId);
      this.defer(responseId, (heldEvent) => this.handleResponseCreated(heldEvent), event);
      return;
    }
    this.activeResponseId = responseId;
    super.handleResponseCreated(event);
  }

  protected override handleResponseOutputItemAdded(
    event: realtime.ResponseOutputItemAddedEvent,
  ): void {
    if (this.defer(event.response_id, (held) => this.handleResponseOutputItemAdded(held), event)) {
      return;
    }
    if (
      event.response_id === this.activeResponseId &&
      event.item.type === 'message' &&
      event.item.id
    ) {
      this.activeItemIds.add(event.item.id);
    }
    super.handleResponseOutputItemAdded(event);
  }

  protected override handleResponseContentPartAdded(
    event: realtime.ResponseContentPartAddedEvent,
  ): void {
    if (this.defer(event.response_id, (held) => this.handleResponseContentPartAdded(held), event))
      return;
    super.handleResponseContentPartAdded(event);
  }

  protected override handleResponseContentPartDone(
    event: realtime.ResponseContentPartDoneEvent,
  ): void {
    if (this.defer(event.response_id, (held) => this.handleResponseContentPartDone(held), event))
      return;
    super.handleResponseContentPartDone(event);
  }

  protected override handleResponseTextDelta(event: realtime.ResponseTextDeltaEvent): void {
    if (this.defer(event.response_id, (held) => this.handleResponseTextDelta(held), event)) return;
    super.handleResponseTextDelta(event);
  }

  protected override handleResponseTextDone(event: realtime.ResponseTextDoneEvent): void {
    if (this.defer(event.response_id, (held) => this.handleResponseTextDone(held), event)) return;
    super.handleResponseTextDone(event);
  }

  protected override handleResponseAudioTranscriptDelta(
    event: realtime.ResponseAudioTranscriptDeltaEvent,
  ): void {
    if (
      this.defer(event.response_id, (held) => this.handleResponseAudioTranscriptDelta(held), event)
    ) {
      return;
    }
    super.handleResponseAudioTranscriptDelta(event);
  }

  protected override handleResponseAudioTranscriptDone(
    event: realtime.ResponseAudioTranscriptDoneEvent,
  ): void {
    if (
      this.defer(event.response_id, (held) => this.handleResponseAudioTranscriptDone(held), event)
    ) {
      return;
    }
    super.handleResponseAudioTranscriptDone(event);
  }

  protected override handleResponseAudioDelta(event: realtime.ResponseAudioDeltaEvent): void {
    if (this.defer(event.response_id, (held) => this.handleResponseAudioDelta(held), event)) return;
    super.handleResponseAudioDelta(event);
  }

  protected override handleResponseAudioDone(event: realtime.ResponseAudioDoneEvent): void {
    if (this.defer(event.response_id, (held) => this.handleResponseAudioDone(held), event)) return;
    super.handleResponseAudioDone(event);
  }

  protected override handleResponseOutputItemDone(
    event: realtime.ResponseOutputItemDoneEvent,
  ): void {
    if (this.defer(event.response_id, (held) => this.handleResponseOutputItemDone(held), event))
      return;
    if (
      event.item.type === 'function_call' &&
      event.item.call_id &&
      event.response_id === this.activeResponseId &&
      !(this.currentGeneration instanceof realtime.DiscardedGeneration)
    ) {
      this.pendingCallIds.add(event.item.call_id);
      this.userTurnAfterToolCall = false;
    }
    super.handleResponseOutputItemDone(event);
  }

  protected override handleResponseDone(event: realtime.ResponseDoneEvent): void {
    const responseId = event.response.id;
    if (responseId && this.droppedReplies.has(responseId)) {
      this.dropEvent(responseId, event);
      return;
    }
    if (this.defer(responseId, (held) => this.handleResponseDone(held), event)) {
      if (this.activeResponseId === undefined && this.pendingCallIds.size > 0) {
        this.pendingCallIds.clear();
        this.replayDeferred();
      }
      return;
    }
    if (responseId) this.skipsToolWait.delete(responseId);
    // a stray response.done (one can arrive around an interruption) must not end the response
    // being spoken: the base handler closes the current generation without checking its ID
    if (responseId !== this.activeResponseId) return;
    try {
      super.handleResponseDone(event);
    } finally {
      this.activeResponseId = undefined;
      if (event.response.status === 'cancelled') {
        this.cutItemIds = new Set(this.activeItemIds);
      } else if (event.response.status === 'completed') {
        for (const itemId of this.unheardItemIds) {
          if (this.activeItemIds.has(itemId)) this.deleteItem(itemId);
        }
      }
      this.activeItemIds.clear();
      this.unheardItemIds.clear();
      this.replayDeferred();
    }
  }
}
