// SPDX-FileCopyrightText: 2024 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { llm, log } from '@livekit/agents';
import { realtime } from '@livekit/agents-plugin-openai';
import {
  XaiInputTurnTracker,
  type XaiServerEventLike,
} from '@livekit/agents/llm/openai_realtime/xai_turn_tracker';

const {
  DiscardedGeneration,
  RealtimeModel: OpenAIRealtimeModel,
  RealtimeSession: OpenAIRealtimeSession,
} = realtime;
type OpenAIRealtimeModelOptions = ConstructorParameters<typeof OpenAIRealtimeModel>[0];

const XAI_BASE_URL = 'wss://api.x.ai/v1';
// Ref: python livekit-plugins/livekit-plugins-xai/livekit/plugins/xai/realtime/realtime_model.py - 32 lines
const DEFAULT_MODEL: GrokRealtimeModels = 'grok-voice-think-fast-1.0';
const DEFAULT_VOICE = 'ara';

const XAI_DEFAULT_TURN_DETECTION = {
  type: 'server_vad' as const,
  threshold: 0.5,
  prefix_padding_ms: 300,
  silence_duration_ms: 200,
  create_response: true,
  interrupt_response: true,
};

export type GrokVoices = 'eve' | 'ara' | 'rex' | 'sal' | 'leo';

// Ref: python livekit-plugins/livekit-plugins-xai/livekit/plugins/xai/types.py - 39-42 lines
export type GrokRealtimeModels =
  | 'grok-voice-latest'
  | 'grok-voice-3.0'
  | 'grok-voice-fast-1.0'
  | 'grok-voice-think-fast-1.0';

export interface RealtimeModelOptions extends Omit<OpenAIRealtimeModelOptions, 'model'> {
  model?: GrokRealtimeModels | string;
  voice?: GrokVoices | string;
  apiKey?: string;
}

/**
 * xAI Grok Voice Agent API model, ready to pass to `AgentSession`.
 *
 * Produces audio directly, so a separate TTS plugin is not required for `session.say()`.
 *
 * @public
 */
export class RealtimeModel extends OpenAIRealtimeModel {
  override label(): string {
    return 'xai.RealtimeModel';
  }

  /**
   * Creates an xAI Grok Voice Agent API client.
   *
   * @param options - Model configuration:
   * - `model`: Grok voice model ID. Defaults to `grok-voice-think-fast-1.0`.
   * - `voice`: Voice used for audio responses. Defaults to `ara`.
   * - `apiKey`: xAI API key. When omitted, reads `XAI_API_KEY`.
   * - `baseURL`: Base URL of the xAI Realtime API. Defaults to `wss://api.x.ai/v1`.
   * - `turnDetection`: Server-side turn detection. Defaults to server VAD with a `0.5`
   *   threshold, `300` ms prefix padding, and `200` ms silence duration.
   * - `inputAudioTranscription`: Input transcription configuration. xAI transcription updates
   *   are emitted as interim, non-final transcripts until the turn is committed.
   * - `reasoning`: Reasoning configuration. When omitted, the server default applies.
   * - `speed`: Audio playback speed multiplier. Defaults to `1.0`.
   * - `maxSessionDuration`: Milliseconds before recycling the connection. Defaults to 20 minutes.
   *   Set to `null` to disable recycling.
   * - `connOptions`: Retry, backoff, and connection settings.
   *
   * @throws Error if an API key cannot be resolved.
   *
   * @example
   * ```ts
   * import { voice } from '@livekit/agents';
   * import { realtime } from '@livekit/agents-plugin-xai';
   *
   * const session = new voice.AgentSession({
   *   llm: new realtime.RealtimeModel({ voice: 'ara' }),
   * });
   * ```
   */
  constructor(options: RealtimeModelOptions = {}) {
    super({
      baseURL: XAI_BASE_URL,
      model: DEFAULT_MODEL,
      voice: options.voice || DEFAULT_VOICE,
      apiKey: options.apiKey || process.env.XAI_API_KEY,
      modalities: ['audio', 'text'],
      turnDetection: XAI_DEFAULT_TURN_DETECTION,
      ...options,
    });
    this.capabilities.perResponseToolChoice = false;
  }

