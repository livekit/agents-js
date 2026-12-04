// SPDX-FileCopyrightText: 2025 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { AudioFrame } from '@livekit/rtc-node';
import { AudioResampler } from '@livekit/rtc-node';
import { ThrowsPromise } from '@livekit/throws-transformer/throws';
import type { Span } from '@opentelemetry/api';
import { context as otelContext } from '@opentelemetry/api';
import type { ReadableStream, ReadableStreamDefaultReader } from 'stream/web';
import type { ChatItem, Instructions } from '../llm/chat_context.js';
import {
  type ChatContext,
  ChatMessage,
  FunctionCall,
  FunctionCallOutput,
  isInstructions,
} from '../llm/chat_context.js';
import { _DelegatedResponse } from '../llm/delegation.js';
import type { ChatChunk } from '../llm/llm.js';
import { hasResponse } from '../llm/llm.js';
import {
  type JSONObject,
  type ToolChoice,
  type ToolContext,
  ToolError,
  isAgentHandoff,
  isFunctionTool,
  isToolError,
  isToolResult,
  sortedToolNames,
} from '../llm/tool_context.js';
import { parseFunctionArguments } from '../llm/utils.js';
import { isZodSchema, parseZodSchema } from '../llm/zod-utils.js';
import { log } from '../log.js';
import { IdentityTransform } from '../stream/identity_transform.js';
import { genAI, inputDelta, traceTypes, tracer } from '../telemetry/index.js';
import { stripAllMarkup } from '../tts/provider_format.js';
import {
  type FlushSentinel,
  USERDATA_TIMED_TRANSCRIPT,
  USERDATA_TTS_STARTED_TIME,
  isFlushSentinel,
} from '../types.js';
import {
  type Aborted,
  Future,
  IdleTimeoutError,
  Task,
  shortuuid,
  toError,
  waitForAbort,
  waitUntilTimeout,
} from '../utils.js';
import {
  type Agent,
  type ModelSettings,
  _setActivityTaskInfo,
  functionCallStorage,
  isStopResponse,
} from './agent.js';
import type { ForwardOutput } from './agent_activity.ts';
import type { AgentSession } from './agent_session.js';
import {
  AudioOutput,
  type LLMNode,
  type TTSNode,
  type TextOutput,
  type TimedString,
  isTimedString,
} from './io.js';
import { toSnakeCaseDeep } from './report.js';
import { RunContext } from './run_context.js';
import type { SpeechHandle } from './speech_handle.js';
import { getMockTool } from './testing/run_result.js';
import { ToolExecutor, buildExecutorMap } from './tool_executor.js';
import { type TextTransform, applyTextTransforms } from './transcription/text_transforms.js';

export const DEFAULT_TTS_READ_IDLE_TIMEOUT_MS = 10_000;
export const DEFAULT_FORWARD_AUDIO_IDLE_TIMEOUT_MS = 10_000;
export const RUNNING_TOOL_PLACEHOLDER = 'The tool call is still in progress.';
export const RUNNING_TOOL_PLACEHOLDER_KEY = '__lk_running_placeholder__';
const RUNNING_TOOL_PLACEHOLDER_OUTPUT_ID_PREFIX = 'lk_running_placeholder/';

export function _injectRunningToolCalls(
  chatCtx: ChatContext,
  runningCalls: Iterable<FunctionCall>,
): void {
  const existingCallIds = new Set(
    chatCtx.items
      .filter((item): item is FunctionCall => item.type === 'function_call')
      .map((item) => item.callId),
  );
  const existingOutputIds = new Set(
    chatCtx.items
      .filter((item): item is FunctionCallOutput => item.type === 'function_call_output')
      .map((item) => item.callId),
  );

  for (const runningCall of runningCalls) {
    if (existingOutputIds.has(runningCall.callId)) continue;
    if (!existingCallIds.has(runningCall.callId)) {
      existingCallIds.add(runningCall.callId);
      chatCtx.insert(
        FunctionCall.create({
          ...runningCall,
          // an id of its own, stable across turns: input-delta telemetry tells items apart by
          // id, so the copy matches itself while the tool runs and never the real call
          id: `${runningCall.id}_running`,
          extra: { ...runningCall.extra, [RUNNING_TOOL_PLACEHOLDER_KEY]: true },
        }),
      );
    }
    existingOutputIds.add(runningCall.callId);
    chatCtx.insert(
      FunctionCallOutput.create({
        id: `${RUNNING_TOOL_PLACEHOLDER_OUTPUT_ID_PREFIX}${runningCall.callId}`,
        callId: runningCall.callId,
        name: runningCall.name,
        output: RUNNING_TOOL_PLACEHOLDER,
        isError: false,
        createdAt: runningCall.createdAt,
      }),
    );
  }
}

export function _stripRunningToolCalls(chatCtx: ChatContext): void {
  const injectedCallIds = new Set(
    chatCtx.items
      .filter(
        (item): item is FunctionCall =>
          item.type === 'function_call' && item.extra[RUNNING_TOOL_PLACEHOLDER_KEY] === true,
      )
      .map((item) => item.callId),
  );
  chatCtx.items = chatCtx.items.filter(
    (item) =>
      !(
        (item.type === 'function_call' && injectedCallIds.has(item.callId)) ||
        (item.type === 'function_call_output' &&
          item.id.startsWith(RUNNING_TOOL_PLACEHOLDER_OUTPUT_ID_PREFIX))
      ),
  );
}

// Follows a reply that left results unheard, so the next reply tells the user what they missed.
const UNHEARD_RESULTS_NOTE =
  'Your last reply may not have told the user these results:\n{results}\n{heard}\n' +
  "If that already told them a result, don't repeat it. In your next reply, tell them the " +
  "rest in your own words. The calls behind these results are done, so don't make them again.";
// The note quotes at most this tail of each heard reply.
const UNHEARD_RESULTS_HEARD_MAX_CHARS = 200;
// ID of the pipeline's per-request note, so it is stripped before the request is forwarded.
export const UNHEARD_RESULTS_NOTE_ID = 'lk.unheard_results_note';
// User turns results are kept for at most, so the user can move on from them.
const UNHEARD_RESULTS_TURNS = 3;

type UnheardResult = FunctionCallOutput | _DelegatedResponse;

/** Results the user must hear, kept until a reply after them plays out. @internal */
export class _UnheardResults {
  private results: UnheardResult[] = [];
  // Calls each running delegation made, whose outputs only its final response tells.
  readonly _delegatedToolCalls = new Map<string | null, Set<string>>();
  // What the user heard of replies that left the results, undefined until a reply does.
  private heard: string[] | undefined;
  // Duplex replies playing when a result arrived, which may have told it.
  private saidAsResultsArrived: string[] = [];
  // When the note last went out; a reply generated after it had the note.
  private notedAt: number | undefined;
  private userSpokeAt: number | undefined;
  private turns = 0;
  private inUserTurn = false;

  get hasResults(): boolean {
    return this.results.length > 0;
  }

  add(items: Iterable<ChatItem | _DelegatedResponse>): void {
    for (const item of items) {
      if (item instanceof _DelegatedResponse) {
        let calls = this._delegatedToolCalls.get(item.delegationId);
        if (calls === undefined) {
          calls = new Set();
          this._delegatedToolCalls.set(item.delegationId, calls);
        }
        for (const call of item.functionCalls) calls.add(call.callId);
        // An output can land before the response that made its call ends.
        this.results = this.results.filter(
          (result) => !(result instanceof FunctionCallOutput && calls.has(result.callId)),
        );
        if (!item.final) continue;
        this._delegatedToolCalls.delete(item.delegationId);
        if (!item.text) continue;
      } else if (
        item.type !== 'function_call_output' ||
        !item.replyRequired ||
        Array.from(this._delegatedToolCalls.values()).some((calls) => calls.has(item.callId)) ||
        this.results.some((result) => result instanceof FunctionCallOutput && result.id === item.id)
      ) {
        continue;
      }
      this.results.push(item);
      this.turns = 0;
    }
  }

