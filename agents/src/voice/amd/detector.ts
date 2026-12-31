// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { AudioFrame, RemoteParticipant } from '@livekit/rtc-node';
import { ParticipantKind, RoomEvent, TrackKind } from '@livekit/rtc-node';
import type { TypedEventEmitter as TypedEmitter } from '@livekit/typed-emitter';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { APIError } from '../../_exceptions.js';
import * as inference from '../../inference/index.js';
import { inferenceTokenMode } from '../../inference/utils.js';
import type { ChatContext } from '../../llm/chat_context.js';
import { type ChatItem, ChatMessage } from '../../llm/chat_context.js';
import { DecisionModel } from '../../llm/decisions.js';
import { LLM } from '../../llm/llm.js';
import { RealtimeModel } from '../../llm/realtime.js';
import { ToolContext, type ToolContextEntry } from '../../llm/tool_context.js';
import { log } from '../../log.js';
import type { STT } from '../../stt/stt.js';
import {
  Event,
  Future,
  Task,
  cancelAndWait,
  isCloud,
  waitForParticipantAttribute,
  waitForTrackPublication,
  waitUntilAborted,
} from '../../utils.js';
import type { Agent } from '../agent.js';
import type { AgentSession, AgentSessionCallbacks } from '../agent_session.js';
import {
  type AgentFalseInterruptionEvent,
  AgentSessionEventTypes,
  type AgentStateChangedEvent,
  type FunctionToolsExecutedEvent,
  type SpeechCreatedEvent,
  type UserInputTranscribedEvent,
  type UserStateChangedEvent,
  zipFunctionCallsAndOutputs,
} from '../events.js';
import type { SpeechHandle } from '../speech_handle.js';
import type { TurnHooks } from '../turn_hooks.js';
import {
  AMDChatContext,
  type AMDRequest,
  AMDTranscript,
  type AMDTranscriptSource,
  type Turn,
  updateTranscript,
} from './chat_context.js';
import {
  type AMDCallbacks,
  AMDCategory,
  type AMDCompletedEvent,
  AMDLifecycle,
  type AMDPredictionEvent,
  AMDReason,
  createAMDCompletedEvent,
  createAMDPredictionEvent,
} from './events.js';
import * as fsm from './fsm.js';
import * as amdInference from './inference.js';
import { AMDTranscriber, type LateAMDFinal } from './stt.js';

/** Allow transient delays before abandoning detection. */
const DEFAULT_MAX_INFERENCE_TIMEOUTS = 3;
/** Wait for a pause before replying to machines. */
const MACHINE_SILENCE_THRESHOLD = 1_500;
/** Stop optional menu work before it becomes stale. */
const MENU_TIMEOUT = 5_000;
const TRACK_PUBLICATION_TIMEOUT = 5_000;
/**
 * The AMD STT finalizes a sentence a little after the session commits it (about 0.1 to 0.2 s
 * for cartesia/ink-whisper). Classify the turn once that final arrives, or after this wait.
 */
export const LATE_AMD_FINAL_WAIT = 300;
const MACHINE_CATEGORIES: ReadonlySet<AMDCategory> = new Set([
  AMDCategory.MACHINE_SCREENING,
  AMDCategory.MACHINE_VM,
  AMDCategory.MACHINE_IVR,
  AMDCategory.MACHINE_UNAVAILABLE,
]);
/** Machine stages that AMD answers with stage instructions. */
const REPLY_STAGES: ReadonlySet<AMDCategory> = new Set([
  AMDCategory.MACHINE_SCREENING,
  AMDCategory.MACHINE_VM,
  AMDCategory.MACHINE_IVR,
]);

const SIP_CALL_STATUS_ATTR = 'sip.callStatus';
const SIP_CALL_STATUS_ACTIVE = 'active';

export const DEFAULT_SCREENING_INSTRUCTIONS =
  "Call state: automated call screening. Answer the screening assistant's latest " +
  'prompt briefly. Use what you know about who you are and why you are calling. ' +
  'Then wait for its next prompt.';
export const DEFAULT_VOICEMAIL_INSTRUCTIONS =
  'Call state: voicemail. Deliver one concise, self-contained message. ' +
  'State who you are, why you are calling, and the next step for the recipient.';
export const DEFAULT_IVR_INSTRUCTIONS =
  "Call state: an automated phone menu. Use the participant's actual prompt and " +
  'the purpose of this call to choose the next step. Use send_dtmf_events for an ' +
  'explicit keypad choice, or give a short spoken answer when requested. ' +
  'Do not invent a menu option. After the action, wait for the next prompt.';
export const DEFAULT_HUMAN_INSTRUCTIONS =
  'Call state: a human has answered. The latest participant turn is from ' +
  'the human, not the automated system. Earlier automated prompts no longer ' +
  "apply. Respond to the human's latest message and continue the call normally. " +
  'Do not resume a response to an earlier automated prompt.';

const DEFAULT_LLM_MODEL = 'google/gemma-4-31b-it';
const DEFAULT_STT_MODEL = 'cartesia/ink-whisper';

export interface AMDOptions {
  /**
   * Classification model, and menu model when it is an LLM. When omitted, use
   * `google/gemma-4-31b-it` if LiveKit Cloud credentials are available; otherwise use the
   * current Agent's LLM. Pass `null` to always use the current Agent's LLM, for example
   * to keep AMD within the quota of the session's models. A string selects a LiveKit
   * Inference model. AMD logs the selected models when it starts. A `DecisionModel` that
   * supports choice decisions classifies, but AMD then skips menu extraction. Calls use
   * `session.connOptions.llmConnOptions`. Supplied models stay open when AMD completes.
   */
  llm?: LLM | DecisionModel | string | null;
  /**
   * Optional streaming STT model for AMD. When omitted, use `cartesia/ink-whisper` if
   * LiveKit Cloud credentials are available; otherwise use only the session transcript.
   * Pass `null` to always use only the session transcript, with no extra STT usage. With
   * session STT configured, the classifier sees both transcripts of each turn. A string
   * selects a LiveKit Inference model.
   */
  stt?: STT | string | null;
  /**
   * Select the participant before placing an outbound call. When omitted, AMD listens to
   * the participant that room I/O links.
   */
  participantIdentity?: string;
  /**
   * Discard pre-answer audio from AMD and AgentSession when `true`. When `false`, listen
   * to subscribed SIP early media. Defaults to `true`.
   */
  waitUntilAnswered?: boolean;
  /**
   * When `true` (the default), AMD holds each reply until its turn has a prediction, then
   * allows, denies, or directs it. When `false`, AMD only listens and classifies. The agent
   * replies as it does without AMD, before the prediction arrives. AMD completes at the
   * first human or machine prediction. Then you interrupt the agent, hang up, or continue.
   *
   * When the session detects the turns, AMD takes its turns and transcripts as it does with
   * the gate, but the session keeps its `minWords` filter, and AMD gets no turn that the
   * filter drops. With a realtime model that detects turns itself, AMD classifies each final
   * transcript when it arrives: the AMD STT's, or the session's when AMD has no STT. A final
   * can hold only a part of what the participant says, and each `uncertain` prediction for a
   * final counts toward `maxUncertainTurns`.
   *
   * Ungated AMD ignores the stage instructions, `humanInstructions`, and
   * `machineSilenceThreshold`. `say()`, `generateReply()`, and agent handoffs stay available.
   */
  gateReplies?: boolean;
  /**
   * Instructions for each screening turn. `null` completes AMD when the call enters
   * screening, without a reply.
   */
  screeningInstructions?: string | null;
  /**
   * Instructions for one successfully played voicemail message. `null` completes AMD at
   * the first voicemail prediction, without a message.
   */
  voicemailInstructions?: string | null;
  /**
   * Instructions for each IVR turn. The SDK supplies a DTMF tool only to IVR reply
   * generations. `null` completes AMD when the call enters IVR, without a reply or menu
   * extraction.
   */
  ivrInstructions?: string | null;
  /**
   * Temporary instructions for the first human turn after a machine stage. Skipped if no
   * machine stage preceded the human. `null` keeps the Agent's own instructions.
   */
  humanInstructions?: string | null;
  /**
   * Fixed text that the agent says first, when AMD starts listening. With
   * `waitUntilAnswered`, that is after the SIP answer. Requires a TTS model. Set at most one
   * of `openingText` and `openingInstructions`. `null` (the default) lets the participant
   * speak first. The opening is skipped if the participant is already speaking, and
   * cancelled, without a retry, if the participant starts speaking before it plays. Once
   * it plays, participant speech interrupts it as usual. Do not also start speech before
   * AMD, such as a reply in `onEnter`: AMD holds that speech, and the opening waits behind
   * it. With a realtime model, a cancelled opening can stay in the model's server-side
   * history.
   */
  openingText?: string | null;
  /**
   * Instructions for a reply that the agent generates and says first, when AMD starts
   * listening. The reply cannot call tools. For a realtime model that takes no tool choice
   * for one reply, the session requests `none` for the whole realtime session while the
   * opening generates. A reply that the model starts by itself in that time cannot call
   * tools either, unless the model ignores that request. Set at most one of `openingText`
   * and `openingInstructions`. The opening follows the same rules as `openingText`.
   */
  openingInstructions?: string | null;
  /** Silent, inactive time before AMD completes outside voicemail, in ms. Defaults to 10 s. */
  idleTimeout?: number;
  /**
   * Silent, inactive time in voicemail, in ms. Starts after playback finishes, to allow a
   * delayed post-message menu to arrive. Defaults to 10 s.
   */
  voicemailIdleTimeout?: number;
  /**
   * Silent, inactive time after a `wait` prediction, in ms. Overrides the stage's idle
   * timeout until the next prediction. Zero completes as soon as AMD is idle.
   * Active endpointing and collection of a late AMD final delay the timer.
   * Disabled by default.
   */
  waitTimeout?: number | null;
  /**
   * Hard limit from the start of listening, in ms. Defaults to 60 s. Lower it when AMD
   * only needs to distinguish a person from a machine; raise it for screeners, IVR menus,
   * or hold queues.
   */
  timeout?: number;
  /** Prediction deadline per committed turn, in ms. Late results are ignored. Defaults to 2 s. */
  inferenceTimeout?: number;
  /**
   * Continuous participant silence before a machine reply plays, in ms. Includes silence
   * before and during classification. Pipeline reply generation starts before the silence
   * ends; realtime generation starts after it. Predictions update the category immediately. Replies outside a machine stage do not
   * wait. Set to zero to disable the extra silence wait. Defaults to 1.5 s.
   */
  machineSilenceThreshold?: number;
  /**
   * Consecutive uncertain predictions before completion with the current stage. A wait
   * prediction resets the count. Defaults to 3.
   */
  maxUncertainTurns?: number;
  /** Prediction timeouts before completion. A valid prediction resets the count. Defaults to 3. */
  maxInferenceTimeouts?: number;
}

