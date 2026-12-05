// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { Mutex } from '@livekit/mutex';
import { z } from 'zod';
import type { ChatContext, FunctionCallOutput } from '../llm/chat_context.js';
import { FunctionCall } from '../llm/chat_context.js';
import {
  CONFIRM_DUPLICATE_PARAM,
  type DuplicateMode,
  type FunctionTool,
  type JSONObject,
  type ToolChoice,
  type ToolContextEntry,
  ToolError,
  ToolFlag,
  Toolset,
  isFunctionTool,
  isToolError,
  isToolResult,
  tool,
} from '../llm/tool_context.js';
import { log } from '../log.js';
import { Future, Task, waitUntilAborted } from '../utils.js';
import type { AgentSession } from './agent_session.js';
import type { PromptTemplate, RunContext, UpdatePromptArgs } from './run_context.js';
import { isStopResponse } from './stop_response.js';

// Upper bound on how long `drain()` waits for in-flight tool promises to settle
// after the executor has signalled abort.
const DRAIN_TOOL_TIMEOUT_MS = Number(process.env.LK_DRAIN_PLAYOUT_TIMEOUT_MS) || 5_000;

export interface DuplicatePromptArgs {
  functionName: string;
  functionCallsJson: string[];
  functionCallsText: string;
}

export interface ReplyPromptArgs {
  callIds: string[];
}

export interface AsyncToolOptions {
  updateTemplate: PromptTemplate<UpdatePromptArgs>;
  duplicateRejectTemplate: PromptTemplate<DuplicatePromptArgs>;
  duplicateConfirmTemplate: PromptTemplate<DuplicatePromptArgs>;
  replyAtTailTemplate: PromptTemplate<ReplyPromptArgs>;
  replyMaybeCoveredTemplate: PromptTemplate<ReplyPromptArgs>;
}

export interface ToolHandlingOptions {
  asyncOptions?: Partial<AsyncToolOptions>;
}

export const UPDATE_TEMPLATE =
  'The tool `{functionName}` has updated, message: {message}\n' +
  "The task is still running, so DON'T make up or give information not included in the message above.";

export const DUPLICATE_REJECT =
  'Same tool `{functionName}` is already running:\n' + '{functionCallsText}';

export const DUPLICATE_REJECT_WITH_CANCEL =
  'Same tool `{functionName}` is already running:\n' +
  '{functionCallsText}\n' +
  'If you want to cancel the existing one, call `lk_agents_cancel_task` with call_id.\n' +
  'Only do this when user explicitly requests it.';

export const DUPLICATE_CONFIRM =
  'Same tool `{functionName}` is already running:\n' +
  '{functionCallsText}\n' +
  'Re-call with confirm duplicate True to run a duplicate if needed.\n' +
  'Only run a duplicate when the user explicitly requests it.';

export const DUPLICATE_CONFIRM_WITH_CANCEL =
  'Same tool `{functionName}` is already running:\n' +
  '{functionCallsText}\n' +
  'Re-call with confirm duplicate True to run a duplicate if needed,\n' +
  'or if you want to cancel the existing one, call `lk_agents_cancel_task` with call_id.\n' +
  'Only run duplicate or cancel the existing one when user explicitly requests it.';

export const REPLY_INSTRUCTIONS_AT_TAIL =
  'New results arrived from background tool calls (call_ids: {callIds}).\n' +
  'Summarize the results naturally. Do NOT repeat information you have already told the user.';

export const REPLY_INSTRUCTIONS_MAYBE_COVERED =
  'New results arrived from background tool calls (call_ids: {callIds}).\n' +
  'You may have already mentioned them in your most recent replies.\n' +
  'If you already told the user everything in these results, reply with an empty response (no text at all).\n' +
  'Otherwise, summarize only what you have not said yet, with a natural transition.\n' +
  'Never repeat information you have already told the user.';