  onUserMessage(message: ChatMessage): void {
    // What the user said before the results arrived is not about them.
    if (
      this.results.length === 0 ||
      !message.textContent ||
      message.createdAt < arrivedAt(this.results[0]!)
    ) {
      return;
    }
    this.userSpokeAt ??= message.createdAt;
    // User messages with no reply between them are one turn.
    if (!this.inUserTurn) {
      this.inUserTurn = true;
      this.turns += 1;
      if (this.turns > UNHEARD_RESULTS_TURNS) {
        this.results = [];
        this.heard = undefined;
        this.notedAt = undefined;
        this.userSpokeAt = undefined;
        this.saidAsResultsArrived = [];
      }
    }
  }

  /** Take a reply that ended and return the note when it left the results unheard. */
  onReplyEnded(options: {
    generatedAt: number;
    text: string;
    interrupted: boolean;
    duplex: boolean;
  }): string | undefined {
    const { generatedAt, text, interrupted, duplex } = options;
    this.inUserTurn = false;
    // A duplex model speaks a result as soon as it arrives, even in a reply already playing.
    if (duplex && text && this.results.some((result) => arrivedAt(result) > generatedAt)) {
      this.saidAsResultsArrived.push(text.trim());
    }
    // The note quotes those replies too, so the model can tell whether they told the results.
    const said = Array.from(new Set([...this.saidAsResultsArrived, text.trim()]));
    // The results the model had when it generated this reply.
    const resultsInContext = new Set(
      this.results.filter((result) => arrivedAt(result) <= generatedAt),
    );
    if (resultsInContext.size === 0) return undefined;
    const heard = this.heard;
    if (interrupted) {
      // A reply cut off before a word adds nothing to what the user heard.
      if (text || heard === undefined) this.heard = said;
    } else if (!text) {
      return undefined;
    } else if (
      duplex &&
      heard === undefined &&
      this.userSpokeAt !== undefined &&
      this.userSpokeAt < generatedAt
    ) {
      // A duplex model may answer the user first, so the results are still to tell.
      this.heard = said;
    } else {
      this.results = this.results.filter((result) => !resultsInContext.has(result));
      this.heard = undefined;
      this.notedAt = undefined;
      this.userSpokeAt = undefined;
      // The results left arrived while this reply played, so only it may have told them.
      this.saidAsResultsArrived = duplex && this.results.length > 0 ? [text.trim()] : [];
      return undefined;
    }
    // A note goes out when what the user heard changed, or when this reply had the last note
    // and still left the results unheard.
    const hadNote = this.notedAt !== undefined && generatedAt >= this.notedAt;
    if (sameStrings(this.heard, heard) && !hadNote) return undefined;
    this.notedAt = Date.now();
    return this.note();
  }

  /** The note for the next reply, while a reply left the results unheard. */
  note(): string | undefined {
    if (this.heard === undefined) return undefined;
    const tail = this.heard
      .filter(Boolean)
      .map((text) =>
        text.length <= UNHEARD_RESULTS_HEARD_MAX_CHARS
          ? text
          : `...${text.slice(-UNHEARD_RESULTS_HEARD_MAX_CHARS)}`,
      )
      .join(' ... ');
    const results = this.results
      .map(
        (result, index) =>
          `${index + 1}. "${result instanceof _DelegatedResponse ? result.text : result.output}"`,
      )
      .join('\n');
    const heard = tail ? `They heard up to: "${tail}"` : 'They heard none of that reply.';
    return UNHEARD_RESULTS_NOTE.replace('{results}', results).replace('{heard}', heard);
  }
}

function arrivedAt(result: UnheardResult): number {
  return result instanceof _DelegatedResponse ? result.endedAt : result.createdAt;
}

function sameStrings(left: string[] | undefined, right: string[] | undefined): boolean {
  return (
    left === right ||
    (left !== undefined &&
      right !== undefined &&
      left.length === right.length &&
      left.every((value, index) => value === right[index]))
  );
}

/** @internal */
export class _LLMGenerationData {
  generatedText: string = '';
  generatedToolCalls: FunctionCall[];
  generatedExtra: Record<string, unknown> = {};
  id: string;
  ttft?: number;

  constructor(
    public readonly textStream: ReadableStream<string | FlushSentinel>,
    public readonly toolCallStream: ReadableStream<FunctionCall>,
  ) {
    this.id = shortuuid('item_');
    this.generatedToolCalls = [];
  }
}

/**
 * TTS generation data containing audio stream and optional timed transcripts.
 * @internal
 */
export interface _TTSGenerationData {
  /** Audio frame stream from TTS */
  audioStream: ReadableStream<AudioFrame>;
  /**
   * Future that resolves to a stream of timed transcripts, or null if TTS doesn't support it.
   */
  timedTextsFut: Future<ReadableStream<TimedString> | null, never>;
  /** Time to first byte (set when first audio frame is received) */
  ttfb?: number;
  /** The error that ended TTS inference, if any. */
  error: unknown | null;
}

// TODO(brian): remove this class in favor of ToolOutput
export class _ToolOutput {
  output: _JsOutput[];
  firstToolFut: Future;

  constructor() {
    this.output = [];
    this.firstToolFut = new Future();
  }
}

// TODO(brian): remove this class in favor of ToolExecutionOutput
export class _SanitizedOutput {
  toolCall: FunctionCall;
  toolCallOutput: FunctionCallOutput;
  agentTask?: Agent;

  constructor(
    toolCall: FunctionCall,
    toolCallOutput: FunctionCallOutput,
    agentTask: Agent | undefined,
  ) {
    this.toolCall = toolCall;
    this.toolCallOutput = toolCallOutput;
    this.agentTask = agentTask;
  }

  static create(params: {
    toolCall: FunctionCall;
    toolCallOutput: FunctionCallOutput;
    agentTask?: Agent;
  }) {
    const { toolCall, toolCallOutput, agentTask } = params;
    return new _SanitizedOutput(toolCall, toolCallOutput, agentTask);
  }
}

function isValidToolOutput(toolOutput: unknown): boolean {
  const validTypes = ['string', 'number', 'boolean'];

  if (validTypes.includes(typeof toolOutput)) {
    return true;
  }

  if (toolOutput === undefined || toolOutput === null) {
    return true;
  }

  // only the top-level output, or a handoff's `returns`, can be a ToolResult
  if (isToolResult(toolOutput)) {
    return false;
  }

  if (Array.isArray(toolOutput)) {
    return toolOutput.every(isValidToolOutput);
  }

  if (toolOutput instanceof Set) {
    return Array.from(toolOutput).every(isValidToolOutput);
  }

  if (toolOutput instanceof Map) {
    return Array.from(toolOutput.values()).every(isValidToolOutput);
  }

  if (toolOutput instanceof Object) {
    return Object.entries(toolOutput).every(
      ([key, value]) => validTypes.includes(typeof key) && isValidToolOutput(value),
    );
  }

  return false;
}

export class ToolExecutionOutput {
  constructor(
    public readonly toolCall: FunctionCall,
    public readonly toolCallOutput: FunctionCallOutput,
    public readonly agentTask: Agent | undefined,
    public readonly rawOutput: unknown,
    public readonly rawException: Error | undefined,
  ) {}

  /**
   * Tool choice of the reply to this output: `'none'` for a report from `update()`, undefined
   * for a final answer, whose reply may make the next tool call.
   */
  replyToolChoice?: ToolChoice;

  static create(params: {
    toolCall: FunctionCall;
    toolCallOutput: FunctionCallOutput;
    agentTask?: Agent;
    rawOutput: unknown;
    rawException?: Error;
  }) {
    const { toolCall, toolCallOutput, agentTask, rawOutput, rawException } = params;
    return new ToolExecutionOutput(toolCall, toolCallOutput, agentTask, rawOutput, rawException);
  }
}

export interface ToolOutput {
  output: ToolExecutionOutput[];
  firstToolStartedFuture: Future<void>;
}

// TODO(brian): remove this class in favor of ToolExecutionOutput
export class _JsOutput {
  toolCall: FunctionCall;
  output: unknown;
  exception?: Error;

  #logger = log();

  constructor(toolCall: FunctionCall, output: unknown, exception: Error | undefined) {
    this.toolCall = toolCall;
    this.output = output;
    this.exception = exception;
  }

  static create(params: { toolCall: FunctionCall; output?: unknown; exception?: Error }) {
    const { toolCall, output = undefined, exception = undefined } = params;
    return new _JsOutput(toolCall, output, exception);
  }

