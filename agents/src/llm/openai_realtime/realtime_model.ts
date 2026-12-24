// SPDX-FileCopyrightText: 2024 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { Mutex } from '@livekit/mutex';
import { AudioFrame, AudioResampler, combineAudioFrames } from '@livekit/rtc-node';
import { type MessageEvent, WebSocket } from 'ws';
import {
  APIConnectionError,
  APIError,
  APIStatusError,
  APITimeoutError,
  isAPIError,
} from '../../_exceptions.js';
import { AudioByteStream } from '../../audio.js';
import { log } from '../../log.js';
import type * as metrics from '../../metrics/index.js';
import * as stream from '../../stream/index.js';
import { ATTR_ERROR_TYPE, ATTR_LK_ERROR, ATTR_LK_ERRORS } from '../../telemetry/trace_types.js';
import type { APIConnectOptions } from '../../types.js';
import { DEFAULT_API_CONNECT_OPTIONS } from '../../types.js';
import {
  Future,
  Queue,
  Task,
  cancelAndWait,
  combineSignals,
  delay,
  shortuuid,
  waitUntilAborted,
} from '../../utils.js';
import { type TimedString, createTimedString } from '../../voice/io.js';
import * as llm from '../index.js';
import * as api_proto from './api_proto.js';

// if LK_OPENAI_DEBUG convert it to a number, otherwise set it to 0
const lkOaiDebug = process.env.LK_OPENAI_DEBUG ? Number(process.env.LK_OPENAI_DEBUG) : 0;

const SAMPLE_RATE = 24000;
const NUM_CHANNELS = 1;
const BASE_URL = 'https://api.openai.com/v1';

const MOCK_AUDIO_ID_PREFIX = 'lk_mock_audio_item_';

/**
 * Returns a currently valid Azure Entra token. Called before every websocket (re)connect so long
 * sessions keep working after the first token expires. Implementations should cache and return the
 * same token until it nears expiry (as `@azure/identity` credentials already do). A provider that
 * does not settle within `connOptions.timeoutMs` fails that connect attempt, which is then retried.
 *
 * @public
 */
export type EntraTokenProvider = () => string | Promise<string>;

interface RealtimeOptions {
  model: api_proto.Model;
  voice: api_proto.Voice;
  toolChoice?: llm.ToolChoice;
  inputAudioTranscription?: api_proto.InputAudioTranscription | null;
  inputAudioNoiseReduction?: api_proto.NoiseReduction | null;
  turnDetection?: api_proto.TurnDetectionType | null;
  maxResponseOutputTokens?: number | 'inf';
  speed?: number;
  tracing?: api_proto.TracingConfig | null;
  reasoning?: api_proto.Reasoning;
  apiKey?: string;
  baseURL: string;
  isAzure: boolean;
  azureDeployment?: string;
  entraToken?: string;
  entraTokenProvider?: EntraTokenProvider;
  apiVersion?: string;
  maxSessionDuration: number | null;
  // reset the connection after this many seconds if provided
  connOptions: APIConnectOptions;
  modalities: api_proto.Modality[];
}

/** @internal */
export interface MessageGeneration {
  messageId: string;
  textChannel: stream.StreamChannel<string | TimedString>;
  audioChannel: stream.StreamChannel<AudioFrame>;
  audioTranscript: string;
  modalities: Future<('text' | 'audio')[]>;
}

/** @internal */
export interface ResponseGeneration {
  messageChannel: stream.StreamChannel<llm.MessageGeneration>;
  functionChannel: stream.StreamChannel<llm.FunctionCall>;
  messages: Map<string, MessageGeneration>;

  /** @internal */
  _doneFut: Future;
  /** @internal */
  _createdTimestamp: number;
  /** @internal */
  _firstTokenTimestamp?: number;
}

/** @internal */
export class DiscardedGeneration {
  readonly discarded = true;
}

// These server-side errors cannot be fixed by reconnecting; retrying only loops forever.
const FATAL_ERROR_CODES = new Set([
  'insufficient_quota',
  'invalid_api_key',
  'account_deactivated',
  'billing_hard_limit_reached',
]);

/** @internal Exported for testing purposes */
export function isFatalError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  const { code, type } = error as { code?: unknown; type?: unknown };
  const errorCode = typeof code === 'string' && code.length > 0 ? code : type;
  return typeof errorCode === 'string' && FATAL_ERROR_CODES.has(errorCode);
}

class CreateResponseHandle {
  instructions?: string;
  doneFut: Future<llm.GenerationCreatedEvent>;
  timeout?: ReturnType<typeof setTimeout>;
  constructor({ instructions }: { instructions?: string }) {
    this.instructions = instructions;
    this.doneFut = new Future();
  }
}

const DEFAULT_FIRST_RETRY_INTERVAL_MS = 100;
const DEFAULT_TURN_DETECTION: api_proto.TurnDetectionType = {
  type: 'semantic_vad',
  eagerness: 'medium',
  create_response: true,
  interrupt_response: true,
};
const DEFAULT_INPUT_AUDIO_TRANSCRIPTION: api_proto.InputAudioTranscription = {
  model: 'gpt-4o-mini-transcribe',
};
const DEFAULT_TOOL_CHOICE: llm.ToolChoice = 'auto';
const DEFAULT_MAX_RESPONSE_OUTPUT_TOKENS: number | 'inf' = 'inf';

const AZURE_DEFAULT_INPUT_AUDIO_TRANSCRIPTION: api_proto.InputAudioTranscription = {
  model: 'whisper-1',
};

const AZURE_DEFAULT_TURN_DETECTION: api_proto.TurnDetectionType = {
  type: 'server_vad',
  threshold: 0.5,
  prefix_padding_ms: 300,
  silence_duration_ms: 200,
  create_response: true,
};

const DEFAULT_MAX_SESSION_DURATION = 20 * 60 * 1000; // 20 minutes
const DEFAULT_MODEL = 'gpt-realtime-2.1';
// Azure selects the model by deployment, so preserve its existing session label.
const AZURE_DEFAULT_MODEL = 'gpt-realtime';

const DEFAULT_REALTIME_MODEL_OPTIONS = {
  model: DEFAULT_MODEL,
  voice: 'marin',
  inputAudioTranscription: DEFAULT_INPUT_AUDIO_TRANSCRIPTION,
  inputAudioNoiseReduction: undefined as api_proto.NoiseReduction | undefined,
  turnDetection: DEFAULT_TURN_DETECTION,
  toolChoice: DEFAULT_TOOL_CHOICE,
  maxResponseOutputTokens: DEFAULT_MAX_RESPONSE_OUTPUT_TOKENS,
  maxSessionDuration: DEFAULT_MAX_SESSION_DURATION,
  connOptions: DEFAULT_API_CONNECT_OPTIONS,
  modalities: ['text', 'audio'] as api_proto.Modality[],
  tracing: undefined as api_proto.TracingConfig | undefined,
};
export class RealtimeModel extends llm.RealtimeModel {
  sampleRate = api_proto.SAMPLE_RATE;
  numChannels = api_proto.NUM_CHANNELS;
  inFrameSize = api_proto.IN_FRAME_SIZE;
  outFrameSize = api_proto.OUT_FRAME_SIZE;

  /* @internal */
  _options: RealtimeOptions;

  get model(): string {
    return this._options.model;
  }

  get provider(): string {
    try {
      const url = new URL(this._options.baseURL);
      return url.host;
    } catch {
      return 'api.openai.com';
    }
  }

  label(): string {
    return 'openai.RealtimeModel';
  }

  constructor(
    options: {
      /** Realtime model name. Defaults to "gpt-realtime-2.1" for OpenAI; Azure keeps "gpt-realtime" because the deployment selects the model. */
      model?: string;
      /** Reasoning configuration for reasoning-capable models such as "gpt-realtime-2.1". */
      reasoning?: api_proto.Reasoning;
      voice?: string;
      /** @deprecated Unused in GA API (v1). Temperature is no longer supported. */
      temperature?: number;
      toolChoice?: llm.ToolChoice;
      baseURL?: string;
      modalities?: api_proto.Modality[];
      inputAudioTranscription?: api_proto.InputAudioTranscription | null;
      inputAudioNoiseReduction?: api_proto.NoiseReduction | null;
      turnDetection?: api_proto.TurnDetectionType | null;
      speed?: number;
      tracing?: api_proto.TracingConfig | null;
      azureDeployment?: string;
      apiKey?: string;
      entraToken?: string;
      entraTokenProvider?: EntraTokenProvider;
      apiVersion?: string;
      maxSessionDuration?: number | null;
      connOptions?: APIConnectOptions;
    } = {},
  ) {
    const modalities = (options.modalities ||
      DEFAULT_REALTIME_MODEL_OPTIONS.modalities) as api_proto.Modality[];

    super({
      messageTruncation: true,
      turnDetection: options.turnDetection !== null,
      canDisableTurnDetection: options.turnDetection === undefined,
      userTranscription: options.inputAudioTranscription !== null,
      autoToolReplyGeneration: false,
      audioOutput: modalities.includes('audio'),
      manualFunctionCalls: true,
      midSessionChatCtxUpdate: true,
      midSessionInstructionsUpdate: true,
      midSessionToolsUpdate: true,
      perResponseToolChoice: true,
    });

    if (options.entraToken && options.entraTokenProvider) {
      throw new Error('`entraToken` and `entraTokenProvider` are mutually exclusive.');
    }

    const isAzure = !!(
      options.apiVersion ||
      options.entraToken ||
      options.entraTokenProvider ||
      options.azureDeployment
    );

    if (options.apiKey === '' && !isAzure) {
      throw new Error(
        'OpenAI API key is required, either using the argument or by setting the OPENAI_API_KEY environment variable',
      );
    }

    const apiKey = options.apiKey || process.env.OPENAI_API_KEY;

    if (!apiKey && !isAzure) {
      throw new Error(
        'OpenAI API key is required, either using the argument or by setting the OPENAI_API_KEY environment variable',
      );
    }

    if (!options.baseURL && isAzure) {
      const azureEndpoint = process.env.AZURE_OPENAI_ENDPOINT;
      if (!azureEndpoint) {
        throw new Error(
          'Missing Azure endpoint. Please pass base_url or set AZURE_OPENAI_ENDPOINT environment variable.',
        );
      }
      options.baseURL = `${azureEndpoint.replace(/\/$/, '')}/openai`;
    }

    const { modalities: _, ...optionsWithoutModalities } = options;
    this._options = {
      ...DEFAULT_REALTIME_MODEL_OPTIONS,
      ...optionsWithoutModalities,
      baseURL: options.baseURL || process.env.OPENAI_BASE_URL || BASE_URL,
      apiKey,
      isAzure,
      model: options.model ?? (isAzure ? AZURE_DEFAULT_MODEL : DEFAULT_MODEL),
      modalities,
    };
  }