export function resolveAsyncToolOptions(options?: Partial<AsyncToolOptions>): AsyncToolOptions {
  return {
    updateTemplate: options?.updateTemplate ?? UPDATE_TEMPLATE,
    duplicateRejectTemplate: options?.duplicateRejectTemplate ?? DUPLICATE_REJECT,
    duplicateConfirmTemplate: options?.duplicateConfirmTemplate ?? DUPLICATE_CONFIRM,
    replyAtTailTemplate: options?.replyAtTailTemplate ?? REPLY_INSTRUCTIONS_AT_TAIL,
    replyMaybeCoveredTemplate:
      options?.replyMaybeCoveredTemplate ?? REPLY_INSTRUCTIONS_MAYBE_COVERED,
  };
}

export function renderTemplate<Args extends Record<string, unknown>>(
  template: PromptTemplate<Args>,
  args: Args,
): string {
  if (typeof template === 'function') return template(args);
  return Object.entries(args).reduce(
    (result, [key, value]) => result.replaceAll(`{${key}}`, String(value)),
    template,
  );
}

type ToolExecutorAgent = {
  chatCtx: ChatContext;
  updateChatCtx(chatCtx: ChatContext): Promise<void> | void;
};

type ToolExecutorActivity = {
  agent: ToolExecutorAgent;
  waitForIdle(): Promise<void>;
};

type RunningTask = {
  ctx: RunContext<any>;
  promise: Promise<void>;
  controller: AbortController;
  firstUpdateFuture: Future<unknown>;
  executor: ToolExecutor;
  attachment: object;
  allowCancellation: boolean;
  // Guarded handle to the raw user `execute()` promise (never rejects). `drain()`
  // waits on this to detect tools that keep running after being aborted.
  toolPromiseRef: { promise?: Promise<unknown> };
};

type PendingUpdate = {
  ctx: RunContext<any>;
  items: [FunctionCall, FunctionCallOutput];
  target: ToolExecutorAgent;
  /** What the reply may call: an update's request, or undefined for a result to act on. */
  toolChoice?: ToolChoice;
};

/**
 * The tool choice of one reply step answering several tool outputs.
 *
 * The step honours a single shared request, and is otherwise unconstrained: outputs that
 * disagree cannot all be satisfied, and one of them wanting the tools is enough to need them.
 * @internal
 */
export function _replyToolChoice(
  requests: Iterable<ToolChoice | undefined>,
): ToolChoice | undefined {
  // a named choice is an object, so compare by value
  const distinct = new Map<string, ToolChoice | undefined>();
  for (const request of requests) {
    distinct.set(JSON.stringify(request ?? null), request);
  }
  return distinct.size === 1 ? distinct.values().next().value : undefined;
}

const runningTasks = new WeakMap<AgentSession<any>, Map<string, RunningTask>>();

export const getRunningTasksTool = tool({
  name: 'lk_agents_get_running_tasks',
  description: 'Get the list of running tool calls that are cancellable.',
  execute: async (_, { ctx }) =>
    _getCancellableRunningTasks(ctx.session).map((call) => call.toJSON(true)),
});

export const cancelTaskTool = tool({
  name: 'lk_agents_cancel_task',
  description: 'Cancel a running tool call by call_id.',
  parameters: z.object({
    call_id: z.string(),
  }),
  execute: async ({ call_id }, { ctx }) => {
    const task = runningTasks.get(ctx.session)?.get(call_id);
    if (!task) {
      throw new ToolError(`Task ${call_id} not found`);
    }
    const cancelled = await task.executor.cancel(call_id);
    if (!cancelled) {
      throw new ToolError(`Task ${call_id} not found or already completed`);
    }
    return `Task ${call_id} cancelled successfully.`;
  },
});

export class ToolExecutor {
  private runningTasks = new Map<string, RunningTask>();
  private duplicateLock = new Mutex();
  private pendingUpdates: PendingUpdate[] = [];
  private _replyTask?: Task<void>;
  private _replyTaskDone = false;
  toolOptions: AsyncToolOptions;

