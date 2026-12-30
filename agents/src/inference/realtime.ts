// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { type WebSocket } from 'ws';
import * as llm from '../llm/index.js';
import type { TurnDetection as MetaTurnDetection } from '../llm/meta_realtime/api_proto.js';
import type { Delegation } from '../llm/meta_realtime/realtime_model.js';
import type * as apiProto from '../llm/openai_realtime/api_proto.js';
import {
  DiscardedGeneration,
  RealtimeModel as OpenAIRealtimeModel,
  RealtimeSession as OpenAIRealtimeSession,
  processBaseURL,
} from '../llm/openai_realtime/realtime_model.js';
import type { ToolChoice, ToolContext } from '../llm/tool_context.js';
import { log } from '../log.js';
import type { APIConnectOptions } from '../types.js';
import { DEFAULT_API_CONNECT_OPTIONS } from '../types.js';
import { Queue, delay, waitUntilAborted, waitUntilTimeout } from '../utils.js';
import { isDuplexModel } from './duplex.js';
import { MetaRealtimeModel, type MetaRealtimeModelOptions } from './meta_realtime.js';
import {
  type AnyString,
  INFERENCE_PROVIDER_HEADER,
  connectWs,
  createAccessToken,
  getDefaultInferenceUrl,
  resolveCredentials,
} from './utils.js';

export type OpenAIRealtimeModels =
  | 'openai/gpt-realtime'
  | 'openai/gpt-realtime-mini'
  | 'openai/gpt-realtime-2.1'
  | 'openai/gpt-realtime-2.1-mini';

export type GoogleRealtimeModels =
  | 'google/gemini-3.8-live'
  | 'google/gemini-3.8-live-extended-thinking'
  | 'google/gemini-live';

export type XAIRealtimeModels = 'xai/grok-voice' | 'xai/grok-voice-latest' | 'xai/grok-voice-3.0';

export type MetaRealtimeModels = 'meta/muse-realtime-voice-1.0';

export type RealtimeModels =
  | OpenAIRealtimeModels
  | GoogleRealtimeModels
  | XAIRealtimeModels
  | MetaRealtimeModels;

// retired ids the gateway still accepts; they stay realtime so `llm: '...'` keeps working
const DEPRECATED_REALTIME_MODELS: ReadonlyMap<string, RealtimeModels> = new Map([
  ['openai/gpt-realtime-2', 'openai/gpt-realtime-2.1'],
  ['openai/gpt-realtime-1.5', 'openai/gpt-realtime-2.1'],
  ['xai/grok-voice-think-fast-2.0', 'xai/grok-voice-3.0'],
]);

const REALTIME_MODEL_IDS: ReadonlySet<string> = new Set<string>([
  ...([
    'openai/gpt-realtime',
    'openai/gpt-realtime-mini',
    'openai/gpt-realtime-2.1',
    'openai/gpt-realtime-2.1-mini',
    'google/gemini-3.8-live',
    'google/gemini-3.8-live-extended-thinking',
    'google/gemini-live',
    'xai/grok-voice',
    'xai/grok-voice-latest',
    'xai/grok-voice-3.0',
    'meta/muse-realtime-voice-1.0',
  ] satisfies RealtimeModels[]),
  ...DEPRECATED_REALTIME_MODELS.keys(),
]);

/** Whether a realtime model string uses Meta's native protocol instead of OpenAI's. */
export function isMetaRealtimeModel(model: string): model is MetaRealtimeModels {
  return model.startsWith('meta/');
}

/** Whether a LiveKit Inference model string names a realtime (speech-to-speech) model. */
export function isRealtimeModel(model: string): boolean {
  return REALTIME_MODEL_IDS.has(model);
}

const HANDOFF_RESPONSE_GRACE_MS = 1_500;
const HANDOFF_POLL_INTERVAL_MS = 20;

const XAI_DEFAULT_INPUT_AUDIO_TRANSCRIPTION: apiProto.InputAudioTranscription = {
  model: 'grok-transcribe',
};
const XAI_DEFAULT_TURN_DETECTION: apiProto.TurnDetectionType = {
  type: 'server_vad',
  threshold: 0.5,
  prefix_padding_ms: 300,
  silence_duration_ms: 200,
  create_response: true,
  interrupt_response: true,
};

