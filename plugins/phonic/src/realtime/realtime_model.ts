// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { APIConnectOptions } from '@livekit/agents';
import {
  APIError,
  AudioByteStream,
  DEFAULT_API_CONNECT_OPTIONS,
  Future,
  type TimedString,
  asError,
  createTimedString,
  getJobContext,
  llm,
  log,
  shortuuid,
  stream,
} from '@livekit/agents';
import { AudioFrame, AudioResampler } from '@livekit/rtc-node';
import type { Phonic } from 'phonic';
import { PhonicClient } from 'phonic';
import type { ServerEvent, Voice } from './api_proto.js';

const PHONIC_INPUT_SAMPLE_RATE = 24000;
const PHONIC_OUTPUT_SAMPLE_RATE = 24000;
const PHONIC_NUM_CHANNELS = 1;
const PHONIC_INPUT_FRAME_MS = 20;
const DEFAULT_MODEL = 'merritt';
const WS_CLOSE_NORMAL = 1000;
const WS_CLOSE_NO_INPUT_TIMEOUT = 4500;
const WS_CLOSE_TIME_LIMIT_REACHED = 4505;
const TOOL_CALL_OUTPUT_TIMEOUT_MS = 60_000;
const TOOL_CALL_OUTPUT_MAX_CHARS_FOR_HISTORY = 16_000;
const CONVERSATION_HISTORY_PREFIX =
  '\n\nThis conversation is being continued from an existing ' +
  'conversation. You are the assistant speaking to the user. ' +
  'The following is the conversation history:\n';

export interface RealtimeModelOptions {
  apiKey: string;
  model: string;
  phonicAgent?: string;
  voice?: Voice | string;
  welcomeMessage?: string;
  generateWelcomeMessage?: boolean;
  project?: string;
  connOptions: APIConnectOptions;
  baseUrl?: string;
  defaultLanguage?: string;
  additionalLanguages?: string[];
  multilingualMode?: 'auto' | 'request';
  audioSpeed?: number;
  phonicTools?: string[];
  boostedKeywords?: string[];
  minWordsToInterrupt?: number;
  generateNoInputPokeText?: boolean;
  noInputPokeSec?: number;
  noInputPokeText?: string;
  noInputEndConversationSec?: number;
  phonicModel?: 'phonic_v0_5' | 'phonic_v1' | 'phonic_v1_1';
  websocketTimeoutSec?: number;
  intelligenceLevel?: Phonic.ConfigOptions['intelligence_level'];
  isWelcomeMessageInterruptible?: boolean;
  vadPrebufferDurationMs?: number;
  vadMinSpeechDurationMs?: number;
  vadMinSilenceDurationMs?: number;
  vadThreshold?: number;
  enableAssistantBackchannel?: boolean;
  assistantBackchannelAggressiveness?: number;
  pronunciationDictionary?: Phonic.ConfigOptions['pronunciation_dictionary'];
  templateVariables?: Phonic.ConfigOptions['template_variables'];
  enableRedaction?: boolean;
  enableWatermarking?: boolean;
  mcpServers?: string[];
  observabilityIntegrations?: Phonic.ConfigOptions['observability_integrations'];
  configurationEndpoint?: Phonic.ConfigOptions['configuration_endpoint'];
  additionalParams?: NonNullable<Phonic.ConfigOptions['additional_params']>;
  externalId?: string;
  dataRetentionPolicy?: Phonic.ConfigOptions['data_retention_policy'];
  externalStoragePolicy?: Phonic.ConfigOptions['external_storage_policy'];
  configsForTools?: PhonicToolConfig[];
  /** @deprecated Use `configsForTools` with `forbid_speech_after_tool_call` per tool instead. */
  forbidSpeechAfterToolCall?: string[];
  onConversationCreated?: (conversationId: string) => void;
  /** Set by `updateInstructions` via `voice.Agent` rather than the RealtimeModel constructor */
  instructions?: string;
}

/**
 * Phonic config fields that can be changed mid-session via `RealtimeModel.updateOptions` /
 * `RealtimeSession.updateOptions` — every field is optional so an update carries only what changes.
 * Connection-level fields (`apiKey`, `model`, `connOptions`, `baseUrl`), fields fixed for the
 * conversation (`externalId`, `dataRetentionPolicy`, `externalStoragePolicy`) and `instructions`
 * (managed through the Agent handoff) are excluded.
 */
export type PhonicConfig = Partial<
  Omit<
    RealtimeModelOptions,
    | 'apiKey'
    | 'model'
    | 'connOptions'
    | 'baseUrl'
    | 'externalId'
    | 'dataRetentionPolicy'
    | 'externalStoragePolicy'
    | 'instructions'
  >
>;

// Phonic's built-in tools, referenced by name in `phonicTools`. A configsForTools entry for one of
// these carries its built-in config (below) so it is sent to Phonic as an inline object, not a name.
const BUILT_IN_TOOL_NAMES = new Set([
  'choose_not_to_respond',
  'keypad_input',
  'natural_conversation_ending',
]);

/**
 * Per-tool behavior overrides for `configsForTools` (see README). `name` is required; every other
 * field is optional and falls back to the plugin default when omitted. Keys are snake_case to match
 * Phonic's wire format (direct passthrough).
 */
export interface PhonicToolConfig {
  name: string;
  require_speech_before_tool_call?: boolean;
  forbid_speech_after_tool_call?: boolean;
  forbid_tool_call_after_speech?: boolean;
  allow_tool_chaining?: boolean;
  // Built-in tools only (set on the matching `phonicTools` entry):
  respond_after_sec?: number; // choose_not_to_respond: seconds to wait before a follow-up (or omit)
  speech_before_tool_call?: string; // keypad_input / natural_conversation_ending: required|optional|suppressed
}

function toPhonicToolDefinition(tool: llm.FunctionTool): Phonic.ResponsesToolDefinition {
  return {
    name: tool.name,
    description: tool.description,
    parameters: llm.toJsonSchema(tool.parameters) as Phonic.ToolParametersJsonSchema,
  };
}

/**
 * Convert LiveKit function tools to Phonic Responses API definitions.
 *
 * The returned values contain schemas only; executable functions remain in the
 * `ToolContext` for the caller to invoke when Phonic returns a tool call.
 */
export function toPhonicToolDefinitions(
  toolContext: llm.ToolContext,
): Phonic.ResponsesToolDefinition[] {
  return toolContext.flatten().filter(llm.isFunctionTool).map(toPhonicToolDefinition);
}

export class RealtimeModel extends llm.RealtimeModel {
  /** @internal */
  _options: RealtimeModelOptions;

  /** @internal the live session, used to forward mid-session `updateOptions` calls */
  _activeSession?: RealtimeSession;

  get model(): string {
    return this._options.model;
  }