  /**
   * Create a RealtimeModel instance configured for Azure OpenAI Service.
   *
   * @param azureDeployment - The name of your Azure OpenAI deployment.
   * @param azureEndpoint - The endpoint URL for your Azure OpenAI resource. If undefined, will attempt to read from the environment variable AZURE_OPENAI_ENDPOINT.
   * @param apiVersion - **Deprecated.** API version for legacy Azure OpenAI preview models. Will be removed on April 30, 2026. Omit for GA models.
   * @param apiKey - Azure OpenAI API key. If undefined, will attempt to read from the environment variable AZURE_OPENAI_API_KEY.
   * @param entraToken - Azure Entra authentication token. Required if not using API key authentication.
   *   A static token is used for every reconnect, so sessions that outlive the token's lifetime fail
   *   to reconnect. Prefer `entraTokenProvider` for long-running sessions.
   * @param entraTokenProvider - Function that returns a valid Azure Entra token. Called before every
   *   websocket (re)connect. Mutually exclusive with `entraToken`.
   * @param baseURL - Base URL for the API endpoint. If undefined, constructed from the azure_endpoint.
   * @param voice - Voice setting for audio outputs. Defaults to "marin".
   * @param inputAudioTranscription - Options for transcribing input audio. Defaults to @see DEFAULT_INPUT_AUDIO_TRANSCRIPTION.
   * @param inputAudioNoiseReduction - Options for noise reduction. Defaults to undefined.
   * @param turnDetection - Options for server-based voice activity detection (VAD). Defaults to @see DEFAULT_SERVER_VAD_OPTIONS.
   * @param speed - Speed of the audio output. Defaults to 1.0.
   * @param tracing - Tracing configuration. Defaults to undefined.
   *
   * @returns A RealtimeModel instance configured for Azure OpenAI Service.
   *
   * @throws Error if required Azure parameters are missing or invalid.
   */
  static withAzure({
    azureDeployment,
    azureEndpoint,
    apiVersion,
    apiKey,
    entraToken,
    entraTokenProvider,
    baseURL,
    voice = 'marin',
    temperature, // eslint-disable-line @typescript-eslint/no-unused-vars
    inputAudioTranscription = AZURE_DEFAULT_INPUT_AUDIO_TRANSCRIPTION,
    inputAudioNoiseReduction,
    turnDetection = AZURE_DEFAULT_TURN_DETECTION,
    speed,
    tracing,
  }: {
    azureDeployment: string;
    azureEndpoint?: string;
    apiVersion?: string;
    apiKey?: string;
    entraToken?: string;
    entraTokenProvider?: EntraTokenProvider;
    baseURL?: string;
    voice?: string;
    /** @deprecated Unused in GA API (v1). Temperature is no longer supported. */
    temperature?: number;
    inputAudioTranscription?: api_proto.InputAudioTranscription;
    inputAudioNoiseReduction?: api_proto.NoiseReduction;
    turnDetection?: api_proto.TurnDetectionType;
    speed?: number;
    tracing?: api_proto.TracingConfig;
  }) {
    apiKey = apiKey || process.env.AZURE_OPENAI_API_KEY;
    if (!apiKey && !entraToken && !entraTokenProvider) {
      throw new Error(
        'Missing credentials. Please pass one of `apiKey`, `entraToken`, `entraTokenProvider`, or the `AZURE_OPENAI_API_KEY` environment variable.',
      );
    }

    apiVersion = apiVersion || process.env.OPENAI_API_VERSION;
    if (apiVersion) {
      log().warn(
        {
          removalDate: '2026-04-30',
          hint: 'use the newer Azure OpenAI Realtime API without specifying an API version',
        },
        'apiVersion for Azure OpenAI Realtime is deprecated',
      );
    }

    if (!baseURL) {
      azureEndpoint = azureEndpoint || process.env.AZURE_OPENAI_ENDPOINT;
      if (!azureEndpoint) {
        throw new Error(
          'Missing Azure endpoint. Please pass the `azure_endpoint` parameter or set the `AZURE_OPENAI_ENDPOINT` environment variable.',
        );
      }
      baseURL = `${azureEndpoint.replace(/\/$/, '')}/openai`;
    }

    return new RealtimeModel({
      voice,
      inputAudioTranscription,
      inputAudioNoiseReduction,
      turnDetection,
      speed,
      tracing,
      apiKey,
      azureDeployment,
      apiVersion,
      entraToken,
      entraTokenProvider,
      baseURL,
    });
  }

  session(options?: llm.RealtimeSessionOptions) {
    return new RealtimeSession(this, options);
  }

  async close() {
    return;
  }
}

/**
 * In-place normalization of client event dicts for legacy Azure compatibility.
 *
 * The legacy Azure Realtime API uses "text" for assistant content parts,
 * while the newer OpenAI API uses "output_text".
 */
function normalizeAzureClientEvent(event: Record<string, unknown>): void {
  const item = event['item'] as Record<string, unknown> | undefined;
  if (!item) return;
  const content = item['content'] as Record<string, unknown>[] | undefined;
  if (!content) return;
  for (const contentPart of content) {
    if (contentPart['type'] === 'output_text') {
      contentPart['type'] = 'text';
    }
  }
}

/**
 * Build the conversational Realtime API WebSocket URL.
 *
 * The scheme of `baseURL` is respected: `http://` maps to `ws://`
 * and `https://` maps to `wss://`.
 *
 * @internal
 */
export function processBaseURL({
  baseURL,
  model,
  isAzure = false,
  azureDeployment,
  apiVersion,
}: {
  baseURL: string;
  model: string;
  isAzure: boolean;
  azureDeployment?: string;
  apiVersion?: string;
}): string {
  const url = new URL(baseURL);

  if (url.protocol === 'https:') {
    url.protocol = 'wss:';
  } else if (url.protocol === 'http:') {
    url.protocol = 'ws:';
  }

  const pathStripped = url.pathname.replace(/\/$/, '');
  if (isAzure) {
    if (['', '/openai'].includes(pathStripped)) {
      // Azure GA (no apiVersion) uses /v1/realtime; legacy preview uses /realtime.
      url.pathname = pathStripped + (apiVersion ? '/realtime' : '/v1/realtime');
    } else if (pathStripped === '/openai/v1') {
      url.pathname = '/openai/v1/realtime';
    }
  } else if (!url.pathname || ['', '/v1', '/openai', '/openai/v1'].includes(pathStripped)) {
    url.pathname = pathStripped + '/realtime';
  }

  if (isAzure) {
    // remove from endpoint URL if present
    url.searchParams.delete('api-version');
  }

  const queryParams: Record<string, string> = {};
  if (isAzure && apiVersion) {
    // Legacy Azure preview: /realtime?api-version=<v>&deployment=<d>
    queryParams['api-version'] = apiVersion;
    if (azureDeployment) {
      queryParams['deployment'] = azureDeployment;
    }
  } else if (isAzure) {
    // GA Azure: /v1/realtime?model=<deployment>
    if (!url.searchParams.has('model') && azureDeployment) {
      queryParams['model'] = azureDeployment;
    }
  } else {
    // Standard OpenAI: /realtime?model=<model>
    if (!url.searchParams.has('model')) {
      queryParams['model'] = model;
    }
  }

  for (const [key, value] of Object.entries(queryParams)) {
    if (!url.searchParams.has(key)) {
      url.searchParams.set(key, value);
    }
  }

  return url.toString();
}

/**
 * A session for the OpenAI Realtime API.
 *
 * This class is used to interact with the OpenAI Realtime API.
 * It is responsible for sending events to the OpenAI Realtime API and receiving events from it.
 *
 * It exposes two more events:
 * - openai_server_event_received: expose the raw server events from the OpenAI Realtime API
 * - openai_client_event_queued: expose the raw client events sent to the OpenAI Realtime API
 */
export class RealtimeSession extends llm.RealtimeSession {
  private _tools: llm.ToolContext = llm.ToolContext.empty();
  protected remoteChatCtx: llm.RemoteChatContext = new llm.RemoteChatContext();
  private messageChannel = new Queue<api_proto.ClientEvent>();
  private inputResampler?: AudioResampler;
  private inputRate?: number;
  protected instructions?: string;
  private oaiRealtimeModel: RealtimeModel;
  // Ref: python livekit-plugins/livekit-plugins-openai/livekit/plugins/openai/realtime/realtime_model.py - 795-797 lines
  // per-session copy of options so updateOptions can diff against the session's
  // own state instead of the shared model-level state.
  private _options: RealtimeOptions;
  protected currentGeneration?: ResponseGeneration | DiscardedGeneration;
  private responseCreatedFutures: { [id: string]: CreateResponseHandle } = {};
  private discardedEventIds = new Set<string>();

  private textModeRecoveryRetries: number = 0;

  private itemCreateFutures: { [id: string]: Future } = {};
  private itemDeleteFutures: { [id: string]: Future } = {};
  private chatCtxEventFutures: { [id: string]: Future } = {};
  private sentChatCtxEvents: { [id: string]: api_proto.ClientEvent } = {};
  private replayItemCreateEventIds: { [id: string]: string[] } = {};
  private replayItemCreateEventItems: { [eventId: string]: string } = {};

  private inputTranscriptAccumulators = new Map<string, Map<number, string>>();

  // Track items that have real server-side audio (created in current session, not restored)
  // Items restored after reconnection are text-only and cannot be truncated
  private audioCapableItemIds: Set<string> = new Set();

  private updateChatCtxLock = new Mutex();
  private updateFuncCtxLock = new Mutex();

  // 100ms chunks
  private bstream = new AudioByteStream(SAMPLE_RATE, NUM_CHANNELS, SAMPLE_RATE / 10);

  private pushedDurationMs: number = 0;

  #logger = log();
  #task: Task<void>;
  #closed = false;

  constructor(realtimeModel: RealtimeModel, options?: llm.RealtimeSessionOptions) {
    super(realtimeModel);

    this.oaiRealtimeModel = realtimeModel;
    // Ref: python livekit-plugins/livekit-plugins-openai/livekit/plugins/openai/realtime/realtime_model.py - 796-797 lines
    // Shallow copy (equivalent to Python's `dataclasses.replace`) so each
    // session has independent option state. Without this, updateOptions would
    // mutate the shared model._options before computing its diff, causing the
    // diff to always see "no change" and never send session.update.
    this._options = { ...realtimeModel._options };
    if (options?.turnDetectionDisabled) {
      this._options.turnDetection = null;
    }
    // Seed before the first session.update, so the instructions go in it. Sending them again
    // through updateInstructions or updateTools only replaces the same values.
    if (options?.instructions !== undefined) {
      this.instructions = options.instructions;
    }
    if (options?.tools !== undefined) {
      this._tools = options.tools.copy();
    }

    this.#task = Task.from(({ signal }) => this.#mainTask(signal));

    // The queued events go out when the socket connects, in the same order as a reconnect.
    this.sendEvent(this.createSessionUpdateEvent());
    if (Object.keys(this._tools.functionTools).length > 0) {
      this.sendEvent(this.createToolsUpdateEvent(this._tools));
    }
    if (options?.chatCtx !== undefined && options.chatCtx.items.length > 0) {
      // A later updateChatCtx with the same context waits for this one and then finds nothing new.
      // It sends items again only if this call times out or the server rejects an item.
      void this.updateChatCtx(options.chatCtx).catch((error) => {
        this.#logger.error({ error }, 'failed to apply the initial chat context');
      });
    }
  }

  protected hasInflightResponse(): boolean {
    return (
      this.currentGeneration !== undefined || Object.keys(this.responseCreatedFutures).length > 0
    );
  }