export interface RealtimeModelOptions {
  model: RealtimeModels | AnyString;
  /**
   * @deprecated Provider pinning will no longer be supported on March 1, 2027.
   * Omit this option to let LiveKit route requests and use fallback providers.
   */
  provider?: string;
  baseURL?: string;
  apiKey?: string;
  apiSecret?: string;
  voice?: string;
  modalities?: apiProto.Modality[];
  inputAudioTranscription?: apiProto.InputAudioTranscription | null;
  inputAudioNoiseReduction?: apiProto.NoiseReduction | null;
  turnDetection?: apiProto.TurnDetectionType | MetaTurnDetection | null;
  toolChoice?: ToolChoice;
  speed?: number;
  tracing?: apiProto.TracingConfig | null;
  reasoning?: apiProto.Reasoning;
  maxSessionDuration?: number | null;
  connOptions?: APIConnectOptions;
  language?: string;
  endpointingDelayMs?: number;
  delegation?: Delegation;
  responsesModel?: string;
  responsesInstructions?: string;
  reasoningEffort?: string;
  maxOutputTokens?: number;
  backendDescription?: string;
  delegationInstructions?: string;
  webSearch?: boolean;
}

interface InferenceOptions {
  provider?: string;
  apiKey: string;
  apiSecret: string;
  isXAI: boolean;
}

/** OpenAI-compatible realtime model authenticated through LiveKit Inference. */
export class RealtimeModel extends OpenAIRealtimeModel {
  /** @internal */
  readonly _inferenceOptions!: InferenceOptions;

  override get provider(): string {
    return 'livekit';
  }

  override label(): string {
    return 'inference.RealtimeModel';
  }

  constructor(options: RealtimeModelOptions) {
    if (new.target === RealtimeModel && isMetaRealtimeModel(options.model)) {
      const metaOptions: MetaRealtimeModelOptions = {
        model: options.model,
        provider: options.provider,
        baseURL: options.baseURL,
        apiKey: options.apiKey,
        apiSecret: options.apiSecret,
        voice: options.voice,
        language: options.language,
        turnDetection:
          typeof options.turnDetection === 'string' ? options.turnDetection : undefined,
        endpointingDelayMs: options.endpointingDelayMs,
        delegation: options.delegation,
        responsesModel: options.responsesModel,
        responsesInstructions: options.responsesInstructions,
        reasoningEffort: options.reasoningEffort,
        maxOutputTokens: options.maxOutputTokens,
        backendDescription: options.backendDescription,
        delegationInstructions: options.delegationInstructions,
        webSearch: options.webSearch,
        connOptions: options.connOptions,
      };
      return new MetaRealtimeModel(metaOptions) as unknown as RealtimeModel;
    }
    if (!options.model.includes('/')) {
      throw new Error("model must be provider-prefixed, for example 'openai/gpt-realtime'");
    }
    if (isDuplexModel(options.model)) {
      throw new Error(`${options.model} is a duplex model; use inference.DuplexModel`);
    }
    if (typeof options.turnDetection === 'string') {
      throw new Error('native Muse turn detection requires a meta/ model');
    }
    const replacement = DEPRECATED_REALTIME_MODELS.get(options.model);
    if (replacement) {
      log().warn(
        { model: options.model, replacementModel: replacement, hint: 'use the replacement model' },
        'realtime model is deprecated',
      );
    }

    const credentials = resolveCredentials(options.apiKey, options.apiSecret);
    const isXAI = options.model.startsWith('xai/');
    const isGoogle = options.model.startsWith('google/');
    const turnDetectionWasDefaulted = options.turnDetection === undefined;

    super({
      model: options.model,
      baseURL: options.baseURL || getDefaultInferenceUrl(),
      apiKey: 'livekit-inference',
      ...(options.voice !== undefined ? { voice: options.voice } : isXAI ? { voice: 'eve' } : {}),
      ...(options.modalities !== undefined ? { modalities: options.modalities } : {}),
      ...(options.inputAudioTranscription !== undefined
        ? { inputAudioTranscription: options.inputAudioTranscription }
        : isXAI
          ? { inputAudioTranscription: XAI_DEFAULT_INPUT_AUDIO_TRANSCRIPTION }
          : {}),
      ...(options.inputAudioNoiseReduction !== undefined
        ? { inputAudioNoiseReduction: options.inputAudioNoiseReduction }
        : {}),
      ...(options.turnDetection !== undefined
        ? { turnDetection: options.turnDetection }
        : isXAI
          ? { turnDetection: XAI_DEFAULT_TURN_DETECTION }
          : {}),
      ...(options.toolChoice !== undefined ? { toolChoice: options.toolChoice } : {}),
      ...(options.speed !== undefined ? { speed: options.speed } : {}),
      ...(options.tracing !== undefined ? { tracing: options.tracing } : {}),
      ...(options.reasoning !== undefined ? { reasoning: options.reasoning } : {}),
      ...(options.maxSessionDuration !== undefined
        ? { maxSessionDuration: options.maxSessionDuration }
        : {}),
      connOptions: options.connOptions || DEFAULT_API_CONNECT_OPTIONS,
    });

    if (isXAI) {
      this.capabilities.canDisableTurnDetection = turnDetectionWasDefaulted;
    }
    if (isGoogle) {
      // Gemini Live takes manual turns as activity markers, not commits, so it
      // keeps its own turn detection, as the Google plugin does.
      this.capabilities.canDisableTurnDetection = false;
    }
    this._inferenceOptions = {
      provider: options.provider,
      apiKey: credentials.apiKey,
      apiSecret: credentials.apiSecret,
      isXAI,
    };
  }

