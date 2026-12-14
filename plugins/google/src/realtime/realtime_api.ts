// SPDX-FileCopyrightText: 2025 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { Session } from '@google/genai';
import * as types from '@google/genai';
import {
  ActivityHandling,
  type AudioTranscriptionConfig,
  type ContextWindowCompressionConfig,
  GoogleGenAI,
  type HttpOptions,
  Modality,
  type RealtimeInputConfig,
} from '@google/genai';
import type { APIConnectOptions } from '@livekit/agents';
import {
  APIConnectionError,
  APIStatusError,
  AudioByteStream,
  DEFAULT_API_CONNECT_OPTIONS,
  Event,
  Future,
  Queue,
  Task,
  cancelAndWait,
  delay,
  llm,
  log,
  normalizeLanguage,
  shortuuid,
  stream,
} from '@livekit/agents';
import { Mutex } from '@livekit/mutex';
import { AudioFrame, AudioResampler, type VideoFrame } from '@livekit/rtc-node';
import { type LLMTools } from '../tools.js';
import { toToolsConfig, withDefaultApiVersion } from '../utils.js';
import type * as api_proto from './api_proto.js';
import type { LiveAPIModels, Voice } from './api_proto.js';
import type { AvatarSession } from './avatar.js';
import {
  AvatarStreamDecoder,
  avatarFrameTime,
  isSpeech,
  markAvatarFrame,
} from './avatar_stream.js';

// Input audio constants (matching Python)
const INPUT_AUDIO_SAMPLE_RATE = 16000;
const INPUT_AUDIO_CHANNELS = 1;

// Output audio constants (matching Python)
const OUTPUT_AUDIO_SAMPLE_RATE = 24000;
const OUTPUT_AUDIO_CHANNELS = 1;

const AVATAR_QUIET_TIMEOUT = 2;
const AVATAR_SPEECH_ONSET = 0.1;

const LK_GOOGLE_DEBUG = Number(process.env.LK_GOOGLE_DEBUG ?? 0);

// WebSocket close codes (RFC 6455)
const WS_CLOSE_NORMAL = 1000;
// Gemini Live closes with 1007 when the session's context is exhausted.
const WS_CLOSE_CONTEXT_EXHAUSTED = 1007;

const GO_AWAY_RESTART_MARGIN_MS = 10_000;
// A goAway restart is armed only for the last part of the time the server grants.
const GO_AWAY_RESTART_WINDOW_MS = 30_000;
const GO_AWAY_IDLE_POLL_MS = 250;

// Gemini Live models are served on v1beta (and v1alpha), not on v1.
const DEFAULT_GEMINI_API_VERSION = 'v1beta';

/** `goAway.timeLeft` is a protobuf Duration string such as "300s". */
export function goAwayTimeLeftMs(timeLeft: string | undefined): number {
  const seconds = Number.parseFloat((timeLeft ?? '').replace(/s$/, ''));
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
}

const KNOWN_VERTEXAI_MODELS = new Set(['gemini-3.8-live', 'gemini-live-2.5-flash-native-audio']);

const KNOWN_GEMINI_API_MODELS = new Set([
  'gemini-3.8-live',
  'gemini-3.8-live-extended-thinking',
  'gemini-4-live',
  'gemini-3.1-flash-live-preview',
  'gemini-2.5-flash-native-audio-preview-12-2025',
]);

// generateReply() appends a "." user turn so Gemini sees a completed turn. These models
// answer that placeholder with an empty turn instead, so they must not get it, and take
// reply instructions as a user turn instead.
const MODELS_WITHOUT_REPLY_PLACEHOLDER = ['3.1', '3.8', 'gemini-4-live'];

const MODELS_DEFAULT_NON_BLOCKING = ['3.8', 'gemini-4-live'];

const MODELS_WITH_CONTEXT_UPDATE = ['gemini-4-live'];

function needsReplyPlaceholder(model: string): boolean {
  return !MODELS_WITHOUT_REPLY_PLACEHOLDER.some((tag) => model.includes(tag));
}

function supportsContextUpdate(model: string, vertexai: boolean): boolean {
  return (
    MODELS_WITH_CONTEXT_UPDATE.some((tag) => model.includes(tag)) ||
    (vertexai && model.includes('3.8'))
  );
}

function defaultToolBehavior(model: string): types.Behavior | undefined {
  return MODELS_DEFAULT_NON_BLOCKING.some((tag) => model.includes(tag))
    ? types.Behavior.NON_BLOCKING
    : undefined;
}

/** The turns generateReply() sends to request a reply, with optional instructions. */
export function replyTurns(model: string, instructions?: string): types.Content[] {
  const placeholder = needsReplyPlaceholder(model);
  const turns: types.Content[] = [];
  if (instructions !== undefined) {
    if (placeholder) {
      turns.push({ parts: [{ text: instructions }], role: 'model' });
    } else {
      // A trailing model turn is continued: these models speak their reasoning or
      // stay silent. Unwrapped, they later quote it back as the user's words.
      turns.push({
        parts: [{ text: `<instructions>\n${instructions}\n</instructions>` }],
        role: 'user',
      });
    }
  }
  if (placeholder) {
    turns.push({ parts: [{ text: '.' }], role: 'user' });
  }
  return turns;
}

/**
 * The SDK rejects an empty `turns` array ("contents are required"), so a
 * content event carrying no turns is sent as a bare `turnComplete`. That is
 * how a reply is requested on models that take no placeholder user turn.
 */
export function toClientContentParams({
  turns,
  turnComplete,
}: types.LiveClientContent): types.LiveSendClientContentParameters {
  return {
    ...(turns && turns.length > 0 ? { turns } : {}),
    turnComplete: turnComplete ?? true,
  };
}

function warnModelAPIMismatch(model: string, vertexai: boolean): void {
  const modelName = model.replace(
    /^(?:google\/|(?:(?:projects\/[^/]+\/locations\/[^/]+\/)?publishers\/google\/)?models\/)/,
    '',
  );
  if (vertexai && KNOWN_GEMINI_API_MODELS.has(modelName) && !KNOWN_VERTEXAI_MODELS.has(modelName)) {
    log().warn(
      { model },
      'model may not be available on Vertex AI; check the model name or set vertexai=false',
    );
  }

  if (
    !vertexai &&
    KNOWN_VERTEXAI_MODELS.has(modelName) &&
    !KNOWN_GEMINI_API_MODELS.has(modelName)
  ) {
    log().warn(
      { model },
      'model may not be available on the Gemini API; check the model name or set vertexai=true',
    );
  }
}

function warnVertexSchedulingUnsupported(): void {
  log().warn(
    'toolResponseScheduling is not supported by Vertex AI and will be ignored; tool responses use the default scheduling there',
  );
}

/**
 * Default image encoding options for Google Realtime API
 */
export const DEFAULT_IMAGE_ENCODE_OPTIONS = {
  format: 'JPEG' as const,
  quality: 75,
  resizeOptions: {
    width: 1024,
    height: 1024,
    strategy: 'scale_aspect_fit' as const,
  },
};

/**
 * Input transcription result
 */
export interface InputTranscription {
  itemId: string;
  transcript: string;
}

/**
 * Internal realtime options for Google Realtime API
 */
interface RealtimeOptions {
  model: LiveAPIModels | string;
  apiKey?: string;
  voice: Voice | string;
  language?: string;
  responseModalities: Modality[];
  vertexai: boolean;
  project?: string;
  location?: string;
  candidateCount: number;
  temperature?: number;
  maxOutputTokens?: number;
  topP?: number;
  topK?: number;
  presencePenalty?: number;
  frequencyPenalty?: number;
  instructions?: string;
  inputAudioTranscription?: AudioTranscriptionConfig;
  outputAudioTranscription?: AudioTranscriptionConfig;
  imageEncodeOptions?: typeof DEFAULT_IMAGE_ENCODE_OPTIONS;
  connOptions: APIConnectOptions;
  httpOptions?: HttpOptions;
  mediaResolution?: types.MediaResolution;
  enableAffectiveDialog?: boolean;
  proactivity?: boolean;
  realtimeInputConfig?: RealtimeInputConfig;
  contextWindowCompression?: ContextWindowCompressionConfig;
  apiVersion?: string;
  geminiTools?: LLMTools;
  thinkingConfig?: types.ThinkingConfig;
  toolBehavior?: types.Behavior;
  toolResponseScheduling?: types.FunctionResponseScheduling;
  avatarConfig?: types.AvatarConfig;
}

/**
 * Response generation tracking
 */
interface ResponseGeneration {
  messageChannel: stream.StreamChannel<llm.MessageGeneration>;
  functionChannel: stream.StreamChannel<llm.FunctionCall>;

  inputId: string;
  responseId: string;
  textChannel: stream.StreamChannel<string>;
  audioChannel: stream.StreamChannel<AudioFrame>;

  inputTranscription: string;
  outputText: string;

  /** @internal */
  _createdTimestamp: number;
  /** @internal */
  _firstTokenTimestamp?: number;
  /** @internal */
  _completedTimestamp?: number;
  /** @internal */
  _done: boolean;
}

interface ToolCallStatus {
  name: string;
  status: 'pending' | 'continuing' | 'completed' | 'cancelled';
  willContinueSent: boolean;
  createdAt: number;
}

/**
 * Google Realtime Model for real-time voice conversations with Gemini models
 */
export class RealtimeModel extends llm.RealtimeModel {
  #logger = log();
  /** @internal */
  _options: RealtimeOptions;
  #sessions = new Set<RealtimeSession>();
  /** @internal */
  _avatarSession?: AvatarSession;

  get model(): string {
    return this._options.model;
  }

  override get provider(): string {
    return this._options.vertexai ? 'Vertex AI' : 'Gemini';
  }

  label(): string {
    return 'google.RealtimeModel';
  }

