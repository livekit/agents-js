// SPDX-FileCopyrightText: 2025 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { Mutex } from '@livekit/mutex';
import type { AudioFrame } from '@livekit/rtc-node';
import { type Throws, ThrowsPromise } from '@livekit/throws-transformer/throws';
import type { Context, Span } from '@opentelemetry/api';
import { ROOT_CONTEXT, context as otelContext, trace } from '@opentelemetry/api';
import { Heap } from 'heap-js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { ReadableStream, type ReadableStreamDefaultReader, TransformStream } from 'node:stream/web';
import type { Logger } from 'pino';
import {
  BlockResponse,
  type GuardrailCheck,
  type GuardrailEvaluation,
  SteerResponse,
} from '../beta/guardrail.js';
import {
  BaseStreamingTurnDetector,
  type BaseStreamingTurnDetectorStream,
} from '../inference/eot/base.js';
import type { InterruptionDetectionError } from '../inference/interruption/errors.js';
import { AdaptiveInterruptionDetector } from '../inference/interruption/interruption_detector.js';
import type { OverlappingSpeechEvent } from '../inference/interruption/types.js';
import { TTS as InferenceTTS } from '../inference/tts.js';
import {
  AgentConfigUpdate,
  type ChatContext,
  ChatMessage,
  type Instructions,
  type MetricsReport,
  concatInstructions,
  instructionsEqual,
  renderInstructions,
} from '../llm/chat_context.js';
import { DuplexRealtimeAdapter, DuplexRealtimeSession } from '../llm/duplex_adapter.js';
import { AsyncToolset, type Toolset } from '../llm/index.js';
import {
  type ChatItem,
  type FunctionCall,
  type FunctionCallOutput,
  type GenerationCreatedEvent,
  type InputSpeechStartedEvent,
  type InputSpeechStoppedEvent,
  type InputTranscriptionCompleted,
  LLM,
  type MessageGeneration,
  RealtimeError,
  RealtimeModel,
  type RealtimeModelError,
  type RealtimeSession,
  type Tool,
  type ToolChoice,
  ToolContext,
  type ToolContextEntry,
  type ToolContextLike,
  ToolError,
  ToolFlag,
  isFunctionTool,
  toToolContext,
} from '../llm/index.js';
import type { LLMError } from '../llm/llm.js';
import { abandonedCallOutput } from '../llm/realtime.js';
import { RealtimeFallbackSession } from '../llm/realtime_fallback_adapter.js';
import { type JSONObject, isSameToolChoice } from '../llm/tool_context.js';
import { log } from '../log.js';
import { exceptionLogFields } from '../log_core.js';
import type {
  EOTInferenceMetrics,
  EOUMetrics,
  InterruptionMetrics,
  LLMMetrics,
  RealtimeModelMetrics,
  STTMetrics,
  TTSMetrics,
  VADMetrics,
} from '../metrics/base.js';
import { IdentityTransform } from '../stream/identity_transform.js';
import { MultiInputStream } from '../stream/multi_input_stream.js';
import { STT, type STTError, type SpeechEvent } from '../stt/stt.js';
import {
  genAI,
  inputDelta,
  recordException,
  recordRealtimeMetrics,
  redactionEnabled,
  traceTypes,
  tracer,
} from '../telemetry/index.js';
import { splitWords } from '../tokenize/basic/word.js';
import { StreamAdapter as TTSStreamAdapter } from '../tts/stream_adapter.js';
import { TTS, type TTSError } from '../tts/tts.js';
import { type FlushSentinel, isFlushSentinel } from '../types.js';
import {
  AsyncIterableQueue,
  Event,
  Future,
  IdleTimeoutError,
  Task,
  cancelAndWait,
  delay,
  isDevMode,
  isHosted,
  isPending,
  waitForAbort,
  waitUntilTimeout,
} from '../utils.js';
import { VAD, type VADEvent } from '../vad.js';
import {
  type Agent,
  type AgentUpdateOptions,
  type ModelSettings,
  StopResponse,
  _getActivityTaskInfo,
  _setActivityTaskInfo,
  speechHandleStorage,
} from './agent.js';
import {
  type AgentSession,
  DEFAULT_EXPRESSIVE_OPTIONS,
  type ExpressiveOptions,
  TTS_INSTRUCTIONS_PLACEHOLDER,
  type TurnDetectionMode,
  resolveExpressiveOptions,
} from './agent_session.js';
import {
  AudioRecognition,
  type EndOfTurnInfo,
  type PreemptiveGenerationInfo,
  type RecognitionHooks,
  type STTPipeline,
} from './audio_recognition.js';
import type {
  AgentState,
  AgentStateChangedEvent,
  ConversationItemAddedEvent,
  EotPredictionEvent,
  UserTurnExceededEvent,
  _AgentBackchannelOpportunityEvent,
} from './events.js';
import {
  AgentSessionEventTypes,
  createAgentFalseInterruptionEvent,
  createErrorEvent,
  createFunctionToolsExecutedEvent,
  createMetricsCollectedEvent,
  createSessionUsageUpdatedEvent,
  createSpeechCreatedEvent,
  createUserInputTranscribedEvent,
  createUserTranscriptionTimeoutEvent,
} from './events.js';
import type { ToolExecutionOutput, ToolOutput, _TTSGenerationData } from './generation.js';
import {
  type _AudioOut,
  type _TextOut,
  _injectRunningToolCalls,
  _stripRunningToolCalls,
  alignedTranscriptOrText,
  applyInstructionsModality,
  forwardedTextFor,
  hasExpressiveInstructions,
  interruptedToolOutput,
  performAudioForwarding,
  performDirectToolCalls,
  performLLMInference,
  performTTSInference,
  performTextForwarding,
  performToolExecutions,
  removeExpressiveInstructions,
  removeInstructions,
  stripAssistantMarkup,
  updateExpressiveInstructions,
  updateInstructions,
} from './generation.js';
import type { PlaybackFinishedEvent, TimedString } from './io.js';
import { releaseTts, retainTts } from './model_refs.js';
import {
  type AgentTurnCarry,
  type InputDetails,
  type InterruptionSource,
  REPLY_TASK_CANCEL_TIMEOUT,
  SpeechHandle,
  endCarriedAgentTurn,
} from './speech_handle.js';
import {
  ToolExecutor,
  _replyToolChoice,
  cancelTaskTool,
  getRunningTasks,
  getRunningTasksTool,
  hasCancellableTool,
} from './tool_executor.js';
import { type EndpointingOptions, createEndpointing } from './turn_config/endpointing.js';
import { resolveEndpointing } from './turn_config/utils.js';
import type { TurnHooks } from './turn_hooks.js';
import { createSilenceFrameLike, setParticipantSpanAttributes } from './utils.js';

export const agentActivityStorage = new AsyncLocalStorage<AgentActivity>();
export const onEnterStorage = new AsyncLocalStorage<OnEnterData>();

type DirectToolCallsReply = 'optional' | 'expected' | 'required';

const UNHEARD_RESULTS_HEARD_MAX_CHARS = 200;

type UnheardReply = {
  sequence: number;
  resultIds: Set<string>;
};

/** @internal Results that remain pending until a reply generated with them plays in full. */
export class _UnheardResults {
  private results: FunctionCallOutput[] = [];
  private heard?: string[];
  private notedAt?: number;
  private sequence = 0;
  private turns = 0;

  add(items: Iterable<FunctionCallOutput>): void {
    for (const item of items) {
      if (!item.replyRequired || this.results.some((result) => result.id === item.id)) {
        continue;
      }
      this.results.push(item);
      this.sequence++;
      this.turns = 0;
    }
  }

  onUserTurnStarted(): void {
    if (this.results.length === 0) return;
    this.turns++;
    if (this.turns <= 3) return;
    this.results = [];
    this.heard = undefined;
    this.notedAt = undefined;
    this.turns = 0;
  }

  beginReply(): UnheardReply {
    return {
      sequence: this.sequence,
      resultIds: new Set(this.results.map((result) => result.id)),
    };
  }

  onReplyEnded(reply: UnheardReply, text: string, interrupted: boolean): string | undefined {
    const resultsInContext = this.results.filter((result) => reply.resultIds.has(result.id));
    if (resultsInContext.length === 0) return undefined;

    const previousHeard = this.heard;
    if (interrupted) {
      if (text || this.heard === undefined) this.heard = text.trim() ? [text.trim()] : [];
    } else if (!text) {
      return undefined;
    } else {
      this.results = this.results.filter((result) => !reply.resultIds.has(result.id));
      this.heard = undefined;
      this.notedAt = undefined;
      return undefined;
    }

    const heardChanged =
      previousHeard === undefined ||
      previousHeard.length !== this.heard!.length ||
      previousHeard.some((part, index) => part !== this.heard![index]);
    const hadNote = this.notedAt !== undefined && reply.sequence >= this.notedAt;
    if (!heardChanged && !hadNote) return undefined;

    this.notedAt = ++this.sequence;
    return this.note();
  }

  note(): string | undefined {
    if (this.heard === undefined) return undefined;
    const heard = this.heard
      .filter(Boolean)
      .map((text) =>
        text.length <= UNHEARD_RESULTS_HEARD_MAX_CHARS
          ? text
          : `...${text.slice(-UNHEARD_RESULTS_HEARD_MAX_CHARS)}`,
      )
      .join(' ... ');
    const results = this.results
      .map((result, index) => `${index + 1}. "${result.output}"`)
      .join('\n');
    return (
      `Your last reply may not have told the user these results:\n${results}\n` +
      `${heard ? `They heard up to: "${heard}"` : 'They heard none of that reply.'}\n` +
      "If that already told them a result, don't repeat it. In your next reply, tell them the " +
      "rest in your own words. The calls behind these results are done, so don't make them again."
    );
  }
}

/**
 * Whether two transcripts of the same utterance differ only in formatting (casing,
 * punctuation, whitespace), so a preemptive generation started from `first` may still be
 * reused once the finalized transcript is `second`.
 *
 * The CJK/Thai alternation emulates Python's `split_words(..., split_character=True)`, which
 * splits those scripts per character; the JS tokenizer does not expose that option. The shared
 * regex carries the `g` flag, which is safe here only because `String.prototype.match` resets
 * `lastIndex` before iterating — switching to `.exec()` or `.test()` would silently break it.
 *
 * `toLowerCase()` is a weaker fold than Python's `casefold()`. Do not replace it with
 * `casefold()` or add Unicode NFKC normalization: differential execution over 18 inputs found
 * 15 agree and 3 diverge (`STRASSE`/`straße`, `ΟΔΟΣ`/`οδοσ`, `ﬁle`/`file`), and in every
 * divergent case JS regenerates where Python reuses — never the reverse. The asymmetry is
 * therefore conservative in the safe direction: JS may do redundant work, but it never reuses a
 * generation that Python would have invalidated. NFKC would over-normalize full-width forms and
 * introduce exactly the unsafe asymmetry that does not currently exist.
 *
 * @internal Exported for testing only; `agent_activity.ts` is not part of the public API surface.
 */
export function transcriptsEquivalent(first: string, second: string | undefined): boolean {
  if (first === second) return true;
  if (second === undefined) return false;

  const characterOrWord =
    /[\u0e00-\u0e7f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]|[^\u0e00-\u0e7f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]+/gu;
  const words = (text: string) =>
    splitWords(text, true)
      .flatMap(([word]) => word.match(characterOrWord) ?? [])
      .filter(Boolean)
      .map((word) => word.toLowerCase());

  const firstWords = words(first);
  const secondWords = words(second);
  return (
    firstWords.length > 0 &&
    firstWords.length === secondWords.length &&
    firstWords.every((word, index) => word === secondWords[index])
  );
}

interface OnEnterData {
  session: AgentSession;
  agent: Agent;
}

export interface ReusableResources {
  sttPipeline?: STTPipeline;
  rtSession?: RealtimeSession;
  turnDetectorStream?: BaseStreamingTurnDetectorStream;
}

export class SchedulingPausedError extends Error {
  constructor() {
    super('cannot schedule new speech, the speech scheduling is draining/pausing');
    this.name = 'SchedulingPausedError';
  }
}

export function isSchedulingPausedError(error: unknown): error is SchedulingPausedError {
  return error instanceof SchedulingPausedError;
}

export async function cleanupReusableResources(
  resources: ReusableResources,
  logger: Logger,
): Promise<void> {
  const tasks: Promise<void>[] = [];
  if (resources.sttPipeline) {
    tasks.push(resources.sttPipeline.close());
    resources.sttPipeline = undefined;
  }
  if (resources.rtSession) {
    tasks.push(resources.rtSession.close());
    resources.rtSession = undefined;
  }
  if (resources.turnDetectorStream) {
    tasks.push(resources.turnDetectorStream.aclose());
    resources.turnDetectorStream = undefined;
  }

  if (tasks.length > 0) {
    const outputs = await ThrowsPromise.allSettled(tasks);
    for (const output of outputs) {
      if (output.status === 'rejected') {
        if (logger) {
          logger.error({ error: output.reason }, 'error cleaning up reusable resources');
        } else {
          console.error('error cleaning up reusable resources');
        }
      }
    }
  }
}

interface PreemptiveGeneration {
  speechHandle: SpeechHandle;
  userMessage: ChatMessage;
  info: PreemptiveGenerationInfo;
  chatCtx: ChatContext;
  tools: ToolContext;
  toolChoice: ToolChoice | null;
  createdAt: number;
}

interface PausedSpeechInfo {
  handle: SpeechHandle;
  agentState: AgentState;
  timeout: number;
}

/** Revocable permission for one speech task to update the session's agent state. */
interface AgentStateLease {
  readonly activity: AgentActivity;
  readonly speechHandle: SpeechHandle;
}

/// Analog to Python's _ForwardOutput
export interface ForwardOutput {
  played: 'full' | 'partial' | 'skipped';
  textOut: _TextOut | null;
  synchronizedTranscript?: string;
  audioOut: _AudioOut | null;
  playbackPositionInS: number;
  /** The segment's TTS failed; whatever audio it made still played out. */
  ttsFailed?: boolean;
}

/**
 * Resolves with `p`, or with `undefined` once `signal` aborts while `p` is
 * still pending. An already-settled `p` always wins, even when the signal has
 * already fired — an {@link AudioOutput} is allowed to report
 * `playbackFinished` synchronously from `clearBuffer()`, and its synchronized
 * transcript must not be discarded in that case. Used where a promise may
 * never settle once the room is gone (e.g. `waitForPlayout()` during
 * shutdown) — parking there would keep the reply task from committing the
 * in-flight assistant turn.
 */