  sanitize(): _SanitizedOutput {
    if (isToolError(this.exception)) {
      return _SanitizedOutput.create({
        toolCall: FunctionCall.create({ ...this.toolCall }),
        toolCallOutput: FunctionCallOutput.create({
          name: this.toolCall.name,
          callId: this.toolCall.callId,
          output: this.exception.message,
          isError: true,
        }),
      });
    }

    if (isStopResponse(this.exception)) {
      return _SanitizedOutput.create({
        toolCall: FunctionCall.create({ ...this.toolCall }),
        toolCallOutput: FunctionCallOutput.create({
          name: this.toolCall.name,
          callId: this.toolCall.callId,
          output: '',
          isError: false,
          replyRequired: false,
        }),
      });
    }

    if (this.exception !== undefined) {
      return _SanitizedOutput.create({
        toolCall: FunctionCall.create({ ...this.toolCall }),
        toolCallOutput: FunctionCallOutput.create({
          name: this.toolCall.name,
          callId: this.toolCall.callId,
          output: 'An internal error occurred while executing the tool.', // Don't send the actual error message, as it may contain sensitive information
          isError: true,
        }),
      });
    }

    let agentTask: Agent | undefined = undefined;
    let toolOutput: unknown = this.output;
    if (isAgentHandoff(this.output)) {
      agentTask = this.output.agent;
      toolOutput = this.output.returns;
    }

    let replyRequired = toolOutput !== undefined;
    if (isToolResult(toolOutput)) {
      replyRequired = toolOutput.replyRequired;
      toolOutput = toolOutput.output;
    }

    if (!isValidToolOutput(toolOutput)) {
      this.#logger.error(
        {
          callId: this.toolCall.callId,
          function: this.toolCall.name,
        },
        `AI function ${this.toolCall.name} returned an invalid output`,
      );
      return _SanitizedOutput.create({
        toolCall: FunctionCall.create({ ...this.toolCall }),
        toolCallOutput: FunctionCallOutput.create({
          name: this.toolCall.name,
          callId: this.toolCall.callId,
          output: 'the tool returned an invalid output',
          isError: true,
        }),
      });
    }

    return _SanitizedOutput.create({
      toolCall: FunctionCall.create({ ...this.toolCall }),
      toolCallOutput: FunctionCallOutput.create({
        name: this.toolCall.name,
        callId: this.toolCall.callId,
        output: toolOutput !== undefined ? JSON.stringify(toolOutput) : '', // take the string representation of the output
        isError: false,
        replyRequired,
      }),
      agentTask,
    });
  }
}

export function createToolOutput(params: {
  toolCall: FunctionCall;
  output?: unknown;
  exception?: Error;
}): ToolExecutionOutput {
  const { toolCall, output, exception } = params;
  const logger = log();

  // support returning Exception instead of raising them (for devex purposes inside evals)
  let finalOutput = output;
  let finalException = exception;
  if (output instanceof Error) {
    finalException = output;
    finalOutput = undefined;
  }

  if (isToolError(finalException)) {
    return ToolExecutionOutput.create({
      toolCall: FunctionCall.create({ ...toolCall }),
      toolCallOutput: FunctionCallOutput.create({
        name: toolCall.name,
        callId: toolCall.callId,
        output: finalException.message,
        isError: true,
      }),
      rawOutput: finalOutput,
      rawException: finalException,
    });
  }

  if (isStopResponse(finalException)) {
    return ToolExecutionOutput.create({
      toolCall: FunctionCall.create({ ...toolCall }),
      toolCallOutput: FunctionCallOutput.create({
        name: toolCall.name,
        callId: toolCall.callId,
        output: '',
        isError: false,
        replyRequired: false,
      }),
      rawOutput: finalOutput,
      rawException: finalException,
    });
  }

  if (finalException !== undefined) {
    return ToolExecutionOutput.create({
      toolCall: FunctionCall.create({ ...toolCall }),
      toolCallOutput: FunctionCallOutput.create({
        name: toolCall.name,
        callId: toolCall.callId,
        output: 'An internal error occurred', // Don't send the actual error message, as it may contain sensitive information
        isError: true,
      }),
      rawOutput: finalOutput,
      rawException: finalException,
    });
  }

  let agentTask: Agent | undefined;
  let toolOutput: unknown = finalOutput;
  if (Array.isArray(finalOutput)) {
    const handoffs = finalOutput.filter(isAgentHandoff);
    if (handoffs.length > 1) {
      logger.error(
        { callId: toolCall.callId, 'lk.pii.output': finalOutput },
        `AI function ${toolCall.name} returned more than one agent`,
      );
      return ToolExecutionOutput.create({
        toolCall: FunctionCall.create({ ...toolCall }),
        toolCallOutput: FunctionCallOutput.create({
          name: toolCall.name,
          callId: toolCall.callId,
          output: 'the tool returned more than one agent',
          isError: true,
        }),
        rawOutput: finalOutput,
        rawException: finalException,
      });
    }
    // a handoff's `returns` stays part of the output, as it does outside a list
    const otherOutputs = finalOutput.flatMap((item) =>
      !isAgentHandoff(item) ? [item] : item.returns === undefined ? [] : [item.returns],
    );
    agentTask = handoffs[0]?.agent;
    toolOutput = agentTask
      ? otherOutputs.length === 0
        ? undefined
        : otherOutputs.length === 1
          ? otherOutputs[0]
          : otherOutputs
      : otherOutputs;
  } else if (isAgentHandoff(finalOutput)) {
    agentTask = finalOutput.agent;
    toolOutput = finalOutput.returns;
  }

  // a tool with nothing to say, such as a bare handoff, expects no reply
  let replyRequired = toolOutput !== undefined;
  if (isToolResult(toolOutput)) {
    replyRequired = toolOutput.replyRequired;
    toolOutput = toolOutput.output;
  }

  if (!isValidToolOutput(toolOutput)) {
    logger.error(
      {
        callId: toolCall.callId,
        'lk.pii.output': finalOutput,
      },
      `AI function ${toolCall.name} returned an invalid output`,
    );
    return ToolExecutionOutput.create({
      toolCall: FunctionCall.create({ ...toolCall }),
      toolCallOutput: FunctionCallOutput.create({
        name: toolCall.name,
        callId: toolCall.callId,
        output: 'the tool returned an invalid output',
        isError: true,
      }),
      rawOutput: finalOutput,
      rawException: finalException,
    });
  }

  return ToolExecutionOutput.create({
    toolCall: FunctionCall.create({ ...toolCall }),
    toolCallOutput: FunctionCallOutput.create({
      name: toolCall.name,
      callId: toolCall.callId,
      output: toolOutput !== undefined ? JSON.stringify(toolOutput) : '', // take the string representation of the output
      isError: false,
      replyRequired,
    }),
    agentTask,
    rawOutput: finalOutput,
    rawException: finalException,
  });
}

/**
 * Record the output of a tool that finished on an interrupted turn. A handoff answers as an
 * error, since the interruption left it unapplied. Either way, the output asks for no reply.
 */
export function interruptedToolOutput(output: ToolExecutionOutput): FunctionCallOutput {
  if (output.agentTask !== undefined) {
    output.toolCallOutput.output = 'the agent handoff was interrupted and did not happen';
    output.toolCallOutput.isError = true;
  }
  output.toolCallOutput.replyRequired = false;
  return output.toolCallOutput;
}

export const INSTRUCTIONS_MESSAGE_ID = 'lk.agent_task.instructions';

/**
 * Update the instruction message in the chat context or insert a new one if missing.
 *
 * This function looks for an existing instruction message in the chat context using the identifier
 * 'INSTRUCTIONS_MESSAGE_ID'.
 *
 * @param options - The options for updating the instructions.
 * @param options.chatCtx - The chat context to update.
 * @param options.instructions - The instructions to add.
 * @param options.addIfMissing - Whether to add the instructions if they are missing.
 */
