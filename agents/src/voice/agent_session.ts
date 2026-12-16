// SPDX-FileCopyrightText: 2024 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { type JsonObject, Struct } from '@bufbuild/protobuf';
import { Mutex } from '@livekit/mutex';
import { AgentSession as pb } from '@livekit/protocol';
import {
  type AudioFrame,
  ParticipantKind,
  type RemoteParticipant,
  type Room,
} from '@livekit/rtc-node';
import { type Throws, ThrowsPromise } from '@livekit/throws-transformer/throws';
import type { TypedEventEmitter as TypedEmitter } from '@livekit/typed-emitter';
import type { Context, Span } from '@opentelemetry/api';
import { context as otelContext, trace } from '@opentelemetry/api';
import { AsyncLocalStorage } from 'node:async_hooks';
import { EventEmitter } from 'node:events';
import type { ReadableStream } from 'node:stream/web';
import type { z } from 'zod';
import { isAPIError } from '../_exceptions.js';
import type { DecisionGuardrail } from '../beta/guardrail.js';
import type { BaseStreamingTurnDetector } from '../inference/eot/base.js';
import {
  STT as InferenceSTT,
  TTS as InferenceTTS,
  TurnDetector as InferenceTurnDetector,
  VAD as InferenceVAD,
  type LLMModels,
  type RealtimeModels,
  type STTModelString,
  type TTSModelString,
  llmFromModelString,
} from '../inference/index.js';
import type { OverlappingSpeechEvent } from '../inference/interruption/types.js';
import { getJobContext } from '../job.js';
import type { FunctionCall, FunctionCallOutput } from '../llm/chat_context.js';
import {
  AgentHandoffItem,
  ChatContext,
  ChatMessage,
  type Instructions,
  concatInstructions,
} from '../llm/chat_context.js';
import type {
  LLM,
  RealtimeModel,
  RealtimeModelError,
  ToolChoice,
  ToolContextEntry,
  ToolContextLike,
} from '../llm/index.js';
import {
  DuplexModel,
  DuplexRealtimeAdapter,
  ToolContext,
  ToolError,
  toToolContext,
} from '../llm/index.js';
import { LLM as BaseLLM } from '../llm/llm.js';
import type { LLMError } from '../llm/llm.js';
import { log } from '../log.js';
import { type ModelUsage, ModelUsageCollector, filterZeroValues } from '../metrics/model_usage.js';
import { SimulationMode } from '../simulation.js';
import type { STT } from '../stt/index.js';
import type { STTError } from '../stt/stt.js';
import {
  genAI,
  participantAttributes,
  recordException,
  traceTypes,
  tracer,
} from '../telemetry/index.js';
import {
  DEFAULT_SPEECH_STEERING_OPTIONS,
  type SpeechSteeringOptions,
  steeringInstructions,
} from '../tts/provider_format.js';
import type { TTS, TTSError } from '../tts/tts.js';
import {
  DEFAULT_API_CONNECT_OPTIONS,
  DEFAULT_SESSION_CONNECT_OPTIONS,
  type ResolvedSessionConnectOptions,
  type SessionConnectOptions,
  type _SessionLLMConnectOptions,
  _inheritedAPITimeout,
  recordingEnabled,
} from '../types.js';
import { Event, Task, asError, waitUntilAborted } from '../utils.js';
import type { VAD } from '../vad.js';
import { type Agent, AgentTask } from './agent.js';
import {
  AgentActivity,
  type ReusableResources,
  cleanupReusableResources,
  isSchedulingPausedError,
} from './agent_activity.js';
import type { AMD, AMDCompletedEvent, AMDPredictionEvent } from './amd/index.js';
import type { _TurnDetector } from './audio_recognition.js';
import { AgentsConsole } from './console_io.js';
import {
  type AgentEvent,
  type AgentFalseInterruptionEvent,
  AgentSessionEventTypes,
  type AgentState,
  type AgentStateChangedEvent,
  type CloseEvent,
  CloseReason,
  type ConversationItemAddedEvent,
  type EotPredictionEvent,
  type ErrorEvent,
  type FunctionToolsExecutedEvent,
  type MetricsCollectedEvent,
  type SessionUsageUpdatedEvent,
  type ShutdownReason,
  type SpeechCreatedEvent,
  type UserInputTranscribedEvent,
  type UserState,
  type UserStateChangedEvent,
  type UserTranscriptionTimeoutEvent,
  createAgentStateChangedEvent,
  createCloseEvent,
  createConversationItemAddedEvent,
  createUserStateChangedEvent,
} from './events.js';
import { AgentInput, AgentOutput } from './io.js';
import {
  KeytermDetector,
  type KeytermsOptions,
  resolveKeytermsOptions,
} from './keyterm_detection.js';
import { releaseTts, retainTts } from './model_refs.js';
import { RecorderIO } from './recorder_io/index.js';
import { RoomSessionTransport, SessionHost } from './remote_session.js';
import { RoomIO, type RoomInputOptions, type RoomOutputOptions } from './room_io/index.js';
import type { UnknownUserData } from './run_context.js';
import type { SpeechHandle } from './speech_handle.js';
import { type RunOutputOptions, RunResult } from './testing/run_result.js';
import {
  type AsyncToolOptions,
  type ToolHandlingOptions,
  resolveAsyncToolOptions,
} from './tool_executor.js';
import type { TextTransform } from './transcription/text_transforms.js';
import type { EndpointingOptions } from './turn_config/endpointing.js';
import type { InterruptionOptions } from './turn_config/interruption.js';
import type {
  InternalTurnHandlingOptions,
  TurnHandlingOptions,
} from './turn_config/turn_handling.js';
import { migrateLegacyOptions, stripUndefined } from './turn_config/utils.js';
import type { TurnHooks } from './turn_hooks.js';
import { setParticipantSpanAttributes } from './utils.js';

const SIP_RULE_ID_ATTR = 'sip.ruleID';
const DEFAULT_AEC_WARMUP_DURATION = 3000;
const LOOP_STALL_EVENT = 'event_loop_blocked';

export interface AgentSessionUsage {
  /** List of usage summaries, one per model/provider combination. */
  modelUsage: Array<Partial<ModelUsage>>;
}

/**
 * Granular control over which recording features are active.
 *
 * Content recording keys default to `true` when omitted, so `{ logs: false }` means "record
 * everything except logs". Input deltas are opt-in. Outside simulations, redaction defaults to
 * the project setting; `false` is ignored when redaction is enabled globally for the project.
 * Simulations ignore the project setting and enable redaction only with
 * `record: { redaction: true }`. Pass to {@link AgentSession.start} as `record`:
 *
 * - `record: true` — all on (backward compatible)
 * - `record: false` — all off (backward compatible)
 * - `record: { audio: true, traces: false }` — granular
 * - `record: { redaction: true }` — enable redaction for the session
 */
export interface RecordingOptions {
  /** Record session audio. Defaults to `true`. */
  audio?: boolean;
  /** Export OpenTelemetry trace spans. Defaults to `true`. */
  traces?: boolean;
  /** Export OpenTelemetry logs. Defaults to `true`. */
  logs?: boolean;
  /** Upload the conversation transcript (chat history). Defaults to `true`. */
  transcript?: boolean;
  /** Enable redaction. `false` does not disable project redaction. */
  redaction?: boolean;
  /**
   * Record only input changes on successive LLM trace spans. The model still receives the full
   * input. Delta spans link to `lk.input.base_span_id`; reconstruct the record by removing its
   * last `lk.input.dropped_from_base` entries and appending the delta. Unchanged system
   * instructions are inherited from the base span. Defaults to `false`.
   */
  inputDelta?: boolean;
}

/** @internal Recording options with every category resolved to a boolean. */
export type ResolvedRecordingOptions = Required<RecordingOptions>;

const RECORDING_ALL_ON: ResolvedRecordingOptions = {
  audio: true,
  traces: true,
  logs: true,
  transcript: true,
  redaction: false,
  inputDelta: false,
};

const RECORDING_ALL_OFF: ResolvedRecordingOptions = {
  audio: false,
  traces: false,
  logs: false,
  transcript: false,
  redaction: false,
  inputDelta: false,
};

const idleHoldStorage = new AsyncLocalStorage<boolean>();

/**
 * Resolve a `record` argument into explicit per-category flags. A boolean turns
 * every content category on or off; a partial object is merged onto those defaults.
 * Input deltas remain off unless explicitly enabled.
 *
 * @internal
 */
export function resolveRecordingOptions(
  record: boolean | RecordingOptions,
): ResolvedRecordingOptions {
  if (typeof record === 'boolean') {
    return { ...(record ? RECORDING_ALL_ON : RECORDING_ALL_OFF) };
  }
  return { ...RECORDING_ALL_ON, ...record };
}

/**
 * Whether the job's hosted log file is exported: yes, unless the code turned logs off.
 *
 * The server's recording setting does not decide this. LiveKit Cloud decides for the project
 * when it receives the logs, so that it can change without a new SDK.
 *
 * @internal
 */
export function jobLogFileIsExported(
  recordIsGiven: boolean,
  options: ResolvedRecordingOptions,
): boolean {
  return !(recordIsGiven && !options.logs);
}

export interface InternalSessionOptions<UserData> extends AgentSessionOptions<UserData> {
  turnHandling: InternalTurnHandlingOptions;
  useTtsAlignedTranscript: boolean;
  maxToolSteps: number;
  userAwayTimeout: number | null;
  transcriptionTimeout: number | null;
  ttsReadIdleTimeout: number;
  forwardAudioIdleTimeout: number;
  ttsTextTransforms: readonly TextTransform[] | null;
  /** Resolved per-category recording options for this session. */
  recordingOptions: ResolvedRecordingOptions;
}

export const defaultAgentSessionOptions = {
  maxToolSteps: 3,
  userAwayTimeout: 15.0,
  transcriptionTimeout: null,
  aecWarmupDuration: 3000,
  ttsReadIdleTimeout: 10_000,
  forwardAudioIdleTimeout: 10_000,
  turnHandling: {},
  useTtsAlignedTranscript: true,
  ttsTextTransforms: ['filter_markdown', 'filter_emoji'],
  expressive: false,
} as const satisfies AgentSessionOptions;