  override session(options?: llm.RealtimeSessionOptions): RealtimeSession {
    return new RealtimeSession(this, options);
  }
}

export class RealtimeSession extends OpenAIRealtimeSession {
  private readonly tracksInputTurns: boolean;
  private readonly inputTurns: XaiInputTurnTracker;
  private responseSpoke = false;

  constructor(realtimeModel: realtime.RealtimeModel, options?: llm.RealtimeSessionOptions) {
    super(realtimeModel, options);
    this.tracksInputTurns = realtimeModel.capabilities.userTranscription;
    this.inputTurns = new XaiInputTurnTracker({
      tracksInputTurns: this.tracksInputTurns,
      hasRemoteItem: (itemId) => this.remoteChatCtx.get(itemId) !== null,
      resolveDeletedItemId: (itemId) => this.resolveDeletedItemId(itemId),
      onFlush: (event) => {
        const remoteItem = this.remoteChatCtx.get(event.item_id)?.item;
        if (remoteItem instanceof llm.ChatMessage) {
          remoteItem.content = remoteItem.content.filter((content) => typeof content !== 'string');
        }
        super.handleConversationItemInputAudioTranscriptionCompleted(event);
      },
    });
    this.on('openai_server_event_received', this.onServerEvent);
    if (this.tracksInputTurns) {
      this.on('openai_client_event_queued', this.onClientEvent);
    }
  }

  private get pendingTranscription():
    | realtime.ConversationItemInputAudioTranscriptionCompletedEvent
    | undefined {
    return this.inputTurns.pending;
  }

  private readonly onClientEvent = (command: realtime.ClientEvent): void => {
    this.inputTurns.onClientEvent(command);
  };

  private readonly onServerEvent = (event: XaiServerEventLike): void => {
    this.inputTurns.onServerEvent(event);
  };

  protected override resetInputTurnState(): void {
    this.inputTurns.reset();
    super.resetInputTurnState();
    this.responseSpoke = false;
  }

  override async close(): Promise<void> {
    this.off('openai_server_event_received', this.onServerEvent);
    if (this.tracksInputTurns) {
      this.off('openai_client_event_queued', this.onClientEvent);
    }
    this.inputTurns.reset();
    await super.close();
  }

  protected override async createChatCtxUpdateEvents(
    chatCtx: llm.ChatContext,
    addMockAudio: boolean = false,
  ): Promise<(realtime.ConversationItemCreateEvent | realtime.ConversationItemDeleteEvent)[]> {
    const pending = this.pendingTranscription;
    const node = pending ? this.remoteChatCtx.get(pending.item_id) : null;
    if (node && !chatCtx.getById(node.item.id)) {
      chatCtx = chatCtx.copy();
      let index = 0;
      let previous = node._prev;
      while (previous) {
        const previousIndex = chatCtx.indexById(previous.item.id);
        if (previousIndex !== undefined) {
          index = previousIndex + 1;
          break;
        }
        previous = previous._prev;
      }
      chatCtx.items.splice(index, 0, node.item);
    }

    return super.createChatCtxUpdateEvents(chatCtx, addMockAudio);
  }

  private discardAbandonedResponse(flushHeldTurn: boolean): void {
    if (
      !this.currentGeneration ||
      this.responseSpoke ||
      this.currentGeneration instanceof DiscardedGeneration
    ) {
      return;
    }

    log().debug('discarding the response xAI left in flight');
    this.closeCurrentGeneration();
    this.currentGeneration = new DiscardedGeneration();
    try {
      this.inputTurns.onResponseAbandoned(flushHeldTurn);
    } catch (error) {
      log().error({ error }, 'failed to flush pending xAI input transcription on interrupt');
    }
  }

  override async interrupt(): Promise<void> {
    await super.interrupt();
    this.discardAbandonedResponse(true);
  }