  sendEvent(command: api_proto.ClientEvent): void {
    this.messageChannel.put(command);
  }

  /** @internal */
  protected get realtimeOptions(): Readonly<RealtimeOptions> {
    return this._options;
  }

  /** @internal */
  protected isResponseCreatePending(eventId: string | undefined): boolean {
    return eventId !== undefined && this.responseCreatedFutures[eventId] !== undefined;
  }

  /** @internal */
  protected rejectPendingResponse(eventId: string | undefined, error: Error): void {
    if (!eventId) return;
    const handle = this.responseCreatedFutures[eventId];
    if (!handle) return;
    delete this.responseCreatedFutures[eventId];
    if (handle.timeout) clearTimeout(handle.timeout);
    if (!handle.doneFut.done) handle.doneFut.reject(error);
  }

  protected createSessionUpdateEvent(): api_proto.SessionUpdateEvent {
    const opts = this._options;
    const maxOutputTokens =
      opts.maxResponseOutputTokens === Infinity ? 'inf' : opts.maxResponseOutputTokens;

    if (opts.isAzure && opts.apiVersion) {
      // Legacy Azure preview API: flat format
      const modalities: api_proto.Modality[] = opts.modalities.includes('audio')
        ? ['text', 'audio']
        : ['text'];
      return {
        type: 'session.update',
        session: {
          model: opts.model,
          voice: opts.voice,
          input_audio_format: 'pcm16',
          output_audio_format: 'pcm16',
          modalities,
          turn_detection: opts.turnDetection,
          input_audio_transcription: opts.inputAudioTranscription,
          tool_choice: toOaiToolChoice(opts.toolChoice),
          max_response_output_tokens: maxOutputTokens,
          speed: opts.speed,
          instructions: this.instructions,
        },
      };
    }

    // GA format (OpenAI or Azure GA)
    const audioFormat: api_proto.AudioFormat = { type: 'audio/pcm', rate: SAMPLE_RATE };
    const modality: api_proto.Modality = opts.modalities.includes('audio') ? 'audio' : 'text';
    const includeReasoning = opts.reasoning && opts.model.startsWith('gpt-realtime-2');
    return {
      type: 'session.update',
      session: {
        type: 'realtime',
        model: opts.model,
        output_modalities: [modality],
        audio: {
          input: {
            format: audioFormat,
            noise_reduction: opts.inputAudioNoiseReduction,
            transcription: opts.inputAudioTranscription,
            turn_detection: opts.turnDetection,
          },
          output: {
            format: audioFormat,
            speed: opts.speed,
            voice: opts.voice,
          },
        },
        max_output_tokens: maxOutputTokens,
        tool_choice: toOaiToolChoice(opts.toolChoice),
        tracing: opts.tracing,
        instructions: this.instructions,
        ...(includeReasoning ? { reasoning: opts.reasoning } : {}),
      },
    };
  }

  get chatCtx() {
    return this.remoteChatCtx.toChatCtx();
  }

  get tools() {
    return this._tools.copy();
  }