  constructor(
    options: {
      /**
       * Initial system instructions for the model
       */
      instructions?: string;

      /**
       * The name of the model to use
       */
      model?: LiveAPIModels | string;

      /**
       * Google Gemini API key. If not provided, will attempt to read from GOOGLE_API_KEY environment variable
       */
      apiKey?: string;

      /**
       * Voice setting for audio outputs
       */
      voice?: Voice | string;

      /**
       * The language (BCP-47 Code) to use for the API
       * See https://ai.google.dev/gemini-api/docs/live#supported-languages
       */
      language?: string;

      /**
       * Modalities to use, such as [Modality.TEXT, Modality.AUDIO]
       */
      modalities?: Modality[];

      /**
       * Whether to use VertexAI for the API
       */
      vertexai?: boolean;

      /**
       * The project ID to use for the API (for VertexAI)
       */
      project?: string;

      /**
       * The location to use for the API (for VertexAI)
       */
      location?: string;

      /**
       * The number of candidate responses to generate
       */
      candidateCount?: number;

      /**
       * Sampling temperature for response generation
       */
      temperature?: number;

      /**
       * Maximum number of tokens in the response
       */
      maxOutputTokens?: number;

      /**
       * The top-p value for response generation
       */
      topP?: number;

      /**
       * The top-k value for response generation
       */
      topK?: number;

      /**
       * The presence penalty for response generation
       */
      presencePenalty?: number;

      /**
       * The frequency penalty for response generation
       */
      frequencyPenalty?: number;

      /**
       * The configuration for input audio transcription
       */
      inputAudioTranscription?: AudioTranscriptionConfig | null;

      /**
       * The configuration for output audio transcription
       */
      outputAudioTranscription?: AudioTranscriptionConfig | null;

      /**
       * The configuration for image encoding
       */
      imageEncodeOptions?: typeof DEFAULT_IMAGE_ENCODE_OPTIONS;

      /**
       * Whether to enable affective dialog
       */
      enableAffectiveDialog?: boolean;

      /**
       * Whether to enable proactive audio
       */
      proactivity?: boolean;

      /**
       * The configuration for realtime input
       */
      realtimeInputConfig?: RealtimeInputConfig;

      /**
       * The configuration for context window compression
       */
      contextWindowCompression?: ContextWindowCompressionConfig;

      /**
       * API version to use
       */
      apiVersion?: string;

      /**
       * The configuration for the API connection
       */
      connOptions?: APIConnectOptions;

      /**
       * HTTP options for API requests
       */
      httpOptions?: HttpOptions;

      /**
       * The media resolution for the session.
       */
      mediaResolution?: types.MediaResolution;

      /**
       * Gemini-specific tools to use for the session
       */
      geminiTools?: LLMTools;

      /**
       * Thinking configuration for native audio models.
       * If not set, the model's default thinking behavior is used.
       * Gemini 3.1 live models use `thinkingLevel`.
       * `thinkingLevel` is not supported by gemini-3.8-live on the Gemini API.
       * Gemini 2.5 live models use `thinkingBudget`.
       */
      thinkingConfig?: types.ThinkingConfig;

      /**
       * The behavior for tool calls. Defaults to `NON_BLOCKING` on Gemini 3.8 Live and
       * Gemini 4 Live, and to the server default (`BLOCKING`) elsewhere.
       * Note: Not supported in Vertex AI.
       */
      toolBehavior?: types.Behavior;

      /**
       * The scheduling for tool responses. Default scheduling is `WHEN_IDLE`.
       * Note: Vertex AI currently does not support the scheduling parameter.
       */
      toolResponseScheduling?: types.FunctionResponseScheduling;

      /**
       * Live Avatar configuration for Gemini 3.8 Live on Vertex AI. When set, response
       * modalities default to VIDEO and the rendered stream can be published with AvatarSession.
       */
      avatarConfig?: types.AvatarConfig;
    } = {},
  ) {
    const inputAudioTranscription =
      options.inputAudioTranscription === undefined ? {} : options.inputAudioTranscription;
    const outputAudioTranscription =
      options.outputAudioTranscription === undefined ? {} : options.outputAudioTranscription;

    let serverTurnDetection = true;
    if (options.realtimeInputConfig?.automaticActivityDetection?.disabled) {
      serverTurnDetection = false;
    }
    const responseModalities =
      options.modalities ?? (options.avatarConfig ? [Modality.VIDEO] : [Modality.AUDIO]);
    if (options.avatarConfig && !responseModalities.includes(Modality.VIDEO)) {
      throw new Error('avatarConfig requires the VIDEO modality');
    }
    if (responseModalities.includes(Modality.VIDEO) && !options.avatarConfig) {
      throw new Error('the VIDEO modality requires avatarConfig');
    }
    // Environment variable fallbacks
    const apiKey = options.apiKey || process.env.GOOGLE_API_KEY;
    const project = options.project || process.env.GOOGLE_CLOUD_PROJECT;
    const location = options.location || process.env.GOOGLE_CLOUD_LOCATION || 'us-central1';
    const vertexai =
      options.vertexai ??
      (process.env.GOOGLE_GENAI_USE_VERTEXAI === 'true' ||
        process.env.GOOGLE_GENAI_USE_VERTEXAI === '1');
    if (vertexai && options.toolResponseScheduling !== undefined) {
      warnVertexSchedulingUnsupported();
    }

    // Model selection based on API type
    const defaultModel = vertexai
      ? 'gemini-live-2.5-flash-native-audio'
      : 'gemini-2.5-flash-native-audio-preview-12-2025';

    const model = options.model || defaultModel;
    warnModelAPIMismatch(model, vertexai);

    if (
      !vertexai &&
      model.replace(/^models\//, '') === 'gemini-3.8-live' &&
      options.thinkingConfig?.thinkingLevel !== undefined
    ) {
      throw new Error(
        `Model '${model}' does not support thinkingLevel on the Gemini API. ` +
          `Omit thinkingLevel or use 'gemini-3.8-live-extended-thinking'.`,
      );
    }

    super({
      messageTruncation: false,
      turnDetection: serverTurnDetection,
      userTranscription: inputAudioTranscription !== null,
      autoToolReplyGeneration: true,
      audioOutput:
        responseModalities.includes(Modality.AUDIO) || responseModalities.includes(Modality.VIDEO),
      manualFunctionCalls: false,
      midSessionChatCtxUpdate: true,
      midSessionInstructionsUpdate: true,
      midSessionToolsUpdate: supportsContextUpdate(model, vertexai),
      perResponseToolChoice: false,
    });

    this._options = {
      model,
      apiKey,
      voice: options.voice || 'Puck',
      language: options.language ? normalizeLanguage(options.language) : undefined,
      responseModalities,
      vertexai,
      project,
      location,
      candidateCount: options.candidateCount || 1,
      temperature: options.temperature,
      maxOutputTokens: options.maxOutputTokens,
      topP: options.topP,
      topK: options.topK,
      presencePenalty: options.presencePenalty,
      frequencyPenalty: options.frequencyPenalty,
      instructions: options.instructions,
      inputAudioTranscription: inputAudioTranscription || undefined,
      outputAudioTranscription: outputAudioTranscription || undefined,
      imageEncodeOptions: options.imageEncodeOptions || DEFAULT_IMAGE_ENCODE_OPTIONS,
      connOptions: options.connOptions || DEFAULT_API_CONNECT_OPTIONS,
      httpOptions: options.httpOptions,
      mediaResolution: options.mediaResolution,
      enableAffectiveDialog: options.enableAffectiveDialog,
      proactivity: options.proactivity,
      realtimeInputConfig: options.realtimeInputConfig,
      contextWindowCompression: options.contextWindowCompression,
      apiVersion: options.apiVersion,
      geminiTools: options.geminiTools,
      thinkingConfig: options.thinkingConfig,
      toolBehavior: options.toolBehavior ?? defaultToolBehavior(model),
      toolResponseScheduling: options.toolResponseScheduling,
      avatarConfig: options.avatarConfig,
    };
  }

  /**
   * Create a new realtime session
   */
  session(options?: llm.RealtimeSessionOptions) {
    // Gemini drives manual turns through activity start/end, so turnDetectionDisabled is not
    // honored yet (canDisableTurnDetection is false).
    const session = new RealtimeSession(this, options);
    this.#sessions.add(session);
    this._avatarSession?._onModelSessionOpened();
    return session;
  }

  /**
   * Stop forwarding `updateOptions()` to a session. A session calls this when it closes or when
   * its connection loop ends.
   * @internal
   */
  _removeSession(session: RealtimeSession): void {
    this.#sessions.delete(session);
    if (this.#sessions.size === 0) this._avatarSession?._onModelSessionsClosed();
  }

  /**
   * Update model options
   */
  updateOptions(options: {
    voice?: Voice | string;
    temperature?: number;
    toolBehavior?: types.Behavior;
    toolResponseScheduling?: types.FunctionResponseScheduling;
  }): void {
    if (options.voice !== undefined) {
      this._options.voice = options.voice;
    }
    if (options.temperature !== undefined) {
      this._options.temperature = options.temperature;
    }
    if (options.toolBehavior !== undefined) {
      this._options.toolBehavior = options.toolBehavior;
    }
    if (options.toolResponseScheduling !== undefined) {
      this._options.toolResponseScheduling = options.toolResponseScheduling;
      // an open session warns when it applies the change
      if (this._options.vertexai && this.#sessions.size === 0) warnVertexSchedulingUnsupported();
    }

    for (const session of this.#sessions) {
      session.updateOptions(options);
    }
  }

  /**
   * Close the model and cleanup resources
   */
  async close(): Promise<void> {
    // TODO: Implementation depends on session management
  }
}

/**
 * Google Realtime Session for real-time voice conversations
 *
 * This session provides real-time streaming capabilities with Google's Gemini models,
 * supporting both text and audio modalities with function calling capabilities.
 */
export class RealtimeSession extends llm.RealtimeSession {
  private _tools: llm.ToolContext = llm.ToolContext.empty();
  private _chatCtx = llm.ChatContext.empty();

  private options: RealtimeOptions;
  private messageChannel = new Queue<api_proto.ClientEvents>();
  private inputResampler?: AudioResampler;
  private inputResamplerInputRate?: number;
  private instructions?: string;
  private currentGeneration?: ResponseGeneration;
  private bstream: AudioByteStream;

  // Google-specific properties
  private activeSession?: Session;
  private _sessionId?: string;
  private sessionShouldClose = new Event();
  private responseCreatedFutures: { [id: string]: Future<llm.GenerationCreatedEvent> } = {};
  private pendingGenerationFut?: Future<llm.GenerationCreatedEvent>;

  private sessionResumptionHandle?: string;
  private resumptionChatCtx?: llm.ChatContext;
  private contextUpdated = false;
  private freshSessionNeeded = false;
  private inUserActivity = false;
  private sessionLock = new Mutex();
  private numRetries = 0;
  private hasReceivedAudioInput = false;
  private pendingInterruptText = false;
  private earlyCompletionPending = false;
  private pendingToolCallIds = new Set<string>();
  // A blocking tool result went out and Gemini has not started its reply yet.
  private awaitingToolReply = false;
  private syntheticCallIds = new Set<string>();
  private toolCallStatuses = new Map<string, ToolCallStatus>();
  private toolResponseCallIds = new WeakMap<types.FunctionResponse, string>();
  private generationPendingTurnComplete?: ResponseGeneration;
  private avatarDecoder?: AvatarStreamDecoder;
  private avatarSpeakingGeneration?: ResponseGeneration;
  private avatarInterruptedGeneration?: ResponseGeneration;
  private avatarMediaGeneration?: ResponseGeneration;
  private avatarTurnOpen = false;
  private avatarTurnEnd = Number.NEGATIVE_INFINITY;
  private avatarTurnGeneration?: ResponseGeneration;
  private avatarClosingGeneration?: ResponseGeneration;
  private avatarToolGeneration?: ResponseGeneration;
  private avatarEndedToolGeneration?: ResponseGeneration;
  private avatarQuiet = 0;
  private avatarOnset: AudioFrame[] = [];
  private openingGeneration = false;

  private client: GoogleGenAI;
  #task: Promise<void>;
  #logger = log();
  #closed = false;
  // A session failure, rethrown by the main loop so it uses the connection retry budget.
  #sessionError?: Error;

  constructor(realtimeModel: RealtimeModel, sessionOptions?: llm.RealtimeSessionOptions) {
    super(realtimeModel);

    // Each session changes its own instructions and options. The model forwards its
    // updateOptions calls to open sessions.
    this.options = { ...realtimeModel._options };

    // The first connection sends the tools and instructions in its setup message. Seed them before
    // #mainTask connects, so the same values from _updateSession do not force a reconnect.
    if (sessionOptions?.instructions !== undefined) {
      this.options.instructions = sessionOptions.instructions;
    }
    if (sessionOptions?.tools !== undefined) {
      this._tools = sessionOptions.tools.copy();
    }
    if (sessionOptions?.chatCtx !== undefined) {
      this._chatCtx = sessionOptions.chatCtx.copy();
    }
    this.bstream = new AudioByteStream(
      INPUT_AUDIO_SAMPLE_RATE,
      INPUT_AUDIO_CHANNELS,
      INPUT_AUDIO_SAMPLE_RATE / 20,
    ); // 50ms chunks

    const { apiKey, project, location, vertexai, enableAffectiveDialog, proactivity } =
      this.options;

    const httpOptions = {
      ...this.options.httpOptions,
      timeout: this.options.httpOptions?.timeout ?? this.options.connOptions.timeoutMs,
    };
    const apiVersion = this.options.apiVersion
      ? this.options.apiVersion
      : enableAffectiveDialog || proactivity
        ? 'v1alpha'
        : httpOptions.apiVersion;
    if (apiVersion) {
      httpOptions.apiVersion = apiVersion;
    } else if (!vertexai) {
      const envVersion = process.env.GOOGLE_GENAI_API_VERSION;
      httpOptions.apiVersion = envVersion === 'beta' ? DEFAULT_GEMINI_API_VERSION : envVersion;
      if (!httpOptions.apiVersion) httpOptions.apiVersion = DEFAULT_GEMINI_API_VERSION;
    }

    const clientOptions: types.GoogleGenAIOptions = vertexai
      ? {
          vertexai: true,
          project,
          location,
          httpOptions,
        }
      : {
          apiKey,
          httpOptions,
        };

    // Keep the pre-upgrade Vertex backend version independently of the SDK environment setting.
    this.client = new GoogleGenAI(vertexai ? withDefaultApiVersion(clientOptions) : clientOptions);

    // A session whose connection loop ended can no longer apply option updates.
    this.#task = this.#mainTask().finally(() => realtimeModel._removeSession(this));
  }

  /** The ID of the current Gemini Live connection. */
  get sessionId(): string | undefined {
    return this._sessionId;
  }

  private async closeActiveSession(): Promise<void> {
    const unlock = await this.sessionLock.lock();

    if (this.activeSession) {
      try {
        await this.activeSession.close();
      } catch (error) {
        this.#logger.warn({ error }, 'error closing Gemini session');
      } finally {
        this.activeSession = undefined;
      }
      // A reply in flight belongs to the socket being closed. Its own close can
      // arrive after the next socket is live, too late to finish it there.
      this.markCurrentGenerationDone();
    }
    this.earlyCompletionPending = false;
    this.pendingInterruptText = false;

    this.pendingToolCallIds.clear();
    this.awaitingToolReply = false;
    this.syntheticCallIds.clear();
    this.toolCallStatuses.clear();
    if (this.generationPendingTurnComplete) {
      this.markCurrentGenerationDone(false, this.generationPendingTurnComplete);
      this.generationPendingTurnComplete = undefined;
    }
    unlock();
  }

  private markRestartNeeded(onError = false): void {
    if (!this.sessionShouldClose.isSet) {
      this.sessionShouldClose.set();
      this.messageChannel = new Queue();
    }
    if (!onError) this.freshSessionNeeded = true;
  }

  private isNonBlockingToolBehavior(): boolean {
    return this.options.toolBehavior === types.Behavior.NON_BLOCKING;
  }

  private shouldBlockRealtimeInputForPendingTools(): boolean {
    return this.pendingToolCallIds.size > 0 && !this.isNonBlockingToolBehavior();
  }

  private getToolResultsForRealtime(
    ctx: llm.ChatContext,
    vertexai: boolean,
  ): types.LiveClientToolResponse | undefined {
    const toolResponses: types.FunctionResponse[] = [];
    const supportsSilentScheduling =
      !vertexai && this.options.toolBehavior === types.Behavior.NON_BLOCKING;

    for (const item of ctx.items) {
      if (item.type === 'function_call_output') {
        const response: types.FunctionResponse = {
          // gemini-3.8-live on Vertex AI drops BLOCKING responses without an id
          id: this.syntheticCallIds.has(item.callId) ? undefined : item.callId,
          name: item.name,
          response: item.isError ? { error: item.output } : { output: item.output },
        };

        // Vertex AI does not support scheduling; the Gemini API defaults it to WHEN_IDLE.
        const scheduling =
          supportsSilentScheduling && !item.replyRequired
            ? types.FunctionResponseScheduling.SILENT
            : this.options.toolResponseScheduling;
        if (!vertexai && scheduling !== undefined) {
          response.scheduling = scheduling;
        }
        this.toolResponseCallIds.set(response, item.callId);

        const status = this.toolCallStatuses.get(item.callId);
        if (status?.willContinueSent) {
          response.willContinue = false;
          status.status = 'completed';
          this.toolCallStatuses.set(item.callId, status);
        }

        toolResponses.push(response);
      }
    }

    return toolResponses.length > 0 ? { functionResponses: toolResponses } : undefined;
  }

  updateOptions(options: {
    voice?: Voice | string;
    temperature?: number;
    toolChoice?: llm.ToolChoice;
    toolBehavior?: types.Behavior;
    toolResponseScheduling?: types.FunctionResponseScheduling;
  }) {
    let shouldRestart = false;

    if (options.voice !== undefined && this.options.voice !== options.voice) {
      this.options.voice = options.voice;
      shouldRestart = true;
    }

    if (options.temperature !== undefined && this.options.temperature !== options.temperature) {
      this.options.temperature = options.temperature;
      shouldRestart = true;
    }

    if (options.toolBehavior !== undefined && this.options.toolBehavior !== options.toolBehavior) {
      this.options.toolBehavior = options.toolBehavior;
      shouldRestart = true;
    }

    if (
      options.toolResponseScheduling !== undefined &&
      this.options.toolResponseScheduling !== options.toolResponseScheduling
    ) {
      this.options.toolResponseScheduling = options.toolResponseScheduling;
      if (this.options.vertexai) warnVertexSchedulingUnsupported();
      // no need to restart
    }

    if (options.toolChoice !== undefined) {
      this.#logger.warn('toolChoice is not supported by the Google Realtime API');
    }

    if (shouldRestart) {
      this.markRestartNeeded();
    }
  }

  async updateInstructions(instructions: string): Promise<void> {
    if (this.options.instructions !== undefined && this.options.instructions === instructions) {
      return;
    }

    this.options.instructions = instructions;

    const unlock = await this.sessionLock.lock();
    try {
      if (!this.activeSession) {
        this.markRestartNeeded();
        return;
      }
    } finally {
      unlock();
    }

    if (!this.realtimeModel.capabilities.midSessionInstructionsUpdate) {
      return;
    }

    if (supportsContextUpdate(this.options.model, this.options.vertexai)) {
      this.#logger.debug('updating instructions mid-session via context_update');
      this.contextUpdated = true;
      this.sendClientEvent({
        type: 'context_update',
        value: { systemInstruction: { parts: [{ text: instructions }] } },
      });
      return;
    }

    this.#logger.debug('updating instructions mid-session');
    this.sendClientEvent({
      type: 'content',
      value: {
        turns: [
          {
            parts: [{ text: instructions }],
            // On Vertex AI, role="system" replaces the session's system instruction. The Gemini
            // API rejects role="system" (and 3.1/3.8 reject an omitted role), so it keeps "model".
            role: this.options.vertexai ? 'system' : 'model',
          },
        ],
        turnComplete: false,
      },
    });
  }

  async updateChatCtx(chatCtx: llm.ChatContext): Promise<void> {
    const unlock = await this.sessionLock.lock();
    try {
      if (!this.activeSession) {
        this._chatCtx = chatCtx.copy();
        return;
      }
    } finally {
      unlock();
    }

    const diffOps = llm.computeChatCtxDiff(this._chatCtx, chatCtx);

    if (diffOps.toRemove.length > 0) {
      this.#logger.warn('Gemini Live does not support removing messages');
    }

    const appendCtx = llm.ChatContext.empty();
    for (const [, itemId] of diffOps.toCreate) {
      const item = chatCtx.getById(itemId);
      if (item) {
        appendCtx.items.push(item);
      }
    }

    if (appendCtx.items.length > 0) {
      const supportsSilentScheduling =
        !this.options.vertexai && this.options.toolBehavior === types.Behavior.NON_BLOCKING;
      const silenced = appendCtx.items
        .filter(
          (item): item is llm.FunctionCallOutput =>
            item.type === 'function_call_output' && !item.replyRequired,
        )
        .map((item) => item.name);
      if (!supportsSilentScheduling && silenced.length > 0) {
        this.#logger.warn(
          { functions: silenced },
          'a tool result wants no reply, but Gemini will answer it anyway; declare the tools NON_BLOCKING on the Gemini API to keep it silent. Sending it regardless, since an unanswered call blocks the session',
        );
      }

      const [turns] = await appendCtx
        .copy({
          excludeFunctionCall: true,
        })
        .toProviderFormat('google', false);

      const toolResults = this.getToolResultsForRealtime(appendCtx, this.options.vertexai);

      if (turns.length > 0) {
        const shouldSendRealtimeText = this.pendingInterruptText;

        if (shouldSendRealtimeText) {
          for (const turn of turns as types.Content[]) {
            if (turn.role !== 'user') continue;
            // Realtime text drives live activity/interrupts
            // { type: content:  turnComplete: true } alone does not reliably preempt a streaming response in Gemini Live.
            const text = (turn.parts || [])
              .map((part) => (part as { text?: string }).text)
              .filter((value): value is string => !!value)
              .join('');
            if (text) {
              this.sendClientEvent({
                type: 'realtime_input',
                value: { text },
              });
              this.pendingInterruptText = false;
            }
          }
        }

        if (this.realtimeModel.capabilities.midSessionChatCtxUpdate) {
          this.sendClientEvent({
            type: 'content',
            value: {
              turns: turns as types.Content[],
              turnComplete: false,
            },
          });
        }
      }

      if (toolResults) {
        this.sendClientEvent({
          type: 'tool_response',
          value: toolResults,
        });
      }
    }

    // since we don't have a view of the history on the server side, we'll assume
    // the current state is accurate. this isn't perfect because removals aren't done.
    this._chatCtx = chatCtx.copy();
  }

  async updateTools(tools: llm.ToolContext): Promise<void> {
    if (this._tools.equals(tools)) {
      return;
    }

    const [previousTools] = toToolsConfig({
      toolCtx: this._tools,
      geminiTools: this.options.geminiTools,
      toolBehavior: this.options.toolBehavior,
      useParametersJsonSchema: false,
    });
    this._tools = tools;

    if (!this.realtimeModel.capabilities.midSessionToolsUpdate) {
      this.markRestartNeeded();
      return;
    }

    const [updatedTools] = toToolsConfig({
      toolCtx: this._tools,
      geminiTools: this.options.geminiTools,
      toolBehavior: this.options.toolBehavior,
      useParametersJsonSchema: false,
    });
    if (
      previousTools?.some((tool) => tool.retrieval !== undefined) ||
      updatedTools?.some((tool) => tool.retrieval !== undefined)
    ) {
      this.markRestartNeeded();
      return;
    }

    const unlock = await this.sessionLock.lock();
    try {
      if (!this.activeSession) {
        this.markRestartNeeded();
        return;
      }
    } finally {
      unlock();
    }

    this.#logger.debug('updating tools mid-session via context_update');
    this.contextUpdated = true;
    this.sendClientEvent({
      type: 'context_update',
      value: { tools: { tools: updatedTools ?? [] } },
    });
  }

  get chatCtx(): llm.ChatContext {
    return this._chatCtx.copy();
  }

  get tools(): llm.ToolContext {
    return this._tools.copy();
  }

  get manualActivityDetection(): boolean {
    return this.options.realtimeInputConfig?.automaticActivityDetection?.disabled ?? false;
  }

  pushAudio(frame: AudioFrame): void {
    if (this.shouldBlockRealtimeInputForPendingTools()) {
      return;
    }

    // Track that we've received audio input
    this.hasReceivedAudioInput = true;

    for (const f of this.resampleAudio(frame)) {
      for (const nf of this.bstream.write(f.data.buffer as ArrayBuffer)) {
        const realtimeInput: types.LiveClientRealtimeInput = {
          audio: {
            mimeType: 'audio/pcm',
            data: Buffer.from(nf.data.buffer).toString('base64'),
          },
        };
        this.sendClientEvent({
          type: 'realtime_input',
          value: realtimeInput,
        });
      }
    }
  }

  pushVideo(_: VideoFrame): void {
    // TODO(brian): implement push video frames
  }

  private sendClientEvent(event: api_proto.ClientEvents) {
    this.messageChannel.put(event);
  }

  async generateReply(
    instructions?: string,
    options: { signal?: AbortSignal; toolChoice?: llm.ToolChoice; tools?: llm.ToolContext } = {},
  ): Promise<llm.GenerationCreatedEvent> {
    if (options.tools !== undefined) {
      this.#logger.warn('per-response tools is not supported by Google Realtime API, ignoring');
    }
    if (!this.realtimeModel.capabilities.midSessionChatCtxUpdate && instructions !== undefined) {
      throw new Error(
        `generateReply with 'instructions' is not compatible with '${this.options.model}'`,
      );
    }

    if (this.pendingGenerationFut && !this.pendingGenerationFut.done) {
      this.#logger.warn(
        'generateReply called while another generation is pending, cancelling previous',
      );
      const oldFut = this.pendingGenerationFut;
      this.pendingGenerationFut = undefined;
      oldFut.reject(new Error('Superseded by new generate_reply call'));
    }

    const fut = new Future<llm.GenerationCreatedEvent>();
    this.pendingGenerationFut = fut;

    const onAbort = () => {
      if (this.pendingGenerationFut !== fut) {
        return;
      }
      this.pendingGenerationFut = undefined;
      void this.interrupt();
      if (!fut.done) {
        fut.reject(new Error('generateReply aborted'));
      }
    };

    if (options.signal?.aborted) {
      onAbort();
      return fut.await;
    }

    options.signal?.addEventListener('abort', onAbort, { once: true });

    if (this.inUserActivity) {
      this.sendClientEvent({
        type: 'realtime_input',
        value: {
          activityEnd: {},
        },
      });
      this.inUserActivity = false;
    }

    const turns = replyTurns(this.options.model, instructions);

    this.sendClientEvent({
      type: 'content',
      value: {
        turns,
        turnComplete: true,
      },
    });

    const timeoutHandle = setTimeout(() => {
      if (!fut.done) {
        fut.reject(new Error('generateReply timed out waiting for generation_created event.'));
        if (this.pendingGenerationFut === fut) {
          this.pendingGenerationFut = undefined;
        }
      }
    }, 5000);

    void fut.await
      .finally(() => {
        clearTimeout(timeoutHandle);
        options.signal?.removeEventListener('abort', onAbort);
      })
      .catch(() => undefined);

    return fut.await;
  }

  startUserActivity(): void {
    if (!this.manualActivityDetection) {
      return;
    }

    if (this.shouldBlockRealtimeInputForPendingTools()) {
      return;
    }

    if (!this.inUserActivity) {
      this.inUserActivity = true;
      this.sendClientEvent({
        type: 'realtime_input',
        value: {
          activityStart: {},
        },
      });
    }
  }

  private generationHasOutput(gen: ResponseGeneration): boolean {
    return Boolean(gen.outputText) || gen._firstTokenTimestamp !== undefined;
  }

  async interrupt() {
    // Gemini Live treats activity start as interruption, so we rely on startUserActivity to handle it
    if (this.options.realtimeInputConfig?.activityHandling === ActivityHandling.NO_INTERRUPTION) {
      if (LK_GOOGLE_DEBUG) {
        this.#logger.debug('interrupt skipped (activityHandling = NO_INTERRUPTION)');
      }
      return;
    }
    if (this.currentGeneration && !this.currentGeneration._done) {
      if (!this.openingGeneration) this.avatarInterruptedGeneration = this.currentGeneration;
      this.pendingInterruptText = true;
      if (this.generationHasOutput(this.currentGeneration)) {
        this.earlyCompletionPending = true;
        this.markCurrentGenerationDone();
      }
    }
    this.startUserActivity();
  }

  async truncate(_options: { messageId: string; audioEndMs: number; audioTranscript?: string }) {
    this.#logger.warn('truncate is not supported by the Google Realtime API');
  }

  async close(): Promise<void> {
    super.close();
    this.#closed = true;
    (this.realtimeModel as RealtimeModel)._removeSession(this);

    this.sessionShouldClose.set();
    this.inputResampler?.close();

    await this.closeAvatarDecoder();

    await this.closeActiveSession();

    if (this.pendingGenerationFut && !this.pendingGenerationFut.done) {
      this.pendingGenerationFut.reject(new Error('Session closed'));
    }

    for (const fut of Object.values(this.responseCreatedFutures)) {
      if (!fut.done) {
        fut.reject(new Error('Session closed before response created'));
      }
    }
    this.responseCreatedFutures = {};

    if (this.currentGeneration) {
      this.markCurrentGenerationDone();
    }
  }

  async #mainTask(): Promise<void> {
    const maxRetries = this.options.connOptions.maxRetry;

    while (!this.#closed) {
      // previous session might not be closed yet, we'll do it here.
      await this.closeActiveSession();

      // close() may have run while we were waiting on the session lock
      if (this.#closed) break;

      this.sessionShouldClose.clear();
      this.#sessionError = undefined;
      if (this.freshSessionNeeded) {
        this.freshSessionNeeded = false;
        this.contextUpdated = false;
        this.sessionResumptionHandle = undefined;
        this.resumptionChatCtx = undefined;
      }
      // The SDK forwards the queued setupComplete message before connect()
      // returns, so onmessage can fire before we hold the session. Ignoring
      // those changes nothing: onReceiveMessage already dropped anything
      // arriving before activeSession was set. `stale` keeps a late close of
      // this attempt's socket from restarting the next one.
      const connected: { session?: types.Session; stale?: boolean } = {};
      let config: types.LiveConnectConfig | undefined;

      try {
        config = this.buildConnectConfig();
        this.#logger.debug('connecting to Gemini Realtime API');

        const sessionOpened = new Event();
        // The SDK's connect() never settles when the server closes the socket
        // before setupComplete, so a close during setup rejects it here.
        const setupClosed = new Future<never>();
        const connecting = this.client.live.connect({
          model: this.options.model,
          callbacks: {
            onopen: () => sessionOpened.set(),
            onmessage: (message: types.LiveServerMessage) => {
              if (connected.session) {
                this.onReceiveMessage(connected.session, message);
              }
            },
            // onerror is called for network-level errors (connection refused, DNS failure, TLS errors).
            // Application-level errors (e.g., invalid model name) come through onclose with error codes.
            onerror: (error: ErrorEvent) => {
              this.#logger.error({ error: error }, 'Gemini Live session failed');
              if (!connected.stale && !this.#closed && !this.sessionShouldClose.isSet) {
                this.#sessionError = new APIConnectionError({
                  message: error.message || 'Gemini Live connection error',
                });
                this.markRestartNeeded(true);
              }
            },
            onclose: (event: CloseEvent) => {
              // Surface WebSocket close errors to the user instead of silently swallowing them
              if (event.code !== WS_CLOSE_NORMAL) {
                // Note: WebSocket close reasons are limited to 123 bytes by RFC 6455,
                // so Google's error messages may be truncated at the protocol level
                const isTruncated = event.reason && event.reason.length >= 120;
                const truncationNote = isTruncated
                  ? ' (message may be truncated - check model name and API permissions)'
                  : '';
                const errorMsg = event.reason || `WebSocket closed with code ${event.code}`;
                this.#logger.error(
                  {
                    code: event.code,
                    'lk.pii.reason': event.reason,
                    reasonTruncated: event.reason.length >= 120,
                  },
                  'Gemini Live connection closed unexpectedly',
                );

                const error = new APIStatusError({
                  message: `${errorMsg}${truncationNote}`,
                  options: {
                    statusCode: event.code,
                    retryable: false,
                    body: event.reason
                      ? { reason: event.reason, code: event.code, truncated: isTruncated }
                      : null,
                  },
                });
                if (!connected.session) {
                  setupClosed.reject(error);
                } else if (!connected.stale && !this.#closed) {
                  // The main loop reconnects and replays the chat context, the
                  // way the Python plugin recovers from a dropped session.
                  this.#sessionError = error;
                  this.markRestartNeeded(true);
                }
              } else {
                this.#logger.debug(
                  { code: event.code, 'lk.pii.reason': event.reason },
                  'Gemini Live session closed',
                );
                if (!connected.session) {
                  setupClosed.reject(
                    new APIConnectionError({
                      message: 'Gemini Live closed the connection before the session was set up',
                    }),
                  );
                }
              }
              // A replaced socket's close must not end the reply on the socket
              // that replaced it; closeActiveSession already finished its own.
              if (
                !this.activeSession ||
                !connected.session ||
                this.activeSession === connected.session
              ) {
                this.markCurrentGenerationDone();
              }
            },
          },
          config,
        });
        // Keeps a setup failure that lands after the race settled from
        // surfacing as an unhandled rejection.
        setupClosed.await.catch(() => {});
        const session = await Promise.race([connecting, setupClosed.await]);
        connected.session = session;