async function raceWithAbort<T>(
  p: Promise<T>,
  signal: AbortSignal,
): Promise<Throws<T | undefined, Error>> {
  if (signal.aborted) {
    return (await isPending(p)) ? undefined : ThrowsPromise.fromPromise<T | undefined, Error>(p);
  }
  const aborted = new Future<undefined>();
  const onAbort = () => aborted.resolve(undefined);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await ThrowsPromise.race([
      ThrowsPromise.fromPromise<T | undefined, Error>(p),
      aborted.await,
    ]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

function createActivityInput<T>(
  source: ReadableStream<T>,
  signal: AbortSignal,
  { preventCancel = false }: { preventCancel?: boolean } = {},
) {
  const finished = new Future<void>();
  let reader: ReadableStreamDefaultReader<T> | undefined;
  let cancelled = false;
  let outputCancelled = false;
  const releaseReader = () => {
    reader?.releaseLock();
    reader = undefined;
  };
  const finish = () => {
    releaseReader();
    signal.removeEventListener('abort', cancel);
    finished.resolve();
  };
  const cancel = () => {
    if (cancelled || finished.done) return;
    cancelled = true;
    // Release the reader before a native tee waits for its other consumer.
    const cancellation = preventCancel
      ? Promise.resolve()
      : reader
        ? reader.cancel()
        : source.cancel();
    releaseReader();
    void cancellation.catch(() => {}).finally(finish);
  };
  const stream = new ReadableStream<T>(
    {
      start(controller) {
        try {
          if (!signal.aborted) reader = source.getReader();
        } catch (error) {
          controller.error(error);
          finish();
        }
      },
      async pull(controller) {
        try {
          const result = cancelled ? undefined : await reader!.read();
          if (outputCancelled) return;
          if (cancelled || result?.done) {
            controller.close();
            if (!cancelled) finish();
          } else if (result) {
            controller.enqueue(result.value);
          }
        } catch (error) {
          if (!outputCancelled) {
            if (cancelled) controller.close();
            else controller.error(error);
          }
          if (!cancelled) finish();
        }
      },
      cancel() {
        outputCancelled = true;
        cancel();
        return finished.await;
      },
    },
    { highWaterMark: 0 },
  );
  if (!finished.done) {
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
  }
  return { stream, cancel, done: finished.await };
}

/**
 * End the `user_turn` span the activity adopted from recognition (see {@link EndOfTurnInfo}).
 * Module-level: tests drive the reply tasks with stand-in activities.
 */
function endAdoptedUserTurnSpan(info: EndOfTurnInfo): void {
  if (info.userTurnSpanAdopted && info.userTurnSpan) {
    if (info.userTurnSpan.isRecording()) {
      info.userTurnSpan.end();
    }
    info.userTurnSpanAdopted = false;
  }
}

/**
 * The stages between the user stopping and the reply starting, next to lk.e2e_latency on the
 * reply's agent_turn: a per-turn breakdown readable off one span. All in seconds.
 */
function recordUserTurnStages(span: Span, userMetrics: MetricsReport): void {
  const attrs: Record<string, number> = {};
  if (userMetrics.endOfTurnDelay !== undefined) {
    attrs[traceTypes.ATTR_END_OF_TURN_DELAY] = userMetrics.endOfTurnDelay;
  }
  if (userMetrics.transcriptionDelay !== undefined) {
    attrs[traceTypes.ATTR_TRANSCRIPTION_DELAY] = userMetrics.transcriptionDelay;
  }
  if (userMetrics.onUserTurnCompletedDelay !== undefined) {
    attrs[traceTypes.ATTR_ON_USER_TURN_COMPLETED_DELAY] = userMetrics.onUserTurnCompletedDelay;
  }
  if (Object.keys(attrs).length) {
    span.setAttributes(attrs);
  }
}

/**
 * The STT identity for the user_turn span. Plugins that leave the base getters at their
 * `unknown` default are named by their label instead (its `<provider>-<model>` prefix for the
 * provider), and the provider is normalized to the GenAI registry spelling like every other
 * `gen_ai.provider.name` the framework writes.
 */
function sttIdentity(stt: STT | undefined): { model?: string; provider?: string } {
  if (!stt) return {};
  const label = stt.label;
  const model = stt.model !== 'unknown' ? stt.model : label;
  const rawProvider = stt.provider !== 'unknown' ? stt.provider : label.split('-', 1)[0];
  return { model, provider: traceTypes.genAIProviderName(rawProvider) ?? rawProvider };
}

/** Stamp how long the speech sat in the queue on its agent_turn span, in seconds. */
function recordQueueWait(speechHandle: SpeechHandle): void {
  const queueWait = speechHandle._queueWait();
  if (queueWait === undefined || speechHandle._agentTurnContext === undefined) {
    return; // no agent_turn span yet: never fall back to whatever span is current
  }
  // the turn's wait is its first generation's: the time before the reply started. A tool
  // reply scheduled later on the same handle measures its own wait, which must not replace it
  if (speechHandle._queueWaitRecorded) return;
  const span = trace.getSpan(speechHandle._agentTurnContext);
  if (span?.isRecording()) {
    span.setAttribute(traceTypes.ATTR_SPEECH_QUEUE_WAIT, queueWait / 1000);
    speechHandle._queueWaitRecorded = true;
  }
}

/**
 * Name what interrupted the speech on its agent_turn span. No-op while the speech plays on.
 * Module-level: tests drive the reply tasks with stand-in activities.
 */
function recordInterruption(speechHandle: SpeechHandle): void {
  if (!speechHandle.interrupted || speechHandle._agentTurnContext === undefined) {
    return;
  }
  const span = trace.getSpan(speechHandle._agentTurnContext);
  if (!span?.isRecording()) return; // the turn may have ended with the speech
  span.setAttributes({
    [traceTypes.ATTR_SPEECH_INTERRUPTED]: true,
    [traceTypes.ATTR_INTERRUPTION_SOURCE]: speechHandle._interruptSource ?? 'programmatic',
  });
}

/**
 * Run `fn` under the speech's `agent_turn` span, made current for one generation.
 *
 * One speech handle is one agent turn, however many LLM steps it takes: the follow-up
 * generation after a tool call runs in a new task but continues the open span instead of
 * opening a second turn. Each generation is a `generation` event on the span, whose
 * `lk.generation_id` names the latest one and `lk.generation_count` how many there were. The
 * span ends with the speech (`SpeechHandle._markDone`), not with the step.
 *
 * Module-level for the same reason as `recordQueueWait`.
 * @internal
 */
export async function withAgentTurn<T>(
  speechHandle: SpeechHandle,
  options: { rootContext: Context | undefined; agentLabel: string },
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  let span = speechHandle._agentTurnSpan;
  if (span === undefined) {
    span = tracer.startSpan({
      name: 'agent_turn',
      context: options.rootContext,
      attributes: { [traceTypes.ATTR_SPEECH_ID]: speechHandle._turnSpeechId },
    });
    // an agent turn is the convention's `invoke_agent`: the framework running the agent
    // in-process, with the inference and tool spans nested underneath
    genAI.setAgentAttributes(span, {
      operation: traceTypes.GenAIOperationName.INVOKE_AGENT,
      agentName: options.agentLabel,
    });
    speechHandle._agentTurnSpan = span;
    speechHandle._agentTurnContext = trace.setSpan(options.rootContext ?? ROOT_CONTEXT, span);
    speechHandle._agentTurnStartedAt = performance.now();
    speechHandle._agentTurnAgentName = options.agentLabel;
  }

  const generationAttrs: Record<string, string> = {
    [traceTypes.ATTR_AGENT_TURN_ID]: speechHandle._generationId,
  };
  const parentId = speechHandle._parentGenerationId;
  if (parentId) generationAttrs[traceTypes.ATTR_AGENT_PARENT_TURN_ID] = parentId;
  span.addEvent('generation', generationAttrs);
  // the count is of generation events on the span, whichever speech emitted them: a turn
  // continued from a discarded preemptive attempt or a tool call keeps counting
  speechHandle._agentTurnGenerations += 1;
  speechHandle._emittedGenerationStep = speechHandle._generationStep;
  span.setAttributes({
    [traceTypes.ATTR_AGENT_TURN_ID]: speechHandle._generationId,
    [traceTypes.ATTR_GENERATION_COUNT]: speechHandle._agentTurnGenerations,
  });
  const turnSpan = span;
  return otelContext.with(speechHandle._agentTurnContext!, () => fn(turnSpan));
}

/**
 * A preemptive generation discarded for `successor` (a newer attempt, or the real reply after
 * the transcript changed) hands its open `agent_turn` over, so one turn shows the wasted
 * generation and the one that answered. Module-level like `recordQueueWait`.
 * @internal
 */
export function continueDiscardedTurn(
  discarded: SpeechHandle | undefined,
  successor: SpeechHandle,
): void {
  if (discarded === undefined || discarded === successor) return;
  const carry = discarded._takeAgentTurn();
  if (carry !== undefined) successor._continueAgentTurn(carry, discarded);
}

/**
 * The turn of a realtime tool call whose reply the model generates on its own
 * (`autoToolReplyGeneration`): held open past the tool call's speech until the model's next
 * generation adopts it, or ended after `timeout` ms when none comes (the user spoke first, the
 * model declined). Module-level like the helpers above.
 * @internal
 */
export class AutoToolReplyTurnHold {
  private held?: { carry: AgentTurnCarry; from: SpeechHandle; timer: NodeJS.Timeout };

  /** Take `speech`'s open turn, ending any turn still held. */
  hold(speech: SpeechHandle, timeout = 5000): void {
    this.end();
    const carry = speech._takeAgentTurn();
    if (carry === undefined) return;
    const timer = setTimeout(() => this.end(), timeout);
    this.held = { carry, from: speech, timer };
  }

  /** Continue the held turn on `reply`, the generation that answers the tool calls. */
  adopt(reply: SpeechHandle): boolean {
    const held = this.held;
    if (held === undefined) return false;
    clearTimeout(held.timer);
    this.held = undefined;
    reply._continueAgentTurn(held.carry, held.from, 'tool_reply');
    return true;
  }

  /** End the held turn, if any: no generation is coming for it. */
  end(): void {
    const held = this.held;
    if (held === undefined) return;
    clearTimeout(held.timer);
    this.held = undefined;
    endCarriedAgentTurn(held.carry);
  }
}

export class AgentActivity implements RecognitionHooks {
  agent: Agent;
  agentSession: AgentSession;

  private started = false;
  private closed = false;
  private audioRecognition?: AudioRecognition;
  private realtimeSession?: RealtimeSession;
  private realtimeOnEnterScopes = new Set<{ toolsUpdated: boolean }>();
  private realtimeSpans?: Map<string, Span>; // Maps response_id to OTEL span for metrics recording
  private turnDetectionMode?: TurnDetectionMode;
  private rtTurnDetectionEnabled = false;
  private rtOverlappingSpeechEnabled = false;
  private logger = log();
  private _schedulingPaused = true;
  private newTurnsBlocked = false;
  private _authorizationPaused = false;
  private _drainBlockedTasks: Set<Task<any>> = new Set();
  private _currentSpeech?: SpeechHandle;
  private activeAgentStateLease?: AgentStateLease;
  private speechQueue: Heap<[number, number, SpeechHandle]>; // [priority, timestamp, speechHandle]
  private userSilenceEvent = new Event();
  private q_updated: Future<void, never>;
  // resolved each time mainTask clears _currentSpeech, so idle waiters can sleep until then
  private currentSpeechCleared = new Future<void, never>();
  private speechTasks: Set<Task<void>> = new Set();
  // Handles whose TTS playout has finished but whose tool execution is still running.
  // Tracking them lets interrupt() reach handles that are no longer _currentSpeech but
  // still own an in-flight tool call (which may have scheduled further speech handles).
  private _backgroundSpeeches: Set<SpeechHandle> = new Set();
  // Placeholder used to hold a RunResult open while waiting for a realtime
  // model to auto-generate a tool reply (autoToolReplyGeneration=true).
  private pendingAutoToolReplyFut?: Future<void, never>;
  private autoToolReplyTurn = new AutoToolReplyTurnHold();
  private realtimeUserTurnCount = 0;
  private lock = new Mutex();
  private inlineTaskLock = new Mutex();
  // held from reading the realtime session's context to updating it: a session deletes the
  // items an update leaves out, so an update built from a stale copy would undo another
  private realtimeChatCtxLock = new Mutex();
  private unheardResults = new _UnheardResults();
  private audioStream = new MultiInputStream<AudioFrame>();
  private audioStreamId?: string;
  private readonly inputDeltaTracker = new inputDelta.InputDeltaTracker();

  // default to null as None, which maps to the default provider tool choice value
  private toolChoice: ToolChoice | null = null;
  /** The reply whose own tool choice the realtime session has now. */
  private realtimeToolChoiceOverride?: { toolChoice: ToolChoice | null };
  private _preemptiveGeneration?: PreemptiveGeneration;
  private _preemptiveGenerationCount = 0;
  private _toolsetsSetup = false;
  // True only during the initial, awaited `setupToolsets()` window. While set, a toolset that
  // pushes tools synchronously from its `setup()` must NOT trigger a callback-driven
  // `AgentConfigUpdate`: those tools are already captured by the post-setup re-flatten and the
  // initial `AgentConfigUpdate` recorded in `_startSession`, so firing here would duplicate it.
  private _suppressToolsetConfigUpdate = false;
  private readonly closeAbort = new AbortController();
  private interruptionDetector?: AdaptiveInterruptionDetector;
  private isInterruptionDetectionEnabled: boolean;
  private pendingInterruption?: OverlappingSpeechEvent;
  private audioActivityInterruptionInProgress = false;
  private isInterruptionByAudioActivityEnabled: boolean;
  private isDefaultInterruptionByAudioActivityEnabled: boolean;

  /**
   * Validated turn detection for this activity. Equals `this.turnDetection`
   * except when an `BaseStreamingTurnDetector` instance fails the runtime preconditions
   * (no VAD, or RealtimeModel with server-side turn detection enabled), in
   * which case it is downgraded to `undefined` and a warning is logged.
   */
  private _resolvedTurnDetection: TurnDetectionMode | undefined;

  // for false interruption handling
  private pausedSpeech?: PausedSpeechInfo;
  private falseInterruptionTimer?: NodeJS.Timeout;
  // The timeout elapsed while a turn decision was still open; the resume waits on it.
  private falseInterruptionPending = false;
  private cancelSpeechPauseTask?: Promise<void>;
  private userTurnExceededLocked = false;
  private userTurnExceededTask?: Task<void>;

  private readonly onRealtimeGenerationCreated = (ev: GenerationCreatedEvent): void =>
    this.onGenerationCreated(ev);

  private readonly onRealtimeInputSpeechStarted = (ev: InputSpeechStartedEvent): void =>
    this.onInputSpeechStarted(ev);

  private readonly onRealtimeInputSpeechStopped = (ev: InputSpeechStoppedEvent): void =>
    this.onInputSpeechStopped(ev);

  private readonly onRealtimeInputAudioTranscriptionCompleted = (
    ev: InputTranscriptionCompleted,
  ): void => this.onInputAudioTranscriptionCompleted(ev);

  private readonly onModelError = (ev: RealtimeModelError | STTError | TTSError | LLMError): void =>
    this.onError(ev);

  private readonly onInterruptionMetricsCollected = (ev: InterruptionMetrics): void => {
    this.agentSession._usageCollector.collect(ev);
    const usage = this.agentSession.usage;
    this.agentSession.emit(
      AgentSessionEventTypes.MetricsCollected,
      createMetricsCollectedEvent({ metrics: ev }),
    );
    this.agentSession.emit(
      AgentSessionEventTypes.SessionUsageUpdated,
      createSessionUsageUpdatedEvent({ usage }),
    );
  };

  private readonly onInterruptionError = (ev: InterruptionDetectionError): void => {
    if (!ev.recoverable) {
      this.fallbackToVadInterruption(ev);
    }
  };

  /** @internal */
  _mainTask?: Task<void>;
  _onEnterTask?: Task<void>;
  _onExitTask?: Task<void>;
  _userTurnCompletedTask?: Task<void>;
  _toolExecutor: ToolExecutor;

  /** @internal */
  _addUnheardResults(items: FunctionCallOutput[]): void {
    this.unheardResults.add(items);
  }

  private async onRealtimeReplyEnded(
    reply: UnheardReply,
    text: string,
    interrupted: boolean,
    realtimeSession: RealtimeSession,
  ): Promise<void> {
    const note = this.unheardResults.onReplyEnded(reply, text, interrupted);
    if (note === undefined) return;

    const unlock = await this.realtimeChatCtxLock.lock();
    try {
      if (this.realtimeSession !== realtimeSession) return;
      await realtimeSession._sendUnheardResultsNote(this.agent._chatCtx, note);
    } catch (error) {
      this.logger.warn({ error }, 'failed to note unheard results');
    } finally {
      unlock();
    }
  }

  constructor(agent: Agent, agentSession: AgentSession) {
    this.agent = agent;
    this.agentSession = agentSession;
    // counted from construction, which precedes the previous activity's close during a handoff
    retainTts(this.tts);

    /**
     * Custom comparator to prioritize speech handles with higher priority
     * - Prefer higher priority
     * - Prefer earlier timestamp (so calling a sequence of generateReply() will execute in FIFO order)
     */
    this.speechQueue = new Heap<[number, number, SpeechHandle]>(([p1, t1, _], [p2, t2, __]) => {
      return p1 === p2 ? t1 - t2 : p2 - p1;
    });
    this.q_updated = new Future();
    this._toolExecutor = new ToolExecutor({
      owningActivity: this,
      asyncToolOptions: this.agent._asyncToolOptions ?? this.agentSession._asyncToolOptions,
    });

    // a duplex model has no text modality, and the adapter resolves each reply from the audio
    // the model produces; without audio a text simulation would only time out on turn one
    if (this.agentSession._textOnly && this.llm instanceof DuplexRealtimeAdapter) {
      throw new Error(
        'a DuplexModel speaks only through audio, so it cannot run under a text simulation; run `lk agent simulate audio` instead',
      );
    }

    if (
      this.llm instanceof RealtimeModel &&
      this.agentSession.sessionOptions.recordingOptions.audio &&
      this.agentSession._redactionEnabled &&
      !this.agentSession._warnedRealtimeAudioRedaction
    ) {
      this.logger.warn(
        'RealtimeModel user turns lack complete speech timestamps, so audio redaction may be inaccurate; disable audio recording to prevent redaction leak',
      );
      this.agentSession._warnedRealtimeAudioRedaction = true;
    }

    this.rtTurnDetectionEnabled = this.resolveRealtimeTurnDetectionEnabled();
    this._resolvedTurnDetection = this._resolveTurnDetection(this.turnDetection);
    this.rtOverlappingSpeechEnabled =
      this.llm instanceof RealtimeModel &&
      this.rtTurnDetectionEnabled &&
      this.llm.capabilities.supportsOverlappingSpeech === true;
    this.turnDetectionMode =
      typeof this._resolvedTurnDetection === 'string' ? this._resolvedTurnDetection : undefined;

    if (this.turnDetectionMode === 'vad' && this.vad === undefined) {
      this.logger.warn(
        'turnDetection is set to "vad", but no VAD model is provided, ignoring the turnDetection setting',
      );
      this.turnDetectionMode = undefined;
    }

    if (this.turnDetectionMode === 'stt' && this.stt === undefined) {
      this.logger.warn(
        'turnDetection is set to "stt", but no STT model is provided, ignoring the turnDetection setting',
      );
      this.turnDetectionMode = undefined;
    }

    if (this.llm instanceof RealtimeModel) {
      if (this.rtTurnDetectionEnabled && !this.allowInterruptions) {
        this.logger.warn(
          { hint: 'disable server-side turn detection and configure VAD on AgentSession' },
          'server-side turn detection requires interruptions',
        );
      }

      if (this.turnDetectionMode === 'realtime_llm' && !this.rtTurnDetectionEnabled) {
        this.logger.warn(
          'turnDetection is set to "realtime_llm", but the LLM is not a RealtimeModel or the server-side turn detection is not supported/enabled, ignoring the turnDetection setting',
        );
        this.turnDetectionMode = undefined;
      }

      if (this.turnDetectionMode === 'stt') {
        this.logger.warn(
          'turnDetection is set to "stt", but the LLM is a RealtimeModel, ignoring the turnDetection setting',
        );
        this.turnDetectionMode = undefined;
      }

      if (
        this.turnDetectionMode &&
        this.turnDetectionMode !== 'realtime_llm' &&
        this.rtTurnDetectionEnabled
      ) {
        this.logger.warn(
          { turnDetection: this.turnDetectionMode },
          'ignoring the session turnDetection setting because the realtime model uses server-side turn detection',
        );
        this.turnDetectionMode = undefined;
      }

      // fallback to VAD if server side turn detection is disabled and the
      // user explicitly supplied a VAD. The bundled-default VAD is treated
      // as absent here so behavior matches "no vad passed" sessions.
      if (
        !this.rtTurnDetectionEnabled &&
        this.vad &&
        !this.usingDefaultVad &&
        this.turnDetectionMode === undefined
      ) {
        this.turnDetectionMode = 'vad';
      }
    } else if (this.turnDetectionMode === 'realtime_llm') {
      this.logger.warn(
        'turnDetection is set to "realtime_llm", but the LLM is not a RealtimeModel',
      );
      this.turnDetectionMode = undefined;
    }

    if (
      !this.vad &&
      this.stt &&
      !this.stt.capabilities.streaming &&
      this.llm instanceof LLM &&
      this.allowInterruptions &&
      this.turnDetectionMode === undefined
    ) {
      this.logger.warn(
        { hint: 'enable VAD on AgentSession' },
        'VAD is disabled; interruptions may be slower with a non-streaming STT',
      );
    }

    this.interruptionDetector = this.resolveInterruptionDetector();
    this.isInterruptionDetectionEnabled = !!this.interruptionDetector;

    // this allows taking over audio interruption temporarily until interruption is detected
    // by default is is ture unless turnDetection is manual or realtime_llm
    this.isInterruptionByAudioActivityEnabled =
      this.turnDetectionMode !== 'manual' && this.turnDetectionMode !== 'realtime_llm';

    this.isDefaultInterruptionByAudioActivityEnabled = this.isInterruptionByAudioActivityEnabled;
    this.userSilenceEvent.set();
  }

  async start(options?: {
    reuseResources?: ReusableResources;
    /** Parent for `start_agent_activity`: the session's startup bar, or a handoff span. */
    traceContext?: Context;
  }): Promise<void> {
    const unlock = await this.lock.lock();
    try {
      await this._startSession({
        spanName: 'start_agent_activity',
        runOnEnter: true,
        reuseResources: options?.reuseResources,
        traceContext: options?.traceContext,
      });
    } finally {
      unlock();
    }
  }

  async resume(options?: {
    reuseResources?: ReusableResources;
    /** Parent for `resume_agent_activity`: a handoff span; else the session. */
    traceContext?: Context;
  }): Promise<void> {
    const unlock = await this.lock.lock();
    try {
      await this._startSession({
        spanName: 'resume_agent_activity',
        runOnEnter: false,
        reuseResources: options?.reuseResources,
        traceContext: options?.traceContext,
      });
    } finally {
      unlock();
    }
  }

  private async _startSession(options: {
    spanName: 'start_agent_activity' | 'resume_agent_activity';
    runOnEnter: boolean;
    reuseResources?: ReusableResources;
    traceContext?: Context;
  }): Promise<void> {
    const { spanName, runOnEnter, reuseResources } = options;
    this._prewarmModels();
    const parentContext = options.traceContext ?? this.agentSession.rootSpanContext ?? ROOT_CONTEXT;
    const startSpan = tracer.startSpan({
      name: spanName,
      attributes: { [traceTypes.ATTR_AGENT_LABEL]: this.agent.id },
      context: parentContext,
    });
    genAI.setAgentAttributes(startSpan, {
      operation: traceTypes.GenAIOperationName.CREATE_AGENT,
      agentName: this.agent.id,
      model: this.llm?.model,
      provider: this.llm?.provider,
    });

    this.agent._agentActivity = this;

    try {
      await this._startSessionImpl({ startSpan, parentContext, runOnEnter, reuseResources });
    } catch (error) {
      recordException(startSpan, error instanceof Error ? error : new Error(String(error)));
      throw error;
    } finally {
      // a failed start (a toolset that would not set up, a realtime session that would not
      // configure) ends the span too, or it would never export
      startSpan.end();
    }
  }

  private async _startSessionImpl({
    startSpan,
    parentContext,
    runOnEnter,
    reuseResources,
  }: {
    startSpan: Span;
    parentContext: Context;
    runOnEnter: boolean;
    reuseResources?: ReusableResources;
  }): Promise<void> {
    // detached: MCP servers connect here and their tasks live on; a current span would become
    // the parent of whatever those tasks emit later
    await tracer.detachedSpan(() => this.setupToolsets(), {
      name: 'setup_toolsets',
      context: trace.setSpan(parentContext, startSpan),
    });

    if (this.llm instanceof RealtimeModel) {
      const rtReused = reuseResources?.rtSession !== undefined;

      removeInstructions(this.agent._chatCtx);

      if (rtReused) {
        this.logger.debug('reusing realtime session from previous activity');
        this.realtimeSession = reuseResources!.rtSession;
        reuseResources!.rtSession = undefined; // ownership transferred

        // clear any stale audio/generation state
        await this.realtimeSession!.interrupt();
        await this.realtimeSession!.clearAudio();
      } else {
        // Pass the initial configuration at creation. A provider that sends it in the connection
        // handshake (Gemini Live) then connects once, and _updateSession below changes nothing.
        this.realtimeSession = this.llm.session({
          turnDetectionDisabled: !this.rtTurnDetectionEnabled,
          instructions: renderInstructions(this.agent.instructions),
          chatCtx: this.agent.chatCtx,
          tools: this.tools,
        });
      }

      this.realtimeSpans = new Map<string, Span>();
      this.realtimeSession!.on('generation_created', this.onRealtimeGenerationCreated);
      this.realtimeSession!.on('input_speech_started', this.onRealtimeInputSpeechStarted);
      this.realtimeSession!.on('input_speech_stopped', this.onRealtimeInputSpeechStopped);
      this.realtimeSession!.on(
        'input_audio_transcription_completed',
        this.onRealtimeInputAudioTranscriptionCompleted,
      );
      this.realtimeSession!.on('metrics_collected', this.onMetricsCollected);
      this.realtimeSession!.on('error', this.onModelError);

      // the fallback session drives interrupt/generateReply through AgentSession on swap
      if (this.realtimeSession instanceof RealtimeFallbackSession) {
        this.realtimeSession._agentSession = this.agentSession;
      }

      // skip the update if the session is reused and no mid-session update is supported
      // this means the content is the same as the previous session
      const capabilities = this.llm.capabilities;
      try {
        const realtimeInstructions =
          !rtReused || capabilities.midSessionInstructionsUpdate
            ? renderInstructions(this.agent.instructions)
            : undefined;
        await this.realtimeSession!._updateSession(
          realtimeInstructions,
          !rtReused || capabilities.midSessionChatCtxUpdate ? this.agent.chatCtx : undefined,
          !rtReused || capabilities.midSessionToolsUpdate ? this.tools : undefined,
        );
      } catch (error) {
        if (this.realtimeSession instanceof DuplexRealtimeSession) {
          if (this.agentSession._started) {
            this.onError({
              type: 'realtime_model_error',
              timestamp: Date.now(),
              label: this.llm.label(),
              error:
                error instanceof Error ? error : new RealtimeError('duplex configuration failed'),
              recoverable: false,
            });
          }
          throw error;
        }
        this.logger.error({ error }, 'failed to update realtime session');
      }

      if (!capabilities.audioOutput && !this.tts && this.agentSession.output.audio) {
        this.logger.error(
          { hint: 'enable the realtime model audio modality or configure TTS' },
          'cannot produce agent audio with this realtime model without TTS',
        );
      }
    } else if (this.llm instanceof LLM) {
      try {
        updateInstructions({
          chatCtx: this.agent._chatCtx,
          instructions: this.agent.instructions,
          addIfMissing: true,
        });
      } catch (error) {
        this.logger.error({ error: error }, 'failed to update the instructions');
      }
    }

    const initialToolCtx = this.tools;
    const initialTools = Object.keys(initialToolCtx.functionTools);
    if (runOnEnter && (this.agent.instructions || initialTools.length > 0)) {
      const initialConfig = new AgentConfigUpdate({
        instructions: this.agent.instructions,
        toolsAdded: initialTools.length > 0 ? initialTools : undefined,
      });
      this.agent._chatCtx.insert(initialConfig);
      this.agentSession.history.insert(initialConfig);
    }

    // metrics and error handling
    if (this.llm instanceof LLM) {
      this.llm.on('metrics_collected', this.onMetricsCollected);
      this.llm.on('error', this.onModelError);
    }

    if (this.stt instanceof STT) {
      this.stt.on('metrics_collected', this.onMetricsCollected);
      this.stt.on('error', this.onModelError);
    }

    if (this.tts instanceof TTS) {
      this.tts.on('metrics_collected', this.onMetricsCollected);
      this.tts.on('error', this.onModelError);
    }

    if (this.vad instanceof VAD) {
      this.vad.on('metrics_collected', this.onMetricsCollected);
    }

    if (this._resolvedTurnDetection instanceof BaseStreamingTurnDetector) {
      this._resolvedTurnDetection.on('metrics_collected', this.onMetricsCollected);
    }

    // keyterm detection runs its own LLM, surface its usage
    this.agentSession._keytermDetector.on('metrics_collected', this.onMetricsCollected);

    if (this.stt instanceof STT) {
      // bind the session's keyterm detector to this activity's STT (detection uses its
      // own LLM, configured via keytermsOptions, not the agent's)
      this.agentSession._keytermDetector.start(this.agentSession, this.stt);

      // forward conversation turns to STTs that consume context natively; gated by the
      // STT's own capability (toggled via the STT's args). stateless and activity-scoped,
      // so it lives here rather than in the detector.
      if (this.stt.capabilities.chatContext) {
        this.agentSession.on(
          AgentSessionEventTypes.ConversationItemAdded,
          this.pushConversationItemToStt,
        );
      }
    }

    // Bundled-default VAD is treated as absent when the RealtimeModel does
    // its own server-side turn detection — the realtime session is already
    // canonical and an extra audio pipeline would just pay the native model
    // load for no behavioral gain. User-supplied VADs still flow through
    // (e.g. when the user wants adaptive interruption).
    const realtimeUsesServerVad = this.llm instanceof RealtimeModel && this.rtTurnDetectionEnabled;
    const recognitionVad = this.usingDefaultVad && realtimeUsesServerVad ? undefined : this.vad;

    // as python passes them (a fallback adapter reports the instance expected to serve next)
    const sttIdent = sttIdentity(this.stt);
    this.audioRecognition = new AudioRecognition({
      recognitionHooks: this,
      // Disable stt node if stt is not provided
      stt: this.stt ? (...args) => this.agent.sttNode(...args) : undefined,
      isClosing: () => this.agentSession._closing,
      onSttError: (error) =>
        this.onError({
          type: 'stt_error',
          timestamp: Date.now(),
          label: this.stt?.label ?? 'sttNode',
          error,
          recoverable: false,
        }),
      vad: recognitionVad,
      turnDetector:
        typeof this._resolvedTurnDetection === 'string' ? undefined : this._resolvedTurnDetection,
      turnDetectionMode: this.turnDetectionMode,
      interruptionDetection: this.interruptionDetector,
      backchannelBoundary:
        this.agentSession.sessionOptions.turnHandling.interruption.backchannelBoundary,
      endpointing: createEndpointing(this.endpointingOpts),
      userTurnLimit: this.agentSession.sessionOptions.turnHandling.userTurnLimit,
      rootSpanContext: this.agentSession.rootSpanContext,
      sttModel: sttIdent.model,
      sttProvider: sttIdent.provider,
      sttIdentity: () => sttIdentity(this.stt),
      sttAlignedTranscript: Boolean(this.stt?.capabilities.alignedTranscript),
      getLinkedParticipant: () => this.agentSession._roomIO?.linkedParticipant,
      shouldDiscardAudioForStt: () => this.shouldDiscardInputAudio(),
      transcriptionTimeout: this.agentSession.sessionOptions.transcriptionTimeout,
    });

    const sttPipeline = reuseResources?.sttPipeline;
    const turnDetectorStream = reuseResources?.turnDetectorStream;
    if (sttPipeline) {
      this.logger.debug('reusing STT pipeline from previous activity');
    }
    if (turnDetectorStream) {
      this.logger.debug('reusing turn detector stream from previous activity');
    }
    await this.audioRecognition.start({
      sttPipeline,
      turnDetectorStream,
    });
    if (reuseResources) {
      // ownership transferred to the new AudioRecognition
      reuseResources.sttPipeline = undefined;
      reuseResources.turnDetectorStream = undefined;
    }

    this.started = true;
    this._resumeSchedulingTask();

    if (runOnEnter) {
      this._onEnterTask = this.createSpeechTask({
        taskFn: () =>
          onEnterStorage.run({ session: this.agentSession, agent: this.agent }, () =>
            tracer.startActiveSpan(async () => this.agent.onEnter(), {
              name: 'on_enter',
              context: trace.setSpan(ROOT_CONTEXT, startSpan),
              attributes: { [traceTypes.ATTR_AGENT_LABEL]: this.agent.id },
            }),
          ),
        inlineTask: true,
        name: 'AgentActivity_onEnter',
      });
    }
  }

  async _detachReusableResources(newActivity: AgentActivity): Promise<ReusableResources> {
    const resources: ReusableResources = {};
    try {
      // stt pipeline; only reuse with the default sttNode, a custom override may
      // access the old session/activity inside the yield loop after detach
      if (
        this.audioRecognition &&
        this.stt &&
        newActivity.stt &&
        this.stt === newActivity.stt &&
        this.agent._usesDefaultSttNode() &&
        newActivity.agent._usesDefaultSttNode()
      ) {
        resources.sttPipeline = await this.audioRecognition.detachSttPipeline();
      }

      // reuse the turn detector stream during a handoff whenever we can
      if (
        this.audioRecognition &&
        this._resolvedTurnDetection instanceof BaseStreamingTurnDetector &&
        this._resolvedTurnDetection === newActivity._resolvedTurnDetection
      ) {
        resources.turnDetectorStream = this.audioRecognition.detachTurnDetector();
      }

      // rt session
      if (
        this.realtimeSession &&
        this.llm instanceof RealtimeModel &&
        this.llm === newActivity.llm
      ) {
        const capabilities = this.llm.capabilities;

        // context update is supported or chat context is equivalent
        let reusable =
          capabilities.midSessionChatCtxUpdate ||
          this.realtimeSession.chatCtx
            .copy({ excludeInstructions: true, excludeHandoff: true, excludeConfigUpdate: true })
            .isEquivalent(
              newActivity.agent.chatCtx.copy({
                excludeInstructions: true,
                excludeHandoff: true,
                excludeConfigUpdate: true,
              }),
            );

        // instructions update is supported or instructions are the same
        reusable =
          reusable &&
          (capabilities.midSessionInstructionsUpdate ||
            instructionsEqual(this.agent.instructions, newActivity.agent.instructions));

        // tools update is supported or tools are the same
        reusable =
          reusable && (capabilities.midSessionToolsUpdate || this.tools.equals(newActivity.tools));

        // the session was created with this activity's server-side turn detection setting
        reusable = reusable && this.rtTurnDetectionEnabled === newActivity.rtTurnDetectionEnabled;

        if (reusable) {
          // detach: remove event listeners but don't close the session
          this.realtimeSession.off('generation_created', this.onRealtimeGenerationCreated);
          this.realtimeSession.off('input_speech_started', this.onRealtimeInputSpeechStarted);
          this.realtimeSession.off('input_speech_stopped', this.onRealtimeInputSpeechStopped);
          this.realtimeSession.off(
            'input_audio_transcription_completed',
            this.onRealtimeInputAudioTranscriptionCompleted,
          );
          this.realtimeSession.off('metrics_collected', this.onMetricsCollected);
          this.realtimeSession.off('error', this.onModelError);
          if (this.realtimeSession instanceof RealtimeFallbackSession) {
            this.realtimeSession._agentSession = undefined;
          }
          resources.rtSession = this.realtimeSession;
          this.realtimeSession = undefined; // prevent _closeSessionResources from closing it
        }
      }
    } catch (error) {
      await cleanupReusableResources(resources, this.logger);
      throw error;
    }

    return resources;
  }

  get currentSpeech(): SpeechHandle | undefined {
    return this._currentSpeech;
  }

  get interruptionByAudioActivityEnabled(): boolean {
    return this.isInterruptionByAudioActivityEnabled;
  }

  set interruptionByAudioActivityEnabled(enabled: boolean) {
    this.audioRecognition?.cancelBackchannelBoundary();
    this.isInterruptionByAudioActivityEnabled =
      enabled && this.isDefaultInterruptionByAudioActivityEnabled;
  }

  get vad(): VAD | undefined {
    if (this.agentSession._textOnly) {
      return undefined;
    }
    return this.agent._vad !== undefined ? this.agent._vad ?? undefined : this.agentSession.vad;
  }

  /**
   * True iff the effective VAD for this activity is the framework-auto-provisioned
   * default. False when the user passed `vad=` to either the agent or the
   * session, even if the value happens to be the same silero model.
   */
  get usingDefaultVad(): boolean {
    if (this.agent._vad !== undefined) {
      return false;
    }
    return this.agentSession._usingDefaultVad;
  }

  get stt(): STT | undefined {
    if (this.agentSession._textOnly) {
      return undefined;
    }
    return this.agent._stt !== undefined ? this.agent._stt ?? undefined : this.agentSession.stt;
  }

  get llm(): LLM | RealtimeModel | undefined {
    return this.agent._llm !== undefined ? this.agent._llm ?? undefined : this.agentSession.llm;
  }

  get tts(): TTS | undefined {
    if (this.agentSession._textOnly) {
      return undefined;
    }
    return this.agent._tts !== undefined ? this.agent._tts ?? undefined : this.agentSession.tts;
  }

  get tools(): ToolContext {
    const tools: ToolContextEntry[] = [
      ...this.agentSession.toolCtx.tools,
      ...this.agent.toolCtx.tools,
    ];
    if (hasCancellableTool(tools)) {
      tools.push(cancelTaskTool, getRunningTasksTool);
    }
    return new ToolContext(tools);
  }

  get schedulingPaused(): boolean {
    return this._schedulingPaused;
  }

  /** @internal */
  blockNewTurns(): void {
    this.newTurnsBlocked = true;
  }

  pauseReplyAuthorization(): void {
    this._authorizationPaused = true;
    this.wakeupMainTask();
  }

  resumeReplyAuthorization(): void {
    if (!this._authorizationPaused) {
      return;
    }

    this._authorizationPaused = false;
    this.wakeupMainTask();
  }

  get realtimeLLMSession(): RealtimeSession | undefined {
    return this.realtimeSession;
  }

  get allowInterruptions(): boolean {
    return (
      this.agent.turnHandling?.interruption?.enabled ??
      this.agentSession.sessionOptions.turnHandling.interruption.enabled
    );
  }

  get useTtsAlignedTranscript(): boolean {
    // Agent setting takes precedence over session setting
    return this.agent.useTtsAlignedTranscript ?? this.agentSession.useTtsAlignedTranscript;
  }

  get turnDetection(): TurnDetectionMode | undefined {
    return this.agent.turnHandling?.turnDetection ?? this.agentSession.turnDetection;
  }

  get turnHandling() {
    return this.agent.turnHandling ?? this.agentSession.sessionOptions.turnHandling;
  }

  /**
   * Endpointing options resolved for this activity. Sparse session overrides
   * and the agent's own endpointing keys are merged, then defaults are filled
   * in based on this activity's resolved turn detector — so a streaming
   * ("audio model") detector uses the tighter streaming defaults while a
   * non-streaming agent in the same session keeps the legacy defaults.
   */
  get endpointingOpts(): EndpointingOptions {
    return resolveEndpointing(
      {
        ...this.agentSession.sessionOptions.turnHandling.endpointingOverrides,
        ...(this.agent.turnHandling?.endpointing ?? {}),
      },
      this._resolvedTurnDetection,
    );
  }

  // get minEndpointingDelay(): number {
  //   return (
  //     this.agent.turnHandling?.endpointing?.minDelay ??
  //     this.agentSession.sessionOptions.turnHandling.endpointing.minDelay
  //   );
  // }

  get maxEndpointingDelay(): number {
    // resolves to the fixed value for this activity's detector, not the dynamic one
    return this.endpointingOpts.maxDelay;
  }

  get toolCtx(): ToolContext {
    return this.tools;
  }

  /** @internal */
  get inputStartedAt() {
    return this.audioRecognition?.inputStartedAt;
  }

  async updateChatCtx(chatCtx: ChatContext): Promise<void> {
    chatCtx = chatCtx.copy({ toolCtx: this.toolCtx });

    this.agent._chatCtx = chatCtx;

    if (this.realtimeSession) {
      removeInstructions(chatCtx);
      const unlock = await this.realtimeChatCtxLock.lock();
      try {
        await this.realtimeSession?.updateChatCtx(chatCtx);
      } finally {
        unlock();
      }
    } else {
      updateInstructions({
        chatCtx,
        instructions: this.agent.instructions,
        addIfMissing: true,
      });
    }
  }

  async updateInstructions(instructions: string | Instructions): Promise<void> {
    this.agent._instructions = instructions;

    const configUpdate = new AgentConfigUpdate({ instructions });
    this.agent._chatCtx.insert(configUpdate);
    this.agentSession.history.insert(configUpdate);

    if (this.realtimeSession) {
      await this.realtimeSession.updateInstructions(renderInstructions(instructions));
    } else {
      updateInstructions({
        chatCtx: this.agent._chatCtx,
        instructions,
        addIfMissing: true,
      });
    }
  }

  /**
   * Resolve the session's expressive setting. Returns `undefined` if disabled.
   *
   * Expressive mode requires three things, checked cheapest-first because this runs once
   * per speech segment:
   * - the session opted in.
   * - a TTS that declares a markup dialect. Without one no markers can appear, and
   *   xml-aware chunking would re-introduce the stray-`<` streaming stall for nothing.
   *   Asked via `markup.supported` rather than by rendering `llmInstructions()` and
   *   testing it for `undefined`: the blocks are several kilobytes, and every ordinary
   *   session would build and discard one per turn.
   * - something to *lower* those markers, or the TTS speaks them aloud. Guaranteed only
   *   where the framework owns the input path: the gateway TTS's own stream
   *   ({@link inference.TTS}), and the `tts.StreamAdapter` wrapping every non-streaming
   *   TTS. A natively streaming plugin owns its own input task — several declare a dialect
   *   today without lowering anything. A `StreamAdapter` handed in directly is streaming
   *   only at its surface; inside it is that same lowering path, so it is exempt.
   *
   * @internal
   */
  _resolveExpressiveOptions(): ExpressiveOptions | undefined {
    // An agent-level `expressive` (including `false`) overrides the session setting.
    const expr =
      this.agent.expressive !== undefined ? this.agent.expressive : this.agentSession._expressive;
    if (!expr && typeof expr !== 'object') {
      return undefined;
    }

    if (
      !this.tts ||
      !this.tts.markup.supported ||
      (this.tts.capabilities.streaming &&
        !(this.tts instanceof InferenceTTS || this.tts instanceof TTSStreamAdapter))
    ) {
      return undefined;
    }
    // speechSteering renders per-provider delivery guidelines on top of the
    // provider-agnostic default; explicit templates override
    return resolveExpressiveOptions(typeof expr === 'object' ? expr : {}, {
      providerKey: this.tts.markup.providerKey,
      defaults: DEFAULT_EXPRESSIVE_OPTIONS,
    });
  }

  /** Inject the TTS markup guide into the chat context. */
  private injectExpressiveInstructions(
    chatCtx: ChatContext,
    options: ExpressiveOptions,
    speechHandle: SpeechHandle | undefined,
  ): void {
    const turnModality = speechHandle?.inputDetails.modality;

    const ttsInstructions = this.tts?.markup.llmInstructions({
      speechSteering: options.speechSteering,
    });
    if (!ttsInstructions) return;

    const template = options.ttsInstructionsTemplate ?? '';
    const raw = renderInstructions(template, turnModality);

    if (
      !raw.includes(TTS_INSTRUCTIONS_PLACEHOLDER) &&
      !this.agentSession._warnedExpressiveTemplate
    ) {
      // The placeholder is the only channel the provider's markup vocabulary has. Without
      // it the model is never taught the tags, yet the rest of the pipeline still runs as
      // if it were: xml-aware chunking, markup conversion on the audio path, and markup
      // stripping in the transcript sinks. Not an error — a template may legitimately
      // hardcode the vocabulary — but silently shipping expressive with no guide is far
      // more often a mistake.
      this.agentSession._warnedExpressiveTemplate = true;
      this.logger.warn(
        {
          placeholder: TTS_INSTRUCTIONS_PLACEHOLDER,
          hint: 'include the placeholder in expressive.ttsInstructionsTemplate or supply markup rules in the template',
        },
        'expressive TTS instructions are missing the markup guide placeholder',
      );
    }

    const rendered = raw.replaceAll(TTS_INSTRUCTIONS_PLACEHOLDER, ttsInstructions);
    if (rendered.trim()) {
      // keyed message: re-injection replaces last turn's guide instead of stacking
      // copies, and an expressive-off turn removes it again
      updateExpressiveInstructions(chatCtx, { text: rendered });
      // latch: a later expressive-off turn (or a handoff to a TTS without a markup
      // dialect) needs to know markup may be sitting in history
      this.agentSession._expressiveEverActive = true;
    }
  }

  async updateTools(tools: ToolContextLike<any>): Promise<void> {
    const oldToolCtx = this.agent._toolCtx;
    const oldToolNames = new Set(Object.keys(oldToolCtx.functionTools));
    const oldToolsets = oldToolCtx.toolsets;
    const newToolCtx = toToolContext(tools);
    const newToolsets = newToolCtx.toolsets;
    const addedToolsets = newToolsets.filter((ts) => !oldToolsets.includes(ts));
    const removedToolsets = oldToolsets.filter((ts) => !newToolsets.includes(ts));

    // Resolve added factory toolsets before re-flattening, so their tools are included in the
    // advertised set (newToolNames is computed below, after resolution).
    await this.setupToolsetList(addedToolsets);
    newToolCtx.updateTools(newToolCtx.tools);
    const newToolNames = new Set(Object.keys(newToolCtx.functionTools));
    const toolsAdded = [...newToolNames].filter((name) => !oldToolNames.has(name));
    const toolsRemoved = [...oldToolNames].filter((name) => !newToolNames.has(name));

    this.agent._toolCtx = newToolCtx;
    await this.closeToolsetList(removedToolsets);

    if (toolsAdded.length > 0 || toolsRemoved.length > 0) {
      const configUpdate = new AgentConfigUpdate({
        toolsAdded: toolsAdded.length > 0 ? toolsAdded : undefined,
        toolsRemoved: toolsRemoved.length > 0 ? toolsRemoved : undefined,
      });
      this.agent._chatCtx.insert(configUpdate);
      this.agentSession.history.insert(configUpdate);
    }

    await this.updateRealtimeTools();

    if (this.llm instanceof LLM) {
      // for realtime LLM, we assume the server will remove unvalid tool messages
      await this.updateChatCtx(this.agent._chatCtx.copy({ toolCtx: newToolCtx }));
    }
  }

  async updateModels(options: AgentUpdateOptions): Promise<void> {
    if (
      options.llm !== undefined &&
      (options.llm instanceof RealtimeModel || this.llm instanceof RealtimeModel)
    ) {
      throw new Error(
        'cannot swap to or from a RealtimeModel while the agent is running, use AgentSession.updateAgent() instead',
      );
    }

    if (options.vad !== undefined && this.audioRecognition !== undefined) {
      this.audioRecognition.checkVadSilenceRequirement(undefined, options.vad ?? undefined);
    }

    const unlock = await this.lock.lock();
    try {
      if (this.closeAbort.signal.aborted || this.agent._agentActivity !== this) {
        return;
      }

      if (this._schedulingPaused || this.agentSession._activity !== this) {
        if (options.stt !== undefined) this.agent._stt = options.stt as STT | null;
        if (options.vad !== undefined) this.agent._vad = options.vad as VAD | null;
        if (options.llm !== undefined) this.agent._llm = options.llm as LLM | null;
        if (options.tts !== undefined) this.agent._tts = options.tts as TTS | null;
        return;
      }

      const previous = {
        stt: this.agent._stt,
        vad: this.agent._vad,
        llm: this.agent._llm,
        tts: this.agent._tts,
        resolvedStt: this.stt,
        resolvedVad: this.vad,
        resolvedLlm: this.llm,
        resolvedTts: this.tts,
      };
      const nextLlm = options.llm !== undefined ? options.llm ?? undefined : this.agentSession.llm;
      const nextTts = options.tts !== undefined ? options.tts ?? undefined : this.agentSession.tts;

      if (options.llm !== undefined && nextLlm instanceof LLM) {
        nextLlm.prewarm();
      }
      if (options.tts !== undefined && nextTts instanceof TTS) {
        nextTts.prewarm();
      }

      try {
        if (options.stt !== undefined) {
          const oldStt = this.stt;
          if (oldStt instanceof STT) {
            oldStt.off('metrics_collected', this.onMetricsCollected);
            oldStt.off('error', this.onModelError);
            this.agentSession.off(
              AgentSessionEventTypes.ConversationItemAdded,
              this.pushConversationItemToStt,
            );
          }

          this.agent._stt = options.stt as STT | null;
          const resolvedStt = this.stt;
          if (this.audioRecognition !== undefined) {
            await this.audioRecognition.updateStt(
              this.stt ? (...args) => this.agent.sttNode(...args) : undefined,
              {
                ...sttIdentity(resolvedStt),
                identity: () => sttIdentity(resolvedStt),
                alignedTranscript: Boolean(resolvedStt?.capabilities.alignedTranscript),
                resetContext: true,
              },
            );
          }
          this.agentSession._keytermDetector.swapStt(resolvedStt);

          if (resolvedStt instanceof STT) {
            resolvedStt.on('metrics_collected', this.onMetricsCollected);
            resolvedStt.on('error', this.onModelError);
            if (resolvedStt.capabilities.chatContext) {
              this.agentSession.on(
                AgentSessionEventTypes.ConversationItemAdded,
                this.pushConversationItemToStt,
              );
            }
          }
        }

        if (options.vad !== undefined) {
          const oldVad = this.vad;
          if (oldVad instanceof VAD) {
            oldVad.off('metrics_collected', this.onMetricsCollected);
          }

          this.agent._vad = options.vad as VAD | null;
          if (this.audioRecognition !== undefined) {
            await this.audioRecognition.updateVad(this.vad);
          }
          if (this.vad instanceof VAD) {
            this.vad.on('metrics_collected', this.onMetricsCollected);
          }
        }

        if (options.llm !== undefined) {
          const oldLlm = this.llm;
          if (oldLlm instanceof LLM) {
            oldLlm.off('metrics_collected', this.onMetricsCollected);
            oldLlm.off('error', this.onModelError);
          }

          this.agent._llm = options.llm as LLM | null;
          if (this.llm instanceof LLM) {
            this.llm.on('metrics_collected', this.onMetricsCollected);
            this.llm.on('error', this.onModelError);
          }
        }

        if (options.tts !== undefined) {
          const oldTts = this.tts;
          if (oldTts instanceof TTS) {
            oldTts.off('metrics_collected', this.onMetricsCollected);
            oldTts.off('error', this.onModelError);
          }

          this.agent._tts = options.tts as TTS | null;
          if (this.tts instanceof TTS) {
            this.tts.on('metrics_collected', this.onMetricsCollected);
            this.tts.on('error', this.onModelError);
          }
        }
      } catch (error) {
        const rollbackErrors: unknown[] = [];
        const failedStt = this.stt;
        const failedVad = this.vad;
        const failedLlm = this.llm;
        const failedTts = this.tts;

        if (failedStt instanceof STT) {
          failedStt.off('metrics_collected', this.onMetricsCollected);
          failedStt.off('error', this.onModelError);
        }
        if (failedVad instanceof VAD) {
          failedVad.off('metrics_collected', this.onMetricsCollected);
        }
        if (failedLlm instanceof LLM) {
          failedLlm.off('metrics_collected', this.onMetricsCollected);
          failedLlm.off('error', this.onModelError);
        }
        if (failedTts instanceof TTS) {
          failedTts.off('metrics_collected', this.onMetricsCollected);
          failedTts.off('error', this.onModelError);
        }
        this.agentSession.off(
          AgentSessionEventTypes.ConversationItemAdded,
          this.pushConversationItemToStt,
        );

        this.agent._stt = previous.stt;
        this.agent._vad = previous.vad;
        this.agent._llm = previous.llm;
        this.agent._tts = previous.tts;

        if (options.stt !== undefined) {
          try {
            await this.audioRecognition?.updateStt(
              previous.resolvedStt ? (...args) => this.agent.sttNode(...args) : undefined,
              {
                ...sttIdentity(previous.resolvedStt),
                identity: () => sttIdentity(previous.resolvedStt),
                alignedTranscript: Boolean(previous.resolvedStt?.capabilities.alignedTranscript),
                resetContext: true,
              },
            );
          } catch (rollbackError) {
            rollbackErrors.push(rollbackError);
          }
          try {
            this.agentSession._keytermDetector.swapStt(previous.resolvedStt);
          } catch (rollbackError) {
            rollbackErrors.push(rollbackError);
          }
        }
        if (options.vad !== undefined) {
          try {
            await this.audioRecognition?.updateVad(previous.resolvedVad);
          } catch (rollbackError) {
            rollbackErrors.push(rollbackError);
          }
        }

        if (previous.resolvedStt instanceof STT) {
          previous.resolvedStt.on('metrics_collected', this.onMetricsCollected);
          previous.resolvedStt.on('error', this.onModelError);
          if (previous.resolvedStt.capabilities.chatContext) {
            this.agentSession.on(
              AgentSessionEventTypes.ConversationItemAdded,
              this.pushConversationItemToStt,
            );
          }
        }
        if (previous.resolvedVad instanceof VAD) {
          previous.resolvedVad.on('metrics_collected', this.onMetricsCollected);
        }
        if (previous.resolvedLlm instanceof LLM) {
          previous.resolvedLlm.on('metrics_collected', this.onMetricsCollected);
          previous.resolvedLlm.on('error', this.onModelError);
        }
        if (previous.resolvedTts instanceof TTS) {
          previous.resolvedTts.on('metrics_collected', this.onMetricsCollected);
          previous.resolvedTts.on('error', this.onModelError);
        }

        if (rollbackErrors.length > 0) {
          this.logger.error(
            { error, rollbackErrors },
            'failed to completely roll back model update',
          );
        }
        throw error;
      }

      // the swap committed: this activity now uses the new TTS instead of the previous one
      if (options.tts !== undefined && previous.resolvedTts !== this.tts) {
        retainTts(this.tts);
        await releaseTts(previous.resolvedTts);
      }
    } finally {
      unlock();
    }
  }

  updateOptions(options: {
    endpointing?: EndpointingOptions;
    toolChoice?: ToolChoice | null;
    turnDetection?: TurnDetectionMode | null;
  }): void {
    const { endpointing, toolChoice, turnDetection } = options;
    const hasTurnDetection = turnDetection !== undefined;

    if (toolChoice !== undefined) {
      this.toolChoice = toolChoice;
    }

    if (this.realtimeSession) {
      this.realtimeSession.updateOptions({ toolChoice: this.toolChoice });
    }

    if (hasTurnDetection) {
      // server-side turn detection is resolved once at session start and can't follow this yet
      if (
        this.llm instanceof RealtimeModel &&
        this.llm.capabilities.canDisableTurnDetection &&
        turnDetection !== null &&
        this.resolveRealtimeTurnDetectionEnabled() !== this.rtTurnDetectionEnabled
      ) {
        this.logger.warn(
          { serverTurnDetectionEnabled: this.rtTurnDetectionEnabled },
          'changing session turn detection does not change server-side realtime turn detection',
        );
      }
      if (this.turnDetectionMode === 'manual' || turnDetection === 'manual') {
        this.cancelFalseInterruptionTimer();
      }
      this.turnDetectionMode = turnDetection ?? undefined;
      this.isDefaultInterruptionByAudioActivityEnabled =
        this.turnDetectionMode !== 'manual' && this.turnDetectionMode !== 'realtime_llm';

      // sync live flag immediately when not speaking so the change takes effect right away
      if (this.agentSession.agentState !== 'speaking') {
        this.isInterruptionByAudioActivityEnabled =
          this.isDefaultInterruptionByAudioActivityEnabled;
      }
    }

    if (this.audioRecognition) {
      const recognitionOptions: Parameters<AudioRecognition['updateOptions']>[0] = {};
      if (endpointing !== undefined) {
        // re-resolve from the session overrides (the source of truth) rather
        // than the passed value, so this activity's detector picks the defaults.
        recognitionOptions.endpointing = createEndpointing(this.endpointingOpts);
      }
      if (hasTurnDetection) {
        recognitionOptions.turnDetection = turnDetection;
      }
      this.audioRecognition.updateOptions(recognitionOptions);
    }
  }

  attachAudioInput(audioStream: ReadableStream<AudioFrame>): void {
    void this.audioStream.close();
    this.audioStream = new MultiInputStream<AudioFrame>();

    // Filter is applied on this.audioStream.stream (downstream of MultiInputStream) rather
    // than on the source audioStream via pipeThrough. pipeThrough locks its source stream, so
    // if it were applied directly on audioStream, that lock would survive MultiInputStream.close()
    // and make audioStream permanently locked for subsequent attachAudioInput calls (e.g. handoff).
    const silenceDiscardedAudio = new TransformStream<AudioFrame, AudioFrame>({
      transform: (frame, controller) => {
        controller.enqueue(this.shouldDiscardInputAudio() ? createSilenceFrameLike(frame) : frame);
      },
    });

    this.audioStreamId = this.audioStream.addInputStream(audioStream);

    // AMD discards pre-answer audio for every consumer, then hears each frame before the
    // session substitutes silence for its own STT.
    const amdAudio = new TransformStream<AudioFrame, AudioFrame>({
      transform: (frame, controller) => {
        const amd = this.agentSession.amd;
        if (amd?._blocksSessionAudio) {
          return;
        }
        amd?.pushAudio(frame);
        controller.enqueue(frame);
      },
    });
    const inputAudio = this.audioStream.stream.pipeThrough(amdAudio);

    if (this.realtimeSession && this.audioRecognition) {
      const [realtimeAudioStream, recognitionAudioStream] = inputAudio.tee();
      this.realtimeSession.setInputAudioStream(
        realtimeAudioStream.pipeThrough(silenceDiscardedAudio),
      );
      this.audioRecognition.setInputAudioStream(recognitionAudioStream);
    } else if (this.realtimeSession) {
      this.realtimeSession.setInputAudioStream(inputAudio.pipeThrough(silenceDiscardedAudio));
    } else if (this.audioRecognition) {
      this.audioRecognition.setInputAudioStream(inputAudio);
    }
  }

  private shouldDiscardInputAudio(): boolean {
    const aecWarmupActive =
      this.agentSession.agentState === 'speaking' && this.agentSession._aecWarmupRemaining > 0;

    const discardAudioIfUninterruptible =
      this.agent.turnHandling?.interruption?.discardAudioIfUninterruptible ??
      this.agentSession.sessionOptions.turnHandling.interruption.discardAudioIfUninterruptible;

    const uninterruptibleSpeechActive =
      this._currentSpeech !== undefined &&
      !this._currentSpeech.done() &&
      !this._currentSpeech.interrupted &&
      !this._currentSpeech.allowInterruptions &&
      discardAudioIfUninterruptible;

    return aecWarmupActive || uninterruptibleSpeechActive;
  }

  detachAudioInput(): void {
    if (this.audioStreamId === undefined) {
      return;
    }

    void this.audioStream.close();
    this.audioStream = new MultiInputStream<AudioFrame>();
    this.audioStreamId = undefined;
  }

  commitUserTurn(
    options: {
      audioDetached?: boolean;
      throwIfNotReady?: boolean;
    } = {},
  ) {
    const { audioDetached = false, throwIfNotReady = true } = options;
    if (!this.audioRecognition) {
      if (throwIfNotReady) {
        throw new Error('AudioRecognition is not initialized');
      }
      return;
    }

    this.audioRecognition.commitUserTurn(audioDetached);
  }

  clearUserTurn() {
    this.audioRecognition?.clearUserTurn();
    this.realtimeSession?.clearAudio();
    this.cancelGuardrailEvaluations(this.agentSession._guardrail?._takeTurn());
  }

  private cancelGuardrailEvaluations(
    evaluations: Map<GuardrailCheck, GuardrailEvaluation> | undefined,
  ): void {
    for (const evaluation of evaluations?.values() ?? []) evaluation.cancel();
  }

  private sayGuardrailReplacement(text: string): void {
    try {
      this.agentSession.say(text);
    } catch (error) {
      this.logger.warn(
        { error },
        "can't say the guardrail's replacement, the session has no way to speak text",
      );
    }
  }

  say(
    text: string | ReadableStream<string>,
    options?: {
      audio?: ReadableStream<AudioFrame>;
      allowInterruptions?: boolean;
      addToChatCtx?: boolean;
    },
  ): SpeechHandle {
    const {
      audio,
      allowInterruptions: defaultAllowInterruptions,
      addToChatCtx = true,
    } = options ?? {};
    const allowInterruptions = defaultAllowInterruptions;

    if (
      !audio &&
      !this.tts &&
      this.agentSession.output.audio &&
      this.agentSession.output.audioEnabled
    ) {
      throw new Error('trying to generate speech from text without a TTS model');
    }

    const handle = SpeechHandle.create({
      allowInterruptions: allowInterruptions ?? this.allowInterruptions,
    });

    this.agentSession.emit(
      AgentSessionEventTypes.SpeechCreated,
      createSpeechCreatedEvent({
        userInitiated: true,
        source: 'say',
        speechHandle: handle,
      }),
    );

    const stateLease = this.createAgentStateLease(handle);
    const task = this.createSpeechTask({
      taskFn: (abortController: AbortController) =>
        this.ttsTask(stateLease, text, addToChatCtx, {}, abortController, audio),
      ownedSpeechHandle: handle,
      name: 'AgentActivity.tts_say',
    });

    task.addDoneCallback(() => this.onPipelineReplyDone(stateLease));
    this.scheduleSpeech(handle, SpeechHandle.SPEECH_PRIORITY_NORMAL);
    return handle;
  }

  // -- Metrics and errors --

  private onMetricsCollected = (
    ev:
      | STTMetrics
      | TTSMetrics
      | VADMetrics
      | LLMMetrics
      | RealtimeModelMetrics
      | EOTInferenceMetrics,
  ) => {
    const speechHandle = speechHandleStorage.getStore();
    if (speechHandle && (ev.type === 'llm_metrics' || ev.type === 'tts_metrics')) {
      ev.speechId = speechHandle.id;
    }

    // Record realtime metrics on the associated span (if available)
    if (ev.type === 'realtime_model_metrics' && this.realtimeSpans) {
      const span = this.realtimeSpans.get(ev.requestId);
      if (span) {
        recordRealtimeMetrics(span, ev);
        this.realtimeSpans.delete(ev.requestId);
      }
    }

    this.agentSession._usageCollector.collect(ev);
    const usage = this.agentSession.usage;

    this.agentSession.emit(
      AgentSessionEventTypes.MetricsCollected,
      createMetricsCollectedEvent({ metrics: ev }),
    );
    this.agentSession.emit(
      AgentSessionEventTypes.SessionUsageUpdated,
      createSessionUsageUpdatedEvent({ usage }),
    );
  };

  // (session.on("conversation_item_added", stt._push_conversation_item) — JS needs a stable
  // bound reference so the listener can be removed in _closeSessionResources)
  private pushConversationItemToStt = (ev: ConversationItemAddedEvent): void => {
    if (this.stt instanceof STT) {
      this.stt._pushConversationItem(ev);
    }
  };

  private onError(ev: RealtimeModelError | STTError | TTSError | LLMError): void {
    try {
      if (this.agentSession.listenerCount(AgentSessionEventTypes.Error) === 0) return;

      if (ev.type === 'realtime_model_error') {
        const errorEvent = createErrorEvent(ev, this.llm);
        this.agentSession.emit(AgentSessionEventTypes.Error, errorEvent);
      } else if (ev.type === 'stt_error') {
        const errorEvent = createErrorEvent(ev, this.stt);
        this.agentSession.emit(AgentSessionEventTypes.Error, errorEvent);
      } else if (ev.type === 'tts_error') {
        const errorEvent = createErrorEvent(ev, this.tts);
        this.agentSession.emit(AgentSessionEventTypes.Error, errorEvent);
      } else if (ev.type === 'llm_error') {
        const errorEvent = createErrorEvent(ev, this.llm);
        this.agentSession.emit(AgentSessionEventTypes.Error, errorEvent);
      }
    } catch (error) {
      this.logger.error({ err: error }, 'error in session error listener');
    } finally {
      this.agentSession._onError(ev);
    }
  }

  // -- Realtime Session events --

  onInputSpeechStarted(_ev: InputSpeechStartedEvent): void {
    this.realtimeUserTurnCount++;
    this.unheardResults.onUserTurnStarted();
    this.logger.info('onInputSpeechStarted');

    // Bundled-default VAD is treated as absent here so the realtime
    // session's own server-side turn detection drives the user-state /
    // overlap-detection update, identical to a session that didn't
    // configure any VAD.
    if (!this.vad || this.usingDefaultVad) {
      this.agentSession._updateUserState('speaking');
      if (this.isInterruptionDetectionEnabled && this.audioRecognition) {
        this.audioRecognition.onStartOfOverlapSpeech(
          0,
          Date.now(),
          this.agentSession._userSpeakingSpan,
        );
      }
    }

    if (this.rtOverlappingSpeechEnabled) return;

    // this.interrupt() is going to raise when allow_interruptions is False,
    // llm.InputSpeechStartedEvent is only fired by the server when the turn_detection is enabled.
    try {
      // the server's own speech detection: a barge-in, like the VAD path
      this.interrupt({ source: 'audio_activity' });
    } catch (error) {
      this.logger.error(
        { error: error },
        'failed to interrupt current speech after realtime input started',
      );
    }
  }

  onInputSpeechStopped(ev: InputSpeechStoppedEvent): void {
    this.logger.info(ev, 'onInputSpeechStopped');

    if (!this.vad || this.usingDefaultVad) {
      if (this.isInterruptionDetectionEnabled && this.audioRecognition) {
        this.audioRecognition.onEndOfOverlapSpeech(Date.now(), this.agentSession._userSpeakingSpan);
      }
      this.agentSession._updateUserState('listening');
    }

    if (ev.userTranscriptionEnabled) {
      this.agentSession.emit(
        AgentSessionEventTypes.UserInputTranscribed,
        createUserInputTranscribedEvent({
          isFinal: false,
          transcript: '',
        }),
      );
    }
  }

  onInputAudioTranscriptionCompleted(ev: InputTranscriptionCompleted): void {
    this.agentSession.emit(
      AgentSessionEventTypes.UserInputTranscribed,
      createUserInputTranscribedEvent({
        transcript: ev.transcript,
        isFinal: ev.isFinal,
        itemId: ev.itemId,
      }),
    );

    if (ev.isFinal) {
      const turnStartedAt = ev.turnStartedAt;

      const userMetrics: MetricsReport = {};
      if (turnStartedAt !== undefined) {
        userMetrics.startedSpeakingAt = turnStartedAt / 1000; // ms -> seconds
      }

      const message = ChatMessage.create({
        role: 'user',
        content: ev.transcript,
        id: ev.itemId,
        createdAt: turnStartedAt,
        transcriptConfidence: ev.confidence ?? 1,
        metrics: userMetrics,
      });
      // insert rather than append: this transcript can arrive after the reply that
      // answered it, and the turn it belongs to began before that reply
      this.agent._chatCtx.insert(message);
      this.agentSession._conversationItemAdded(message);
    }
  }

  onGenerationCreated(ev: GenerationCreatedEvent): void {
    if (ev.userInitiated) {
      // user initiated generations are directly handled inside _realtime_reply_task
      return;
    }

    if (this.schedulingPaused || this.newTurnsBlocked) {
      // TODO(shubhra): should we "forward" this new turn to the next agent?
      this.logger.warn('skipping new realtime generation, the speech scheduling is not running');
      if (this.realtimeSession) {
        void this.answerUnstartedCalls(this.realtimeSession, ev.functionStream);
      }
      return;
    }

    const handle = SpeechHandle.create({
      allowInterruptions: this.allowInterruptions,
    });
    // the model answering its tool calls: one agent_turn for the call and the reply, adopted
    // before the reply task below opens a turn of its own
    this.autoToolReplyTurn.adopt(handle);
    this.agentSession.emit(
      AgentSessionEventTypes.SpeechCreated,
      createSpeechCreatedEvent({
        userInitiated: false,
        source: 'generate_reply',
        speechHandle: handle,
      }),
    );
    this.logger.info({ speech_id: handle.id }, 'creating speech handle');

    const stateLease = this.createAgentStateLease(handle);
    this.createSpeechTask({
      taskFn: (abortController: AbortController) =>
        this.realtimeGenerationTask(stateLease, ev, {}, abortController),
      ownedSpeechHandle: handle,
      name: 'AgentActivity.realtimeGeneration',
    });

    const fut = this.pendingAutoToolReplyFut;
    if (fut && !fut.done) {
      const runState = this.agentSession._globalRunState;
      if (runState && !runState.done()) {
        runState._watchHandle(handle);
      }
      this.pendingAutoToolReplyFut = undefined;
      fut.resolve();
    }

    this.scheduleSpeech(handle, SpeechHandle.SPEECH_PRIORITY_NORMAL);
  }

  // recognition hooks
  onStartOfSpeech(ev: VADEvent): void {
    let speechStartTime = Date.now();
    if (ev) {
      // Subtract both speechDuration and inferenceDuration to correct for VAD model latency.
      speechStartTime = speechStartTime - ev.speechDuration - ev.inferenceDuration;
    }
    this.agentSession._updateUserState('speaking', {
      lastSpeakingTime: speechStartTime,
      otelContext: otelContext.active(),
    });
    this.userSilenceEvent.clear();
    if (
      this.isInterruptionDetectionEnabled &&
      this.audioRecognition &&
      this.pendingInterruption === undefined
    ) {
      // Pass speechStartTime as the absolute startedAt timestamp.
      this.audioRecognition.onStartOfOverlapSpeech(
        ev.speechDuration,
        speechStartTime,
        this.agentSession._userSpeakingSpan,
      );
    }
    // Cancel the timer when user starts speaking but leave the paused state unchanged.
    this.cancelFalseInterruptionTimer();

    if (
      this.agentSession.agentState !== 'speaking' &&
      this.pauseEnabled() &&
      this._currentSpeech !== undefined &&
      !this._currentSpeech.interrupted &&
      this._currentSpeech.allowInterruptions &&
      (!this.pausedSpeech || this.pausedSpeech.handle !== this._currentSpeech)
    ) {
      // EOS arms false-interruption resume. A final transcript or a
      // replying turn commit interrupts the paused handle.
      const audioOutput = this.agentSession.output.audio!;
      this.updatePausedSpeech(this._currentSpeech, 0);
      audioOutput.pause();
    }
  }

  onEndOfSpeech(_ev: VADEvent | undefined, speechEndTime: number): void {
    if (this.isInterruptionDetectionEnabled && this.audioRecognition) {
      // Pass speechEndTime as the absolute endedAt timestamp.
      this.audioRecognition.onEndOfOverlapSpeech(
        speechEndTime,
        this.agentSession._userSpeakingSpan,
      );
    }
    this.agentSession._updateUserState('listening', {
      lastSpeakingTime: speechEndTime,
      otelContext: otelContext.active(),
    });
    this.userSilenceEvent.set();

    if (this.pausedSpeech) {
      this.startFalseInterruptionTimer(this.pausedSpeech.timeout);
    }
  }

  onVADInferenceDone(ev: VADEvent): void {
    if (this.turnDetection === 'manual' || this.turnDetection === 'realtime_llm') {
      // skip speech handle interruption for manual and realtime model
      return;
    }

    if (
      ev.speechDuration >= this.agentSession.sessionOptions.turnHandling.interruption?.minDuration
    ) {
      this.interruptByAudioActivity();
    }

    if (ev.speaking && ev.rawAccumulatedSilence <= this.endpointingOpts.minDelay / 2) {
      this.userSilenceEvent.clear();
    } else {
      this.userSilenceEvent.set();
    }
  }

  onBackchannelConfirmed(): void {
    if (
      this.isInterruptionDetectionEnabled &&
      this.realtimeSession !== undefined &&
      this.turnDetection !== 'manual' &&
      this.turnDetection !== 'realtime_llm'
    ) {
      this.realtimeSession.clearAudio();
    }
  }

  private onEndOfAgentSpeech(endedAt: number): Promise<void> | undefined {
    const teardown = this.audioRecognition?.onEndOfAgentSpeech(endedAt);
    this.pendingInterruption = undefined;
    return teardown;
  }

  private interruptByAudioActivity(): void {
    if (this.audioActivityInterruptionInProgress) {
      return;
    }

    this.audioActivityInterruptionInProgress = true;
    try {
      this.interruptByAudioActivityOnce();
    } finally {
      this.audioActivityInterruptionInProgress = false;
    }
  }

  private interruptByAudioActivityOnce(): void {
    if (!this.isInterruptionByAudioActivityEnabled) {
      return;
    }

    if (this.agentSession._aecWarmupRemaining > 0) {
      // Disable interruption from audio activity while AEC warmup is active.
      return;
    }

    if (this.llm instanceof RealtimeModel && this.rtTurnDetectionEnabled) {
      // skip speech handle interruption if server side turn detection is enabled
      this.pendingInterruption = undefined;
      return;
    }

    if (
      this.stt &&
      this.agentSession.sessionOptions.turnHandling.interruption?.minWords > 0 &&
      this.audioRecognition
    ) {
      const text = this.audioRecognition.currentTranscript;
      // TODO(shubhra): better word splitting for multi-language
      const wordCount = splitWords(text ?? '', true).length;
      if (wordCount < this.agentSession.sessionOptions.turnHandling.interruption?.minWords) {
        return;
      }
    }

    this.realtimeSession?.startUserActivity();

    if (
      this._currentSpeech &&
      !this._currentSpeech.interrupted &&
      this._currentSpeech.allowInterruptions
    ) {
      this.cancelFalseInterruptionTimer();

      if (this.pauseEnabled()) {
        const timeout =
          this.agentSession.sessionOptions.turnHandling.interruption.falseInterruptionTimeout;
        const audioOutput = this.agentSession.output.audio;

        // Gate the pause-side effects on the actual `speaking → listening` transition;
        // otherwise each VAD frame during user speech re-fires onEndOfAgentSpeech and
        // spams the interruption stream with duplicate `agent-speech-ended` sentinels.
        const wasAgentSpeaking = this.agentSession.agentState === 'speaking';

        if (
          wasAgentSpeaking &&
          this.isInterruptionDetectionEnabled &&
          this.audioRecognition &&
          this.pendingInterruption === undefined &&
          !this.audioRecognition.endpointingOverlapping
        ) {
          this.audioRecognition.onStartOfOverlapSpeech(
            0,
            Date.now(),
            this.agentSession._userSpeakingSpan,
          );
        }

        this.updatePausedSpeech(this._currentSpeech, timeout);
        audioOutput!.pause();
        const stateLease = this.activeAgentStateLease;
        if (wasAgentSpeaking && stateLease && this.updateAgentState(stateLease, 'listening')) {
          this.onEndOfAgentSpeech(Date.now());
          if (this.isInterruptionDetectionEnabled) {
            this.restoreInterruptionByAudioActivity();
          }
        }
        this.pendingInterruption = undefined;
      } else {
        this.logger.info(
          { 'speech id': this._currentSpeech.id },
          'speech interrupted by audio activity',
        );
        this.realtimeSession?.interrupt();
        this._currentSpeech.interrupt(false, 'audio_activity');
      }
    } else if (this._currentSpeech === undefined || !this._currentSpeech.interrupted) {
      this.pendingInterruption = undefined;
    }
  }

  onOverlapSpeech(ev: OverlappingSpeechEvent): void {
    if (ev.isInterruption) {
      this.pendingInterruption = ev;
      this.isInterruptionByAudioActivityEnabled = false;
    }

    this.agentSession.emit(AgentSessionEventTypes.OverlappingSpeech, ev);
    this.audioRecognition?.applyOverlapSpeechEvent(ev);

    if (!ev.isInterruption) {
      return;
    }

    this.restoreInterruptionByAudioActivity();
    this.interruptByAudioActivity();
  }

  onInterimTranscript(ev: SpeechEvent, speaking: boolean | undefined): void {
    if (this.llm instanceof RealtimeModel && this.llm.capabilities.userTranscription) {
      // skip stt transcription if userTranscription is enabled on the realtime model
      return;
    }

    this.agentSession.emit(
      AgentSessionEventTypes.UserInputTranscribed,
      createUserInputTranscribedEvent({
        transcript: ev.alternatives![0].text,
        isFinal: false,
        language: ev.alternatives![0].language,
        speakerId: ev.alternatives![0].speakerId ?? null,
      }),
    );

    if (
      this.vad === undefined &&
      ev.alternatives![0].text &&
      this.turnDetection !== 'manual' &&
      this.turnDetection !== 'realtime_llm'
    ) {
      this.interruptByAudioActivity();

      if (
        speaking === false &&
        this.pausedSpeech &&
        this.agentSession.sessionOptions.turnHandling.interruption.falseInterruptionTimeout !==
          undefined
      ) {
        // schedule a resume timer if interrupted after end_of_speech
        this.startFalseInterruptionTimer(
          this.agentSession.sessionOptions.turnHandling.interruption.falseInterruptionTimeout,
        );
      }
    }
  }

  onFinalTranscript(ev: SpeechEvent, speaking: boolean | undefined): void {
    if (this.llm instanceof RealtimeModel && this.llm.capabilities.userTranscription) {
      // skip stt transcription if userTranscription is enabled on the realtime model
      return;
    }

    this.agentSession.emit(
      AgentSessionEventTypes.UserInputTranscribed,
      createUserInputTranscribedEvent({
        transcript: ev.alternatives![0].text,
        isFinal: true,
        language: ev.alternatives![0].language,
        speakerId: ev.alternatives![0].speakerId ?? null,
      }),
    );
    // agent speech might not be interrupted if VAD failed and a final transcript is received
    // we call interruptByAudioActivity (idempotent) to pause the speech, if possible
    if (
      this.audioRecognition &&
      this.turnDetection !== 'manual' &&
      this.turnDetection !== 'realtime_llm'
    ) {
      this.interruptByAudioActivity();

      if (
        speaking === false &&
        this.pausedSpeech &&
        this.agentSession.sessionOptions.turnHandling.interruption.falseInterruptionTimeout !==
          undefined
      ) {
        // schedule a resume timer if interrupted after end_of_speech
        this.startFalseInterruptionTimer(
          this.agentSession.sessionOptions.turnHandling.interruption.falseInterruptionTimeout,
        );
      }
    }

    this.cancelSpeechPauseTask = this.cancelSpeechPause();
  }

  onTranscriptionTimeout(speechDuration: number, turnStart: number): void {
    this.agentSession.emit(
      AgentSessionEventTypes.UserTranscriptionTimeout,
      createUserTranscriptionTimeoutEvent({
        speechDuration,
        vadSpeechStartedAt: turnStart,
      }),
    );
  }

  /** Forward audio EOT predictions up to the session so listeners (e.g.
   * remote-session forwarders) can observe them. */
  onEotPrediction(ev: EotPredictionEvent): void {
    this.agentSession.emit(AgentSessionEventTypes.EotPrediction, ev);
  }

  onAgentBackchannelOpportunity(_ev: _AgentBackchannelOpportunityEvent): void {
    // TODO: consume the backchannel opportunity internally (e.g. trigger a
    // backchannel phrase). Kept internal for now — not surfaced as a public event.
  }

  onPreemptiveGeneration(info: PreemptiveGenerationInfo): void {
    const preemptiveOpts = this.agentSession.sessionOptions.turnHandling.preemptiveGeneration;
    // TODO: Port livekit/agents#8892 to retry the latest preflight once interrupted speech
    // finishes and its tool results are in the chat context.
    if (
      !preemptiveOpts.enabled ||
      this.schedulingPaused ||
      this.newTurnsBlocked ||
      (this._currentSpeech !== undefined && !this._currentSpeech.interrupted) ||
      !(this.llm instanceof LLM)
    ) {
      return;
    }

    // a newer attempt supersedes the current one; if one is created below it continues the
    // discarded attempt's agent_turn (the cancelled speech only ends once the loop runs). More
    // of the user's turn arrived: the attempt answered a transcript that is now stale
    const discarded = this._preemptiveGeneration?.speechHandle;
    this.cancelPreemptiveGeneration('user_turn');

    if (
      info.startedSpeakingAt !== undefined &&
      Date.now() - info.startedSpeakingAt > preemptiveOpts.maxSpeechDuration
    ) {
      return;
    }

    if (this._preemptiveGenerationCount >= preemptiveOpts.maxRetries) {
      return;
    }

    this._preemptiveGenerationCount++;

    this.logger.info(
      {
        'lk.pii.new_transcript': info.newTranscript,
        transcriptConfidence: info.transcriptConfidence,
      },
      'starting preemptive generation',
    );

    const userMessage = ChatMessage.create({
      role: 'user',
      content: info.newTranscript,
      transcriptConfidence: info.transcriptConfidence,
    });
    const chatCtx = this.agent.chatCtx.copy();
    const speechHandle = this.generateReply({
      userMessage,
      chatCtx,
      scheduleSpeech: false,
      inputDetails: { modality: 'audio' },
      // a newer attempt supersedes the current one: it continues that attempt's agent_turn
      continueTurnFrom: discarded,
    });

    this._preemptiveGeneration = {
      speechHandle,
      userMessage,
      info,
      chatCtx: chatCtx.copy(),
      tools: this.tools,
      toolChoice: this.toolChoice,
      createdAt: Date.now(),
    };
  }

  onUserTurnExceeded(ev: UserTurnExceededEvent): void {
    if (this.agentSession._turnHooks?.gatesReplies) {
      return; // AMD owns replies while it runs, and a voicemail greeting runs long
    }
    if (this.userTurnExceededLocked) {
      return;
    }

    this.userTurnExceededTask?.cancel();
    this.userTurnExceededTask = this.createSpeechTask({
      taskFn: (controller) => this.runUserTurnExceededTask(ev, controller.signal),
      name: 'AgentActivity.userTurnExceeded',
    });
  }

  private async runUserTurnExceededTask(
    ev: UserTurnExceededEvent,
    signal: AbortSignal,
  ): Promise<void> {
    // Let the current STT event finish scheduling the regular EOU task first.
    await delay(0, { signal });

    const agentSpeaking = new Future<void, never>();
    const onAgentStateChanged = (stateEv: AgentStateChangedEvent): void => {
      if (stateEv.newState === 'speaking' && !agentSpeaking.done) {
        agentSpeaking.resolve();
      }
    };

    if (this.agentSession.agentState === 'speaking') {
      agentSpeaking.resolve();
    } else {
      this.agentSession.on(AgentSessionEventTypes.AgentStateChanged, onAgentStateChanged);
    }

    const waitInactiveTask = Task.from(
      (controller) =>
        this.waitForInactive({ waitForAgent: true, waitForUser: false }, controller.signal),
      undefined,
      'AgentActivity.waitForInactiveForUserTurnExceeded',
    );
    const onAbort = () => waitInactiveTask.cancel();
    signal.addEventListener('abort', onAbort, { once: true });
    const waitInactiveResult = waitInactiveTask.result.catch((error) => {
      if (error instanceof Error && error.name === 'AbortError') {
        return;
      }
      throw error;
    });
    void waitInactiveResult.catch(() => undefined);

    try {
      await ThrowsPromise.race([agentSpeaking.await, waitInactiveResult, waitForAbort(signal)]);
      if (signal.aborted) {
        return;
      }
      if (agentSpeaking.done) {
        return;
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
      this.agentSession.off(AgentSessionEventTypes.AgentStateChanged, onAgentStateChanged);
      if (!waitInactiveTask.done) {
        waitInactiveTask.cancel();
      }
    }

    this.logger.debug(
      { numWords: ev.accumulatedWordCount, duration: ev.duration },
      'user turn limit exceeded',
    );
    this.userTurnExceededLocked = true;
    try {
      await this.agent.onUserTurnExceeded(ev);
    } catch (error) {
      this.logger.error({ error }, 'error in onUserTurnExceeded callback');
    } finally {
      this.userTurnExceededLocked = false;
      this.userTurnExceededTask = undefined;
    }
  }

  private cancelPreemptiveGeneration(source?: InterruptionSource): void {
    if (this._preemptiveGeneration !== undefined) {
      this._preemptiveGeneration.speechHandle._cancel(source);
      this._preemptiveGeneration = undefined;
    }
  }

  /** @internal */
  _cancelPreemptiveGeneration(): void {
    this.cancelPreemptiveGeneration();
  }

  /** @internal Speech waiting in the queue, not yet the current speech. */
  get _queuedSpeeches(): SpeechHandle[] {
    return [...this.speechQueue.clone()].map(([, , speech]) => speech);
  }

  /**
   * Cancel all pending speeches or generations, only preserve active or paused playback.
   * @internal
   */
  _cancelPendingSpeeches(): void {
    this.cancelPreemptiveGeneration();
    for (const [, , speech] of this.speechQueue.clone()) {
      speech._cancel();
    }
    const current = this._currentSpeech;
    if (current && this.agentSession.agentState !== 'speaking' && this.pausedSpeech === undefined) {
      current._cancel();
    }
  }

  /** @internal */
  get _newTurnsBlocked(): boolean {
    return this.newTurnsBlocked;
  }

  /** @internal */
  get _rtTurnDetectionEnabled(): boolean {
    return this.rtTurnDetectionEnabled;
  }

  /**
   * Whether there is any work for turn handling, speech, playback, or interruption recovery.
   * @internal
   */
  get _isAgentBusy(): boolean {
    const agentState = this.agentSession.agentState;
    // the scheduler stops popping while authorization is paused, so skip finished handles
    // the Python scheduler would already have dropped
    const queued = [...this.speechQueue.clone()].some(([, , speech]) => !speech.done());
    return (
      queued ||
      (this._currentSpeech !== undefined && !this._currentSpeech.done()) ||
      this.pausedSpeech !== undefined ||
      this.falseInterruptionTimer !== undefined ||
      this.falseInterruptionPending ||
      agentState === 'speaking' ||
      agentState === 'thinking' ||
      (this.agentSession.output.audio?.pendingPlayoutSegments ?? 0) > 0 ||
      (this._userTurnCompletedTask !== undefined && !this._userTurnCompletedTask.done)
    );
  }

  private _interruptBackgroundSpeeches(
    force: boolean,
    source: InterruptionSource = 'programmatic',
  ): SpeechHandle[] {
    const interrupted: SpeechHandle[] = [];
    for (const speech of this._backgroundSpeeches) {
      if (force || speech.allowInterruptions) {
        interrupted.push(speech.interrupt(force, source));
      }
    }
    return interrupted;
  }

  private interruptQueuedSpeeches(
    force: boolean,
    source: InterruptionSource = 'programmatic',
  ): void {
    // Heap iteration pops in playout order. Walk a clone so retained speeches stay queued and
    // interrupted ones remain for mainTask to drain.
    for (const [, , speech] of this.speechQueue.clone()) {
      if (speech.interrupted || speech.done()) continue;

      if (!force && !speech.allowInterruptions) {
        this.logger.warn(
          { speech_id: speech.id },
          'a queued speech does not allow interruptions and will play after the interruption, use interrupt({ force: true }) to interrupt it as well',
        );
        break;
      }

      speech.interrupt(force, source);
    }
  }

  private createSpeechTask(options: {
    taskFn: (controller: AbortController) => Promise<void>;
    controller?: AbortController;
    ownedSpeechHandle?: SpeechHandle;
    inlineTask?: boolean;
    name?: string;
  }): Task<void> {
    const { taskFn, controller, ownedSpeechHandle, inlineTask, name } = options;

    const wrappedFn = (ctrl: AbortController) => {
      return agentActivityStorage.run(this, () => {
        // Mark inline/speech metadata at task runtime to avoid a race where taskFn executes
        // before post-construction metadata is attached to the Task instance.
        const currentTask = Task.current();
        if (currentTask) {
          _setActivityTaskInfo(currentTask, { speechHandle: ownedSpeechHandle, inlineTask });
        }

        if (ownedSpeechHandle) {
          return speechHandleStorage.run(ownedSpeechHandle, () =>
            taskFn(ctrl).catch((error: unknown) => {
              // the first failure of an owned task fails the speech (its agent_turn ends with
              // the error and exception() reports it); a cancellation is not a failure
              if ((error as Error | undefined)?.name !== 'AbortError') {
                ownedSpeechHandle._error ??= error;
              }
              throw error;
            }),
          );
        }
        return taskFn(ctrl);
      });
    };

    const taskController = controller ?? new AbortController();
    const task = Task.from(wrappedFn, taskController, name);
    _setActivityTaskInfo(task, { speechHandle: ownedSpeechHandle, inlineTask });

    this.speechTasks.add(task);
    task.addDoneCallback(() => {
      this.speechTasks.delete(task);
    });

    if (ownedSpeechHandle) {
      // Must not return the handle: SpeechHandle is a thenable, and EventTarget calls `.then()`
      // on a listener's return value, which trips the circular-wait guard inside the owning tool.
      const interruptOwnedSpeech = () => {
        ownedSpeechHandle.interrupt(true);
      };
      taskController.signal.addEventListener('abort', interruptOwnedSpeech, { once: true });
      if (taskController.signal.aborted) {
        interruptOwnedSpeech();
      }
      task.addDoneCallback(() => {
        taskController.signal.removeEventListener('abort', interruptOwnedSpeech);
      });

      ownedSpeechHandle._tasks.push(task);
      task.addDoneCallback(() => {
        if (ownedSpeechHandle._tasks.every((t) => t.done)) {
          ownedSpeechHandle._markDone();
        }
      });
    }

    task.addDoneCallback(() => {
      this.wakeupMainTask();
    });

    return task;
  }

  async onEndOfTurn(info: EndOfTurnInfo): Promise<boolean> {
    if (this.schedulingPaused || this.newTurnsBlocked) {
      this.cancelPreemptiveGeneration();
      this.cancelGuardrailEvaluations(this.agentSession._guardrail?._takeTurn());
      this.logger.warn(
        { 'lk.pii.user_input': info.newTranscript },
        'skipping user input, speech scheduling is paused',
      );
      if (this.agentSession?._closing) {
        this.commitSkippedUserTurn(info);
      }
      // TODO(shubhra): should we "forward" this new turn to the next agent/activity?
      return true;
    }

    let turnHooks = this.agentSession._turnHooks;
    // Refactored interruption word count check for consistency with onVADInferenceDone:
    // - Always apply minInterruptionWords filtering when STT is available and minInterruptionWords > 0
    // - Use consistent word splitting logic with splitWords (matching onVADInferenceDone pattern)
    // Gated AMD classifies every turn, so short turns are committed while it runs.
    if (
      this.stt &&
      !turnHooks?.gatesReplies &&
      this.turnDetection !== 'manual' &&
      this._currentSpeech &&
      this._currentSpeech.allowInterruptions &&
      !this._currentSpeech.interrupted &&
      this.agentSession.sessionOptions.turnHandling.interruption?.minWords > 0
    ) {
      const wordCount = splitWords(info.newTranscript, true).length;
      if (wordCount < this.agentSession.sessionOptions.turnHandling.interruption?.minWords) {
        // avoid interruption if the new_transcript contains fewer words than minInterruptionWords
        this.cancelPreemptiveGeneration();
        this.logger.info(
          {
            wordCount,
            minInterruptionWords:
              this.agentSession.sessionOptions.turnHandling.interruption.minWords,
          },
          'skipping user input, word count below minimum interruption threshold',
        );
        return false;
      }
    }

    if (
      !this.stt &&
      this.turnDetection !== 'manual' &&
      this.llm instanceof RealtimeModel &&
      !this.rtTurnDetectionEnabled &&
      this.isInterruptionDetectionEnabled &&
      info.backchannelOverAgent
    ) {
      this.logger.debug('skipping user input, realtime backchannel detected');
      this.cancelPreemptiveGeneration();
      this.realtimeSession?.clearAudio();
      return false;
    }

    if (turnHooks !== undefined) {
      turnHooks = turnHooks.onUserTurnCommitted(info.newTranscript, info.endOfUtteranceDelay);
    }

    // A replying turn interrupts the paused speech, so cancel the resume that would race it.
    // The reply task returns before that for these two cases, so leave the resume armed.
    if (!info.skipReply && !this.rtTurnDetectionEnabled) {
      this.cancelFalseInterruptionTimer();
    }

    const oldTask = this._userTurnCompletedTask;
    // Transfer eager checks with this turn. The next transcript now owns a fresh set.
    const eagerEvaluations = this.agentSession._guardrail?._takeTurn() ?? new Map();
    // the user turn ends after onUserTurnCompleted (see endAdoptedUserTurnSpan). A skipped
    // reply returns at once, before recognition has stamped the transcript and timings on
    // the span, so that turn is left for recognition to end
    info.userTurnSpanAdopted = info.userTurnSpan !== undefined && !info.skipReply;
    const turnPreemptive = this._preemptiveGeneration;
    this._userTurnCompletedTask = this.createSpeechTask({
      taskFn: () =>
        this.userTurnCompleted(info, oldTask, turnHooks, eagerEvaluations, turnPreemptive),
      name: 'AgentActivity.userTurnCompleted',
    });
    if (turnHooks !== undefined) {
      const hooks = turnHooks;
      this._userTurnCompletedTask.addDoneCallback(() => hooks.onUserTurnCompleted());
    }
    return true;
  }

  retrieveChatCtx(): ChatContext {
    return this.agentSession.chatCtx;
  }

  async waitForIdle(
    options: { waitForAgent?: boolean; waitForUser?: boolean } = {},
  ): Promise<void> {
    const signal = AbortSignal.any([this.closeAbort.signal, this.agentSession._closingSignal]);
    try {
      while (!signal.aborted) {
        await this.waitForInactive(options, signal);
        if (signal.aborted) break;
        if (!(await this.agentSession._waitForIdleHoldReleased())) {
          break;
        }
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    }
    if (signal.aborted) {
      throw new DOMException('This operation was aborted', 'AbortError');
    }
  }

  private async waitForEndOfTurn(signal: AbortSignal): Promise<void> {
    if (this.audioRecognition) {
      await this.waitForOrAbort(
        this.audioRecognition.waitForEndOfTurnTask(),
        signal,
        'error waiting for end-of-turn task',
      );
    }
    if (this._userTurnCompletedTask && !this._userTurnCompletedTask.done) {
      await this.waitForOrAbort(
        this._userTurnCompletedTask.result,
        signal,
        'error waiting for user-turn-completed task',
      );
    }
  }

  private async waitForInactive(
    options: { waitForAgent?: boolean; waitForUser?: boolean },
    signal: AbortSignal,
  ): Promise<void> {
    const waitForAgent = options.waitForAgent ?? true;
    const waitForUser = options.waitForUser ?? true;
    let agentActive = true;
    let userActive = true;

    while ((waitForAgent && agentActive) || (waitForUser && userActive)) {
      if (signal.aborted) {
        return;
      }

      if (waitForAgent) {
        await this.waitForEndOfTurn(signal);

        if (!this._currentSpeech && this.speechQueue.size() === 0) {
          agentActive = false;
        } else {
          agentActive = true;
          const currentUpdate = this.q_updated;
          if (this._currentSpeech) {
            // q_updated stays resolved while mainTask drains the queue, so it cannot tell
            // when the current speech ends
            await this.waitForOrAbort(
              this.currentSpeechCleared.await,
              signal,
              'error waiting for the current speech',
            );
          } else if (currentUpdate.done) {
            await delay(0, { signal });
          } else {
            await this.waitForOrAbort(
              currentUpdate.await,
              signal,
              'error waiting for speech queue update',
            );
          }
        }
      }

      if (waitForUser) {
        // Only a speaking user keeps this activity busy. `away` means the user went quiet, so
        // treating it as active spun this loop on `delay(0)` and blocked every idle waiter,
        // including the deferred reply of a non-blocking tool (`ToolExecutor.deliverReply`).
        userActive = this.agentSession.userState === 'speaking';
        if (userActive) {
          let onChange!: () => void;
          const changed = new Promise<void>((resolve) => {
            onChange = () => resolve();
            this.agentSession.on(AgentSessionEventTypes.UserStateChanged, onChange);
          });
          try {
            await this.waitForOrAbort(changed, signal, 'error waiting for a user state change');
          } finally {
            this.agentSession.off(AgentSessionEventTypes.UserStateChanged, onChange);
          }
        }
        await this.waitForEndOfTurn(signal);
      }
    }
  }

  private async waitForOrAbort(
    promise: Promise<void>,
    signal: AbortSignal,
    errorMessage: string,
  ): Promise<void> {
    // The signal can outlive many calls (waitForIdle loops on closeAbort.signal), so the
    // abort listener must go when the race settles, not when the signal aborts.
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      onAbort = () => resolve();
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      await Promise.race([promise, aborted]);
    } catch (error) {
      if (!signal.aborted) {
        this.logger.error({ error }, errorMessage);
      }
    } finally {
      if (onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    }
  }

  private async mainTask(signal: AbortSignal): Promise<void> {
    const abortFuture = new Future<void, never>();
    const abortHandler = () => {
      abortFuture.resolve();
      signal.removeEventListener('abort', abortHandler);
    };
    signal.addEventListener('abort', abortHandler);

    while (true) {
      await ThrowsPromise.race([this.q_updated.await, abortFuture.await]);
      if (signal.aborted) break;

      while (this.speechQueue.size() > 0) {
        if (signal.aborted) break;

        const heapItem = this.speechQueue.pop();
        if (!heapItem) {
          throw new Error('Speech queue is empty');
        }
        if (this._authorizationPaused && !heapItem[2]._bypassAuthorizationPause) {
          this.speechQueue.push(heapItem);
          break;
        }
        const speechHandle = heapItem[2];

        // Skip speech handles that were already interrupted/done before being
        // picked up from the queue (e.g. interrupted during shutdown before the
        // main loop had a chance to process them). Calling _authorizeGeneration
        // on a done handle would create a generation Future that nobody resolves,
        // causing the main loop to hang forever.
        if (speechHandle.interrupted || speechHandle.done()) {
          continue;
        }

        this._currentSpeech = speechHandle;
        speechHandle._authorizeGeneration();
        const generation = speechHandle._waitForGeneration();
        await speechHandle.waitIfNotInterrupted([generation]);
        // Keep the shared outputs serialized through interrupted-generation cleanup.
        // Bare handles have no owner task that can settle the generation future.
        if (speechHandle.interrupted && speechHandle._tasks.length > 0) {
          await ThrowsPromise.race([generation, abortFuture.await]);
        }
        if (this.pausedSpeech?.handle === speechHandle) {
          this.pausedSpeech = undefined;
          this.cancelFalseInterruptionTimer();
          const audioOutput = this.agentSession.output.audio;
          if (audioOutput?.canPause) {
            audioOutput.resume();
          }
        }
        this._currentSpeech = undefined;
        this.currentSpeechCleared.resolve();
        this.currentSpeechCleared = new Future();
      }

      // if we're draining/pausing and there are no more speech tasks, we can exit.
      // only speech tasks can bypass draining to create a tool response (see scheduleSpeech)
      const toWait = this.getDrainPendingSpeechTasks();

      if (this._schedulingPaused && toWait.length === 0) {
        this.logger.info('speech scheduling paused and all speech tasks finished');
        break;
      }

      this.q_updated = new Future();
    }

    this.logger.info('AgentActivity mainTask: exiting');
  }

  private getDrainPendingSpeechTasks(): Task<void>[] {
    const blockedHandles: SpeechHandle[] = [];

    for (const task of this._drainBlockedTasks) {
      const info = _getActivityTaskInfo(task);
      if (!info) {
        this.logger.error('blocked task without activity info; skipping');
        continue;
      }

      if (!info.speechHandle) {
        continue; // onEnter/onExit
      }

      blockedHandles.push(info.speechHandle);
    }

    const toWait: Task<void>[] = [];
    for (const task of this.speechTasks) {
      if (this._drainBlockedTasks.has(task)) {
        continue;
      }

      const info = _getActivityTaskInfo(task);
      if (info && info.speechHandle && blockedHandles.includes(info.speechHandle)) {
        continue;
      }

      toWait.push(task);
    }
    return toWait;
  }

  private wakeupMainTask(): void {
    this.q_updated.resolve();
  }

  private createAgentStateLease(speechHandle: SpeechHandle): AgentStateLease {
    return { activity: this, speechHandle };
  }

  private isAgentStateLeaseActive(
    stateLease: AgentStateLease,
    expectedState?: AgentState,
  ): boolean {
    return (
      stateLease.activity === this &&
      this.agentSession._activity === this &&
      this.activeAgentStateLease === stateLease &&
      (expectedState === undefined || this.agentSession.agentState === expectedState)
    );
  }

  private acquireAgentStateLease(
    stateLease: AgentStateLease,
    state: AgentState,
    options?: { startTime?: number; otelContext?: Context },
  ): boolean {
    if (
      stateLease.activity !== this ||
      this.agentSession._activity !== this ||
      stateLease.speechHandle.interrupted ||
      stateLease.speechHandle.done()
    ) {
      return false;
    }

    this.activeAgentStateLease = stateLease;
    this.agentSession._updateAgentState(state, options);
    return true;
  }

  private updateAgentState(
    stateLease: AgentStateLease,
    state: AgentState,
    options?: { startTime?: number; otelContext?: Context },
  ): boolean {
    if (!this.isAgentStateLeaseActive(stateLease)) return false;

    this.agentSession._updateAgentState(state, options);
    return true;
  }

  private tryStartAgentSpeech(stateLease: AgentStateLease, startedSpeakingAt?: number): boolean {
    if (this._currentSpeech !== stateLease.speechHandle) return false;

    return this.acquireAgentStateLease(stateLease, 'speaking', {
      startTime: startedSpeakingAt,
      // under the speech's agent_turn; a say() has none and follows its caller (a tool's span)
      otelContext: stateLease.speechHandle._agentTurnContext ?? otelContext.active(),
    });
  }

  private releaseAgentStateLease(stateLease: AgentStateLease, expectedState?: AgentState): boolean {
    if (!this.isAgentStateLeaseActive(stateLease, expectedState)) return false;

    this.activeAgentStateLease = undefined;
    this.agentSession._updateAgentState('listening');
    return true;
  }

  generateReply(options: {
    userMessage?: ChatMessage;
    chatCtx?: ChatContext;
    instructions?: string | Instructions;
    toolChoice?: ToolChoice | null;
    /** IDs of the registered tools and toolsets to offer for this reply only. */
    tools?: string[];
    allowInterruptions?: boolean;
    scheduleSpeech?: boolean;
    inputDetails?: InputDetails;
    /**
     * A discarded preemptive attempt answering the same user turn: the new speech continues
     * its open `agent_turn` (see {@link continueDiscardedTurn}). Handed over before the reply
     * task starts, since the task opens the turn in its first synchronous statements.
     */
    continueTurnFrom?: SpeechHandle;
    /** Run user-turn guardrails for typed input. Audio turns are checked at end-of-turn. */
    checkUserTurn?: boolean;
    directToolCalls?: Readonly<Record<string, Readonly<JSONObject>>>;
    directToolCallsReply?: DirectToolCallsReply;
  }): SpeechHandle {
    const {
      userMessage,
      chatCtx,
      instructions: defaultInstructions,
      toolChoice: defaultToolChoice,
      tools: toolIds,
      allowInterruptions: defaultAllowInterruptions,
      scheduleSpeech = true,
      inputDetails,
      continueTurnFrom,
      checkUserTurn = false,
      directToolCalls,
      directToolCallsReply = 'optional',
    } = options;

    let instructions: string | Instructions | undefined = defaultInstructions;
    let toolChoice = defaultToolChoice;
    let allowInterruptions = defaultAllowInterruptions;

    if (
      this.llm instanceof RealtimeModel &&
      this.rtTurnDetectionEnabled &&
      allowInterruptions === false
    ) {
      this.logger.warn(
        { hint: 'disable server-side turn detection and configure VAD on AgentSession' },
        'server-side turn detection requires interruptions when generating a reply',
      );
      allowInterruptions = true;
    }

    if (this.llm === undefined) {
      throw new Error('trying to generate reply without an LLM model');
    }
    if (directToolCalls && this.llm instanceof RealtimeModel) {
      throw new Error('direct tool calls are not supported with a realtime model');
    }

    if (toolChoice === undefined) {
      // Default to 'none' when generateReply runs inside a tool on this activity.
      // Uses per-activity task info, not functionCallStorage: the latter is
      // AsyncLocalStorage and leaks the parent's function-call context into child
      // sessions spawned inside a tool (e.g. WarmTransferTask's supervisor session).
      const currentTask = Task.current();
      const taskInfo = currentTask ? _getActivityTaskInfo(currentTask) : undefined;
      if (taskInfo?.functionCall) {
        toolChoice = 'none';
      }
    }

    const agentTools = this.tools;
    // inject DTMF tool for IVR if needed
    const allTools = this.agentSession._turnHooks?.onReplyGeneration(agentTools) ?? agentTools;

    // resolve tool IDs to the registered tools and toolsets
    let resolvedTools: ToolContextEntry[] | undefined;
    if (toolIds !== undefined) {
      const toolsetsById = new Map(allTools.toolsets.map((toolset) => [toolset.id, toolset]));
      const toolsById = new Map<string, ToolContextEntry>([
        ...Object.entries(allTools.functionTools),
        ...allTools.providerTools.map((tool): [string, ToolContextEntry] => [tool.id, tool]),
      ]);
      resolvedTools = [];
      for (const id of new Set(toolIds)) {
        const tool = toolsetsById.get(id) ?? toolsById.get(id);
        if (tool === undefined) {
          throw new Error(
            `tool '${id}' not found in agent's registered tools. ` +
              `Available tools: ${JSON.stringify(Object.keys(allTools.functionTools))}`,
          );
        }
        resolvedTools.push(tool);
      }
    } else if (!allTools.equals(agentTools)) {
      resolvedTools = [...allTools.tools];
    }

    const handle = SpeechHandle.create({
      allowInterruptions: allowInterruptions ?? this.allowInterruptions,
      inputDetails,
    });
    // before the reply task below runs (Task starts its body synchronously): the task must find
    // the adopted turn on the handle, or it opens a second one that nothing ever ends
    continueDiscardedTurn(continueTurnFrom, handle);

    this.agentSession.emit(
      AgentSessionEventTypes.SpeechCreated,
      createSpeechCreatedEvent({
        userInitiated: true,
        source: 'generate_reply',
        speechHandle: handle,
      }),
    );
    this.logger.info({ speech_id: handle.id }, 'creating speech handle');
    const stateLease = this.createAgentStateLease(handle);

    if (this.llm instanceof RealtimeModel) {
      this.createSpeechTask({
        taskFn: (abortController: AbortController) =>
          this.realtimeReplyTask({
            stateLease,
            // TODO(brian): support llm.ChatMessage for the realtime model
            userInput: userMessage?.rawTextContent,
            instructions,
            tools: resolvedTools,
            modelSettings: {
              // isGiven(toolChoice) = toolChoice !== undefined
              toolChoice: toOaiToolChoice(toolChoice !== undefined ? toolChoice : this.toolChoice),
            },
            abortController,
            checkUserTurn,
          }),
        ownedSpeechHandle: handle,
        name: 'AgentActivity.realtimeReply',
      });
    } else if (this.llm instanceof LLM) {
      // instructions used inside generateReply are "extra" instructions.
      // this matches the behavior of the Realtime API:
      // https://platform.openai.com/docs/api-reference/realtime-client-events/response/create
      if (instructions) {
        instructions = concatInstructions(this.agent.instructions, '\n', instructions);
      }

      const tools = resolvedTools !== undefined ? new ToolContext(resolvedTools) : allTools;
      tools._exclude(this._onEnterIgnoredTools(tools));

      const task = this.createSpeechTask({
        taskFn: (abortController: AbortController) =>
          this.pipelineReplyTask(
            stateLease,
            chatCtx ?? this.agent.chatCtx,
            tools,
            {
              toolChoice: toOaiToolChoice(toolChoice !== undefined ? toolChoice : this.toolChoice),
            },
            abortController,
            instructions,
            userMessage,
            undefined,
            directToolCalls,
            directToolCallsReply,
            checkUserTurn,
          ),
        ownedSpeechHandle: handle,
        name: 'AgentActivity.pipelineReply',
      });

      task.result.finally(() => this.onPipelineReplyDone(stateLease));
    }

    if (scheduleSpeech) {
      this.scheduleSpeech(handle, SpeechHandle.SPEECH_PRIORITY_NORMAL);
    }
    return handle;
  }

  /**
   * Interrupt the current speech generation and any queued speeches.
   *
   * A queued speech that disallows interruptions keeps playing, along with the ones behind it,
   * unless `force` is set. `source` names the cause on the speeches' `agent_turn` spans.
   *
   * @returns A future that completes when the interruption is fully processed.
   * @throws Error if the speech currently playing disallows interruptions and `force` is false.
   */
  interrupt(options: { force?: boolean; source?: InterruptionSource } = {}): Future<void> {
    const { force = false, source = 'programmatic' } = options;
    this.cancelPreemptiveGeneration(source);

    const future = new Future<void>();
    const currentSpeech = this._currentSpeech;

    this._interruptBackgroundSpeeches(force, source);

    currentSpeech?.interrupt(force, source);

    this.realtimeSession?.interrupt();

    this.interruptQueuedSpeeches(force, source);

    if (force) {
      // Force-interrupt (used during shutdown): cancel all speech tasks so they
      // don't block on I/O that will never complete (e.g. audioOutput.waitForPlayout()
      // when the room is disconnected). Mark the current speech as done immediately
      // so the interrupt future resolves without waiting for tasks to finish.
      // Clear the queue so mainTask doesn't dequeue already-interrupted handles
      // and hang on _waitForGeneration() (the generation future created by
      // _authorizeGeneration would never resolve since _markDone is a no-op
      // once doneFut is already settled).
      for (const task of this.speechTasks) {
        task.cancel();
      }
      if (currentSpeech && !currentSpeech.done()) {
        currentSpeech._markDone();
      }
      this.speechQueue.clear();
      future.resolve();
    } else if (currentSpeech === undefined) {
      future.resolve();
    } else {
      currentSpeech.addDoneCallback(() => {
        if (future.done) return;
        future.resolve();
      });
    }

    return future;
  }

  private onPipelineReplyDone(stateLease: AgentStateLease): void {
    if (
      !this.speechQueue.peek() &&
      (!this._currentSpeech || this._currentSpeech.done()) &&
      this.releaseAgentStateLease(stateLease)
    ) {
      this.onEndOfAgentSpeech(Date.now());
      if (this.isInterruptionDetectionEnabled) {
        this.restoreInterruptionByAudioActivity();
      }
    }
  }

  _onEnterIgnoredTools(toolCtx: ToolContext): Tool[] {
    const onEnterData = onEnterStorage.getStore();
    if (onEnterData?.agent !== this.agent || onEnterData.session !== this.agentSession) {
      return [];
    }

    return toolCtx
      .flatten()
      .filter(
        (tool): tool is Tool => isFunctionTool(tool) && !!(tool.flags & ToolFlag.IGNORE_ON_ENTER),
      );
  }

  /**
   * Commit a user turn whose reply is being skipped: append the transcript to the
   * agent chat context (when non-empty) without triggering reply generation.
   * Mirrors the python `_on_user_turn_completed` `skip_reply` branch.
   */
  private commitSkippedUserTurn(info: EndOfTurnInfo): void {
    if (info.newTranscript === '') {
      return;
    }
    const userMessage = ChatMessage.create({
      role: 'user',
      content: info.newTranscript,
      transcriptConfidence: info.transcriptConfidence,
    });
    this.agent._chatCtx.items.push(userMessage);
    this.agentSession._conversationItemAdded(userMessage);
  }

  private async userTurnCompleted(
    info: EndOfTurnInfo,
    oldTask?: Task<void>,
    turnHooks?: TurnHooks,
    eagerEvaluations: Map<GuardrailCheck, GuardrailEvaluation> = new Map(),
    turnPreemptive?: PreemptiveGeneration,
  ): Promise<void> {
    try {
      await this.userTurnCompletedImpl(info, oldTask, turnHooks, eagerEvaluations, turnPreemptive);
    } finally {
      this.cancelGuardrailEvaluations(eagerEvaluations);
      endAdoptedUserTurnSpan(info);
    }
  }

  private async userTurnCompletedImpl(
    info: EndOfTurnInfo,
    oldTask?: Task<void>,
    turnHooks?: TurnHooks,
    eagerEvaluations: Map<GuardrailCheck, GuardrailEvaluation> = new Map(),
    turnPreemptive?: PreemptiveGeneration,
  ): Promise<void> {
    if (oldTask) {
      // We never cancel user code as this is very confusing.
      // So we wait for the old execution of onUserTurnCompleted to finish.
      // In practice this is OK because most speeches will be interrupted if a new turn
      // is detected. So the previous execution should complete quickly.
      await oldTask.result;
    }

    this._preemptiveGenerationCount = 0;

    // When the audio recognition detects the end of a user turn:
    //  - check if realtime model server-side turn detection is enabled
    //  - check if there is no current generation happening
    //  - cancel the current generation if it allows interruptions (otherwise skip this current
    //  turn)
    //  - generate a reply to the user input

    if (this.llm instanceof RealtimeModel) {
      if (this.rtTurnDetectionEnabled) {
        return;
      }
      if (this.realtimeSession) {
        if (info.skipReply) {
          this.commitSkippedUserTurn(info);
          return;
        }
        this.realtimeSession.commitAudio();
      }
    }

    // The reply is being driven elsewhere (e.g. a manual commit that skips it). Commit the
    // user turn to chat context but don't generate or interrupt anything.
    if (info.skipReply) {
      this.commitSkippedUserTurn(info);
      return;
    }

    // Capture into a local before awaiting cancelSpeechPause: the main scheduling
    // loop can reset this._currentSpeech = undefined during the await (#1430).
    const currentSpeech = this._currentSpeech;
    const activeSpeech =
      currentSpeech && !currentSpeech.interrupted && !currentSpeech.done()
        ? currentSpeech
        : undefined;
    if (activeSpeech && !activeSpeech.allowInterruptions) {
      this.logger.warn(
        { 'lk.pii.user_input': info.newTranscript },
        'skipping user input, current speech generation cannot be interrupted',
      );
      return;
    }

    // the committed turn is why the queued replies go too: same cause as the current one below
    this.interruptQueuedSpeeches(false, 'user_turn');

    if (currentSpeech) {
      await this.cancelSpeechPause();
    }

    if (activeSpeech) {
      this.logger.info(
        { 'speech id': activeSpeech.id },
        'speech interrupted, new user turn detected',
      );

      activeSpeech.interrupt(false, 'user_turn');
      this.realtimeSession?.interrupt();
    }

    let userMessage: ChatMessage | undefined = ChatMessage.create({
      role: 'user',
      content: info.newTranscript,
      transcriptConfidence: info.transcriptConfidence,
    });

    if (this.schedulingPaused || this.newTurnsBlocked) {
      this.logger.warn(
        { 'lk.pii.user_input': info.newTranscript },
        'skipping onUserTurnCompleted, speech scheduling is paused',
      );
      if (this.agentSession._closing) {
        this.agent._chatCtx.items.push(userMessage);
        this.agentSession._conversationItemAdded(userMessage);
      }
      return;
    }

    // create a temporary mutable chat context to pass to onUserTurnCompleted
    // the user can edit it for the current generation, but changes will not be kept inside the
    // Agent.chatCtx
    const chatCtx = this.agent.chatCtx.copy();
    const startTime = Date.now();

    // user code that gates the reply; without a span a slow hook is an unexplained gap
    const hookMessage: ChatMessage = userMessage;
    const hookContext =
      info.userTurnSpanAdopted && info.userTurnSpan
        ? trace.setSpan(this.agentSession.rootSpanContext ?? ROOT_CONTEXT, info.userTurnSpan)
        : this.agentSession.rootSpanContext;
    const stopped = await tracer.startActiveSpan(
      async (hookSpan) => {
        try {
          await this.agent.onUserTurnCompleted(chatCtx, hookMessage);
        } catch (e) {
          if (e instanceof StopResponse) {
            hookSpan.addEvent('stop_response');
            if (turnPreemptive !== undefined && this._preemptiveGeneration === turnPreemptive) {
              this.cancelPreemptiveGeneration();
            }
            return true; // ignore this turn
          }
          // the message may quote the transcript: honour the session's redaction too
          recordException(hookSpan, e instanceof Error ? e : new Error(String(e)), {
            redacted: this.agentSession._redactionEnabled || redactionEnabled(),
          });
          this.logger.error({ error: e }, 'error occurred during onUserTurnCompleted');
        }
        return false;
      },
      {
        name: 'on_user_turn_completed',
        context: hookContext,
        attributes: { [traceTypes.ATTR_AGENT_LABEL]: this.agent.id },
      },
    );
    if (stopped) return;

    const callbackDuration = Date.now() - startTime;

    const userMetricsReport: MetricsReport = {};
    if (info.startedSpeakingAt !== undefined) {
      userMetricsReport.startedSpeakingAt = info.startedSpeakingAt / 1000; // ms -> seconds
    }
    if (info.stoppedSpeakingAt !== undefined) {
      userMetricsReport.stoppedSpeakingAt = info.stoppedSpeakingAt / 1000; // ms -> seconds
    }
    if (info.transcriptionDelay !== undefined) {
      userMetricsReport.transcriptionDelay = info.transcriptionDelay / 1000; // ms -> seconds
    }
    if (info.endOfUtteranceDelay !== undefined) {
      userMetricsReport.endOfTurnDelay = info.endOfUtteranceDelay / 1000; // ms -> seconds
    }
    userMetricsReport.onUserTurnCompletedDelay = callbackDuration / 1000; // ms -> seconds
    userMessage.metrics = userMetricsReport;

    if (
      turnHooks !== undefined &&
      turnHooks.gatesReplies &&
      info.newTranscript &&
      this.llm instanceof RealtimeModel &&
      !this.llm.capabilities.userTranscription
    ) {
      this.agent._chatCtx.insert(userMessage);
      this.agentSession._conversationItemAdded(userMessage);
    }

    if (turnHooks !== undefined && !(await turnHooks.shouldReply(chatCtx))) {
      this.cancelPreemptiveGeneration();
      if (info.newTranscript && !(this.llm instanceof RealtimeModel)) {
        this.agent._chatCtx.insert(userMessage);
        this.agentSession._conversationItemAdded(userMessage);
      }
      return;
    }

    let replyInstructions: string | undefined;
    let steerToolChoice: ToolChoice | undefined;
    let steerToolCalls: Record<string, JSONObject> | undefined;
    let directToolCallsReply: DirectToolCallsReply = 'optional';
    const guardrail = this.agentSession._guardrail;
    if (guardrail) {
      // the tools the reply below will have: generateReply adds the turn hooks' tools
      const agentTools = this.tools;
      const replyTools = this.agentSession._turnHooks?.onReplyGeneration(agentTools) ?? agentTools;
      const verdict = await guardrail._runUserTurnChecks({
        chatCtx,
        userMessage,
        eager: eagerEvaluations,
        toolCtx: replyTools,
        directToolCalls: !(this.llm instanceof RealtimeModel),
      });
      if (verdict instanceof BlockResponse) {
        this.cancelPreemptiveGeneration();
        if (!(this.llm instanceof RealtimeModel)) {
          this.agent._chatCtx.insert(userMessage);
          this.agentSession._conversationItemAdded(userMessage);
        }
        if (verdict.say) this.sayGuardrailReplacement(verdict.say);
        return;
      }
      if (verdict instanceof SteerResponse) {
        steerToolChoice = verdict._llmToolChoice;
        const calls = verdict._toolCallArguments();
        steerToolCalls = Object.keys(calls).length > 0 ? calls : undefined;
        if (verdict.toolChoice !== undefined) directToolCallsReply = 'required';
        else if (verdict.instructions) directToolCallsReply = 'expected';
        if (verdict.instructions) {
          if (this.llm instanceof RealtimeModel) replyInstructions = verdict.instructions;
          else chatCtx.addMessage({ role: 'system', content: verdict.instructions });
        }
      }
    }
    if (this.llm instanceof RealtimeModel) {
      // ignore stt transcription for realtime model
      userMessage = undefined;
      const hookInstructions = turnHooks?.replyInstructions || undefined;
      replyInstructions =
        [replyInstructions, hookInstructions].filter(Boolean).join('\n') || undefined;
    } else if (this.llm === undefined) {
      return;
    }

    if (this.schedulingPaused || this.newTurnsBlocked) {
      this.logger.warn(
        { 'lk.pii.user_input': info.newTranscript },
        'skipping reply to user input, speech scheduling is paused',
      );
      if (userMessage && this.agentSession._closing) {
        this.agent._chatCtx.items.push(userMessage);
        this.agentSession._conversationItemAdded(userMessage);
      }
      return;
    }

    let speechHandle: SpeechHandle | undefined;
    let discardedPreemptive: SpeechHandle | undefined;
    if (this._preemptiveGeneration !== undefined) {
      const preemptive = this._preemptiveGeneration;
      // make sure the onUserTurnCompleted didn't change some request parameters
      // otherwise invalidate the preemptive generation
      if (
        transcriptsEquivalent(preemptive.info.newTranscript, userMessage?.rawTextContent) &&
        preemptive.chatCtx.isEquivalent(chatCtx) &&
        preemptive.tools.equals(this.tools) &&
        isSameToolChoice(preemptive.toolChoice, this.toolChoice) &&
        steerToolCalls === undefined &&
        steerToolChoice === undefined
      ) {
        speechHandle = preemptive.speechHandle;
        // The pipeline task retains the ChatMessage created for preemptive generation.
        // Reconcile it with the finalized message before scheduling so conversation
        // history keeps the final transcript and onUserTurnCompleted edits.
        if (userMessage) {
          preemptive.userMessage.content = [...userMessage.content];
          Object.assign(preemptive.userMessage.extra, userMessage.extra);
          preemptive.userMessage.metrics = userMetricsReport;
          preemptive.userMessage.transcriptConfidence = userMessage.transcriptConfidence;
        }
        this.scheduleSpeech(speechHandle, SpeechHandle.SPEECH_PRIORITY_NORMAL);
        this.logger.debug(
          {
            preemptiveLeadTime: Date.now() - preemptive.createdAt,
          },
          'using preemptive generation',
        );
      } else {
        this.logger.warn(
          'preemptive generation invalidated after `onUserTurnCompleted` because the transcript, chat context, tools, or tool choice changed',
        );
        discardedPreemptive = preemptive.speechHandle;
        preemptive.speechHandle._cancel('user_turn');
      }

      this._preemptiveGeneration = undefined;
    }

    if (speechHandle === undefined) {
      // Ensure the new message is passed to generateReply
      // This preserves the original message id, making it easier for users to track responses
      speechHandle = this.generateReply({
        userMessage,
        chatCtx,
        instructions: replyInstructions,
        toolChoice: steerToolChoice,
        directToolCalls: steerToolCalls,
        directToolCallsReply,
        inputDetails: { modality: 'audio' },
        // the invalidated preemptive attempt answered this same turn: one agent_turn
        continueTurnFrom: discardedPreemptive,
      });
    }

    turnHooks?.onAgentTurnCommitted(speechHandle);

    const eouMetrics: EOUMetrics = {
      type: 'eou_metrics',
      timestamp: Date.now(),
      endOfUtteranceDelayMs: info.endOfUtteranceDelay ?? 0,
      transcriptionDelayMs: info.transcriptionDelay ?? 0,
      onUserTurnCompletedDelayMs: callbackDuration,
      lastSpeakingTimeMs: info.stoppedSpeakingAt ?? 0,
      speechId: speechHandle.id,
    };

    this.agentSession.emit(
      AgentSessionEventTypes.MetricsCollected,
      createMetricsCollectedEvent({ metrics: eouMetrics }),
    );
  }

  /**
   * Await transcription setup until speech is interrupted or the signal aborts.
   * On cancellation, return null and cancel any eventual output stream without
   * waiting for the hook. Otherwise, transfer stream ownership to the caller.
   */
  private async resolveTranscriptionNode(
    transcription: ReturnType<Agent['transcriptionNode']>,
    speechHandle: SpeechHandle,
    signal: AbortSignal,
  ): Promise<Awaited<ReturnType<Agent['transcriptionNode']>>> {
    await speechHandle.waitIfNotInterrupted([raceWithAbort(transcription, signal)]);
    if (speechHandle.interrupted || signal.aborted) {
      // A hook may ignore cancellation. Only dispose of its eventual stream.
      void transcription
        .then((source) => source?.cancel())
        .catch((error) => {
          this.logger.debug({ error }, 'failed to close cancelled transcription node');
        });
      return null;
    }
    return transcription;
  }

  private async ttsTask(
    stateLease: AgentStateLease,
    text: string | ReadableStream<string>,
    addToChatCtx: boolean,
    modelSettings: ModelSettings,
    replyAbortController: AbortController,
    audio?: ReadableStream<AudioFrame> | null,
  ): Promise<void> {
    return withAgentTurn(
      stateLease.speechHandle,
      { rootContext: this.agentSession.rootSpanContext, agentLabel: this.agent.id },
      () =>
        this.ttsTaskImpl(
          stateLease,
          text,
          addToChatCtx,
          modelSettings,
          replyAbortController,
          audio,
        ),
    );
  }

  private async ttsTaskImpl(
    stateLease: AgentStateLease,
    text: string | ReadableStream<string>,
    addToChatCtx: boolean,
    modelSettings: ModelSettings,
    replyAbortController: AbortController,
    audio?: ReadableStream<AudioFrame> | null,
  ): Promise<void> {
    const { speechHandle } = stateLease;

    speechHandleStorage.enterWith(speechHandle);

    const transcriptionOutput = this.agentSession.output.transcriptionEnabled
      ? this.agentSession.output.transcription
      : null;

    const audioOutput = this.agentSession.output.audioEnabled
      ? this.agentSession.output.audio
      : null;

    const authorizationTasks: Promise<unknown>[] = [speechHandle._waitForAuthorization()];
    if (speechHandle.allowInterruptions) {
      authorizationTasks.push(this.userSilenceEvent.wait());
    }
    await speechHandle.waitIfNotInterrupted(authorizationTasks);
    recordQueueWait(speechHandle);

    if (speechHandle.interrupted) {
      recordInterruption(speechHandle);
      await Promise.allSettled([
        text instanceof ReadableStream ? text.cancel() : undefined,
        audio?.cancel(),
      ]);
      return;
    }

    let baseStream: ReadableStream<string>;
    if (text instanceof ReadableStream) {
      baseStream = text;
    } else {
      baseStream = new ReadableStream({
        start(controller) {
          controller.enqueue(text);
          controller.close();
        },
      });
    }

    // Only synthesis needs a second text consumer. A cancelled tee branch waits
    // for its sibling, so an unused branch would prevent forwarding from settling.
    const [textSource, audioSource] = audioOutput && !audio ? baseStream.tee() : [baseStream, null];
    const forwardingController = new AbortController();
    const abortForwarding = () => forwardingController.abort();
    replyAbortController.signal.addEventListener('abort', abortForwarding, { once: true });
    if (replyAbortController.signal.aborted) abortForwarding();
    const unusedSources: Promise<unknown>[] = [];
    const cancelUnused = (source: ReadableStream<unknown> | null | undefined) => {
      if (source && !source.locked) {
        unusedSources.push(
          source.cancel().catch((error) => {
            this.logger.debug({ error }, 'failed to cancel unused say stream');
          }),
        );
      }
    };
    const transcriptionInput = createActivityInput(textSource, forwardingController.signal);

    const tasks: Array<Task<void>> = [];

    let audioOut: _AudioOut | null = null;
    let textOut: _TextOut | null = null;
    let replyTtsGenData: _TTSGenerationData | null = null;
    let trNode: ReadableStream<string | TimedString> | null = null;
    try {
      trNode = await this.resolveTranscriptionNode(
        this.agent.transcriptionNode(transcriptionInput.stream, {}),
        speechHandle,
        replyAbortController.signal,
      );
      if (speechHandle.interrupted || replyAbortController.signal.aborted) return;
      if (trNode) {
        const [textForwardTask, _textOut] = performTextForwarding(
          trNode,
          forwardingController,
          transcriptionOutput,
        );
        textOut = _textOut;
        tasks.push(textForwardTask);
        trNode = null;
        // A returned stream can acquire its input reader after asynchronous setup.
        textForwardTask.addDoneCallback(transcriptionInput.cancel);
      } else {
        transcriptionInput.cancel();
      }

      let replyStartedSpeakingAt: number | undefined;
      let replyStartedForwardingAt: number | undefined;

      const onFirstFrame = (audioOut: _AudioOut | null, startedSpeakingAt: number = Date.now()) => {
        replyStartedSpeakingAt = startedSpeakingAt;
        replyStartedForwardingAt = audioOut?.startedForwardingAt ?? replyStartedSpeakingAt;
        if (!this.tryStartAgentSpeech(stateLease, startedSpeakingAt)) return;
        if (this.audioRecognition) {
          this.audioRecognition.onStartOfAgentSpeech(replyStartedSpeakingAt);
        }
        if (this.isInterruptionDetectionEnabled) {
          this.disableVadInterruptionSoon();
        }
      };

      if (!audioOutput) {
        if (textOut) {
          textOut.firstTextFut.await
            .then(() => onFirstFrame(null))
            .catch(() => this.logger.debug('firstTextFut cancelled before first frame'));
        }
      } else {
        if (audioSource) {
          // generate audio using TTS
          const [ttsTask, ttsGenData] = performTTSInference(
            (...args) => this.agent.ttsNode(...args),
            audioSource,
            modelSettings,
            forwardingController,
            this.tts?.model,
            this.tts?.provider,
            this.agentSession.sessionOptions.ttsReadIdleTimeout,
            this.agentSession.sessionOptions.ttsTextTransforms,
            { cancelOnFinish: true, onError: abortForwarding },
          );
          tasks.push(ttsTask);
          replyTtsGenData = ttsGenData;

          const [forwardTask, _audioOut] = performAudioForwarding(
            ttsGenData.audioStream,
            audioOutput,
            forwardingController,
            () => this.reconcilePlayoutPause(speechHandle),
            this.agentSession.sessionOptions.forwardAudioIdleTimeout,
            ttsGenData,
          );
          tasks.push(forwardTask);
          audioOut = _audioOut;
        } else {
          // use the provided audio
          const [forwardTask, _audioOut] = performAudioForwarding(
            audio!,
            audioOutput,
            forwardingController,
            () => this.reconcilePlayoutPause(speechHandle),
            this.agentSession.sessionOptions.forwardAudioIdleTimeout,
          );
          tasks.push(forwardTask);
          audioOut = _audioOut;
        }
        const audioOutForCb = audioOut;
        audioOut.firstFrameFut.await
          .then((ts) => onFirstFrame(audioOutForCb, ts))
          .catch(() => this.logger.debug('firstFrameFut cancelled before first frame'));
      }

      await speechHandle.waitIfNotInterrupted(tasks.map((task) => task.result));

      let playbackEv: PlaybackFinishedEvent | undefined;
      if (audioOutput) {
        const playout = audioOutput.waitForPlayout();
        await speechHandle.waitIfNotInterrupted([playout]);
        if (!speechHandle.interrupted) playbackEv = await playout;
      }

      if (speechHandle.interrupted) {
        abortForwarding();
        await Promise.allSettled(tasks.map((task) => task.result));
        if (audioOutput) {
          audioOutput.clearBuffer();
          playbackEv = await audioOutput.waitForPlayout();
        }
      }

      recordInterruption(speechHandle);
      let forwardedText = textOut?.text ?? '';
      const interruptedPlayback = speechHandle.interrupted ? playbackEv : undefined;
      if (audioOutput && interruptedPlayback) {
        // If this speech supplied no frames, waitForPlayout returns the previous segment's event.
        let played = false;
        if (audioOut && audioOutput.capturedPlayoutSegments > audioOut.capturedSegmentsBefore) {
          trace
            .getSpan(speechHandle._agentTurnContext ?? otelContext.active())
            ?.setAttribute(traceTypes.ATTR_PLAYOUT_POSITION, interruptedPlayback.playbackPosition);
          played =
            interruptedPlayback.playbackPosition > 0 ||
            (!audioOutput._playbackStartIsEstimated &&
              audioOut.firstFrameFut.done &&
              !audioOut.firstFrameFut.rejected);
        }
        forwardedText = played ? interruptedPlayback.synchronizedTranscript ?? forwardedText : '';
      }

      if (addToChatCtx && (!interruptedPlayback || forwardedText)) {
        const replyStoppedSpeakingAt = Date.now();
        const replyAssistantMetrics: MetricsReport = {};
        if (replyTtsGenData?.ttfb !== undefined) {
          replyAssistantMetrics.ttsNodeTtfb = replyTtsGenData.ttfb;
        }
        if (replyStartedSpeakingAt !== undefined) {
          replyAssistantMetrics.startedSpeakingAt = replyStartedSpeakingAt / 1000; // ms -> seconds
          replyAssistantMetrics.stoppedSpeakingAt = replyStoppedSpeakingAt / 1000; // ms -> seconds

          if (replyStartedForwardingAt !== undefined) {
            replyAssistantMetrics.playbackLatency =
              (replyStartedSpeakingAt - replyStartedForwardingAt) / 1000; // ms -> seconds
          }
        }

        const message = ChatMessage.create({
          role: 'assistant',
          content: forwardedText,
          interrupted: speechHandle.interrupted,
          createdAt: replyStartedSpeakingAt ?? Date.now(),
          metrics: replyAssistantMetrics,
        });
        this.agent._chatCtx.insert(message);
        speechHandle._itemAdded([message]);
        this.agentSession._conversationItemAdded(message);
      }

      if (this.releaseAgentStateLease(stateLease, 'speaking')) {
        this.onEndOfAgentSpeech(Date.now());
        this.restoreInterruptionByAudioActivity();
      }
    } finally {
      replyAbortController.signal.removeEventListener('abort', abortForwarding);
      // Release every sibling before joining cancellation, including consumers
      // skipped by a null or failed hook.
      abortForwarding();
      transcriptionInput.cancel();
      cancelUnused(trNode);
      cancelUnused(textSource);
      cancelUnused(audioSource);
      cancelUnused(audio);
      cancelUnused(replyTtsGenData?.audioStream);
      await Promise.allSettled([
        transcriptionInput.done,
        ...tasks.map((task) => task.result),
        ...unusedSources,
      ]);
      this.settleFirstFrameFut(audioOut);
    }
  }

  /**
   * Reject `firstFrameFut` if it is still pending, dropping the PLAYBACK_STARTED
   * listener registered in `performAudioForwarding`. Called by the reply tasks once
   * the playout window has ended (finished or interrupted). `forwardAudio` no longer
   * settles the future itself so that a frame which plays late — after a
   * false-interruption resume (#1909) or a remote avatar's deferred
   * `lk.playback_started` notification (#1960) — can still resolve it.
   */
  private settleFirstFrameFut(audioOut: _AudioOut | null | undefined): void {
    if (audioOut && !audioOut.firstFrameFut.done) {
      audioOut.firstFrameFut.reject(new Error('playout finished before playback started'));
    }
  }

  private _pipelineReplyTaskImpl = async ({
    stateLease,
    chatCtx,
    toolCtx,
    modelSettings,
    replyAbortController,
    instructions,
    newMessage,
    span,
    _previousUserMetrics,
    directToolCalls,
    directToolCallsReply,
    checkUserTurn,
  }: {
    stateLease: AgentStateLease;
    chatCtx: ChatContext;
    toolCtx: ToolContext;
    modelSettings: ModelSettings;
    replyAbortController: AbortController;
    instructions?: string | Instructions;
    newMessage?: ChatMessage;
    span: Span;
    _previousUserMetrics?: MetricsReport;
    directToolCalls?: Readonly<Record<string, Readonly<JSONObject>>>;
    directToolCallsReply: DirectToolCallsReply;
    checkUserTurn: boolean;
  }): Promise<void> => {
    const { speechHandle } = stateLease;

    let steer: string | undefined;
    const guardrail = this.agentSession._guardrail;
    if (checkUserTurn && newMessage && guardrail) {
      const verdict = await guardrail._runUserTurnChecks({
        chatCtx,
        userMessage: newMessage,
        eager: new Map(),
        toolCtx,
        directToolCalls: true,
      });
      if (verdict instanceof BlockResponse) {
        this.agent._chatCtx.insert(newMessage);
        this.agentSession._conversationItemAdded(newMessage);
        if (verdict.say && !speechHandle.interrupted) {
          this.sayGuardrailReplacement(verdict.say);
        }
        return;
      }
      if (verdict instanceof SteerResponse) {
        steer = verdict.instructions || undefined;
        if (verdict.toolChoice !== undefined) {
          modelSettings = { ...modelSettings, toolChoice: verdict._llmToolChoice };
        }
        const calls = verdict._toolCallArguments();
        if (Object.keys(calls).length > 0) {
          directToolCalls = calls;
          if (verdict.toolChoice !== undefined) directToolCallsReply = 'required';
          else if (steer) directToolCallsReply = 'expected';
        }
      }
    }

    // the turn's id, not this step's handle: a model-generated tool reply continues its parent
    span.setAttribute(traceTypes.ATTR_SPEECH_ID, speechHandle._turnSpeechId);
    if (instructions) {
      span.setAttribute(traceTypes.ATTR_INSTRUCTIONS, renderInstructions(instructions));
    }
    if (newMessage) {
      span.setAttribute(traceTypes.ATTR_USER_INPUT, newMessage.rawTextContent || '');
    }

    const localParticipant = this.agentSession._roomIO?.localParticipant;
    if (localParticipant) {
      setParticipantSpanAttributes(span, localParticipant);
    }

    speechHandleStorage.enterWith(speechHandle);

    const audioOutput = this.agentSession.output.audioEnabled
      ? this.agentSession.output.audio
      : null;
    const transcriptionOutput = this.agentSession.output.transcriptionEnabled
      ? this.agentSession.output.transcription
      : null;

    chatCtx = chatCtx.copy();

    // Insert new message into temporary chat context for LLM inference
    if (newMessage) {
      chatCtx.insert(newMessage);
    }
    if (steer) {
      chatCtx.addMessage({ role: 'system', content: steer });
    }

    if (instructions) {
      try {
        updateInstructions({
          chatCtx,
          instructions,
          addIfMissing: true,
        });
      } catch (e) {
        this.logger.error({ error: e }, 'error occurred during updateInstructions');
      }
    }

    // apply the correct variant of the instructions for the turn's input modality
    applyInstructionsModality(chatCtx, { modality: speechHandle.inputDetails.modality });

    // inject expressive instructions (TTS markup guide)
    const expressiveOptions = this._resolveExpressiveOptions();
    if (expressiveOptions !== undefined) {
      this.injectExpressiveInstructions(chatCtx, expressiveOptions, speechHandle);
    } else if (
      // Only scrub when expressive was actually live at some point: this branch is the
      // default path for every session that never enabled the feature, and the scrub
      // mutates stored history using the union of every provider's tag names — so an
      // agent that legitimately writes `<break time="1s"/>` or `<soft>` would have it
      // silently deleted. The stored flag covers a handoff to a TTS without a markup
      // dialect (a fresh activity, same session); the message check covers history
      // restored from an earlier run.
      this.agentSession._expressiveEverActive ||
      hasExpressiveInstructions(chatCtx) ||
      hasExpressiveInstructions(this.agent._chatCtx)
    ) {
      // expressive is off for this turn (an agent override, or a handoff to a TTS without
      // a markup dialect): remove the injected markup guide and scrub markup left in past
      // assistant turns so the LLM isn't instructed or few-shotted into emitting tags
      // nothing downstream converts or strips — an unsupported tag would reach the TTS as
      // literal text and be spoken.
      removeExpressiveInstructions(chatCtx);
      stripAssistantMarkup(chatCtx);
      if (chatCtx !== this.agent._chatCtx) {
        // user turns run on a copy of the agent's history; clean the stored history too so
        // stale markup doesn't survive into future snapshots
        removeExpressiveInstructions(this.agent._chatCtx);
        stripAssistantMarkup(this.agent._chatCtx);
      }
    }

    const runningCalls = getRunningTasks(this.agentSession);
    _injectRunningToolCalls(chatCtx, runningCalls);
    const tasks: Array<Task<void>> = [];
    const deltaScope =
      !directToolCalls && this.agentSession.sessionOptions.recordingOptions.inputDelta
        ? this.inputDeltaTracker.begin()
        : undefined;
    const llmAbortController = new AbortController();
    const abortLlm = () => llmAbortController.abort();
    if (replyAbortController.signal.aborted) {
      abortLlm();
    } else {
      replyAbortController.signal.addEventListener('abort', abortLlm, { once: true });
    }
    const startLlmInference = () =>
      performLLMInference(
        // preserve `this` context in llmNode
        (...args) => this.agent.llmNode(...args),
        chatCtx,
        toolCtx,
        modelSettings,
        llmAbortController,
        this.llm?.model,
        this.llm?.provider,
      );
    const [llmTask, llmGenData] = directToolCalls
      ? performDirectToolCalls(directToolCalls, toolCtx)
      : deltaScope
        ? inputDelta.runWithScope(deltaScope, startLlmInference)
        : startLlmInference();
    tasks.push(llmTask);
    // as python's _on_llm_task_done: a genuine LLM failure (not a cancellation) fails the
    // speech, through exception() and the agent_turn span. Nothing else awaits this task's
    // rejection: the pipeline reads the node's streams, not its result
    void llmTask.result.catch((error: unknown) => {
      if ((error as Error | undefined)?.name !== 'AbortError') speechHandle._error ??= error;
    });

    interface SpeechSegment {
      textStream: ReadableStream<string>;
      textWriter: WritableStreamDefaultWriter<string>;
      ttsTextWriter?: WritableStreamDefaultWriter<string>;
      ttsTask?: Task<void>;
      ttsGenData?: _TTSGenerationData;
    }

    type SegmentOutput = ForwardOutput;

    const segmentQueue = new AsyncIterableQueue<SpeechSegment>();
    let synthesizeTask: Task<void> | null = null;
    let sentenceBlock: BlockResponse | undefined;

    const onSentenceBlocked = async (response: BlockResponse): Promise<void> => {
      // Already-approved sentences still play. A tool call emitted before this verdict may
      // still run and start a follow-up; holding those calls is a known source limitation.
      sentenceBlock = response;
      llmTask.cancel();
    };

    const produceSegments = async (controller: AbortController): Promise<void> => {
      let current: SpeechSegment | null = null;
      let prevTtsTask: Task<void> | null = null;

      const startSegment = async (): Promise<SpeechSegment> => {
        if (prevTtsTask) {
          await prevTtsTask.result;
        }

        const textStream = new IdentityTransform<string>();
        const segment: SpeechSegment = {
          textStream: textStream.readable,
          textWriter: textStream.writable.getWriter(),
        };

        if (audioOutput) {
          const ttsInput = new IdentityTransform<string>();
          const [ttsTask, ttsGenData] = performTTSInference(
            (...args) => this.agent.ttsNode(...args),
            ttsInput.readable,
            modelSettings,
            replyAbortController,
            this.tts?.model,
            this.tts?.provider,
            this.agentSession.sessionOptions.ttsReadIdleTimeout,
            this.agentSession.sessionOptions.ttsTextTransforms,
          );
          tasks.push(ttsTask);
          prevTtsTask = ttsTask;
          void ttsTask.result.catch(() => {
            // Nothing generated past a failed TTS can be spoken, so stop the LLM there.
            if (!ttsTask.cancelled) llmTask.cancel();
          });
          segment.ttsTextWriter = ttsInput.writable.getWriter();
          segment.ttsTask = ttsTask;
          segment.ttsGenData = ttsGenData;
        }

        segmentQueue.put(segment);
        return segment;
      };

      const endSegment = async () => {
        if (!current) return;
        const segment = current;
        current = null;
        const closed = await Promise.allSettled([
          segment.textWriter.close(),
          segment.ttsTextWriter?.close(),
        ]);
        const failed = closed.find((result) => result.status === 'rejected');
        if (failed?.status === 'rejected') throw failed.reason;
      };

      // Leaving the loop early must not cancel the LLM's text stream: that errors its writer,
      // and the LLM task then reports a failed generation.
      const textSource: AsyncIterable<string | FlushSentinel> = guardrail?._hasChecks(
        'agent_sentence',
      )
        ? guardrail._gateAgentSentences(llmGenData.textStream, {
            chatCtx,
            speechId: speechHandle.id,
            onBlock: onSentenceBlocked,
            signal: controller.signal,
          })
        : llmGenData.textStream.values({ preventCancel: true });
      try {
        for await (const value of textSource) {
          if (controller.signal.aborted) break;
          if (isFlushSentinel(value)) {
            await endSegment();
            continue;
          }

          if (current === null) {
            current = await startSegment();
          }
          await current.textWriter.write(value);
          await current.ttsTextWriter?.write(value);
        }
      } finally {
        try {
          await endSegment();
        } finally {
          segmentQueue.close();
        }
      }
    };

    // Start preemptive synthesis if enabled. Otherwise it starts after scheduling below.
    const preemptiveOpts = this.agentSession.sessionOptions.turnHandling.preemptiveGeneration;
    if (audioOutput && preemptiveOpts.enabled && preemptiveOpts.preemptiveTts) {
      synthesizeTask = Task.from(
        (controller) => produceSegments(controller),
        replyAbortController,
        'AgentActivity.pipelineReply.produceSegments',
      );
      tasks.push(synthesizeTask);
    }

    await speechHandle.waitIfNotInterrupted([speechHandle._waitForScheduled()]);

    if (deltaScope && speechHandle.scheduled) deltaScope.commit();

    let userMetrics: MetricsReport | undefined = _previousUserMetrics;
    // Add new message to actual chat context if the speech is scheduled
    if (newMessage && speechHandle.scheduled) {
      this.agent._chatCtx.insert(newMessage);
      this.agentSession._conversationItemAdded(newMessage);
      userMetrics = newMessage.metrics;
    }

    if (speechHandle.interrupted) {
      recordInterruption(speechHandle);
      replyAbortController.abort();
      await cancelAndWait(tasks);
      return;
    }

    if (synthesizeTask === null) {
      synthesizeTask = Task.from(
        (controller) => produceSegments(controller),
        replyAbortController,
        'AgentActivity.pipelineReply.produceSegments',
      );
      tasks.push(synthesizeTask);
    }

    this.acquireAgentStateLease(stateLease, 'thinking');

    const authorizationTasks: Promise<unknown>[] = [speechHandle._waitForAuthorization()];
    if (speechHandle.allowInterruptions) {
      authorizationTasks.push(this.userSilenceEvent.wait());
    }
    await speechHandle.waitIfNotInterrupted(authorizationTasks);
    speechHandle._clearAuthorization();
    recordQueueWait(speechHandle);

    const replyStartedAt = Date.now();

    let agentStartedSpeakingAt: number | undefined;
    let agentStartedForwardingAt: number | undefined;
    let firstTtsGenData: _TTSGenerationData | null = null;
    const onFirstFrame = (
      audioOutRef: _AudioOut | null,
      startedSpeakingAt: number = Date.now(),
    ) => {
      if (agentStartedSpeakingAt !== undefined) return;
      agentStartedSpeakingAt = startedSpeakingAt;
      agentStartedForwardingAt = audioOutRef?.startedForwardingAt ?? agentStartedSpeakingAt;
      if (!this.tryStartAgentSpeech(stateLease, startedSpeakingAt)) return;
      if (this.audioRecognition) {
        this.audioRecognition.onStartOfAgentSpeech(agentStartedSpeakingAt);
      }
      if (this.isInterruptionDetectionEnabled) {
        this.disableVadInterruptionSoon();
      }
    };

    const useAlignedTranscript = Boolean(
      audioOutput && this.useTtsAlignedTranscript && this.tts?.capabilities.alignedTranscript,
    );

    const forwardSegment = async (segment: SpeechSegment): Promise<SegmentOutput> => {
      const output: SegmentOutput = {
        textOut: null,
        audioOut: null,
        played: 'skipped',
        playbackPositionInS: 0,
      };
      const segmentAbortController = new AbortController();
      const abortSegment = () => segmentAbortController.abort();
      replyAbortController.signal.addEventListener('abort', abortSegment, { once: true });
      if (replyAbortController.signal.aborted) abortSegment();
      const forwardTasks: Task<void>[] = [];
      let nodeInput: ReturnType<typeof createActivityInput<string | TimedString>> | undefined;
      let trNodeResult: ReadableStream<string | TimedString> | null = null;

      try {
        let transcriptionInput: ReadableStream<string | TimedString> = segment.textStream;
        if (useAlignedTranscript && segment.ttsGenData && segment.ttsTask) {
          const timedTextsStream = await ThrowsPromise.race([
            segment.ttsGenData.timedTextsFut.await,
            segment.ttsTask.result.catch(() =>
              this.logger.warn('TTS task failed before resolving timedTextsFut'),
            ),
          ]);
          if (timedTextsStream) {
            this.logger.debug('using TTS aligned transcripts for transcription node input');
            // A server-side fallback can serve the turn without word timings; the timed
            // stream then ends empty and the generated text is forwarded instead.
            transcriptionInput = alignedTranscriptOrText(
              timedTextsStream,
              segment.textStream,
              segmentAbortController.signal,
              () => segment.ttsGenData?.error != null,
            );
          }
        }

        // The segment producer also feeds TTS and must finish independently.
        nodeInput = createActivityInput(transcriptionInput, segmentAbortController.signal, {
          preventCancel: true,
        });
        trNodeResult = await this.resolveTranscriptionNode(
          this.agent.transcriptionNode(nodeInput.stream, modelSettings),
          speechHandle,
          replyAbortController.signal,
        );
        if (speechHandle.interrupted || replyAbortController.signal.aborted) return output;
        if (trNodeResult) {
          const [task, textOut] = performTextForwarding(
            trNodeResult,
            segmentAbortController,
            transcriptionOutput,
          );
          forwardTasks.push(task);
          trNodeResult = null;
          output.textOut = textOut;
          task.addDoneCallback(nodeInput.cancel);
        } else {
          nodeInput.cancel();
        }

        if (audioOutput && segment.ttsGenData) {
          const [forwardTask, audioOut] = performAudioForwarding(
            segment.ttsGenData.audioStream,
            audioOutput,
            segmentAbortController,
            () => this.reconcilePlayoutPause(speechHandle),
            this.agentSession.sessionOptions.forwardAudioIdleTimeout,
            segment.ttsGenData,
          );
          forwardTasks.push(forwardTask);
          output.audioOut = audioOut;
          audioOut.firstFrameFut.await
            .then((ts) => onFirstFrame(audioOut, ts))
            .catch(() => this.logger.debug('firstFrameFut cancelled before first frame'));
        } else if (output.textOut) {
          output.textOut.firstTextFut.await
            .then(() => onFirstFrame(null))
            .catch(() => this.logger.debug('firstTextFut cancelled before first frame'));
        }

        await speechHandle.waitIfNotInterrupted(forwardTasks.map((task) => task.result));
        let playbackEv: PlaybackFinishedEvent | undefined;
        if (!speechHandle.interrupted && audioOutput) {
          const playoutPromise = audioOutput.waitForPlayout();
          await speechHandle.waitIfNotInterrupted([playoutPromise]);
          if (!speechHandle.interrupted) {
            playbackEv = await playoutPromise;
          }
        }

        if (speechHandle.interrupted) {
          await cancelAndWait(forwardTasks, REPLY_TASK_CANCEL_TIMEOUT);
          if (audioOutput) {
            audioOutput.clearBuffer();
            // During shutdown (room disconnected / activity closing) the
            // output may never report playback finished — don't park forever
            // on a promise that cannot resolve, or the turn is lost (#2041).
            // The abort signal fires when the reply task is cancelled, so
            // racing it lets the commit below still happen; we only lose the
            // final playback position, not the turn.
            const interruptedPlaybackEv = await raceWithAbort(
              audioOutput.waitForPlayout(),
              replyAbortController.signal,
            );
            // A reported playback position is proof of partial playback even when
            // the playback-started notification hasn't arrived yet (remote avatar
            // outputs deliver it via RPC, which can race with the interruption).
            // It only counts as evidence when THIS segment bumped the output's
            // segment count — the same condition under which waitForPlayout waits
            // for this segment's playback event instead of returning a stale one
            // from a previous segment (see _AudioOut.capturedSegmentsBefore).
            const playedOwnFrame =
              output.audioOut != null &&
              audioOutput.capturedPlayoutSegments > output.audioOut.capturedSegmentsBefore;
            if (
              interruptedPlaybackEv &&
              ((output.audioOut?.firstFrameFut.done && !output.audioOut.firstFrameFut.rejected) ||
                (playedOwnFrame && interruptedPlaybackEv.playbackPosition > 0))
            ) {
              output.played = 'partial';
              output.playbackPositionInS = interruptedPlaybackEv.playbackPosition;
              output.synchronizedTranscript = interruptedPlaybackEv.synchronizedTranscript;
            } else if (
              output.audioOut?.firstFrameFut.done &&
              !output.audioOut.firstFrameFut.rejected
            ) {
              // Playback started but the output went away before reporting a
              // final position — the visitor heard part of this turn.
              output.played = 'partial';
            }
          } else if (output.textOut?.text) {
            output.played = 'partial';
          }
          return output;
        }

        if (audioOutput && playbackEv) {
          output.ttsFailed = segment.ttsGenData?.error != null;
          if (
            output.ttsFailed &&
            (!output.audioOut ||
              audioOutput.capturedPlayoutSegments <= output.audioOut.capturedSegmentsBefore)
          ) {
            // No audio from this segment played, so the event belongs to an earlier segment.
            return output;
          }
          output.played = output.ttsFailed ? 'partial' : 'full';
          output.playbackPositionInS = playbackEv.playbackPosition;
          output.synchronizedTranscript = playbackEv.synchronizedTranscript;
        } else if (output.textOut?.text) {
          output.played = 'full';
        }
        return output;
      } finally {
        replyAbortController.signal.removeEventListener('abort', abortSegment);
        abortSegment();
        nodeInput?.cancel();
        await Promise.allSettled([
          nodeInput?.done,
          ...forwardTasks.map((task) => task.result),
          trNodeResult?.cancel(),
        ]);
        // The segment's playout window is over; settle a still-pending
        // firstFrameFut so the playback-started listener is detached.
        this.settleFirstFrameFut(output.audioOut);
      }
    };

    //TODO(AJS-272): before executing tools, make sure we generated all the text
    // (this ensure everything is kept ordered)

    // items are ordered by `createdAt`
    const onToolExecutionStarted = (f: FunctionCall) => {
      // function call is created during LLM generation, might be before the speech is authorized
      // reset the `createdAt` to the start time of the tool execution
      f.createdAt = Date.now();
      speechHandle._itemAdded([f]);
      this.agent._chatCtx.items.push(f);
      this.agentSession._toolItemsAdded([f]);
    };

    const onToolExecutionCompleted = (out: ToolExecutionOutput) => {
      speechHandle._itemAdded([out.toolCallOutput]);
    };

    const [executeToolsTask, toolOutput] = performToolExecutions({
      agentName: this.agent.id,
      session: this.agentSession,
      speechHandle,
      toolCtx,
      // The choice applies to the LLM step after direct calls, not calls the LLM did not make.
      toolChoice: directToolCalls ? undefined : modelSettings.toolChoice,
      toolCallStream: llmGenData.toolCallStream,
      controller: replyAbortController,
      onToolExecutionStarted,
      onToolExecutionCompleted,
    });

    const segmentOutputs: SegmentOutput[] = [];

    while (!speechHandle.interrupted) {
      const nextSegment = segmentQueue.next();
      await speechHandle.waitIfNotInterrupted([nextSegment]);
      if (speechHandle.interrupted) break;

      const { done, value: segment } = await nextSegment;
      if (done) break;

      if (firstTtsGenData === null && segment.ttsGenData) {
        firstTtsGenData = segment.ttsGenData;
      }

      const output = await forwardSegment(segment);
      segmentOutputs.push(output);
      if (output.played === 'partial') break;
    }

    const agentStoppedSpeakingAt = Date.now();
    const assistantMetrics: MetricsReport = {};

    if (llmGenData.ttft !== undefined) {
      assistantMetrics.llmNodeTtft = llmGenData.ttft; // already in seconds
    }
    if (firstTtsGenData?.ttfb !== undefined) {
      assistantMetrics.ttsNodeTtfb = firstTtsGenData.ttfb; // already in seconds
    }
    if (agentStartedSpeakingAt !== undefined) {
      assistantMetrics.startedSpeakingAt = agentStartedSpeakingAt / 1000; // ms -> seconds
      assistantMetrics.stoppedSpeakingAt = agentStoppedSpeakingAt / 1000; // ms -> seconds

      if (agentStartedForwardingAt !== undefined) {
        assistantMetrics.playbackLatency =
          (agentStartedSpeakingAt - agentStartedForwardingAt) / 1000; // ms -> seconds
      }

      if (userMetrics?.stoppedSpeakingAt !== undefined) {
        const e2eLatency = agentStartedSpeakingAt / 1000 - userMetrics.stoppedSpeakingAt;
        assistantMetrics.e2eLatency = e2eLatency;
        span.setAttribute(traceTypes.ATTR_E2E_LATENCY, e2eLatency);
        recordUserTurnStages(span, userMetrics);
      }
    }

    span.setAttribute(traceTypes.ATTR_SPEECH_INTERRUPTED, speechHandle.interrupted);
    recordInterruption(speechHandle);
    if (speechHandle.interrupted && segmentOutputs.length) {
      span.setAttribute(
        traceTypes.ATTR_PLAYOUT_POSITION,
        segmentOutputs.reduce((total, out) => total + out.playbackPositionInS, 0),
      );
    }
    let hasSpeechMessage = false;

    if (speechHandle.interrupted) {
      this.logger.debug(
        { speech_id: speechHandle.id },
        'aborting all pipeline reply tasks due to interruption',
      );

      replyAbortController.abort();
      await cancelAndWait(tasks);

      const forwardedText = segmentOutputs.map(forwardedTextFor).join('');

      if (forwardedText) {
        hasSpeechMessage = true;
        const message = ChatMessage.create({
          role: 'assistant',
          content: forwardedText,
          id: llmGenData.id,
          interrupted: true,
          createdAt: replyStartedAt,
          metrics: assistantMetrics,
          ...(Object.keys(llmGenData.generatedExtra).length > 0
            ? { extra: llmGenData.generatedExtra }
            : {}),
        });
        chatCtx.insert(message);
        this.agent._chatCtx.insert(message);
        speechHandle._itemAdded([message]);
        this.agentSession._conversationItemAdded(message);
        span.setAttribute(traceTypes.ATTR_RESPONSE_TEXT, forwardedText);
      }

      if (this.releaseAgentStateLease(stateLease, 'speaking')) {
        this.onEndOfAgentSpeech(Date.now());
        if (this.isInterruptionDetectionEnabled) {
          this.restoreInterruptionByAudioActivity();
        }
      }

      this.logger.info(
        { speech_id: speechHandle.id, 'lk.pii.message': forwardedText },
        'playout completed with interrupt',
      );
      if (speechHandle._hasGenerations) {
        speechHandle._markGenerationDone();
      }
      await this.cancelToolExecutions(executeToolsTask, speechHandle, toolOutput);
      this._commitInterruptedToolOutputs(toolOutput, speechHandle);
      return;
    }

    const forwardedText = segmentOutputs.map(forwardedTextFor).join('');
    const ttsFailed = segmentOutputs.some((output) => output.ttsFailed);
    if (forwardedText) {
      hasSpeechMessage = true;
      const message = ChatMessage.create({
        role: 'assistant',
        id: llmGenData.id,
        // A reply cut short by failed TTS reads as interrupted to the LLM.
        interrupted: ttsFailed,
        createdAt: replyStartedAt,
        content: forwardedText,
        metrics: assistantMetrics,
        ...(Object.keys(llmGenData.generatedExtra).length > 0
          ? { extra: llmGenData.generatedExtra }
          : {}),
      });
      chatCtx.insert(message);
      this.agent._chatCtx.insert(message);
      speechHandle._itemAdded([message]);
      this.agentSession._conversationItemAdded(message);
      span.setAttribute(traceTypes.ATTR_RESPONSE_TEXT, forwardedText);
      this.logger.info(
        { speech_id: speechHandle.id, 'lk.pii.message': forwardedText },
        'playout completed without interruption',
      );
    }

    if (sentenceBlock?.say && !speechHandle.interrupted && !this.agentSession._closing) {
      this.sayGuardrailReplacement(sentenceBlock.say);
    }

    if (
      !speechHandle.interrupted &&
      toolOutput.output.length > 0 &&
      this.updateAgentState(stateLease, 'thinking')
    ) {
      this.onEndOfAgentSpeech(Date.now());
      if (this.isInterruptionDetectionEnabled) {
        this.restoreInterruptionByAudioActivity();
      }
    } else if (this.releaseAgentStateLease(stateLease, 'speaking')) {
      this.onEndOfAgentSpeech(Date.now());
      if (this.isInterruptionDetectionEnabled) {
        this.restoreInterruptionByAudioActivity();
      }
    }

    // mark the playout done before waiting for the tool execution
    if (speechHandle._hasGenerations) {
      speechHandle._markGenerationDone();
    }

    const toolExecutionCompleted = await this._waitForToolExecution({
      executeToolsTask,
      toolOutput,
      speechHandle,
    });
    if (!toolExecutionCompleted) return;

    if (toolOutput.output.length === 0) return;

    // important: no agent output should be used after this point
    const { maxToolSteps } = this.agentSession.sessionOptions;
    const maxStepsReached = speechHandle.numSteps >= maxToolSteps + 1;
    if (maxStepsReached) {
      this.logger.warn(
        { speech_id: speechHandle.id, max_tool_steps: maxToolSteps },
        "maximum number of function calls steps reached, generating final response with toolChoice = 'none'",
      );
    }

    const { functionToolsExecutedEvent, newAgentTask } = this.summarizeToolExecutionOutput(
      toolOutput,
      speechHandle,
    );

    this.agentSession.emit(
      AgentSessionEventTypes.FunctionToolsExecuted,
      functionToolsExecutedEvent,
    );

    let schedulingPaused = this.schedulingPaused;
    if (functionToolsExecutedEvent._handoffRequired && newAgentTask !== null) {
      this.agentSession.updateAgent(newAgentTask);
      schedulingPaused = true;
    }

    const pendingToolChoice = directToolCalls ? modelSettings.toolChoice : undefined;
    const replyRequired = directToolCalls !== undefined && directToolCallsReply === 'required';
    const needsReply =
      functionToolsExecutedEvent.hasToolReply ||
      (replyRequired && !schedulingPaused && !maxStepsReached);
    if (directToolCalls && directToolCallsReply !== 'optional' && !needsReply) {
      this.logger.warn(
        {
          speech_id: speechHandle.id,
          tools: Object.keys(directToolCalls),
          draining: schedulingPaused,
        },
        'no reply was generated after the direct tool calls, so the instructions or tool choice given with them were not used',
      );
    }

    const toolMessages = [
      ...functionToolsExecutedEvent.functionCalls,
      ...functionToolsExecutedEvent.functionCallOutputs,
    ] as ChatItem[];

    // Function calls were committed when execution started. Commit their outputs before
    // scheduling a reply so overlapping turns observe the completed tool context.
    const toolCallOutputs = functionToolsExecutedEvent.functionCallOutputs;
    if (toolCallOutputs.length > 0) {
      this.agent._chatCtx.insert(toolCallOutputs);
      this.agentSession._toolItemsAdded(toolCallOutputs);
    }

    if (needsReply && !this.agentSession._closing) {
      _stripRunningToolCalls(chatCtx);
      chatCtx.insert(toolMessages);

      // Increment step count on the existing handle.
      speechHandle._numSteps += 1;

      // Avoid setting tool_choice to "required" or a specific function when passing the
      // results of the LLM's own tool calls back.
      let respondToolChoice: ToolChoice;
      if (maxStepsReached || schedulingPaused || modelSettings.toolChoice === 'none') {
        // 'none' when max steps are reached guarantees a final text response
        respondToolChoice = 'none';
      } else if (replyRequired && pendingToolChoice !== undefined) {
        // a tool the caller named outranks a progress report's request to keep the tools
        // out of its answer
        respondToolChoice = pendingToolChoice;
      } else {
        // After direct tool calls the LLM hasn't had its step yet, so a tool choice given
        // with them is passed on, unless the tools ask for another.
        respondToolChoice =
          _replyToolChoice(
            toolOutput.output
              .filter((out) => out.toolCallOutput.replyRequired)
              .map((out) => out.replyToolChoice),
          ) ??
          pendingToolChoice ??
          'auto';
      }

      // Reuse the same speechHandle for the tool response.
      const toolResponseLease = this.createAgentStateLease(speechHandle);
      const toolResponseTask = this.createSpeechTask({
        taskFn: () =>
          this.pipelineReplyTask(
            toolResponseLease,
            chatCtx,
            toolCtx,
            { toolChoice: respondToolChoice },
            replyAbortController,
            instructions,
            undefined,
            hasSpeechMessage ? undefined : userMetrics,
          ),
        ownedSpeechHandle: speechHandle,
        name: 'AgentActivity.pipelineReply',
      });

      toolResponseTask.result.finally(() => this.onPipelineReplyDone(toolResponseLease));

      this.scheduleSpeech(speechHandle, SpeechHandle.SPEECH_PRIORITY_NORMAL, true);
    }
  };

  private pipelineReplyTask = async (
    stateLease: AgentStateLease,
    chatCtx: ChatContext,
    toolCtx: ToolContext,
    modelSettings: ModelSettings,
    replyAbortController: AbortController,
    instructions?: string | Instructions,
    newMessage?: ChatMessage,
    _previousUserMetrics?: MetricsReport,
    directToolCalls?: Record<string, JSONObject>,
    directToolCallsReply: DirectToolCallsReply = 'optional',
    checkUserTurn: boolean = false,
  ): Promise<void> =>
    withAgentTurn(
      stateLease.speechHandle,
      { rootContext: this.agentSession.rootSpanContext, agentLabel: this.agent.id },
      async (span) => {
        try {
          await this._pipelineReplyTaskImpl({
            stateLease,
            chatCtx,
            toolCtx,
            modelSettings,
            replyAbortController,
            instructions,
            newMessage,
            span,
            _previousUserMetrics,
            directToolCalls,
            directToolCallsReply,
            checkUserTurn,
          });
        } finally {
          // an interruption while the tools run makes the task return early: the verdict is
          // stamped here, whichever way the task left. Not once the turn was handed to a
          // successor (a discarded preemptive attempt unwinding): the verdict is then its
          if (stateLease.speechHandle._agentTurnContext !== undefined) {
            span.setAttribute(
              traceTypes.ATTR_SPEECH_INTERRUPTED,
              stateLease.speechHandle.interrupted,
            );
          }
          recordInterruption(stateLease.speechHandle);
        }
      },
    );

  private async realtimeGenerationTask(
    stateLease: AgentStateLease,
    ev: GenerationCreatedEvent,
    modelSettings: ModelSettings,
    replyAbortController: AbortController,
    addToChatCtx: boolean = true,
    instructions?: string | Instructions,
    tools?: ToolContextEntry[],
  ): Promise<void> {
    const unheardReply = this.unheardResults.beginReply();
    const realtimeUserTurnCount = this.realtimeUserTurnCount;
    return withAgentTurn(
      stateLease.speechHandle,
      { rootContext: this.agentSession.rootSpanContext, agentLabel: this.agent.id },
      async (span) => {
        const inferenceSpan = tracer.startSpan({ name: 'realtime_inference' });
        try {
          return await this._realtimeGenerationTaskImpl({
            stateLease,
            ev,
            modelSettings,
            replyAbortController,
            addToChatCtx,
            instructions,
            tools,
            unheardReply,
            realtimeUserTurnCount,
            span,
            inferenceSpan,
          });
        } finally {
          inferenceSpan.end();
        }
      },
    );
  }

  private async _realtimeGenerationTaskImpl({
    stateLease,
    ev,
    modelSettings,
    replyAbortController,
    addToChatCtx,
    instructions,
    tools,
    unheardReply,
    realtimeUserTurnCount,
    span,
    inferenceSpan,
  }: {
    stateLease: AgentStateLease;
    ev: GenerationCreatedEvent;
    modelSettings: ModelSettings;
    replyAbortController: AbortController;
    addToChatCtx: boolean;
    /** The reply's instructions, reused by its tool follow-up. */
    instructions?: string | Instructions;
    /** The reply's own tools: they run its tool calls and stay on its tool follow-up. */
    tools?: ToolContextEntry[];
    unheardReply: UnheardReply;
    realtimeUserTurnCount: number;
    span: Span;
    inferenceSpan: Span;
  }): Promise<void> {
    const { speechHandle } = stateLease;

    // the turn's id, not this step's handle: a model-generated tool reply continues its parent
    span.setAttribute(traceTypes.ATTR_SPEECH_ID, speechHandle._turnSpeechId);

    const localParticipant = this.agentSession._roomIO?.localParticipant;
    if (localParticipant) {
      setParticipantSpanAttributes(span, localParticipant);
    }

    speechHandleStorage.enterWith(speechHandle);

    const realtimeSession = this.realtimeSession;
    const realtimeModel = this.llm;
    if (!realtimeSession) {
      throw new Error('realtime session is not initialized');
    }
    if (!(realtimeModel instanceof RealtimeModel)) {
      throw new Error('llm is not a realtime model');
    }

    genAI.setRequestAttributes(inferenceSpan, {
      operation: traceTypes.GenAIOperationName.GENERATE_CONTENT,
      provider: realtimeModel.provider,
      model: realtimeModel.model,
      stream: true,
      // a realtime model can be configured text-only
      outputType: this.agentSession.output.audioEnabled
        ? traceTypes.GenAIOutputType.SPEECH
        : traceTypes.GenAIOutputType.TEXT,
    });
    // the provider metrics land here rather than on `agent_turn`; they can arrive after the
    // turn ends, in which case recordRealtimeMetrics opens its own child span
    if (this.realtimeSpans && ev.responseId) {
      this.realtimeSpans.set(ev.responseId, inferenceSpan);
    }

    this.logger.debug(
      { speech_id: speechHandle.id, stepIndex: speechHandle.numSteps },
      'realtime generation started',
    );

    const audioOutput = this.agentSession.output.audioEnabled
      ? this.agentSession.output.audio
      : null;
    const textOutput = this.agentSession.output.transcriptionEnabled
      ? this.agentSession.output.transcription
      : null;
    const toolCtx = tools !== undefined ? new ToolContext(tools) : realtimeSession.tools;

    const toolsDisabled = modelSettings.toolChoice === 'none';

    const authorizationTasks: Promise<unknown>[] = [speechHandle._waitForAuthorization()];
    if (speechHandle.allowInterruptions && !this.rtOverlappingSpeechEnabled) {
      authorizationTasks.push(this.userSilenceEvent.wait());
    }
    await speechHandle.waitIfNotInterrupted(authorizationTasks);
    speechHandle._clearAuthorization();
    recordQueueWait(speechHandle);

    if (speechHandle.interrupted) {
      recordInterruption(speechHandle);
      void this.answerUnstartedCalls(realtimeSession, ev.functionStream, toolsDisabled);
      await this.onRealtimeReplyEnded(unheardReply, '', true, realtimeSession);
      return;
    }

    let startedSpeakingAt: number | undefined;
    const onFirstFrame = (startedAt: number = Date.now()) => {
      if (startedSpeakingAt !== undefined) return;
      startedSpeakingAt = startedAt;
      if (!this.tryStartAgentSpeech(stateLease, startedAt)) return;
      if (this.audioRecognition) {
        this.audioRecognition.onStartOfAgentSpeech(startedAt);
      }
      if (this.isInterruptionDetectionEnabled) {
        this.disableVadInterruptionSoon();
      }
    };

    interface MessageOutput extends ForwardOutput {
      message: MessageGeneration;
      modalities?: ('text' | 'audio')[];
    }

    const tasks: Array<Task<void>> = [];

    const processOneMessage = async (
      msg: MessageGeneration,
      abortController: AbortController,
    ): Promise<MessageOutput> => {
      const messageAbortController = new AbortController();
      const abortMessage = () => messageAbortController.abort();
      abortController.signal.addEventListener('abort', abortMessage, { once: true });
      const output: MessageOutput = {
        message: msg,
        textOut: null,
        audioOut: null,
        modalities: undefined,
        played: 'skipped',
        playbackPositionInS: 0,
      };

      const forwardTasks: Array<Task<void>> = [];
      let ttsTextInput: ReadableStream<string | TimedString> | null = null;
      let trTextInput: ReadableStream<string | TimedString> | undefined;
      let nodeInput: ReturnType<typeof createActivityInput<string | TimedString>> | undefined;
      let generatedAudio: ReadableStream<AudioFrame> | undefined;
      const unusedInputs: Promise<unknown>[] = [];
      const cancelUnusedInput = (source: ReadableStream<unknown> | null | undefined) => {
        if (source && !source.locked) {
          unusedInputs.push(
            source.cancel().catch((error) => {
              this.logger.debug({ error }, 'failed to cancel unused realtime text input');
            }),
          );
        }
      };
      try {
        const msgModalities = msg.modalities ? await msg.modalities : undefined;
        output.modalities = msgModalities;

        if (audioOutput && msgModalities && !msgModalities.includes('audio') && this.tts) {
          if (this.llm instanceof RealtimeModel && this.llm.capabilities.audioOutput) {
            this.logger.warn(
              'text response received from realtime API, falling back to use a TTS model',
            );
          }
          const [_ttsTextInput, _trTextInput] = msg.textStream.tee();
          ttsTextInput = _ttsTextInput;
          trTextInput = _trTextInput;
        } else {
          trTextInput = msg.textStream;
        }

        if (audioOutput) {
          let realtimeAudioResult: ReadableStream<AudioFrame> | null = null;

          if (ttsTextInput) {
            const [ttsTask, ttsGenData] = performTTSInference(
              (...args) => this.agent.ttsNode(...args),
              ttsTextInput,
              modelSettings,
              messageAbortController,
              this.tts?.model,
              this.tts?.provider,
              this.agentSession.sessionOptions.ttsReadIdleTimeout,
              this.agentSession.sessionOptions.ttsTextTransforms,
              { cancelOnFinish: true, onError: abortMessage },
            );
            tasks.push(ttsTask);
            forwardTasks.push(ttsTask);
            realtimeAudioResult = ttsGenData.audioStream;
            generatedAudio = ttsGenData.audioStream;
          } else if (msgModalities && msgModalities.includes('audio')) {
            realtimeAudioResult = await this.agent.realtimeAudioOutputNode(
              msg.audioStream,
              modelSettings,
            );
          } else if (this.llm instanceof RealtimeModel && this.llm.capabilities.audioOutput) {
            this.logger.error(
              { hint: 'configure TTS or use a realtime model with the correct audio modality' },
              'realtime model returned text in audio mode; no audio will play for this message',
            );
          } else {
            this.logger.warn(
              'audio output is enabled but neither tts nor realtime audio is available',
            );
          }

          if (realtimeAudioResult) {
            const [forwardTask, audioOut] = performAudioForwarding(
              realtimeAudioResult,
              audioOutput,
              messageAbortController,
              () => this.reconcilePlayoutPause(speechHandle),
              this.agentSession.sessionOptions.forwardAudioIdleTimeout,
            );
            forwardTasks.push(forwardTask);
            output.audioOut = audioOut;
            audioOut.firstFrameFut.await
              .then((ts) => onFirstFrame(ts))
              .catch(() => this.logger.debug('firstFrameFut cancelled before first frame'));
          }
        }

        nodeInput = createActivityInput(trTextInput, messageAbortController.signal);
        const trNodeResult = await this.agent.transcriptionNode(nodeInput.stream, modelSettings);
        if (trNodeResult) {
          const [textForwardTask, textOut] = performTextForwarding(
            trNodeResult,
            messageAbortController,
            textOutput,
          );
          forwardTasks.push(textForwardTask);
          output.textOut = textOut;
          textForwardTask.addDoneCallback(nodeInput.cancel);
        } else {
          nodeInput.cancel();
        }

        if (!output.audioOut && output.textOut) {
          output.textOut.firstTextFut.await
            .then(() => onFirstFrame())
            .catch(() => this.logger.debug('firstTextFut cancelled before first frame'));
        }

        let playoutEv: PlaybackFinishedEvent | undefined;
        await speechHandle.waitIfNotInterrupted(forwardTasks.map((task) => task.result));
        if (!speechHandle.interrupted && audioOutput) {
          const playoutPromise = audioOutput.waitForPlayout();
          await speechHandle.waitIfNotInterrupted([playoutPromise]);
          if (!speechHandle.interrupted) {
            playoutEv = await playoutPromise;
          }
        }

        if (speechHandle.interrupted) {
          await cancelAndWait(forwardTasks, REPLY_TASK_CANCEL_TIMEOUT);
          if (audioOutput) {
            audioOutput.clearBuffer();
            const playbackEv = await audioOutput.waitForPlayout();
            // A reported playback position is proof of partial playback even when
            // the playback-started notification hasn't arrived yet (remote avatar
            // outputs deliver it via RPC, which can race with the interruption).
            // It only counts as evidence when THIS message bumped the output's
            // segment count — the same condition under which waitForPlayout waits
            // for this message's playback event instead of returning a stale one
            // from a previous message (see _AudioOut.capturedSegmentsBefore).
            const playedOwnFrame =
              output.audioOut != null &&
              audioOutput.capturedPlayoutSegments > output.audioOut.capturedSegmentsBefore;
            if (
              (output.audioOut?.firstFrameFut.done && !output.audioOut.firstFrameFut.rejected) ||
              (playedOwnFrame && playbackEv.playbackPosition > 0)
            ) {
              output.played = 'partial';
              output.playbackPositionInS = playbackEv.playbackPosition;
              output.synchronizedTranscript = playbackEv.synchronizedTranscript;
            }
          } else if (output.textOut?.text) {
            output.played = 'partial';
          }
          return output;
        }

        if (audioOutput && playoutEv) {
          output.played = 'full';
          output.playbackPositionInS = playoutEv.playbackPosition;
          output.synchronizedTranscript = playoutEv.synchronizedTranscript;
        } else if (output.textOut?.text) {
          output.played = 'full';
        }
        return output;
      } finally {
        abortController.signal.removeEventListener('abort', abortMessage);
        abortMessage();
        nodeInput?.cancel();
        cancelUnusedInput(trTextInput);
        cancelUnusedInput(ttsTextInput);
        cancelUnusedInput(generatedAudio);
        await Promise.allSettled([
          nodeInput?.done,
          ...forwardTasks.map((task) => task.result),
          ...unusedInputs,
        ]);
        // The message's playout window is over; settle a still-pending
        // firstFrameFut so the playback-started listener is detached.
        this.settleFirstFrameFut(output.audioOut);
      }
    };

    const processMessages = async (abortController: AbortController, outputs: MessageOutput[]) => {
      const abortMessages = () => abortController.abort();
      replyAbortController.signal.addEventListener('abort', abortMessages, {
        once: true,
      });
      if (replyAbortController.signal.aborted) abortMessages();
      const input = createActivityInput(ev.messageStream, abortController.signal);
      try {
        for await (const msg of input.stream) {
          if (speechHandle.interrupted) {
            break;
          }
          const output = await processOneMessage(msg, abortController);
          outputs.push(output);
          if (output.played === 'partial') break;
        }
      } catch (error) {
        this.logger.error({ error }, 'error reading messages from the realtime API');
      } finally {
        replyAbortController.signal.removeEventListener('abort', abortMessages);
        input.cancel();
        await input.done;
      }
    };

    const messageOutputs: MessageOutput[] = [];
    tasks.push(
      Task.from(
        (controller) => processMessages(controller, messageOutputs),
        undefined,
        'AgentActivity.realtime_generation.process_messages',
      ),
    );

    const overlappingCutOff = () =>
      this.rtOverlappingSpeechEnabled &&
      (this.realtimeUserTurnCount > realtimeUserTurnCount ||
        this.agentSession.userState === 'speaking');

    const addRealtimeMessageOutputs = (outputs: MessageOutput[]) => {
      const traceTextParts: string[] = [];
      for (const output of outputs) {
        if (output.played === 'skipped') continue;

        const interrupted = output.played === 'partial' || overlappingCutOff();
        const forwardedText = forwardedTextFor(output);

        if (interrupted && realtimeModel.capabilities.messageTruncation) {
          // Defense-in-depth: playbackPositionInS can be non-finite when the avatar
          // transport reports no (or an unparseable) playback position. Clamp it so we
          // never serialize NaN -> JSON null into conversation.item.truncate, which the
          // OpenAI Realtime API rejects as `invalid_type`, stalling the interrupted turn.
          const playbackPositionInS = Number.isFinite(output.playbackPositionInS)
            ? output.playbackPositionInS
            : 0;
          void realtimeSession.truncate({
            messageId: output.message.messageId,
            audioEndMs: Math.max(0, Math.floor(playbackPositionInS * 1000)),
            modalities: output.modalities,
            audioTranscript: forwardedText,
          });
        }

        if (!forwardedText) continue;

        traceTextParts.push(forwardedText);
        if (addToChatCtx) {
          const assistantMetrics: MetricsReport = {};
          if (ev.responseId) {
            assistantMetrics.providerRequestIds = [ev.responseId];
          }
          if (startedSpeakingAt !== undefined) {
            assistantMetrics.startedSpeakingAt = startedSpeakingAt / 1000; // ms -> seconds
          }

          const message = ChatMessage.create({
            role: 'assistant',
            content: forwardedText,
            id: output.message.messageId,
            interrupted,
            createdAt: startedSpeakingAt,
            metrics: assistantMetrics,
          });
          this.agent._chatCtx.insert(message);
          speechHandle._itemAdded([message]);
          this.agentSession._conversationItemAdded(message);
        }
      }

      if (traceTextParts.length > 0) {
        span.setAttribute(traceTypes.ATTR_RESPONSE_TEXT, traceTextParts.join('\n'));
      }
    };

    const replyText = () =>
      messageOutputs
        .filter((output) => output.played !== 'skipped')
        .map((output) => forwardedTextFor(output))
        .join('');
    const replyWasCut = () => {
      const text = replyText();
      return (
        overlappingCutOff() ||
        messageOutputs.some((output) => output.played !== 'full') ||
        (speechHandle.interrupted && !text)
      );
    };

    const toolCallInput = createActivityInput(ev.functionStream, replyAbortController.signal);
    const [toolCallStream, toolCallStreamForTracing] = toolCallInput.stream.tee();
    // TODO(brian): append to tracing tees
    const toolCalls: FunctionCall[] = [];

    const readToolStreamTask = async (
      controller: AbortController,
      stream: ReadableStream<FunctionCall>,
    ) => {
      const reader = stream.getReader();
      try {
        while (!controller.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;

          this.logger.debug(
            { 'lk.pii.tool_call': value },
            'received tool call from the realtime API',
          );
          toolCalls.push(value);
        }
      } finally {
        reader.releaseLock();
        toolCallInput.cancel();
        await toolCallInput.done;
      }
    };

    tasks.push(
      Task.from(
        (controller) => readToolStreamTask(controller, toolCallStreamForTracing),
        replyAbortController,
        'AgentActivity.realtime_generation.read_tool_stream',
      ),
    );

    // items are ordered by `createdAt`
    const onToolExecutionStarted = (f: FunctionCall) => {
      // function call is created during the model generation, might be before the speech is
      // authorized; reset the `createdAt` to the start time of the tool execution
      f.createdAt = Date.now();
      speechHandle._itemAdded([f]);
      this.agent._chatCtx.items.push(f);
      this.agentSession._toolItemsAdded([f]);
    };

    const onToolExecutionCompleted = (out: ToolExecutionOutput) => {
      speechHandle._itemAdded([out.toolCallOutput]);
    };

    const [executeToolsTask, toolOutput] = performToolExecutions({
      agentName: this.agent.id,
      session: this.agentSession,
      speechHandle,
      toolCtx,
      toolCallStream,
      toolChoice: modelSettings.toolChoice,
      controller: replyAbortController,
      onToolExecutionStarted,
      onToolExecutionCompleted,
    });

    await speechHandle.waitIfNotInterrupted(tasks.map((task) => task.result));

    if (speechHandle.interrupted) {
      recordInterruption(speechHandle);
      this.logger.debug(
        { speech_id: speechHandle.id },
        'aborting all realtime generation tasks due to interruption',
      );
      replyAbortController.abort();
      await cancelAndWait(tasks);
      addRealtimeMessageOutputs(messageOutputs);

      const anySkipped = messageOutputs.some((output) => output.played === 'skipped');
      if (anySkipped && realtimeModel.capabilities.midSessionChatCtxUpdate) {
        const unlock = await this.realtimeChatCtxLock.lock();
        try {
          await realtimeSession.updateChatCtx(this.agent._chatCtx);
        } catch (error) {
          this.logger.warn(
            { error },
            'failed to sync chat context to remove never-played messages',
          );
        } finally {
          unlock();
        }
      }

      if (this.releaseAgentStateLease(stateLease, 'speaking')) {
        this.onEndOfAgentSpeech(Date.now());
      }
      speechHandle._markGenerationDone();
      await this.cancelToolExecutions(executeToolsTask, speechHandle, toolOutput);

      const interruptedOutputs = this._commitInterruptedToolOutputs(toolOutput, speechHandle);
      if (interruptedOutputs.length > 0) {
        const unlock = await this.realtimeChatCtxLock.lock();
        try {
          const chatCtx = realtimeSession.chatCtx.copy();
          chatCtx.items.push(...interruptedOutputs);
          await realtimeSession.updateChatCtx(chatCtx);
        } catch (error) {
          this.logger.warn(
            { error },
            'failed to sync the tool results of an interrupted generation',
          );
        } finally {
          unlock();
        }
      }

      await this.answerAbandonedCalls(realtimeSession, toolCalls, toolOutput, toolsDisabled);

      await this.onRealtimeReplyEnded(unheardReply, replyText(), replyWasCut(), realtimeSession);

      // TODO(brian): close tees
      return;
    }

    addRealtimeMessageOutputs(messageOutputs);
    await this.onRealtimeReplyEnded(unheardReply, replyText(), replyWasCut(), realtimeSession);

    let endedAgentSpeechBeforeTool = false;
    const toolBusy = !executeToolsTask.done || toolOutput.output.length > 0;
    if (this.isAgentStateLeaseActive(stateLease, 'speaking')) {
      const stateUpdated = toolBusy
        ? this.updateAgentState(stateLease, 'thinking')
        : this.releaseAgentStateLease(stateLease, 'speaking');
      if (stateUpdated) {
        this.onEndOfAgentSpeech(Date.now());
        if (this.isInterruptionDetectionEnabled) {
          this.restoreInterruptionByAudioActivity();
        }
        endedAgentSpeechBeforeTool = true;
      }
    } else if (toolBusy && this._currentSpeech === speechHandle) {
      this.acquireAgentStateLease(stateLease, 'thinking');
    }

    // mark the playout done before waiting for the tool execution
    speechHandle._markGenerationDone();
    // TODO(brian): close tees

    this._backgroundSpeeches.add(speechHandle);
    try {
      await executeToolsTask.result;
    } finally {
      this._backgroundSpeeches.delete(speechHandle);
    }
    // the tools may have run past a barge-in: the turn names what cut it short
    recordInterruption(speechHandle);
    await this.answerAbandonedCalls(realtimeSession, toolCalls, toolOutput, toolsDisabled);

    if (toolOutput.output.length > 0) {
      if (this.updateAgentState(stateLease, 'thinking') && !endedAgentSpeechBeforeTool) {
        this.onEndOfAgentSpeech(Date.now());
        if (this.isInterruptionDetectionEnabled) {
          this.restoreInterruptionByAudioActivity();
        }
      }
    } else {
      const wasSpeaking = this.isAgentStateLeaseActive(stateLease, 'speaking');
      if (this.releaseAgentStateLease(stateLease) && wasSpeaking) {
        this.onEndOfAgentSpeech(Date.now());
      }
    }

    if (toolOutput.output.length === 0) {
      return;
    }

    // important: no agent ouput should be used after this point
    const { maxToolSteps } = this.agentSession.sessionOptions;
    const maxStepsReached = speechHandle.numSteps >= maxToolSteps + 1;
    speechHandle._numSteps += 1;

    const { functionToolsExecutedEvent, newAgentTask } = this.summarizeToolExecutionOutput(
      toolOutput,
      speechHandle,
    );

    this.agentSession.emit(
      AgentSessionEventTypes.FunctionToolsExecuted,
      functionToolsExecutedEvent,
    );

    let schedulingPaused = this.schedulingPaused;
    if (functionToolsExecutedEvent._handoffRequired && newAgentTask !== null) {
      this.agentSession.updateAgent(newAgentTask);
      schedulingPaused = true;
    }

    if (functionToolsExecutedEvent.functionCallOutputs.length > 0) {
      // wait all speeches played before updating the tool output and generating the response
      // most realtime models dont support generating multiple responses at the same time
      while (this.currentSpeech || this.speechQueue.size() > 0) {
        if (
          this.currentSpeech &&
          !this.currentSpeech.done() &&
          this.currentSpeech !== speechHandle
        ) {
          await this.currentSpeech.waitForPlayout();
        } else {
          // Don't block the event loop
          await new ThrowsPromise<void, never>((resolve) => setImmediate(resolve));
        }
      }
      // Also commit the outputs to the agent's own chat context. The FunctionCall items were
      // added by onToolExecutionStarted, so without this the agent ctx keeps dangling calls with
      // no results — breaking history summarization (which distills tool results) and agent
      // handoff merges. `agentSession.history` is updated separately by `_toolItemsAdded`.
      const toolCallOutputs =
        functionToolsExecutedEvent.functionCallOutputs as FunctionCallOutput[];
      this._addUnheardResults(toolCallOutputs);
      this.agent._chatCtx.insert(toolCallOutputs);
      this.agentSession._toolItemsAdded(toolCallOutputs);

      // If the realtime model auto-generates the tool reply, install a
      // placeholder so the active RunResult waits for that reply.
      let fut: Future<void, never> | undefined;
      if (
        realtimeSession.capabilities.autoToolReplyGeneration &&
        functionToolsExecutedEvent.hasToolReply &&
        this.pendingAutoToolReplyFut === undefined
      ) {
        const runState = this.agentSession._globalRunState;
        if (runState && !runState.done()) {
          fut = new Future();
          this.pendingAutoToolReplyFut = fut;
          const llmLabel = realtimeModel.label();
          const waitTask = Task.from(
            async () => {
              try {
                await waitUntilTimeout(fut!.await, 5000);
              } catch (error) {
                if (error instanceof IdleTimeoutError) {
                  this.logger.warn(
                    { llm: llmLabel },
                    'timed out waiting for realtime auto tool reply',
                  );
                  return;
                }
                throw error;
              } finally {
                if (this.pendingAutoToolReplyFut === fut) {
                  this.pendingAutoToolReplyFut = undefined;
                }
              }
            },
            undefined,
            'AgentActivity.waitForAutoToolReply',
          );
          runState._watchHandle(waitTask);
        }
      }

      const unlock = await this.realtimeChatCtxLock.lock();
      try {
        const chatCtx = realtimeSession.chatCtx.copy();
        chatCtx.items.push(...functionToolsExecutedEvent.functionCallOutputs);
        await realtimeSession.updateChatCtx(chatCtx);
      } catch (error) {
        this.logger.warn(
          { error },
          'failed to update chat context before generating the function calls results',
        );
        if (fut && !fut.done) {
          if (this.pendingAutoToolReplyFut === fut) {
            this.pendingAutoToolReplyFut = undefined;
          }
          fut.resolve();
        }
      } finally {
        unlock();
      }
    }

    if (!functionToolsExecutedEvent.hasToolReply) {
      // no reply follows, so nothing else clears the "thinking" the tool asserted
      const noPendingSpeech =
        !this.speechQueue.peek() && (!this._currentSpeech || this._currentSpeech.done());
      if (noPendingSpeech && this._backgroundSpeeches.size === 0) {
        this.releaseAgentStateLease(stateLease, 'thinking');
      }
      return;
    }

    // the model generates the reply itself: its next generation continues this turn
    if (realtimeSession.capabilities.autoToolReplyGeneration) {
      this.autoToolReplyTurn.hold(speechHandle);
      return;
    }

    realtimeSession.interrupt();

    if (maxStepsReached) {
      this.logger.warn(
        { speech_id: speechHandle.id, max_tool_steps: maxToolSteps },
        "maximum number of function calls steps reached, generating final response with toolChoice = 'none'",
      );
    }

    const toolChoice =
      maxStepsReached || schedulingPaused || modelSettings.toolChoice === 'none'
        ? 'none'
        : _replyToolChoice(
            toolOutput.output
              .filter((out) => out.toolCallOutput.replyRequired)
              .map((out) => out.replyToolChoice),
          ) ?? 'auto';
    // the reply is the next step of the same handle, as in the pipeline path
    const replyLease = this.createAgentStateLease(speechHandle);
    this.createSpeechTask({
      taskFn: (abortController: AbortController) =>
        this.realtimeReplyTask({
          stateLease: replyLease,
          modelSettings: { toolChoice },
          instructions,
          tools,
          abortController,
        }),
      ownedSpeechHandle: speechHandle,
      name: 'AgentActivity.realtime_reply',
    });

    this.scheduleSpeech(speechHandle, SpeechHandle.SPEECH_PRIORITY_NORMAL, true);
  }

  /**
   * Cancel the tool-execution task, tolerating a cancellation that overruns its budget.
   *
   * `Task.cancelAndWait` throws once the budget expires, and every caller still has work to do
   * afterwards — committing the interrupted tool outputs above all. A tool that ignores its abort
   * signal must degrade to a warning, not propagate and drop outputs the LLM has already seen.
   */
  private async cancelToolExecutions(
    executeToolsTask: Pick<Task<void>, 'cancelAndWait'>,
    speechHandle: SpeechHandle,
    toolOutput: ToolOutput,
  ): Promise<void> {
    try {
      await executeToolsTask.cancelAndWait(REPLY_TASK_CANCEL_TIMEOUT);
    } catch (error) {
      this.logger.warn(
        {
          error,
          speech_id: speechHandle.id,
          timeout: REPLY_TASK_CANCEL_TIMEOUT,
          tool_calls: toolOutput.output.map((output) => ({
            function: output.toolCall.name,
            call_id: output.toolCall.callId,
          })),
        },
        'tool execution task did not settle within the cancellation budget, continuing teardown',
      );
    }
  }

  /** @internal */
  async _waitForToolExecution({
    executeToolsTask,
    toolOutput,
    speechHandle,
  }: {
    executeToolsTask: Pick<Task<void>, 'result' | 'cancelAndWait'>;
    toolOutput: ToolOutput;
    speechHandle: SpeechHandle;
  }): Promise<boolean> {
    if (speechHandle.interrupted) {
      await this.cancelToolExecutions(executeToolsTask, speechHandle, toolOutput);
      this._commitInterruptedToolOutputs(toolOutput, speechHandle);
      return false;
    }

    this._backgroundSpeeches.add(speechHandle);
    try {
      await executeToolsTask.result;
    } finally {
      this._backgroundSpeeches.delete(speechHandle);
    }

    if (speechHandle.interrupted) {
      this._commitInterruptedToolOutputs(toolOutput, speechHandle);
      return false;
    }
    return true;
  }

  /** Answer tool calls that will never have a result, so the model doesn't wait for them. */
  private async answerAbandonedCalls(
    realtimeSession: RealtimeSession,
    toolCalls: FunctionCall[],
    toolOutput?: ToolOutput,
    toolsDisabled = false,
  ): Promise<void> {
    const answered = new Set(toolOutput?.output.map((output) => output.toolCall.callId));
    const calls = toolCalls.filter((call) => !answered.has(call.callId));
    if (calls.length === 0) return;
    try {
      await realtimeSession._answerAbandonedCalls(
        calls.map((call) => abandonedCallOutput(call, toolsDisabled)),
      );
    } catch (error) {
      this.logger.warn({ error }, 'failed to answer interrupted tool calls');
    }
  }

  /** Answer the calls of a generation that ended before any of them ran. */
  private async answerUnstartedCalls(
    realtimeSession: RealtimeSession,
    functionStream: ReadableStream<FunctionCall>,
    toolsDisabled = false,
  ): Promise<void> {
    try {
      for await (const call of functionStream) {
        await this.answerAbandonedCalls(realtimeSession, [call], undefined, toolsDisabled);
      }
    } catch (error) {
      this.logger.debug({ error }, 'the tool calls of an unplayed generation ended early');
    }
  }

  /** @internal */
  _commitInterruptedToolOutputs(
    toolOutput: ToolOutput,
    speechHandle: SpeechHandle,
  ): FunctionCallOutput[] {
    if (toolOutput.output.length === 0) return [];
    for (const output of toolOutput.output) interruptedToolOutput(output);
    const { functionToolsExecutedEvent } = this.summarizeToolExecutionOutput(
      toolOutput,
      speechHandle,
    );
    // an interrupted handoff never starts
    functionToolsExecutedEvent._handoffRequired = false;
    this.agentSession.emit(
      AgentSessionEventTypes.FunctionToolsExecuted,
      functionToolsExecutedEvent,
    );
    const outputs = functionToolsExecutedEvent.functionCallOutputs;
    if (outputs.length > 0) {
      this.agent._chatCtx.insert(outputs);
      this.agentSession._toolItemsAdded(outputs);
    }
    return outputs;
  }

  private summarizeToolExecutionOutput(toolOutput: ToolOutput, speechHandle: SpeechHandle) {
    const functionToolsExecutedEvent = createFunctionToolsExecutedEvent({
      functionCalls: [],
      functionCallOutputs: [],
    });

    let newAgentTask: Agent | null = null;
    let agentTaskCount = 0;

    for (const sanitizedOut of toolOutput.output) {
      functionToolsExecutedEvent.functionCalls.push(sanitizedOut.toolCall);
      functionToolsExecutedEvent.functionCallOutputs.push(sanitizedOut.toolCallOutput);

      // outputs arrive in completion order, so an ordinary tool must not clear a handoff
      if (sanitizedOut.agentTask !== undefined) {
        newAgentTask = sanitizedOut.agentTask;
        agentTaskCount++;
      }

      this.logger.debug(
        {
          speechId: speechHandle.id,
          name: sanitizedOut.toolCall?.name,
          'lk.pii.arguments': sanitizedOut.toolCall.args,
          'lk.pii.output': sanitizedOut.toolCallOutput.output,
          isError: sanitizedOut.toolCallOutput.isError,
        },
        'tool call execution finished',
      );
    }

    const ignoreTaskSwitch = agentTaskCount > 1;
    if (ignoreTaskSwitch) {
      this.logger.error(
        { expectedCount: 1, actualCount: agentTaskCount },
        'multiple tools requested handoffs; skipping the task switch',
      );
    }

    if (newAgentTask !== null && !ignoreTaskSwitch) {
      functionToolsExecutedEvent._handoffRequired = true;
    }

    return {
      functionToolsExecutedEvent,
      newAgentTask,
      ignoreTaskSwitch,
    };
  }

  private async realtimeReplyTask({
    stateLease,
    modelSettings,
    tools,
    userInput,
    instructions,
    abortController,
    checkUserTurn = false,
  }: {
    stateLease: AgentStateLease;
    modelSettings: ModelSettings;
    abortController: AbortController;
    tools?: ToolContextEntry[];
    userInput?: string;
    instructions?: string | Instructions;
    checkUserTurn?: boolean;
  }): Promise<void> {
    const { speechHandle } = stateLease;
    speechHandleStorage.enterWith(speechHandle);

    if (!this.realtimeSession) {
      throw new Error('realtime session is not available');
    }

    const authorizationTasks: Promise<unknown>[] = [speechHandle._waitForAuthorization()];
    if (speechHandle.allowInterruptions && !this.rtOverlappingSpeechEnabled) {
      authorizationTasks.push(this.userSilenceEvent.wait());
    }
    await speechHandle.waitIfNotInterrupted(authorizationTasks);
    if (speechHandle.interrupted) {
      return;
    }

    let toolChoice = modelSettings.toolChoice;
    // Inside onEnter, hide flagged tools even when no tools were passed.
    let turnTools: ToolContext | undefined;
    const toolCtx = tools !== undefined ? new ToolContext(tools) : this.tools;
    const onEnterIgnored = this._onEnterIgnoredTools(toolCtx);
    if (tools !== undefined || onEnterIgnored.length > 0) {
      turnTools = toolCtx._flattenedCopy();
      turnTools._exclude(onEnterIgnored);
    }

    const guardrail = this.agentSession._guardrail;
    if (checkUserTurn && userInput !== undefined && guardrail) {
      const userMessage = ChatMessage.create({ role: 'user', content: userInput });
      const verdict = await guardrail._runUserTurnChecks({
        chatCtx: this.agent.chatCtx,
        userMessage,
        eager: new Map(),
        toolCtx: turnTools ?? toolCtx,
        directToolCalls: false,
      });
      if (verdict instanceof BlockResponse) {
        // Keep blocked typed input local: updating a realtime provider can trigger a reply.
        this.agent._chatCtx.insert(userMessage);
        this.agentSession._conversationItemAdded(userMessage);
        if (verdict.say && !speechHandle.interrupted) {
          this.sayGuardrailReplacement(verdict.say);
        }
        return;
      }
      if (verdict instanceof SteerResponse) {
        toolChoice = verdict._llmToolChoice ?? toolChoice;
        if (verdict.instructions) {
          instructions = [
            instructions && renderInstructions(instructions, speechHandle.inputDetails.modality),
            verdict.instructions,
          ]
            .filter(Boolean)
            .join('\n');
        }
      }
    }

    if (userInput) {
      const message = ChatMessage.create({ role: 'user', content: userInput });
      const unlock = await this.realtimeChatCtxLock.lock();
      try {
        // the activity can have paused or closed while this waited
        if (!this.realtimeSession) {
          this.agent._chatCtx.insert(message);
          this.agentSession._conversationItemAdded(message);
          return;
        }
        const chatCtx = this.realtimeSession.chatCtx.copy();
        chatCtx.items.push(message);
        await this.realtimeSession.updateChatCtx(chatCtx);
      } catch (error) {
        if (error instanceof RealtimeError) {
          this.logger.warn(
            { error },
            'failed to update the chat context before generating the reply',
          );
        } else {
          this.logger.error(
            { error },
            'failed to update the chat context before generating the reply',
          );
          speechHandle._markDone(error);
          return;
        }
      } finally {
        unlock();
      }
      this.agent._chatCtx.insert(message);
      this.agentSession._conversationItemAdded(message);
    }

    const perResponseToolChoice =
      !!this.realtimeSession.realtimeModel.capabilities.perResponseToolChoice;
    const originalToolChoice = this.toolChoice;
    const replyToolChoice = toolChoice ?? originalToolChoice;
    const toolChoiceOverride =
      perResponseToolChoice || isSameToolChoice(replyToolChoice, originalToolChoice)
        ? undefined
        : { toolChoice: replyToolChoice };
    let resetTools = false;
    const onEnterData = onEnterStorage.getStore();
    const onEnterScope =
      !perResponseToolChoice &&
      onEnterData?.agent === this.agent &&
      onEnterData?.session === this.agentSession
        ? { toolsUpdated: false }
        : undefined;
    if (onEnterScope) this.realtimeOnEnterScopes.add(onEnterScope);
    try {
      if (!perResponseToolChoice) {
        // update the tools and tool choice at the session level if they are specified
        // an interrupted reply resets its own only after the next one starts, so replace it here
        if (toolChoiceOverride || this.realtimeToolChoiceOverride) {
          this.realtimeToolChoiceOverride = toolChoiceOverride;
          this.realtimeSession.updateOptions({ toolChoice: replyToolChoice });
        }

        if (turnTools !== undefined) {
          resetTools = true;
          await this.realtimeSession.updateTools(turnTools);
        }
      }

      const generateReplyAbortController = new AbortController();
      const unheardReply = this.unheardResults.beginReply();
      const generationPromise = this.realtimeSession.generateReply(
        instructions !== undefined
          ? renderInstructions(instructions, speechHandle.inputDetails.modality)
          : undefined,
        {
          signal: generateReplyAbortController.signal,
          ...(perResponseToolChoice && { toolChoice, tools: turnTools }),
        },
      );
      void generationPromise.catch(() => undefined);

      await speechHandle.waitIfNotInterrupted([generationPromise]);
      if (speechHandle.interrupted) {
        generateReplyAbortController.abort();
        await this.onRealtimeReplyEnded(unheardReply, '', true, this.realtimeSession);
        return;
      }

      const generationEvent = await generationPromise;
      await this.realtimeGenerationTask(
        stateLease,
        generationEvent,
        { toolChoice },
        abortController,
        true,
        instructions,
        tools,
      );
    } finally {
      if (onEnterScope) this.realtimeOnEnterScopes.delete(onEnterScope);
      // reset toolChoice and tools
      if (toolChoiceOverride && this.realtimeToolChoiceOverride === toolChoiceOverride) {
        this.realtimeToolChoiceOverride = undefined;
        try {
          this.realtimeSession.updateOptions({ toolChoice: originalToolChoice });
        } catch (error) {
          this.logger.error({ error }, 'failed to reset tool_choice');
        }
      }
      if (resetTools || onEnterScope?.toolsUpdated) {
        try {
          await this.updateRealtimeTools();
        } catch (error) {
          this.logger.error({ error }, 'failed to reset tools');
        }
      }
    }
  }

  private scheduleSpeech(
    speechHandle: SpeechHandle,
    priority: number,
    force: boolean = false,
  ): void {
    // when force=true, we allow tool responses to bypass scheduling pause
    // This allows for tool responses to be generated before the AgentActivity is finalized
    const schedulingPaused = this.schedulingPaused && !force;
    if (schedulingPaused || this._mainTask?.done) {
      this.logger.warn(
        { speech_id: speechHandle.id, scheduling_paused: schedulingPaused },
        'attempting to schedule a new SpeechHandle while speech scheduling is paused or stopped; the speech will be cancelled',
      );
      speechHandle.interrupt(true);
      if (schedulingPaused) {
        throw new SchedulingPausedError();
      }
      return;
    }

    // Monotonic time to avoid near 0 collisions
    this.speechQueue.push([priority, Number(process.hrtime.bigint()), speechHandle]);
    speechHandle._markScheduled();
    this.wakeupMainTask();
  }

  /** @internal */
  _addDrainBlockedTasks(tasks: Task<any>[]): void {
    for (const task of tasks) {
      this._drainBlockedTasks.add(task);
    }
    this.wakeupMainTask();
  }

  /** @internal */
  async _withInlineTaskSlot<T>(options: {
    speechHandle?: SpeechHandle;
    blockedTasks: Task<any>[];
    fn: () => Promise<T>;
  }): Promise<T> {
    const { speechHandle, blockedTasks, fn } = options;

    // Tasks queued behind the active one share this speech. Counted holds keep it from
    // becoming interruptible between siblings while one is still waiting for the slot.
    if (speechHandle) {
      if (speechHandle.interrupted) {
        throw new Error('the speech that awaited the inline task is interrupted');
      }
      speechHandle._holdInterruptions();
    }

    try {
      // Register before waiting for the slot so session close does not drain on a task
      // that is still queued for the activity it needs to pause.
      this._addDrainBlockedTasks(blockedTasks);

      const unlock = await this.inlineTaskLock.lock();
      try {
        if (this.closed || this.agentSession._closing) {
          throw new ToolError('the activity that awaited the inline task is closing');
        }
        // A handoff holds the session transition lock while draining this task's owner.
        // Check after acquiring the slot so a preceding inline task can resume us first.
        if (this.newTurnsBlocked) {
          throw new ToolError(
            'An agent transition is in progress, so this tool call cannot continue. ' +
              'Wait until the transition is complete before retrying, if the tool is ' +
              'available to the new agent.',
          );
        }

        // A run must only watch this task once it has the slot. Otherwise it would wait
        // for user input needed by the task currently ahead of it.
        const runState = this.agentSession._globalRunState;
        if (runState && !runState.done()) {
          for (const task of blockedTasks) {
            runState._watchHandle(task);
          }
        }

        return await fn();
      } finally {
        unlock();
      }
    } finally {
      speechHandle?._releaseInterruptions();
    }
  }

  private async _pauseSchedulingTask(blockedTasks: Task<any>[]): Promise<void> {
    if (this._schedulingPaused) return;

    this._schedulingPaused = true;
    // A parked preemptive generation is never scheduled, so the wait below would never end.
    // Cancel it after pausing scheduling, when no new one can be created.
    this.cancelPreemptiveGeneration();
    if (blockedTasks.length > 0) {
      this._addDrainBlockedTasks(blockedTasks);
    }
    this.wakeupMainTask();

    if (this._mainTask) {
      // Drain deadlock guard. A resume-triggered drain can run from inside one of
      // this activity's own speech tasks; awaiting _mainTask.result there is a
      // self-await because mainTask cannot exit until that same speech task
      // de-registers from speechTasks. A barge-in cascade can also leave mainTask
      // held only by already-done or interrupted "zombie" speech tasks. In both
      // cases, skip the await; close()/cancelAndWait still reaps mainTask.
      const currentTask = Task.current();
      const reentrant = !!currentTask && this.speechTasks.has(currentTask as Task<void>);
      const pending = this.getDrainPendingSpeechTasks();
      const allZombie =
        pending.length > 0 &&
        pending.every((task) => {
          if (task.done) return true;
          const info = _getActivityTaskInfo(task);
          return !!info?.speechHandle?.interrupted;
        });

      if (reentrant || allZombie) {
        this.logger.debug(
          { reentrant, allZombie, pending: pending.map((task) => task.name) },
          'skipping mainTask self-await during drain to avoid a deadlock',
        );
        return;
      }

      // Wait for all speech tasks to complete fully (including function tools).
      // Tool-level wedges are bounded inside `ToolExecutor.drain()` (it races the
      // abort signal and warns on non-abortable tools), so this wait stays
      // responsive without a blanket timer here.
      await this._mainTask.result;
    }
  }

  private _resumeSchedulingTask(): void {
    if (!this._schedulingPaused) return;

    this._schedulingPaused = false;
    this.newTurnsBlocked = false;
    this._drainBlockedTasks.clear();
    this._mainTask = Task.from(({ signal }) => this.mainTask(signal));
  }

  async pause(
    options: {
      blockedTasks?: Task<any>[];
      newActivity?: AgentActivity;
    } = {},
  ): Promise<ReusableResources | undefined> {
    const { blockedTasks = [], newActivity } = options;
    const unlock = await this.lock.lock();

    try {
      if (this.closed) {
        return undefined;
      }

      const span = tracer.startSpan({
        name: 'pause_agent_activity',
        attributes: { [traceTypes.ATTR_AGENT_LABEL]: this.agent.id },
      });

      let resources: ReusableResources | undefined;
      try {
        await this._pauseSchedulingTask(blockedTasks);

        // detach after speech tasks are done but before _closeSessionResources
        if (newActivity) {
          resources = await this._detachReusableResources(newActivity);
        }

        await this._closeSessionResources();
      } catch (error) {
        if (resources) {
          await cleanupReusableResources(resources, this.logger);
        }
        throw error;
      } finally {
        span.end();
      }

      return resources;
    } finally {
      unlock();
    }
  }

  async drain(options?: {
    newActivity?: AgentActivity;
    /** Parent for `drain_agent_activity`: `session_close` or a handoff span; else the session. */
    traceContext?: Context;
  }): Promise<ReusableResources | undefined> {
    // parented to the session rather than to whichever speech task is current, so the whole
    // session stays one trace. Python reaches the same place by inheriting the session
    // context that AgentSession attaches.
    return tracer.startActiveSpan(async (span) => this._drainImpl(span, options?.newActivity), {
      name: 'drain_agent_activity',
      context: options?.traceContext ?? this.agentSession.rootSpanContext ?? ROOT_CONTEXT,
    });
  }

  private async _drainImpl(
    span: Span,
    newActivity?: AgentActivity,
  ): Promise<ReusableResources | undefined> {
    span.setAttribute(traceTypes.ATTR_AGENT_LABEL, this.agent.id);

    const unlock = await this.lock.lock();
    try {
      if (this._schedulingPaused) return undefined;

      this._onExitTask = this.createSpeechTask({
        taskFn: () =>
          tracer.startActiveSpan(async () => this.agent.onExit(), {
            name: 'on_exit',
            attributes: { [traceTypes.ATTR_AGENT_LABEL]: this.agent.id },
          }),
        inlineTask: true,
        name: 'AgentActivity_onExit',
      });

      this.cancelPreemptiveGeneration();

      try {
        await this._onExitTask.result;
      } catch (error) {
        if (this._onExitTask.cancelled) throw error;
        this.logger.error({ ...exceptionLogFields(error) }, 'error in agent onExit');
      }
      await this._pauseSchedulingTask([]);

      // detach after speech tasks are done but before _closeSessionResources
      if (newActivity) {
        try {
          return await this._detachReusableResources(newActivity);
        } catch (error) {
          this.logger.error({ error }, 'failed to detach reusable resources');
        }
      }
      return undefined;
    } finally {
      unlock();
    }
  }

  async close(): Promise<void> {
    this.closeAbort.abort();

    const unlock = await this.lock.lock();
    try {
      if (this.closed) {
        return;
      }
      this.closed = true;

      this.cancelPreemptiveGeneration();
      this.autoToolReplyTurn.end();

      // Commit the in-flight assistant turn before teardown (#2041): a room
      // disconnect mid-playout parks the reply task on a playout promise that
      // will never resolve, and hard-cancelling it there dropped the turn —
      // no ConversationItemAdded, nothing in chatCtx. Resolving the speech's
      // interrupt future lets the task exit through its existing interruption
      // branch, which commits the partially-forwarded text (interrupted: true)
      // exactly like a user barge-in does. The cancelAndWait below then aborts
      // any await that cannot complete on a dead room (see raceWithAbort).
      if (this._currentSpeech && !this._currentSpeech.done()) {
        this._currentSpeech._cancel();
      }

      await cancelAndWait(Array.from(this.speechTasks), REPLY_TASK_CANCEL_TIMEOUT);
      await this._toolExecutor.drain();

      if (this._currentSpeech && !this._currentSpeech.done()) {
        this._currentSpeech._markDone();
      }

      await this.cancelSpeechPause({ interrupt: false });
      this.cancelSpeechPauseTask = undefined;

      try {
        await this._closeSessionResources();
      } finally {
        // this activity's use of its TTS is over; release even when a provider failed to close
        await releaseTts(this.tts);
      }
      await this._toolExecutor.aclose();

      if (this._mainTask) {
        await this._mainTask.cancelAndWait();
      }
      if (this.interruptionDetector) {
        this.interruptionDetector.off('metrics_collected', this.onInterruptionMetricsCollected);
        this.interruptionDetector.off('error', this.onInterruptionError);
      }

      this.agent._agentActivity = undefined;
    } finally {
      unlock();
    }
  }

  /**
   * Open provider connections while onEnter and the first inference run, so the first reply does
   * not pay for them. Mirrors python `_start_session`; runs on start and on resume, since a
   * released agent TTS reconnects here.
   */
  private _prewarmModels(): void {
    for (const model of [this.llm, this.stt, this.tts]) {
      if (!(model instanceof LLM || model instanceof STT || model instanceof TTS)) continue;
      try {
        model.prewarm();
      } catch (error) {
        this.logger.warn({ error, model: model.label }, 'model prewarm failed');
      }
    }
  }

  private resolveRealtimeTurnDetectionEnabled(): boolean {
    if (!(this.llm instanceof RealtimeModel)) return false;

    const capabilities = this.llm.capabilities;
    if (!capabilities.turnDetection || !capabilities.canDisableTurnDetection) {
      return capabilities.turnDetection;
    }

    // Only an explicit choice counts: every session carries a default TurnDetector.
    const explicit =
      this.agent.turnHandling?.turnDetection !== undefined ||
      this.agentSession._turnDetectionExplicit;
    const clientTurnDetection = explicit ? this.turnDetection : undefined;
    if (clientTurnDetection === 'realtime_llm') return true;
    if (clientTurnDetection === 'manual') return false;
    if (
      this.vad !== undefined &&
      (clientTurnDetection instanceof BaseStreamingTurnDetector ||
        clientTurnDetection === 'vad' ||
        this.agent.turnHandling?.interruption?.mode !== undefined ||
        this.agentSession.interruptionDetection !== undefined)
    ) {
      return false;
    }
    return true;
  }

  private _resolveTurnDetection(
    turnDetection: TurnDetectionMode | undefined,
  ): TurnDetectionMode | undefined {
    // Text simulations commit user turns as text, there is no audio to detect turns in.
    if (
      this.agentSession._textOnly &&
      turnDetection !== 'manual' &&
      turnDetection !== 'realtime_llm'
    ) {
      return undefined;
    }

    if (turnDetection !== undefined && typeof turnDetection !== 'string') {
      if (turnDetection instanceof BaseStreamingTurnDetector) {
        if (this.vad === undefined) {
          this.logger.warn(
            'TurnDetector requires a VAD model. Pass vad=inference.VAD() to AgentSession/Agent or turnDetection=null to disable the default TurnDetector',
          );
          return undefined;
        }
        if (this.llm instanceof RealtimeModel && this.rtTurnDetectionEnabled) {
          this.logger.warn(
            'turnDetection is a TurnDetector, but the LLM is a RealtimeModel with server-side turn detection enabled, ignoring the turnDetection setting',
          );
          return undefined;
        }
      }
      return turnDetection;
    }
    return turnDetection;
  }

  private resolveInterruptionDetector(): AdaptiveInterruptionDetector | undefined {
    // Text simulations carry no audio to detect interruptions in.
    if (this.agentSession._textOnly) {
      return undefined;
    }

    const agentInterruptionDetection = this.agent.turnHandling?.interruption?.mode;
    const sessionInterruptionDetection = this.agentSession.interruptionDetection;

    let canGatekeep: boolean;
    if (this.llm instanceof RealtimeModel) {
      // Realtime commits turns manually; barge-in withholds the commit, so no STT is needed.
      canGatekeep = !this.rtTurnDetectionEnabled;
    } else {
      // Local event arrival time and VAD state are sufficient for transcript gating.
      canGatekeep = this.stt !== undefined;
    }

    if (
      !canGatekeep ||
      this.vad === undefined ||
      this.turnDetection === 'manual' ||
      this.turnDetection === 'realtime_llm'
    ) {
      if (
        agentInterruptionDetection === 'adaptive' ||
        sessionInterruptionDetection === 'adaptive'
      ) {
        this.logger.warn(
          "interruptionDetection is provided, but it's not compatible with the current configuration and will be disabled",
        );
      }
      return undefined;
    }

    if (!this.allowInterruptions) {
      return undefined;
    }

    if (agentInterruptionDetection === 'vad') {
      return undefined;
    }

    if (sessionInterruptionDetection === 'vad') {
      return undefined;
    }

    if (
      agentInterruptionDetection === undefined &&
      sessionInterruptionDetection === undefined &&
      !isHosted() &&
      !isDevMode()
    ) {
      this.logger.info('adaptive interruption is disabled by default in production mode');
      return undefined;
    }

    try {
      const detector = new AdaptiveInterruptionDetector();

      detector.on('metrics_collected', this.onInterruptionMetricsCollected);
      detector.on('error', this.onInterruptionError);

      return detector;
    } catch (error: unknown) {
      this.logger.warn({ error }, 'could not instantiate AdaptiveInterruptionDetector');
    }
    return undefined;
  }

  /** @internal */
  _disallowInterruptions(speechHandle: SpeechHandle): void {
    speechHandle.allowInterruptions = false;
    const pausedSpeech = this.pausedSpeech;
    if (!pausedSpeech || pausedSpeech.handle !== speechHandle) return;

    if (
      !speechHandle.done() &&
      this.agentSession.output.audioEnabled &&
      this.agentSession.output.audio
    ) {
      this.restorePausedSpeechState(pausedSpeech);
    }
    this.reconcilePlayoutPause(speechHandle);
  }

  private updatePausedSpeech(speechHandle: SpeechHandle, timeout: number): void {
    if (this.pausedSpeech && this.pausedSpeech.handle === speechHandle) {
      this.pausedSpeech.timeout = timeout;
    } else {
      this.pausedSpeech = {
        handle: speechHandle,
        agentState: this.agentSession.agentState,
        timeout,
      };
    }
  }

  private pauseEnabled(): boolean {
    if (this.rtOverlappingSpeechEnabled) return false;
    const interruptionOptions = this.agentSession.sessionOptions.turnHandling.interruption;
    return !!(
      interruptionOptions.resumeFalseInterruption &&
      interruptionOptions.falseInterruptionTimeout !== undefined &&
      this.agentSession.output.audioEnabled &&
      this.agentSession.output.audio &&
      this.agentSession.output.audio.canPause
    );
  }

  /** Preserve, apply, or release a speech pause before forwarding audio. */
  private reconcilePlayoutPause(speechHandle: SpeechHandle): void {
    const audioOutput = this.agentSession.output.audio;
    const pauseIsAllowed =
      this.pauseEnabled() && !speechHandle.interrupted && speechHandle.allowInterruptions;
    const pauseIsValid = this.pausedSpeech?.handle === speechHandle && pauseIsAllowed;
    if (pauseIsValid) {
      // A paused playout stays paused regardless of forwarding status.
      return;
    }

    if (this.pausedSpeech) {
      this.cancelFalseInterruptionTimer();
      this.pausedSpeech = undefined;
    }

    if (
      pauseIsAllowed &&
      this.agentSession.agentState !== 'speaking' &&
      !this.userSilenceEvent.isSet
    ) {
      this.updatePausedSpeech(speechHandle, 0);
      audioOutput!.pause();
      return;
    }

    audioOutput?.resume();
  }

  private cancelFalseInterruptionTimer(): void {
    if (this.falseInterruptionTimer !== undefined) {
      clearTimeout(this.falseInterruptionTimer);
      this.falseInterruptionTimer = undefined;
    }
    this.falseInterruptionPending = false;
  }

  private restorePausedSpeechState(pausedSpeech: PausedSpeechInfo): void {
    const stateLease = this.activeAgentStateLease;
    if (
      this._currentSpeech !== pausedSpeech.handle ||
      stateLease?.speechHandle !== pausedSpeech.handle ||
      !this.updateAgentState(stateLease, pausedSpeech.agentState, {
        otelContext: pausedSpeech.handle._agentTurnContext,
      })
    ) {
      return;
    }

    if (this.audioRecognition && pausedSpeech.agentState === 'speaking') {
      this.audioRecognition.onStartOfAgentSpeech(Date.now());
    }
    if (this.isInterruptionDetectionEnabled) {
      this.disableVadInterruptionSoon();
    }
  }

  private startFalseInterruptionTimer(timeout: number): void {
    this.cancelFalseInterruptionTimer();

    const resumeFalseInterruption = () => {
      if (
        !this.pausedSpeech ||
        (this._currentSpeech && this._currentSpeech !== this.pausedSpeech.handle)
      ) {
        // already new speech is scheduled, do nothing
        this.pausedSpeech = undefined;
        return;
      }

      let resumed = false;
      const interruptionOptions = this.agentSession.sessionOptions.turnHandling.interruption;
      const audioOutput = this.agentSession.output.audio;
      if (
        interruptionOptions.resumeFalseInterruption &&
        audioOutput &&
        audioOutput.canPause &&
        !this.pausedSpeech.handle.done() &&
        this.agentSession._activity === this &&
        this._currentSpeech === this.pausedSpeech.handle
      ) {
        this.restorePausedSpeechState(this.pausedSpeech);
        audioOutput.resume();
        resumed = true;
        this.logger.debug({ timeout }, 'resumed false interrupted speech');
      }

      this.agentSession.emit(
        AgentSessionEventTypes.AgentFalseInterruption,
        createAgentFalseInterruptionEvent({ resumed }),
      );

      this.pausedSpeech = undefined;
      this.falseInterruptionTimer = undefined;
    };

    const onTurnSettled = (settled: Task<void>): void => {
      if (!this.falseInterruptionPending) {
        return;
      }

      const current = this.audioRecognition?.endOfTurnTask;
      if (current && current !== settled && !current.done) {
        current.addDoneCallback(() => onTurnSettled(current));
        return;
      }

      this.falseInterruptionPending = false;
      if (settled.cancelled || this.audioRecognition?.isClosed) {
        // Torn down instead of decided; closing releases the pause itself.
        return;
      }

      // A decision that failed is still a decision: resume as if it had completed, otherwise
      // nothing is left armed and the paused speech stays paused forever.
      resumeFalseInterruption();
    };

    this.falseInterruptionTimer = setTimeout(() => {
      this.falseInterruptionTimer = undefined;

      // An open turn decision owns the paused speech. It either commits and interrupts it or
      // drops it, and only then is the interruption known to be false.
      const endOfTurnTask = this.audioRecognition?.endOfTurnTask;
      if (endOfTurnTask && !endOfTurnTask.done) {
        this.falseInterruptionPending = true;
        endOfTurnTask.addDoneCallback(() => onTurnSettled(endOfTurnTask));
        return;
      }

      resumeFalseInterruption();
    }, timeout);
  }

  /**
   * Clear a speech pause and optionally interrupt its handle.
   *
   * Final STT transcripts and committed turns that generate replies interrupt the paused
   * handle. Activity shutdown does not because the scheduling task owns the speech.
   */
  private async cancelSpeechPause(options?: { interrupt?: boolean }): Promise<void> {
    const { interrupt = true } = options ?? {};

    // await any previously-started cancel task to avoid races
    if (this.cancelSpeechPauseTask) {
      try {
        await this.cancelSpeechPauseTask;
      } catch {
        this.logger.debug('previous cancelSpeechPause task failed, ignoring');
      }
      this.cancelSpeechPauseTask = undefined;
    }

    this.cancelFalseInterruptionTimer();

    if (!this.pausedSpeech) {
      return;
    }

    if (
      interrupt &&
      !this.pausedSpeech.handle.interrupted &&
      this.pausedSpeech.handle.allowInterruptions
    ) {
      // a final transcript or a committed turn ended the pause
      this.pausedSpeech.handle.interrupt(false, 'user_turn');
      // ensure the generation is done — but only if a generation
      // was actually started. Must be raced against interrupt: an interrupted
      // paused speech may never mark its generation done, and an un-raced
      // await here wedges every subsequent user turn (silence loop, #1124)
      if (this.pausedSpeech.handle._hasGenerations) {
        await this.pausedSpeech.handle.waitIfNotInterrupted([
          this.pausedSpeech.handle._waitForGeneration(),
        ]);
      }
    }
    this.pausedSpeech = undefined;

    const interruptionOptions = this.agentSession.sessionOptions.turnHandling.interruption;
    if (interruptionOptions.resumeFalseInterruption && this.agentSession.output.audio) {
      this.agentSession.output.audio.resume();
    }
  }

  /**
   * Disable VAD-based interruption either immediately or after the backchannel boundary
   * cooldown expires. While the cooldown is active the VAD path stays enabled, allowing the
   * user to correct themselves at the very start of agent speech.
   */
  private disableVadInterruptionSoon(): void {
    const audioRecognition = this.audioRecognition;
    if (audioRecognition && audioRecognition.backchannelBoundaryActive) {
      audioRecognition.backchannelBoundaryCallback = () => {
        // Only disable VAD interruption if the agent is still speaking when the timer expires.
        if (
          this.agentSession.agentState === 'speaking' &&
          this.isInterruptionByAudioActivityEnabled
        ) {
          this.logger.trace('backchannel boundary expired');
          this.interruptionByAudioActivityEnabled = false;
        }
      };
    } else if (!audioRecognition || !audioRecognition.userSpeaking) {
      this.interruptionByAudioActivityEnabled = false;
    }
  }

  private restoreInterruptionByAudioActivity(): void {
    this.interruptionByAudioActivityEnabled = true;
  }

  private fallbackToVadInterruption(error?: InterruptionDetectionError): void {
    if (!this.isInterruptionDetectionEnabled) return;

    this.isInterruptionDetectionEnabled = false;
    this.restoreInterruptionByAudioActivity();

    if (this.interruptionDetector) {
      this.interruptionDetector.off('metrics_collected', this.onInterruptionMetricsCollected);
      this.interruptionDetector.off('error', this.onInterruptionError);
      this.interruptionDetector = undefined;
    }

    this.pendingInterruption = undefined;
    if (this.audioRecognition) {
      this.audioRecognition.disableInterruptionDetection().catch((err) => {
        this.logger.warn({ err }, 'error while disabling interruption detection');
      });
    }

    this.logger.info(
      {
        errorType: error?.name,
        label: error?.label,
      },
      'adaptive interruption disabled due to unrecoverable error, falling back to VAD-based interruption',
    );
  }

  private async _closeSessionResources(): Promise<void> {
    // Unregister event handlers to prevent duplicate metrics
    if (this.llm instanceof LLM) {
      this.llm.off('metrics_collected', this.onMetricsCollected);
      this.llm.off('error', this.onModelError);
    }

    if (this.realtimeSession) {
      this.realtimeSession.off('generation_created', this.onRealtimeGenerationCreated);
      this.realtimeSession.off('input_speech_started', this.onRealtimeInputSpeechStarted);
      this.realtimeSession.off('input_speech_stopped', this.onRealtimeInputSpeechStopped);
      this.realtimeSession.off(
        'input_audio_transcription_completed',
        this.onRealtimeInputAudioTranscriptionCompleted,
      );
      if (this.realtimeSession instanceof RealtimeFallbackSession) {
        this.realtimeSession._agentSession = undefined;
      }
    }

    if (this.stt instanceof STT) {
      this.stt.off('metrics_collected', this.onMetricsCollected);
      this.stt.off('error', this.onModelError);
      this.agentSession.off(
        AgentSessionEventTypes.ConversationItemAdded,
        this.pushConversationItemToStt,
      );
    }

    if (this.tts instanceof TTS) {
      this.tts.off('metrics_collected', this.onMetricsCollected);
      this.tts.off('error', this.onModelError);
    }

    if (this.vad instanceof VAD) {
      this.vad.off('metrics_collected', this.onMetricsCollected);
    }

    if (this._resolvedTurnDetection instanceof BaseStreamingTurnDetector) {
      this._resolvedTurnDetection.off('metrics_collected', this.onMetricsCollected);
    }

    // pause/aclose; keyterm state is kept on the session and survives handoffs)
    this.agentSession._keytermDetector.off('metrics_collected', this.onMetricsCollected);
    await this.agentSession._keytermDetector.aclose();

    this.detachAudioInput();
    try {
      await this.realtimeSession?.close();
    } finally {
      // Providers can report final usage while closing the connection.
      this.realtimeSession?.off('metrics_collected', this.onMetricsCollected);
      this.realtimeSession?.off('error', this.onModelError);
      this.realtimeSpans?.clear();
    }
    await this.audioRecognition?.close();
    await this.closeToolsets();
    this.realtimeSession = undefined;
    this.audioRecognition = undefined;
  }

  private async setupToolsets(): Promise<void> {
    // Guard against resume() re-entering _startSession on an activity whose toolsets are
    // already initialized.
    if (this._toolsetsSetup) return;
    this._toolsetsSetup = true;

    const sessionToolsets = this.agentSession.toolCtx.toolsets;
    const agentToolsets = this.agent.toolCtx.toolsets;

    for (const toolset of sessionToolsets) {
      if (toolset instanceof AsyncToolset) {
        toolset._attachActivity({ activity: null, session: this.agentSession });
      }
    }

    for (const toolset of agentToolsets) {
      if (toolset instanceof AsyncToolset) {
        toolset._attachActivity({ activity: this, session: this.agentSession });
      }
    }

    // Agent toolsets are set up (and torn down) per activity. Session toolsets are set up ONCE for
    // the session's lifetime — re-running setup() on every handoff would acquire resources (DB
    // pools, MCP clients, listeners) without a matching aclose(), which only runs once at session
    // close. closeToolsets() likewise only closes the agent's toolsets.
    const toSetup = [...agentToolsets];
    if (!this.agentSession._sessionToolsetsSetup) {
      this.agentSession._sessionToolsetsSetup = true;
      toSetup.push(...sessionToolsets);
    }

    this._suppressToolsetConfigUpdate = true;
    try {
      await this.setupToolsetList(toSetup);
    } finally {
      this._suppressToolsetConfigUpdate = false;
    }
    // Re-flatten now that any factory toolsets have resolved their tools, so they're advertised.
    this.agent._toolCtx.updateTools(this.agent._toolCtx.tools);
  }

  private async closeToolsets(): Promise<void> {
    if (!this._toolsetsSetup) return;
    this._toolsetsSetup = false;
    await this.closeToolsetList(this.agent.toolCtx.toolsets);
  }

  /**
   * Refresh the agent's tool context after a dynamic toolset pushed a new tool list (via
   * `ToolsetContext.updateTools`), routing through updateTools so history, chat context, and the
   * realtime session stay in sync. The next LLM turn picks up the new tools automatically.
   */
  private async onToolsetToolsChanged(): Promise<void> {
    if (!this._toolsetsSetup) return;
    const current = this.agent._toolCtx;
    if (new ToolContext(current.tools).equals(current)) {
      // Session toolsets are outside the agent's context but still change the provider's tools.
      await this.updateRealtimeTools();
      return;
    }
    // Same toolset entries, so updateTools' setup/close steps are no-ops (no re-entrancy here).
    await this.updateTools(current.tools);
  }

  /** Publish current tools while preserving any active onEnter exclusions. */
  private async updateRealtimeTools(): Promise<void> {
    if (!this.realtimeSession) return;
    let tools = this.tools;
    if (this.realtimeOnEnterScopes.size > 0) {
      for (const scope of this.realtimeOnEnterScopes) scope.toolsUpdated = true;
      tools = tools._flattenedCopy();
      tools._exclude(
        tools
          .flatten()
          .filter((tool) => isFunctionTool(tool) && !!(tool.flags & ToolFlag.IGNORE_ON_ENTER)),
      );
    }
    await this.realtimeSession.updateTools(tools);
  }

  private async setupToolsetList(toolsets: readonly Toolset[]): Promise<void> {
    const outputs = await Promise.allSettled(
      toolsets.map((ts) =>
        ts.setup({
          // A dynamic toolset pushes a changed tool list here; re-flatten and re-advertise it.
          // Route through the session's current activity: a session toolset is set up once (on the
          // first activity) but its pushes must re-advertise against whatever agent is active now,
          // not the original (possibly closed) activity.
          updateTools: (tools) => {
            ts._setTools(tools);
            if (this._suppressToolsetConfigUpdate) return;
            const activity = this.agentSession._activity ?? this;
            const update = activity.onToolsetToolsChanged();
            void update.catch((error) =>
              activity.logger.error({ error }, 'error re-advertising toolset tools'),
            );
            return update;
          },
        }),
      ),
    );
    for (const output of outputs) {
      if (output.status === 'rejected') {
        this.logger.error({ error: output.reason }, 'error setting up toolset');
      }
    }
  }

  private async closeToolsetList(toolsets: readonly Toolset[]): Promise<void> {
    const outputs = await Promise.allSettled(toolsets.map((ts) => ts.aclose()));
    for (const output of outputs) {
      if (output.status === 'rejected') {
        this.logger.error({ error: output.reason }, 'error closing toolset');
      }
    }
  }
}

function toOaiToolChoice(toolChoice: ToolChoice | null): ToolChoice | undefined {
  // we convert null to undefined, which maps to the default provider tool choice value
  return toolChoice !== null ? toolChoice : undefined;
}