  async updateChatCtx(_chatCtx: llm.ChatContext): Promise<void> {
    const unlock = await this.updateChatCtxLock.lock();
    try {
      const validation = llm.validateChatContextStructure(_chatCtx);
      const blockingErrors = validation.issues.filter(
        (issue: llm.ChatContextValidationIssue) =>
          issue.severity === 'error' && issue.code !== 'timestamp_order',
      );
      const timestampOrderIssue = validation.issues.find(
        (issue: llm.ChatContextValidationIssue) => issue.code === 'timestamp_order',
      );
      if (blockingErrors.length > 0) {
        this.#logger.error(
          { issues: validation.issues, blockingErrors },
          'invalid chat context supplied to updateChatCtx',
        );
        throw new Error(
          `Invalid chat context: ${validation.errors} errors, ${validation.warnings} warnings`,
        );
      }
      if (timestampOrderIssue) {
        this.#logger.warn(
          { timestampOrderIssue },
          'proceeding with non-monotonic createdAt ordering in realtime chat context',
        );
      }
      if (lkOaiDebug > 0 && validation.warnings > 0) {
        this.#logger.debug(
          {
            warnings: validation.warnings,
            issues: validation.issues,
          },
          'chat context warnings detected before realtime update',
        );
      }

      const events = await this.createChatCtxUpdateEvents(_chatCtx);
      const futures: Future<void>[] = [];
      const ownedCreateFutures: { [id: string]: Future<void> } = {};
      const ownedDeleteFutures: { [id: string]: Future<void> } = {};
      const ownedEventFutures: { [id: string]: Future<void> } = {};
      this.sentChatCtxEvents = {};

      const cleanupFutures = () => {
        for (const [itemId, future] of Object.entries(ownedDeleteFutures)) {
          if (this.itemDeleteFutures[itemId] === future) {
            delete this.itemDeleteFutures[itemId];
          }
        }
        for (const [itemId, future] of Object.entries(ownedCreateFutures)) {
          if (this.itemCreateFutures[itemId] === future) {
            delete this.itemCreateFutures[itemId];
          }
        }
        for (const [eventId, future] of Object.entries(ownedEventFutures)) {
          if (this.chatCtxEventFutures[eventId] === future) {
            delete this.chatCtxEventFutures[eventId];
          }
        }
      };

      for (const event of events) {
        let future: Future<void>;
        if (event.type === 'conversation.item.create') {
          future = new Future<void>();
          futures.push(future);
          this.itemCreateFutures[event.item.id] = future;
          ownedCreateFutures[event.item.id] = future;
        } else if (event.type == 'conversation.item.delete') {
          const existingDeleteFuture = this.itemDeleteFutures[event.item_id];
          if (existingDeleteFuture) {
            futures.push(existingDeleteFuture);
            continue;
          }
          future = new Future<void>();
          futures.push(future);
          this.itemDeleteFutures[event.item_id] = future;
          ownedDeleteFutures[event.item_id] = future;
        } else {
          continue;
        }

        if (event.event_id) {
          this.chatCtxEventFutures[event.event_id] = future;
          ownedEventFutures[event.event_id] = future;
        }

        this.sendEvent(event);
      }

      if (futures.length === 0) {
        return;
      }

      // wait for futures to resolve or timeout.
      // Cancel the timeout branch once futures resolve to avoid stale cleanup.
      const timeoutController = new AbortController();
      const timeoutPromise = delay(5000, { signal: timeoutController.signal }).then(() => {
        throw new llm.RealtimeError('update_chat_ctx timed out.');
      });

      try {
        const results = await Promise.race([
          Promise.allSettled(futures.map((fut) => fut.await)),
          timeoutPromise,
        ]);
        const rejected = results.filter((result) => result.status === 'rejected');
        if (rejected.length > 0) {
          this.#logger.warn(
            {
              modelLabel: this.oaiRealtimeModel.label(),
              [ATTR_LK_ERRORS]: rejected.map((result) => String(result.reason)),
            },
            'realtime provider rejected part of a chat context update',
          );
        }
      } finally {
        cleanupFutures();
        this.sentChatCtxEvents = {};
        if (!timeoutController.signal.aborted) {
          timeoutController.abort();
        }
      }
    } finally {
      unlock();
    }
  }

  protected async createChatCtxUpdateEvents(
    chatCtx: llm.ChatContext,
    addMockAudio: boolean = false,
  ): Promise<(api_proto.ConversationItemCreateEvent | api_proto.ConversationItemDeleteEvent)[]> {
    const newChatCtx = chatCtx.copy({
      excludeHandoff: true,
      excludeConfigUpdate: true,
    });
    if (addMockAudio) {
      newChatCtx.items.push(createMockAudioItem());
    } else {
      // clean up existing mock audio items
      newChatCtx.items = newChatCtx.items.filter(
        (item) => !item.id.startsWith(MOCK_AUDIO_ID_PREFIX),
      );
    }

    const events: (
      | api_proto.ConversationItemCreateEvent
      | api_proto.ConversationItemDeleteEvent
    )[] = [];

    const remoteCtx = this.chatCtx;
    const remoteIds = new Set(remoteCtx.items.map((item) => item.id));
    newChatCtx.items = newChatCtx.items.filter(
      (item) => item.type !== 'message' || item.content.length > 0 || remoteIds.has(item.id),
    );

    const diffOps = llm.computeChatCtxDiff(remoteCtx, newChatCtx);
    for (const op of diffOps.toRemove) {
      events.push({
        type: 'conversation.item.delete',
        item_id: op,
        event_id: shortuuid('chat_ctx_delete_'),
      } as api_proto.ConversationItemDeleteEvent);
    }

    const createItem = async (previousId: string | null, id: string) => {
      const chatItem = newChatCtx.getById(id);
      if (!chatItem) {
        throw new Error(`Chat item ${id} not found`);
      }
      events.push({
        type: 'conversation.item.create',
        item: await livekitItemToOpenAIItem(chatItem),
        previous_item_id: previousId ?? undefined,
        event_id: shortuuid('chat_ctx_create_'),
      } as api_proto.ConversationItemCreateEvent);
    };

    const isContentEmpty = (id: string) => {
      const remoteItem = remoteCtx.getById(id);
      return remoteItem?.type === 'message' && remoteItem.content.length === 0;
    };

    for (const [previousId, id] of diffOps.toCreate) {
      await createItem(previousId, id);
    }

    for (const [previousId, id] of diffOps.toUpdate) {
      if (isContentEmpty(id)) {
        continue;
      }
      events.push({
        type: 'conversation.item.delete',
        item_id: id,
        event_id: shortuuid('chat_ctx_delete_'),
      } as api_proto.ConversationItemDeleteEvent);
      await createItem(previousId, id);
    }
    return events;
  }

  async updateTools(_tools: llm.ToolContext): Promise<void> {
    const unlock = await this.updateFuncCtxLock.lock();
    const ev = this.createToolsUpdateEvent(_tools);
    this.sendEvent(ev);

    if (!ev.session.tools) {
      throw new Error('Tools are missing in the session update event');
    }

    // TODO(brian): these logics below are noops I think; remove them later.
    const retainedToolNames = new Set(ev.session.tools.map((tool) => tool.name));
    // Keep provider tools and Toolsets as-is; only drop function tools the server didn't accept.
    const retainedEntries = _tools.tools.filter(
      (entry) => !llm.isFunctionTool(entry) || retainedToolNames.has(entry.name),
    );

    this._tools = new llm.ToolContext(retainedEntries);

    unlock();
  }

  protected convertToolsToOai(_tools: llm.ToolContext): api_proto.Tool[] {
    const oaiTools: api_proto.Tool[] = [];

    for (const t of _tools.flatten()) {
      // TODO: support provider tools in the Realtime session-update schema.
      if (!llm.isFunctionTool(t)) continue;

      try {
        const parameters = llm.toJsonSchema(
          t.parameters,
        ) as unknown as api_proto.Tool['parameters'];

        oaiTools.push({
          name: t.name,
          description: t.description,
          parameters: parameters,
          type: 'function',
        });
      } catch (e) {
        this.#logger.error(
          { name: t.name, tool: t },
          "OpenAI Realtime API doesn't support this tool type",
        );
        continue;
      }
    }

    return oaiTools;
  }

  protected createToolsUpdateEvent(_tools: llm.ToolContext): api_proto.SessionUpdateEvent {
    const oaiTools = this.convertToolsToOai(_tools);

    const isLegacyAzure = this._options.isAzure && !!this._options.apiVersion;
    return {
      type: 'session.update',
      session: {
        ...(!isLegacyAzure && { type: 'realtime' }),
        model: this._options.model,
        tools: oaiTools,
      },
      event_id: shortuuid('tools_update_'),
    };
  }

  async updateInstructions(_instructions: string): Promise<void> {
    const isLegacyAzure = this._options.isAzure && !!this._options.apiVersion;
    const eventId = shortuuid('instructions_update_');
    this.sendEvent({
      type: 'session.update',
      session: {
        ...(!isLegacyAzure && { type: 'realtime' }),
        instructions: _instructions,
      },
      event_id: eventId,
    } as api_proto.SessionUpdateEvent);
    this.instructions = _instructions;
  }

  updateOptions({ toolChoice }: { toolChoice?: llm.ToolChoice }): void {
    const currentToolChoice = toOaiToolChoice(this._options.toolChoice);
    const nextToolChoice = toOaiToolChoice(toolChoice);
    if (currentToolChoice === nextToolChoice) {
      this._options.toolChoice = toolChoice;
      return;
    }

    const isLegacyAzure = this._options.isAzure && !!this._options.apiVersion;
    const options: api_proto.SessionUpdateEvent['session'] = {
      ...(!isLegacyAzure && { type: 'realtime' }),
    };

    this._options.toolChoice = toolChoice;
    options.tool_choice = toOaiToolChoice(toolChoice);

    // TODO(brian): add other options here

    this.sendEvent({
      type: 'session.update',
      session: options,
      event_id: shortuuid('options_update_'),
    });
  }

  pushAudio(frame: AudioFrame): void {
    for (const f of this.resampleAudio(frame)) {
      this.appendAudio(this.bstream.write(f.data));
    }
  }

  private appendAudio(frames: AudioFrame[]): void {
    for (const nf of frames) {
      this.sendEvent({
        type: 'input_audio_buffer.append',
        audio: Buffer.from(nf.data.buffer, nf.data.byteOffset, nf.data.byteLength).toString(
          'base64',
        ),
      } as api_proto.InputAudioBufferAppendEvent);
      // TODO(AJS-102): use frame.durationMs once available in rtc-node
      this.pushedDurationMs += (nf.samplesPerChannel / nf.sampleRate) * 1000;
    }
  }

  async commitAudio(): Promise<void> {
    // the partial frame belongs to this turn, not the next
    this.appendAudio(this.bstream.flush());
    if (this.pushedDurationMs > 100) {
      // OpenAI requires at least 100ms of audio
      this.sendEvent({
        type: 'input_audio_buffer.commit',
      } as api_proto.InputAudioBufferCommitEvent);
      this.pushedDurationMs = 0;
    }
  }

  async clearAudio(): Promise<void> {
    this.bstream.flush();
    this.sendEvent({
      type: 'input_audio_buffer.clear',
    } as api_proto.InputAudioBufferClearEvent);
    this.pushedDurationMs = 0;
  }

  async generateReply(
    instructions?: string,
    options: { signal?: AbortSignal; toolChoice?: llm.ToolChoice; tools?: llm.ToolContext } = {},
  ): Promise<llm.GenerationCreatedEvent> {
    // In OpenAI realtime, the session-level instructions are completely replaced by the
    // per-response instructions for this response. Prepend the session instructions so they
    // are preserved (parity with the Python implementation).
    let responseInstructions = instructions;
    if (instructions && this.instructions) {
      responseInstructions = `${this.instructions}\n${instructions}`;
    }

    const handle = this.createResponse({
      instructions: responseInstructions,
      userInitiated: true,
      toolChoice: options.toolChoice,
      tools: options.tools,
    });
    this.textModeRecoveryRetries = 0;

    const onAbort = () => {
      const eventId = Object.entries(this.responseCreatedFutures).find(
        ([, pendingHandle]) => pendingHandle === handle,
      )?.[0];
      if (eventId) {
        delete this.responseCreatedFutures[eventId];
        this.discardedEventIds.add(eventId);
      }
      if (handle.timeout) clearTimeout(handle.timeout);
      if (!handle.doneFut.done) {
        handle.doneFut.reject(new Error('generateReply aborted'));
        this.sendEvent({
          type: 'response.cancel',
        } as api_proto.ResponseCancelEvent);
      }
    };

    if (options.signal?.aborted) {
      onAbort();
    } else {
      options.signal?.addEventListener('abort', onAbort, { once: true });
    }

    try {
      return await handle.doneFut.await;
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
    }
  }

  async interrupt(): Promise<void> {
    if (!this.hasInflightResponse()) {
      return;
    }

    this.sendEvent({
      type: 'response.cancel',
    } as api_proto.ResponseCancelEvent);
  }

  async truncate(_options: {
    messageId: string;
    audioEndMs: number;
    modalities?: api_proto.Modality[];
    audioTranscript?: string;
  }): Promise<void> {
    // Check if modalities include audio AND the item has real server-side audio
    // Items restored after reconnection are text-only and cannot be truncated
    const hasAudioModality = !_options.modalities || _options.modalities.includes('audio');
    const hasServerSideAudio = this.audioCapableItemIds.has(_options.messageId);

    if (hasAudioModality && hasServerSideAudio) {
      // Guard against a non-finite audioEndMs (e.g. NaN from an unreported avatar
      // playback position): JSON.stringify would serialize it as `null`, which the
      // Realtime API rejects with an `invalid_type` error. Clamp to a valid
      // non-negative integer (ms).
      const audioEndMs = Number.isFinite(_options.audioEndMs)
        ? Math.max(0, Math.floor(_options.audioEndMs))
        : 0;
      if (audioEndMs > 0) {
        this.sendEvent({
          type: 'conversation.item.truncate',
          content_index: 0,
          item_id: _options.messageId,
          audio_end_ms: audioEndMs,
        } as api_proto.ConversationItemTruncateEvent);
      } else {
        // The API rejects truncating an item when no audio was played, so delete it instead.
        this.sendEvent({
          type: 'conversation.item.delete',
          item_id: _options.messageId,
          event_id: shortuuid('chat_ctx_delete_'),
        } as api_proto.ConversationItemDeleteEvent);
      }
    } else if (_options.audioTranscript !== undefined) {
      // sync it to the remote chat context
      const chatCtx = this.chatCtx.copy();
      const idx = chatCtx.indexById(_options.messageId);
      if (idx !== undefined) {
        const item = chatCtx.items[idx];
        if (item && item.type === 'message') {
          const newItem = llm.ChatMessage.create({
            ...item,
            content: [_options.audioTranscript],
          });
          chatCtx.items[idx] = newItem;
          const events = await this.createChatCtxUpdateEvents(chatCtx);
          for (const ev of events) {
            this.sendEvent(ev);
          }
        }
      }
    }
  }

  private loggableEvent(
    event: api_proto.ClientEvent | api_proto.ServerEvent,
  ): Record<string, unknown> {
    const untypedEvent: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(event)) {
      if (value !== undefined) {
        untypedEvent[key] = value;
      }
    }

    if (untypedEvent.audio && typeof untypedEvent.audio === 'string') {
      return { ...untypedEvent, audio: '...' };
    }
    if (
      untypedEvent.delta &&
      typeof untypedEvent.delta === 'string' &&
      event.type === 'response.audio.delta'
    ) {
      return { ...untypedEvent, delta: '...' };
    }
    return untypedEvent;
  }

  protected closeCurrentGeneration(reason: string = 'provider abandonment'): void {
    if (this.currentGeneration instanceof DiscardedGeneration) {
      this.currentGeneration = undefined;
      return;
    }

    if (!this.currentGeneration) return;

    for (const gen of this.currentGeneration.messages.values()) {
      gen.textChannel.close();
      gen.audioChannel.close();
      if (!gen.modalities.done) {
        gen.modalities.resolve(this._options.modalities);
      }
    }
    this.currentGeneration.messages.clear();
    this.currentGeneration.messageChannel.close();
    this.currentGeneration.functionChannel.close();
    if (!this.currentGeneration._doneFut.done) {
      this.currentGeneration._doneFut.resolve();
    }
    this.#logger.warn({ reason }, 'discarded in-progress generation');
    this.currentGeneration = undefined;
  }

  private rejectResponseCreatedFutures(reason: string): void {
    for (const handle of Object.values(this.responseCreatedFutures)) {
      if (!handle.doneFut.done) {
        handle.doneFut.reject(new Error(reason));
      }
      if (handle.timeout) clearTimeout(handle.timeout);
    }
    this.responseCreatedFutures = {};
  }

  // Surface provider failures as retryable connection errors so a transient outage of the token
  // service goes through the reconnect retry loop instead of ending the session. The provider is
  // bounded by the connect timeout and the session abort signal because a provider that never
  // settles would otherwise block both the retry loop and close().
  private async resolveEntraToken(
    provider: EntraTokenProvider,
    signal?: AbortSignal,
  ): Promise<string> {
    const timeoutMs = this._options.connOptions.timeoutMs;
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;

    const guard = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new APITimeoutError({
              message: `Timed out after ${timeoutMs}ms waiting for entraTokenProvider`,
            }),
          ),
        timeoutMs,
      );
      onAbort = () =>
        reject(new APIConnectionError({ message: 'Realtime session closed while getting token' }));
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
    });

    try {
      // A token that settles after the guard wins is dropped: the rejection stays handled below.
      const token = Promise.resolve().then(provider);
      token.catch(() => undefined);
      return await Promise.race([token, guard]);
    } catch (error) {
      if (error instanceof APIError) throw error;
      throw new APIConnectionError({
        message: `Failed to get Azure Entra token from entraTokenProvider: ${
          error instanceof Error ? error.message : String(error)
        }`,
      });
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      guard.catch(() => undefined);
    }
  }

  protected async createWsConn(signal?: AbortSignal): Promise<WebSocket> {
    const headers: Record<string, string> = {
      'User-Agent': 'LiveKit-Agents-JS',
    };

    if (this._options.isAzure) {
      // Microsoft API has two ways of authentication
      // 1. Entra token set as `Bearer` token
      // 2. API key set as `api_key` header (also accepts query string)
      // The provider is resolved on every (re)connect so a token that expired mid-session is replaced.
      const entraToken = this._options.entraTokenProvider
        ? await this.resolveEntraToken(this._options.entraTokenProvider, signal)
        : this._options.entraToken;
      if (entraToken) {
        headers.Authorization = `Bearer ${entraToken}`;
      } else if (this._options.apiKey) {
        headers['api-key'] = this._options.apiKey;
      } else {
        throw new Error('Microsoft API key, entraToken, or entraTokenProvider is required');
      }
    } else {
      if (!this._options.apiKey) {
        throw new Error(
          'OpenAI API key is required but not set. Check OPENAI_API_KEY environment variable.',
        );
      }
      headers.Authorization = `Bearer ${this._options.apiKey}`;
    }

    const url = processBaseURL({
      baseURL: this._options.baseURL,
      model: this._options.model,
      isAzure: this._options.isAzure,
      apiVersion: this._options.apiVersion,
      azureDeployment: this._options.azureDeployment,
    });

    if (lkOaiDebug) {
      this.#logger.debug({ url }, 'connecting to OpenAI Realtime API');
    }

    if (signal?.aborted) {
      throw new APIConnectionError({ message: 'Realtime session closed before connecting' });
    }

    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, { headers });
      let waiting = true;
      const fail = (error: APIConnectionError | APIStatusError) => {
        if (!waiting) return;
        waiting = false;
        clearTimeout(timeout);
        reject(error);
      };

      const timeout = setTimeout(() => {
        fail(new APITimeoutError({ message: 'OpenAI Realtime API connection timed out' }));
        ws.terminate();
      }, this._options.connOptions.timeoutMs);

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
            message: `OpenAI Realtime API refused the connection: ${statusCode}`,
            options: { statusCode },
          }),
        );
        ws.terminate();
      });

      // an unhandled handshake error would otherwise throw out of the process
      ws.once('error', (error) => {
        fail(
          new APIConnectionError({
            message: `OpenAI Realtime API connection failed: ${error.message}`,
          }),
        );
      });

      ws.once('close', () => {
        fail(new APIConnectionError({ message: 'OpenAI Realtime API connection closed' }));
      });
    });
  }

  async #mainTask(signal: AbortSignal): Promise<void> {
    let reconnecting = false;
    let numRetries = 0;
    let wsConn: WebSocket | null = null;
    const maxRetries = this._options.connOptions.maxRetry;

    const reconnect = async () => {
      this.#logger.debug(
        {
          maxSessionDuration: this._options.maxSessionDuration,
        },
        'reconnecting to OpenAI Realtime API',
      );

      this.rejectResponseCreatedFutures('Session reconnected');
      this.discardedEventIds.clear();
      this.closeCurrentGeneration('session reconnection');

      // Clear audio-capable item tracking - restored items are text-only on the server
      this.audioCapableItemIds.clear();
      this.resetInputTurnState();

      const events: api_proto.ClientEvent[] = [];

      // options and instructions
      events.push(this.createSessionUpdateEvent());

      // tools
      if (Object.keys(this._tools.functionTools).length > 0) {
        events.push(this.createToolsUpdateEvent(this._tools));
      }

      // chat context
      const fullChatCtx = this.chatCtx;
      const chatCtx = fullChatCtx.copy({
        excludeInstructions: true,
        excludeEmptyMessage: true,
      });

      const oldChatCtx = this.remoteChatCtx;
      this.remoteChatCtx = new llm.RemoteChatContext();
      const replayEvents = await this.createChatCtxUpdateEvents(chatCtx);
      events.push(...replayEvents);

      const availableItemIds = new Set(
        replayEvents
          .filter((event) => event.type === 'conversation.item.create')
          .map((event) => event.item.id),
      );
      this.replayItemCreateEventIds = {};
      this.replayItemCreateEventItems = {};
      for (const event of replayEvents) {
        if (
          event.type === 'conversation.item.create' &&
          event.event_id &&
          this.itemCreateFutures[event.item.id]
        ) {
          (this.replayItemCreateEventIds[event.item.id] ??= []).push(event.event_id);
          this.replayItemCreateEventItems[event.event_id] = event.item.id;
        }
      }

      // The replay holds only confirmed items. Resend events the lost connection never
      // confirmed so their confirmations settle the original updateChatCtx waiter.
      for (const [eventId, event] of Object.entries(this.sentChatCtxEvents)) {
        const future = this.chatCtxEventFutures[eventId];
        if (!future || future.done) continue;

        if (event.type === 'conversation.item.create') {
          let previousItemId = event.previous_item_id;
          if (previousItemId && !availableItemIds.has(previousItemId)) {
            const previousIndex = fullChatCtx.indexById(previousItemId);
            previousItemId = undefined;
            if (previousIndex !== undefined) {
              for (let i = previousIndex - 1; i >= 0; i--) {
                const candidateId = fullChatCtx.items[i]!.id;
                if (availableItemIds.has(candidateId)) {
                  previousItemId = candidateId;
                  break;
                }
              }
            }
          }
          events.push({ ...event, previous_item_id: previousItemId });
          availableItemIds.add(event.item.id);
        } else {
          events.push(event);
        }
      }

      try {
        for (const ev of events) {
          this.emit('openai_client_event_queued', ev);
          if (this._options.isAzure && this._options.apiVersion) {
            normalizeAzureClientEvent(ev as unknown as Record<string, unknown>);
          }
          wsConn!.send(JSON.stringify(ev));
        }
      } catch (error) {
        this.remoteChatCtx = oldChatCtx;
        throw new APIConnectionError({
          message: 'Failed to send message to OpenAI Realtime API during session re-connection',
        });
      }

      this.#logger.debug('reconnected to OpenAI Realtime API');

      this.emit('session_reconnected', {} as llm.RealtimeSessionReconnectedEvent);
    };

    reconnecting = false;
    try {
      while (!this.#closed && !signal.aborted) {
        try {
          this.#logger.debug('creating WebSocket connection to OpenAI Realtime API');
          wsConn = await this.createWsConn(signal);
          if (signal.aborted) break;

          if (reconnecting) {
            await reconnect();
            if (signal.aborted) break;
          }
          numRetries = 0;
          // a failed first handshake leaves the startup events queued, with nothing to replay
          reconnecting = true;

          await this.runWs(wsConn, signal);
          if (signal.aborted) break;
        } catch (error) {
          if (signal.aborted) break;
          if (!isAPIError(error)) {
            this.emitError({ error: error as Error, recoverable: false });
            throw error;
          }

          if (maxRetries === 0 || !error.retryable) {
            this.emitError({ error: error as Error, recoverable: false });
            throw error;
          }

          if (numRetries === maxRetries) {
            this.emitError({ error: error as Error, recoverable: false });
            throw new APIConnectionError({
              message: `OpenAI Realtime API connection failed after ${numRetries} attempts`,
              options: {
                body: error,
                retryable: false,
              },
            });
          }

          this.emitError({ error: error as Error, recoverable: true });
          const retryInterval =
            numRetries === 0
              ? DEFAULT_FIRST_RETRY_INTERVAL_MS
              : this._options.connOptions.retryIntervalMs;
          this.#logger.warn(
            { attempt: numRetries, maxRetries, error, retryIntervalMs: retryInterval },
            'OpenAI Realtime API connection failed; retrying',
          );

          await delay(retryInterval, { signal });
          numRetries++;
        }
      }
    } finally {
      wsConn?.close();
      this.closeCurrentGeneration('session close');
      this.rejectResponseCreatedFutures('Realtime session closed');
    }
  }

  /** @internal */
  protected get acceptsEmptyDeleteAcknowledgement(): boolean {
    return false;
  }

  /** @internal */
  protected waitForSocketRecycle?(ws: WebSocket, signal: AbortSignal): Promise<void>;

  /** @internal */
  protected get socketHandoffState() {
    const generation = this.currentGeneration;
    return {
      canObserveTurns: this._options.turnDetection != null,
      transcribesInput: this._options.inputAudioTranscription != null,
      responsePending:
        (generation !== undefined &&
          !(generation instanceof DiscardedGeneration) &&
          !generation._doneFut.done) ||
        Object.values(this.responseCreatedFutures).some(({ doneFut }) => !doneFut.done),
      timeoutMs: this._options.connOptions.timeoutMs,
    };
  }

  private async runWs(wsConn: WebSocket, sessionSignal: AbortSignal): Promise<void> {
    const forwardEvents = async (signal: AbortSignal): Promise<void> => {
      while (!this.#closed && wsConn.readyState === WebSocket.OPEN && !signal.aborted) {
        try {
          const event = await this.messageChannel.get({ signal });
          if (signal.aborted || wsConn.readyState !== WebSocket.OPEN) {
            // The next socket needs anything dequeued before teardown that never reached the wire.
            this.messageChannel.items.unshift(event);
            break;
          }

          if (lkOaiDebug && event.type !== 'input_audio_buffer.append') {
            this.#logger.debug(
              {
                eventType: event.type,
                'lk.pii.event': this.loggableEvent(event),
              },
              'sent OpenAI Realtime client event',
            );
          }

          this.emit('openai_client_event_queued', event);
          if (this._options.isAzure && this._options.apiVersion) {
            normalizeAzureClientEvent(event as unknown as Record<string, unknown>);
          }
          wsConn.send(JSON.stringify(event));
          if (event.event_id && this.chatCtxEventFutures[event.event_id]) {
            this.sentChatCtxEvents[event.event_id] = event;
          }
        } catch (error) {
          break;
        }
      }

      wsConn.close();
    };

    const wsCloseFuture = new Future<void | Error>();

    wsConn.onerror = (error) => {
      wsCloseFuture.resolve(new APIConnectionError({ message: error.message }));
    };
    wsConn.onclose = () => {
      wsCloseFuture.resolve();
    };

    wsConn.onmessage = (message: MessageEvent) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const event: any = JSON.parse(message.data as string);

      this.emit('openai_server_event_received', event);
      if (lkOaiDebug) {
        this.#logger.debug(
          {
            eventType: event.type,
            'lk.pii.event': this.loggableEvent(event),
          },
          'received OpenAI Realtime server event',
        );
      }

      try {
        switch (event.type) {
          case 'input_audio_buffer.speech_started':
            this.handleInputAudioBufferSpeechStarted(event);
            break;
          case 'input_audio_buffer.speech_stopped':
            this.handleInputAudioBufferSpeechStopped(event);
            break;
          case 'response.created':
            this.handleResponseCreated(event);
            break;
          case 'response.output_item.added':
            this.handleResponseOutputItemAdded(event);
            break;
          case 'conversation.item.added':
          case 'conversation.item.created': // Beta: kept for backward compatibility
            this.handleConversationItemCreated(event);
            break;
          case 'conversation.item.deleted':
            this.handleConversationItemDeleted(event);
            break;
          case 'conversation.item.input_audio_transcription.delta':
            this.handleConversationItemInputAudioTranscriptionDelta(event);
            break;
          case 'conversation.item.input_audio_transcription.completed':
            this.handleConversationItemInputAudioTranscriptionCompleted(event);
            break;
          case 'conversation.item.input_audio_transcription.failed':
            this.handleConversationItemInputAudioTranscriptionFailed(event);
            break;
          case 'response.content_part.added':
            this.handleResponseContentPartAdded(event);
            break;
          case 'response.content_part.done':
            this.handleResponseContentPartDone(event);
            break;
          case 'response.output_text.delta':
          case 'response.text.delta': // Beta: kept for backward compatibility
            this.handleResponseTextDelta(event);
            break;
          case 'response.output_text.done':
          case 'response.text.done': // Beta: kept for backward compatibility
            this.handleResponseTextDone(event);
            break;
          case 'response.output_audio_transcript.delta':
          case 'response.audio_transcript.delta': // Beta: kept for backward compatibility
            this.handleResponseAudioTranscriptDelta(event);
            break;
          case 'response.output_audio.delta':
          case 'response.audio.delta': // Beta: kept for backward compatibility
            this.handleResponseAudioDelta(event);
            break;
          case 'response.output_audio_transcript.done':
          case 'response.audio_transcript.done': // Beta: kept for backward compatibility
            this.handleResponseAudioTranscriptDone(event);
            break;
          case 'response.output_audio.done':
          case 'response.audio.done': // Beta: kept for backward compatibility
            this.handleResponseAudioDone(event);
            break;
          case 'response.output_item.done':
            this.handleResponseOutputItemDone(event);
            break;
          case 'response.done':
            this.handleResponseDone(event);
            break;
          case 'error':
            this.handleError(event);
            break;
          default:
            if (lkOaiDebug) {
              this.#logger.debug({ eventType: event.type }, 'ignored an unhandled realtime event');
            }
            break;
        }
      } catch (error) {
        if (isAPIError(error) && !error.retryable) {
          wsCloseFuture.resolve(error);
          wsConn.close();
          return;
        }
        this.#logger.error(
          {
            error,
            'lk.pii.event': event,
          },
          'failed to handle OpenAI Realtime API event',
        );
      }
    };

    const sendTask = Task.from(({ signal }) => forwardEvents(signal));

    const wsTask = Task.from(({ signal }) => {
      return waitUntilAborted(wsCloseFuture.await, combineSignals(signal, sessionSignal)).then(
        ({ result }) => result,
      );
    });

    const recycleTask = this.waitForSocketRecycle
      ? Task.from(({ signal }) => this.waitForSocketRecycle!(wsConn, signal))
      : undefined;

    const waitReconnectTask =
      this._options.maxSessionDuration === null
        ? undefined
        : Task.from(async ({ signal }) => {
            await delay(this._options.maxSessionDuration!, { signal });
            return new APIConnectionError({
              message: 'OpenAI Realtime API connection timeout',
            });
          });

    try {
      const result = await Promise.race([
        wsTask.result,
        sendTask.result,
        ...(waitReconnectTask ? [waitReconnectTask.result] : []),
        ...(recycleTask ? [recycleTask.result] : []),
      ]);

      const currentGeneration = this.currentGeneration;
      if (waitReconnectTask?.done && currentGeneration) {
        if (currentGeneration instanceof DiscardedGeneration) {
          this.currentGeneration = undefined;
        } else {
          await waitUntilAborted(currentGeneration._doneFut.await, sessionSignal);
        }
      }

      if (result instanceof Error) {
        throw result;
      }
    } finally {
      wsConn.onmessage = null;
      await cancelAndWait(
        [
          wsTask,
          sendTask,
          ...(waitReconnectTask ? [waitReconnectTask] : []),
          ...(recycleTask ? [recycleTask] : []),
        ],
        2000,
      );
      wsConn.close();
    }
  }

  async close() {
    this.resetInputTurnState();
    super.close();
    this.#closed = true;
    this.#task.cancel();
    await this.#task.result.catch(() => {});
    this.inputResampler?.close();
    this.inputResampler = undefined;

    // Clean up pending futures to prevent memory leaks
    this.rejectResponseCreatedFutures('Session closed');

    for (const fut of Object.values(this.itemCreateFutures)) {
      if (!fut.done) {
        fut.reject(new Error('Session closed'));
      }
    }
    this.itemCreateFutures = {};

    for (const fut of Object.values(this.itemDeleteFutures)) {
      if (!fut.done) {
        fut.reject(new Error('Session closed'));
      }
    }
    this.itemDeleteFutures = {};
    this.replayItemCreateEventIds = {};
    this.replayItemCreateEventItems = {};

    this.inputTranscriptAccumulators.clear();

    this.closeCurrentGeneration('Session closed');

    // Clear the message queue
    this.messageChannel.items.length = 0;
  }

  protected resetInputTurnState(): void {
    this.inputTranscriptAccumulators.clear();
  }

  protected handleInputAudioBufferSpeechStarted(
    _event: api_proto.InputAudioBufferSpeechStartedEvent,
  ): void {
    this.emit('input_speech_started', {} as llm.InputSpeechStartedEvent);
  }

  private handleInputAudioBufferSpeechStopped(
    _event: api_proto.InputAudioBufferSpeechStoppedEvent,
  ): void {
    this.emit('input_speech_stopped', {
      userTranscriptionEnabled: this._options.inputAudioTranscription !== null,
    } as llm.InputSpeechStoppedEvent);
  }

  protected handleResponseCreated(event: api_proto.ResponseCreatedEvent): void {
    if (!event.response.id) {
      throw new Error('response.id is missing');
    }

    const clientEventId = event.response.metadata?.client_event_id;
    if (clientEventId && this.discardedEventIds.has(clientEventId)) {
      this.discardedEventIds.delete(clientEventId);
      this.sendEvent({
        type: 'response.cancel',
        response_id: event.response.id,
      } as api_proto.ResponseCancelEvent);
      this.currentGeneration = new DiscardedGeneration();
      this.#logger.warn('discarding response that arrived after it was timed out or interrupted');
      return;
    }

    const currentGeneration: ResponseGeneration = {
      messageChannel: stream.createStreamChannel<llm.MessageGeneration>(),
      functionChannel: stream.createStreamChannel<llm.FunctionCall>(),
      messages: new Map(),
      _doneFut: new Future(),
      _createdTimestamp: Date.now(),
    };
    this.currentGeneration = currentGeneration;

    // Build generation event and resolve client future (if any) before emitting,
    // matching Python behavior.
    const generationEv = {
      messageStream: currentGeneration.messageChannel.stream(),
      functionStream: currentGeneration.functionChannel.stream(),
      userInitiated: false,
      responseId: event.response.id,
    } as llm.GenerationCreatedEvent;

    if (clientEventId) {
      const handle = this.responseCreatedFutures[clientEventId];
      if (handle) {
        delete this.responseCreatedFutures[clientEventId];
        if (handle.timeout) clearTimeout(handle.timeout);
        generationEv.userInitiated = true;
        if (!handle.doneFut.done) {
          handle.doneFut.resolve(generationEv);
        }
      }
    }

    this.emit('generation_created', generationEv);
  }

  protected handleResponseOutputItemAdded(event: api_proto.ResponseOutputItemAddedEvent): void {
    if (this.currentGeneration instanceof DiscardedGeneration) return;

    if (!this.currentGeneration) {
      throw new Error('currentGeneration is not set');
    }

    if (!event.item.type) {
      throw new Error('item.type is not set');
    }

    const itemType = event.item.type;

    if (itemType !== 'message') {
      // non-message items (e.g. function calls) don't need additional handling here
      // the generation event was already emitted in handleResponseCreated
      this.textModeRecoveryRetries = 0;
      return;
    }

    const itemId = event.item.id;
    if (!itemId) {
      throw new Error('item.id is not set');
    }

    const modalitiesFut = new Future<api_proto.Modality[]>();
    const itemGeneration: MessageGeneration = {
      messageId: itemId,
      textChannel: stream.createStreamChannel<string | TimedString>(),
      audioChannel: stream.createStreamChannel<AudioFrame>(),
      audioTranscript: '',
      modalities: modalitiesFut,
    };

    // If audioOutput is not supported, close audio channel immediately
    if (!this.oaiRealtimeModel.capabilities.audioOutput) {
      itemGeneration.audioChannel.close();
      modalitiesFut.resolve(['text']);
    }

    this.currentGeneration.messageChannel.write({
      messageId: itemId,
      textStream: itemGeneration.textChannel.stream(),
      audioStream: itemGeneration.audioChannel.stream(),
      modalities: modalitiesFut.await,
    });

    this.currentGeneration.messages.set(itemId, itemGeneration);
  }

  protected handleConversationItemCreated(event: api_proto.ConversationItemCreatedEvent): void {
    if (!event.item.id) {
      throw new Error('item.id is not set');
    }

    const serverEventType = event.type as string;
    const incomingItem = openAIItemToLivekitItem(event.item);
    const existingItem = this.remoteChatCtx.get(event.item.id);
    const replayConfirmation = this.consumeReplayItemCreate(event.item.id);
    const pendingCreateFuture = replayConfirmation
      ? undefined
      : this.itemCreateFutures[event.item.id];
    if (existingItem && serverEventType === 'conversation.item.added' && !pendingCreateFuture) {
      // The server may emit a later input-audio-backed view of a user item whose
      // transcribed text variant we already inserted locally under the same ID.
      // Treat that as idempotent instead of surfacing a duplicate-ID error.
      return;
    }

    let previousItemId: string | undefined = event.previous_item_id;
    if (previousItemId && !this.remoteChatCtx.get(previousItemId)) {
      // the server can anchor to an item it is no longer tracking; append at the tail instead
      this.#logger.warn(
        { itemId: event.item.id, previousItemId },
        'realtime API placed a chat history item after an unknown item; appended it instead',
      );
      previousItemId = this.remoteChatCtx.toChatCtx().items.at(-1)?.id;
    }

    try {
      this.remoteChatCtx.insert(previousItemId, incomingItem);
    } catch (error) {
      this.#logger.error({ error, itemId: event.item.id }, 'failed to insert conversation item');
    }

    const fut = pendingCreateFuture;
    if (fut) {
      if (!fut.done) fut.resolve();
      delete this.itemCreateFutures[event.item.id];
    }
  }

  /** @internal */
  protected resolveDeletedItemId(itemId: string): string {
    if (itemId === '' && this.acceptsEmptyDeleteAcknowledgement) {
      return Object.keys(this.itemDeleteFutures)[0] ?? '';
    }
    return itemId;
  }

  protected handleConversationItemDeleted(event: api_proto.ConversationItemDeletedEvent): void {
    const itemId = this.resolveDeletedItemId(event.item_id);
    if (!itemId) {
      throw new Error('item_id is not set');
    }

    // Clean up audio-capable tracking for deleted items
    this.audioCapableItemIds.delete(itemId);
    this.inputTranscriptAccumulators.delete(itemId);

    try {
      this.remoteChatCtx.delete(itemId);
    } catch (error) {
      this.#logger.error({ error, itemId }, 'failed to delete conversation item');
    }

    const fut = this.itemDeleteFutures[itemId];
    if (fut) {
      if (!fut.done) fut.resolve();
      delete this.itemDeleteFutures[itemId];
    }
  }

  private handleConversationItemInputAudioTranscriptionDelta(
    event: api_proto.ConversationItemInputAudioTranscriptionDeltaEvent,
  ): void {
    if (!event.delta) return;

    const contentIndex = event.content_index ?? 0;
    let byIndex = this.inputTranscriptAccumulators.get(event.item_id);
    if (!byIndex) {
      byIndex = new Map();
      this.inputTranscriptAccumulators.set(event.item_id, byIndex);
    }
    const accumulated = (byIndex.get(contentIndex) ?? '') + event.delta;
    byIndex.set(contentIndex, accumulated);

    this.emit('input_audio_transcription_completed', {
      itemId: event.item_id,
      transcript: accumulated,
      isFinal: false,
    });
  }

  private clearAccumulator(itemId: string, contentIndex: number): string | undefined {
    const byIndex = this.inputTranscriptAccumulators.get(itemId);
    if (!byIndex) return undefined;
    const partial = byIndex.get(contentIndex);
    byIndex.delete(contentIndex);
    if (byIndex.size === 0) this.inputTranscriptAccumulators.delete(itemId);
    return partial;
  }

  protected handleConversationItemInputAudioTranscriptionCompleted(
    event: api_proto.ConversationItemInputAudioTranscriptionCompletedEvent,
  ): void {
    if (event.status === 'in_progress') {
      this.emit('input_audio_transcription_completed', {
        itemId: event.item_id,
        transcript: event.transcript,
        isFinal: false,
      });
      return;
    }

    this.clearAccumulator(event.item_id, event.content_index ?? 0);

    const remoteItem = this.remoteChatCtx.get(event.item_id);
    if (remoteItem) {
      const item = remoteItem.item;
      if (item instanceof llm.ChatMessage) {
        item.content.push(event.transcript);
      } else {
        throw new Error('item is not a chat message');
      }
    }

    this.emit('input_audio_transcription_completed', {
      itemId: event.item_id,
      transcript: event.transcript,
      isFinal: true,
    });
  }

  private handleConversationItemInputAudioTranscriptionFailed(
    event: api_proto.ConversationItemInputAudioTranscriptionFailedEvent,
  ): void {
    this.#logger.error(
      {
        errorCode: event.error.code,
        [ATTR_ERROR_TYPE]: event.error.type,
        [ATTR_LK_ERROR]: event.error.message,
      },
      'OpenAI Realtime API failed to transcribe input audio',
    );
    this.finalizePartialOnTranscriptionFailure(event.item_id, event.content_index ?? 0);
  }

  // Close any open partial stream so consumers waiting for isFinal don't hang.
  private finalizePartialOnTranscriptionFailure(itemId: string, contentIndex: number): void {
    const partial = this.clearAccumulator(itemId, contentIndex);
    if (partial === undefined) return;
    this.emit('input_audio_transcription_completed', {
      itemId,
      transcript: partial,
      isFinal: true,
    });
  }

  protected handleResponseContentPartAdded(event: api_proto.ResponseContentPartAddedEvent): void {
    if (this.currentGeneration instanceof DiscardedGeneration) return;

    if (!this.currentGeneration) {
      throw new Error('currentGeneration is not set');
    }

    const itemId = event.item_id;
    const itemType = event.part.type;

    const itemGeneration = this.currentGeneration.messages.get(itemId);
    if (!itemGeneration) {
      this.#logger.warn(
        { itemId },
        'skipping text response for an unknown realtime conversation item',
      );
      return;
    }

    const isTextType = itemType === 'text' || itemType === 'output_text';
    if (isTextType && this.oaiRealtimeModel.capabilities.audioOutput) {
      this.#logger.warn('text response received from OpenAI Realtime API in audio modality');
    }

    if (!itemGeneration.modalities.done) {
      const modalityResult: api_proto.Modality[] = isTextType ? ['text'] : ['audio', 'text'];
      itemGeneration.modalities.resolve(modalityResult);

      // Track items with real server-side audio for truncation eligibility
      if (!isTextType) {
        this.audioCapableItemIds.add(itemId);
      }
    }

    if (this.currentGeneration._firstTokenTimestamp === undefined) {
      this.currentGeneration._firstTokenTimestamp = Date.now();
    }
  }

  protected handleResponseContentPartDone(event: api_proto.ResponseContentPartDoneEvent): void {
    if (this.currentGeneration instanceof DiscardedGeneration) return;

    if (!event.part) {
      return;
    }
    if (event.part.type !== 'text') {
      return;
    }

    if (!this.currentGeneration) {
      throw new Error('currentGeneration is not set');
    }

    // TODO(shubhra): handle text mode recovery
  }

  protected handleResponseTextDelta(event: api_proto.ResponseTextDeltaEvent): void {
    if (this.currentGeneration instanceof DiscardedGeneration) return;

    if (!this.currentGeneration) {
      throw new Error('currentGeneration is not set');
    }

    const itemGeneration = this.currentGeneration.messages.get(event.item_id);
    if (!itemGeneration) {
      throw new Error('itemGeneration is not set');
    }

    if (
      !this.oaiRealtimeModel.capabilities.audioOutput &&
      !this.currentGeneration._firstTokenTimestamp
    ) {
      this.currentGeneration._firstTokenTimestamp = Date.now();
    }

    itemGeneration.textChannel.write(event.delta);
    itemGeneration.audioTranscript += event.delta;
  }

  protected handleResponseTextDone(_event: api_proto.ResponseTextDoneEvent): void {
    if (this.currentGeneration instanceof DiscardedGeneration) return;

    if (!this.currentGeneration) {
      throw new Error('currentGeneration is not set');
    }
  }

  protected handleResponseAudioTranscriptDelta(
    event: api_proto.ResponseAudioTranscriptDeltaEvent,
  ): void {
    if (this.currentGeneration instanceof DiscardedGeneration) return;

    if (!this.currentGeneration) {
      throw new Error('currentGeneration is not set');
    }

    const itemId = event.item_id;

    // When start_time is provided, wrap the delta in a TimedString for aligned transcripts
    let delta: string | TimedString = event.delta;
    if (event.start_time !== undefined) {
      delta = createTimedString({ text: event.delta, startTime: event.start_time });
    }

    const itemGeneration = this.currentGeneration.messages.get(itemId);
    if (!itemGeneration) {
      throw new Error('itemGeneration is not set');
    } else {
      itemGeneration.textChannel.write(delta);
      itemGeneration.audioTranscript += event.delta;
    }
  }

  protected handleResponseAudioDelta(event: api_proto.ResponseAudioDeltaEvent): void {
    if (this.currentGeneration instanceof DiscardedGeneration) return;

    if (!this.currentGeneration) {
      throw new Error('currentGeneration is not set');
    }

    const itemGeneration = this.currentGeneration.messages.get(event.item_id);
    if (!itemGeneration) {
      throw new Error('itemGeneration is not set');
    }

    if (this.currentGeneration._firstTokenTimestamp === undefined) {
      this.currentGeneration._firstTokenTimestamp = Date.now();
    }

    if (!itemGeneration.modalities.done) {
      itemGeneration.modalities.resolve(['audio', 'text']);
    }

    const binaryString = atob(event.delta);
    const len = binaryString.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      bytes[i] = binaryString.charCodeAt(i);
    }

    itemGeneration.audioChannel.write(
      new AudioFrame(
        new Int16Array(bytes.buffer),
        api_proto.SAMPLE_RATE,
        api_proto.NUM_CHANNELS,
        bytes.length / 2,
      ),
    );
  }

  protected handleResponseAudioTranscriptDone(
    _event: api_proto.ResponseAudioTranscriptDoneEvent,
  ): void {
    if (this.currentGeneration instanceof DiscardedGeneration) return;

    if (!this.currentGeneration) {
      throw new Error('currentGeneration is not set');
    }
  }

  protected handleResponseAudioDone(_event: api_proto.ResponseAudioDoneEvent): void {
    if (this.currentGeneration instanceof DiscardedGeneration) return;

    if (!this.currentGeneration) {
      throw new Error('currentGeneration is not set');
    }
  }

  protected handleResponseOutputItemDone(event: api_proto.ResponseOutputItemDoneEvent): void {
    // conversation.item.added carries a function call before its arguments are generated;
    // retain the completed arguments so a reconnection can replay them.
    if (event.item.type === 'function_call') {
      const remoteItem = this.remoteChatCtx.get(event.item.id);
      if (remoteItem?.item instanceof llm.FunctionCall) {
        remoteItem.item.args = event.item.arguments;
      }
    }

    if (this.currentGeneration instanceof DiscardedGeneration) return;

    if (!this.currentGeneration) {
      throw new Error('currentGeneration is not set');
    }

    const itemId = event.item.id;
    const itemType = event.item.type;

    if (itemType === 'function_call') {
      const item = event.item;
      if (!item.call_id || !item.name || !item.arguments) {
        throw new Error('item is not a function call');
      }
      this.currentGeneration.functionChannel.write(
        llm.FunctionCall.create({
          callId: item.call_id,
          name: item.name,
          args: item.arguments,
        }),
      );
    } else if (itemType === 'message') {
      const itemGeneration = this.currentGeneration.messages.get(itemId);
      if (!itemGeneration) {
        return;
      }
      // text response doesn't have itemGeneration
      itemGeneration.textChannel.close();
      itemGeneration.audioChannel.close();
      if (!itemGeneration.modalities.done) {
        // In case message modalities is not set, this shouldn't happen
        itemGeneration.modalities.resolve(this._options.modalities);
      }
    }
  }

  protected handleResponseDone(_event: api_proto.ResponseDoneEvent): void {
    if (this.currentGeneration instanceof DiscardedGeneration) {
      this.currentGeneration = undefined;
      return;
    }

    if (!this.currentGeneration) {
      // OpenAI has a race condition where we could receive response.done without any
      // previous response.created (This happens generally during interruption)
      return;
    }

    const createdTimestamp = this.currentGeneration._createdTimestamp;
    const firstTokenTimestamp = this.currentGeneration._firstTokenTimestamp;

    this.#logger.debug(
      {
        messageCount: this.currentGeneration.messages.size,
      },
      'closing generation channels in handleResponseDone',
    );

    for (const generation of this.currentGeneration.messages.values()) {
      generation.textChannel.close();
      generation.audioChannel.close();
      if (!generation.modalities.done) {
        generation.modalities.resolve(this._options.modalities);
      }
    }

    this.currentGeneration.functionChannel.close();
    this.currentGeneration.messageChannel.close();

    for (const itemId of this.currentGeneration.messages.keys()) {
      const remoteItem = this.remoteChatCtx.get(itemId);
      if (remoteItem && remoteItem.item instanceof llm.ChatMessage) {
        remoteItem.item.content.push(this.currentGeneration.messages.get(itemId)!.audioTranscript);
      }
    }

    this.currentGeneration._doneFut.resolve();
    this.currentGeneration = undefined;

    // Calculate and emit metrics
    const usage = _event.response.usage;
    const ttftMs = firstTokenTimestamp ? firstTokenTimestamp - createdTimestamp : -1;
    const durationMs = Date.now() - createdTimestamp;

    const realtimeMetrics: metrics.RealtimeModelMetrics = {
      type: 'realtime_model_metrics',
      timestamp: createdTimestamp,
      requestId: _event.response.id || '',
      ttftMs,
      durationMs,
      cancelled: _event.response.status === 'cancelled',
      label: 'openai_realtime',
      inputTokens: usage?.input_tokens ?? 0,
      outputTokens: usage?.output_tokens ?? 0,
      totalTokens: usage?.total_tokens ?? 0,
      tokensPerSecond: durationMs > 0 ? (usage?.output_tokens ?? 0) / (durationMs / 1000) : 0,
      inputTokenDetails: {
        audioTokens: usage?.input_token_details?.audio_tokens ?? 0,
        textTokens: usage?.input_token_details?.text_tokens ?? 0,
        imageTokens: 0, // Not supported yet
        cachedTokens: usage?.input_token_details?.cached_tokens ?? 0,
        cachedTokensDetails: usage?.input_token_details?.cached_tokens_details
          ? {
              audioTokens: usage?.input_token_details?.cached_tokens_details?.audio_tokens ?? 0,
              textTokens: usage?.input_token_details?.cached_tokens_details?.text_tokens ?? 0,
              imageTokens: usage?.input_token_details?.cached_tokens_details?.image_tokens ?? 0,
            }
          : undefined,
      },
      outputTokenDetails: {
        textTokens: usage?.output_token_details?.text_tokens ?? 0,
        audioTokens: usage?.output_token_details?.audio_tokens ?? 0,
        imageTokens: 0,
      },
    };

    this.emit('metrics_collected', realtimeMetrics);
    this.handleResponseDoneButNotComplete(_event);
  }

  private handleResponseDoneButNotComplete(event: api_proto.ResponseDoneEvent): void {
    if (event.response.status === 'completed') {
      return;
    }

    const statusDetails = event.response.status_details;
    if (event.response.status === 'failed') {
      const errorBody =
        typeof statusDetails !== 'string' && statusDetails?.type === 'failed'
          ? statusDetails.error
          : undefined;
      const errorTypeValue = errorBody && 'type' in errorBody ? errorBody.type : undefined;
      const errorType = typeof errorTypeValue === 'string' ? errorTypeValue : 'unknown';

      const recoverable = !this.isFatalError(errorBody);
      const error = new APIError(
        `OpenAI Realtime API response failed with error type: ${errorType}`,
        {
          body: errorBody ?? null,
          retryable: recoverable,
        },
      );
      if (!recoverable) {
        throw error;
      }
      this.emitError({ error, recoverable: true });
    } else if (event.response.status === 'cancelled' || event.response.status === 'incomplete') {
      let statusType: string | undefined;
      let statusReason: string | undefined;
      if (typeof statusDetails === 'string') {
        statusType = statusDetails;
      } else {
        statusType = statusDetails?.type;
        statusReason =
          statusDetails && 'reason' in statusDetails ? statusDetails.reason : undefined;
      }

      this.#logger.debug(
        {
          eventId: event.response.id,
          eventResponseStatus: event.response.status,
          eventResponseStatusType: statusType,
          eventResponseStatusReason: statusReason,
        },
        'OpenAI Realtime API response ended before completion',
      );
    } else {
      this.#logger.debug({ eventResponseStatus: event.response.status }, 'unknown response status');
    }
  }

  private handleError(event: api_proto.ErrorEvent): void {
    const eventId = event.error.event_id;
    if (eventId) {
      const replayItemId = this.replayItemCreateEventItems[eventId];
      if (replayItemId) {
        this.consumeReplayItemCreate(replayItemId, eventId);
      }

      const future = this.chatCtxEventFutures[eventId];
      if (future) {
        delete this.chatCtxEventFutures[eventId];
        if (!future.done) future.reject(new Error(event.error.message));
        if (!this.isFatalError(event.error)) return;
      }
    }

    if (event.error.message.startsWith('Cancellation failed')) {
      return;
    }
    this.#logger.error(
      {
        errorCode: event.error.code,
        [ATTR_ERROR_TYPE]: event.error.type,
        [ATTR_LK_ERROR]: event.error.message,
      },
      'OpenAI Realtime API returned an error',
    );

    if (eventId) {
      const handle = this.responseCreatedFutures[eventId];
      if (handle) {
        delete this.responseCreatedFutures[eventId];
        if (handle.timeout) clearTimeout(handle.timeout);
        if (!handle.doneFut.done) {
          handle.doneFut.reject(new Error(event.error.message));
        }
      }
    }

    const recoverable = !this.isFatalError(event.error);
    const error = new APIError(event.error.message, {
      body: event.error,
      retryable: recoverable,
    });
    if (!recoverable) {
      throw error;
    }
    this.emitError({ error, recoverable: true });
  }

  protected isFatalError(error: unknown): boolean {
    return isFatalError(error);
  }

  private consumeReplayItemCreate(itemId: string, eventId?: string): boolean {
    const eventIds = this.replayItemCreateEventIds[itemId];
    if (!eventIds?.length) return false;

    const index = eventId ? eventIds.indexOf(eventId) : 0;
    if (index === -1) return false;

    const [consumedEventId] = eventIds.splice(index, 1);
    if (consumedEventId) delete this.replayItemCreateEventItems[consumedEventId];
    if (eventIds.length === 0) delete this.replayItemCreateEventIds[itemId];
    return true;
  }

  protected emitError({ error, recoverable }: { error: Error; recoverable: boolean }): void {
    // IMPORTANT: only emit error if there are listeners; otherwise emit will throw an error
    this.emit('error', {
      type: 'realtime_model_error',
      timestamp: Date.now(),
      // TODO(brian): add label
      label: '',
      error,
      recoverable,
    } as llm.RealtimeModelError);
  }

  private *resampleAudio(frame: AudioFrame): Generator<AudioFrame> {
    if (frame.channels !== NUM_CHANNELS) {
      const mono = new Int16Array(frame.samplesPerChannel);
      for (let i = 0; i < mono.length; i++) {
        let sum = 0;
        for (let channel = 0; channel < frame.channels; channel++)
          sum += frame.data[i * frame.channels + channel]!;
        mono[i] = Math.round(sum / frame.channels);
      }
      frame = new AudioFrame(mono, frame.sampleRate, NUM_CHANNELS, mono.length);
    }
    if (this.inputRate !== frame.sampleRate) {
      this.inputResampler?.close();
      this.inputResampler =
        frame.sampleRate === SAMPLE_RATE
          ? undefined
          : new AudioResampler(frame.sampleRate, SAMPLE_RATE, NUM_CHANNELS);
      this.inputRate = frame.sampleRate;
    }
    if (this.inputResampler) {
      yield* this.inputResampler.push(frame);
    } else {
      yield frame;
    }
  }

  private createResponse({
    userInitiated,
    instructions,
    toolChoice,
    tools,
    oldHandle,
  }: {
    userInitiated: boolean;
    instructions?: string;
    toolChoice?: llm.ToolChoice;
    tools?: llm.ToolContext;
    oldHandle?: CreateResponseHandle;
  }): CreateResponseHandle {
    const handle = oldHandle || new CreateResponseHandle({ instructions });
    if (oldHandle && instructions) {
      handle.instructions = instructions;
    }

    const eventId = shortuuid('response_create_');
    this.discardedEventIds ??= new Set<string>();
    if (userInitiated) {
      this.responseCreatedFutures[eventId] = handle;
      handle.timeout = setTimeout(() => {
        if (this.responseCreatedFutures[eventId] === handle) {
          delete this.responseCreatedFutures[eventId];
        }
        if (!handle.doneFut.done) {
          this.discardedEventIds.add(eventId);
          handle.doneFut.reject(new Error('generateReply timed out.'));
        }
      }, 10000);
    }

    const response: api_proto.ResponseCreateEvent['response'] = {};
    if (instructions) response.instructions = instructions;
    if (userInitiated) response.metadata = { client_event_id: eventId };
    if (toolChoice !== undefined) response.tool_choice = toOaiToolChoice(toolChoice);
    if (tools !== undefined) response.tools = this.convertToolsToOai(tools);

    this.sendEvent({
      type: 'response.create',
      event_id: eventId,
      response: Object.keys(response).length > 0 ? response : undefined,
    });

    return handle;
  }
}