  constructor({
    owningActivity,
    asyncToolOptions,
  }: {
    owningActivity?: ToolExecutorActivity | null;
    asyncToolOptions?: Partial<AsyncToolOptions>;
  } = {}) {
    this.owningActivity = owningActivity ?? null;
    this.toolOptions = resolveAsyncToolOptions(asyncToolOptions);
  }

  private owningActivity: ToolExecutorActivity | null;

  get replyTask(): Promise<void> | undefined {
    return this._replyTask?.result;
  }

  setOwningActivity(activity: ToolExecutorActivity | null): void {
    this.owningActivity = activity;
  }

  setToolOptions(options?: Partial<AsyncToolOptions>): void {
    this.toolOptions = resolveAsyncToolOptions(options);
  }

  get hasRunningTasks(): boolean {
    return this.runningTasks.size > 0;
  }

  get hasCancellableRunningTasks(): boolean {
    return [...this.runningTasks.values()].some((task) => task.allowCancellation);
  }

  async execute<Parameters extends JSONObject, UserData, Result>({
    tool,
    runCtx,
    rawArguments,
    abortSignal,
  }: {
    tool: FunctionTool<Parameters, UserData, Result>;
    runCtx: RunContext<UserData>;
    rawArguments: Parameters;
    abortSignal?: AbortSignal;
  }): Promise<unknown> {
    const callId = runCtx.functionCall.callId;
    const functionName = runCtx.functionCall.name;
    const args = { ...rawArguments } as Parameters & Record<string, unknown>;
    const confirmDuplicate =
      tool.onDuplicate === 'confirm' ? Boolean(args[CONFIRM_DUPLICATE_PARAM]) : undefined;
    delete args[CONFIRM_DUPLICATE_PARAM];

    const unlock = await this.duplicateLock.lock();
    try {
      const duplicateResult = await this.checkDuplicate(functionName, {
        onDuplicate: tool.onDuplicate,
        confirmDuplicate,
      });
      if (duplicateResult !== undefined) return duplicateResult;

      if (this.runningTasks.has(callId)) {
        throw new Error(`Task already running for call_id: ${callId}`);
      }

      const firstUpdateFuture = new Future<unknown>();
      const attachment = runCtx._attachExecutor(this, firstUpdateFuture);

      const controller = new AbortController();
      const abort = () => {
        queueMicrotask(() => {
          controller.abort();
          if (!firstUpdateFuture.done) {
            firstUpdateFuture.reject(new Error('tool call was aborted'));
          }
        });
      };
      abortSignal?.addEventListener('abort', abort, { once: true });

      // Once a tool goes non-blocking (it called ctx.update and detached from its
      // owning speech), a speech interruption must NOT abort it — async tools are
      // meant to survive interruptions and deliver their result later (matches
      // Python, where the exe_task is independent and only cancel()/drain() stop it).
      // Stop forwarding the speech abort to this tool; explicit cancel()/drain()/
      // aclose() still abort it directly via task.controller.
      void firstUpdateFuture.await
        .then(() => {
          if (runCtx.functionCall.extra.__livekit_agents_tool_non_blocking === true) {
            abortSignal?.removeEventListener('abort', abort);
          }
        })
        .catch(() => {});

      const toolPromiseRef: { promise?: Promise<unknown> } = {};
      const promise = this.runTool({
        tool,
        runCtx,
        rawArguments: args as Parameters,
        firstUpdateFuture,
        controller,
        toolPromiseRef,
      }).finally(() => {
        if (this.runningTasks.get(callId)?.attachment === attachment) {
          this.runningTasks.delete(callId);
        }
        const sessionTasks = runningTasks.get(runCtx.session);
        if (sessionTasks?.get(callId)?.attachment === attachment) {
          sessionTasks.delete(callId);
        }
        abortSignal?.removeEventListener('abort', abort);
        runCtx._detachExecutor(attachment);
      });

      const task: RunningTask = {
        ctx: runCtx,
        promise,
        controller,
        firstUpdateFuture,
        executor: this,
        attachment,
        allowCancellation: Boolean(tool.flags & ToolFlag.CANCELLABLE),
        toolPromiseRef,
      };
      this.runningTasks.set(callId, task);
      let sessionTasks = runningTasks.get(runCtx.session);
      if (!sessionTasks) {
        sessionTasks = new Map();
        runningTasks.set(runCtx.session, sessionTasks);
      }
      sessionTasks.set(callId, task);

      return firstUpdateFuture.await;
    } finally {
      unlock();
    }
  }