interface ResolvedOptions {
  idleTimeout: number;
  voicemailIdleTimeout: number;
  waitTimeout: number | null;
  timeout: number;
  inferenceTimeout: number;
  machineSilenceThreshold: number;
  maxUncertainTurns: number;
  maxInferenceTimeouts: number;
}

interface ReplyDecision {
  allow: boolean;
  instructionsFor?: AMDCategory;
  trackVoicemail?: boolean;
}

/** Resources and saved settings from `start()` until completion. */
interface AMDResources {
  agent: Agent;
  llm: LLM | DecisionModel;
  completion: Future<AMDCompletedEvent>;
  stt: AMDTranscriber;
  sessionAllowInterruptions: boolean;
  agentAllowInterruptions: boolean | undefined;
}

class AMDTurnHooks implements TurnHooks {
  replyInstructions: string | undefined = undefined;
  private trackVoicemail = false;
  private replyWords = false;

  constructor(
    private readonly amd: AMD,
    readonly gatesReplies: boolean,
    private readonly turnId: number | undefined = undefined,
  ) {}

  onUserTurnCommitted(transcript: string, endOfTurnDelay: number | undefined): TurnHooks {
    return this.amd._onUserTurnCommitted(transcript, endOfTurnDelay);
  }

  onUserTurnCompleted(): void {
    this.amd._updateIdle();
  }

  onReplyGeneration(tools: ToolContext): ToolContext {
    return this.amd._onReplyGeneration(tools);
  }

  async shouldReply(chatCtx: ChatContext): Promise<boolean> {
    if (!this.gatesReplies) {
      return true;
    }
    // decide now: a later turn's prediction can arrive while the reply plays
    this.replyWords = this.amd._showsAgentWords;
    if (this.turnId === undefined) {
      return !this.amd._forbidsReply && !this.amd._shouldWait;
    }
    const decision = await this.amd._shouldReply(this.turnId, chatCtx);
    this.trackVoicemail = decision.trackVoicemail ?? false;
    this.replyWords = this.amd._showsAgentWords;
    if (decision.instructionsFor !== undefined) {
      this.replyInstructions = this.amd._getInstructions(decision.instructionsFor);
    }
    return decision.allow;
  }

  onAgentTurnCommitted(handle: SpeechHandle): void {
    if (this.amd._replyWords.has(handle)) {
      this.amd._replyWords.set(handle, this.replyWords);
    }
    if (this.turnId !== undefined && this.turnId === this.amd._heldTurnId) {
      this.amd._heldReply = handle;
    }
    if (this.trackVoicemail) {
      this.amd._trackVoicemail(this.turnId!, handle);
    }
  }
}

/**
 * Multi-turn answering-machine detection.
 *
 * Start an AgentSession before starting AMD. Start AMD before creating a SIP
 * participant. `execute()` waits for completion, not the first machine prediction,
 * unless that stage's instructions are `null`.
 * The SDK owns classification and stage control. Models can use any provider.
 *
 * AMD uses the customer's current Agent. Realtime models require client-side
 * turn detection, session or AMD STT, and per-response tool
 * control. Agent handoffs during AMD are not supported. Normal hooks, interruptions,
 * playback, and StopResponse stay in AgentSession. Menu events are informational
 * and never execute actions.
 * AMD enables interruptions on the session and current Agent, then restores
 * their settings when detection finishes. Direct speech generation during AMD
 * is not supported. To let the agent speak first, set `openingText` or
 * `openingInstructions`.
 *
 * Ungated AMD (`gateReplies: false`) only listens and classifies. It does not hold,
 * cancel, or change replies. The realtime-model, handoff, and direct-speech limits do
 * not apply to it. Use it when the application ends calls with machines itself: the agent
 * can reply before the prediction, and a machine result cancels no speech.
 *
 * @example
 * ```ts
 * const amd = new voice.AMD(session);
 * await amd.start();
 * try {
 *   const result = await amd.execute();
 * } finally {
 *   await amd.aclose();
 * }
 * ```
 */
export class AMD extends (EventEmitter as new () => TypedEmitter<AMDCallbacks>) {
  private readonly session: AgentSession;
  private readonly turnHooks: AMDTurnHooks;
  private readonly ownsLlm: boolean;
  private readonly llmModel: string | undefined;
  private llm: LLM | DecisionModel | undefined;
  private readonly ownsStt: boolean;
  private readonly sttModel: string | undefined;
  private stt: STT | undefined;
  private readonly modelSources: readonly [llm: string, stt: string];
  private participantIdentity: string | undefined;
  private readonly waitUntilAnswered: boolean;
  private readonly gateReplies: boolean;
  private readonly instructions: ReadonlyMap<AMDCategory, string | null>;
  private readonly openingText: string | null;
  private readonly openingInstructions: string | null;
  private opening: SpeechHandle | undefined;
  private openingPlayed = false;
  private startingOpening = false;
  private readonly options: ResolvedOptions;
  private uncertainTurns = 0;
  private inferenceTimeouts = 0;

  private hardDeadline: number | undefined;
  private inferenceDeadline: number | undefined;
  private idleDeadline: number | undefined;
  private _lifecycle = AMDLifecycle.INITIALIZED;
  private completionReason = AMDReason.CANCELLED;
  private previousStage: AMDCategory | undefined;
  private hadMachineStage = false;
  /** a likely human prediction, counted as uncertain */
  private likelyHuman = false;
  /** @internal */
  _state = AMDCategory.UNCERTAIN;
  /** latest prediction, may be wait */
  private category = AMDCategory.UNCERTAIN;
  /** @internal */
  _shouldWait = false;
  private chatCtx = new AMDChatContext();
  private turns = new Map<number, Turn>();
  /** @internal */
  _turnId = 0;
  private startedAt: number | undefined;
  private speechStartedAt: number | undefined;
  private speechEndedAt: number | undefined;
  private speechDuration = 0;
  private speechSinceCommit = false;
  private pendingTurn: Turn | undefined;
  private awaitingAmdFinal = false;
  private latest: AMDPredictionEvent | null = null;
  private run: AMDResources | undefined;
  private speeches = new Set<SpeechHandle>();
  /** @internal Whether each speech's reply shows its words in the classifier history. */
  _replyWords = new Map<SpeechHandle, boolean>();
  private itemCallbacks = new Map<SpeechHandle, (item: ChatItem) => void>();
  /** @internal */
  _heldTurnId: number | undefined;
  /** @internal */
  _heldReply: SpeechHandle | undefined;

  private readonly sessionId = randomUUID().replace(/-/g, '');
  private readonly controlPrefix = `amd_${randomUUID().replace(/-/g, '')}_`;

  private voicemailTurnId: number | undefined;
  private voicemailMessagePlayed = false;
  private voicemailHandle: SpeechHandle | undefined;
  private voicemailAudioStart = 0;