export function updateInstructions(options: {
  chatCtx: ChatContext;
  instructions: string | Instructions;
  addIfMissing: boolean;
}) {
  const { chatCtx, instructions, addIfMissing } = options;

  const idx = chatCtx.indexById(INSTRUCTIONS_MESSAGE_ID);
  if (idx !== undefined) {
    if (chatCtx.items[idx]!.type === 'message') {
      // create a new instance to avoid mutating the original
      chatCtx.items[idx] = ChatMessage.create({
        id: INSTRUCTIONS_MESSAGE_ID,
        role: 'system',
        content: [instructions],
        createdAt: chatCtx.items[idx]!.createdAt,
      });
    } else {
      throw new Error('expected the instructions inside the chatCtx to be of type "message"');
    }
  } else if (addIfMissing) {
    // insert the instructions at the beginning of the chat context
    chatCtx.items.unshift(
      ChatMessage.create({
        id: INSTRUCTIONS_MESSAGE_ID,
        role: 'system',
        content: [instructions],
      }),
    );
  }
}

/**
 * Apply the correct {@link Instructions} variant for the turn's input modality.
 *
 * Locates the instructions message (by {@link INSTRUCTIONS_MESSAGE_ID}) and,
 * if its content contains any {@link Instructions} entries, rebuilds the
 * message so each Instructions renders as the chosen variant. No-op when no
 * modality-aware instructions are present.
 */
export function applyInstructionsModality(
  chatCtx: ChatContext,
  options: { modality: 'audio' | 'text' },
) {
  const { modality } = options;
  const idx = chatCtx.indexById(INSTRUCTIONS_MESSAGE_ID);
  if (idx === undefined) return;

  const item = chatCtx.items[idx]!;
  if (item.type !== 'message') return;

  const hasModalitySpecific = item.content.some((c) => isInstructions(c));
  if (!hasModalitySpecific) return;

  // ChatContext.copy shadows the original item; create a new instance so the
  // base context's content isn't mutated when the same Instructions is reused
  // across turns.
  chatCtx.items[idx] = ChatMessage.create({
    id: item.id,
    role: item.role,
    content: item.content.map((c) => (isInstructions(c) ? c.asModality(modality) : c)),
    interrupted: item.interrupted,
    createdAt: item.createdAt,
    transcriptConfidence: item.transcriptConfidence,
    metrics: item.metrics,
    extra: item.extra,
  });
}

/**
 * The ID of the expressive TTS markup-guide message in the chat context.
 *
 * The value must not change: it is what lets re-injection replace the previous guide.
 */
export const EXPRESSIVE_INSTRUCTIONS_MESSAGE_ID = 'lk.expressive.instructions';

/**
 * Insert or replace the expressive markup-guide system message.
 *
 * Keyed by {@link EXPRESSIVE_INSTRUCTIONS_MESSAGE_ID} so per-turn re-injection replaces the
 * previous guide instead of accumulating one copy per turn, and a turn that runs with
 * expressive off can remove it again ({@link removeExpressiveInstructions}).
 */
export function updateExpressiveInstructions(chatCtx: ChatContext, options: { text: string }) {
  const idx = chatCtx.indexById(EXPRESSIVE_INSTRUCTIONS_MESSAGE_ID);
  if (idx !== undefined) {
    chatCtx.items[idx] = ChatMessage.create({
      id: EXPRESSIVE_INSTRUCTIONS_MESSAGE_ID,
      role: 'system',
      content: [options.text],
      createdAt: chatCtx.items[idx]!.createdAt,
    });
  } else {
    chatCtx.addMessage({
      role: 'system',
      content: options.text,
      id: EXPRESSIVE_INSTRUCTIONS_MESSAGE_ID,
    });
  }
}

/**
 * Whether `chatCtx` carries the expressive markup-guide message.
 *
 * Cheap enough to call per turn (an id lookup, no content inspection), so it can gate the
 * far more expensive — and destructive — {@link stripAssistantMarkup} scrub.
 */
export function hasExpressiveInstructions(chatCtx: ChatContext): boolean {
  return chatCtx.indexById(EXPRESSIVE_INSTRUCTIONS_MESSAGE_ID) !== undefined;
}

/**
 * Remove the expressive markup-guide message added by
 * {@link updateExpressiveInstructions}, if present.
 */
export function removeExpressiveInstructions(chatCtx: ChatContext) {
  for (;;) {
    const idx = chatCtx.indexById(EXPRESSIVE_INSTRUCTIONS_MESSAGE_ID);
    if (idx === undefined) break;
    chatCtx.items.splice(idx, 1);
  }
}

/**
 * Remove expressive TTS markup from past assistant messages, in place.
 *
 * Called when a turn runs with expressive off (toggled off via an agent-level override, or
 * a handoff to a TTS without a markup dialect): tags left in history would few-shot the
 * LLM into emitting markup that nothing downstream converts or strips, so an unsupported
 * tag would reach the TTS as literal text and be spoken. Mutates the stored history: once
 * a turn runs with expressive off, prior turns' markup is gone even if expressive is
 * re-enabled later (the re-injected instructions carry the style examples instead).
 */
export function stripAssistantMarkup(chatCtx: ChatContext) {
  for (const item of chatCtx.items) {
    if (item.type !== 'message' || item.role !== 'assistant') continue;
    // markup is XML-only here: stripAllMarkup leaves square-bracket spans alone
    if (!item.content.some((c) => typeof c === 'string' && c.includes('<'))) continue;
    item.content = item.content.map((c) => (typeof c === 'string' ? stripAllMarkup(c) : c));
  }
}