/** @internal Exported for testing purposes */
export async function livekitItemToOpenAIItem(item: llm.ChatItem): Promise<api_proto.ItemResource> {
  switch (item.type) {
    case 'function_call':
      return {
        id: item.id,
        type: 'function_call',
        call_id: item.callId,
        name: item.name,
        arguments: item.args,
      } as api_proto.FunctionCallItem;
    case 'function_call_output':
      return {
        id: item.id,
        type: 'function_call_output',
        call_id: item.callId,
        output: item.output,
      } as api_proto.FunctionCallOutputItem;
    case 'message':
      const role = item.role === 'developer' ? 'system' : item.role;
      const contentList: api_proto.Content[] = [];
      for (const c of item.content) {
        if (typeof c === 'string') {
          contentList.push({
            type: role === 'assistant' ? 'output_text' : 'input_text',
            text: c,
          } as api_proto.InputTextContent | api_proto.OutputTextContent);
        } else if (c.type === 'image_content') {
          // only user can send image
          if (role !== 'user') continue;

          const serialized = await llm.serializeImage(c);
          if (serialized.externalUrl) {
            log().warn('external URL is not supported for input_image in realtime API');
            continue;
          }
          if (!serialized.base64Data) {
            log().warn('serialized image has no data bytes');
            continue;
          }
          contentList.push({
            type: 'input_image',
            image_url: `data:${serialized.mimeType};base64,${serialized.base64Data}`,
          } as api_proto.InputImageContent);
        } else if (c.type === 'audio_content') {
          if (role === 'user') {
            const encodedAudio = Buffer.from(combineAudioFrames(c.frame).data).toString('base64');
            contentList.push({
              type: 'input_audio',
              audio: encodedAudio,
            } as api_proto.InputAudioContent);
          }
        }
      }
      return {
        id: item.id,
        type: 'message',
        role,
        content: contentList,
      } as api_proto.UserItem | api_proto.AssistantItem | api_proto.SystemItem;
    default:
      throw new Error(`Unsupported item type: ${(item as any).type}`);
  }
}