  private predictionChanged = new Event();
  private classifierTask: Task<void> | undefined;
  private menuTask: Task<void> | undefined;
  private finishTask: Promise<void> | undefined;
  private tasks = new Set<Task<void>>();
  private unsubscribers: Array<() => void> = [];
  /** Detached after cleanup, when no model call can still report an error. */
  private errorUnsubscribers: Array<() => void> = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private logger = log();
  private dtmfTool: ToolContextEntry | undefined;

  constructor(session: AgentSession, options: AMDOptions = {}) {
    super();
    const {
      participantIdentity,
      waitUntilAnswered = true,
      gateReplies = true,
      screeningInstructions = DEFAULT_SCREENING_INSTRUCTIONS,
      voicemailInstructions = DEFAULT_VOICEMAIL_INSTRUCTIONS,
      ivrInstructions = DEFAULT_IVR_INSTRUCTIONS,
      humanInstructions = DEFAULT_HUMAN_INSTRUCTIONS,
      openingText = null,
      openingInstructions = null,
      idleTimeout = 10_000,
      voicemailIdleTimeout = 10_000,
      waitTimeout = null,
      timeout = 60_000,
      inferenceTimeout = 2_000,
      machineSilenceThreshold = MACHINE_SILENCE_THRESHOLD,
      maxUncertainTurns = 3,
      maxInferenceTimeouts = DEFAULT_MAX_INFERENCE_TIMEOUTS,
    } = options;
    let { llm, stt } = options;
    let llmSource = llm === null ? 'session' : 'custom';
    let sttSource = stt === null ? 'session' : 'custom';

    if (
      Math.min(idleTimeout, voicemailIdleTimeout, timeout, inferenceTimeout) <= 0 ||
      maxUncertainTurns < 1
    ) {
      throw new Error('amd timeouts and maxUncertainTurns must be positive');
    }
    if (waitTimeout !== null && waitTimeout < 0) {
      throw new Error('waitTimeout must be non-negative');
    }
    if (maxInferenceTimeouts < 1) {
      throw new Error('maxInferenceTimeouts must be positive');
    }
    if (machineSilenceThreshold < 0) {
      throw new Error('machineSilenceThreshold must be non-negative');
    }
    if (openingText !== null && openingInstructions !== null) {
      throw new Error('set either openingText or openingInstructions, not both');
    }
    if (openingText !== null && !openingText.trim()) {
      throw new Error('openingText must not be empty');
    }
    if (openingInstructions !== null && !openingInstructions.trim()) {
      throw new Error('openingInstructions must not be empty');
    }
    if (llm === undefined || stt === undefined) {
      const apiKey = process.env.LIVEKIT_INFERENCE_API_KEY || process.env.LIVEKIT_API_KEY;
      const apiSecret = process.env.LIVEKIT_INFERENCE_API_SECRET || process.env.LIVEKIT_API_SECRET;
      let autoSelect = false;
      try {
        autoSelect =
          isCloud(new URL(process.env.LIVEKIT_URL ?? '')) &&
          ((Boolean(apiKey) && Boolean(apiSecret)) || inferenceTokenMode());
      } catch {
        // an invalid URL is not LiveKit Cloud
      }
      if (llm === undefined) {
        llm = autoSelect ? DEFAULT_LLM_MODEL : null;
        llmSource = autoSelect ? 'default' : 'session';
      }
      if (stt === undefined) {
        stt = autoSelect ? DEFAULT_STT_MODEL : null;
        sttSource = autoSelect ? 'default' : 'session';
      }
    }

    this.session = session;
    this.turnHooks = new AMDTurnHooks(this, gateReplies);
    this.ownsLlm = typeof llm === 'string';
    this.llmModel = typeof llm === 'string' ? llm : undefined;
    this.llm = typeof llm === 'string' ? undefined : llm ?? undefined;
    this.ownsStt = typeof stt === 'string';
    this.sttModel = typeof stt === 'string' ? stt : undefined;
    this.stt = typeof stt === 'string' ? undefined : stt ?? undefined;
    this.modelSources = [llmSource, sttSource];
    if (this.stt !== undefined && !this.stt.capabilities.streaming) {
      throw new Error('amd requires a streaming STT');
    }
    this.participantIdentity = participantIdentity;
    this.waitUntilAnswered = waitUntilAnswered;
    this.gateReplies = gateReplies;
    const instructions = new Map<AMDCategory, string | null>([
      [AMDCategory.MACHINE_SCREENING, screeningInstructions],
      [AMDCategory.MACHINE_VM, voicemailInstructions],
      [AMDCategory.MACHINE_IVR, ivrInstructions],
      [AMDCategory.HUMAN, humanInstructions],
    ]);
    this.instructions = gateReplies
      ? instructions
      : new Map([...instructions.keys()].map((category) => [category, null]));
    this.openingText = openingText;
    this.openingInstructions = openingInstructions;
    this.options = {
      idleTimeout,
      voicemailIdleTimeout,
      waitTimeout,
      timeout,
      inferenceTimeout,
      machineSilenceThreshold,
      maxUncertainTurns,
      maxInferenceTimeouts,
    };
  }

  private get resources(): AMDResources {
    if (this.run === undefined) {
      throw new Error('start AMD before use');
    }
    return this.run;
  }

  /** Current lifecycle state of this AMD run. */
  get lifecycle(): AMDLifecycle {
    return this._lifecycle;
  }

  /** Whether the current Agent's realtime model detects turns. */
  private get serverTurnDetection(): boolean {
    return this.session._activity?._rtTurnDetectionEnabled ?? false;
  }

  /** @internal */
  get _blocksSessionAudio(): boolean {
    return this.lifecycle !== AMDLifecycle.ACTIVE && this.lifecycle !== AMDLifecycle.FINISHED;
  }