  static fromModelString(model: string): RealtimeModel {
    return new RealtimeModel({ model });
  }

  override session(options?: llm.RealtimeSessionOptions): RealtimeSession {
    return new RealtimeSession(this, options);
  }
}

export class RealtimeSession extends OpenAIRealtimeSession {
  private readonly isXAI: boolean;
  private pendingTranscription?: apiProto.ConversationItemInputAudioTranscriptionCompletedEvent;
  private responseSpoke = false;

  constructor(realtimeModel: RealtimeModel, options?: llm.RealtimeSessionOptions) {
    super(realtimeModel, options);
    this.isXAI = realtimeModel._inferenceOptions.isXAI;
  }

  protected override resetInputTurnState(): void {
    if (this.isXAI) {
      this.flushInputTranscription();
    }
    super.resetInputTurnState();
    this.responseSpoke = false;
  }

  override async close(): Promise<void> {
    if (this.isXAI) {
      this.flushInputTranscription();
    }
    await super.close();
  }

  protected override createSessionUpdateEvent(): apiProto.SessionUpdateEvent {
    const event = super.createSessionUpdateEvent();
    delete event.session.model;
    return event;
  }

  protected override createToolsUpdateEvent(tools: ToolContext) {
    const event = super.createToolsUpdateEvent(tools);
    delete event.session.model;
    return event;
  }

  protected override async createChatCtxUpdateEvents(
    chatCtx: llm.ChatContext,
    addMockAudio: boolean = false,
  ): Promise<(apiProto.ConversationItemCreateEvent | apiProto.ConversationItemDeleteEvent)[]> {
    const pending = this.isXAI ? this.pendingTranscription : undefined;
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
    if (this.isXAI) {
      this.discardAbandonedResponse();
    }
  }

  protected override handleResponseCreated(event: apiProto.ResponseCreatedEvent): void {
    if (this.isXAI) {
      this.discardAbandonedResponse();
      this.closeCurrentGeneration();
      this.responseSpoke = false;
    }
    super.handleResponseCreated(event);
  }

  protected override handleInputAudioBufferSpeechStarted(
    event: apiProto.InputAudioBufferSpeechStartedEvent,
  ): void {
    if (
      this.isXAI &&
      this.pendingTranscription &&
      this.pendingTranscription.item_id !== event.item_id
    ) {
      this.flushInputTranscription();
    }
    super.handleInputAudioBufferSpeechStarted(event);
  }