        this._sessionId = session.setupComplete?.sessionId;
        this.#logger.info({ sessionId: this._sessionId }, 'connected to Gemini Realtime API');

        if (this.options.avatarConfig) {
          this.avatarDecoder = new AvatarStreamDecoder({
            onVideo: (frame) => this.onAvatarVideo(frame),
            onAudio: (frame) => this.onAvatarAudio(frame),
            onError: (error) => this.onAvatarDecoderError(error),
          });
          this.avatarTurnOpen = false;
          this.avatarTurnEnd = Number.NEGATIVE_INFINITY;
          this.avatarTurnGeneration = undefined;
          this.avatarClosingGeneration = undefined;
          this.avatarQuiet = 0;
          this.avatarOnset = [];
          (this.realtimeModel as RealtimeModel)._avatarSession?._onStreamStarted();
        }

        await sessionOpened.wait();

        const unlock = await this.sessionLock.lock();
        try {
          this.activeSession = session;

          if (this.sessionResumptionHandle && this.contextUpdated) {
            const [tools] = toToolsConfig({
              toolCtx: this._tools,
              geminiTools: this.options.geminiTools,
              toolBehavior: this.options.toolBehavior,
              useParametersJsonSchema: false,
            });
            const resumableTools = tools?.some((tool) => tool.retrieval !== undefined)
              ? undefined
              : tools ?? [];
            if (this.options.instructions !== undefined || resumableTools !== undefined) {
              await session.sendContextUpdate({
                systemInstruction:
                  this.options.instructions !== undefined
                    ? { parts: [{ text: this.options.instructions }] }
                    : undefined,
                tools: resumableTools !== undefined ? { tools: resumableTools } : undefined,
              });
            }
          }

          let replayCtx = this._chatCtx;
          if (this.sessionResumptionHandle && this.resumptionChatCtx) {
            replayCtx = llm.ChatContext.empty();
            const diffOps = llm.computeChatCtxDiff(this.resumptionChatCtx, this._chatCtx);
            for (const [, itemId] of diffOps.toCreate) {
              const item = this._chatCtx.getById(itemId);
              if (item) replayCtx.items.push(item);
            }
          }

          // A resumption handle restores its known history; send only newer items.
          const [turns] = await replayCtx
            .copy({
              excludeFunctionCall: true,
            })
            .toProviderFormat('google', false);

          if (turns.length > 0) {
            await session.sendClientContent({ turns, turnComplete: false });
          }
        } finally {
          unlock();
        }