/** @deprecated {@link VoiceOptions} has been flattened onto to {@link AgentSessionOptions} */
export type VoiceOptions = {
  maxToolSteps: number;
  /** @deprecated Use {@link AgentSessionOptions.turnHandling}.preemptiveGeneration instead. */
  preemptiveGeneration?: boolean;
  userAwayTimeout?: number | null;
  /** @deprecated Use {@link AgentSessionOptions.turnHandling}.interruption.mode instead. */
  allowInterruptions?: boolean;
  /** @deprecated Use {@link AgentSessionOptions.turnHandling}.interruption.discardAudioIfUninterruptible instead. */
  discardAudioIfUninterruptible?: boolean;
  /** @deprecated Use {@link AgentSessionOptions.turnHandling}.interruption.minDuration instead. */
  minInterruptionDuration?: number;
  /** @deprecated Use {@link AgentSessionOptions.turnHandling}.interruption.minWords instead. */
  minInterruptionWords?: number;
  /** @deprecated Use {@link AgentSessionOptions.turnHandling}.endpointing.minDelay instead. */
  minEndpointingDelay?: number;
  /** @deprecated Use {@link AgentSessionOptions.turnHandling}.endpointing.maxDelay instead. */
  maxEndpointingDelay?: number;
};

export type TurnDetectionMode =
  | 'stt'
  | 'vad'
  | 'realtime_llm'
  | 'manual'
  | _TurnDetector
  | BaseStreamingTurnDetector;

export type AgentSessionCallbacks = {
  [AgentSessionEventTypes.UserInputTranscribed]: (ev: UserInputTranscribedEvent) => void;
  [AgentSessionEventTypes.UserTranscriptionTimeout]: (ev: UserTranscriptionTimeoutEvent) => void;
  [AgentSessionEventTypes.AgentStateChanged]: (ev: AgentStateChangedEvent) => void;
  [AgentSessionEventTypes.UserStateChanged]: (ev: UserStateChangedEvent) => void;
  [AgentSessionEventTypes.ConversationItemAdded]: (ev: ConversationItemAddedEvent) => void;
  [AgentSessionEventTypes.FunctionToolsExecuted]: (ev: FunctionToolsExecutedEvent) => void;
  [AgentSessionEventTypes.MetricsCollected]: (ev: MetricsCollectedEvent) => void;
  [AgentSessionEventTypes.SessionUsageUpdated]: (ev: SessionUsageUpdatedEvent) => void;
  [AgentSessionEventTypes.DebugMessage]: (ev: pb.DebugMessage) => void;
  [AgentSessionEventTypes.SpeechCreated]: (ev: SpeechCreatedEvent) => void;
  [AgentSessionEventTypes.AgentFalseInterruption]: (ev: AgentFalseInterruptionEvent) => void;
  [AgentSessionEventTypes.Error]: (ev: ErrorEvent) => void;
  [AgentSessionEventTypes.Close]: (ev: CloseEvent) => void;
  [AgentSessionEventTypes.OverlappingSpeech]: (ev: OverlappingSpeechEvent) => void;
  [AgentSessionEventTypes.EotPrediction]: (ev: EotPredictionEvent) => void;
};

export type AgentSessionOptions<UserData = UnknownUserData> = {
  stt?: STT | STTModelString;
  /**
   * Voice Activity Detection. When omitted, `AgentSession` auto-provisions a
   * bundled `inference.VAD({ model: 'silero' })` and marks it as the default
   * (so sites that check whether the user supplied a VAD treat the bundled
   * one as absent). Pass `null` to opt out entirely.
   */
  vad?: VAD | null;
  llm?: LLM | RealtimeModel | DuplexModel | LLMModels | RealtimeModels;
  tts?: TTS | TTSModelString;
  userData?: UserData;
  connOptions?: SessionConnectOptions;
  tools?: ToolContextLike<UserData>;
  toolHandling?: ToolHandlingOptions;

  /** @deprecated use turnHandling.turnDetection instead */
  turnDetection?: TurnDetectionMode;
  /** @deprecated use top-level SessionOptions fields instead */
  voiceOptions?: Partial<VoiceOptions>;

  /**
   * Maximum consecutive tool calls per LLM turn. Not enforced for realtime models that generate
   * the tool reply server-side.
   * @defaultValue 3
   */
  maxToolSteps?: number;
  /**
   * @deprecated Use `turnHandling.preemptiveGeneration` instead.
   * When set, migrated into `turnHandling.preemptiveGeneration.enabled`.
   */
  preemptiveGeneration?: boolean;

  /**
   * If set, set the user state as "away" after this amount of time after user and agent are
   * silent. Set to `null` to disable.
   * @defaultValue 15.0
   */
  userAwayTimeout?: number | null;

  /**
   * Emit `user_transcription_timeout` when VAD detects user speech during the user's turn but no
   * non-empty final transcript arrives within this many milliseconds after the speech ends. This
   * can happen because STT failed or because audio was intentionally withheld from STT, such as
   * during AEC warmup or uninterruptible agent speech. A non-empty final transcript satisfies the
   * timeout for the current turn even if adaptive interruption detection later discards it as a
   * backchannel. Requires both VAD and STT. Set to `null` to disable.
   * @defaultValue null
   */
  transcriptionTimeout?: number | null;

  /**
   * Duration in milliseconds for AEC (Acoustic Echo Cancellation) warmup, during which
   * interruptions from audio activity are suppressed. Set to `null` to disable.
   * Defaults to 3000, or `null` for outbound SIP calls.
   */
  aecWarmupDuration?: number | null;

  /**
   * Maximum time in milliseconds to wait for the next frame on the TTS audio stream
   * inside `performTTSInference`. Applies to every read, including the first.
   * If exceeded, the TTS stream is forcibly closed and a stall warning is logged.
   * @defaultValue 10000
   */
  ttsReadIdleTimeout?: number;

  /**
   * Maximum time in milliseconds to wait for the next frame while forwarding TTS
   * audio to the audio output inside `performAudioForwarding`. Applies to every read,
   * including the first. If exceeded, forwarding is forcibly closed and a stall
   * warning is logged.
   * @defaultValue 10000
   */
  forwardAudioIdleTimeout?: number;

  /**
   * Configuration for turn handling.
   */
  turnHandling?: Partial<TurnHandlingOptions>;

  /**
   * Keyterm biasing for the STT. Holds static `keyterms` plus `keytermDetection`
   * (LLM extraction). Applies to STTs that accept a term list; on others it warns
   * and is ignored.
   */
  keytermsOptions?: KeytermsOptions;

  useTtsAlignedTranscript?: boolean;

  /**
   * Transforms to apply to TTS input text. Built-in transforms are `filter_markdown`
   * and `filter_emoji`; pass `null` to disable text transforms.
   */
  ttsTextTransforms?: readonly TextTransform[] | null;

  /**
   * Let the LLM steer how the agent sounds.
   *
   * When enabled, the provider's markup guide is injected into the LLM prompt so it can
   * emit inline delivery tags (emotion, pacing, non-verbal sounds), which are rendered by
   * the TTS and stripped from the transcript. Pass an {@link ExpressiveOptions} object to
   * steer or override the injected instructions. Requires an
   * {@link inference.TTS | inference TTS} with a model that declares a markup dialect; it
   * stays off otherwise.
   *
   * @defaultValue false
   */
  expressive?: boolean | ExpressiveOptions;
};

/**
 * Configuration for the expressive pipeline, passed as `AgentSession({ expressive: ... })`.
 *
 * Controls how TTS markup instructions are injected into the LLM when expressive is
 * enabled. All keys are optional; common shapes:
 *
 * - `{ speechSteering: {...} }` — steer delivery and non-verbal sounds on top of the
 *   provider-agnostic default instructions.
 * - `{ ttsInstructionsTemplate: '...' }` — a fully custom prompt.
 * - `{ ttsInstructionsAppend: '...' }` — your own rules appended to the template.
 *
 * Any explicit template overrides the default; unset parts fall back to the
 * provider-agnostic default.
 */
export interface ExpressiveOptions {
  speechSteering?: SpeechSteeringOptions;
  ttsInstructionsTemplate?: Instructions | string;
  ttsInstructionsAppend?: string;
}

/** The placeholder the expressive template substitutes the provider's markup guide into. */
export const TTS_INSTRUCTIONS_PLACEHOLDER = '{tts.markup.llm_instructions}';

export const DEFAULT_EXPRESSIVE_OPTIONS: ExpressiveOptions = {
  ttsInstructionsTemplate:
    'You can control how you speak using the following formatting tags. ' +
    'Use them when appropriate to make your speech more expressive and natural:\n\n' +
    TTS_INSTRUCTIONS_PLACEHOLDER,
  speechSteering: DEFAULT_SPEECH_STEERING_OPTIONS,
};

function appendInstructions(template: Instructions | string, extra: string): Instructions | string {
  // concatenate the *raw* template text so any {placeholders} survive until render
  return concatInstructions(template, '\n\n' + extra);
}

/**
 * Resolve a user {@link ExpressiveOptions} to a concrete options object for a provider.
 *
 * Starts from `defaults`, renders `speechSteering` into per-provider delivery guidelines
 * appended to the template, then applies any explicit `ttsInstructionsTemplate` override
 * and `ttsInstructionsAppend` (last, so the user's free-form rules always win). Steering
 * fields the user doesn't set fall back to `defaults`' `speechSteering`, so an explicit
 * value always wins over a default. The returned object always has
 * `ttsInstructionsTemplate` and `speechSteering` (never `ttsInstructionsAppend`);
 * `speechSteering` passes through so injection can filter the advertised markup vocabulary
 * (`TTSMarkup.llmInstructions`) with it.
 */
export function resolveExpressiveOptions(
  expr: ExpressiveOptions,
  options: { providerKey: string; defaults: ExpressiveOptions },
): ExpressiveOptions {
  const { providerKey, defaults } = options;
  let ttsTemplate = expr.ttsInstructionsTemplate ?? defaults.ttsInstructionsTemplate!;

  const steering: SpeechSteeringOptions = {
    ...(defaults.speechSteering ?? {}),
    ...(expr.speechSteering ?? {}),
  };
  const fragment = steeringInstructions(providerKey, steering);
  if (fragment) {
    ttsTemplate = appendInstructions(ttsTemplate, fragment);
  }

  if (expr.ttsInstructionsAppend) {
    ttsTemplate = appendInstructions(ttsTemplate, expr.ttsInstructionsAppend);
  }

  return { ttsInstructionsTemplate: ttsTemplate, speechSteering: steering };
}

export type AgentSessionUpdateOptions = {
  /** Change expressive TTS delivery for subsequent replies. */
  expressive?: boolean | ExpressiveOptions;
  /** Configuration updates for turn handling. */
  turnHandling?: {
    /**
     * Strategy for deciding when the user has finished speaking.
     *
     * - `undefined`: leave the current turn detection setting unchanged.
     * - `null`: clear the current turn detection setting and return to automatic selection.
     * - `TurnDetectionMode`: set the turn detection strategy to the provided value.
     */
    turnDetection?: TurnDetectionMode | null;
    /** Endpointing options to merge into the current session defaults. */
    endpointing?: Partial<EndpointingOptions>;
  };
  /**
   * @deprecated use turnHandling.turnDetection instead.
   *
   * - `undefined`: leave the current turn detection setting unchanged.
   * - `null`: clear the current turn detection setting and return to automatic selection.
   * - `TurnDetectionMode`: set the turn detection strategy to the provided value.
   */
  turnDetection?: TurnDetectionMode | null;

  /**
   * Replace the user-defined keyterms applied to the STT. Auto-detected keyterms
   * are left untouched.
   */
  keyterms?: string[];
};