  protected override handleConversationItemCreated(
    event: apiProto.ConversationItemCreatedEvent,
  ): void {
    if (!this.isXAI) {
      super.handleConversationItemCreated(event);
      return;
    }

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
    event: apiProto.ConversationItemInputAudioTranscriptionCompletedEvent,
  ): void {
    if (!this.isXAI) {
      super.handleConversationItemInputAudioTranscriptionCompleted(event);
      return;
    }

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

  protected override handleResponseAudioDelta(event: apiProto.ResponseAudioDeltaEvent): void {
    if (this.isXAI) {
      this.responseSpoke = true;
      this.flushInputTranscription();
    }
    super.handleResponseAudioDelta(event);
  }

  protected override handleResponseTextDelta(event: apiProto.ResponseTextDeltaEvent): void {
    if (this.isXAI) {
      this.responseSpoke = true;
      this.flushInputTranscription();
    }
    super.handleResponseTextDelta(event);
  }

  /** @internal */
  protected override get acceptsEmptyDeleteAcknowledgement(): boolean {
    return this.isXAI;
  }

  /** @internal */
  protected override async waitForSocketRecycle(ws: WebSocket, signal: AbortSignal): Promise<void> {
    const request = new Queue<string>();
    const pendingTranscriptions = new Set<string>();
    let handoffRequested = false;
    let userSpeaking = false;
    let speechStoppedAt: number | undefined;

    const onEvent = (event: {
      type: string;
      item_id?: string;
      handoff_id?: string;
      status?: string;
    }) => {
      switch (event.type) {
        case 'input_audio_buffer.speech_started':
          userSpeaking = true;
          speechStoppedAt = undefined;
          break;
        case 'input_audio_buffer.speech_stopped':
          userSpeaking = false;
          speechStoppedAt = performance.now();
          if (event.item_id && this.socketHandoffState.transcribesInput) {
            pendingTranscriptions.add(event.item_id);
          }
          break;
        case 'input_audio_buffer.committed':
          if (event.item_id && this.socketHandoffState.transcribesInput) {
            pendingTranscriptions.add(event.item_id);
          }
          break;
        case 'conversation.item.input_audio_transcription.completed':
        case 'conversation.item.input_audio_transcription.failed':
          if (event.item_id && event.status !== 'in_progress') {
            pendingTranscriptions.delete(event.item_id);
          }
          break;
        case 'conversation.item.deleted':
          if (event.item_id !== undefined) {
            pendingTranscriptions.delete(this.resolveDeletedItemId(event.item_id));
          }
          break;
        case 'response.created':
          speechStoppedAt = undefined;
          break;
        case 'session.handoff.request':
          if (
            typeof event.handoff_id === 'string' &&
            event.handoff_id &&
            !handoffRequested &&
            this.socketHandoffState.canObserveTurns
          ) {
            handoffRequested = true;
            void request.put(event.handoff_id);
          }
          break;
      }
    };

    const quiet = () => {
      const state = this.socketHandoffState;
      return (
        state.canObserveTurns &&
        !state.responsePending &&
        !userSpeaking &&
        pendingTranscriptions.size === 0 &&
        (speechStoppedAt === undefined ||
          performance.now() - speechStoppedAt >= HANDOFF_RESPONSE_GRACE_MS)
      );
    };

    this.on('openai_server_event_received', onEvent);
    try {
      const handoffId = await request.get({ signal });
      while (!quiet()) await delay(HANDOFF_POLL_INTERVAL_MS, { signal });
      signal.throwIfAborted();
      try {
        await waitUntilTimeout(
          waitUntilAborted(
            new Promise<void>((resolve, reject) => {
              ws.send(
                JSON.stringify({ type: 'session.handoff.complete', handoff_id: handoffId }),
                (error) => (error ? reject(error) : resolve()),
              );
            }),
            signal,
          ),
          this.socketHandoffState.timeoutMs,
        );
      } catch {
        // Reconnect at a quiet point even if the draining gateway cannot receive the acknowledgement.
      }
      // The old socket can receive a new turn while the acknowledgement drains.
      while (!quiet()) await delay(HANDOFF_POLL_INTERVAL_MS, { signal });
    } finally {
      this.off('openai_server_event_received', onEvent);
    }
  }

  protected override async createWsConn() {
    const model = this.realtimeModel as RealtimeModel;
    const options = model._inferenceOptions;
    const headers: Record<string, string> = {};
    headers.Authorization = `Bearer ${await createAccessToken(options.apiKey, options.apiSecret)}`;
    if (options.provider) {
      headers[INFERENCE_PROVIDER_HEADER] = options.provider;
    }
    if (this.socketHandoffState.canObserveTurns) {
      headers['X-LiveKit-Handoff-Protocol'] = '1';
    }

    return connectWs(
      processBaseURL({
        baseURL: model._options.baseURL,
        model: model.model,
        isAzure: false,
      }),
      headers,
      model._options.connOptions.timeoutMs,
    );
  }

  protected override isFatalError(error: unknown): boolean {
    if (error !== null && typeof error === 'object') {
      const { code, type } = error as { code?: unknown; type?: unknown };
      const errorCode = typeof code === 'string' && code.length > 0 ? code : type;
      if (
        typeof errorCode === 'string' &&
        [
          'unsupported_transcription_model',
          'unsupported_audio_transport',
          'unsupported_audio_format',
        ].includes(errorCode)
      ) {
        return true;
      }
    }
    return super.isFatalError(error);
  }
}