export function performLLMInference(
  node: LLMNode,
  chatCtx: ChatContext,
  toolCtx: ToolContext,
  modelSettings: ModelSettings,
  controller: AbortController,
  model?: string,
  provider?: string,
): [Task<void>, _LLMGenerationData] {
  const logger = log();
  const textStream = new IdentityTransform<string | FlushSentinel>();
  const toolCallStream = new IdentityTransform<FunctionCall>();

  const textWriter = textStream.writable.getWriter();
  const toolCallWriter = toolCallStream.writable.getWriter();
  const data = new _LLMGenerationData(textStream.readable, toolCallStream.readable);

  // the configured model and provider describe the inference only once it is known that this
  // LLM served it: they go on the node span the moment the nested `llm_request` span is created
  // (see withInferenceTracking), so a fallback that failed over can then name the serving
  // provider on top of them rather than be overwritten by them when the node completes
  const recordConfiguredModel = (span: Span) => {
    if (model) span.setAttribute(traceTypes.ATTR_GEN_AI_REQUEST_MODEL, model);
    const normalizedProvider = traceTypes.genAIProviderName(provider);
    if (normalizedProvider) {
      span.setAttribute(traceTypes.ATTR_GEN_AI_PROVIDER_NAME, normalizedProvider);
    }
  };

  const _performLLMInferenceImpl = async (
    signal: AbortSignal,
    span: Span,
    inference: genAI.InferenceMarker,
  ) => {
    const delta = span.isRecording()
      ? inputDelta.compute(inputDelta.LLM_NODE, chatCtx, span)
      : undefined;
    if (delta) {
      span.setAttribute(
        traceTypes.ATTR_CHAT_CTX,
        // snake_case wire shape, matching Python's `chat_ctx.to_dict()` for this span attribute
        // (toJSON() emits camelCase). Defaults exclude image/audio/timestamps like the Python side.
        JSON.stringify(toSnakeCaseDeep(delta.chatCtx.toJSON())),
      );
      inputDelta.setAttributes(span, delta);
      span.setAttribute(traceTypes.ATTR_FUNCTION_TOOLS, JSON.stringify(sortedToolNames(toolCtx)));
    }

    let nodeError: Error | string | undefined;

    // the GenAI inference attributes belong to the nested `llm_request` span, which is the
    // provider call the convention describes. Setting them here as well made a backend
    // summing gen_ai.usage.* over inference spans report twice the calls and tokens, and
    // serialised the whole chat context onto both spans.

    let llmStreamReader: ReadableStreamDefaultReader<string | ChatChunk | FlushSentinel> | null =
      null;
    let llmStream: ReadableStream<string | ChatChunk | FlushSentinel> | null = null;
    const startTime = performance.now() / 1000; // Convert to seconds
    let firstTokenReceived = false;

    try {
      llmStream = await node(chatCtx, toolCtx, modelSettings);
      if (llmStream === null) {
        await textWriter.close();
        return;
      }

      const abortPromise = waitForAbort(signal);

      // TODO(brian): add support for dynamic tools

      llmStreamReader = llmStream.getReader();
      while (true) {
        if (signal.aborted) break;

        const result = await ThrowsPromise.race([llmStreamReader.read(), abortPromise]);
        if (result === undefined) break;

        const { done, value: chunk } = result;
        if (done) break;

        let generated = false;
        if (typeof chunk === 'string') {
          generated = chunk.length > 0;
        } else if (!isFlushSentinel(chunk)) {
          generated = hasResponse(chunk);
        }

        // measured against generation, not the first chunk: a retry that follows a
        // contentless chunk would otherwise latch the clock on the failed attempt
        if (!firstTokenReceived && generated) {
          firstTokenReceived = true;
          data.ttft = performance.now() / 1000 - startTime;
        }

        if (isFlushSentinel(chunk)) {
          await textWriter.write(chunk);
        } else if (typeof chunk === 'string') {
          data.generatedText += chunk;
          await textWriter.write(chunk);
          // TODO(shubhra): better way to check??
        } else {
          if (chunk.delta === undefined) {
            continue;
          }

          if (chunk.delta.toolCalls) {
            for (const tool of chunk.delta.toolCalls) {
              if (tool.type !== 'function_call') continue;

              const toolCall = FunctionCall.create({
                id: `${data.id}/fnc_${data.generatedToolCalls.length}`,
                callId: tool.callId,
                name: tool.name,
                args: tool.args,
                // Preserve thought signature for Gemini 3+ thinking mode
                thoughtSignature: tool.thoughtSignature,
                extra: tool.extra || {},
              });

              data.generatedToolCalls.push(toolCall);
              await toolCallWriter.write(toolCall);
            }
          }

          if (chunk.delta.extra) {
            Object.assign(data.generatedExtra, chunk.delta.extra);
          }

          if (chunk.delta.content) {
            data.generatedText += chunk.delta.content;
            await textWriter.write(chunk.delta.content);
          }
        }

        // No need to check if chunk is of type other than ChatChunk or string like in
        // Python since chunk is defined in the type ChatChunk | string in TypeScript
      }
    } catch (error) {
      // an Error is classified by setErrorType; anything else is never used verbatim,
      // since error.type is low-cardinality and a thrown value can carry content
      nodeError = error instanceof Error ? error : 'UnknownError';
      if (error instanceof DOMException && error.name === 'AbortError') {
        // Abort signal was triggered, handle gracefully
        return;
      }
      // surface inference silent errors even when this task's rejection is never awaited
      logger.error({ error }, 'error in llm node');
      throw error;
    } finally {
      if (span.isRecording()) {
        span.setAttribute(traceTypes.ATTR_RESPONSE_TEXT, data.generatedText);
        span.setAttribute(
          traceTypes.ATTR_RESPONSE_FUNCTION_CALLS,
          JSON.stringify(
            data.generatedToolCalls.map(({ id, callId, name, args }) => ({
              id,
              call_id: callId,
              name,
              arguments: args,
            })),
          ),
        );
      }
      if (data.ttft !== undefined) {
        span.setAttribute(traceTypes.ATTR_RESPONSE_TTFT, data.ttft);
      }
      // a custom node may have generated this itself, with no nested `llm_request` span to
      // carry the convention's attributes; when there was one, they are already recorded
      if (!inference.recorded) {
        // a third-party engine served this, so the configured model and provider are left
        // off rather than crediting it with a call it never made
        genAI.setRequestAttributes(span, {
          operation: traceTypes.GenAIOperationName.CHAT,
          stream: true,
          outputType: traceTypes.GenAIOutputType.TEXT,
        });
        if (nodeError !== undefined) genAI.setErrorType(span, nodeError);
        const finishReason = genAI.finishReasonFor({
          functionCalls: data.generatedToolCalls,
          interrupted: nodeError !== undefined,
        });
        genAI.setResponseAttributes(span, {
          finishReasons: [finishReason],
          timeToFirstChunk: data.ttft,
        });
        if (delta && genAI.captureContentEnabled() && span.isRecording()) {
          genAI.setContentAttributes(span, {
            systemInstructions: delta.systemInstructions(),
            inputMessages: delta.inputMessages(),
            toolDefinitions: genAI.toToolDefinitions(toolCtx.functionTools),
            outputMessages: genAI.toOutputMessages({
              text: data.generatedText,
              functionCalls: data.generatedToolCalls,
              finishReason,
            }),
          });
        }
      }
      llmStreamReader?.releaseLock();
      await llmStream?.cancel();
      await textWriter.close();
      await toolCallWriter.close();
    }
  };

  // Capture the current context (agent_turn) to ensure llm_node is properly parented
  const currentContext = otelContext.active();

  const inferenceTask = async (signal: AbortSignal) =>
    tracer.startActiveSpan(
      async (span) =>
        genAI.withInferenceTracking((marker) => _performLLMInferenceImpl(signal, span, marker), {
          onRecorded: () => recordConfiguredModel(span),
        }),
      { name: 'llm_node', context: currentContext },
    );

  return [
    Task.from((controller) => inferenceTask(controller.signal), controller, 'performLLMInference'),
    data,
  ];
}