type ActivityTransitionOptions = {
  previousActivity?: 'close' | 'pause';
  newActivity?: 'start' | 'resume';
  blockedTasks?: Task<any>[];
  waitOnEnter?: boolean;
  /** Parent for the new activity's `start_agent_activity` span (the session's startup bar). */
  traceContext?: Context;
};

/** True when the surrounding job runs under a text simulation (the simulated
 * user interacts over text streams only). */
function resolveTextOnly(): boolean {
  const jobCtx = getJobContext(false);
  const simCtx = jobCtx?.simulationContext();
  return simCtx !== undefined && simCtx.simulationMode === SimulationMode.TEXT;
}

export class AgentSession<
  UserData = UnknownUserData,
> extends (EventEmitter as new () => TypedEmitter<AgentSessionCallbacks>) {
  vad?: VAD;
  stt?: STT;
  llm?: LLM | RealtimeModel;
  tts?: TTS;
  turnDetection?: TurnDetectionMode;

  /** @deprecated use {@link sessionOptions } instead */
  readonly options: VoiceOptions;

  readonly sessionOptions: InternalSessionOptions<UserData>;

  private readonly activityLock = new Mutex();

  private agent?: Agent;
  private activity?: AgentActivity;
  private nextActivity?: AgentActivity;
  private updateActivityTask?: Task<void>;
  private started = false;
  private sessionHost?: SessionHost;
  private ownsSessionHost = false;

  private _chatCtx: ChatContext;
  private _userData: UserData | undefined;
  private _toolCtx: ToolContext<UserData>;
  private _userState: UserState = 'listening';
  private _agentState: AgentState = 'initializing';

  private _input: AgentInput;
  private _output: AgentOutput;

  private closing = false;
  private closingController = new AbortController();
  private closingTask: Promise<void> | null = null;
  private userAwayTimer: NodeJS.Timeout | null = null;
  private idleHolds = 0;
  private idleReleased = new Event();

  private _aecWarmupTimer: NodeJS.Timeout | null = null;
  private readonly _aecWarmupDurationExplicit: boolean;
  private _isSimulation = false;

  /**
   * The session's expressive setting, as the user passed it.
   * @internal
   */
  _expressive: boolean | ExpressiveOptions = false;

  /**
   * Whether the markup guide has been injected at least once this session.
   *
   * Latches on: it is what licenses the history scrub on a later expressive-off turn
   * (a handoff to a TTS without a markup dialect builds a fresh `AgentActivity`, so the
   * flag has to outlive it). Sessions that never enabled expressive keep it `false` and
   * are never scrubbed.
   *
   * @internal
   */
  _expressiveEverActive = false;

  /**
   * Whether the "template has no markup-guide placeholder" warning has been emitted.
   *
   * Session-scoped so a misconfigured template warns once rather than once per turn, and
   * survives a handoff (which builds a fresh `AgentActivity`).
   *
   * @internal
   */
  _warnedExpressiveTemplate = false;

  // Connection options for STT, LLM, and TTS
  private _connOptions: ResolvedSessionConnectOptions;

  // Unrecoverable error counts; stt resets on a user transcript, llm/tts on agent speaking
  private sttErrorCounts = 0;
  private llmErrorCounts = 0;
  private ttsErrorCounts = 0;

  private sessionSpan?: Span;
  private agentSpeakingSpan?: Span;
  /**
   * Parent for the startup spans while `start()` runs; passed explicitly, never made current.
   * @internal
   */
  sessionStartContext?: Context;
  private loopStallCount = 0;
  private loopStallTotal = 0;
  private loopStallMax = 0;

  private _interruptionDetection?: InterruptionOptions['mode'];

  /**
   * True iff this session auto-provisioned the bundled silero VAD because the
   * caller passed no `vad=`. Set once in the constructor; immutable from then
   * on. Read it via `AgentActivity.usingDefaultVad` from voice-pipeline code.
   *
   * @internal
   */
  _usingDefaultVad: boolean = false;

  /**
   * True when the caller chose turn detection, as opposed to the eager default TurnDetector.
   *
   * @internal
   */
  _turnDetectionExplicit: boolean = false;

  /** @internal True when the current job is a text simulation. */
  get _textOnly(): boolean {
    return resolveTextOnly();
  }

  /** @internal */
  _usageCollector: ModelUsageCollector = new ModelUsageCollector();

  /** @internal */
  readonly _keytermDetector: KeytermDetector;

  /** @internal */
  _roomIO?: RoomIO;

  /** The running AMD instance, if any. Mirrors python `AgentSession._amd`. */
  private _amd: AMD | null = null;

  /** @internal Hooks that observe committed turns and control their replies. */
  _turnHooks: TurnHooks | undefined = undefined;

  /** @internal A DecisionGuardrail registers itself here; one per session. */
  _guardrail: DecisionGuardrail | undefined = undefined;

  /** @internal */
  _aecWarmupRemaining = 0;

  /** @internal */
  _recorderIO?: RecorderIO;

  /** @internal */
  rootSpanContext?: Context;

  /** @internal */
  _recordedEvents: AgentEvent[] = [];

  /** @internal */
  _asyncToolOptions: AsyncToolOptions = resolveAsyncToolOptions();

  /** @internal */
  _sessionToolsetsSetup = false;

  /** @internal True when any recording category is enabled. */
  get _enableRecording(): boolean {
    return recordingEnabled(this.sessionOptions.recordingOptions);
  }

  /** @internal True when project or session redaction is enabled. */
  _redactionEnabled = false;

  /** @internal Whether the realtime audio-redaction warning was emitted for this session. */
  _warnedRealtimeAudioRedaction = false;

  /** @internal - Timestamp when the session started (milliseconds) */
  _startedAt?: number;

  /** @internal - Whether `start()` has been called and completed. */
  get _started(): boolean {
    return this.started;
  }

  /** @internal - Whether the session is closing/draining. */
  get _closing(): boolean {
    return this.closing;
  }

  /**
   * Aborted when shutdown starts, before the activity drains or Agent.onExit() runs.
   * Use this signal to release work that activity teardown can await.
   * The Close event fires after activity teardown and cannot release those waits.
   * The signal stays aborted after close; read it again when starting a new run.
   * @internal
   */
  get _closingSignal(): AbortSignal {
    return this.closingController.signal;
  }

  /** @internal - Current run state for testing */
  _globalRunState?: RunResult;

  /** @internal */
  _userSpeakingSpan?: Span;

  private logger = log();

  constructor(options: AgentSessionOptions<UserData> = {}) {
    super();

    this._aecWarmupDurationExplicit = options.aecWarmupDuration !== undefined;
    const { agentSessionOptions: opts, legacyVoiceOptions } =
      migrateLegacyOptions<UserData>(options);

    const {
      vad,
      stt,
      llm,
      tts,
      userData,
      connOptions,
      tools,
      toolHandling,
      expressive,
      ...resolvedSessionOptions
    } = opts;
    this._expressive = expressive ?? false;
    // Merge user-provided connOptions with defaults
    this._connOptions = {
      sttConnOptions: { ...DEFAULT_API_CONNECT_OPTIONS, ...connOptions?.sttConnOptions },
      llmConnOptions: resolveLLMConnectOptions(connOptions?.llmConnOptions, () => {
        const model = this.activity?.llm ?? this.llm;
        return model instanceof BaseLLM ? model._defaultTimeoutMs : undefined;
      }),
      ttsConnOptions: { ...DEFAULT_API_CONNECT_OPTIONS, ...connOptions?.ttsConnOptions },
      maxUnrecoverableErrors:
        connOptions?.maxUnrecoverableErrors ??
        DEFAULT_SESSION_CONNECT_OPTIONS.maxUnrecoverableErrors,
    };

    // VAD: undefined → auto-provision bundled inference.VAD (silero). The
    // `_usingDefaultVad` marker is the single source of truth for "this VAD
    // was framework-provisioned" — code paths that should ignore a default
    // VAD read it via `AgentActivity.usingDefaultVad`. null → leave VAD off
    // entirely. Otherwise use what the caller supplied.
    this._usingDefaultVad = vad === undefined;
    if (vad === undefined) {
      this.vad = new InferenceVAD({ model: 'silero' });
    } else if (vad === null) {
      this.vad = undefined;
    } else {
      this.vad = vad;
    }

    if (typeof stt === 'string') {
      this.stt = InferenceSTT.fromModelString(stt);
    } else {
      this.stt = stt;
    }

    const resolvedLLM = typeof llm === 'string' ? llmFromModelString(llm) : llm;
    if (resolvedLLM instanceof DuplexModel) {
      this.llm = new DuplexRealtimeAdapter(resolvedLLM);
    } else {
      this.llm = resolvedLLM;
    }

    // Eagerly establish DNS/TLS to the LLM provider so the first inference request is faster.
    if (this.llm instanceof BaseLLM) {
      this.llm.prewarm();
    }

    if (typeof tts === 'string') {
      this.tts = InferenceTTS.fromModelString(tts);
    } else {
      this.tts = tts;
    }

    // Default turn_detection: when the caller didn't pin a mode or supply a
    // detector instance (`undefined`/not-given), fall back to a fresh
    // inference.TurnDetector so every session ships with audio EOT
    // out of the box. An explicit `null` opts out entirely — no detector is
    // built.
    const configuredTurnDetection = resolvedSessionOptions.turnHandling.turnDetection;
    this.turnDetection =
      configuredTurnDetection === null
        ? undefined
        : configuredTurnDetection ?? new InferenceTurnDetector();
    this._turnDetectionExplicit = configuredTurnDetection !== undefined;
    // The session report serializes `sessionOptions`, so record the effective detector there
    // (Python keeps the eager default in `AgentSessionOptions.turn_handling` the same way).
    resolvedSessionOptions.turnHandling.turnDetection =
      configuredTurnDetection === null ? null : this.turnDetection;
    this._interruptionDetection = resolvedSessionOptions.turnHandling.interruption?.mode;
    this._userData = userData;
    this._toolCtx = toToolContext(tools) ?? ToolContext.empty<UserData>();
    this._asyncToolOptions = resolveAsyncToolOptions(toolHandling?.asyncOptions);

    // configurable IO
    this._input = new AgentInput(this.onAudioInputChanged, (enabled) =>
      this.onAudioEnabledChanged(enabled),
    );
    this._output = new AgentOutput(this.onAudioOutputChanged, this.onTextOutputChanged);

    // This is the "global" chat context, it holds the entire conversation history
    this._chatCtx = ChatContext.empty();
    this.sessionOptions = resolvedSessionOptions;

    const keytermsOptions = resolveKeytermsOptions(this.sessionOptions.keytermsOptions);
    this._keytermDetector = new KeytermDetector({
      staticKeyterms: keytermsOptions.keyterms,
      options: keytermsOptions.keytermDetection,
    });

    this.options = legacyVoiceOptions;
    this._aecWarmupRemaining = this.sessionOptions.aecWarmupDuration ?? 0;

    this._onUserInputTranscribed = this._onUserInputTranscribed.bind(this);
    this.on(AgentSessionEventTypes.UserInputTranscribed, this._onUserInputTranscribed);
    this.idleReleased.set();
  }

  emit<K extends keyof AgentSessionCallbacks>(
    event: K,
    ...args: Parameters<AgentSessionCallbacks[K]>
  ): boolean {
    // Only retain events when recording is actually enabled. Otherwise this
    // array grows unbounded for the entire (potentially hours-long) session,
    // pinning every event's graph (SpeechHandle, OTel spans/contexts, streams)
    // and leaking memory even though the events are never reported. The buffer
    // is only consumed by makeSessionReport() when recording is enabled.
    if (this._enableRecording) {
      const eventData = args[0] as AgentEvent;
      this._recordedEvents.push(eventData);
    }
    return super.emit(event, ...args);
  }

  get input(): AgentInput {
    return this._input;
  }

  get output(): AgentOutput {
    return this._output;
  }

  get userData(): UserData {
    if (this._userData === undefined) {
      throw new Error('Voice agent userData is not set');
    }

    return this._userData;
  }

  get history(): ChatContext {
    return this._chatCtx;
  }

  /** The session's DecisionGuardrail, if one is registered. */
  get guardrail(): DecisionGuardrail | undefined {
    return this._guardrail;
  }

  /** The effective keyterms (user-defined + auto-detected) currently applied to the STT. */
  get keyterms(): string[] {
    return this._keytermDetector.keyterms;
  }

  /** Connection options for STT, LLM, and TTS. */
  get connOptions(): ResolvedSessionConnectOptions {
    return this._connOptions;
  }

  get interruptionDetection() {
    return this._interruptionDetection;
  }

  /**
   * Returns usage summaries for this session, one per model/provider combination.
   */
  get usage(): AgentSessionUsage {
    // Skip zero fields for more concise usage display (matches python behavior).
    return { modelUsage: this._usageCollector.flatten().map(filterZeroValues) };
  }

  get useTtsAlignedTranscript(): boolean {
    return this.sessionOptions.useTtsAlignedTranscript;
  }

  set userData(value: UserData) {
    this._userData = value;
  }

  private async _startImpl({
    agent,
    room,
    inputOptions,
    outputOptions,
    span,
  }: {
    agent: Agent;
    room?: Room;
    inputOptions?: Partial<RoomInputOptions>;
    outputOptions?: Partial<RoomOutputOptions>;
    span: Span;
  }): Promise<void> {
    span.setAttribute(traceTypes.ATTR_AGENT_LABEL, agent.id);

    this.agent = agent;
    this._updateAgentState('initializing');

    const tasks: Promise<void>[] = [];

    const jobCtx = getJobContext(false);
    this._isSimulation = jobCtx?.simulationContext() !== undefined;
    if (jobCtx) {
      span.setAttributes({
        [traceTypes.ATTR_ROOM_NAME]: jobCtx.job.room?.name ?? '',
        [traceTypes.ATTR_JOB_ID]: jobCtx.job.id,
        [traceTypes.ATTR_AGENT_NAME]: jobCtx.job.agentName,
        // join keys shared with server, SIP and client traces
        [traceTypes.ATTR_ROOM_SID]: jobCtx.job.room?.sid ?? '',
        [traceTypes.ATTR_DISPATCH_ID]: jobCtx.job.dispatchId,
        [traceTypes.ATTR_WORKER_ID]: jobCtx.workerId,
        [traceTypes.ATTR_JOB_AGENT_ID]: jobCtx.job.state?.agentId ?? '',
      });
    }

    const consoleInst = AgentsConsole.getInstance();
    if (consoleInst.enabled && !consoleInst.ioAcquired) {
      if (this.input.audio || this.output.audio) {
        this.logger.warn(
          'agent started with the console subcommand, but input.audio/output.audio is already set, overriding',
        );
      }

      consoleInst.acquireIo(this);

      if (consoleInst.transport) {
        const transport = consoleInst.transport;
        this.attachSessionHost(
          () => new SessionHost(transport, consoleInst.audioInput, consoleInst.audioOutput),
        );
      }
    } else if (room && !this._roomIO) {
      if (this._textOnly) {
        // Under a text simulation the simulated user interacts over text
        // streams only: no audio I/O. STT/TTS/VAD are dropped in the
        // constructor.
        this.logger.info('text simulation: disabling STT/TTS/VAD and audio I/O');
        inputOptions = { ...inputOptions, audioEnabled: false };
        outputOptions = { ...outputOptions, audioEnabled: false };
      }

      // Check for existing input/output configuration and warn if needed
      if (this.input.audio && inputOptions?.audioEnabled !== false) {
        this.logger.warn(
          'RoomIO audio input is enabled; preserving and using the existing input.audio',
        );
      }

      if (this.output.audio && outputOptions?.audioEnabled !== false) {
        this.logger.warn(
          'RoomIO audio output is enabled; preserving and using the existing output.audio',
        );
      }

      if (this.output.transcription && outputOptions?.transcriptionEnabled !== false) {
        this.logger.warn(
          'RoomIO transcription output is enabled; preserving and using the existing output.transcription',
        );
      }

      this._roomIO = new RoomIO({
        agentSession: this,
        room,
        inputOptions,
        outputOptions,
      });

      // passed, not made current: RoomIO's tasks live for the whole session
      this._roomIO.start(this.sessionStartContext);

      const roomIO = this._roomIO;
      this.attachSessionHost(() => new SessionHost(new RoomSessionTransport(room, roomIO)));
    }

    const ctx = getJobContext(false);

    if (ctx) {
      if (room && ctx.room === room && !room.isConnected) {
        this.logger.debug('auto-connecting to room via job context');
        tasks.push(ctx.connect());
      }

      // `lk console --record` forces audio recording even if the session was
      // started with `record: false`.
      const consoleForcesRecord = consoleInst.enabled && consoleInst.record;
      if (
        this.input.audio &&
        this.output.audio &&
        (this.sessionOptions.recordingOptions.audio || consoleForcesRecord)
      ) {
        this._recorderIO = new RecorderIO({ agentSession: this });
        this.input.audio = this._recorderIO.recordInput(this.input.audio);
        this.output.audio = this._recorderIO.recordOutput(this.output.audio);

        // Start recording to the session directory. In console mode the disk
        // write is gated on --record.
        if (consoleForcesRecord || !consoleInst.enabled) {
          const sessionDir = ctx.sessionDirectory;
          if (sessionDir) {
            tasks.push(this._recorderIO.start(`${sessionDir}/audio.ogg`));
          }
        }
      }
    }

    // TODO(AJS-265): add shutdown callback to job context
    // Initial start does not wait on onEnter
    tasks.push(
      this._updateActivity(this.agent, {
        waitOnEnter: false,
        traceContext: this.sessionStartContext,
      }),
    );

    const startup = await waitUntilAborted(
      ThrowsPromise.allSettled(tasks),
      this.closingController.signal,
    );
    if (startup.isAborted) throw asError(this.closingController.signal.reason);
    for (const result of startup.result) {
      if (result.status === 'rejected') throw result.reason;
    }

    if (this.sessionHost) {
      await this.sessionHost.start();
    }
    this.closingController.signal.throwIfAborted();

    // Log used IO configuration
    this.logger.debug(
      {
        audioInput: this.input.audio?.constructor.name,
        audioOutput: this.output.audio?.constructor.name,
      },
      'configured session audio I/O',
    );

    if (
      this.sessionOptions.turnHandling.interruption.resumeFalseInterruption &&
      this.output.audio &&
      !this.output.audio.canPause
    ) {
      this.logger.warn(
        {
          audioOutput: this.output.audio.constructor.name,
        },
        'resumeFalseInterruption is enabled but audio output does not support pause, it will be ignored',
      );
    }

    this.logger.debug(
      { transcriptionOutput: this.output.transcription?.constructor.name },
      'configured session transcription output',
    );

    this.started = true;
    this._startedAt = Date.now();
    this._updateAgentState('listening');
  }

  async start({
    agent,
    room,
    inputOptions,
    outputOptions,
    record,
  }: {
    agent: Agent;
    room?: Room;
    inputOptions?: Partial<RoomInputOptions>;
    outputOptions?: Partial<RoomOutputOptions>;
    record?: boolean | RecordingOptions;
  }): Promise<void> {
    if (this.started) {
      return;
    }

    this.closing = false;
    if (this.closingController.signal.aborted) {
      this.closingController = new AbortController();
    }
    this._usageCollector = new ModelUsageCollector();
    this.loopStallCount = 0;
    this.loopStallTotal = 0;
    this.loopStallMax = 0;

    const ctx = getJobContext(false);

    if (ctx) {
      const recordIsGiven = record !== undefined;
      if (record === undefined) {
        // defer to the server-side setting for recording
        record = ctx.job.enableRecording;
      }

      this.sessionOptions.recordingOptions = resolveRecordingOptions(record);
      const exportJobLogFile = jobLogFileIsExported(
        recordIsGiven,
        this.sessionOptions.recordingOptions,
      );
      if (this._textOnly) {
        this.sessionOptions.recordingOptions.audio = false;
      }

      // Only one AgentSession per job can be the primary (and therefore record).
      // Designate the primary before initRecording so a demoted secondary session
      // never configures cloud recording. Mirrors Python's start() ordering.
      if (ctx._primaryAgentSession === undefined || ctx._primaryAgentSession === this) {
        ctx._primaryAgentSession = this;
      } else if (recordingEnabled(this.sessionOptions.recordingOptions)) {
        if (recordIsGiven) {
          throw new Error(
            'Only one `AgentSession` can be the primary at a time. If you want to ignore primary designation, use `session.start({ record: false })`.',
          );
        }
        // record was not given: silently disable recording for the secondary session
        this.sessionOptions.recordingOptions = resolveRecordingOptions(false);
      }

      ctx._redactionEnabled = Boolean(
        ctx._redactionEnabled || this.sessionOptions.recordingOptions.redaction,
      );
      await ctx._initRecording(this.sessionOptions.recordingOptions, exportJobLogFile);
    }

    this._redactionEnabled = Boolean(
      ctx?._redactionEnabled || this.sessionOptions.recordingOptions.redaction,
    );

    this.sessionSpan = tracer.startSpan({
      name: 'agent_session',
    });
    // the session is the convention's workflow: agent turns (`invoke_agent`), inference
    // (`chat`) and tool spans (`execute_tool`) nest underneath it
    genAI.setWorkflowAttributes(this.sessionSpan, { name: 'agent_session' });

    this.rootSpanContext = trace.setSpan(otelContext.active(), this.sessionSpan);

    // startup as one bar: room connect, participant wait, model prewarm, on_enter. Parented
    // explicitly to the spans it groups, never made current (see telemetry/session_context)
    const sessionStartSpan = tracer.startSpan({
      name: 'session_start',
      context: this.rootSpanContext,
    });
    this.sessionStartContext = trace.setSpan(this.rootSpanContext, sessionStartSpan);

    // retained inside the guarded start: a failure below schedules close(), which releases it
    retainTts(this.tts);
    try {
      await this._startImpl({
        agent,
        room,
        inputOptions,
        outputOptions,
        span: this.sessionSpan,
      });
    } catch (error) {
      recordException(sessionStartSpan, error instanceof Error ? error : new Error(String(error)));
      sessionStartSpan.end();
      this.sessionStartContext = undefined;
      this._closeSoon({ reason: CloseReason.ERROR });
      await this.closingTask;
      throw error;
    }
    sessionStartSpan.end();
    this.sessionStartContext = undefined;
  }

  updateAgent(agent: Agent): void {
    if (this._turnHooks?.gatesReplies) {
      throw new Error('agent handoffs are not supported while AMD is running');
    }
    this.agent = agent;

    if (!this.started) {
      return;
    }

    // immediately block the old activity from accepting new user turns
    // during the transition window (before drain() formally pauses scheduling)
    this.activity?.blockNewTurns();

    const _updateActivityTask = async (oldTask: Task<void> | undefined, agent: Agent) => {
      if (oldTask) {
        try {
          await oldTask.result;
        } catch (error) {
          this.logger.error({ error }, 'previous updateAgent transition failed');
        }
      }

      await this._updateActivity(agent, { waitOnEnter: false });

      // Watch onEnter so run() captures its output without awaiting long-lived
      // onEnter flows that need a future user turn to complete.
      const onEnterTask = this.activity?._onEnterTask;
      const runState = this._globalRunState;
      if (onEnterTask && runState && !runState.done()) {
        runState._watchHandle(onEnterTask);
      }
    };

    const oldTask = this.updateActivityTask;
    this.updateActivityTask = Task.from(
      async () => _updateActivityTask(oldTask, agent),
      undefined,
      'AgentSession_updateActivityTask',
    );

    const runState = this._globalRunState;
    if (runState) {
      // Don't mark the RunResult as done, if there is currently an agent transition happening.
      // (used to make sure we're correctly adding the AgentHandoffResult before completion)
      runState._watchHandle(this.updateActivityTask);
    }
  }

  commitUserTurn() {
    if (!this.activity) {
      throw new Error('AgentSession is not running');
    }

    this.activity.commitUserTurn();
  }

  clearUserTurn() {
    if (!this.activity) {
      throw new Error('AgentSession is not running');
    }
    this.activity.clearUserTurn();
  }

  say(
    text: string | ReadableStream<string>,
    options?: {
      audio?: ReadableStream<AudioFrame>;
      allowInterruptions?: boolean;
      addToChatCtx?: boolean;
    },
  ): SpeechHandle {
    if (!this.activity) {
      throw new Error('AgentSession is not running');
    }
    if (this._turnHooks?.gatesReplies) {
      // AMD would hold the speech and play it after detection
      throw new Error('say() is not supported while AMD is running');
    }
    return this._say(text, options);
  }

  /** @internal say() without the AMD check, for a speech that AMD starts itself. */
  _say(
    text: string | ReadableStream<string>,
    options?: {
      audio?: ReadableStream<AudioFrame>;
      allowInterruptions?: boolean;
      addToChatCtx?: boolean;
    },
  ): SpeechHandle {
    if (!this.activity) {
      throw new Error('AgentSession is not running');
    }

    const doSay = (activity: AgentActivity, nextActivity?: AgentActivity) => {
      if (activity.schedulingPaused) {
        if (!nextActivity) {
          throw new Error('AgentSession is closing, cannot use say()');
        }
        // Keep Python parity: the queued activity creates the refused speech, then its paused
        // scheduler interrupts the handle so the speech task can settle.
        return nextActivity.say(text, options);
      }
      return activity.say(text, options);
    };

    const runState = this._globalRunState;
    let handle: SpeechHandle;

    // attach to the session span if called outside of the AgentSession
    const activeSpan = trace.getActiveSpan();
    if (!activeSpan && this.rootSpanContext) {
      handle = otelContext.with(this.rootSpanContext, () =>
        doSay(this.activity!, this.nextActivity),
      );
    } else {
      handle = doSay(this.activity, this.nextActivity);
    }

    if (runState) {
      runState._watchHandle(handle);
    }

    return handle;
  }

  /**
   * Interrupt the current speech generation.
   *
   * A queued speech created with `allowInterruptions: false` keeps playing, along with the ones
   * behind it, unless `force` is set.
   *
   * @returns A future that completes when the interruption is fully processed.
   * @throws Error if the session is not running, or if the speech currently playing disallows
   * interruptions and `force` is false.
   */
  interrupt(options?: { force?: boolean }) {
    if (!this.activity) {
      throw new Error('AgentSession is not running');
    }

    return this.activity.interrupt(options);
  }

  /** @internal — emit a debug/trace payload to the debugger/recorder. */
  _emitDebugMessage(payload: JsonObject): void {
    const debugMessage = new pb.DebugMessage({ payload: Struct.fromJson(payload) });
    super.emit(AgentSessionEventTypes.DebugMessage, debugMessage);
  }

  /** The Answering Machine Detection (AMD) instance, or `null` if AMD is not running. */
  get amd(): AMD | null {
    return this._amd;
  }

  /** @internal — used by AMD to register/unregister itself with the session. */
  _setAmd(amd: AMD | null): void {
    this._amd = amd;
  }

  /** @internal The activity being started by an agent handoff, if any. */
  get _nextActivity(): AgentActivity | undefined {
    return this.nextActivity;
  }

  /**
   * The currently running activity, or `undefined` when none is active. Mirrors
   * python `session._activity` — exposed so tightly-coupled internals (e.g. AMD)
   * can read activity state such as the endpointing delay.
   * @internal
   */
  get _activity(): AgentActivity | undefined {
    return this.activity;
  }

  /**
   * @internal — forwarded to {@link SessionHost} so a connected
   * {@link RemoteSession} peer receives an `amd_prediction` event when AMD
   * settles. Mirrors python `AgentSession._session_host._on_amd_prediction`.
   */
  _onAmdPrediction(event: AMDPredictionEvent): void {
    this.sessionHost?._onAmdPrediction(event);
  }

  /**
   * @internal — forwarded to {@link SessionHost} so a connected
   * {@link RemoteSession} peer receives an `amd_completed` event once per AMD run.
   * Mirrors python `AgentSession._on_amd_completed`.
   */
  _onAmdCompleted(event: AMDCompletedEvent): void {
    this.sessionHost?._onAmdCompleted(event);
  }

  pauseReplyAuthorization(): void {
    if (!this.activity) {
      throw new Error('AgentSession is not running');
    }

    this.activity.pauseReplyAuthorization();
  }

  /**
   * Resume automatic replies after pauseReplyAuthorization().
   * @throws Error if the session is not running.
   */
  resumeReplyAuthorization(): Throws<void, Error> {
    if (!this.activity) {
      throw new Error('AgentSession is not running');
    }

    return this.activity.resumeReplyAuthorization();
  }

  updateOptions(options: AgentSessionUpdateOptions = {}): void {
    if (options.expressive !== undefined) {
      this._expressive = options.expressive;
    }
    if (options.keyterms !== undefined) {
      this._keytermDetector.setStaticKeyterms(options.keyterms);
    }

    const endpointing = options.turnHandling?.endpointing;
    const turnDetection =
      options.turnHandling?.turnDetection !== undefined
        ? options.turnHandling.turnDetection
        : options.turnDetection;
    const hasTurnDetection = turnDetection !== undefined;
    const normalizedTurnDetection = turnDetection ?? undefined;

    if (endpointing !== undefined) {
      const stripped = stripUndefined(endpointing);
      this.sessionOptions.turnHandling.endpointing = {
        ...this.sessionOptions.turnHandling.endpointing,
        ...stripped,
      };
      // record the explicit keys so a fresh activity (built on agent handoff)
      // re-resolves with them instead of falling back to defaults.
      this.sessionOptions.turnHandling.endpointingOverrides = {
        ...this.sessionOptions.turnHandling.endpointingOverrides,
        ...stripped,
      };
    }

    if (hasTurnDetection) {
      this.turnDetection = normalizedTurnDetection;
      this.sessionOptions.turnHandling.turnDetection = normalizedTurnDetection;
      this._turnDetectionExplicit = turnDetection !== null;
    }

    if (this.activity) {
      const activityOptions: Parameters<AgentActivity['updateOptions']>[0] = {};
      if (endpointing !== undefined) {
        activityOptions.endpointing = this.sessionOptions.turnHandling.endpointing;
      }
      if (hasTurnDetection) {
        activityOptions.turnDetection = turnDetection;
      }
      this.activity.updateOptions(activityOptions);
    }
  }

  generateReply(options?: {
    userInput?: string | ChatMessage;
    chatCtx?: ChatContext;
    instructions?: string | Instructions;
    toolChoice?: ToolChoice;
    /**
     * IDs of the tools to make available for this reply. When set, only these tools can be used.
     * Each ID must match a tool registered on the agent: a function tool's ID is its name
     * (`myTool.id`), and a toolset's ID is the one given at construction (`myToolset.id`).
     */
    tools?: string[];
    allowInterruptions?: boolean;
    /** The input modality used for generating the reply. Defaults to `"text"`. */
    inputModality?: 'audio' | 'text';
  }): SpeechHandle {
    if (!this.activity) {
      throw new Error('AgentSession is not running');
    }
    if (this._turnHooks?.gatesReplies) {
      // AMD would hold the reply and play it after detection
      throw new Error('generateReply() is not supported while AMD is running');
    }
    return this._generateReply(options);
  }

  /** @internal generateReply() without the AMD check, for a speech that AMD starts itself. */
  _generateReply(options?: Parameters<AgentSession['generateReply']>[0]): SpeechHandle {
    if (!this.activity) {
      throw new Error('AgentSession is not running');
    }

    const userMessage =
      options?.userInput instanceof ChatMessage
        ? options.userInput
        : typeof options?.userInput === 'string' &&
            // An empty typed turn adds no user message, unless user-turn checks have to see it.
            (options.userInput !== '' || this._guardrail?._hasChecks('user_turn'))
          ? new ChatMessage({
              role: 'user',
              content: options.userInput,
            })
          : undefined;

    const inputDetails = { modality: options?.inputModality ?? 'text' } as const;

    const doGenerateReply = (activity: AgentActivity, nextActivity?: AgentActivity) => {
      const replyOptions: Parameters<AgentActivity['generateReply']>[0] = {
        userMessage,
        ...options,
        inputDetails,
        // Typed input is a complete user turn. Audio turns are checked when they complete.
        checkUserTurn: userMessage !== undefined,
      };
      if (activity.schedulingPaused) {
        if (!nextActivity) {
          throw new Error('AgentSession is closing, cannot use generateReply()');
        }
        return nextActivity.generateReply(replyOptions);
      }

      // Handoff can race with scheduling pause between the check above and generateReply().
      // If that happens, retry on the next activity instead of surfacing an avoidable error.
      try {
        return activity.generateReply(replyOptions);
      } catch (error) {
        const canFallback = nextActivity !== undefined && isSchedulingPausedError(error);
        if (!canFallback) {
          throw error;
        }
        this.logger.debug(
          { error },
          'generateReply scheduling raced with handoff drain; retrying on next activity',
        );
        return nextActivity.generateReply(replyOptions);
      }
    };

    // attach to the session span if called outside of the AgentSession
    const activeSpan = trace.getActiveSpan();
    let handle: SpeechHandle;
    if (!activeSpan && this.rootSpanContext) {
      handle = otelContext.with(this.rootSpanContext, () =>
        doGenerateReply(this.activity!, this.nextActivity),
      );
    } else {
      handle = doGenerateReply(this.activity!, this.nextActivity);
    }

    if (this._globalRunState) {
      this._globalRunState._watchHandle(handle);
    }

    return handle;
  }

  /**
   * Run a test with user input and return a result for assertions.
   *
   * This method is primarily used for testing agent behavior without
   * requiring a real room connection.
   *
   * @example
   * ```typescript
   * const result = await session.run({ userInput: 'Hello' });
   * result.expect.nextEvent().isMessage({ role: 'assistant' });
   * result.expect.noMoreEvents();
   * ```
   *
   * @param options - Run options including user input and optional output type.
   *   When `outputType` is set and the turn ends without structured output, the
   *   run re-prompts the model up to `outputOptions.maxRetries` times (default 2)
   *   before rejecting with `UnexpectedModelBehavior`. Pass `outputOptions: null`
   *   to disable retries entirely.
   * @returns A RunResult that resolves when the agent finishes responding
   */
  run<T = unknown>({
    userInput,
    inputModality,
    outputType,
    outputOptions,
  }: {
    userInput: string;
    inputModality?: 'audio' | 'text';
    outputType?: z.ZodType<T>;
    outputOptions?: RunOutputOptions | null;
  }): RunResult<T> {
    if (this._globalRunState?._isActive()) {
      throw new Error('nested runs are not supported');
    }

    const runState = new RunResult<T>({
      userInput,
      outputType,
      outputOptions,
      session: this,
    });

    this._globalRunState = runState;

    // Defer generateReply through the activityLock to ensure any in-progress
    // activity transition (e.g. AgentTask started from onEnter) completes first.
    // TS Task.from starts onEnter synchronously, so the transition may already be
    // mid-flight by the time run() is called after session.start() resolves.
    // Acquiring and immediately releasing the lock guarantees FIFO ordering:
    // the transition's lock section finishes before we route generateReply.
    (async () => {
      try {
        const unlock = await this.activityLock.lock();
        unlock();
        if (runState.done()) return;
        this.generateReply({ userInput, inputModality });
      } catch (e) {
        runState._reject(asError(e));
      }
    })();

    return runState;
  }

  /** @internal */
  async _updateActivity(agent: Agent, options: ActivityTransitionOptions = {}): Promise<void> {
    const { previousActivity = 'close', newActivity = 'start', blockedTasks = [] } = options;
    const waitOnEnter = options.waitOnEnter ?? newActivity === 'start';

    const runWithContext = async () => {
      const unlock = await this.activityLock.lock();
      let onEnterTask: Task<void> | undefined;
      let reusableResources: ReusableResources | undefined;
      let handoffSpan: Span | undefined;
      let handoffCtx: Context | undefined;

      try {
        if (this._turnHooks?.gatesReplies) {
          throw new Error('agent handoffs are not supported while AMD is running');
        }
        if (this.closing && newActivity === 'start') {
          this.logger.warn({ agentId: agent.id }, 'session is closing, skipping start of activity');
          return;
        }

        this.agent = agent;
        const prevActivityObj = this.activity;

        if (newActivity === 'start') {
          const prevAgent = prevActivityObj?.agent;
          if (
            agent._agentActivity &&
            // allow updating the same agent that is running
            (agent !== prevAgent || previousActivity !== 'close')
          ) {
            throw new Error('Cannot start agent: an activity is already running');
          }
          this.nextActivity = new AgentActivity(agent, this);
        } else if (newActivity === 'resume') {
          if (!agent._agentActivity) {
            throw new Error('Cannot resume agent: no existing activity to resume');
          }
          this.nextActivity = agent._agentActivity;
        }

        // one span for the handoff: the old agent's drain/pause and on_exit, then the new one's
        // start/resume and on_enter nest under it. Passed explicitly to the calls that spawn
        // long-lived tasks, made current only around the ones that do not
        if (prevActivityObj && this.nextActivity) {
          handoffSpan = tracer.startSpan({
            name: 'update_agent',
            context: this.rootSpanContext,
            attributes: {
              [traceTypes.ATTR_PREVIOUS_AGENT_LABEL]: prevActivityObj.agent.id,
              [traceTypes.ATTR_AGENT_LABEL]: this.nextActivity.agent.id,
            },
          });
          handoffCtx = trace.setSpan(this.rootSpanContext ?? otelContext.active(), handoffSpan);
        }

        if (prevActivityObj && prevActivityObj !== this.nextActivity) {
          if (previousActivity === 'pause') {
            const pause = () =>
              prevActivityObj.pause({
                blockedTasks,
                newActivity: this.nextActivity,
              });
            reusableResources = handoffCtx
              ? await otelContext.with(handoffCtx, pause)
              : await pause();
          } else {
            prevActivityObj.blockNewTurns();
            reusableResources = await prevActivityObj.drain({
              newActivity: this.nextActivity,
              traceContext: handoffCtx,
            });
            await prevActivityObj.close();
          }
        }

        if (this.closing && newActivity === 'start') {
          this.logger.warn(
            { agentId: this.nextActivity?.agent.id },
            'session is closing, skipping start of next activity',
          );
          if (reusableResources) {
            await cleanupReusableResources(reusableResources, this.logger);
            reusableResources = undefined;
          }
          this.nextActivity = undefined;
          this.activity = undefined;
          return;
        }

        this.activity = this.nextActivity;
        this.nextActivity = undefined;

        const runState = this._globalRunState;
        const handoffItem = new AgentHandoffItem({
          oldAgentId: prevActivityObj?.agent.id,
          newAgentId: agent.id,
        });

        if (runState) {
          runState._agentHandoff({
            item: handoffItem,
            oldAgent: prevActivityObj?.agent,
            newAgent: this.activity!.agent,
          });
        }

        this._conversationItemAdded(handoffItem);
        this.logger.debug(
          { previousAgentId: prevActivityObj?.agent.id, newAgentId: agent.id },
          'agent handoff inserted into chat context',
        );

        const activity = this.activity!;
        if (newActivity === 'start') {
          await activity.start({
            reuseResources: reusableResources,
            // the initial start is not a handoff: it lives under session_start
            traceContext: handoffCtx ?? options.traceContext,
          });
        } else {
          await activity.resume({ reuseResources: reusableResources, traceContext: handoffCtx });
        }
        reusableResources = undefined;

        onEnterTask = activity._onEnterTask;

        if (this._input.audio) {
          activity.attachAudioInput(this._input.audio.stream);
        }
      } catch (error) {
        if (handoffSpan && error instanceof Error) {
          recordException(handoffSpan, error);
        }
        // JS safeguard: session cleanup owns the detached resources until the next activity
        // starts successfully, preventing leaks when handoff fails mid-transition.
        if (reusableResources) {
          await cleanupReusableResources(reusableResources, this.logger);
        }
        throw error;
      } finally {
        handoffSpan?.end();
        unlock();
      }

      if (waitOnEnter) {
        if (!onEnterTask) {
          throw new Error('expected onEnter task to be available while waitOnEnter=true');
        }
        await onEnterTask.result;
      }
    };

    // Run within session span context if available
    if (this.rootSpanContext) {
      return otelContext.with(this.rootSpanContext, runWithContext);
    }

    return runWithContext();
  }

  get chatCtx(): ChatContext {
    return this._chatCtx.copy();
  }

  get agentState(): AgentState {
    return this._agentState;
  }

  get userState(): UserState {
    return this._userState;
  }

  get currentAgent(): Agent {
    if (!this.agent) {
      throw new Error('AgentSession is not running');
    }

    return this.agent;
  }

  get toolCtx(): ToolContext<UserData> {
    return this._toolCtx.copy();
  }

  get tools(): readonly ToolContextEntry<UserData>[] {
    return this._toolCtx.tools;
  }

  async waitForIdle(): Promise<AgentActivity> {
    while (true) {
      if (this.closingTask) {
        throw new Error('AgentSession is closing');
      }
      const activity = this.activity;
      if (!activity) {
        throw new Error('AgentSession has no active AgentActivity');
      }
      try {
        await activity.waitForIdle();
        return activity;
      } catch (error) {
        if (this.activity === activity) {
          throw error;
        }
      }
    }
  }

  async waitForIdleAndHold<T>(fn: (activity: AgentActivity) => Promise<T> | T): Promise<T> {
    const activity = await this.waitForIdle();
    this.idleHolds += 1;
    this.idleReleased.clear();
    try {
      return await idleHoldStorage.run(true, () => fn(activity));
    } finally {
      this.idleHolds -= 1;
      if (this.idleHolds === 0) {
        this.idleReleased.set();
      }
    }
  }

  /**
   * Wait until any foreground idle-hold (`waitForIdleAndHold`) is released.
   * Returns `true` if it actually waited for a release — callers use that to
   * re-verify idleness, since work may have resumed during the hold.
   * @internal
   */
  async _waitForIdleHoldReleased(): Promise<boolean> {
    if (this.idleHolds > 0 && !idleHoldStorage.getStore()) {
      await this.idleReleased.wait();
      return true;
    }
    return false;
  }

  async close(): Promise<void> {
    await this._closeImpl({ reason: CloseReason.USER_INITIATED });
  }

  shutdown(options?: { drain?: boolean; reason?: ShutdownReason }): void {
    const { drain = true, reason = CloseReason.USER_INITIATED } = options ?? {};

    this._closeSoon({
      reason,
      drain,
    });
  }

  /**
   * Close the session with the supplied reason and wait for teardown to finish.
   * If closure is already in progress, wait for it and preserve its reason.
   * @internal
   */
  async _closeImpl({
    reason,
    drain = false,
    error = null,
  }: {
    reason: ShutdownReason;
    drain?: boolean;
    error?: RealtimeModelError | STTError | TTSError | LLMError | null;
  }): Promise<void> {
    this._closeSoon({ reason, drain, error });
    await this.closingTask;
  }

  /** @internal */
  _closeSoon({
    reason,
    drain = false,
    error = null,
  }: {
    reason: ShutdownReason;
    drain?: boolean;
    error?: RealtimeModelError | STTError | TTSError | LLMError | null;
  }): void {
    if (this.closingTask) {
      return;
    }
    this.closingTask = this.closeImpl(reason, error, drain).finally(() => {
      this.closingTask = null;
    });
  }

  /** @internal */
  _onError(error: RealtimeModelError | STTError | TTSError | LLMError): void {
    if (this.closingTask || error.recoverable) {
      return;
    }

    // Track error counts per type to implement max_unrecoverable_errors logic
    if (error.type === 'stt_error') {
      this.sttErrorCounts += 1;
      // The STT pipeline only recreates streams after API errors.
      if (
        isAPIError(error.error) &&
        this.sttErrorCounts <= this._connOptions.maxUnrecoverableErrors
      ) {
        return;
      }
    } else if (error.type === 'llm_error') {
      this.llmErrorCounts += 1;
      if (this.llmErrorCounts <= this._connOptions.maxUnrecoverableErrors) {
        return;
      }
    } else if (error.type === 'tts_error') {
      this.ttsErrorCounts += 1;
      if (this.ttsErrorCounts <= this._connOptions.maxUnrecoverableErrors) {
        return;
      }
    }

    this.logger.error(
      {
        type: error.type,
        label: error.label,
        timestamp: error.timestamp,
        recoverable: error.recoverable,
        error: error.error,
      },
      'AgentSession is closing due to an unrecoverable error',
    );

    this.closingTask = (async () => {
      this.closing = true;
      // Publish closingTask before abort callbacks can call close() again.
      await Promise.resolve();
      this.closingController.abort(error.error);
      // Wait for activity creation, without waiting for the room connection.
      const unlock = await this.activityLock.lock();
      unlock();
      await this.closeImpl(CloseReason.ERROR, error);
    })().then(() => {
      this.closingTask = null;
    });
  }

  /** @internal */
  _conversationItemAdded(
    item: ChatMessage | AgentHandoffItem,
    options?: { replaceExistingUserMessage?: boolean },
  ): void {
    let emittedItem = item;
    if (options?.replaceExistingUserMessage && item.type === 'message' && item.role === 'user') {
      const existingIndex = this._chatCtx.indexById(item.id);
      const existing = existingIndex !== undefined ? this._chatCtx.items[existingIndex] : undefined;
      if (existingIndex !== undefined && existing?.type === 'message' && existing.role === 'user') {
        const sessionItem =
          item.createdAt === existing.createdAt
            ? item
            : ChatMessage.create({
                id: item.id,
                role: item.role,
                content: [...item.content],
                interrupted: item.interrupted,
                createdAt: existing.createdAt,
                transcriptConfidence: item.transcriptConfidence,
                metrics: { ...item.metrics },
                extra: { ...item.extra },
              });
        this._chatCtx.items.splice(existingIndex, 1, sessionItem);
        emittedItem = sessionItem;
        this.emit(
          AgentSessionEventTypes.ConversationItemAdded,
          createConversationItemAddedEvent(emittedItem),
        );
        return;
      }
    }
    this._chatCtx.insert(item);
    this.emit(
      AgentSessionEventTypes.ConversationItemAdded,
      createConversationItemAddedEvent(emittedItem),
    );
  }

  /** @internal */
  _toolItemsAdded(items: (FunctionCall | FunctionCallOutput)[]): void {
    this._chatCtx.insert(items);
  }

  /** @internal */
  _updateAgentState(state: AgentState, options?: { startTime?: number; otelContext?: Context }) {
    if (this._agentState === state) {
      return;
    }

    if (state === 'speaking') {
      this.llmErrorCounts = 0;
      this.ttsErrorCounts = 0;

      if (this.agentSpeakingSpan === undefined) {
        this.agentSpeakingSpan = tracer.startSpan({
          name: 'agent_speaking',
          context: options?.otelContext ?? this.rootSpanContext,
          startTime: options?.startTime,
        });

        const localParticipant = this._roomIO?.localParticipant;
        if (localParticipant) {
          setParticipantSpanAttributes(this.agentSpeakingSpan, localParticipant);
        }
      }
    } else if (this.agentSpeakingSpan !== undefined) {
      // TODO(brian): PR4 - Set ATTR_END_TIME attribute if available
      this.agentSpeakingSpan.end();
      this.agentSpeakingSpan = undefined;
    }

    if (state === 'speaking' && this._aecWarmupRemaining > 0 && this._aecWarmupTimer === null) {
      this._aecWarmupTimer = setTimeout(() => this._onAecWarmupExpired(), this._aecWarmupRemaining);
      this.logger.debug(
        { warmupDurationMs: this._aecWarmupRemaining },
        'aec warmup active, disabling interruptions',
      );
    }

    const oldState = this._agentState;
    this._agentState = state;
    this._addSessionEvent('agent_state_changed', {
      [traceTypes.ATTR_OLD_STATE]: oldState,
      [traceTypes.ATTR_NEW_STATE]: state,
    });

    // Handle user away timer based on state changes
    if (state === 'listening' && this._userState === 'listening') {
      this._setUserAwayTimer();
    } else {
      this._cancelUserAwayTimer();
    }

    this.emit(
      AgentSessionEventTypes.AgentStateChanged,
      createAgentStateChangedEvent(oldState, state),
    );
  }

  /** @internal */
  _updateUserState(
    state: UserState,
    options?: { lastSpeakingTime?: number; otelContext?: Context },
  ) {
    if (this._userState === state) {
      return;
    }

    if (state === 'speaking' && this._userSpeakingSpan === undefined) {
      this._userSpeakingSpan = tracer.startSpan({
        name: 'user_speaking',
        context: options?.otelContext ?? this.rootSpanContext,
        startTime: options?.lastSpeakingTime,
      });

      const linked = this._roomIO?.linkedParticipant;
      if (linked) {
        setParticipantSpanAttributes(this._userSpeakingSpan, linked);
      }
    } else if (this._userSpeakingSpan !== undefined) {
      this._userSpeakingSpan.end(options?.lastSpeakingTime);
      this._userSpeakingSpan = undefined;
    }

    const oldState = this._userState;
    this._userState = state;
    this._addSessionEvent(
      'user_state_changed',
      { [traceTypes.ATTR_OLD_STATE]: oldState, [traceTypes.ATTR_NEW_STATE]: state },
      options?.lastSpeakingTime,
    );

    // Handle user away timer based on state changes
    if (state === 'listening' && this._agentState === 'listening') {
      this._setUserAwayTimer();
    } else {
      this._cancelUserAwayTimer();
    }

    this.emit(
      AgentSessionEventTypes.UserStateChanged,
      createUserStateChangedEvent(oldState, state, Date.now(), options?.lastSpeakingTime),
    );
  }

  // -- User changed input/output streams/sinks --
  private onAudioInputChanged(): void {
    if (!this.started) {
      return;
    }

    if (this.activity && this._input.audio) {
      this.activity.attachAudioInput(this._input.audio.stream);
    }
  }

  private onAudioEnabledChanged(enabled: boolean): void {
    if (!enabled && this._userState === 'speaking') {
      if (this.activity) {
        this.activity.onEndOfSpeech(undefined, Date.now());
      } else {
        this._updateUserState('listening');
      }
    }
  }

  private onAudioOutputChanged(): void {
    if (
      this.started &&
      this.sessionOptions.turnHandling.interruption.resumeFalseInterruption &&
      this.output.audio &&
      !this.output.audio.canPause
    ) {
      this.logger.warn(
        {
          audioOutput: this.output.audio.constructor.name,
        },
        'resumeFalseInterruption is enabled, but the audio output does not support pause, ignored',
      );
    }
  }

  private onTextOutputChanged(): void {}

  private _setUserAwayTimer(): void {
    this._cancelUserAwayTimer();

    if (
      this.sessionOptions.userAwayTimeout === null ||
      this.sessionOptions.userAwayTimeout === undefined
    ) {
      return;
    }

    if (this._roomIO && !this._roomIO.isParticipantAvailable) {
      return;
    }

    this.userAwayTimer = setTimeout(() => {
      this.logger.debug('user away timeout triggered');
      this._updateUserState('away');
    }, this.sessionOptions.userAwayTimeout * 1000);
  }

  private attachSessionHost(makeHost: () => SessionHost): void {
    // under a job, the job owns the host so it outlives this session; without one, the
    // session is the only owner there is
    const jobCtx = getJobContext(false);
    if (jobCtx) {
      jobCtx._sessionHost ??= makeHost();
      this.sessionHost = jobCtx._sessionHost;
      this.ownsSessionHost = false;
    } else {
      this.sessionHost = makeHost();
      this.ownsSessionHost = true;
    }
    this.sessionHost.registerSession(this);
  }

  private _cancelUserAwayTimer(): void {
    if (this.userAwayTimer !== null) {
      clearTimeout(this.userAwayTimer);
      this.userAwayTimer = null;
    }
  }

  /** @internal */
  _onAecWarmupExpired(): void {
    if (this._aecWarmupRemaining > 0) {
      this.logger.debug('aec warmup expired, re-enabling interruptions');
    }

    this._aecWarmupRemaining = 0;
    if (this._aecWarmupTimer !== null) {
      clearTimeout(this._aecWarmupTimer);
      this._aecWarmupTimer = null;
    }
  }

  /** @internal */
  _onRoomIOParticipantLinked(participant: RemoteParticipant): void {
    const span = this.sessionSpan;
    if (span?.isRecording()) {
      span.addEvent('participant_linked', participantAttributes(participant));
      if (participant.info.kind === ParticipantKind.SIP) {
        // join keys with the telephony trace; only the end user's number is PII
        const sipAttrs: Record<string, string> = {};
        for (const [key, value] of Object.entries(participant.attributes ?? {})) {
          if (!key.startsWith('sip.')) continue;
          sipAttrs[
            key === 'sip.phoneNumber'
              ? traceTypes.ATTR_SIP_PHONE_NUMBER
              : traceTypes.ATTR_SIP_PREFIX + key.slice('sip.'.length)
          ] = value;
        }
        span.setAttributes(sipAttrs);
      }
    }

    if (this._aecWarmupDurationExplicit) {
      return;
    }

    const isOutboundSip =
      participant.info.kind === ParticipantKind.SIP && !participant.attributes[SIP_RULE_ID_ATTR];
    // A simulator publishes synthesized audio, so the agent's speech never echoes back.
    const noWarmup =
      isOutboundSip ||
      this._isSimulation ||
      getJobContext(false)?.simulationContext() !== undefined;
    this.sessionOptions.aecWarmupDuration = noWarmup ? null : DEFAULT_AEC_WARMUP_DURATION;
    this._aecWarmupRemaining = this.sessionOptions.aecWarmupDuration ?? 0;

    if (noWarmup && this._aecWarmupTimer !== null) {
      clearTimeout(this._aecWarmupTimer);
      this._aecWarmupTimer = null;
    }
  }

  /**
   * Timestamped marker on the agent_session span (state changes, room events).
   * @internal
   */
  _addSessionEvent(
    name: string,
    attributes: Record<string, string | number | boolean>,
    timestampMs?: number,
  ): void {
    const span = this.sessionSpan;
    if (!span?.isRecording()) return;
    span.addEvent(name, attributes, timestampMs);
  }

  /** @internal */
  _recordLoopStall(durationInS: number, timestampMs: number, cause: string): void {
    const span = this.sessionSpan;
    if (!span?.isRecording()) {
      return;
    }

    this.loopStallCount += 1;
    this.loopStallTotal += durationInS;
    this.loopStallMax = Math.max(this.loopStallMax, durationInS);
    span.addEvent(
      LOOP_STALL_EVENT,
      {
        [traceTypes.ATTR_BLOCKING_DURATION]: durationInS,
        [traceTypes.ATTR_BLOCKING_CAUSE]: cause,
      },
      timestampMs,
    );
    span.setAttributes({
      [traceTypes.ATTR_BLOCKING_COUNT]: this.loopStallCount,
      [traceTypes.ATTR_BLOCKING_TOTAL_DURATION]: this.loopStallTotal,
      [traceTypes.ATTR_BLOCKING_MAX_DURATION]: this.loopStallMax,
    });
  }

  private _onUserInputTranscribed(ev: UserInputTranscribedEvent): void {
    if (ev.transcript) {
      // a transcript means stt recovered; reset its error tolerance
      this.sttErrorCounts = 0;
    }
    if (this.closing) return;
    if (ev.isFinal && this._userState !== 'speaking') {
      if (this._userState === 'away') {
        this.logger.debug('user returned from away state due to speech input');
        this._updateUserState('listening');
      } else if (this._userState === 'listening' && this._agentState === 'listening') {
        this._setUserAwayTimer();
      }
    }
  }

  private async closeImpl(
    reason: ShutdownReason,
    error: RealtimeModelError | LLMError | TTSError | STTError | null = null,
    drain: boolean = false,
  ): Promise<void> {
    if (this.rootSpanContext) {
      return otelContext.with(this.rootSpanContext, async () => {
        await this.closeImplInner(reason, error, drain);
      });
    }

    return this.closeImplInner(reason, error, drain);
  }

  /** The part of closing that runs under the `session_close` span. */
  private async teardownActivity(
    wasStarted: boolean,
    reason: ShutdownReason,
    drain: boolean,
    traceContext: Context,
  ): Promise<void> {
    this.closing = true;
    // Set closingTask before listeners can call close() again.
    await Promise.resolve();
    this.closingController.abort();
    this._cancelUserAwayTimer();
    this._onAecWarmupExpired();

    if (this._amd) {
      await this._amd.aclose();
      this._amd = null;
      this._turnHooks = undefined;
    }

    let activity = this.activity;
    // Let inline tasks finish their handoffs before closing the resumed parent.
    while (wasStarted && activity?.agent instanceof AgentTask) {
      const task = activity.agent;
      activity.interrupt({ force: true });
      if (!task.done) {
        task.complete(new ToolError(`AgentTask ${task.id} is cancelled`));
      }
      await task._waitForInactive();
      // A concurrent updateAgent can prevent the task from resuming its parent.
      // In that case its activity still needs the normal exit and close sequence.
      if (task._agentActivity === activity) {
        await activity.drain({ traceContext });
        await activity.close();
      }
      if (!task._oldAgent) break;
      activity = task._oldAgent._agentActivity;
    }

    // each step runs whatever the previous one raised: a recorder that will not close must not
    // leave the activity live, nor the activity its TTS. The first failure is rethrown at the end
    const failures: unknown[] = [];
    if (wasStarted && activity) {
      if (!drain) {
        try {
          await activity.interrupt({ force: true }).await;
        } catch (error) {
          this.logger.warn({ error }, 'error interrupting activity');
        }
      }

      try {
        await activity.drain({ traceContext });
        // wait any uninterruptible speech to finish
        await activity.currentSpeech?.waitForPlayout();

        if (reason !== CloseReason.ERROR) {
          activity.commitUserTurn({ audioDetached: true, throwIfNotReady: false });
        }
      } catch (e) {
        failures.push(e);
      }

      try {
        activity.detachAudioInput();
      } catch (error) {
        // Ignore detach errors during cleanup - source may not have been set
      }
    }

    // Close recorder before detaching inputs/outputs (keep reference for session report)
    if (this._recorderIO) {
      try {
        await this._recorderIO.close();
      } catch (e) {
        failures.push(e);
      }
    }

    // detach the inputs and outputs
    this.input.audio = null;
    this.output.audio = null;
    this.output.transcription = null;

    try {
      await activity?.close();
    } catch (e) {
      failures.push(e);
    }
    this.activity = undefined;

    // Speech that was allowed to finish above may still need its guardrail checks.
    if (this._guardrail) {
      try {
        await this._guardrail.aclose();
      } catch (e) {
        failures.push(e);
      }
    }

    // the session's own use of its TTS is over; other sessions sharing it keep it alive
    try {
      await releaseTts(this.tts);
    } catch (e) {
      failures.push(e);
    }

    const sessionToolsets = this._toolCtx.toolsets;
    await Promise.allSettled(sessionToolsets.map((toolset) => toolset.aclose()));
    this._sessionToolsetsSetup = false;
    if (failures.length) throw failures[0];
  }

  private async closeImplInner(
    reason: ShutdownReason,
    error: RealtimeModelError | LLMError | TTSError | STTError | null = null,
    drain: boolean = false,
  ): Promise<void> {
    const wasStarted = this.started;
    if (!wasStarted && !this.activity && !this.sessionSpan) {
      await this._guardrail?.aclose();
      return;
    }

    // the whole close as one bar under agent_session: activity teardown, the close event's
    // handlers, the session host and room io. What any of it emits (a handler's spans, a stall
    // in a plugin's teardown) nests here, and agent_session ends only after all of it
    const closeSpan = tracer.startSpan({
      name: 'session_close',
      context: this.rootSpanContext,
      attributes: {
        [traceTypes.ATTR_CLOSE_REASON]: String(reason),
        [traceTypes.ATTR_CLOSE_DRAIN]: drain,
      },
    });
    if (error?.type) {
      closeSpan.setAttribute(traceTypes.ATTR_EXCEPTION_TYPE, error.type);
    }
    const closeContext = trace.setSpan(this.rootSpanContext ?? otelContext.active(), closeSpan);
    try {
      await otelContext.with(closeContext, async () => {
        // each step runs whatever the previous one did: a failing teardown (a recorder or a
        // plugin that will not close) or a throwing Close listener must not leave the
        // transports open, since the session counts as closed after this. The first failure
        // is rethrown once all of it ran
        const failures: unknown[] = [];
        try {
          await this.teardownActivity(wasStarted, reason, drain, closeContext);
        } catch (e) {
          failures.push(e);
        }

        this.started = false;

        if (wasStarted) {
          try {
            this.emit(AgentSessionEventTypes.Close, createCloseEvent(reason, error));
          } catch (e) {
            failures.push(e);
          }
        }
        try {
          if (this.sessionHost?.attachedSession === this) {
            this.sessionHost.unregisterSession();
          }
          if (this.ownsSessionHost) {
            await this.sessionHost?.close();
          }
        } catch (e) {
          failures.push(e);
        } finally {
          this.sessionHost = undefined;
          this.ownsSessionHost = false;
        }
        // close room io after the close event is emitted
        try {
          await this._roomIO?.close();
        } catch (e) {
          failures.push(e);
        } finally {
          this._roomIO = undefined;
        }
        if (failures.length) throw failures[0];
      });
    } finally {
      // the session is closed whatever the teardown raised
      this.started = false;
      this._cancelUserAwayTimer();
      this._userState = 'listening';
      this._agentState = 'initializing';
      this.sttErrorCounts = 0;
      this.llmErrorCounts = 0;
      this.ttsErrorCounts = 0;

      if (this._userSpeakingSpan) {
        this._userSpeakingSpan.end();
        this._userSpeakingSpan = undefined;
      }

      if (this.agentSpeakingSpan) {
        this.agentSpeakingSpan.end();
        this.agentSpeakingSpan = undefined;
      }

      closeSpan.end();
      if (this.sessionSpan) {
        this.sessionSpan.end();
        this.sessionSpan = undefined;
      }
      this.rootSpanContext = undefined;
    }

    this.logger.info({ reason, error }, 'AgentSession closed');
  }
}

function resolveLLMConnectOptions(
  connOptions: SessionConnectOptions['llmConnOptions'],
  providerTimeout: () => number | undefined,
) {
  const resolved: _SessionLLMConnectOptions = { ...DEFAULT_API_CONNECT_OPTIONS, ...connOptions };
  if (connOptions?.timeoutMs === undefined) {
    // Copies receive the active provider's timeout as an ordinary number.
    const defaultTimeoutMs = resolved.timeoutMs;
    let explicitTimeoutMs: number | undefined;
    Object.defineProperties(resolved, {
      timeoutMs: {
        configurable: true,
        enumerable: true,
        get: () => explicitTimeoutMs ?? providerTimeout() ?? defaultTimeoutMs,
        set: (value: number) => {
          explicitTimeoutMs = value;
        },
      },
      [_inheritedAPITimeout]: { get: () => explicitTimeoutMs === undefined },
    });
  }
  return resolved;
}