  get provider(): string {
    return 'phonic';
  }

  label(): string {
    return 'phonic.RealtimeModel';
  }

  constructor(
    options: {
      /**
       * Phonic API key. If not provided, will attempt to read from PHONIC_API_KEY environment variable
       */
      apiKey?: string;
      /**
       * The name of the model to use. Defaults to 'merritt'
       */
      model?: Phonic.ConfigPayload['model'] | string;
      /**
       * Phonic agent to use for the conversation. Options explicitly set here will override the agent settings.
       */
      phonicAgent?: string;
      /**
       * Voice ID for agent outputs
       */
      voice?: Voice;
      /**
       * Welcome message for the agent to say when the conversation starts. Ignored when generateWelcomeMessage is true
       */
      welcomeMessage?: string;
      /**
       * When true, the welcome message will be automatically generated and welcomeMessage will be ignored
       */
      generateWelcomeMessage?: boolean;
      /**
       * Project name to use for the conversation. Defaults to `main`
       */
      project?: string;
      /**
       * ISO 639-1 default language for recognition and speech
       */
      defaultLanguage?: string;
      /**
       * Further ISO 639-1 codes (must not include `defaultLanguage`)
       */
      additionalLanguages?: string[];
      /**
       * `auto`: detect language per utterance. `request`: switch only when the user asks (recommended).
       */
      multilingualMode?: 'auto' | 'request';
      /**
       * Deprecated. Use `defaultLanguage` and `additionalLanguages` instead.
       * When both of those are omitted and this is set, `languages[0]` is the default
       * language and `languages.slice(1)` are additional languages.
       */
      languages?: string[];
      /**
       * Audio playback speed
       */
      audioSpeed?: number;
      /**
       * Phonic tool names available to the assistant
       */
      phonicTools?: string[];
      /**
       * Keywords to boost in speech recognition
       */
      boostedKeywords?: string[];
      /**
       * Minimum number of user words required to interrupt the assistant
       */
      minWordsToInterrupt?: number;
      /**
       * Auto-generate poke text when user is silent
       */
      generateNoInputPokeText?: boolean;
      /**
       * Seconds of silence before sending poke message
       */
      noInputPokeSec?: number;
      /**
       * Poke message text (ignored when generateNoInputPokeText is true)
       */
      noInputPokeText?: string;
      /**
       * Seconds of silence before ending conversation
       */
      noInputEndConversationSec?: number;
      /**
       * Phonic model version. Defaults server-side to `phonic_v0_5` when omitted; `phonic_v1` /
       * `phonic_v1_1` select newer versions.
       */
      phonicModel?: 'phonic_v0_5' | 'phonic_v1' | 'phonic_v1_1';
      /**
       * Seconds of inactivity before the Phonic websocket is closed
       */
      websocketTimeoutSec?: number;
      /**
       * Model intelligence level, `standard` or `high`
       */
      intelligenceLevel?: Phonic.ConfigOptions['intelligence_level'];
      /**
       * When false, the welcome message cannot be interrupted by the user
       */
      isWelcomeMessageInterruptible?: boolean;
      /**
       * Voice-activity-detection prebuffer duration, in milliseconds
       */
      vadPrebufferDurationMs?: number;
      /**
       * Minimum speech duration for VAD, in milliseconds
       */
      vadMinSpeechDurationMs?: number;
      /**
       * Minimum silence duration for VAD, in milliseconds
       */
      vadMinSilenceDurationMs?: number;
      /**
       * Voice-activity-detection threshold
       */
      vadThreshold?: number;
      /**
       * When true, the assistant produces backchannel responses (e.g. "mm-hmm") while the user speaks
       */
      enableAssistantBackchannel?: boolean;
      /**
       * How aggressively the assistant backchannels. Only applies when `enableAssistantBackchannel` is true
       */
      assistantBackchannelAggressiveness?: number;
      /**
       * List of `{ word, pronunciation }` entries; words must be unique
       */
      pronunciationDictionary?: Phonic.ConfigOptions['pronunciation_dictionary'];
      /**
       * Variables substituted into the system prompt and welcome message
       */
      templateVariables?: Phonic.ConfigOptions['template_variables'];
      /**
       * When true, PII/PHI is redacted from transcripts and bleeped from audio after the conversation ends
       */
      enableRedaction?: boolean;
      /**
       * When true, embeds an inaudible provenance watermark in the agent's generated audio. Adds a very small amount of latency
       */
      enableWatermarking?: boolean;
      /**
       * Names of pre-configured MCP servers to make available to the assistant. Names must be unique
       */
      mcpServers?: string[];
      /**
       * Observability integrations to forward traces to (currently `braintrust`)
       */
      observabilityIntegrations?: Phonic.ConfigOptions['observability_integrations'];
      /**
       * Endpoint the agent calls to fetch per-conversation configuration. Pass `null` to disable
       */
      configurationEndpoint?: Phonic.ConfigOptions['configuration_endpoint'];
      /**
       * Additional runtime parameters forwarded to Phonic
       */
      additionalParams?: NonNullable<Phonic.ConfigOptions['additional_params']>;
      /**
       * Your own identifier for the conversation (e.g. a call or session ID), stored on the Phonic
       * conversation so you can look it up later
       */
      externalId?: string;
      /**
       * When Phonic deletes the conversation's transcripts and audio. Set `zero_data_retention` to
       * true to retain nothing, or to false with a `delete_after_hours` for `transcripts` and
       * `audio_recordings` (`null` = never delete). Defaults to the Phonic agent's policy
       */
      dataRetentionPolicy?: Phonic.ConfigOptions['data_retention_policy'];
      /**
       * Name of an external storage policy in the project that the conversation's transcripts and
       * audio are delivered to (your own bucket). Requires zero data retention. Pass `null` to
       * disable. Defaults to the Phonic agent's policy
       */
      externalStoragePolicy?: Phonic.ConfigOptions['external_storage_policy'];
      /**
       * Per-tool behavior overrides, one `PhonicToolConfig` per tool (keyed by `name`); omitted
       * fields fall back to the plugin defaults. See the README for the available fields.
       */
      configsForTools?: PhonicToolConfig[];
      /**
       * @deprecated Use `configsForTools` with `forbid_speech_after_tool_call` per tool instead.
       * When set, each listed tool is merged into `configsForTools` as
       * `forbid_speech_after_tool_call: true` (an explicit `configsForTools` entry wins).
       */
      forbidSpeechAfterToolCall?: string[];
      /**
       * Called with the Phonic conversation ID once the conversation is created
       */
      onConversationCreated?: (conversationId: string) => void;
      /**
       * Connection options for the API connection
       */
      connOptions?: APIConnectOptions;
      baseUrl?: string;
    } = {},
  ) {
    super({
      messageTruncation: false,
      turnDetection: true,
      userTranscription: true,
      autoToolReplyGeneration: true,
      manualFunctionCalls: false,
      audioOutput: true,
      midSessionChatCtxUpdate: true,
      midSessionInstructionsUpdate: true,
      midSessionToolsUpdate: true,
      perResponseToolChoice: false,
    });

    const apiKey = options.apiKey || process.env.PHONIC_API_KEY;
    if (!apiKey) {
      throw new Error('Phonic API key is required. Provide apiKey or set PHONIC_API_KEY.');
    }

    // Phonic rejects this combination at conversation start. A policy inherited from the Phonic
    // agent is only known server-side, so this catches the case where both are passed here.
    if (
      options.externalStoragePolicy &&
      options.dataRetentionPolicy &&
      !options.dataRetentionPolicy.zero_data_retention
    ) {
      throw new Error(
        'externalStoragePolicy requires dataRetentionPolicy with zero_data_retention: true',
      );
    }

    let defaultLanguage = options.defaultLanguage;
    let additionalLanguages = options.additionalLanguages;
    if (
      options.languages !== undefined &&
      options.defaultLanguage === undefined &&
      options.additionalLanguages === undefined
    ) {
      if (options.languages.length > 0) {
        defaultLanguage = options.languages[0];
      }
      if (options.languages.length > 1) {
        additionalLanguages = options.languages.slice(1);
      }
    }

    this._options = {
      apiKey,
      voice: options.voice,
      phonicAgent: options.phonicAgent,
      project: options.project,
      welcomeMessage: options.welcomeMessage,
      generateWelcomeMessage: options.generateWelcomeMessage,
      defaultLanguage,
      additionalLanguages,
      multilingualMode: options.multilingualMode,
      audioSpeed: options.audioSpeed,
      phonicTools: options.phonicTools,
      boostedKeywords: options.boostedKeywords,
      minWordsToInterrupt: options.minWordsToInterrupt,
      generateNoInputPokeText: options.generateNoInputPokeText,
      noInputPokeSec: options.noInputPokeSec,
      noInputPokeText: options.noInputPokeText,
      noInputEndConversationSec: options.noInputEndConversationSec,
      phonicModel: options.phonicModel,
      websocketTimeoutSec: options.websocketTimeoutSec,
      intelligenceLevel: options.intelligenceLevel,
      isWelcomeMessageInterruptible: options.isWelcomeMessageInterruptible,
      vadPrebufferDurationMs: options.vadPrebufferDurationMs,
      vadMinSpeechDurationMs: options.vadMinSpeechDurationMs,
      vadMinSilenceDurationMs: options.vadMinSilenceDurationMs,
      vadThreshold: options.vadThreshold,
      enableAssistantBackchannel: options.enableAssistantBackchannel,
      assistantBackchannelAggressiveness: options.assistantBackchannelAggressiveness,
      pronunciationDictionary: options.pronunciationDictionary,
      templateVariables: options.templateVariables,
      enableRedaction: options.enableRedaction,
      enableWatermarking: options.enableWatermarking,
      mcpServers: options.mcpServers,
      observabilityIntegrations: options.observabilityIntegrations,
      configurationEndpoint: options.configurationEndpoint,
      additionalParams: options.additionalParams,
      externalId: options.externalId,
      dataRetentionPolicy: options.dataRetentionPolicy,
      externalStoragePolicy: options.externalStoragePolicy,
      configsForTools: options.configsForTools,
      forbidSpeechAfterToolCall: options.forbidSpeechAfterToolCall,
      onConversationCreated: options.onConversationCreated,
      connOptions: options.connOptions ?? DEFAULT_API_CONNECT_OPTIONS,
      model: options.model ?? DEFAULT_MODEL,
      baseUrl: options.baseUrl,
    };

    if (options.forbidSpeechAfterToolCall) {
      log().warn(
        '`forbidSpeechAfterToolCall` is deprecated and will be removed in a future release; ' +
          'set `forbid_speech_after_tool_call` per tool via `configsForTools` instead.',
      );
    }
  }