  /**
   * Install AMD on the session. Mirrors Python's `async with AMD(session)` entry: call
   * {@link AMD.aclose} when done, for example in a `finally` block.
   */
  async start(): Promise<this> {
    // Imported lazily, like Python, to keep the beta tools out of the voice import graph.
    // Import first, so the checks below and the installation run without a yield.
    this.dtmfTool ??= (await import('../../beta/tools/send_dtmf.js')).sendDtmfEvents;
    // lazy as well: agent.js imports the session, which imports AMD
    const { AgentTask } = await import('../agent.js');
    const session = this.session;
    const activity = session._activity;
    if (activity === undefined) {
      throw new Error('start AgentSession before entering AMD');
    }
    if (session._closing) {
      throw new Error('AgentSession is closing');
    }
    if (activity._newTurnsBlocked || session._nextActivity !== undefined) {
      throw new Error('wait for the agent handoff to finish before entering AMD');
    }
    if (activity.agent instanceof AgentTask && this.gateReplies) {
      throw new Error('finish the AgentTask before entering AMD');
    }
    const sessionStt = activity.stt !== undefined;
    const amdStt = this.stt !== undefined || this.sttModel !== undefined;
    const serverTurnDetection = activity._rtTurnDetectionEnabled;
    if (activity.llm instanceof RealtimeModel) {
      const capabilities = activity.llm.capabilities;
      if (this.gateReplies) {
        if (serverTurnDetection) {
          throw new Error(
            'amd requires client-side turn detection with realtime models; ' +
              'set gateReplies=false to only detect',
          );
        }
        if (capabilities.autoToolReplyGeneration || !capabilities.perResponseToolChoice) {
          throw new Error(
            'amd requires a realtime model with per-response tools and ' +
              'client-controlled tool replies; set gateReplies=false to only detect',
          );
        }
      }
      if (!serverTurnDetection && !sessionStt && !amdStt) {
        throw new Error('amd requires session STT or AMD STT with realtime models');
      }
      if (serverTurnDetection && !amdStt) {
        if (!sessionStt && !capabilities.userTranscription) {
          throw new Error(
            'amd requires session STT, AMD STT, or user transcription with ' +
              'server-side turn detection',
          );
        }
        if (capabilities.userTranscription) {
          this.logger.warn(
            { hint: 'configure a dedicated STT for faster answering machine detection' },
            'AMD waits for the realtime model transcript, which arrives late',
          );
        }
      }
    }
    if (session.amd) {
      throw new Error('amd is already active');
    }

    let model = this.llm ?? activity.llm;
    if (this.llmModel === undefined && !(model instanceof LLM || model instanceof DecisionModel)) {
      throw new Error('amd requires an LLM or a decision model for classification');
    }
    if (model instanceof DecisionModel) {
      if (!model.capabilities.decisionKinds.includes('choice')) {
        throw new Error('amd requires a decision model that supports choice decisions');
      }
      if (!(model.capabilities.inputModalities ?? ['text']).includes('text')) {
        throw new Error('amd requires a decision model that takes text input');
      }
    }
    // unlike Python, JS realtime models cannot say() without a TTS model
    if (this.openingText !== null && activity.tts === undefined) {
      throw new Error('amd openingText requires a TTS model');
    }
    if (this.openingInstructions !== null && activity.llm === undefined) {
      throw new Error('amd openingInstructions requires an LLM on the session');
    }

    if (this.lifecycle !== AMDLifecycle.INITIALIZED) {
      throw new Error('use a new AMD instance for each run');
    }

    try {
      if (this.llmModel !== undefined) {
        this.llm = inference.LLM.fromModelString(this.llmModel);
      }
      if (this.sttModel !== undefined) {
        this.stt = inference.STT.fromModelString(this.sttModel);
      }
      if (this.stt !== undefined && !this.stt.capabilities.streaming) {
        throw new Error('amd requires a streaming STT');
      }
      model = this.llm ?? activity.llm;
      if (!(model instanceof LLM || model instanceof DecisionModel)) {
        throw new Error('amd requires an LLM or a decision model for classification');
      }
      this.run = {
        agent: activity.agent,
        llm: model,
        completion: new Future<AMDCompletedEvent>(),
        stt: new AMDTranscriber(this.stt, session.connOptions.sttConnOptions, {
          sessionStt: sessionStt && !serverTurnDetection,
        }),
        sessionAllowInterruptions: session.sessionOptions.turnHandling.interruption.enabled,
        agentAllowInterruptions: activity.agent._interruptionEnabled,
      };
      // Model errors reach AMD as exceptions. Python emitters drop unhandled "error"
      // events, but Node throws without a listener, which would stop LLM retries.
      const ignoreError = () => {};
      const llm = model;
      // a decision model reports errors only by throwing
      if (llm instanceof LLM) {
        llm.on('error', ignoreError);
        this.errorUnsubscribers.push(() => llm.off('error', ignoreError));
      }
      const stt = this.stt;
      if (stt !== undefined) {
        stt.on('error', ignoreError);
        this.errorUnsubscribers.push(() => stt.off('error', ignoreError));
      }
    } catch (error) {
      this._lifecycle = AMDLifecycle.FINISHED;
      await this.closeResources();
      throw error;
    }

    const [llmSource, sttSource] = this.modelSources;
    this.logger.info(
      {
        llm: `${model.provider}/${model.model}`,
        llmSource,
        stt: this.stt ? `${this.stt.provider}/${this.stt.model}` : 'session transcript only',
        sttSource,
      },
      'amd models selected; pass llm or stt to AMD to override',
    );

    this._lifecycle = AMDLifecycle.PENDING;
    try {
      this.startedAt = Date.now();
      session._setAmd(this);
      session._turnHooks = this.turnHooks;
      if (this.gateReplies) {
        session.sessionOptions.turnHandling.interruption.enabled = true;
        activity.agent._setInterruptionEnabled(true);
        activity.pauseReplyAuthorization();
      }

      const subscribe = <K extends AgentSessionEventTypes>(
        event: K,
        handler: AgentSessionCallbacks[K],
      ): void => {
        this.unsubscribers.push(() => session.off(event, handler));
        session.on(event, handler);
      };
      subscribe(AgentSessionEventTypes.UserStateChanged, this.onUserStateChanged);
      subscribe(AgentSessionEventTypes.UserInputTranscribed, this.onUserInputTranscribed);
      subscribe(AgentSessionEventTypes.FunctionToolsExecuted, this.onFunctionToolsExecuted);
      subscribe(AgentSessionEventTypes.SpeechCreated, this.onSpeechCreated);
      subscribe(AgentSessionEventTypes.AgentStateChanged, this.onAgentStateChanged);
      subscribe(AgentSessionEventTypes.AgentFalseInterruption, this.onFalseInterruption);
      this.resources.stt.on('user_input_transcribed', this.onAmdUserInputTranscribed);
      this.unsubscribers.push(() =>
        this.resources.stt.off('user_input_transcribed', this.onAmdUserInputTranscribed),
      );
      const roomIO = session._roomIO;
      if (roomIO) {
        const room = roomIO.rtcRoom;
        this.unsubscribers.push(() =>
          room.off(RoomEvent.ParticipantDisconnected, this.onDisconnected),
        );
        room.on(RoomEvent.ParticipantDisconnected, this.onDisconnected);
        if (this.participantIdentity !== undefined) {
          roomIO.setParticipant(this.participantIdentity);
        }
      }
      // speech queued before AMD, such as a greeting, can play during detection
      for (const speech of [activity.currentSpeech, ...activity._queuedSpeeches]) {
        if (speech !== undefined) {
          this.watchReply(speech);
        }
      }
      this.spawn((signal) => this.setupListening(signal), 'AMD.setupListening');
    } catch (error) {
      await this.aclose();
      throw error;
    }
    return this;
  }

  async aclose(): Promise<void> {
    if (this.lifecycle === AMDLifecycle.INITIALIZED) {
      return;
    }
    this.finish(AMDReason.CANCELLED);
    if (this.finishTask !== undefined) {
      await this.finishTask;
    }
  }

  /** Wait for detection to complete. */
  async execute(): Promise<AMDCompletedEvent> {
    return this.resources.completion.await;
  }

  /** @internal */
  pushAudio(frame: AudioFrame): void {
    if (this.lifecycle === AMDLifecycle.ACTIVE) {
      this.resources.stt.pushAudio(frame);
    }
  }

  private async setupListening(signal: AbortSignal): Promise<void> {
    const startListening = (): void => {
      if (this.lifecycle !== AMDLifecycle.PENDING) {
        return;
      }
      this.hardDeadline = performance.now() + this.options.timeout;
      this._lifecycle = AMDLifecycle.ACTIVE;
      if (this.session.userState === 'speaking') {
        this.speechStartedAt = performance.now();
        this.speechSinceCommit = true;
      }
      this._updateIdle();
      this.logger.info({ sessionId: this.sessionId }, 'amd started listening');
      this.startOpening();
    };

    const roomIO = this.session._roomIO;
    if (!roomIO) {
      startListening();
      return;
    }
    const room = roomIO.rtcRoom;
    // a timeout or setup cancellation stops the participant waits
    const waitController = new AbortController();
    const onAbort = () => waitController.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    // Python's participant waits fail when the room disconnects; the JS helpers keep waiting
    room.on(RoomEvent.Disconnected, onAbort);
    let timedOut = false;
    const publicationTimeout = setTimeout(() => {
      timedOut = true;
      waitController.abort();
    }, TRACK_PUBLICATION_TIMEOUT);
    try {
      let publication;
      try {
        let identity = this.participantIdentity;
        if (identity === undefined) {
          // the participant AgentSession hears, not any other audio publisher
          const linked = await waitUntilAborted(
            roomIO._waitForLinkedParticipant(),
            waitController.signal,
          );
          if (linked.isAborted) {
            throw new Error('no participant linked');
          }
          identity = linked.result.identity;
        }
        publication = await waitForTrackPublication({
          room,
          identity,
          kind: TrackKind.KIND_AUDIO,
          waitForSubscription: true,
          signal: waitController.signal,
        });
      } finally {
        clearTimeout(publicationTimeout);
      }
      const publisher = [...room.remoteParticipants.values()].find(
        (p) => publication.sid !== undefined && p.trackPublications.has(publication.sid),
      );
      if (publisher === undefined) {
        this.finish(AMDReason.PARTICIPANT_MISSING);
        return;
      }
      this.participantIdentity = publisher.identity;
      if (this.waitUntilAnswered && publisher.kind === ParticipantKind.SIP) {
        await waitForParticipantAttribute({
          room,
          identity: publisher.identity,
          attribute: SIP_CALL_STATUS_ATTR,
          value: SIP_CALL_STATUS_ACTIVE,
          signal: waitController.signal,
        });
      }
      if (this.lifecycle !== AMDLifecycle.FINISHED) {
        startListening();
      }
    } catch (error) {
      if (signal.aborted && !timedOut) {
        return;
      }
      if (!(error instanceof Error) || error.constructor !== Error) {
        // The participant waits fail with a plain Error, like Python's RuntimeError. Anything
        // else is a bug: the failed task ends the run with internal_error.
        throw error;
      }
      let reason = AMDReason.PARTICIPANT_MISSING;
      if (!room.isConnected) {
        reason = AMDReason.PARTICIPANT_DISCONNECTED;
      }
      this.finish(reason);
    } finally {
      signal.removeEventListener('abort', onAbort);
      room.off(RoomEvent.Disconnected, onAbort);
    }
  }

  // region: hooks

  private onDisconnected = (participant: RemoteParticipant): void => {
    if (participant.identity === this.participantIdentity) {
      this.finish(AMDReason.PARTICIPANT_DISCONNECTED);
    }
  };