  async waitForAll(): Promise<void> {
    await Promise.allSettled([...this.runningTasks.values()].map((task) => task.promise));
    if (this._replyTask) await this._replyTask.result;
  }

  async cancel(callId: string): Promise<boolean> {
    const task = this.runningTasks.get(callId);
    if (!task) return false;
    if (!task.allowCancellation) {
      throw new ToolError(`Tool call ${callId} is not cancellable`);
    }
    if (!task.ctx.speechHandle.allowInterruptions) {
      throw new ToolError(
        `Tool call ${callId} is not cancellable because interruptions are disallowed`,
      );
    }
    this.forceCancelTask(task);
    return true;
  }

  /**
   * Abort + detach a running task unconditionally. `cancel()` gates on cancellability and
   * interruptibility (LLM/user-initiated path); teardown via `drain()` must skip those guards —
   * the activity is going away, and `cancel()`'s `allowInterruptions` throw would otherwise abort
   * the drain loop and strand the remaining tasks.
   */
  private forceCancelTask(task: RunningTask): void {
    const { callId } = task.ctx.functionCall;
    task.controller.abort();
    if (!task.firstUpdateFuture.done) {
      task.firstUpdateFuture.resolve(undefined);
    }
    task.ctx._detachExecutor(task.attachment);

    this.runningTasks.delete(callId);
    void task.promise.catch(() => undefined);
    // We've abandoned the wait, but the user's execute() may ignore the abort
    // signal and keep running. Error if it hasn't stopped by the deadline.
    this.errorIfCancelledToolKeepsRunning(task.ctx.functionCall, task.toolPromiseRef.promise);
  }

  /**
   * Fire-and-forget watcher: a cancelled tool whose `execute()` hasn't settled by the
   * deadline is ignoring its abort signal. Surface it so the dev can make execute abortable —
   * abandoning the promise alone leaves the work running invisibly.
   */
  private errorIfCancelledToolKeepsRunning(
    call: FunctionCall,
    rawPromise: Promise<unknown> | undefined,
  ): void {
    if (!rawPromise) return;
    let settled = false;
    void rawPromise.then(() => {
      settled = true;
    });
    const timer = setTimeout(() => {
      if (settled) return;
      log().error(
        { tool: call.name, callId: call.callId, timeoutMs: DRAIN_TOOL_TIMEOUT_MS },
        `tool ${call.name} was cancelled but its execute() is still running after the deadline; it likely ` +
          'does not honor the abort signal. Observe the provided abortSignal in execute() so ' +
          'cancellation actually stops the work.',
      );
    }, DRAIN_TOOL_TIMEOUT_MS);
    timer.unref?.();
    void rawPromise.finally(() => clearTimeout(timer));
  }