  /**
   * Create a new realtime session
   */
  session(options?: llm.RealtimeSessionOptions): RealtimeSession {
    const session = new RealtimeSession(this, options);
    this._activeSession = session;
    return session;
  }

  /**
   * Change Phonic config fields on the active session mid-conversation (e.g. switch `defaultLanguage`
   * when advancing to the next task). Applied immediately via a Phonic `reset`. When the default
   * language changes and `additionalLanguages` isn't set, the previous default is rotated into
   * `additionalLanguages` (and the new default removed) so the language set stays intact — the API
   * rejects a default that also appears there. No-op (with a warning) when there is no active session.
   */
  updateOptions(config: PhonicConfig): void {
    if (!this._activeSession) {
      log().warn('Phonic updateOptions called but there is no active session');
      return;
    }
    this._activeSession.updateOptions(config);
  }

  async close(): Promise<void> {}
}

interface GenerationState {
  responseId: string;
  messageChannel: stream.StreamChannel<llm.MessageGeneration>;
  functionChannel: stream.StreamChannel<llm.FunctionCall>;
  textChannel: stream.StreamChannel<string | TimedString>;
  audioChannel: stream.StreamChannel<AudioFrame>;
  outputText: string;
  audioCursorSec: number;
}

/**
 * Realtime session for Phonic (https://docs.phonic.co/)
 */
/**
 * Phonic ended the conversation because no input was received within
 * `noInputEndConversationSec`.
 */
export class PhonicNoInputTimeoutError extends APIError {
  constructor(message: string) {
    super(message, { retryable: false });
    this.name = 'PhonicNoInputTimeoutError';
  }
}

export type ConversationEndedReason = 'assistant_ended_conversation' | 'time_limit_reached';

/** Emitted as `phonic_conversation_ended` when Phonic ends the conversation normally. */
export interface PhonicConversationEndedEvent {
  reason: ConversationEndedReason;
}

export class RealtimeSession extends llm.RealtimeSession {
  private _tools: llm.ToolContext = llm.ToolContext.empty();
  private _chatCtx = llm.ChatContext.empty();

  private phonicModel: RealtimeModel;
  private options: RealtimeModelOptions;
  // Per session, not in the options object that the model and its sessions share.
  private instructions?: string;
  private bstream: AudioByteStream;
  private inputResampler?: AudioResampler;
  private inputResamplerInputRate?: number;

  private currentGeneration?: GenerationState;
  private conversationId?: string;