  private onFunctionToolsExecuted = (event: FunctionToolsExecutedEvent): void => {
    if (this.lifecycle !== AMDLifecycle.PENDING && this.lifecycle !== AMDLifecycle.ACTIVE) {
      return;
    }
    if (event.hasAgentHandoff && this.gateReplies) {
      event.cancelAgentHandoff();
      this.logger.warn('agent handoff cancelled while AMD is running');
    }
    for (const [call, output] of zipFunctionCallsAndOutputs(event)) {
      if (call.createdAt >= this.startedAt!) {
        this.chatCtx.addToolResult(call, output);
      }
    }
  };

  private onSpeechItemAdded(handle: SpeechHandle, item: ChatItem): void {
    if (this.lifecycle !== AMDLifecycle.PENDING && this.lifecycle !== AMDLifecycle.ACTIVE) {
      return;
    }
    if (
      item instanceof ChatMessage &&
      item.role === 'assistant' &&
      item.textContent &&
      item.createdAt >= this.startedAt!
    ) {
      const words = this._replyWords.get(handle) ?? false;
      this.chatCtx.addAgentReply(item.createdAt, item.textContent, { words });
    }
  }

  /**
   * @internal
   * Whether the next turn may answer the agent's words: after a likely human turn, or
   * after an uncertain turn in a menu or screener.
   */
  get _showsAgentWords(): boolean {
    return (
      this.likelyHuman ||
      (fsm.LIKELY_HUMAN_STAGES.has(this._state) && this.category === AMDCategory.UNCERTAIN)
    );
  }

  private onUserStateChanged = (event: UserStateChangedEvent): void => {
    if (this.lifecycle !== AMDLifecycle.ACTIVE) {
      return;
    }
    const now = performance.now();
    // Anchor the Unix speech boundary to the monotonic clock, preserving delayed edges.
    const delay =
      event.speechTimestamp !== undefined ? Math.max(0, Date.now() - event.speechTimestamp) : 0;
    if (event.newState === 'speaking') {
      this.speechStartedAt = now - delay;
      this.speechEndedAt = undefined;
      this.speechSinceCommit = true;
      if (this.opening !== undefined && !this.openingPlayed) {
        // the participant spoke first: their turn gets a normal reply instead
        this.opening._cancel();
        this.opening = undefined;
      }
    } else if (event.oldState === 'speaking') {
      if (this.speechStartedAt !== undefined) {
        this.speechDuration += Math.max(0, now - delay - this.speechStartedAt);
      }
      this.speechStartedAt = undefined;
      this.speechEndedAt = now - delay;
    }
    this.predictionChanged.set();
    this._updateIdle();
  };

  private onUserInputTranscribed = (event: UserInputTranscribedEvent): void => {
    if (event.isFinal) {
      this.onFinalTranscript(event.transcript, 'session');
    }
  };

  private onAmdUserInputTranscribed = (event: UserInputTranscribedEvent): void => {
    this.onFinalTranscript(event.transcript, 'amd');
  };

  private onFinalTranscript(transcript: string, source: AMDTranscriptSource): void {
    if (this.lifecycle !== AMDLifecycle.ACTIVE) {
      return;
    }
    const transcriber = this.resources.stt;
    if (source === 'session') {
      if (this.serverTurnDetection && transcriber.amdSttActive) {
        return;
      }
      transcriber.pushTranscript(transcript);
    }
    if (this.serverTurnDetection && transcript.trim() && !this.checkHardTimeout()) {
      // Server-side turn detection sends no EOT to AMD, so each final is one turn.
      this.commitTurn('', undefined);
    }
  }

  /** @internal */
  _onUserTurnCommitted(transcript: string, endOfTurnDelay: number | undefined): TurnHooks {
    if (!this.gateReplies) {
      if (
        this.lifecycle === AMDLifecycle.ACTIVE &&
        !this.serverTurnDetection &&
        !this.checkHardTimeout()
      ) {
        this.commitTurn(transcript, endOfTurnDelay);
      }
      return this.turnHooks;
    }
    if (this.lifecycle !== AMDLifecycle.ACTIVE || this.checkHardTimeout()) {
      return this.turnHooks;
    }
    const activity = this.session._activity;
    activity?.pauseReplyAuthorization();
    this._heldReply?._cancel();
    this._heldTurnId = undefined;
    this._heldReply = undefined;
    const turn = this.commitTurn(transcript, endOfTurnDelay);
    return new AMDTurnHooks(this, this.gateReplies, turn.turnId);
  }

  private commitTurn(transcript: string, endOfTurnDelay: number | undefined): Turn {
    const turnTranscript = this.resources.stt.endTurn(transcript, {
      lateWait: LATE_AMD_FINAL_WAIT,
    });
    const lateFinal = this.resources.stt.lateFinal;
    const now = performance.now();
    const speaking = this.session.userState === 'speaking';
    if (!speaking && !this.speechSinceCommit) {
      // No speech edge since the last commit: use the EOT silence estimate.
      this.speechEndedAt = now - Math.max(0, endOfTurnDelay ?? 0);
    }
    let duration = this.speechDuration;
    this.speechDuration = 0;
    if (speaking && this.speechStartedAt !== undefined) {
      duration += Math.max(0, now - this.speechStartedAt);
      this.speechStartedAt = now;
    }
    this.speechSinceCommit = false;
    this._turnId += 1;
    const turn: Turn = {
      turnId: this._turnId,
      committedAt: now,
      transcript: turnTranscript,
      speechDuration: duration,
      prediction: null,
      inferenceDuration: null,
    };
    this.turns.set(turn.turnId, turn);
    this.voicemailTurnId = undefined;
    this.awaitingAmdFinal = lateFinal !== undefined && !turnTranscript.transcript;
    if (turnTranscript.transcript) {
      this.startClassification(turn, lateFinal);
      this.addRealtimeTranscript(turn);
    } else if (lateFinal !== undefined) {
      // no text yet, without session STT: classify once the AMD final arrives
      this.spawn(
        (signal) => this.classifyWhenHeard(turn, lateFinal, signal),
        'AMD.classifyWhenHeard',
      );
    } else if (this.pendingTurn === undefined) {
      this.recordPrediction(turn, AMDReason.REUSED);
    }
    this.predictionChanged.set();
    this._updateIdle();
    return turn;
  }

  private startClassification(turn: Turn, lateFinal?: LateAMDFinal): void {
    this.chatCtx.addTranscript(turn);
    this.cancelClassification();
    this.pendingTurn = turn;
    this.inferenceDeadline = performance.now() + this.options.inferenceTimeout;
    const request = this.chatCtx.createRequest(turn, {
      stage: this._state,
      recommended: fsm.recommendedNext(this._state),
      previousPrediction: this.latest,
      likelyHuman: this.likelyHuman,
    });
    if (this.menuTask !== undefined) {
      this.menuTask.cancel();
      this.menuTask = undefined;
    }
    this.classifierTask = this.spawn(
      (signal) => this.classify(turn, request, lateFinal, signal),
      'AMD.classify',
    );
  }

  private async classifyWhenHeard(
    turn: Turn,
    lateFinal: LateAMDFinal,
    signal: AbortSignal,
  ): Promise<void> {
    const late = await lateFinal.wait(signal);
    if (signal.aborted || this.lifecycle !== AMDLifecycle.ACTIVE) {
      return;
    }
    if (turn.turnId !== this._turnId) {
      // A newer turn owns classification and replies. Late text still belongs in history,
      // but this older turn must not cancel or decide the newer request.
      if (late !== undefined) {
        turn.transcript = new AMDTranscript(turn.transcript.session, late);
        this.chatCtx.addTranscript(turn);
        this.addRealtimeTranscript(turn);
      }
      return;
    }
    this.awaitingAmdFinal = false;
    if (late !== undefined) {
      turn.transcript = new AMDTranscript(turn.transcript.session, late);
      if (turn.prediction === null) {
        this.startClassification(turn);
      } else {
        // a pending result was reused for this turn; a prediction is never revised,
        // so the next turn's request covers this text
        this.chatCtx.addTranscript(turn);
      }
      this.addRealtimeTranscript(turn);
    } else if (turn.prediction === null && this.pendingTurn === undefined) {
      this.recordPrediction(turn, AMDReason.REUSED);
    }
    this.predictionChanged.set();
    this._updateIdle();
  }

  /** A realtime model without user transcription gets the user turn from AMD. */
  private addRealtimeTranscript(turn: Turn): void {
    const activity = this.session._activity;
    if (
      activity !== undefined &&
      this.gateReplies &&
      activity.llm instanceof RealtimeModel &&
      !activity.llm.capabilities.userTranscription &&
      activity.stt === undefined &&
      turn.transcript.transcript
    ) {
      const message = ChatMessage.create({
        role: 'user',
        content: [turn.transcript.transcript],
        transcriptConfidence: 0,
      });
      activity.agent._chatCtx.insert(message);
      this.session._conversationItemAdded(message);
    }
  }