export function performTTSInference(
  node: TTSNode,
  text: ReadableStream<string | TimedString>,
  modelSettings: ModelSettings,
  controller: AbortController,
  model?: string,
  provider?: string,
  readIdleTimeout: number = DEFAULT_TTS_READ_IDLE_TIMEOUT_MS,
  textTransforms?: readonly TextTransform[] | null,
  inputOptions?: { cancelOnFinish: boolean; onError: () => void },
): [Task<void>, _TTSGenerationData] {
  const logger = log();
  const audioStream = new IdentityTransform<AudioFrame>();
  const outputWriter = audioStream.writable.getWriter();
  const audioOutputStream = audioStream.readable;

  const timedTextsFut = new Future<ReadableStream<TimedString> | null, never>();
  const timedTextsStream = new IdentityTransform<TimedString>();
  const timedTextsWriter = timedTextsStream.writable.getWriter();

  // Transform stream to extract text from TimedString objects
  const textOnlyStream = new IdentityTransform<string>();
  const textOnlyWriter = textOnlyStream.writable.getWriter();
  const synthesisFinished = new Future<void>();
  const genData: _TTSGenerationData = {
    audioStream: audioOutputStream,
    timedTextsFut,
    ttfb: undefined,
    error: null,
  };
  let startTime: number | undefined;
  const textReader = text.getReader();
  let textReaderReleased = false;
  let inputCancellation: Promise<void> | undefined;
  const cancelInput = () => {
    if (textReaderReleased) return;
    inputCancellation ??= textReader.cancel().catch((error) => {
      logger.debug({ error }, 'failed to cancel TTS text reader');
    });
  };
  controller.signal.addEventListener('abort', cancelInput, { once: true });
  if (controller.signal.aborted) cancelInput();
  const inputTask = (async () => {
    let acceptingText = true;
    try {
      while (!controller.signal.aborted) {
        const { done, value } = await textReader.read();
        if (done || controller.signal.aborted) {
          break;
        }
        startTime ??= performance.now() / 1000;
        const textValue = typeof value === 'string' ? value : value.text;
        if (acceptingText) {
          try {
            await textOnlyWriter.write(textValue);
          } catch {
            // Synthesis can close its input before the independent producer reaches
            // EOF. Drain only after successful synthesis; failures still propagate.
            await synthesisFinished.await;
            if (genData.error != null) throw genData.error;
            acceptingText = false;
          }
        }
      }
      if (acceptingText) {
        try {
          await textOnlyWriter.close();
        } catch {
          await synthesisFinished.await;
          if (genData.error != null) throw genData.error;
        }
      }
    } catch (e) {
      await textOnlyWriter.abort(e as Error).catch(() => {});
      throw e;
    } finally {
      await inputCancellation;
      textReader.releaseLock();
      textReaderReleased = true;
    }
  })();
  void inputTask.catch((error) => logger.debug({ error }, 'TTS text forwarding failed'));

  let ttfb: number | undefined;

  const _performTTSInferenceImpl = async (signal: AbortSignal, span: Span) => {
    if (model) {
      span.setAttribute(traceTypes.ATTR_GEN_AI_REQUEST_MODEL, model);
    }
    if (provider) {
      span.setAttribute(traceTypes.ATTR_GEN_AI_PROVIDER_NAME, provider);
    }

    let ttsStreamReader: ReadableStreamDefaultReader<AudioFrame> | null = null;
    let ttsStream: ReadableStream<AudioFrame> | null = null;
    let firstByteReceived = false;
    let audioCancellation: Promise<void> | undefined;
    const cancelAudio = () => {
      if (ttsStreamReader) {
        audioCancellation ??= ttsStreamReader.cancel().catch((error) => {
          logger.debug({ error }, 'failed to cancel TTS audio reader');
        });
      }
    };
    signal.addEventListener('abort', cancelAudio, { once: true });

    try {
      const ttsInput = textTransforms
        ? applyTextTransforms(textOnlyStream.readable, textTransforms)
        : textOnlyStream.readable;
      ttsStream = await node(ttsInput, modelSettings);
      if (ttsStream === null) {
        timedTextsFut.resolve(null);
        return;
      }

      // This is critical: the future must be resolved with the channel/stream before the loop
      // so that agent_activity can start reading while we write
      if (!timedTextsFut.done) {
        timedTextsFut.resolve(timedTextsStream.readable);
      }

      ttsStreamReader = ttsStream.getReader();
      if (signal.aborted) cancelAudio();

      while (true) {
        if (signal.aborted) {
          break;
        }

        const { done, value: frame } = await waitUntilTimeout(
          ttsStreamReader.read(),
          readIdleTimeout,
        );
        if (done || signal.aborted) {
          break;
        }

        if (!firstByteReceived) {
          firstByteReceived = true;
          const ttsStartedTime = frame.userdata[USERDATA_TTS_STARTED_TIME];
          const anchor = typeof ttsStartedTime === 'number' ? ttsStartedTime : startTime;
          if (anchor !== undefined) {
            ttfb = performance.now() / 1000 - anchor;
            genData.ttfb = ttfb;
            span.setAttribute(traceTypes.ATTR_RESPONSE_TTFB, ttfb);
          }
        }

        // Write the audio frame to the output stream
        await outputWriter.write(frame);

        const timedTranscripts = frame.userdata[USERDATA_TIMED_TRANSCRIPT] as
          | TimedString[]
          | undefined;
        if (timedTranscripts && timedTranscripts.length > 0) {
          for (const timedText of timedTranscripts) {
            await timedTextsWriter.write(timedText);
          }
        }
      }
    } catch (error) {
      if (error instanceof IdleTimeoutError) {
        logger.warn('TTS stream stalled after producing audio, forcing close');
      } else if (error instanceof DOMException && error.name === 'AbortError') {
        return;
      } else {
        // Set this before closing the audio stream so forwarding knows it was truncated.
        genData.error = error;
        inputOptions?.onError();
        throw error;
      }
    } finally {
      // Release a pump waiting for the synthesis outcome before joining it below.
      synthesisFinished.resolve();
      // Pipeline inputs have a separate producer that must finish writing normally.
      // Tee owners can stop their branch as soon as synthesis finishes.
      if (inputOptions?.cancelOnFinish || signal.aborted || genData.error != null) cancelInput();
      cancelAudio();
      if (!timedTextsFut.done) {
        timedTextsFut.resolve(null);
      }
      const cleanup = await Promise.allSettled([
        audioCancellation,
        outputWriter.close(),
        timedTextsWriter.close(),
        inputTask,
      ]);
      ttsStreamReader?.releaseLock();
      signal.removeEventListener('abort', cancelAudio);
      controller.signal.removeEventListener('abort', cancelInput);
      // Cancelling the output can reject pending writes/close with an empty
      // reason. Preserve the inference error that initiated sibling cleanup.
      if (genData.error == null && !signal.aborted) {
        const failed = cleanup.find((result) => result.status === 'rejected');
        if (failed?.status === 'rejected') throw failed.reason;
      }
    }
  };

  // Capture the current context (agent_turn) to ensure tts_node is properly parented
  const currentContext = otelContext.active();

  const inferenceTask = async (signal: AbortSignal) =>
    tracer.startActiveSpan(async (span) => _performTTSInferenceImpl(signal, span), {
      name: 'tts_node',
      context: currentContext,
    });

  return [
    Task.from((controller) => inferenceTask(controller.signal), controller, 'performTTSInference'),
    genData,
  ];
}

export interface _TextOut {
  text: string;
  firstTextFut: Future;
}

async function forwardText(
  source: ReadableStream<string | TimedString>,
  out: _TextOut,
  controller: AbortController,
  textOutput: TextOutput | null,
): Promise<void> {
  const { signal } = controller;
  const reader = source.getReader();
  let cancellation: Promise<void> | undefined;
  const cancelReader = () => {
    cancellation ??= reader.cancel().catch((error) => {
      log().debug({ error }, 'failed to cancel transcription stream reader');
    });
  };
  signal.addEventListener('abort', cancelReader, { once: true });
  if (signal.aborted) cancelReader();
  try {
    while (true) {
      if (signal.aborted) {
        break;
      }
      const { done, value: delta } = await reader.read();
      if (done || signal.aborted) break;

      const deltaIsTimedString = isTimedString(delta);
      const textDelta = deltaIsTimedString ? delta.text : delta;

      out.text += textDelta;
      if (textOutput !== null) {
        // Pass TimedString to textOutput for synchronized transcription
        await textOutput.captureText(delta);
      }
      if (!out.firstTextFut.done) {
        out.firstTextFut.resolve();
      }
    }
  } catch (error) {
    // A tee reader cannot finish cancelling until its sibling is released.
    controller.abort();
    throw error;
  } finally {
    signal.removeEventListener('abort', cancelReader);
    cancelReader();
    try {
      await cancellation;
    } finally {
      reader.releaseLock();
      textOutput?.flush();
    }
  }
}

export function performTextForwarding(
  source: ReadableStream<string | TimedString>,
  controller: AbortController,
  textOutput: TextOutput | null,
): [Task<void>, _TextOut] {
  const out = {
    text: '',
    firstTextFut: new Future(),
  };
  return [
    Task.from(
      (controller) => forwardText(source, out, controller, textOutput),
      controller,
      'performTextForwarding',
    ),
    out,
  ];
}

export interface _AudioOut {
  firstFrameFut: Future<number>;
  /**
   * Timestamp (ms, `Date.now()`) when the first audio frame was forwarded to the
   * `AudioOutput`. Set by `forwardAudio` as soon as the first TTS frame is
   * received; remains `undefined` until then. Used together with the playback-started
   * timestamp from `firstFrameFut` to derive the assistant's `playbackLatency`
   * metric.
   */
  startedForwardingAt?: number;
  /**
   * Whether this segment has captured at least one of its own frames. Read by the
   * PLAYBACK_STARTED listener registered in `performAudioForwarding` to ignore a
   * stray event emitted by another overlapping segment before this one has played.
   * @internal
   */
  _hasCapturedOwnFrame: boolean;
  /**
   * The output's monotonic segment count (`capturedPlayoutSegments`) when forwarding
   * was set up. The interrupted-commit gate compares the current count against this
   * baseline: a bump proves a frame of THIS segment made it through
   * `AudioOutput.captureFrame` — the same condition under which `waitForPlayout()`
   * waits for this segment's playback event instead of returning a stale one — so
   * the reported playback position can be trusted as evidence of partial playback.
   * (`startedForwardingAt` is set *before* `captureFrame` resolves and is therefore
   * not usable as capture evidence; a frame can bail at a pause/interrupt gate,
   * e.g. `ParticipantAudioOutput`, without ever being counted.)
   */
  capturedSegmentsBefore: number;
}

/**
 * The text that actually reached the user, accounting for interruptions.
 *
 * On a mid-playout interruption (`played === 'partial'`) we prefer the
 * playback-aligned `synchronizedTranscript`, but fall back to the full generated
 * text when no synchronized transcript is available (e.g. avatar outputs) so the
 * heard reply is still committed to chat ctx rather than dropped.
 */
export function forwardedTextFor(output: ForwardOutput): string {
  if (output.played === 'skipped') return '';
  if (output.played === 'partial' && output.synchronizedTranscript !== undefined) {
    return output.synchronizedTranscript;
  }
  return output.textOut?.text ?? '';
}