  async drain(): Promise<void> {
    const tasks = [...this.runningTasks.values()];

    // Cancellable tools: signal abort + abandon (force, bypassing the allowInterruptions guard
    // that `cancel()` enforces for the LLM path — at teardown it would throw and strand the rest).
    // Non-cancellable: let them run (awaited below).
    for (const task of tasks) {
      if (task.allowCancellation) {
        this.forceCancelTask(task);
      }
    }

    const inflight = tasks
      .filter((task) => !task.allowCancellation)
      .map((task) => ({ name: task.ctx.functionCall.name, promise: task.toolPromiseRef.promise }))
      .filter((t): t is { name: string; promise: Promise<unknown> } => t.promise !== undefined);
    if (inflight.length === 0) return;

    const settled = new Set<number>();
    inflight.forEach((t, i) => void t.promise.then(() => settled.add(i)));

    const timer = setTimeout(() => {
      const slow = inflight.filter((_, i) => !settled.has(i)).map((t) => t.name);
      if (slow.length > 0) {
        log().warn(
          { tools: slow, timeoutMs: DRAIN_TOOL_TIMEOUT_MS },
          'non-cancellable tool(s) still running after the drain deadline; awaiting their ' +
            'completion so the deferred result is not dropped. Keep non-cancellable tool work ' +
            'short, or mark the tool cancellable if it should stop on handoff.',
        );
      }
    }, DRAIN_TOOL_TIMEOUT_MS);
    timer.unref?.();

    await Promise.allSettled(inflight.map((t) => t.promise));
    clearTimeout(timer);
  }

  async aclose(): Promise<void> {
    this.pendingUpdates = [];
    const replyTask = this._replyTask;
    replyTask?.cancel();
    const tasks = [...this.runningTasks.values()];
    for (const task of tasks) {
      task.controller.abort();
      if (!task.firstUpdateFuture.done) {
        task.firstUpdateFuture.resolve(undefined);
      }
      task.ctx._detachExecutor(task.attachment);
      void task.promise.catch(() => undefined);
    }
    this.runningTasks.clear();
    await replyTask?.result;
  }

  async enqueueReply(
    ctx: RunContext<any>,
    items: [FunctionCall, FunctionCallOutput],
    { silent = false, toolChoice }: { silent?: boolean; toolChoice?: ToolChoice } = {},
  ): Promise<void> {
    const target = this.owningActivity?.agent ?? getCurrentAgent(ctx.session);
    const chatCtx = target.chatCtx.copy();
    chatCtx.insert(items);
    await target.updateChatCtx(chatCtx);
    ctx.session.history.insert(items);
    if (!items[1].replyRequired) return;

    // recorded above for the model; a silent update is not queued to be voiced
    if (silent) return;

    this.pendingUpdates.push({ ctx, items, target, toolChoice });
    if (this._replyTask === undefined || this._replyTaskDone) {
      this._replyTaskDone = false;
      // a Task, not a bare promise: an active RunResult watches it like a speech handle
      this._replyTask = Task.from(({ signal }) =>
        this.deliverReply(ctx.session, signal).catch((error) => {
          log().warn(
            { error },
            'deliverReply failed; async tool result may not trigger a follow-up reply',
          );
        }),
      );
      ctx.session._globalRunState?._watchHandle(this._replyTask);
    }
  }