  private client: PhonicClient;
  private socket?: Awaited<ReturnType<PhonicClient['conversations']['connect']>>;
  #logger = log();
  private closed = false;
  private conversationEnded = false;
  private configSent = false;
  // Caller audio pushed before the config is sent, flushed right after it. Phonic queues audio that
  // arrives after the config until the conversation is ready, so nothing said at startup is lost.
  private pendingAudio: Phonic.AudioChunkPayload[] = [];
  private optionsResetScheduled = false;
  private instructionsReady = new Future<void>();
  private toolsReady = new Future<void>();
  private closedFuture = new Future<void, never>();
  private connectTask: Promise<void>;
  private toolDefinitions: Phonic.InlineWebSocketTool[] = [];
  private configsForTools = new Map<string, PhonicToolConfig>();
  private pendingToolCallIds = new Set<string>();
  private readyToStart = new Future<void>();
  private pendingGenerateReplyFut?: Future<llm.GenerationCreatedEvent>;
  private generateReplyRequestId = 0;
  private systemPromptPostfix = '';
  private pendingUserText?: string;

  constructor(realtimeModel: RealtimeModel, sessionOptions?: llm.RealtimeSessionOptions) {
    super(realtimeModel);
    this.phonicModel = realtimeModel;
    this.options = realtimeModel._options;

    this.client = new PhonicClient({
      apiKey: this.options.apiKey,
      baseUrl: this.options.baseUrl,
      reconnectConversationOnAbnormalDisconnect: true,
    });
    this.bstream = new AudioByteStream(
      PHONIC_INPUT_SAMPLE_RATE,
      PHONIC_NUM_CHANNELS,
      (PHONIC_INPUT_SAMPLE_RATE * PHONIC_INPUT_FRAME_MS) / 1000,
    );

    // Phonic sends its config after it has the instructions and the tools. Seeded options are the
    // whole initial config, so tools left out start empty. Phonic has no default instructions, so
    // without them connect() waits for updateInstructions().
    // The updates below apply before connect() starts, because config is not sent yet.
    if (
      sessionOptions?.instructions !== undefined ||
      sessionOptions?.chatCtx !== undefined ||
      sessionOptions?.tools !== undefined
    ) {
      if (sessionOptions.chatCtx !== undefined) {
        void this.updateChatCtx(sessionOptions.chatCtx);
      }
      if (sessionOptions.instructions !== undefined) {
        void this.updateInstructions(sessionOptions.instructions);
      }
      void this.updateTools(sessionOptions.tools ?? llm.ToolContext.empty());
    }

    this.connectTask = this.connect().catch((error: unknown) => {
      const normalizedError = asError(error);
      this.emitError(normalizedError, false);
    });
  }

  get chatCtx(): llm.ChatContext {
    return this._chatCtx.copy();
  }

  get tools(): llm.ToolContext {
    return this._tools.copy();
  }

