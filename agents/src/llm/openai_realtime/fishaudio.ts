// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { APIError } from '../../_exceptions.js';
import { log } from '../../log.js';
import { shortuuid } from '../../utils.js';
import * as llm from '../index.js';
import type * as apiProto from './api_proto.js';
import {
  DiscardedGeneration,
  RealtimeSession as OpenAIRealtimeSession,
  type RealtimeModel,
} from './realtime_model.js';

export type FishRealtimeClock = 'input' | 'wall';

export const FISH_DEFAULT_VOICE = '';

export function fishDefaultTurnDetection(): apiProto.TurnDetectionType {
  return { type: 'semantic_vad' };
}

export function fishInputTranscription(enabled: boolean): apiProto.InputAudioTranscription | null {
  return enabled ? ({} as apiProto.InputAudioTranscription) : null;
}

export function applyFishCapabilities(
  model: RealtimeModel,
  options: { turnDetectionGiven: boolean },
): void {
  model.capabilities.autoToolReplyGeneration = true;
  model.capabilities.perResponseToolChoice = false;
  model.capabilities.canDisableTurnDetection = !options.turnDetectionGiven;
}

type DeferredEvent = {
  responseId: string;
  handler: (event: never) => void;
  event: unknown;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type RealtimeSessionConstructor = new (...args: any[]) => OpenAIRealtimeSession;

type FishRealtimeSessionConstructor<TBase extends RealtimeSessionConstructor> = new (
  ...args: ConstructorParameters<TBase>
) => InstanceType<TBase> & { readonly awaitingToolContinuation: boolean };

/** Add the Fish Audio protocol behavior to an OpenAI-compatible session. @internal */
export function withFishRealtimeSession<TBase extends RealtimeSessionConstructor>(
  Base: TBase,
): FishRealtimeSessionConstructor<TBase> {
  class FishRealtimeSessionMixin extends Base {
    private activeResponseId?: string;
    private deferredResponseIds = new Set<string>();
    private deferredEvents: DeferredEvent[] = [];
    private pendingCallIds = new Set<string>();
    private awaitingContinuation = false;
    private userTurnAfterToolCall = false;
    private skipsToolWait = new Map<string, boolean>();
    private clientItemIds = new Set<string>();
    private droppedReplies = new Map<string, string[]>();
    private activeItemIds = new Set<string>();
    private cutItemIds = new Set<string>();
    private unheardItemIds = new Set<string>();

    // TypeScript requires this exact constructor shape for mixin classes.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    constructor(...args: any[]) {
      super(...args);
      this.on('openai_server_event_received', (event) => {
        if (event.type === 'session.created') {
          log().debug({ sessionId: event.session.id }, 'Fish Audio realtime session created');
        }
      });
    }

    protected get fishClock(): FishRealtimeClock {
      return 'wall';
    }

    protected get fishLanguage(): string | undefined {
      return undefined;
    }

    protected override resetInputTurnState(): void {
      super.resetInputTurnState();
      this.activeResponseId = undefined;
      this.deferredResponseIds.clear();
      this.deferredEvents = [];
      this.pendingCallIds.clear();
      this.awaitingContinuation = false;
      this.userTurnAfterToolCall = false;
      this.skipsToolWait.clear();
      this.clientItemIds.clear();
      this.droppedReplies.clear();
      this.activeItemIds.clear();
      this.cutItemIds.clear();
      this.unheardItemIds.clear();
    }

    override sendEvent(event: apiProto.ClientEvent): void {
      if (event.type === 'conversation.item.create' && event.item.id) {
        this.clientItemIds.add(event.item.id);
      }
      super.sendEvent(event);
    }

    protected override createSessionUpdateEvent(): apiProto.SessionUpdateEvent {
      return this.wrapSessionUpdate(super.createSessionUpdateEvent());
    }

    protected override createToolsUpdateEvent(tools: llm.ToolContext): apiProto.SessionUpdateEvent {
      return this.wrapSessionUpdate(super.createToolsUpdateEvent(tools));
    }

    override async updateInstructions(instructions: string): Promise<void> {
      this.sendEvent(
        this.wrapSessionUpdate({
          type: 'session.update',
          event_id: shortuuid('instructions_update_'),
          session: { type: 'realtime', instructions },
        }),
      );
      this.instructions = instructions;
    }

    private wrapSessionUpdate(event: apiProto.SessionUpdateEvent): apiProto.SessionUpdateEvent {
      const given = event.session;
      const session: Record<string, unknown> = { type: 'realtime' };
      if (given.instructions !== undefined) session.instructions = given.instructions;
      if (given.tools !== undefined) session.tools = given.tools;
      if (given.output_modalities !== undefined) {
        session.output_modalities = given.output_modalities;
      }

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

      session.fish = {
        clock: this.fishClock,
        ...(this.fishLanguage === undefined ? {} : { language: this.fishLanguage }),
      };
      return {
        type: 'session.update',
        event_id: event.event_id ?? shortuuid('session_update_'),
        session,
      } as apiProto.SessionUpdateEvent;
    }

    protected override handleConversationItemCreated(
      event: apiProto.ConversationItemCreatedEvent,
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
    ): Promise<(apiProto.ConversationItemCreateEvent | apiProto.ConversationItemDeleteEvent)[]> {
      const events = await super.createChatCtxUpdateEvents(chatCtx, addMockAudio);
      for (const event of events) {
        if (event.type !== 'conversation.item.create') continue;
        const item = chatCtx.getById(event.item.id);
        if (item instanceof llm.FunctionCall || item instanceof llm.FunctionCallOutput) {
          (event.item as apiProto.FunctionCallItem | apiProto.FunctionCallOutputItem).call_id =
            item.callId;
        }
        if (item instanceof llm.FunctionCallOutput && this.pendingCallIds.has(item.callId)) {
          this.pendingCallIds.delete(item.callId);
          if (this.pendingCallIds.size === 0) this.awaitingContinuation = true;
        }
      }
      return events;
    }

    get awaitingToolContinuation(): boolean {
      return (
        this.awaitingContinuation ||
        this.pendingCallIds.size > 0 ||
        this.deferredResponseIds.size > 0
      );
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
      modalities?: apiProto.Modality[];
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
      this.awaitingContinuation = false;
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

    private failWaitingReply(event: apiProto.ResponseCreatedEvent): void {
      this.rejectPendingResponse(
        event.response.metadata?.client_event_id,
        new llm.RealtimeError('generateReply interrupted'),
      );
    }

    private dropEvent(responseId: string, event: unknown): void {
      const typed = event as { type?: string };
      if (typed.type === 'response.created') {
        this.failWaitingReply(event as apiProto.ResponseCreatedEvent);
      } else if (typed.type === 'response.output_item.added') {
        const added = event as apiProto.ResponseOutputItemAddedEvent;
        if (added.item.type === 'message' && added.item.id) {
          this.droppedReplies.get(responseId)?.push(added.item.id);
        }
      } else if (typed.type === 'response.done') {
        const done = event as apiProto.ResponseDoneEvent;
        const itemIds = this.droppedReplies.get(responseId) ?? [];
        this.droppedReplies.delete(responseId);
        if (done.response.status === 'completed') itemIds.forEach((id) => this.deleteItem(id));
      }
    }

    private defer<T>(
      responseId: string | undefined,
      handler: (event: T) => void,
      event: T,
    ): boolean {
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
              (event as apiProto.ResponseDoneEvent).response.status === 'cancelled',
          )
          .map(({ responseId }) => responseId),
      );
      cancelled.forEach((id) => this.skipsToolWait.delete(id));
      const failed = new Set<string>();
      for (const { responseId, handler, event } of events) {
        if (cancelled.has(responseId)) {
          if ((event as { type?: string }).type === 'response.created') {
            this.failWaitingReply(event as apiProto.ResponseCreatedEvent);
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

    protected override handleResponseCreated(event: apiProto.ResponseCreatedEvent): void {
      this.awaitingContinuation = false;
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
      event: apiProto.ResponseOutputItemAddedEvent,
    ): void {
      if (
        this.defer(event.response_id, (held) => this.handleResponseOutputItemAdded(held), event)
      ) {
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
      event: apiProto.ResponseContentPartAddedEvent,
    ): void {
      if (this.defer(event.response_id, (held) => this.handleResponseContentPartAdded(held), event))
        return;
      super.handleResponseContentPartAdded(event);
    }

    protected override handleResponseContentPartDone(
      event: apiProto.ResponseContentPartDoneEvent,
    ): void {
      if (this.defer(event.response_id, (held) => this.handleResponseContentPartDone(held), event))
        return;
      super.handleResponseContentPartDone(event);
    }

    protected override handleResponseTextDelta(event: apiProto.ResponseTextDeltaEvent): void {
      if (this.defer(event.response_id, (held) => this.handleResponseTextDelta(held), event))
        return;
      super.handleResponseTextDelta(event);
    }

    protected override handleResponseTextDone(event: apiProto.ResponseTextDoneEvent): void {
      if (this.defer(event.response_id, (held) => this.handleResponseTextDone(held), event)) return;
      super.handleResponseTextDone(event);
    }

    protected override handleResponseAudioTranscriptDelta(
      event: apiProto.ResponseAudioTranscriptDeltaEvent,
    ): void {
      if (
        this.defer(
          event.response_id,
          (held) => this.handleResponseAudioTranscriptDelta(held),
          event,
        )
      ) {
        return;
      }
      super.handleResponseAudioTranscriptDelta(event);
    }

    protected override handleResponseAudioTranscriptDone(
      event: apiProto.ResponseAudioTranscriptDoneEvent,
    ): void {
      if (
        this.defer(event.response_id, (held) => this.handleResponseAudioTranscriptDone(held), event)
      ) {
        return;
      }
      super.handleResponseAudioTranscriptDone(event);
    }

    protected override handleResponseAudioDelta(event: apiProto.ResponseAudioDeltaEvent): void {
      if (this.defer(event.response_id, (held) => this.handleResponseAudioDelta(held), event))
        return;
      super.handleResponseAudioDelta(event);
    }

    protected override handleResponseAudioDone(event: apiProto.ResponseAudioDoneEvent): void {
      if (this.defer(event.response_id, (held) => this.handleResponseAudioDone(held), event))
        return;
      super.handleResponseAudioDone(event);
    }

    protected override handleResponseOutputItemDone(
      event: apiProto.ResponseOutputItemDoneEvent,
    ): void {
      if (this.defer(event.response_id, (held) => this.handleResponseOutputItemDone(held), event))
        return;
      if (
        event.item.type === 'function_call' &&
        event.item.call_id &&
        event.response_id === this.activeResponseId &&
        !(this.currentGeneration instanceof DiscardedGeneration)
      ) {
        this.pendingCallIds.add(event.item.call_id);
        this.userTurnAfterToolCall = false;
      }
      super.handleResponseOutputItemDone(event);
    }

    protected override handleResponseDone(event: apiProto.ResponseDoneEvent): void {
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

  return FishRealtimeSessionMixin as unknown as FishRealtimeSessionConstructor<TBase>;
}

/** Shared session engine for the Fish Audio Realtime protocol. @internal */
export class FishRealtimeSession extends withFishRealtimeSession(OpenAIRealtimeSession) {}