  private async runTool<Parameters extends JSONObject, UserData, Result>({
    tool,
    runCtx,
    rawArguments,
    firstUpdateFuture,
    controller,
    toolPromiseRef,
  }: {
    tool: FunctionTool<Parameters, UserData, Result>;
    runCtx: RunContext<UserData>;
    rawArguments: Parameters;
    firstUpdateFuture: Future<unknown>;
    controller: AbortController;
    toolPromiseRef: { promise?: Promise<unknown> };
  }): Promise<void> {
    let output: unknown;
    let exception: unknown;

    // Wrap so a synchronous throw inside execute() also becomes a rejection.
    const toolPromise = (async () =>
      tool.execute(rawArguments, {
        ctx: runCtx,
        toolCallId: runCtx.functionCall.callId,
        abortSignal: controller.signal,
      }))();

    // Guarded handle for drain() — never rejects, so abandoning it can't surface
    // as an unhandled rejection.
    toolPromiseRef.promise = toolPromise.then(
      () => undefined,
      () => undefined,
    );

    // Await the tool to completion. Cancellation responsiveness is handled by
    // `cancel()` (abandons this wait) and `drain()` (bounds the wait on the raw
    // promise via `toolPromiseRef`), so we must NOT abandon a tool that finishes
    // around the same time an abort fires — doing so dropped its output and left
    // the function call without an output (dangling), wedging later turns.
    try {
      output = await toolPromise;
    } catch (error) {
      exception = error;
    }

    if (controller.signal.aborted) {
      if (!firstUpdateFuture.done) {
        firstUpdateFuture.resolve(undefined);
      }
      return;
    }

    if (!firstUpdateFuture.done) {
      if (exception !== undefined) {
        // Propagate non-Error throws too (e.g. `throw "boom"`), otherwise the tool would be
        // reported as succeeding with an `undefined` output.
        firstUpdateFuture.reject(
          exception instanceof Error ? exception : new Error(String(exception)),
        );
      } else {
        firstUpdateFuture.resolve(output);
      }
      return;
    }

    if (exception !== undefined) {
      if (isStopResponse(exception)) return;
      log().error(
        {
          function: runCtx.functionCall.name,
          callId: runCtx.functionCall.callId,
          error: exception,
        },
        'exception occurred while executing tool after a progress update',
      );
      output = isToolError(exception)
        ? exception.message
        : 'An internal error occurred while executing the tool.';
    }
    if (!this.runningTasks.has(runCtx.functionCall.callId)) {
      return;
    }
    let replyRequired = output !== null && output !== undefined;
    if (isToolResult(output)) {
      replyRequired = output.replyRequired;
      output = output.output;
    }
    const pair = runCtx._makeUpdatePair(output, '_final');
    pair[1].isError = exception !== undefined;
    pair[1].replyRequired = replyRequired;
    runCtx._recordUpdatePair(pair);
    // a return is a result to act on, unlike a report, so the reply that phrases it is as free
    // to call something as the reply to an ordinary tool would be
    await this.enqueueReply(runCtx, pair, { toolChoice: undefined });
  }

  private async checkDuplicate(
    functionName: string,
    {
      onDuplicate,
      confirmDuplicate,
    }: {
      onDuplicate: DuplicateMode;
      confirmDuplicate?: boolean;
    },
  ): Promise<string | undefined> {
    const runningFunctionCalls = [...this.runningTasks.values()]
      .map((task) => task.ctx.functionCall)
      .filter((call) => call.name === functionName);
    if (runningFunctionCalls.length === 0) return undefined;

    if (onDuplicate === 'allow') {
      return undefined;
    }

    if (onDuplicate === 'replace') {
      const nonCancellable = runningFunctionCalls.filter(
        (call) => !this.runningTasks.get(call.callId)?.allowCancellation,
      );
      if (nonCancellable.length > 0) {
        throw new ToolError(
          `cannot replace duplicate call of \`${functionName}\`: running call is not cancellable`,
        );
      }
      await Promise.all(runningFunctionCalls.map((call) => this.cancel(call.callId)));
      return undefined;
    }

    const functionCallsJson = runningFunctionCalls.map((call) => JSON.stringify(call.toJSON(true)));
    const args = {
      functionName,
      functionCallsJson,
      functionCallsText: functionCallsJson.join('\n'),
    };
    // Only mention cancelTaskTool when it is exposed for an in-flight duplicate.
    const canCancel = runningFunctionCalls.some(
      (call) => this.runningTasks.get(call.callId)?.allowCancellation,
    );

    if (onDuplicate === 'reject') {
      let template = this.toolOptions.duplicateRejectTemplate;
      if (template === DUPLICATE_REJECT && canCancel) {
        template = DUPLICATE_REJECT_WITH_CANCEL;
      }
      return renderTemplate(template, args);
    }

    if (onDuplicate === 'confirm' && !confirmDuplicate) {
      let template = this.toolOptions.duplicateConfirmTemplate;
      if (template === DUPLICATE_CONFIRM && canCancel) {
        template = DUPLICATE_CONFIRM_WITH_CANCEL;
      }
      return renderTemplate(template, args);
    }

    return undefined;
  }