  private onAgentStateChanged = (event: AgentStateChangedEvent): void => {
    if (
      event.newState === 'speaking' &&
      this.opening !== undefined &&
      this.session._activity?.currentSpeech === this.opening
    ) {
      // from here on, participant speech interrupts the opening as usual
      this.openingPlayed = true;
    }
    this._updateIdle();
  };

  private onFalseInterruption = (_event: AgentFalseInterruptionEvent): void => {
    // AgentSession clears its pause state after it emits this event.
    queueMicrotask(() => this._updateIdle());
  };

  // endregion

  // region: classification and extraction

  private cancelClassification(): void {
    const task = this.classifierTask;
    this.classifierTask = undefined;
    this.pendingTurn = undefined;
    this.inferenceDeadline = undefined;
    if (task !== undefined && task !== Task.current() && !task.done) {
      task.cancel();
    }
  }

  private recordPrediction(
    turn: Turn,
    reason: AMDReason,
    {
      effects = [],
      stateChanged = false,
    }: {
      effects?: readonly fsm.Effect[];
      stateChanged?: boolean;
    } = {},
  ): void {
    const event = createAMDPredictionEvent({
      turnId: turn.turnId,
      category: this.category,
      stage: this._state,
      reason,
      transcript: turn.transcript.transcript,
      speechDuration: turn.speechDuration,
      delay: performance.now() - turn.committedAt,
      inferenceDuration: reason === AMDReason.PREDICTION ? turn.inferenceDuration : null,
    });
    turn.prediction = event;
    if (reason !== AMDReason.REUSED) {
      // reused events repeat this one, so completion keeps the classified turn
      this.latest = event;
    }
    // Empty turns committed during inference reuse its result, each with its own event.
    // A non-empty commit would have cancelled this inference already.
    const events = [event];
    for (let turnId = turn.turnId + 1; turnId <= this._turnId; turnId++) {
      const later = this.turns.get(turnId)!;
      later.prediction = {
        ...events[events.length - 1]!,
        turnId: later.turnId,
        reason: AMDReason.REUSED,
        transcript: later.transcript.transcript,
        speechDuration: later.speechDuration,
        delay: performance.now() - later.committedAt,
        inferenceDuration: null,
      };
      events.push(later.prediction);
    }

    // Execute effects before notifying listeners, which may commit the next turn.
    for (const effect of effects) {
      if (effect === fsm.Effect.COMPLETE) {
        this.finish(AMDReason.FINISHED);
      } else if (effect === fsm.Effect.EXTRACT_MENU && this.resources.llm instanceof LLM) {
        // a decision model only chooses a category; it cannot read a menu
        const transcript = turn.transcript.transcript;
        this.menuTask = this.spawn(
          (signal) => this.extractMenu(turn.turnId, transcript, signal),
          'AMD.extractMenu',
        );
      }
    }
    if (this.uncertainTurns >= this.options.maxUncertainTurns) {
      this.finish(AMDReason.MAX_UNCERTAIN_TURNS);
    }

    this.predictionChanged.set();
    this._updateIdle();

    try {
      if (stateChanged) {
        if (this.gateReplies) {
          this.session._activity?._cancelPreemptiveGeneration();
        }
      }

      for (const released of events) {
        const copy = { ...released };
        this.emitEvent('amd_prediction', copy);
        this.session._onAmdPrediction(copy);
        this.logger.info(
          {
            turnId: copy.turnId,
            category: copy.category,
            reason: copy.reason,
            sessionId: this.sessionId,
          },
          'amd prediction',
        );
      }
    } catch (error) {
      this.logger.error({ errorType: errorType(error) }, 'amd prediction handler failed');
      this.finish(AMDReason.INTERNAL_ERROR);
    }
  }

  private async classify(
    turn: Turn,
    request: AMDRequest,
    lateFinal: LateAMDFinal | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    const late = lateFinal !== undefined ? await lateFinal.wait(signal) : undefined;
    if (signal.aborted) {
      return;
    }
    if (late !== undefined) {
      turn.transcript = new AMDTranscript(turn.transcript.session, late);
      updateTranscript(this.chatCtx, turn);
      updateTranscript(request.chatCtx, turn);
    }
    const started = performance.now();
    let response: amdInference.AMDResponse | undefined;
    try {
      response = await amdInference.classify(this.resources.llm, request, {
        connOptions: this.session.connOptions.llmConnOptions,
        signal,
      });
      turn.inferenceDuration = performance.now() - started;
    } catch (error) {
      if (Task.current() !== this.classifierTask) {
        return;
      }
      if (!(error instanceof APIError || error instanceof amdInference.AMDResponseError)) {
        throw error;
      }
      this.logger.warn(
        { turnId: turn.turnId, errorType: errorType(error) },
        'amd classification failed',
      );
    }
    // Cancellation is best effort. Providers may return after timeout or supersession.
    if (Task.current() !== this.classifierTask || this.checkHardTimeout()) {
      return;
    }
    if (this.inferenceDeadline !== undefined && performance.now() >= this.inferenceDeadline) {
      this.timeoutInference();
      return;
    }
    this.cancelClassification();
    if (response === undefined) {
      this.forgetCategory();
      this.recordPrediction(turn, AMDReason.INFERENCE_ERROR);
      return;
    }

    let category = response.category;
    if (
      category === AMDCategory.HUMAN &&
      fsm.LIKELY_HUMAN_STAGES.has(this._state) &&
      !this.likelyHuman
    ) {
      this.likelyHuman = true;
      category = AMDCategory.UNCERTAIN;
    } else if (category !== AMDCategory.UNCERTAIN) {
      this.likelyHuman = false;
    }
    const result = fsm.transition(this._state, category);
    let effects = result.effects;
    if (this.returnsEarly(result.nextState)) {
      // the customer handles this stage: no reply and no menu extraction
      effects = [fsm.Effect.COMPLETE];
    }
    const stateChanged = result.nextState !== this._state;
    if (stateChanged) {
      this.previousStage = this._state;
      this.idleDeadline = undefined;
    }
    this._state = result.nextState;
    this.category = category;
    this._shouldWait = category === AMDCategory.WAIT;
    this.hadMachineStage ||= MACHINE_CATEGORIES.has(this._state);
    this.inferenceTimeouts = 0;
    this.uncertainTurns = category === AMDCategory.UNCERTAIN ? this.uncertainTurns + 1 : 0;
    this.recordPrediction(turn, AMDReason.PREDICTION, {
      effects,
      stateChanged,
    });
  }