        const sendTask = Task.from((controller) => this.sendTask(session, controller));
        const restartWaitTask = Task.from(({ signal }) => {
          const abortEvent = new Event();
          signal.addEventListener('abort', () => abortEvent.set());
          return Promise.race([this.sessionShouldClose.wait(), abortEvent.wait()]);
        });

        await Promise.race([sendTask.result, restartWaitTask.result]);

        if (!restartWaitTask.done && this.#closed) {
          break;
        }

        await cancelAndWait([sendTask, restartWaitTask], 2000);

        const sessionError = this.#sessionError;
        if (sessionError) {
          this.#sessionError = undefined;
          throw sessionError;
        }
      } catch (error) {
        this.#logger.error({ error: error }, 'Gemini Realtime API error');

        if (this.#closed) break;

        // Nothing awaits this task, so the final error is emitted rather than
        // thrown: a throw here would surface as an unhandled rejection.
        if (maxRetries === 0) {
          this.#logger.error('failed to connect to Gemini Live');
          this.emitError(error as Error, false);
          return;
        }

        if (this.numRetries >= maxRetries) {
          this.#logger.error({ maxRetries }, 'failed to connect to Gemini Live');
          this.emitError(error as Error, false);
          return;
        }

        // Reconnecting would replay the same oversized chat context and fail
        // the same way.
        if (error instanceof APIStatusError && error.statusCode === WS_CLOSE_CONTEXT_EXHAUSTED) {
          this.emitError(error, false);
          return;
        }

        // A config the plugin cannot build, such as a tool schema it cannot
        // convert, fails the same way on every retry.
        if (!config) {
          this.emitError(error as Error, false);
          return;
        }

        this.emitError(error as Error, true);

        const retryInterval =
          this.numRetries === 100 ? 0 : this.options.connOptions.retryIntervalMs;

        this.#logger.warn(
          { attempt: this.numRetries, maxRetries, retryIntervalMs: retryInterval },
          'Gemini Realtime API connection failed; retrying',
        );

        await delay(retryInterval);
        this.numRetries++;
      } finally {
        connected.stale = true;
        await this.closeAvatarDecoder();
        await this.closeActiveSession();
      }
    }
  }

  private async sendTask(session: types.Session, controller: AbortController): Promise<void> {
    try {
      while (!this.#closed && !this.sessionShouldClose.isSet && !controller.signal.aborted) {
        const msg = await this.messageChannel.get({ signal: controller.signal });
        if (controller.signal.aborted) break;

        const unlock = await this.sessionLock.lock();
        try {
          if (this.sessionShouldClose.isSet || this.activeSession !== session) {
            break;
          }
        } finally {
          unlock();
        }

        switch (msg.type) {
          case 'content':
            if (LK_GOOGLE_DEBUG) {
              this.#logger.debug(
                {
                  eventType: msg.type,
                  'lk.pii.event': this.loggableClientEvent(msg),
                },
                'sent Gemini Live client event',
              );
            }
            await session.sendClientContent(toClientContentParams(msg.value));
            break;
          case 'context_update':
            if (LK_GOOGLE_DEBUG) {
              this.#logger.debug(
                {
                  eventType: msg.type,
                  'lk.pii.event': this.loggableClientEvent(msg),
                },
                'sent Gemini Live client event',
              );
            }
            await session.sendContextUpdate(msg.value);
            break;
          case 'tool_response':
            const { functionResponses } = msg.value;
            if (functionResponses) {
              if (LK_GOOGLE_DEBUG) {
                this.#logger.debug(
                  {
                    eventType: msg.type,
                    'lk.pii.event': this.loggableClientEvent(msg),
                  },
                  'sent Gemini Live client event',
                );
              }
              try {
                await session.sendToolResponse({
                  functionResponses,
                });
                // Blocking calls ignore scheduling, including SILENT.
                if (
                  !this.isNonBlockingToolBehavior() &&
                  functionResponses.some((response) => response.willContinue !== true)
                ) {
                  this.awaitingToolReply = true;
                }
              } finally {
                this.clearPendingToolCallIdsForResponses(functionResponses);
              }
            }
            break;
          case 'realtime_input':
            const { mediaChunks, audio, activityStart, activityEnd, text } = msg.value;
            if (this.shouldBlockRealtimeInputForPendingTools()) {
              break;
            }
            if (mediaChunks) {
              for (const mediaChunk of mediaChunks) {
                await session.sendRealtimeInput({ media: mediaChunk });
              }
            }
            if (audio) {
              await session.sendRealtimeInput({ audio });
            }
            if (text) {
              await session.sendRealtimeInput({ text });
            }
            if (activityStart) await session.sendRealtimeInput({ activityStart });
            if (activityEnd) await session.sendRealtimeInput({ activityEnd });
            break;
          default:
            this.#logger.warn({ messageType: msg.type }, 'received unhandled Gemini message type');
            break;
        }
      }
    } catch (e) {
      if (!this.sessionShouldClose.isSet) {
        this.#logger.error({ error: e }, 'failed to send Gemini realtime data');
        this.#sessionError = e instanceof Error ? e : new Error(String(e), { cause: e });
        this.markRestartNeeded(true);
      }
    } finally {
      this.#logger.debug(
        {
          closed: this.#closed,
          sessionShouldClose: this.sessionShouldClose.isSet,
          aborted: controller.signal.aborted,
        },
        'send task finished',
      );
    }
  }

  private async onReceiveMessage(
    session: types.Session,
    response: types.LiveServerMessage,
  ): Promise<void> {
    // Skip logging verbose audio data events
    const hasAudioData = response.serverContent?.modelTurn?.parts?.some(
      (part) => part.inlineData?.data,
    );
    if (LK_GOOGLE_DEBUG) {
      this.#logger.debug(
        { 'lk.pii.response': this.loggableServerMessage(response) },
        'received Gemini Live server event',
      );
    } else if (!hasAudioData) {
      this.#logger.debug(
        { 'lk.pii.response': this.loggableServerMessage(response) },
        'received Gemini Live server event',
      );
    }
    const unlock = await this.sessionLock.lock();

    try {
      if (this.sessionShouldClose.isSet || this.activeSession !== session) {
        this.#logger.debug('session changed or closed; stopped receiving events');
        return;
      }
    } finally {
      unlock();
    }

    if (this.options.avatarConfig && !this.routeAvatarMedia(response)) {
      return;
    }

    const shouldStartNewGeneration =
      !this.currentGeneration || this.currentGeneration._done || !!this.pendingGenerationFut;
    if (shouldStartNewGeneration) {
      if (response.serverContent?.interrupted) {
        // Two cases when an interrupted event is sent without an active generation:
        // 1) generation done but playout not finished (turnComplete -> interrupted)
        // 2) generation not started (interrupted -> turnComplete)
        if (!this.pendingGenerationFut) {
          this.handleInputSpeechStarted();
        }

        response.serverContent = {
          ...response.serverContent,
          interrupted: undefined,
        };

        const sc = response.serverContent;
        const hasServerContent =
          !!sc?.modelTurn ||
          sc?.outputTranscription != null ||
          sc?.inputTranscription != null ||
          sc?.generationComplete != null ||
          sc?.turnComplete != null;
        if (!hasServerContent) {
          response.serverContent = undefined;
          if (LK_GOOGLE_DEBUG) {
            this.#logger.debug('ignoring empty server content');
          }
        }
      }

      // start new generation for serverContent or for standalone toolCalls
      if (this.isNewGeneration(response)) {
        this.startNewGeneration();
        if (LK_GOOGLE_DEBUG) {
          this.#logger.debug(
            { responseId: this.currentGeneration?.responseId },
            'new Gemini generation started',
          );
        }
      }
    }
    if (response.sessionResumptionUpdate) {
      if (
        response.sessionResumptionUpdate.resumable &&
        response.sessionResumptionUpdate.newHandle
      ) {
        this.sessionResumptionHandle = response.sessionResumptionUpdate.newHandle;
        this.resumptionChatCtx = this._chatCtx.copy();
      }
    }

    try {
      if (response.serverContent) {
        this.handleServerContent(response.serverContent);
      }

      if (response.toolCall) {
        this.handleToolCall(response.toolCall);
      }

      if (response.toolCallCancellation) {
        this.handleToolCallCancellation(response.toolCallCancellation);
      }

      if (response.usageMetadata) {
        this.handleUsageMetadata(response.usageMetadata);
      }

      if (response.goAway) {
        this.handleGoAway(response.goAway);
      }

      // Only a real exchange proves the socket works: a server that sends a
      // resumption update and then drops every fresh socket must still run
      // out of retries.
      if (this.numRetries > 0 && (response.serverContent || response.toolCall)) {
        this.numRetries = 0;
      }
    } catch (e) {
      if (!this.sessionShouldClose.isSet) {
        this.#logger.error({ error: e }, 'failed to receive Gemini realtime data');
        this.#sessionError = e instanceof Error ? e : new Error(String(e), { cause: e });
        this.markRestartNeeded(true);
      }
    }
  }

  /// Truncate large base64/audio payloads for logging to avoid flooding logs
  private truncateString(data: string, maxLength: number = 30): string {
    return data.length > maxLength ? `${data.slice(0, maxLength)}…` : data;
  }

  private loggableClientEvent(
    event: api_proto.ClientEvents,
    maxLength: number = 30,
  ): Record<string, unknown> {
    const obj: any = { ...event };
    if (obj.type === 'realtime_input' && obj.value?.mediaChunks) {
      obj.value = {
        ...obj.value,
        mediaChunks: (obj.value.mediaChunks as Array<{ mimeType?: string; data?: string }>).map(
          (mc) => ({
            ...mc,
            data: typeof mc.data === 'string' ? this.truncateString(mc.data, maxLength) : mc.data,
          }),
        ),
      };
    }
    if (obj.type === 'realtime_input' && obj.value?.audio) {
      const ac = obj.value.audio as { mimeType?: string; data?: string };
      obj.value = {
        ...obj.value,
        audio: {
          ...ac,
          data: typeof ac.data === 'string' ? this.truncateString(ac.data, maxLength) : ac.data,
        },
      };
    }
    return obj;
  }

  private loggableServerMessage(
    message: types.LiveServerMessage,
    maxLength: number = 30,
  ): Record<string, unknown> {
    const obj: any = { ...message };
    if (
      obj.serverContent &&
      obj.serverContent.modelTurn &&
      Array.isArray(obj.serverContent.modelTurn.parts)
    ) {
      obj.serverContent = { ...obj.serverContent };
      obj.serverContent.modelTurn = { ...obj.serverContent.modelTurn };
      obj.serverContent.modelTurn.parts = obj.serverContent.modelTurn.parts.map((part: any) => {
        if (part?.inlineData?.data && typeof part.inlineData.data === 'string') {
          return {
            ...part,
            inlineData: {
              ...part.inlineData,
              data: this.truncateString(part.inlineData.data, maxLength),
            },
          };
        }
        return part;
      });
    }
    return obj;
  }

  private markCurrentGenerationDone(
    keepFunctionChannelOpen: boolean = false,
    gen?: ResponseGeneration,
    drained = false,
    closeAudio = true,
  ): void {
    const target = gen ?? this.currentGeneration;
    if (!target || target._done) {
      return;
    }

    this.handleInputSpeechStopped();

    const targetGen = target;

    // The only way we'd know that the transcription is complete is by when they are
    // done with generation
    if (targetGen.inputTranscription) {
      this.emit('input_audio_transcription_completed', {
        itemId: targetGen.inputId,
        transcript: targetGen.inputTranscription,
        isFinal: true,
        // This fires once the reply is done generating, seconds after the user
        // spoke, so hand over when the turn actually began. The generation is
        // created as soon as the server takes the turn, which is always before
        // any of its own audio reaches the room.
        turnStartedAt: targetGen._createdTimestamp,
      } as llm.InputTranscriptionCompleted);

      // since gemini doesn't give us a view of the chat history on the server side,
      // we would handle it manually here
      this._chatCtx.addMessage({
        role: 'user',
        content: targetGen.inputTranscription,
        id: targetGen.inputId,
      });
    }

    if (targetGen.outputText) {
      this._chatCtx.addMessage({
        role: 'assistant',
        content: targetGen.outputText,
        id: targetGen.responseId,
      });
    }

    if (this.options.outputAudioTranscription === undefined) {
      // close the text data of transcription synchronizer
      targetGen.textChannel.write('');
    }

    targetGen.textChannel.close();
    if (!closeAudio) {
      // A tool call can arrive before the sentence announcing it has finished rendering.
    } else if (this.avatarDecoder && !drained) {
      this.avatarDecoder.callWhenDrained(() => {
        void targetGen.audioChannel.close();
      });
    } else {
      targetGen.audioChannel.close();
    }
    if (!keepFunctionChannelOpen) {
      targetGen.functionChannel.close();
    }
    targetGen.messageChannel.close();
    targetGen._done = true;
  }

  private emitError(error: Error, recoverable: boolean): void {
    const event: llm.RealtimeModelError = {
      type: 'realtime_model_error',
      timestamp: Date.now(),
      // TODO(brian): add label to realtime model
      label: 'google_realtime',
      error,
      recoverable,
    };
    this.emit('error', event);
  }

  private buildConnectConfig(): types.LiveConnectConfig {
    const opts = this.options;
    const [tools] = toToolsConfig({
      toolCtx: this._tools,
      geminiTools: this.options.geminiTools,
      toolBehavior: this.options.toolBehavior,
      useParametersJsonSchema: false,
    });

    const config: types.LiveConnectConfig = {
      thinkingConfig: opts.thinkingConfig,
      responseModalities: opts.responseModalities,
      systemInstruction: opts.instructions
        ? {
            parts: [{ text: opts.instructions }],
          }
        : undefined,
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName: opts.voice as Voice,
          },
        },
        languageCode: opts.language,
      },
      tools,
      inputAudioTranscription: opts.inputAudioTranscription,
      outputAudioTranscription: opts.outputAudioTranscription,
      sessionResumption: this.sessionResumptionHandle
        ? { handle: this.sessionResumptionHandle }
        : {},
      avatarConfig: opts.avatarConfig,
    };

    // Add generation fields at TOP LEVEL (NO generationConfig!)
    if (opts.temperature !== undefined) {
      config.temperature = opts.temperature;
    }
    if (opts.maxOutputTokens !== undefined) {
      config.maxOutputTokens = opts.maxOutputTokens;
    }
    if (opts.topP !== undefined) {
      config.topP = opts.topP;
    }
    if (opts.topK !== undefined) {
      config.topK = opts.topK;
    }
    if (opts.mediaResolution !== undefined) {
      config.mediaResolution = opts.mediaResolution;
    }

    if (opts.proactivity !== undefined) {
      config.proactivity = { proactiveAudio: opts.proactivity };
    }

    if (opts.enableAffectiveDialog !== undefined) {
      config.enableAffectiveDialog = opts.enableAffectiveDialog;
    }

    if (opts.realtimeInputConfig !== undefined) {
      config.realtimeInputConfig = opts.realtimeInputConfig;
    }

    if (opts.contextWindowCompression !== undefined) {
      config.contextWindowCompression = opts.contextWindowCompression;
    }

    return config;
  }

  private startNewGeneration(): void {
    this.awaitingToolReply = false;
    const previousGen = this.currentGeneration;
    const previousHadOpenFunctionChannel = previousGen && !previousGen.functionChannel.closed;

    // close functionChannel of previous generation if still open (no toolCall arrived)
    if (previousGen && previousHadOpenFunctionChannel) {
      previousGen.functionChannel.close();
    }

    if (previousGen && !previousGen._done) {
      if (previousHadOpenFunctionChannel) {
        this.generationPendingTurnComplete = previousGen;
      } else {
        this.#logger.warn('starting new generation while another is active. Finalizing previous');
        this.markCurrentGenerationDone();
      }
    }

    const responseId = shortuuid('GR_');
    this.currentGeneration = {
      messageChannel: stream.createStreamChannel<llm.MessageGeneration>(),
      functionChannel: stream.createStreamChannel<llm.FunctionCall>(),
      responseId,
      inputId: shortuuid('GI_'),
      textChannel: stream.createStreamChannel<string>(),
      audioChannel: stream.createStreamChannel<AudioFrame>(),
      inputTranscription: '',
      outputText: '',
      _createdTimestamp: Date.now(),
      _done: false,
    };

    // Close audio stream if audio output is not supported by the model
    if (!this._realtimeModel.capabilities.audioOutput) {
      this.currentGeneration.audioChannel.close();
    }

    // Determine modalities based on the model's audio_output capability
    const modalities: ('text' | 'audio')[] = this._realtimeModel.capabilities.audioOutput
      ? ['audio', 'text']
      : ['text'];

    this.currentGeneration.messageChannel.write({
      messageId: responseId,
      textStream: this.currentGeneration.textChannel.stream(),
      audioStream: this.currentGeneration.audioChannel.stream(),
      modalities: Promise.resolve(modalities),
    });

    const generationEvent: llm.GenerationCreatedEvent = {
      messageStream: this.currentGeneration.messageChannel.stream(),
      functionStream: this.currentGeneration.functionChannel.stream(),
      userInitiated: false,
      responseId,
    };

    if (this.pendingGenerationFut && !this.pendingGenerationFut.done) {
      generationEvent.userInitiated = true;
      this.pendingGenerationFut.resolve(generationEvent);
      this.pendingGenerationFut = undefined;
    } else {
      // emit input_speech_started event before starting an agent initiated generation
      // to interrupt the previous audio playout if any
      this.openingGeneration = true;
      try {
        this.handleInputSpeechStarted();
      } finally {
        this.openingGeneration = false;
      }
    }

    this.emit('generation_created', generationEvent);
  }

  private handleInputSpeechStarted(): void {
    this.emit('input_speech_started', {} as llm.InputSpeechStartedEvent);
  }

  private handleInputSpeechStopped(): void {
    this.emit('input_speech_stopped', {
      userTranscriptionEnabled: false,
    } as llm.InputSpeechStoppedEvent);
  }

  private handleServerContent(serverContent: types.LiveServerContent): void {
    if (!this.currentGeneration) {
      this.#logger.warn('received server content but no active generation');
      return;
    }

    const gen = this.currentGeneration;

    const discardOutput = this.earlyCompletionPending;

    // With audio output and output transcription on, the spoken words arrive as
    // outputTranscription; a text part on the model turn is never spoken (an unflagged
    // thought, or a function call the model wrote out as text) and would leak unspoken
    // text into the transcript.
    const forwardModelText =
      !this._realtimeModel.capabilities.audioOutput ||
      this.options.outputAudioTranscription === undefined;

    if (serverContent.modelTurn && !discardOutput) {
      const turn = serverContent.modelTurn;

      for (const part of turn.parts || []) {
        // bypass reasoning/thought output
        if (part.thought) {
          continue;
        }

        if (part.text && forwardModelText) {
          gen.outputText += part.text;
          gen.textChannel.write(part.text);
        }

        if (part.inlineData) {
          if (!gen._firstTokenTimestamp) {
            gen._firstTokenTimestamp = Date.now();
          }

          try {
            if (!part.inlineData.data) {
              throw new Error('frameData is not bytes');
            }

            const binaryString = atob(part.inlineData.data);
            const len = binaryString.length;
            const bytes = new Uint8Array(len);
            for (let i = 0; i < len; i++) {
              bytes[i] = binaryString.charCodeAt(i);
            }

            const int16Array = new Int16Array(bytes.buffer);
            const audioFrame = new AudioFrame(
              int16Array,
              OUTPUT_AUDIO_SAMPLE_RATE,
              OUTPUT_AUDIO_CHANNELS,
              int16Array.length / OUTPUT_AUDIO_CHANNELS,
            );

            gen.audioChannel.write(audioFrame);
          } catch (error) {
            this.#logger.debug({ error }, 'failed to process Gemini audio frame');
          }
        }
      }
    }

    if (serverContent.inputTranscription && serverContent.inputTranscription.text) {
      let text = serverContent.inputTranscription.text;

      if (gen.inputTranscription === '') {
        text = text.trimStart();
      }

      gen.inputTranscription += text;
      this.emit('input_audio_transcription_completed', {
        itemId: gen.inputId,
        transcript: gen.inputTranscription,
        isFinal: false,
      } as llm.InputTranscriptionCompleted);
    }

    if (
      !discardOutput &&
      serverContent.outputTranscription &&
      serverContent.outputTranscription.text
    ) {
      const text = serverContent.outputTranscription.text;
      gen.outputText += text;
      gen.textChannel.write(text);
    }

    if (serverContent.generationComplete || serverContent.turnComplete) {
      gen._completedTimestamp = Date.now();
    }

    if (
      this.avatarDecoder &&
      this.avatarToolGeneration &&
      (serverContent.generationComplete || serverContent.turnComplete)
    ) {
      const toolGeneration = this.avatarToolGeneration;
      this.avatarToolGeneration = undefined;
      if (!serverContent.turnComplete) this.avatarEndedToolGeneration = toolGeneration;
      this.avatarDecoder.callWhenDrained(() => {
        void toolGeneration.audioChannel.close();
      });
    }

    if (serverContent.interrupted) this.avatarInterruptedGeneration = gen;
    if (serverContent.interrupted && !this.pendingGenerationFut) {
      this.handleInputSpeechStarted();
    }

    if (serverContent.generationComplete && !serverContent.turnComplete && this.avatarDecoder) {
      this.avatarDecoder.callWhenDrained(() => {
        void gen.audioChannel.close();
      });
    }

    if (serverContent.turnComplete && !this.earlyCompletionPending) {
      if (this.generationPendingTurnComplete) {
        this.markCurrentGenerationDone(false, this.generationPendingTurnComplete);
        this.generationPendingTurnComplete = undefined;
      } else {
        if (this.avatarDecoder) {
          const target = this.currentGeneration;
          this.avatarClosingGeneration = this.avatarTurnGeneration;
          this.avatarDecoder.callWithMediaEndWhenDrained((mediaEnd) => {
            if (target && !target._done) this.markCurrentGenerationDone(false, target, true);
            this.closeAvatarTurn(mediaEnd);
          });
        } else {
          this.markCurrentGenerationDone();
        }
      }
    }

    // Assume Gemini emits turnComplete/generationComplete before any new generation content.
    // We keep discarding until that signal to avoid old stream spillover after interrupts.
    if (
      this.earlyCompletionPending &&
      (serverContent.turnComplete || serverContent.generationComplete)
    ) {
      this.earlyCompletionPending = false;
    }
  }

  private routeAvatarMedia(response: types.LiveServerMessage): boolean {
    const content = response.serverContent;
    const parts = content?.modelTurn?.parts;
    if (!content || !parts?.length) return true;
    const remaining: types.Part[] = [];
    for (const part of parts) {
      const blob = part.inlineData;
      if (blob?.mimeType?.startsWith('video/')) {
        if (blob.data) this.avatarDecoder?.push(Buffer.from(blob.data, 'base64'));
      } else {
        remaining.push(part);
      }
    }
    if (remaining.length) {
      content.modelTurn = { ...content.modelTurn!, parts: remaining };
      return true;
    }
    content.modelTurn = undefined;
    return Boolean(
      content.inputTranscription ||
        content.outputTranscription ||
        content.generationComplete ||
        content.turnComplete ||
        content.interrupted,
    );
  }

  private onAvatarVideo(frame: VideoFrame): void {
    this.numRetries = 0;
    (this.realtimeModel as RealtimeModel)._avatarSession?._pushFrame(frame);
  }

  private onAvatarAudio(frame: AudioFrame): void {
    markAvatarFrame(frame);
    this.numRetries = 0;
    const avatar = (this.realtimeModel as RealtimeModel)._avatarSession;
    const speech = isSpeech(frame);
    const start = avatarFrameTime(frame);
    if (!this.avatarTurnOpen && start !== undefined && start < this.avatarTurnEnd) {
      this.avatarOnset = [];
      avatar?._pushFrame(frame);
      return;
    }
    if (this.avatarClosingGeneration && this.currentGeneration !== this.avatarClosingGeneration) {
      this.avatarOnset = [];
      avatar?._pushFrame(frame);
      return;
    }
    if (!speech && !this.avatarTurnOpen) this.avatarOnset = [];
    if (speech && !this.avatarTurnOpen) {
      let generation = this.currentGeneration;
      if (!generation || (generation._done && generation.audioChannel.closed)) {
        const requested = this.pendingGenerationFut && !this.pendingGenerationFut.done;
        this.avatarOnset.push(frame);
        avatar?._setAudioMuted(false);
        const onsetSamples = this.avatarOnset.reduce(
          (sum, item) => sum + item.samplesPerChannel,
          0,
        );
        if (!requested && onsetSamples < Math.round(AVATAR_SPEECH_ONSET * frame.sampleRate)) {
          avatar?._pushFrame(frame);
          return;
        }
        this.startNewGeneration();
        generation = this.currentGeneration;
        this.avatarMediaGeneration = generation;
      }
      this.avatarTurnOpen = true;
      this.avatarTurnGeneration = generation;
    }

    const generation = this.currentGeneration;
    if (generation && !generation.audioChannel.closed) {
      const held = this.avatarOnset;
      this.avatarOnset = [];
      for (const item of [...held, frame]) {
        if (
          this.avatarSpeakingGeneration !== generation &&
          this.avatarInterruptedGeneration !== generation &&
          (item !== frame || speech)
        ) {
          this.avatarSpeakingGeneration = generation;
          avatar?._setAudioMuted(false);
        }
        if (this.avatarSpeakingGeneration === generation) generation.audioChannel.write(item);
      }
    }
    avatar?._pushFrame(frame);
    const blockingToolWaits =
      this.avatarToolGeneration !== undefined && !this.isNonBlockingToolBehavior();
    if (speech || !(this.avatarTurnOpen || blockingToolWaits)) {
      this.avatarQuiet = 0;
      return;
    }
    this.avatarQuiet += frame.samplesPerChannel / frame.sampleRate;
    const mediaGeneration = generation === this.avatarMediaGeneration && !generation?._done;
    const staleToolTurn =
      this.avatarTurnOpen &&
      this.avatarTurnGeneration !== undefined &&
      this.avatarTurnGeneration === this.avatarEndedToolGeneration;
    if (
      this.avatarQuiet >= AVATAR_QUIET_TIMEOUT &&
      (mediaGeneration || this.avatarToolGeneration || staleToolTurn)
    ) {
      if (this.avatarToolGeneration) {
        void this.avatarToolGeneration.audioChannel.close();
        this.avatarToolGeneration = undefined;
      }
      if (mediaGeneration) this.markCurrentGenerationDone(false, generation, true);
      this.closeAvatarTurn(start ?? this.avatarTurnEnd);
    }
  }

  private closeAvatarTurn(mediaEnd: number): void {
    this.avatarTurnOpen = false;
    this.avatarTurnEnd = Math.max(this.avatarTurnEnd, mediaEnd);
    this.avatarTurnGeneration = undefined;
    this.avatarClosingGeneration = undefined;
    this.avatarQuiet = 0;
    this.avatarOnset = [];
    this.avatarEndedToolGeneration = undefined;
  }

  private onAvatarDecoderError(error: Error): void {
    if (this.sessionShouldClose.isSet) return;
    this.#sessionError = error;
    this.markRestartNeeded(true);
  }

  private async closeAvatarDecoder(): Promise<void> {
    const decoder = this.avatarDecoder;
    this.avatarDecoder = undefined;
    await decoder?.close();
  }

  private handleToolCall(toolCall: types.LiveServerToolCall): void {
    if (!this.currentGeneration) {
      this.#logger.warn('received tool call but no active generation');
      return;
    }

    const gen = this.currentGeneration;

    if (gen.functionChannel.closed) {
      this.#logger.warn('received tool call but functionChannel is already closed');
      return;
    }

    for (const fc of toolCall.functionCalls || []) {
      if (!fc.name) {
        this.#logger.warn('received function call without name, skipping');
        continue;
      }
      const callId = fc.id || shortuuid('fnc-call-');
      this.pendingToolCallIds.add(callId);
      if (!fc.id) {
        this.syntheticCallIds.add(callId);
      }
      this.toolCallStatuses.set(callId, {
        name: fc.name,
        status: 'pending',
        willContinueSent: false,
        createdAt: Date.now(),
      });
      if (this.isNonBlockingToolBehavior()) {
        const continuingResponse: types.FunctionResponse = {
          id: fc.id || undefined,
          name: fc.name,
          response: {},
          willContinue: true,
        };
        if (!this.options.vertexai && this.options.toolResponseScheduling !== undefined) {
          continuingResponse.scheduling = this.options.toolResponseScheduling;
        }
        this.sendClientEvent({
          type: 'tool_response',
          value: {
            functionResponses: [continuingResponse],
          },
        });
        const status = this.toolCallStatuses.get(callId);
        if (status) {
          status.status = 'continuing';
          status.willContinueSent = true;
          this.toolCallStatuses.set(callId, status);
        }
      }
      gen.functionChannel.write(
        llm.FunctionCall.create({
          callId,
          name: fc.name,
          args: fc.args ? JSON.stringify(fc.args) : '',
        }),
      );
    }
    if (this.avatarDecoder) {
      if (this.avatarToolGeneration && this.avatarToolGeneration !== gen) {
        void this.avatarToolGeneration.audioChannel.close();
      }
      this.avatarToolGeneration = gen;
      this.markCurrentGenerationDone(false, gen, false, false);
    } else {
      // This closes message/text/audio/function streams so the consumer can continue.
      this.markCurrentGenerationDone();
    }
  }

  private handleToolCallCancellation(cancellation: types.LiveServerToolCallCancellation): void {
    this.#logger.warn(
      {
        functionCallIds: cancellation.ids,
      },
      'server cancelled tool calls',
    );
    for (const id of cancellation.ids || []) {
      this.pendingToolCallIds.delete(id);
      this.syntheticCallIds.delete(id);
      const status = this.toolCallStatuses.get(id);
      if (status) {
        status.status = 'cancelled';
        this.toolCallStatuses.set(id, status);
      }
    }
  }

  private clearPendingToolCallIdsForResponses(functionResponses: types.FunctionResponse[]): void {
    for (const fr of functionResponses) {
      if (fr.willContinue === true) {
        continue;
      }
      const callId = fr.id ?? this.toolResponseCallIds.get(fr);
      if (callId) {
        this.pendingToolCallIds.delete(callId);
        this.syntheticCallIds.delete(callId);
      }
    }
  }

  private handleUsageMetadata(usage: types.UsageMetadata): void {
    if (!this.currentGeneration) {
      this.#logger.debug('received usage metadata but no active generation');
      return;
    }

    const gen = this.currentGeneration;
    const createdTimestamp = gen._createdTimestamp;
    const firstTokenTimestamp = gen._firstTokenTimestamp;
    const completedTimestamp = gen._completedTimestamp || Date.now();

    // Calculate metrics
    const ttftMs = firstTokenTimestamp ? firstTokenTimestamp - createdTimestamp : -1;
    const durationMs = completedTimestamp - createdTimestamp;

    const inputTokens = usage.promptTokenCount || 0;
    const outputTokens = usage.responseTokenCount || 0;
    const totalTokens = usage.totalTokenCount || 0;
    // Gemini reports thinking tokens as a subset of responseTokenCount, so they are surfaced
    // alongside outputTokens rather than added to it. Keep the field absent when the provider
    // omitted it: a reported 0 and a missing count bill differently.
    const reasoningTokens = usage.thoughtsTokenCount ?? undefined;

    const realtimeMetrics = {
      type: 'realtime_model_metrics',
      timestamp: createdTimestamp,
      requestId: gen.responseId,
      ttftMs,
      durationMs,
      cancelled: gen._done && !gen._completedTimestamp,
      label: 'google_realtime',
      inputTokens,
      outputTokens,
      reasoningTokens,
      totalTokens,
      tokensPerSecond: durationMs > 0 ? outputTokens / (durationMs / 1000) : 0,
      inputTokenDetails: {
        ...this.tokenDetailsMap(usage.promptTokensDetails),
        cachedTokens: (usage.cacheTokensDetails || []).reduce(
          (sum, detail) => sum + (detail.tokenCount || 0),
          0,
        ),
        cachedTokensDetails: this.tokenDetailsMap(usage.cacheTokensDetails),
      },
      outputTokenDetails: this.tokenDetailsMap(usage.responseTokensDetails),
    };

    this.emit('metrics_collected', realtimeMetrics);
  }

  private tokenDetailsMap(tokenDetails: types.ModalityTokenCount[] | undefined): {
    audioTokens: number;
    textTokens: number;
    imageTokens: number;
  } {
    const tokenDetailsMap = { audioTokens: 0, textTokens: 0, imageTokens: 0 };
    if (!tokenDetails) {
      return tokenDetailsMap;
    }

    for (const tokenDetail of tokenDetails) {
      if (!tokenDetail.tokenCount) {
        continue;
      }

      if (tokenDetail.modality === types.MediaModality.AUDIO) {
        tokenDetailsMap.audioTokens += tokenDetail.tokenCount;
      } else if (tokenDetail.modality === types.MediaModality.TEXT) {
        tokenDetailsMap.textTokens += tokenDetail.tokenCount;
      } else if (tokenDetail.modality === types.MediaModality.IMAGE) {
        tokenDetailsMap.imageTokens += tokenDetail.tokenCount;
      }
    }
    return tokenDetailsMap;
  }

  private handleGoAway(goAway: types.LiveServerGoAway): void {
    this.#logger.warn({ timeLeft: goAway.timeLeft }, 'Gemini server indicates disconnection soon');
    // Most sessions end before the connection does, so a goAway only arms a
    // restart for the last 30 s of the time the server grants. Inside that
    // window the restart waits for a gap between turns: restarting
    // mid-generation cuts the reply the user is hearing. The deadline keeps a
    // generation that never completes from outliving the connection.
    const timeLeftMs = goAwayTimeLeftMs(goAway.timeLeft);
    const windowStart = Date.now() + Math.max(0, timeLeftMs - GO_AWAY_RESTART_WINDOW_MS);
    const deadline = Date.now() + Math.max(0, timeLeftMs - GO_AWAY_RESTART_MARGIN_MS);
    // A config update can restart the session before this fires; the notice
    // belongs to the connection that received it.
    const session = this.activeSession;
    const restartWhenIdle = (): void => {
      if (this.#closed || this.sessionShouldClose.isSet || this.activeSession !== session) {
        return;
      }
      // Idle: no reply being generated, no reply request waiting for its
      // generation, no blocking tool call waiting for its result or for the
      // reply to it, no manual user activity. With automatic activity
      // detection the server owns the speech boundaries and the client has no
      // signal for an utterance in progress; the poll interval bounds that
      // window.
      const idle =
        (!this.currentGeneration || this.currentGeneration._done) &&
        !(this.pendingGenerationFut && !this.pendingGenerationFut.done) &&
        !this.shouldBlockRealtimeInputForPendingTools() &&
        !this.awaitingToolReply &&
        !this.inUserActivity;
      const now = Date.now();
      if ((idle && now >= windowStart) || now >= deadline) {
        this.sessionShouldClose.set();
        return;
      }
      // Unref'd: a pending check must not keep a finished job process alive.
      setTimeout(
        restartWhenIdle,
        now < windowStart ? windowStart - now : GO_AWAY_IDLE_POLL_MS,
      ).unref?.();
    };
    restartWhenIdle();
  }

  async commitAudio() {}

  async clearAudio() {}

  private *resampleAudio(frame: AudioFrame): Generator<AudioFrame> {
    if (this.inputResampler) {
      if (frame.sampleRate !== this.inputResamplerInputRate) {
        // input audio changed to a different sample rate
        this.inputResampler.close();
        this.inputResampler = undefined;
        this.inputResamplerInputRate = undefined;
      }
    }

    if (
      this.inputResampler === undefined &&
      (frame.sampleRate !== INPUT_AUDIO_SAMPLE_RATE || frame.channels !== INPUT_AUDIO_CHANNELS)
    ) {
      this.inputResampler = new AudioResampler(
        frame.sampleRate,
        INPUT_AUDIO_SAMPLE_RATE,
        INPUT_AUDIO_CHANNELS,
      );
      this.inputResamplerInputRate = frame.sampleRate;
    }

    if (this.inputResampler) {
      // TODO(brian): flush the resampler when the input source is changed
      for (const resampledFrame of this.inputResampler.push(frame)) {
        yield resampledFrame;
      }
    } else {
      yield frame;
    }
  }

  private isNewGeneration(response: types.LiveServerMessage) {
    if (this.earlyCompletionPending) {
      return false;
    }
    if (response.toolCall) {
      return true;
    }

    const serverContent = response.serverContent;
    return (
      !!serverContent &&
      (serverContent.modelTurn ||
        serverContent.outputTranscription != null ||
        serverContent.inputTranscription != null ||
        serverContent.generationComplete != null ||
        serverContent.turnComplete != null)
    );
  }
}