  private async deliverReply(session: AgentSession, signal: AbortSignal): Promise<void> {
    try {
      if (this.owningActivity) {
        await waitUntilAborted(this.owningActivity.waitForIdle(), signal);
      } else if ('waitForIdle' in session && typeof session.waitForIdle === 'function') {
        await waitUntilAborted(session.waitForIdle(), signal);
      }
      if (signal.aborted) return;

      if (session._turnHooks?.gatesReplies) {
        // AMD owns replies while it runs; its next reply sees the updates in the chat context
        this.pendingUpdates = [];
        return;
      }

      const updates = [...this.pendingUpdates];
      this.pendingUpdates = [];
      const pendingItems = updates.flatMap((update) => update.items);
      if (pendingItems.length === 0) return;

      const targetAgent = this.owningActivity?.agent ?? getCurrentAgent(session);

      const itemsToInsert = updates
        .filter((update) => update.target !== targetAgent)
        .flatMap((update) => update.items);

      let chatCtx: ChatContext | undefined;
      if (itemsToInsert.length > 0) {
        chatCtx = targetAgent.chatCtx.copy();
        chatCtx.insert(itemsToInsert);
      }

      const lastItem = pendingItems[pendingItems.length - 1]!;
      const targetItems = targetAgent.chatCtx.items;
      const atTail =
        targetItems.length > 0 && targetItems[targetItems.length - 1]!.id === lastItem.id;
      const callIds = pendingItems
        .filter((item): item is FunctionCallOutput => item.type === 'function_call_output')
        .map((item) => item.callId);
      const instructions = renderTemplate(
        atTail ? this.toolOptions.replyAtTailTemplate : this.toolOptions.replyMaybeCoveredTemplate,
        { callIds },
      );

      session.generateReply({
        instructions,
        toolChoice: _replyToolChoice(updates.map((update) => update.toolChoice)),
        chatCtx,
      });
    } finally {
      this._replyTaskDone = true;
    }
  }
}

export function hasCancellableTool(tools: readonly ToolContextEntry[]): boolean {
  for (const entry of tools) {
    if (isFunctionTool(entry) && entry.flags & ToolFlag.CANCELLABLE) return true;
    if (entry instanceof Toolset && hasCancellableTool(entry.tools)) return true;
  }
  return false;
}

export function buildExecutorMap({
  toolsets,
  defaultExecutor,
}: {
  toolsets: readonly Toolset[];
  defaultExecutor: ToolExecutor;
}): Map<string, ToolExecutor> {
  const mapping = new Map<string, ToolExecutor>();

  const walk = (toolset: Toolset, current: ToolExecutor): void => {
    const scopedExecutor =
      '_executor' in toolset && toolset._executor instanceof ToolExecutor
        ? toolset._executor
        : current;
    for (const child of toolset.tools) {
      if (isFunctionTool(child)) {
        mapping.set(child.name, scopedExecutor);
      } else if (child instanceof Toolset) {
        walk(child, scopedExecutor);
      }
    }
  };

  for (const toolset of toolsets) {
    walk(toolset, defaultExecutor);
  }
  return mapping;
}

export function getRunningTasks(session: AgentSession): FunctionCall[] {
  return [...(runningTasks.get(session)?.values() ?? [])].map((task) =>
    FunctionCall.create({ ...task.ctx.functionCall }),
  );
}

/** @internal */
export function _getCancellableRunningTasks(session: AgentSession): FunctionCall[] {
  return [...(runningTasks.get(session)?.values() ?? [])]
    .filter((task) => task.allowCancellation && !task.controller.signal.aborted)
    .map((task) => FunctionCall.create({ ...task.ctx.functionCall }));
}

function getCurrentAgent(session: AgentSession): ToolExecutorAgent {
  return (session as unknown as { currentAgent: ToolExecutorAgent }).currentAgent;
}