function openAIItemToLivekitItem(item: api_proto.ItemResource): llm.ChatItem {
  if (!item.id) {
    throw new Error('item.id is not set');
  }

  switch (item.type) {
    case 'function_call':
      return llm.FunctionCall.create({
        id: item.id,
        callId: item.call_id,
        name: item.name,
        args: item.arguments,
      });
    case 'function_call_output':
      return llm.FunctionCallOutput.create({
        id: item.id,
        callId: item.call_id,
        output: item.output,
        isError: false,
      });
    case 'message':
      const content: llm.ChatContent[] = [];
      // item.content can be a single object or an array; normalize to array
      const contents = Array.isArray(item.content) ? item.content : [item.content];
      for (const c of contents) {
        if (c.type === 'text' || c.type === 'input_text' || c.type === 'output_text') {
          content.push(c.text);
        } else if (c.type === 'input_image' && (c as api_proto.InputImageContent).image_url) {
          content.push(
            llm.createImageContent({ image: (c as api_proto.InputImageContent).image_url }),
          );
        }
      }
      return llm.ChatMessage.create({
        id: item.id,
        role: item.role,
        content,
      });
  }
}

function createMockAudioItem(durationSeconds: number = 2): llm.ChatMessage {
  const audioData = Buffer.alloc(durationSeconds * SAMPLE_RATE);
  return llm.ChatMessage.create({
    id: shortuuid(MOCK_AUDIO_ID_PREFIX),
    role: 'user',
    content: [
      {
        type: 'audio_content',
        frame: [
          new AudioFrame(
            new Int16Array(audioData.buffer),
            SAMPLE_RATE,
            NUM_CHANNELS,
            audioData.length / 2,
          ),
        ],
      } as llm.AudioContent,
    ],
  });
}

function toOaiToolChoice(toolChoice?: llm.ToolChoice): api_proto.ToolChoice {
  if (typeof toolChoice === 'string') {
    return toolChoice;
  }

  if (toolChoice?.type === 'function') {
    return toolChoice.function.name;
  }

  return 'auto';
}