  private async extractMenu(
    turnId: number,
    transcript: string,
    signal: AbortSignal,
  ): Promise<void> {
    const model = this.resources.llm;
    if (!(model instanceof LLM)) {
      throw new Error('amd menu extraction requires an LLM');
    }
    const started = performance.now();
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, MENU_TIMEOUT);
    let menu: amdInference.AMDIVRMenuResponse;
    try {
      menu = await amdInference.extractIvrMenu(model, transcript, {
        connOptions: this.session.connOptions.llmConnOptions,
        signal: controller.signal,
      });
    } catch (error) {
      // a cancelled task ends quietly, as Python's CancelledError does
      if (!signal.aborted) {
        this.logger.debug(
          { errorType: timedOut ? 'TimeoutError' : errorType(error) },
          'amd menu extraction failed',
        );
      }
      return;
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener('abort', onAbort);
    }
    if (
      Task.current() !== this.menuTask ||
      this.lifecycle === AMDLifecycle.FINISHED ||
      !(menu.menu || menu.options.length > 0)
    ) {
      return;
    }
    this.emitEvent('amd_menu_observed', {
      type: 'amd_menu_observed',
      sessionId: this.sessionId,
      turnId,
      menu: menu.menu,
      options: menu.options,
      extractionDuration: performance.now() - started,
    });
  }

  // endregion

  // region: reply controls and hooks

  /**
   * Wait for the turn's prediction, then add stage instructions when a reply is allowed.
   *
   * Generation starts at once. Playback waits until the machine silence hold ends.
   *
   * @internal
   */
  async _shouldReply(turnId: number, chatCtx: ChatContext): Promise<ReplyDecision> {
    if (this.turns.has(turnId)) {
      // wait for the prediction for the given turn
      while (
        turnId === this._turnId &&
        this.lifecycle !== AMDLifecycle.FINISHED &&
        this.turns.get(turnId)!.prediction === null
      ) {
        this.predictionChanged.clear();
        await this.predictionChanged.wait();
      }

      if (
        this.lifecycle !== AMDLifecycle.FINISHED &&
        this.session.currentAgent !== this.resources.agent
      ) {
        this.finish(AMDReason.AGENT_CHANGED);
        return { allow: false };
      }
    }
    if (this.lifecycle === AMDLifecycle.FINISHED && this._forbidsReply) {
      return { allow: false };
    }
    if (!this.turns.has(turnId)) {
      return { allow: true };
    }
    if (turnId !== this._turnId) {
      return { allow: false };
    }
    if (this.hardDeadline !== undefined && performance.now() >= this.hardDeadline) {
      this.finish(AMDReason.TIMEOUT);
    }
    const replyDecision = this.authorizeReply(turnId);
    if (!replyDecision.allow) {
      return replyDecision;
    }
    if (replyDecision.instructionsFor !== undefined) {
      this.addInstructions(chatCtx, replyDecision.instructionsFor, turnId);
    }
    const activity = this.session._activity;
    if (this.turns.has(turnId) && this.lifecycle === AMDLifecycle.ACTIVE && activity) {
      if (this.replyHeldAt(performance.now())) {
        this._heldTurnId = turnId;
      } else {
        activity.resumeReplyAuthorization();
      }
    }
    return replyDecision;
  }

  private authorizeReply(turnId: number): ReplyDecision {
    const category = this._state;
    if (this._shouldWait) {
      return { allow: false };
    }
    if (this.lifecycle === AMDLifecycle.FINISHED) {
      const humanAfterMachine =
        category === AMDCategory.HUMAN &&
        this.hadMachineStage &&
        this.instructions.get(AMDCategory.HUMAN) !== null;
      return {
        allow: !this._forbidsReply,
        instructionsFor: humanAfterMachine ? AMDCategory.HUMAN : undefined,
      };
    }
    if (this.turns.get(turnId)!.prediction === null) {
      return { allow: false };
    }
    if (this.likelyHuman) {
      // possibly a person: reply without the stage's instructions
      return { allow: true };
    }
    if (category === AMDCategory.MACHINE_VM) {
      if (
        this.voicemailMessagePlayed ||
        this.voicemailHandle !== undefined ||
        this.voicemailTurnId !== undefined
      ) {
        return { allow: false };
      }
      this.voicemailTurnId = turnId;
      return { allow: true, instructionsFor: category, trackVoicemail: true };
    }
    return {
      allow: true,
      instructionsFor: category === AMDCategory.UNCERTAIN ? undefined : category,
    };
  }

  /**
   * Whether the call is unavailable or in a stage the customer handles.
   *
   * @internal
   */
  get _forbidsReply(): boolean {
    return this._state === AMDCategory.MACHINE_UNAVAILABLE || this.returnsEarly(this._state);
  }

  /** Whether entering this machine stage completes AMD: its instructions are `null`. */
  private returnsEarly(stage: AMDCategory): boolean {
    return REPLY_STAGES.has(stage) && this.instructions.get(stage) === null;
  }

  /** @internal */
  _getInstructions(stage: AMDCategory): string {
    let content = this.instructions.get(stage);
    if (content === null || content === undefined) {
      throw new Error(`amd has no instructions for ${stage}`);
    }
    if (stage === AMDCategory.MACHINE_IVR && this.voicemailMessagePlayed) {
      content += '\nThe voicemail message already played locally.';
    }
    return content;
  }

  private addInstructions(chatCtx: ChatContext, stage: AMDCategory, turnId: number): void {
    chatCtx.addMessage({
      id: `${this.controlPrefix}${turnId}`,
      role: 'user',
      content: this._getInstructions(stage),
      // Date.now() has millisecond resolution. Sort after a user message from the same
      // millisecond, as Python's float clock does, so the instructions stay last.
      createdAt: Date.now() + 0.001,
      extra: { amd_run: this.sessionId, amd_stage: this._state },
    });
  }

  /** @internal */
  _onReplyGeneration(tools: ToolContext): ToolContext {
    if (this.lifecycle === AMDLifecycle.ACTIVE && this._state === AMDCategory.MACHINE_IVR) {
      if (!tools.hasTool(this.dtmfTool!.id)) {
        return new ToolContext([...tools.tools, this.dtmfTool!]);
      }
    }
    return tools;
  }

  private replyHeldAt(now: number): boolean {
    if (
      this.lifecycle !== AMDLifecycle.ACTIVE ||
      !this._turnId ||
      this.options.machineSilenceThreshold === 0
    ) {
      return false;
    }
    const prediction = this.turns.get(this._turnId)!.prediction;
    return (
      prediction !== null &&
      !this._shouldWait &&
      MACHINE_CATEGORIES.has(this._state) &&
      (this.session.userState === 'speaking' ||
        this.speechEndedAt === undefined ||
        now < this.speechEndedAt + this.options.machineSilenceThreshold)
    );
  }

  // endregion

  // region: track voicemail speech handle

  /** @internal */
  _trackVoicemail(turnId: number, handle: SpeechHandle): void {
    if (this.lifecycle !== AMDLifecycle.ACTIVE || this.voicemailTurnId !== turnId) {
      return;
    }
    this.voicemailTurnId = undefined;
    this.voicemailHandle?.removeDoneCallback(this.onVoicemailDone);
    this.voicemailHandle = handle;
    const output = this.session.output.audio;
    this.voicemailAudioStart = output ? output.capturedPlayoutSegments : 0;
    handle.addDoneCallback(this.onVoicemailDone);
  }

  private onVoicemailDone = (handle: SpeechHandle): void => {
    if (handle !== this.voicemailHandle) {
      return;
    }
    handle.removeDoneCallback(this.onVoicemailDone);
    this.voicemailHandle = undefined;
    if (
      this.lifecycle === AMDLifecycle.FINISHED ||
      handle.interrupted ||
      handle.exception() !== undefined ||
      // A TTS failure can cut the message short without interrupting the handle itself.
      handle.chatItems.some(
        (item) => item instanceof ChatMessage && item.role === 'assistant' && item.interrupted,
      )
    ) {
      return;
    }
    const output = this.session.output.audio;
    if (output && output.capturedPlayoutSegments > this.voicemailAudioStart) {
      this.voicemailMessagePlayed = true;
      if (this._state === AMDCategory.MACHINE_VM) {
        this.idleDeadline = undefined;
      }
    }
    this._updateIdle();
  };

  // region: opening

  /** Let the agent speak first, before AMD allows any other reply. */
  private startOpening(): void {
    if (this.openingText === null && this.openingInstructions === null) {
      return;
    }
    if (this.session.userState === 'speaking') {
      this.logger.debug('amd opening skipped: the participant spoke first');
      return;
    }
    // onSpeechCreated marks the handle before it is queued, so the reply hold does not
    // apply to it
    this.startingOpening = true;
    let handle: SpeechHandle;
    try {
      handle =
        this.openingText !== null
          ? this.session._say(this.openingText, { allowInterruptions: true })
          : this.session._generateReply({
              instructions: this.openingInstructions!,
              toolChoice: 'none',
              allowInterruptions: true,
            });
    } catch (error) {
      this.logger.warn({ errorType: errorType(error) }, 'amd opening failed');
      return;
    } finally {
      this.startingOpening = false;
    }
    this.opening = handle;
    handle.addDoneCallback(this.onOpeningDone);
  }

  private onOpeningDone = (handle: SpeechHandle): void => {
    // a handle keeps its done callbacks, which would keep AMD reachable
    handle.removeDoneCallback(this.onOpeningDone);
    if (handle === this.opening) {
      this.opening = undefined;
    }
  };

  // endregion

  private onSpeechCreated = (event: SpeechCreatedEvent): void => {
    if (this.lifecycle === AMDLifecycle.FINISHED) {
      return;
    }
    if (this.startingOpening) {
      event.speechHandle._bypassAuthorizationPause = true;
    }
    const handle = event.speechHandle;
    this.speeches.add(handle);
    this.watchReply(handle);
    handle.addDoneCallback(this.onSpeechDone);
    this._updateIdle();
  };

  private onSpeechDone = (handle: SpeechHandle): void => {
    handle.removeDoneCallback(this.onSpeechDone);
    this.speeches.delete(handle);
    this._updateIdle();
  };

  /** Add the speech's reply to the classifier history when the session records it. */
  private watchReply(handle: SpeechHandle): void {
    if (handle.done() || this.itemCallbacks.has(handle)) {
      return;
    }
    // a turn reply replaces this value when AMD authorizes it
    this._replyWords.set(handle, this._showsAgentWords);
    const callback = (item: ChatItem) => this.onSpeechItemAdded(handle, item);
    this.itemCallbacks.set(handle, callback);
    handle._addItemAddedCallback(callback);
    handle.addDoneCallback(this.onReplyDone);
  }

  private onReplyDone = (handle: SpeechHandle): void => {
    handle.removeDoneCallback(this.onReplyDone);
    this._replyWords.delete(handle);
    const callback = this.itemCallbacks.get(handle);
    if (callback !== undefined) {
      this.itemCallbacks.delete(handle);
      handle._removeItemAddedCallback(callback);
    }
  };

  // endregion

  // region: timeouts and deadlines

  private checkHardTimeout(): boolean {
    if (this.hardDeadline !== undefined && performance.now() >= this.hardDeadline) {
      this.finish(AMDReason.TIMEOUT);
      return true;
    }
    return false;
  }

  private timeoutInference(): void {
    const turn = this.pendingTurn;
    this.cancelClassification();
    if (turn !== undefined) {
      this.inferenceTimeouts += 1;
      this.forgetCategory();
      this.recordPrediction(turn, AMDReason.INFERENCE_TIMEOUT);
    }
  }

  private forgetCategory(): void {
    // A turn without a prediction is unknown, not a repeat of the previous one: a
    // carried-over wait would block every reply, even to a person who picks up.
    this.category = AMDCategory.UNCERTAIN;
    this._shouldWait = false;
  }

  /** @internal */
  _updateIdle(): void {
    if (this.lifecycle !== AMDLifecycle.ACTIVE || this.checkHardTimeout()) {
      return;
    }
    const now = performance.now();
    const replyHeld = this.replyHeldAt(now);
    const activity = this.session._activity;
    if (this._heldTurnId !== undefined && !replyHeld) {
      this._heldTurnId = undefined;
      this._heldReply = undefined;
      activity?.resumeReplyAuthorization();
    }
    if (
      this.inferenceTimeouts >= this.options.maxInferenceTimeouts &&
      this.pendingTurn === undefined &&
      !replyHeld
    ) {
      this.finish(AMDReason.INFERENCE_TIMEOUT);
      return;
    }
    const busy =
      this.pendingTurn !== undefined ||
      (this._shouldWait && (this.awaitingAmdFinal || activity?._isEndpointing)) ||
      replyHeld ||
      this.session.userState === 'speaking' ||
      this.speeches.size > 0 ||
      activity === undefined ||
      activity._isAgentBusy;
    if (busy) {
      this.idleDeadline = undefined;
    } else if (this.idleDeadline === undefined) {
      let timeout: number | null = this.options.idleTimeout;
      if (this._shouldWait) {
        timeout = this.options.waitTimeout;
      } else if (this._state === AMDCategory.MACHINE_VM) {
        timeout = this.options.voicemailIdleTimeout;
      }
      if (timeout !== null) {
        this.idleDeadline = now + timeout;
      }
    }
    this.armTimer(now);
  }

  /** @internal */
  _deadlineAt(now: number): number | undefined {
    let silenceDeadline: number | undefined;
    if (this.replyHeldAt(now) && this.speechEndedAt !== undefined) {
      silenceDeadline = this.speechEndedAt + this.options.machineSilenceThreshold;
    }
    const deadlines = [
      this.hardDeadline,
      this.inferenceDeadline,
      this.idleDeadline,
      silenceDeadline,
    ].filter((at): at is number => at !== undefined);
    return deadlines.length > 0 ? Math.min(...deadlines) : undefined;
  }

  private armTimer(now: number = performance.now()): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const at = this._deadlineAt(now);
    if (at === undefined) {
      return;
    }
    const onDeadline = (): void => {
      this.timer = undefined;
      if (this.lifecycle !== AMDLifecycle.ACTIVE || this.checkHardTimeout()) {
        return;
      }
      const now = performance.now();
      if (this.inferenceDeadline !== undefined && now >= this.inferenceDeadline) {
        this.timeoutInference();
      } else if (this.idleDeadline !== undefined && now >= this.idleDeadline) {
        this.finish(this._shouldWait ? AMDReason.WAIT_TIMEOUT : AMDReason.IDLE_TIMEOUT);
      }
      this.predictionChanged.set();
      this._updateIdle();
    };
    this.timer = setTimeout(onDeadline, Math.max(0, at - performance.now()));
  }

  // endregion

  // region: settle and clean up

  private finish(reason: AMDReason): void {
    if (this.lifecycle === AMDLifecycle.FINISHED) {
      return;
    }
    this._lifecycle = AMDLifecycle.FINISHED;
    this.completionReason = reason;
    this.hardDeadline = undefined;
    this.idleDeadline = undefined;
    this.cancelClassification();
    this.predictionChanged.set();
    this.armTimer();
    for (const unsubscribe of this.unsubscribers) {
      unsubscribe();
    }
    for (const speech of this.speeches) {
      speech.removeDoneCallback(this.onSpeechDone);
    }
    this._replyWords.clear();
    for (const [speech, callback] of this.itemCallbacks) {
      speech._removeItemAddedCallback(callback);
      speech.removeDoneCallback(this.onReplyDone);
    }
    this.itemCallbacks.clear();
    if (this.voicemailHandle !== undefined) {
      this.voicemailHandle.removeDoneCallback(this.onVoicemailDone);
      this.voicemailHandle = undefined;
    }
    const session = this.session;
    if (session.amd === this) {
      const resources = this.resources;
      session._setAmd(null);
      if (session._turnHooks === this.turnHooks) {
        session._turnHooks = undefined;
      }
      if (this.gateReplies) {
        session.sessionOptions.turnHandling.interruption.enabled =
          resources.sessionAllowInterruptions;
        resources.agent._setInterruptionEnabled(resources.agentAllowInterruptions);
        const activity = session._activity;
        if (activity) {
          if (this._forbidsReply) {
            activity._cancelPendingSpeeches();
          } else {
            activity._cancelPreemptiveGeneration();
          }
          activity.resumeReplyAuthorization();
        }
      }
    }
    this.finishTask = this.cleanup();
    void this.finishTask.catch((error) => {
      this.logger.error({ errorType: errorType(error) }, 'amd completion listener failed');
    });
  }

  private completion(): AMDCompletedEvent {
    if (this.lifecycle !== AMDLifecycle.FINISHED) {
      throw new Error('AMD has not completed');
    }
    let category = this._state;
    if (
      this.voicemailMessagePlayed &&
      category === AMDCategory.MACHINE_UNAVAILABLE &&
      this.previousStage !== undefined
    ) {
      // the box's goodbye after the message ends the box, not an unreachable call
      category = this.previousStage;
    }
    return createAMDCompletedEvent({
      category,
      reason: this.completionReason,
      voicemailMessagePlayed: this.voicemailMessagePlayed,
      lastPrediction: this.latest,
    });
  }

  private async closeResources(): Promise<void> {
    try {
      await this.closeModels();
    } finally {
      for (const unsubscribe of this.errorUnsubscribers) {
        unsubscribe();
      }
      this.errorUnsubscribers = [];
    }
  }

  private async closeModels(): Promise<void> {
    const closeTasks: Promise<void>[] = [];
    if (this.run !== undefined) {
      closeTasks.push(this.run.stt.aclose());
    }
    if (this.ownsStt && this.stt !== undefined) {
      closeTasks.push(this.stt.close());
    }
    if (this.ownsLlm && this.llm !== undefined) {
      closeTasks.push(this.llm.aclose());
    }
    for (const result of await Promise.allSettled(closeTasks)) {
      if (result.status === 'rejected') {
        this.logger.warn({ errorType: errorType(result.reason) }, 'amd resource cleanup failed');
      }
    }
  }

  private async cleanup(): Promise<void> {
    // like asyncio.create_task: start after the caller's synchronous work
    await Promise.resolve();
    try {
      await cancelAndWait([...this.tasks]);
      await this.closeResources();
    } finally {
      const result = this.completion();
      this.resources.completion.resolve(result);
      this.session._onAmdCompleted(result);
      try {
        this.emitEvent('amd_completed', result);
      } catch (error) {
        // the run is over; a failing listener must not fail cleanup or session close
        this.logger.error({ error }, 'amd_completed listener failed');
      }
    }
  }

  // endregion

  // region: utilities

  /**
   * Emit like Python's `rtc.EventEmitter`: each listener runs, and a listener error is logged
   * instead of thrown, except a `TypeError`.
   */
  private emitEvent<K extends keyof AMDCallbacks>(
    event: K,
    ...args: Parameters<AMDCallbacks[K]>
  ): void {
    for (const listener of this.rawListeners(event)) {
      try {
        (listener as (...values: Parameters<AMDCallbacks[K]>) => void).apply(this, args);
      } catch (error) {
        if (error instanceof TypeError) {
          throw error;
        }
        this.logger.error({ error, eventType: event }, 'failed to emit AMD event');
      }
    }
  }

  /** Run a background task that cleanup cancels and that ends the run if it fails. */
  private spawn(fn: (signal: AbortSignal) => Promise<void>, name: string): Task<void> {
    const task = Task.from(
      async (controller) => {
        // like asyncio.create_task: start after the caller's synchronous work
        await Promise.resolve();
        if (!controller.signal.aborted) {
          await fn(controller.signal);
        }
      },
      undefined,
      name,
    );
    this.tasks.add(task);
    task.addDoneCallback(() => this.onTaskDone(task));
    return task;
  }

  private onTaskDone(task: Task<void>): void {
    this.tasks.delete(task);
    if (task.cancelled) {
      return;
    }
    task.result.catch((error: unknown) => {
      this.logger.error({ errorType: errorType(error) }, 'amd task failed');
      this.finish(AMDReason.INTERNAL_ERROR);
    });
  }

  // endregion
}

function errorType(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}