  protected override handleResponseCreated(event: realtime.ResponseCreatedEvent): void {
    this.discardAbandonedResponse(false);
    this.closeCurrentGeneration();
    this.responseSpoke = false;
    super.handleResponseCreated(event);
    this.inputTurns.onResponseCreated(event, this.currentGeneration instanceof DiscardedGeneration);
  }

  protected override handleInputAudioBufferSpeechStarted(
    event: realtime.InputAudioBufferSpeechStartedEvent,
  ): void {
    this.inputTurns.onSpeechStarted(event.item_id);
    super.handleInputAudioBufferSpeechStarted(event);
  }

  protected override handleConversationItemCreated(
    event: realtime.ConversationItemCreatedEvent,
  ): void {
    this.inputTurns.onConversationItemCreated(event);

    let previousItemId = event.previous_item_id;
    if (previousItemId && !this.remoteChatCtx.get(previousItemId)) {
      log().warn(
        { itemId: event.item.id, previousItemId },
        'xAI placed a chat history item after an unknown item; appended it instead',
      );
      previousItemId = '';
    }

    if (!previousItemId) {
      previousItemId = this.remoteChatCtx.toChatCtx().items.at(-1)?.id ?? '';
    }
    super.handleConversationItemCreated({ ...event, previous_item_id: previousItemId });

    if (event.item.id) {
      const deferredTranscript = this.inputTurns.consumePendingRemoteTranscript(event.item.id);
      if (deferredTranscript !== undefined) {
        this.applyRemoteTranscript(event.item.id, deferredTranscript);
      }
    }
  }

  protected override handleConversationItemInputAudioTranscriptionCompleted(
    event: realtime.ConversationItemInputAudioTranscriptionCompletedEvent,
  ): void {
    if (event.status !== 'in_progress') {
      this.clearAccumulator(event.item_id, event.content_index ?? 0);
    }
    this.inputTurns.onTranscriptionCompleted(event, () => {
      this.emit('input_audio_transcription_completed', {
        itemId: event.item_id,
        transcript: event.transcript,
        isFinal: false,
      });
    });
  }

  /** @internal */
  protected override handleConversationItemInputAudioTranscriptionFailed(
    event: realtime.ConversationItemInputAudioTranscriptionFailedEvent,
  ): void {
    const partial = this.clearAccumulator(event.item_id, event.content_index ?? 0);
    const shouldFlushFallback = this.inputTurns.beforeTranscriptionFailed(
      event.item_id,
      partial !== undefined,
    );
    super.handleConversationItemInputAudioTranscriptionFailed(event);
    if (partial !== undefined) {
      this.applyRemoteTranscript(event.item_id, partial);
      this.emit('input_audio_transcription_completed', {
        itemId: event.item_id,
        transcript: partial,
        isFinal: true,
        replacesExisting: true,
      });
    } else if (shouldFlushFallback) {
      this.inputTurns.flush();
    }
  }

  private applyRemoteTranscript(itemId: string, transcript: string): void {
    const remoteItem = this.remoteChatCtx.get(itemId)?.item;
    if (remoteItem instanceof llm.ChatMessage) {
      remoteItem.content = [
        ...remoteItem.content.filter((content) => typeof content !== 'string'),
        transcript,
      ];
    } else if (!remoteItem) {
      this.inputTurns.recordPendingRemoteTranscript(itemId, transcript);
    }
  }

  private flushInputTranscription(): void {
    this.inputTurns.flush();
  }

  protected override handleResponseAudioDelta(event: realtime.ResponseAudioDeltaEvent): void {
    if (!this.inputTurns.shouldAcceptResponseDelta(event.response_id)) {
      return;
    }
    this.responseSpoke = true;
    this.flushInputTranscription();
    super.handleResponseAudioDelta(event);
  }

  protected override handleResponseTextDelta(event: realtime.ResponseTextDeltaEvent): void {
    if (!this.inputTurns.shouldAcceptResponseDelta(event.response_id)) {
      return;
    }
    this.responseSpoke = true;
    this.flushInputTranscription();
    super.handleResponseTextDelta(event);
  }

  /** @internal */
  protected override get replacesInputTranscriptOnComplete(): boolean {
    return true;
  }
}