async function forwardAudio(
  ttsStream: ReadableStream<AudioFrame>,
  audioOutput: AudioOutput,
  out: _AudioOut,
  reconcilePlayoutPause: () => void,
  idleTimeout: number,
  ttsData: _TTSGenerationData | null,
  signal?: AbortSignal,
): Promise<void> {
  const logger = log();
  const reader = ttsStream.getReader();
  let resampler: AudioResampler | null = null;
  const cancelReader = () => {
    // Cancel with a reason so producers still writing into the stream see a
    // real error instead of `undefined`.
    void reader.cancel(new Error('audio forwarding aborted')).catch((error) => {
      logger.debug({ error }, 'failed to cancel TTS stream reader after abort');
    });
  };
  signal?.addEventListener('abort', cancelReader, { once: true });
  if (signal?.aborted) {
    cancelReader();
  }

  try {
    // Reconcile any start-of-speech pause before forwarding audio.
    reconcilePlayoutPause();

    while (true) {
      if (signal?.aborted) {
        break;
      }

      const { done, value: frame } = await waitUntilTimeout(reader.read(), idleTimeout);
      if (done) break;
      // Unlike asyncio task cancellation, aborting cannot interrupt reader.read().
      // Re-check after it resolves so a late frame cannot leak into the shared output.
      if (signal?.aborted) {
        break;
      }

      if (out.startedForwardingAt === undefined) {
        out.startedForwardingAt = Date.now();
      }

      if (audioOutput.sampleRate && audioOutput.sampleRate !== frame.sampleRate && !resampler) {
        resampler = new AudioResampler(frame.sampleRate, audioOutput.sampleRate, frame.channels);
      }

      // Mark before capturing so the PLAYBACK_STARTED emitted synchronously inside
      // the first captureFrame is attributed to this segment (see the listener in
      // `performAudioForwarding`).
      out._hasCapturedOwnFrame = true;

      if (resampler) {
        for (const f of resampler.push(frame)) {
          await audioOutput.captureFrame(f);
        }
      } else {
        await audioOutput.captureFrame(frame);
      }
    }

    if (resampler) {
      for (const f of resampler.flush()) {
        await audioOutput.captureFrame(f);
      }
    }
  } catch (e) {
    if (e instanceof IdleTimeoutError) {
      logger.warn('audio forwarding stalled waiting for TTS frames, forcing close');
    } else {
      throw e;
    }
  } finally {
    // NOTE: `firstFrameFut` is intentionally NOT settled here. Forwarding completes
    // as soon as all TTS frames are *captured*, which can be long before playback
    // begins:
    // - DataStream avatar outputs (`waitPlaybackStart: true`, e.g. LemonSlice)
    //   accept frames faster than real time and only send the
    //   `lk.playback_started` RPC once the avatar worker actually starts playing,
    //   typically ~1s after forwarding has finished (#1960).
    // - A speech paused in the thinking state (`resumeFalseInterruption`) buffers
    //   its frames; playback starts only once the output resumes, possibly after
    //   this task has finished (#1909).
    // Rejecting the future here dropped those late playback-started events on the
    // floor: the agent never entered the "speaking" state and an interrupted reply
    // was classified "skipped" and silently removed from the chat context (phantom
    // utterance). Mirror the python implementation instead: the PLAYBACK_STARTED
    // listener registered in `performAudioForwarding` outlives this task and
    // resolves the future when the late first frame plays; the reply tasks settle
    // any future still pending once the playout window ends, bounding the
    // listener's lifetime.
    signal?.removeEventListener('abort', cancelReader);
    reader?.releaseLock();
    if (!signal?.aborted && ttsData?.error != null) {
      audioOutput._markInputTruncated();
    }
    audioOutput.flush();
    resampler?.close();
  }
}

export function performAudioForwarding(
  ttsStream: ReadableStream<AudioFrame>,
  audioOutput: AudioOutput,
  controller: AbortController,
  reconcilePlayoutPause: () => void,
  idleTimeout: number = DEFAULT_FORWARD_AUDIO_IDLE_TIMEOUT_MS,
  ttsData: _TTSGenerationData | null = null,
): [Task<void>, _AudioOut] {
  const out: _AudioOut = {
    firstFrameFut: new Future<number>(),
    _hasCapturedOwnFrame: false,
    capturedSegmentsBefore: audioOutput.capturedPlayoutSegments,
  };

  // Resolve `firstFrameFut` from the output's PLAYBACK_STARTED event. Registered
  // here (rather than inside `forwardAudio`) so the listener outlives the
  // forwarding task: frames may be captured into a paused or remote-buffered
  // output and only start playing after forwarding has finished (#1909, #1960).
  const onPlaybackStarted = (ev: { createdAt: number }) => {
    // The audio output is shared across overlapping segments. Only honor the
    // event once this segment has captured its own first frame, so a stray event
    // from another segment can't resolve our `firstFrameFut` prematurely. A
    // premature resolution skips resampler creation (gated on
    // `!firstFrameFut.done`) and pushes an unresampled frame to the AudioSource,
    // raising `RtcError: sample_rate and num_channels don't match`.
    if (out._hasCapturedOwnFrame && !out.firstFrameFut.done) {
      out.firstFrameFut.resolve(ev.createdAt);
    }
  };
  audioOutput.on(AudioOutput.EVENT_PLAYBACK_STARTED, onPlaybackStarted);
  // Remove the listener once the future settles — resolved by playback above, or
  // rejected by the reply task (via `settleFirstFrameFut`) after playout finishes
  // or is interrupted without a frame ever playing.
  const removeListener = () =>
    audioOutput.off(AudioOutput.EVENT_PLAYBACK_STARTED, onPlaybackStarted);
  out.firstFrameFut.await.then(removeListener).catch(removeListener);

  return [
    Task.from(
      (controller) =>
        forwardAudio(
          ttsStream,
          audioOutput,
          out,
          reconcilePlayoutPause,
          idleTimeout,
          ttsData,
          controller.signal,
        ),
      controller,
      'performAudioForwarding',
    ),
    out,
  ];
}

