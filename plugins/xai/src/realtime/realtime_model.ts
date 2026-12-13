// SPDX-FileCopyrightText: 2024 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { llm, log } from '@livekit/agents';
import { realtime } from '@livekit/agents-plugin-openai';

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
  private pendingTranscription?: realtime.ConversationItemInputAudioTranscriptionCompletedEvent;
  private responseSpoke = false;
  // xAI does not echo response.metadata.client_event_id on response.created, so
  // serialize generateReply calls and track the single in-flight response.create ID.
  private pendingResponseCreateId?: string;
  private generateReplyInFlight = false;
  private generateReplyWaiters: Array<{
    resolve: () => void;
    reject: (err: Error) => void;
  }> = [];
  private isClosed = false;

  protected override resetInputTurnState(): void {
    this.pendingResponseCreateId = undefined;
    this.flushInputTranscription();
    super.resetInputTurnState();
    this.responseSpoke = false;
  }

  override async close(): Promise<void> {
    this.isClosed = true;
    this.pendingResponseCreateId = undefined;
    const waiters = this.generateReplyWaiters.splice(0);
    for (const waiter of waiters) {
      waiter.reject(new Error('Session closed'));
    }
    this.flushInputTranscription();
    await super.close();
  }

  override sendEvent(command: realtime.ClientEvent): void {
    if (command.type === 'response.create') {
      const clientEventId = command.response?.metadata?.client_event_id;
      if (clientEventId) {
        this.pendingResponseCreateId = clientEventId;
      }
    }
    super.sendEvent(command);
  }

  override async generateReply(
    instructions?: string,
    options: { signal?: AbortSignal; toolChoice?: llm.ToolChoice; tools?: llm.ToolContext } = {},
  ): Promise<llm.GenerationCreatedEvent> {
    if (this.isClosed) {
      throw new Error('Session closed');
    }
    if (options.signal?.aborted) {
      throw new Error('generateReply aborted');
    }

    if (this.generateReplyInFlight) {
      await new Promise<void>((resolve, reject) => {
        const waiter = {
          resolve: () => {
            options.signal?.removeEventListener('abort', onQueueAbort);
            resolve();
          },
          reject: (err: Error) => {
            options.signal?.removeEventListener('abort', onQueueAbort);
            reject(err);
          },
        };
        const onQueueAbort = () => {
          const idx = this.generateReplyWaiters.indexOf(waiter);
          if (idx !== -1) {
            this.generateReplyWaiters.splice(idx, 1);
          }
          reject(new Error('generateReply aborted'));
        };
        options.signal?.addEventListener('abort', onQueueAbort, { once: true });
        this.generateReplyWaiters.push(waiter);
      });
    } else {
      this.generateReplyInFlight = true;
    }

    let sentEventId: string | undefined;
    const onAbort = () => {
      if (sentEventId && this.pendingResponseCreateId === sentEventId) {
        this.pendingResponseCreateId = undefined;
      }
    };

    try {
      if (this.isClosed) {
        throw new Error('Session closed');
      }
      if (options.signal?.aborted) {
        throw new Error('generateReply aborted');
      }

      const replyPromise = super.generateReply(instructions, options);
      sentEventId = this.pendingResponseCreateId;
      if (options.signal?.aborted) {
        onAbort();
      } else {
        options.signal?.addEventListener('abort', onAbort, { once: true });
      }
      return await replyPromise;
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
      if (sentEventId && this.pendingResponseCreateId === sentEventId) {
        this.pendingResponseCreateId = undefined;
      }
      const next = this.generateReplyWaiters.shift();
      if (next) {
        next.resolve();
      } else {
        this.generateReplyInFlight = false;
      }
    }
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

  private discardAbandonedResponse(): void {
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
  }

  override async interrupt(): Promise<void> {
    await super.interrupt();
    this.discardAbandonedResponse();
  }

  protected override handleResponseCreated(event: realtime.ResponseCreatedEvent): void {
    this.discardAbandonedResponse();
    this.closeCurrentGeneration();
    this.responseSpoke = false;

    const existingClientEventId = event.response.metadata?.client_event_id;
    let eventToHandle = event;
    if (existingClientEventId) {
      if (this.pendingResponseCreateId === existingClientEventId) {
        this.pendingResponseCreateId = undefined;
      }
    } else if (this.pendingResponseCreateId) {
      const clientEventId = this.pendingResponseCreateId;
      this.pendingResponseCreateId = undefined;
      eventToHandle = {
        ...event,
        response: {
          ...event.response,
          metadata: {
            ...event.response.metadata,
            client_event_id: clientEventId,
          },
        },
      };
    }

    super.handleResponseCreated(eventToHandle);
  }

  protected override handleError(event: realtime.ErrorEvent): void {
    if (event.error.event_id && event.error.event_id === this.pendingResponseCreateId) {
      this.pendingResponseCreateId = undefined;
    }
    super.handleError(event);
  }

  protected override handleInputAudioBufferSpeechStarted(
    event: realtime.InputAudioBufferSpeechStartedEvent,
  ): void {
    if (this.pendingTranscription && this.pendingTranscription.item_id !== event.item_id) {
      this.flushInputTranscription();
    }
    super.handleInputAudioBufferSpeechStarted(event);
  }

  protected override handleConversationItemCreated(
    event: realtime.ConversationItemCreatedEvent,
  ): void {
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
  }

  protected override handleConversationItemInputAudioTranscriptionCompleted(
    event: realtime.ConversationItemInputAudioTranscriptionCompletedEvent,
  ): void {
    if (event.status !== 'in_progress') {
      if (this.pendingTranscription && this.pendingTranscription.item_id !== event.item_id) {
        this.flushInputTranscription();
      }
      this.pendingTranscription = event;
    }

    this.emit('input_audio_transcription_completed', {
      itemId: event.item_id,
      transcript: event.transcript,
      isFinal: false,
    });
  }

  private flushInputTranscription(): void {
    const event = this.pendingTranscription;
    if (!event) return;
    this.pendingTranscription = undefined;

    const remoteItem = this.remoteChatCtx.get(event.item_id)?.item;
    if (remoteItem instanceof llm.ChatMessage) {
      remoteItem.content = remoteItem.content.filter((content) => typeof content !== 'string');
    }
    super.handleConversationItemInputAudioTranscriptionCompleted(event);
  }

  protected override handleResponseAudioDelta(event: realtime.ResponseAudioDeltaEvent): void {
    this.responseSpoke = true;
    this.flushInputTranscription();
    super.handleResponseAudioDelta(event);
  }

  protected override handleResponseTextDelta(event: realtime.ResponseTextDeltaEvent): void {
    this.responseSpoke = true;
    this.flushInputTranscription();
    super.handleResponseTextDelta(event);
  }
}