  async updateInstructions(instructions: string): Promise<void> {
    if (this.configSent) {
      this.#logger.warn(
        'updateInstructions called after config was already sent. Phonic does not support updating instructions mid-session.',
      );
      return;
    }
    this.instructions = instructions;
    this.instructionsReady.resolve();
  }

  async updateChatCtx(chatCtx: llm.ChatContext): Promise<void> {
    if (!this.configSent) {
      if (chatCtx.items.length > 0) {
        const turnHistory = this.buildTurnHistory(chatCtx);
        if (turnHistory) {
          this.#logger.debug(
            'updateChatCtx called with messages prior to config being sent to Phonic. Including conversation state in system instructions.',
          );
          this.systemPromptPostfix = CONVERSATION_HISTORY_PREFIX + turnHistory;
        }
        this._chatCtx = chatCtx.copy();
      }
      return;
    }

    const diffOps = llm.computeChatCtxDiff(this._chatCtx, chatCtx);
    let sentToolCallOutput = false;
    let sentAddSystemMessage = false;
    let forbidSpeech = false;
    let bufferedUserText = false;
    const lastItemId =
      chatCtx.items.length > 0 ? chatCtx.items[chatCtx.items.length - 1]?.id : undefined;

    for (const [, itemId] of diffOps.toCreate) {
      const item = chatCtx.getById(itemId);
      if (item?.type === 'function_call_output' && this.pendingToolCallIds.has(item.callId)) {
        this.pendingToolCallIds.delete(item.callId);
        this.#logger.info(`Sending tool call output for ${item.name} (call_id: ${item.callId})`);
        this.socket?.sendToolCallOutput({
          type: 'tool_call_output',
          tool_call_id: item.callId,
          output: item.output,
        });
        sentToolCallOutput = true;
        if (
          !item.replyRequired ||
          (item.name && this.configsForTools.get(item.name)?.forbid_speech_after_tool_call)
        ) {
          forbidSpeech = true;
        }
      }
      if (item?.type === 'message') {
        if ((item.role === 'system' || item.role === 'developer') && item.rawTextContent) {
          this.#logger.debug(
            { 'lk.pii.system_message': item.rawTextContent },
            'sending add system message',
          );
          this.socket?.sendAddSystemMessage({
            type: 'add_system_message',
            system_message: item.rawTextContent,
          });
          sentAddSystemMessage = true;
        }

        // Only treat a user message as text input when it's appended at the tail of the context.
        if (item.role === 'user' && itemId === lastItemId && item.rawTextContent) {
          this.#logger.debug({ 'lk.pii.text': item.rawTextContent }, 'received user text input');
          this.pendingUserText = item.rawTextContent;
          bufferedUserText = true;
        }
      }
    }

    this._chatCtx = chatCtx.copy();

    if (!sentToolCallOutput && !sentAddSystemMessage && !bufferedUserText) {
      this.#logger.warn(
        'updateChatCtx called but no new tool call outputs to send. Phonic does not support general chat context updates.',
      );
    }
    // Skip opening a new assistant turn when the tool forbids speech after its call:
    // Phonic will not speak, so the generation would otherwise dangle open (never
    // receiving audio nor a finished-speaking event) until the handoff reset / close.
    if (sentToolCallOutput && !forbidSpeech) {
      this.startNewAssistantTurn({ userInitiated: false });
    }
  }

  async updateTools(tools: llm.ToolContext): Promise<void> {
    if (this.configSent) {
      this.#logger.warn(
        'updateTools called after config was already sent. Phonic does not support updating tools mid-session.',
      );
      return;
    }

    this._tools = tools.copy();
    this.toolDefinitions = this.buildToolDefinitions(tools);

    this.toolsReady.resolve();
  }

  private buildToolDefinitions(tools: llm.ToolContext): Phonic.InlineWebSocketTool[] {
    this.configsForTools = new Map((this.options.configsForTools ?? []).map((c) => [c.name, c]));
    // Deprecated: fold forbidSpeechAfterToolCall (list of tool names) into the per-tool configs;
    // an explicit configsForTools entry for the same tool wins.
    for (const name of this.options.forbidSpeechAfterToolCall ?? []) {
      const cfg = this.configsForTools.get(name);
      if (cfg === undefined) {
        this.configsForTools.set(name, { name, forbid_speech_after_tool_call: true });
      } else if (cfg.forbid_speech_after_tool_call === undefined) {
        this.configsForTools.set(name, { ...cfg, forbid_speech_after_tool_call: true });
      }
    }
    // TODO: support provider tools in the Phonic schema.
    return tools
      .flatten()
      .filter(llm.isFunctionTool)
      .map((t) => {
        const cfg = this.configsForTools.get(t.name);
        return {
          type: 'custom_websocket',
          tool_schema: {
            type: 'function',
            function: {
              name: t.name,
              description: t.description,
              parameters: llm.toJsonSchema(t.parameters) as Phonic.OpenAiFunctionParameters,
              strict: true,
            },
          },
          tool_call_output_timeout_ms: TOOL_CALL_OUTPUT_TIMEOUT_MS,
          // fixed, not configurable: the plugin does not support tool calls during agent speech
          wait_for_speech_before_tool_call: true,
          require_speech_before_tool_call: cfg?.require_speech_before_tool_call ?? false,
          allow_tool_chaining: cfg?.allow_tool_chaining ?? false,
          forbid_speech_after_tool_call: cfg?.forbid_speech_after_tool_call ?? false,
          forbid_tool_call_after_speech: cfg?.forbid_tool_call_after_speech ?? false,
        };
      });
  }

  // A phonicTools entry: an inline built-in object when it's a built-in with a config in
  // configsForTools (so respond_after_sec / speech_before_tool_call reach Phonic), else the bare name
  // (which uses the tool's default config).
  private serializePhonicTools(): Phonic.ToolDefinition[] {
    return (this.options.phonicTools ?? []).map((name): Phonic.ToolDefinition => {
      if (!BUILT_IN_TOOL_NAMES.has(name)) return name;
      const cfg = this.configsForTools.get(name);
      if (name === 'choose_not_to_respond') {
        if (cfg?.respond_after_sec === undefined) return name;
        return {
          type: 'built_in',
          name,
          tool_config: { respond_after_sec: cfg.respond_after_sec },
        };
      }
      // keypad_input, natural_conversation_ending. name is a string here (not narrowed to the
      // literal union), so cast it to the built-in name type; the config is passed through as-is.
      if (cfg?.speech_before_tool_call === undefined) return name;
      return {
        type: 'built_in',
        name: name as Phonic.BuiltInToolDefinition.Name,
        tool_config: {
          speech_before_tool_call:
            cfg.speech_before_tool_call as Phonic.BuiltInToolConfig['speech_before_tool_call'],
        },
      };
    });
  }

  override async _updateSession(
    instructions?: string,
    chatCtx?: llm.ChatContext,
    tools?: llm.ToolContext,
  ): Promise<void> {
    if (!this.configSent) {
      await super._updateSession(instructions, chatCtx, tools);
      return;
    }
    await this.readyToStart.await;
    if (instructions !== undefined) {
      this.instructions = instructions;
    }
    if (tools !== undefined) {
      this._tools = tools.copy();
      this.toolDefinitions = this.buildToolDefinitions(tools);
    }
    if (chatCtx !== undefined) {
      this._chatCtx = chatCtx.copy();
    }

    this.sendMidSessionReset();
  }

  /**
   * Rebuild the Phonic config from the current options, instructions, tools and conversation
   * history and send a `reset`, so a mid-session change (an Agent handoff via `_updateSession`
   * or a config change via `updateOptions`) takes effect. No-op if the socket isn't open yet.
   */
  private sendMidSessionReset(): void {
    let systemPrompt = this.instructions ?? '';
    const history = this.buildTurnHistory(this._chatCtx);
    if (history) {
      systemPrompt += CONVERSATION_HISTORY_PREFIX + history;
    }

    this.closeCurrentGeneration({ interrupted: true });
    this.pendingUserText = undefined;

    const toolsPayload: Phonic.ToolDefinition[] = [
      ...this.serializePhonicTools(),
      ...this.toolDefinitions,
    ];

    if (this.socket) {
      this.#logger.info('Sending mid-session reset to Phonic');
      this.socket.sendReset({
        type: 'reset',
        config: this.buildConfigOptions({ systemPrompt, toolsPayload }),
      });
    }
  }

  /**
   * Change Phonic config fields mid-session (e.g. `defaultLanguage`, `voice`, `boostedKeywords`,
   * no-input-poke settings). Only the fields you pass are changed and applied immediately by sending
   * a Phonic `reset`; fields left unset keep their current values. Instructions are driven by the
   * Agent handoff (`updateInstructions`) and aren't accepted here. `toolChoice` (the base
   * `updateOptions` param, sent by the framework) is not supported by Phonic and is ignored.
   *
   * Typically driven by `RealtimeModel.updateOptions(config)` around a task advance to switch the
   * language (or any other field) for the next reply. When the default language changes and the
   * caller doesn't set `additionalLanguages`, the previous default is rotated into
   * `additionalLanguages` (and the new default removed) so the language set stays intact — the API
   * rejects a default that also appears in `additionalLanguages`.
   */
  updateOptions(options: PhonicConfig & { toolChoice?: llm.ToolChoice | null }): void {
    // toolChoice is the base updateOptions param (the framework sends it every turn); Phonic does
    // not support it and ignores it. Every other field is an optional config change.
    const { toolChoice: _toolChoice, ...config } = options;
    if (this.closed || Object.keys(config).length === 0) {
      return;
    }

    if (
      config.defaultLanguage !== undefined &&
      config.defaultLanguage !== this.options.defaultLanguage &&
      config.additionalLanguages === undefined
    ) {
      const previousDefaultLanguage = this.options.defaultLanguage;
      config.additionalLanguages = [
        ...(previousDefaultLanguage !== undefined ? [previousDefaultLanguage] : []),
        ...(this.options.additionalLanguages ?? []),
      ].filter((lang, i, arr) => lang !== config.defaultLanguage && arr.indexOf(lang) === i);
    }
    let changed = false;
    const opts = this.options as unknown as Record<string, unknown>;
    for (const [key, value] of Object.entries(config)) {
      if (opts[key] !== value) {
        opts[key] = value;
        changed = true;
      }
    }
    if (!changed) return;

    // Tool-related fields are cached in configsForTools/toolDefinitions; rebuild them so the reset
    // carries the new tool behavior rather than the previously-serialized one.
    if (
      'configsForTools' in config ||
      'forbidSpeechAfterToolCall' in config ||
      'phonicTools' in config
    ) {
      this.toolDefinitions = this.buildToolDefinitions(this._tools);
    }

    if (!this.configSent || this.optionsResetScheduled) return;
    // updateOptions is synchronous; coalesce into a single background reset (the options are already
    // applied, so the latest reset carries them).
    this.optionsResetScheduled = true;
    void this.readyToStart.await
      .then(() => {
        this.optionsResetScheduled = false;
        if (!this.closed) this.sendMidSessionReset();
      })
      .catch((error) => {
        this.optionsResetScheduled = false;
        this.#logger.error(error, 'Phonic updateOptions mid-session reset failed');
      });
  }

  pushAudio(frame: AudioFrame): void {
    if (this.closed) {
      return;
    }

    for (const resampledFrame of this.resampleAudio(frame)) {
      for (const chunk of this.bstream.write(resampledFrame.data.buffer as ArrayBuffer)) {
        const bytes = Buffer.from(chunk.data.buffer, chunk.data.byteOffset, chunk.data.byteLength);
        const payload: Phonic.AudioChunkPayload = {
          type: 'audio_chunk',
          audio: bytes.toString('base64'),
        };

        if (!this.configSent || !this.socket) {
          this.pendingAudio.push(payload);
          continue;
        }
        this.socket.sendAudioChunk(payload);
      }
    }
  }

  async generateReply(
    instructions?: string,
    options: { signal?: AbortSignal; toolChoice?: llm.ToolChoice; tools?: llm.ToolContext } = {},
  ): Promise<llm.GenerationCreatedEvent> {
    if (options.tools !== undefined) {
      this.#logger.warn('per-response tools is not supported by Phonic Realtime API, ignoring');
    }
    if (this.closed) {
      return Promise.reject(new Error('session is closed'));
    }

    if (this.pendingGenerateReplyFut && !this.pendingGenerateReplyFut.done) {
      const oldFut = this.pendingGenerateReplyFut;
      this.pendingGenerateReplyFut = undefined;
      oldFut.reject(new Error('generateReply superseded by a newer generateReply call'));
    }

    const requestId = ++this.generateReplyRequestId;
    this.closeCurrentGeneration({ interrupted: false });
    const fut = new Future<llm.GenerationCreatedEvent>();
    this.pendingGenerateReplyFut = fut;

    const onAbort = () => {
      if (this.pendingGenerateReplyFut !== fut) {
        return;
      }
      this.pendingGenerateReplyFut = undefined;
      this.generateReplyRequestId += 1;
      this.pendingUserText = undefined;
      if (!fut.done) {
        fut.reject(new Error('generateReply aborted'));
      }
    };

    if (options.signal?.aborted) {
      onAbort();
      return fut.await;
    }

    options.signal?.addEventListener('abort', onAbort, { once: true });
    this.sendGenerateReply(instructions, requestId);

    return fut.await.finally(() => {
      options.signal?.removeEventListener('abort', onAbort);
    });
  }

  private async sendGenerateReply(
    instructions: string | undefined,
    requestId: number,
  ): Promise<void> {
    await this.readyToStart.await;
    if (requestId !== this.generateReplyRequestId) {
      return;
    }

    if (this.closed || !this.socket) {
      this.pendingGenerateReplyFut?.reject(new Error('session is closed'));
      this.pendingGenerateReplyFut = undefined;
      return;
    }

    let systemMessage = instructions;
    if (this.pendingUserText) {
      const userTextInstruction =
        `The user sent the following text message: "${this.pendingUserText}". ` +
        'Please respond to their message.';
      systemMessage = systemMessage
        ? `${systemMessage}\n\n${userTextInstruction}`
        : userTextInstruction;
      this.pendingUserText = undefined;
    }

    this.socket.sendGenerateReply({ type: 'generate_reply', system_message: systemMessage });
  }

  async commitAudio(): Promise<void> {
    this.#logger.warn('commitAudio is not supported by the Phonic realtime model.');
  }
  async clearAudio(): Promise<void> {
    this.#logger.warn('clearAudio is not supported by the Phonic realtime model.');
  }

  async interrupt(): Promise<void> {
    this.#logger.warn(
      'interrupt() is not supported by Phonic realtime model. User interruptions are automatically handled by Phonic.',
    );
  }

  async truncate(_options: { messageId: string; audioEndMs: number; audioTranscript?: string }) {
    this.#logger.warn('truncate is not supported by the Phonic realtime model.');
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.phonicModel._activeSession === this) {
      this.phonicModel._activeSession = undefined;
    }
    this.closedFuture.resolve();
    this.pendingAudio = [];
    this.instructionsReady.resolve();
    this.toolsReady.resolve();
    this.readyToStart.resolve();
    this.closeCurrentGeneration({ interrupted: false });
    this.rejectPendingGenerateReply();
    this.inputResampler?.close();
    this.inputResampler = undefined;
    this.socket?.close();
    await this.connectTask;
    await super.close();
  }

  private async connect(): Promise<void> {
    this.socket = await this.client.conversations.connect({
      headers: { 'x-phonic-client': 'livekit-agents-js' },
      reconnectAttempts: this.options.connOptions.maxRetry,
    });

    if (this.closed) {
      this.socket.close();
      return;
    }

    this.socket.on('message', (message: unknown) =>
      this.handleServerMessage(message as ServerEvent),
    );
    this.socket.on('error', (error: Error) => this.emitError(error, false));
    this.socket.on('close', (event: { code?: number; reason?: string }) => {
      this.closeCurrentGeneration({ interrupted: false });
      this.rejectPendingGenerateReply();
      if (this.closed || event.code === WS_CLOSE_NORMAL) {
        return;
      }
      if (event.code === WS_CLOSE_NO_INPUT_TIMEOUT) {
        this.emitError(new PhonicNoInputTimeoutError(event.reason ?? 'no input received'), false);
      } else if (event.code === WS_CLOSE_TIME_LIMIT_REACHED) {
        this.endConversation('time_limit_reached');
      } else {
        this.emitError(new Error(`Phonic STS socket closed with code ${event.code ?? -1}`), false);
      }
    });

    await Promise.race([this.socket.waitForOpen(), this.closedFuture.await]);
    if (this.closed) {
      this.socket.close();
      return;
    }

    await this.instructionsReady.await;
    await this.toolsReady.await;
    if (this.closed) return;

    if (this.instructions === undefined) {
      this.emitError(
        new Error('Instructions are required to start a conversation with Phonic.'),
        false,
      );
      return;
    }

    this.configSent = true;
    this.socket.sendConfig({
      type: 'config',
      model: this.options.model as Phonic.ConfigPayload['model'],
      ...this.buildConfigOptions({
        systemPrompt: this.instructions + this.systemPromptPostfix,
        toolsPayload: [...this.serializePhonicTools(), ...this.toolDefinitions],
      }),
    });
    for (const payload of this.pendingAudio) {
      this.socket.sendAudioChunk(payload);
    }
    this.pendingAudio = [];
  }

  private handleServerMessage(message: ServerEvent): void {
    if (this.closed) {
      return;
    }

    switch (message.type) {
      case 'assistant_started_speaking':
        if (this.currentGeneration === undefined) {
          this.startNewAssistantTurn({ userInitiated: false });
        }
        break;
      case 'assistant_finished_speaking':
        this.finishAssistantTurn();
        break;
      case 'audio_chunk':
        this.handleAudioChunk(message);
        break;
      case 'input_text':
        this.handleInputText(message);
        break;
      case 'user_started_speaking':
        this.handleInputSpeechStarted();
        break;
      case 'user_finished_speaking':
        this.handleInputSpeechStopped();
        break;
      case 'tool_call':
        this.handleToolCall(message);
        break;
      case 'error':
        this.emitError(new Error(message.error.message), false);
        break;
      case 'assistant_ended_conversation':
        this.endConversation('assistant_ended_conversation');
        this.socket?.close();
        break;
      case 'conversation_created':
        this.conversationId = message.conversation_id;
        this.#logger.info(`Phonic Conversation began with ID: ${this.conversationId}`);
        this.options.onConversationCreated?.(this.conversationId);
        break;
      case 'tool_call_interrupted':
        this.handleToolCallInterrupted(message);
        break;
      case 'ready_to_start_conversation':
        this.readyToStart.resolve();
        break;
      case 'assistant_chose_not_to_respond':
      case 'input_cancelled':
      case 'tool_call_output_processed':
      case 'dtmf':
      default:
        break;
    }
  }

  private handleAudioChunk(message: Phonic.AudioChunkResponsePayload): void {
    /**
     * Although Phonic sends audio chunks when the assistant is not speaking (i.e. containing silence or background noise),
     * we only process the chunks when the assistant is speaking to align with the generations model, whereby new streams are created for each turn.
     */
    if (this.currentGeneration === undefined && message.text) {
      this.#logger.debug('Starting new generation due to text in audio chunk');
      this.startNewAssistantTurn({ userInitiated: false });
    }

    const gen = this.currentGeneration;
    if (gen === undefined) return;

    let audioFrame: AudioFrame | undefined;
    let audioDurationSec = 0;

    if (message.audio) {
      const bytes = Buffer.from(message.audio, 'base64');
      const sampleCount = Math.floor(bytes.byteLength / Int16Array.BYTES_PER_ELEMENT);
      if (sampleCount > 0) {
        const pcm = new Int16Array(
          bytes.buffer.slice(
            bytes.byteOffset,
            bytes.byteOffset + sampleCount * Int16Array.BYTES_PER_ELEMENT,
          ),
        );
        audioFrame = new AudioFrame(
          pcm,
          PHONIC_OUTPUT_SAMPLE_RATE,
          PHONIC_NUM_CHANNELS,
          sampleCount / PHONIC_NUM_CHANNELS,
        );
        audioDurationSec = audioFrame.samplesPerChannel / PHONIC_OUTPUT_SAMPLE_RATE;
      }
    }

    if (message.text) {
      gen.outputText += message.text;
      gen.textChannel.write(
        createTimedString({
          text: message.text,
          startTime: gen.audioCursorSec,
          endTime: gen.audioCursorSec + audioDurationSec,
        }),
      );
    }

    if (audioFrame) {
      gen.audioChannel.write(audioFrame);
      gen.audioCursorSec += audioDurationSec;
    }
  }

  private handleInputText(message: Phonic.InputTextPayload): void {
    const itemId = shortuuid('PI_');
    this.emit('input_audio_transcription_completed', {
      itemId,
      transcript: message.text,
      isFinal: true,
    });

    this._chatCtx.addMessage({
      role: 'user',
      content: message.text,
      id: itemId,
    });
  }

  private handleToolCall(message: Phonic.ToolCallPayload): void {
    this.pendingToolCallIds.add(message.tool_call_id);

    if (this.currentGeneration === undefined) {
      this.#logger.warn('Encountered tool call but no active generation. Starting new turn.');
      this.startNewAssistantTurn({ userInitiated: false });
    }

    this.currentGeneration!.functionChannel.write(
      llm.FunctionCall.create({
        callId: message.tool_call_id,
        name: message.tool_name,
        args: JSON.stringify(message.parameters),
      }),
    );
    // Close the generation after the tool call. With allow_tool_chaining enabled, any chained
    // follow-up call arrives as a new generation.
    this.closeCurrentGeneration({ interrupted: false });
  }

  private handleToolCallInterrupted(message: Phonic.ToolCallInterruptedPayload): void {
    this.pendingToolCallIds.delete(message.tool_call_id);
    this.#logger.warn(
      `Tool call for ${message.tool_name} (call_id: ${message.tool_call_id}) was cancelled due to user interruption.`,
    );
  }

  private handleInputSpeechStarted(): void {
    this.emit('input_speech_started', {});
    this.closeCurrentGeneration({ interrupted: true });
  }

  private handleInputSpeechStopped(): void {
    this.emit('input_speech_stopped', {
      userTranscriptionEnabled: true,
    });
  }

  private startNewAssistantTurn({
    userInitiated,
  }: {
    userInitiated: boolean;
  }): llm.GenerationCreatedEvent {
    if (this.currentGeneration) {
      this.closeCurrentGeneration({ interrupted: true });
    }

    const responseId = shortuuid('PS_');

    const textChannel = stream.createStreamChannel<string | TimedString>();
    const audioChannel = stream.createStreamChannel<AudioFrame>();
    const functionChannel = stream.createStreamChannel<llm.FunctionCall>();
    const messageChannel = stream.createStreamChannel<llm.MessageGeneration>();

    messageChannel.write({
      messageId: responseId,
      textStream: textChannel.stream(),
      audioStream: audioChannel.stream(),
      modalities: Promise.resolve(['audio', 'text']),
    });

    this.currentGeneration = {
      responseId,
      messageChannel,
      functionChannel,
      textChannel,
      audioChannel,
      outputText: '',
      audioCursorSec: 0,
    };

    const generationEvent: llm.GenerationCreatedEvent = {
      messageStream: messageChannel.stream(),
      functionStream: functionChannel.stream(),
      userInitiated,
      responseId,
    };

    if (this.pendingGenerateReplyFut && !this.pendingGenerateReplyFut.done) {
      generationEvent.userInitiated = true;
      this.pendingGenerateReplyFut.resolve(generationEvent);
      this.pendingGenerateReplyFut = undefined;
    }

    this.emit('generation_created', generationEvent);
    return generationEvent;
  }

  private finishAssistantTurn(): void {
    this.closeCurrentGeneration({ interrupted: false });
  }

  private closeCurrentGeneration({ interrupted }: { interrupted: boolean }): void {
    const gen = this.currentGeneration;
    if (!gen) return;

    if (gen.outputText) {
      this._chatCtx.addMessage({
        role: 'assistant',
        content: gen.outputText,
        id: gen.responseId,
        interrupted,
      });
    }

    gen.textChannel.close();
    gen.audioChannel.close();
    gen.functionChannel.close();
    gen.messageChannel.close();
    this.currentGeneration = undefined;
  }

  private rejectPendingGenerateReply(): void {
    if (this.pendingGenerateReplyFut && !this.pendingGenerateReplyFut.done) {
      this.pendingGenerateReplyFut.reject(new Error('session is closed'));
      this.pendingGenerateReplyFut = undefined;
    }
  }

  private endConversation(reason: ConversationEndedReason): void {
    if (this.conversationEnded) {
      return;
    }
    this.conversationEnded = true;
    this.#logger.info(`Phonic ended the conversation: ${reason}`);
    this.emit('phonic_conversation_ended', { reason } satisfies PhonicConversationEndedEvent);

    // End the agent session the same way an app-initiated shutdown would, letting the final
    // reply play out. Whether the room is deleted is left to the room options. There is no
    // public accessor for the job's primary session, so this reads the field
    // `telemetry.primarySession()` uses.
    const agentSession = getJobContext(false)?._primaryAgentSession;
    let ownsConversation = false;
    try {
      ownsConversation =
        agentSession?.currentAgent.getActivityOrThrow().realtimeLLMSession === this;
    } catch {
      // no running agent, so nothing owns this conversation yet
    }
    if (ownsConversation) {
      agentSession!.shutdown({ drain: true });
      return;
    }

    // Only the job's primary session can be shut down from here. Any other owner, such as a
    // second session, learns of the end as an error.
    this.emitError(
      new APIError(`Phonic ended the conversation: ${reason}`, { retryable: false }),
      false,
    );
  }

  private emitError(error: Error, recoverable: boolean): void {
    this.emit('error', {
      timestamp: Date.now(),
      label: 'phonic_realtime',
      type: 'realtime_model_error',
      error,
      recoverable,
    } satisfies llm.RealtimeModelError);
  }

  private buildConfigOptions({
    systemPrompt,
    toolsPayload,
  }: {
    systemPrompt: string;
    toolsPayload: Phonic.ToolDefinition[];
  }): Phonic.ConfigOptions {
    return {
      phonic_model: this.options.phonicModel,
      agent: this.options.phonicAgent,
      project: this.options.project,
      welcome_message: this.options.welcomeMessage,
      generate_welcome_message: this.options.generateWelcomeMessage,
      system_prompt: systemPrompt,
      voice_id: this.options.voice,
      input_format: 'pcm_24000',
      output_format: 'pcm_24000',
      ...(this.options.defaultLanguage !== undefined && {
        default_language: this.options.defaultLanguage,
      }),
      ...(this.options.additionalLanguages !== undefined && {
        additional_languages: this.options.additionalLanguages,
      }),
      ...(this.options.multilingualMode !== undefined && {
        multilingual_mode: this.options.multilingualMode,
      }),
      audio_speed: this.options.audioSpeed,
      tools: toolsPayload,
      boosted_keywords: this.options.boostedKeywords,
      ...(this.options.minWordsToInterrupt !== undefined && {
        min_words_to_interrupt: this.options.minWordsToInterrupt,
      }),
      generate_no_input_poke_text: this.options.generateNoInputPokeText,
      no_input_poke_sec: this.options.noInputPokeSec,
      no_input_poke_text: this.options.noInputPokeText,
      no_input_end_conversation_sec: this.options.noInputEndConversationSec,
      websocket_timeout_sec: this.options.websocketTimeoutSec,
      intelligence_level: this.options.intelligenceLevel,
      is_welcome_message_interruptible: this.options.isWelcomeMessageInterruptible,
      vad_prebuffer_duration_ms: this.options.vadPrebufferDurationMs,
      vad_min_speech_duration_ms: this.options.vadMinSpeechDurationMs,
      vad_min_silence_duration_ms: this.options.vadMinSilenceDurationMs,
      vad_threshold: this.options.vadThreshold,
      enable_assistant_backchannel: this.options.enableAssistantBackchannel,
      assistant_backchannel_aggressiveness: this.options.assistantBackchannelAggressiveness,
      pronunciation_dictionary: this.options.pronunciationDictionary,
      template_variables: this.options.templateVariables,
      enable_redaction: this.options.enableRedaction,
      enable_watermarking: this.options.enableWatermarking,
      mcp_servers: this.options.mcpServers,
      observability_integrations: this.options.observabilityIntegrations,
      configuration_endpoint: this.options.configurationEndpoint,
      additional_params: this.options.additionalParams,
      external_id: this.options.externalId,
      data_retention_policy: this.options.dataRetentionPolicy,
      external_storage_policy: this.options.externalStoragePolicy,
      stream_ahead_of_real_time: true,
    };
  }

  private buildTurnHistory(chatCtx: llm.ChatContext): string | undefined {
    const lines: string[] = [];
    for (const item of chatCtx.items) {
      const text = chatItemToText(item);
      if (text) lines.push(text);
    }
    if (lines.length === 0) return undefined;
    return lines.join('\n');
  }

  private *resampleAudio(frame: AudioFrame): Generator<AudioFrame> {
    if (this.inputResampler) {
      if (frame.sampleRate !== this.inputResamplerInputRate) {
        this.inputResampler.close();
        this.inputResampler = undefined;
        this.inputResamplerInputRate = undefined;
      }
    }

    if (
      this.inputResampler === undefined &&
      (frame.sampleRate !== PHONIC_INPUT_SAMPLE_RATE || frame.channels !== PHONIC_NUM_CHANNELS)
    ) {
      this.inputResampler = new AudioResampler(
        frame.sampleRate,
        PHONIC_INPUT_SAMPLE_RATE,
        PHONIC_NUM_CHANNELS,
      );
      this.inputResamplerInputRate = frame.sampleRate;
    }

    if (this.inputResampler) {
      for (const resampledFrame of this.inputResampler.push(frame)) {
        yield resampledFrame;
      }
    } else {
      yield frame;
    }
  }
}

function chatItemToText(item: llm.ChatItem): string | undefined {
  if (item.type === 'message') {
    const text = item.rawTextContent?.trim();
    if (!text) return undefined;
    return `<${item.role}>${text}</${item.role}>`;
  }
  if (item.type === 'function_call') {
    return `<tool_call name="${item.name}">${item.args}</tool_call>`;
  }
  if (item.type === 'function_call_output') {
    const tag = item.isError ? 'tool_error' : 'tool_output';
    return `<${tag} name="${item.name}">${item.output.slice(0, TOOL_CALL_OUTPUT_MAX_CHARS_FOR_HISTORY)}</${tag}>`;
  }
  return undefined;
}