export function performToolExecutions({
  session,
  speechHandle,
  toolCtx,
  toolChoice,
  toolCallStream,
  agentName,
  onToolExecutionStarted = () => {},
  onToolExecutionCompleted = () => {},
  controller,
}: {
  session: AgentSession;
  speechHandle: SpeechHandle;
  toolCtx: ToolContext;
  toolChoice?: ToolChoice;
  toolCallStream: ReadableStream<FunctionCall>;
  /** The agent that invoked these tools — a handoff may already have swapped the session's. */
  agentName?: string;
  onToolExecutionStarted?: (toolCall: FunctionCall) => void;
  onToolExecutionCompleted?: (toolExecutionOutput: ToolExecutionOutput) => void;
  controller: AbortController;
}): [Task<void>, ToolOutput] {
  const logger = log();
  const toolOutput: ToolOutput = {
    output: [],
    firstToolStartedFuture: new Future(),
  };
  const toolCompleted = (out: ToolExecutionOutput) => {
    onToolExecutionCompleted(out);
    toolOutput.output.push(out);
  };
  const toolStarted = (toolCall: FunctionCall) => {
    if (!toolOutput.firstToolStartedFuture.done) {
      toolOutput.firstToolStartedFuture.resolve();
    }
    onToolExecutionStarted(toolCall);
  };

  const executeToolsTask = async (controller: AbortController) => {
    const signal = controller.signal;
    const reader = toolCallStream.getReader();

    // Production always has an activity (and thus a shared executor). Fall back to a standalone
    // executor when it's absent (edge cases / unit tests) instead of dropping every tool call,
    // which would leave callers awaiting `firstToolStartedFuture` hanging forever.
    const activity = session._activity;
    const defaultExecutor = activity?._toolExecutor ?? new ToolExecutor({ owningActivity: null });

    // Route AsyncToolset members to their own executor so session-scoped async
    // tools survive handoff; everything else falls back to the activity executor.
    const executorByName = buildExecutorMap({
      toolsets: toolCtx.toolsets,
      defaultExecutor,
    });

    const tasks: Task<void>[] = [];
    while (!signal.aborted) {
      const { done, value: toolCall } = await reader.read();
      if (signal.aborted) break;
      if (done) break;

      if (toolChoice === 'none') {
        logger.error(
          {
            function: toolCall.name,
            speech_id: speechHandle.id,
          },
          "received a tool call with toolChoice set to 'none', ignoring",
        );
        continue;
      }

      // TODO(brian): assert other toolChoice values

      const tool = toolCtx.getFunctionTool(toolCall.name);
      if (!tool) {
        const availableTools = sortedToolNames(toolCtx).join(', ');
        const message = `Unknown function: ${toolCall.name} - available tools: ${availableTools}`;
        logger.warn(
          {
            function: toolCall.name,
            speech_id: speechHandle.id,
          },
          `unknown AI function ${toolCall.name}`,
        );
        try {
          toolCall.args = JSON.stringify(parseFunctionArguments(toolCall.args || '{}'));
        } catch {
          toolCall.args = '{}';
        }
        toolStarted(toolCall);
        toolCompleted(
          createToolOutput({
            toolCall,
            exception: new ToolError(message),
          }),
        );
        continue;
      }

      if (!isFunctionTool(tool)) {
        logger.error(
          {
            function: toolCall.name,
            speech_id: speechHandle.id,
          },
          `unknown tool type: ${typeof tool}`,
        );
        continue;
      }

      let parsedArgs: object | undefined;
      let argumentsParsed = false;

      // Ensure valid arguments
      try {
        const rawArgs = toolCall.args || '{}';
        const jsonArgs = parseFunctionArguments(rawArgs);
        const canonicalArgs = JSON.stringify(jsonArgs);
        if (canonicalArgs !== rawArgs) {
          toolCall.args = canonicalArgs;
        }
        argumentsParsed = true;

        if (isZodSchema(tool.parameters)) {
          const result = await parseZodSchema<object>(tool.parameters, jsonArgs);
          if (result.success) {
            parsedArgs = result.data;
          } else {
            throw result.error;
          }
        } else {
          parsedArgs = jsonArgs;
        }
      } catch (rawError) {
        const error = toError(rawError);
        logger.error(
          {
            function: toolCall.name,
            'lk.pii.arguments': toolCall.args,
            speech_id: speechHandle.id,
            'lk.pii.error': error.message,
          },
          `tried to call AI function ${toolCall.name} with invalid arguments`,
        );
        if (!argumentsParsed) {
          toolCall.args = '{}';
        }
        // Surface argument-validation errors to the LLM via ToolError so it can correct
        // its arguments instead of looping on the same invalid call. The argument schema
        // and the validator's error message do not contain server-side internals.
        toolStarted(toolCall);
        toolCompleted(
          createToolOutput({
            toolCall,
            exception: new ToolError(`Invalid arguments for ${toolCall.name}: ${error.message}`),
          }),
        );
        continue;
      }

      // Resolve right after argument parsing and before execution (including the
      // executor's duplicate-check). This ensures a tool that gets duplicate-rejected
      // by the executor doesn't leave callers awaiting `firstToolStartedFuture` hanging forever.
      toolStarted(toolCall);

      logger.info(
        {
          function: toolCall.name,
          'lk.pii.arguments': parsedArgs,
          speech_id: speechHandle.id,
        },
        'Executing LLM tool call',
      );

      const _tracableToolExecutionImpl = async (
        toolExecTask: Promise<unknown>,
        runCtx: RunContext,
        span: Span,
      ) => {
        span.setAttribute(traceTypes.ATTR_FUNCTION_TOOL_NAME, toolCall.name);
        span.setAttribute(traceTypes.ATTR_FUNCTION_TOOL_ARGS, toolCall.args);
        genAI.setToolAttributes(span, {
          name: toolCall.name,
          callId: toolCall.callId,
          description: isFunctionTool(tool) ? tool.description : undefined,
          args: toolCall.args,
          agentName,
        });

        // Only completed executions produce tool output. An interrupted execution may still
        // finish in the background and must remain retryable rather than becoming a synthetic
        // error result in conversation history.
        let toolOutput: ToolExecutionOutput | undefined;
        try {
          const { result, isAborted } = await _waitForToolExecutionResult(toolExecTask, signal);
          if (isAborted) return;
          toolOutput = createToolOutput({
            toolCall,
            output: result,
          });
          if (runCtx._suppressReply) {
            // a silent update() keeps the output item but asks for no speech
            toolOutput.toolCallOutput.replyRequired = false;
          }
          // set only when the tool released through update(): the step that answers a report
          // is bound by what the report asked for
          toolOutput.replyToolChoice = runCtx._replyToolChoice;
        } catch (rawError) {
          logger.error(
            {
              function: toolCall.name,
              speech_id: speechHandle.id,
              error: toError(rawError).message,
            },
            'exception occurred while executing tool',
          );
          toolOutput = createToolOutput({
            toolCall,
            exception: toError(rawError),
          });
        } finally {
          if (toolOutput) {
            // read the output, not the branch: a StopResponse throws but is not an error
            const { output, isError } = toolOutput.toolCallOutput;
            span.setAttribute(traceTypes.ATTR_FUNCTION_TOOL_OUTPUT, output);
            span.setAttribute(traceTypes.ATTR_FUNCTION_TOOL_IS_ERROR, isError);
            genAI.setToolResult(span, { result: output, isError });
            toolCompleted(toolOutput);
          }
        }
      };

      const tracableToolExecution = (toolExecTask: Promise<unknown>, runCtx: RunContext) =>
        tracer.startActiveSpan(
          async (span) => _tracableToolExecutionImpl(toolExecTask, runCtx, span),
          {
            name: 'function_tool',
          },
        );

      const toolTask = Task.from(
        async () => {
          // Ensure this task is marked inline before user tool code executes.
          const currentTask = Task.current();
          if (currentTask) {
            _setActivityTaskInfo(currentTask, {
              speechHandle,
              functionCall: toolCall,
              inlineTask: true,
            });
          }

          const runCtx = new RunContext(session, speechHandle, toolCall, activity);
          const toolExecution = functionCallStorage.run(
            { functionCall: toolCall, speechHandle },
            async () => {
              const mock = getMockTool(session.currentAgent, toolCall.name, session);
              const toolToExecute = mock
                ? {
                    ...tool,
                    execute: mock,
                  }
                : tool;

              if (mock) {
                logger.debug(
                  {
                    function: toolCall.name,
                    'lk.pii.arguments': parsedArgs,
                    speech_id: speechHandle.id,
                  },
                  'executing mock tool',
                );
              }

              const executor = executorByName.get(toolCall.name) ?? defaultExecutor;
              return await executor.execute({
                tool: toolToExecute,
                runCtx,
                rawArguments: parsedArgs as JSONObject,
                abortSignal: signal,
              });
            },
          );

          await tracableToolExecution(toolExecution, runCtx);
        },
        controller,
        `performToolExecution:${toolCall.name}`,
      );

      _setActivityTaskInfo(toolTask, {
        speechHandle,
        functionCall: toolCall,
        inlineTask: true,
      });
      // wait, not cancelling all tool calling tasks
      tasks.push(toolTask);
    }

    await ThrowsPromise.allSettled(tasks.map((task) => task.result));
    if (toolOutput.output.length > 0) {
      logger.debug(
        {
          speech_id: speechHandle.id,
        },
        'tools execution completed',
      );
    }
  };

  return [Task.from(executeToolsTask, controller, 'performToolExecutions'), toolOutput];
}

/**
 * Race tool completion against interruption while preferring an already-settled result.
 *
 * A plain pre-abort short circuit can discard a result that settled earlier in the same
 * JavaScript turn but whose reaction has not run yet. Passing the original promise first to
 * `Promise.race` preserves the settlement order in that case.
 *
 * @internal
 */
export async function _waitForToolExecutionResult<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<Aborted<T>> {
  const aborted = Symbol('tool execution aborted');
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<typeof aborted>((resolve) => {
    onAbort = () => resolve(aborted);
    if (signal.aborted) {
      resolve(aborted);
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });

  try {
    const result = await Promise.race([promise, abortPromise]);
    return result === aborted
      ? { result: undefined, isAborted: true }
      : { result, isAborted: false };
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

export function removeInstructions(chatCtx: ChatContext) {
  // loop in case there are items with the same id (shouldn't happen!)
  while (true) {
    const idx = chatCtx.indexById(INSTRUCTIONS_MESSAGE_ID);
    if (idx !== undefined) {
      chatCtx.items.splice(idx, 1);
    } else {
      break;
    }
  }
}
