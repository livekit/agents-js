// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ChatContext, FunctionCall } from '../llm/chat_context.js';
import { ToolError, ToolFlag, ToolResult, tool } from '../llm/tool_context.js';
import { Future } from '../utils.js';
import { Agent, StopResponse } from './agent.js';
import { AgentSession } from './agent_session.js';
import { RunContext } from './run_context.js';
import { SpeechHandle } from './speech_handle.js';
import { FakeLLM } from './testing/fake_llm.js';
import { ToolExecutor, _getCancellableRunningTasks, getRunningTasks } from './tool_executor.js';

describe('ToolExecutor', () => {
  function buildRunContext(
    name: string = 'slow_lookup',
    callId: string = `call_${name}`,
    speechOptions: { allowInterruptions?: boolean } = {},
  ) {
    const functionCall = FunctionCall.create({
      callId,
      name,
      args: '{"query":"flights"}',
    });
    const history = new ChatContext();
    const agent = {
      chatCtx: ChatContext.empty(),
      async updateChatCtx(chatCtx: ChatContext) {
        this.chatCtx = chatCtx;
      },
    };
    const session = {
      userData: {},
      history,
      currentAgent: agent,
      _globalRunState: undefined,
      async waitForIdle() {
        return { agent };
      },
      generateReply: () => ({ id: 'speech_reply', addDoneCallback: () => {} }),
    } as unknown as AgentSession;
    const speechHandle = SpeechHandle.create(speechOptions);
    return {
      runCtx: new RunContext(session, speechHandle, functionCall),
      history,
      agent,
    };
  }

  it('preserves blocking tool return semantics when no update is sent', async () => {
    const executor = new ToolExecutor();
    const { runCtx } = buildRunContext('blocking_lookup');
    const lookup = tool({
      name: 'blocking_lookup',
      description: 'Blocking lookup',
      parameters: z.object({ query: z.string() }),
      execute: async ({ query }) => `result:${query}`,
    });

    const result = await executor.execute({
      tool: lookup,
      runCtx,
      rawArguments: { query: 'flights' },
    });

    expect(result).toBe('result:flights');
  });

  it('returns on first update and later enqueues final return', async () => {
    const executor = new ToolExecutor();
    const { runCtx, history, agent } = buildRunContext('async_lookup');
    const releaseFinal = new Future<void>();
    const lookup = tool({
      name: 'async_lookup',
      description: 'Async lookup',
      parameters: z.object({ query: z.string() }),
      execute: async ({ query }, { ctx }) => {
        await ctx.update(`started:${query}`);
        await releaseFinal.await;
        return `final:${query}`;
      },
    });

    const resultPromise = executor.execute({
      tool: lookup,
      runCtx,
      rawArguments: { query: 'flights' },
    });

    await expect(resultPromise).resolves.toContain('started:flights');
    expect(runCtx.functionCall.extra.__livekit_agents_tool_non_blocking).toBe(true);
    expect(history.items).toHaveLength(0);

    releaseFinal.resolve();
    await executor.waitForAll();

    expect(history.items.some((item) => item.type === 'function_call_output')).toBe(true);
    expect(agent.chatCtx.items.some((item) => item.type === 'function_call_output')).toBe(true);
  });

  it('drops the deferred reply while amd runs', async () => {
    const executor = new ToolExecutor();
    const { runCtx, agent } = buildRunContext();
    // Gated AMD rejects direct replies; its next reply sees the updates in the chat context.
    runCtx.session._turnHooks = { gatesReplies: true } as never;
    const reply = vi.spyOn(runCtx.session, 'generateReply');
    const release = new Future<void>();
    const lookup = tool({
      name: 'slow_lookup',
      description: '',
      execute: async (_, { ctx }) => {
        await ctx.update('working');
        await release.await;
        return 'found it';
      },
    });

    await executor.execute({ tool: lookup, runCtx, rawArguments: {} });
    release.resolve();
    await executor.waitForAll();

    expect(reply).not.toHaveBeenCalled();
    expect(agent.chatCtx.items.some((item) => item.type === 'function_call_output')).toBe(true);
  });

  it.each([null, undefined, ''])(
    'delivers an empty final return after progress (%s)',
    async (output) => {
      const executor = new ToolExecutor();
      const { runCtx, history, agent } = buildRunContext();
      const reply = vi.spyOn(runCtx.session, 'generateReply');
      const release = new Future<void>();
      const lookup = tool({
        name: 'slow_lookup',
        description: '',
        execute: async (_, { ctx }) => {
          await ctx.update('working');
          await release.await;
          return output;
        },
      });

      await expect(executor.execute({ tool: lookup, runCtx, rawArguments: {} })).resolves.toContain(
        'working',
      );
      release.resolve();
      await executor.waitForAll();

      for (const items of [history.items, agent.chatCtx.items]) {
        const outputs = items.filter((item) => item.type === 'function_call_output');
        expect(outputs).toHaveLength(1);
        expect(outputs[0]).toMatchObject({
          callId: 'call_slow_lookup_final',
          output: '',
          isError: false,
          replyRequired: output === '',
        });
      }
      expect(runCtx.updates.at(-1)?.[1].output).toBe('');
      expect(reply).toHaveBeenCalledTimes(output === '' ? 1 : 0);
      expect(executor.hasRunningTasks).toBe(false);
    },
  );

  it.each([
    ['ToolError', new ToolError('lookup failed'), 'lookup failed'],
    [
      'unexpected error',
      new Error('secret credential'),
      'An internal error occurred while executing the tool.',
    ],
    [
      'non-Error throw',
      'secret credential',
      'An internal error occurred while executing the tool.',
    ],
  ])('delivers a terminal failure after progress for %s', async (_name, error, message) => {
    const executor = new ToolExecutor();
    const { runCtx, history, agent } = buildRunContext();
    const release = new Future<void>();
    const lookup = tool({
      name: 'slow_lookup',
      description: '',
      execute: async (_, { ctx }) => {
        await ctx.update('working');
        await release.await;
        throw error;
      },
    });
    await expect(executor.execute({ tool: lookup, runCtx, rawArguments: {} })).resolves.toContain(
      'working',
    );
    release.resolve();
    await executor.waitForAll();

    for (const items of [history.items, agent.chatCtx.items]) {
      const outputs = items.filter((item) => item.type === 'function_call_output');
      expect(outputs).toHaveLength(1);
      expect(outputs[0]).toMatchObject({
        callId: 'call_slow_lookup_final',
        output: message,
        isError: true,
      });
      expect(JSON.stringify(items)).not.toContain('secret credential');
    }
    expect(runCtx.updates.at(-1)?.[1].isError).toBe(true);
    expect(executor.hasRunningTasks).toBe(false);
  });

  it.each([[[false]], [[true]], [[false, true]], [[true, false]]])(
    'honors replyRequired on deferred ToolResult returns %j',
    async (replyFlags) => {
      const agent = {
        chatCtx: ChatContext.empty(),
        async updateChatCtx(chatCtx: ChatContext) {
          this.chatCtx = chatCtx;
        },
      };
      const idle = new Future<void>();
      const replies: Array<{ instructions?: string }> = [];
      const session = {
        userData: {},
        history: new ChatContext(),
        currentAgent: agent,
        _globalRunState: undefined,
        async waitForIdle() {
          await idle.await;
          return { agent };
        },
        generateReply: (options: { instructions?: string }) => {
          replies.push(options);
          return { id: 'speech_reply', addDoneCallback: () => {} };
        },
      } as unknown as AgentSession;
      const sendDtmf = tool({
        name: 'send_dtmf',
        description: 'Send DTMF events.',
        parameters: z.object({ replyRequired: z.boolean() }),
        execute: async ({ replyRequired }, { ctx }) => {
          await ctx.update('Sending digits');
          return new ToolResult('Sent', { replyRequired });
        },
      });
      const executor = new ToolExecutor();

      try {
        for (const [index, replyRequired] of replyFlags.entries()) {
          const functionCall = FunctionCall.create({
            callId: String(index),
            name: 'send_dtmf',
            args: JSON.stringify({ replyRequired }),
          });
          const runCtx = new RunContext(session, SpeechHandle.create(), functionCall);
          await expect(
            executor.execute({ tool: sendDtmf, runCtx, rawArguments: { replyRequired } }),
          ).resolves.toContain('Sending digits');
        }
        await vi.waitFor(() => expect(executor.hasRunningTasks).toBe(false));
        idle.resolve();
        await executor.waitForAll();

        for (const items of [agent.chatCtx.items, session.history.items]) {
          const outputs = items.filter((item) => item.type === 'function_call_output');
          expect(outputs.map((item) => [item.callId, item.output, item.replyRequired])).toEqual(
            replyFlags.map((flag, index) => [`${index}_final`, 'Sent', flag]),
          );
        }

        const replyIds = replyFlags.flatMap((flag, index) => (flag ? [`${index}_final`] : []));
        expect(replies).toHaveLength(replyIds.length > 0 ? 1 : 0);
        if (replyIds.length > 0) {
          expect(replies[0]!.instructions).toContain(`call_ids: ${replyIds.join(', ')}`);
        }
      } finally {
        await executor.aclose();
      }
    },
  );

  it('preserves StopResponse suppression after progress', async () => {
    const executor = new ToolExecutor();
    const { runCtx, history } = buildRunContext();
    const lookup = tool({
      name: 'slow_lookup',
      description: '',
      execute: async (_, { ctx }) => {
        await ctx.update('working');
        throw new StopResponse();
      },
    });
    await executor.execute({ tool: lookup, runCtx, rawArguments: {} });
    await executor.waitForAll();
    expect(history.items).toHaveLength(0);
    expect(executor.hasRunningTasks).toBe(false);
  });

  it.each([null, undefined, ''])(
    'records an empty final return in a real session after progress (%s)',
    async (output) => {
      const lookup = tool({
        name: 'lookup',
        description: '',
        execute: async (_, { ctx }) => {
          await ctx.update('working');
          return output;
        },
      });
      const session = new AgentSession({
        llm: new FakeLLM([{ input: 'lookup', toolCalls: [{ name: 'lookup', args: {} }] }]),
        vad: null,
      });
      try {
        await session.start({ agent: new Agent({ instructions: 'test', tools: [lookup] }) });
        await session.run({ userInput: 'lookup' }).wait();
        for (const items of [session.history.items, session.currentAgent.chatCtx.items]) {
          expect(items).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                type: 'function_call_output',
                callId: 'fake_call_0_final',
                output: output ?? '',
                isError: false,
                replyRequired: output === '',
              }),
            ]),
          );
        }
      } finally {
        await session.close();
      }
    },
  );

  it.each([null, undefined, 'finished'])(
    'settles a run on close while its completion reply waits for foreground work (%s)',
    async (output) => {
      const holdStarted = new Future<void>();
      const releaseHold = new Future<void>();
      const lookup = tool({
        name: 'lookup',
        description: '',
        execute: async (_, { ctx }) => {
          await ctx.update('working');
          await ctx.update('still working');
          return output;
        },
      });
      const session = new AgentSession({
        llm: new FakeLLM([{ input: 'lookup', toolCalls: [{ name: 'lookup', args: {} }] }]),
        vad: null,
      });
      await session.start({ agent: new Agent({ instructions: 'test', tools: [lookup] }) });
      const executor = session._activity!._toolExecutor;
      const hold = session.waitForIdleAndHold(async () => {
        holdStarted.resolve();
        await releaseHold.await;
      });
      try {
        await holdStarted.await;
        const run = session.run({ userInput: 'lookup' });
        await vi.waitFor(() => expect(executor.replyTask).toBeDefined());
        await session.close();
        await vi.waitFor(() => expect(run.done()).toBe(true));
        await run.wait();
      } finally {
        releaseHold.resolve();
        await hold;
        await session.close();
      }
    },
  );

  it('rejects duplicate calls when onDuplicate is reject', async () => {
    const executor = new ToolExecutor();
    const first = buildRunContext('dedupe_lookup');
    const second = buildRunContext('dedupe_lookup');
    const neverFinish = new Future<void>();
    const lookup = tool({
      name: 'dedupe_lookup',
      description: 'Dedupe lookup',
      flags: ToolFlag.CANCELLABLE,
      onDuplicate: 'reject',
      execute: async (_, { ctx }) => {
        await ctx.update('started');
        await neverFinish.await;
        return 'done';
      },
    });

    await executor.execute({ tool: lookup, runCtx: first.runCtx, rawArguments: {} });
    const duplicate = await executor.execute({
      tool: lookup,
      runCtx: second.runCtx,
      rawArguments: {},
    });

    expect(String(duplicate)).toContain('Same tool `dedupe_lookup` is already running');
    expect(String(duplicate)).toContain('lk_agents_cancel_task');

    neverFinish.resolve();
    await executor.waitForAll();
  });

  it('omits cancel from duplicate rejection when the running tool is not cancellable', async () => {
    const executor = new ToolExecutor();
    const first = buildRunContext('dedupe_lookup');
    const second = buildRunContext('dedupe_lookup');
    const neverFinish = new Future<void>();
    const lookup = tool({
      name: 'dedupe_lookup',
      description: 'Dedupe lookup',
      onDuplicate: 'reject',
      execute: async (_, { ctx }) => {
        await ctx.update('started');
        await neverFinish.await;
        return 'done';
      },
    });

    await executor.execute({ tool: lookup, runCtx: first.runCtx, rawArguments: {} });
    const duplicate = await executor.execute({
      tool: lookup,
      runCtx: second.runCtx,
      rawArguments: {},
    });

    expect(String(duplicate)).toContain('Same tool `dedupe_lookup` is already running');
    expect(String(duplicate)).not.toContain('lk_agents_cancel_task');

    neverFinish.resolve();
    await executor.waitForAll();
  });

  it('omits cancel from duplicate confirmation when the running tool is not cancellable', async () => {
    const executor = new ToolExecutor();
    const first = buildRunContext('dedupe_lookup');
    const second = buildRunContext('dedupe_lookup');
    const neverFinish = new Future<void>();
    const lookup = tool({
      name: 'dedupe_lookup',
      description: 'Dedupe lookup',
      onDuplicate: 'confirm',
      execute: async (_, { ctx }) => {
        await ctx.update('started');
        await neverFinish.await;
        return 'done';
      },
    });

    await executor.execute({ tool: lookup, runCtx: first.runCtx, rawArguments: {} });
    const duplicate = await executor.execute({
      tool: lookup,
      runCtx: second.runCtx,
      rawArguments: {},
    });

    expect(String(duplicate).toLowerCase()).toContain('confirm duplicate');
    expect(String(duplicate)).not.toContain('lk_agents_cancel_task');

    neverFinish.resolve();
    await executor.waitForAll();
  });

  it('rejects concurrent duplicate calls when onDuplicate is reject', async () => {
    const executor = new ToolExecutor();
    const first = buildRunContext('concurrent_dedupe', 'concurrent_dedupe_1');
    const second = buildRunContext('concurrent_dedupe', 'concurrent_dedupe_2');
    const neverFinish = new Future<void>();
    const lookup = tool({
      name: 'concurrent_dedupe',
      description: 'Concurrent dedupe lookup',
      flags: ToolFlag.CANCELLABLE,
      onDuplicate: 'reject',
      execute: async (_, { ctx }) => {
        await ctx.update('started');
        await neverFinish.await;
        return 'done';
      },
    });

    const outputs = await Promise.all([
      executor.execute({ tool: lookup, runCtx: first.runCtx, rawArguments: {} }),
      executor.execute({ tool: lookup, runCtx: second.runCtx, rawArguments: {} }),
    ]);

    expect(outputs.filter((output) => String(output).includes('started'))).toHaveLength(1);
    expect(
      outputs.filter((output) =>
        String(output).includes('Same tool `concurrent_dedupe` is already running'),
      ),
    ).toHaveLength(1);

    neverFinish.resolve();
    await executor.waitForAll();
  });

  it('returns from cancel but keeps a non-cooperative tool visible until it actually settles', async () => {
    const executor = new ToolExecutor();
    const { runCtx } = buildRunContext('non_cooperative_cancel');
    const neverFinish = new Future<void>();
    const lookup = tool({
      name: 'non_cooperative_cancel',
      description: 'Non-cooperative cancellable lookup',
      flags: ToolFlag.CANCELLABLE,
      execute: async (_, { ctx }) => {
        await ctx.update('started');
        await neverFinish.await;
        return 'done';
      },
    });

    await executor.execute({ tool: lookup, runCtx, rawArguments: {} });

    const cancelled = await Promise.race([
      executor.cancel(runCtx.functionCall.callId).then(() => 'cancelled'),
      new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 25)),
    ]);

    expect(cancelled).toBe('cancelled');
    expect(getRunningTasks(runCtx.session)).toHaveLength(1);
    expect(_getCancellableRunningTasks(runCtx.session)).toHaveLength(0);

    neverFinish.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(getRunningTasks(runCtx.session)).toHaveLength(0);
  });

  it('detaches a cancelled non-cooperative tool before it sends a late update', async () => {
    const executor = new ToolExecutor();
    const { runCtx, history } = buildRunContext('late_update_after_cancel');
    const releaseLateUpdate = new Future<void>();
    const lateUpdateFinished = new Future<void>();
    const releaseTool = new Future<void>();
    const lookup = tool({
      name: 'late_update_after_cancel',
      description: 'Non-cooperative cancellable lookup',
      flags: ToolFlag.CANCELLABLE,
      execute: async (_, { ctx }) => {
        await ctx.update('started');
        await releaseLateUpdate.await;
        await ctx.update('late');
        lateUpdateFinished.resolve();
        await releaseTool.await;
        return 'done';
      },
    });

    await executor.execute({ tool: lookup, runCtx, rawArguments: {} });
    await executor.cancel(runCtx.functionCall.callId);
    releaseLateUpdate.resolve();
    await lateUpdateFinished.await;

    expect(history.items).toHaveLength(0);
    expect(getRunningTasks(runCtx.session)).toHaveLength(1);

    releaseTool.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(getRunningTasks(runCtx.session)).toHaveLength(0);
  });

  it('detaches closed tools before they send late updates', async () => {
    const executor = new ToolExecutor();
    const { runCtx, history } = buildRunContext('late_update_after_close');
    const releaseLateUpdate = new Future<void>();
    const lateUpdateFinished = new Future<void>();
    const releaseTool = new Future<void>();
    const lookup = tool({
      name: 'late_update_after_close',
      description: 'Non-cooperative lookup',
      execute: async (_, { ctx }) => {
        await ctx.update('started');
        await releaseLateUpdate.await;
        await ctx.update('late');
        lateUpdateFinished.resolve();
        await releaseTool.await;
        return 'done';
      },
    });

    await executor.execute({ tool: lookup, runCtx, rawArguments: {} });
    await executor.aclose();
    releaseLateUpdate.resolve();
    await lateUpdateFinished.await;

    expect(history.items).toHaveLength(0);

    releaseTool.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it('does not let an abandoned task clean up its same-call replacement', async () => {
    const executor = new ToolExecutor();
    const { runCtx, history } = buildRunContext('same_call_replacement');
    const releaseOriginal = new Future<void>();
    const original = tool({
      name: 'same_call_replacement',
      description: 'Original non-cooperative tool',
      flags: ToolFlag.CANCELLABLE,
      execute: async (_, { ctx }) => {
        await ctx.update('original started');
        await releaseOriginal.await;
        return 'original done';
      },
    });

    await executor.execute({ tool: original, runCtx, rawArguments: {} });
    await executor.cancel(runCtx.functionCall.callId);

    const releaseReplacementUpdate = new Future<void>();
    const replacementUpdateFinished = new Future<void>();
    const releaseReplacement = new Future<void>();
    const replacement = tool({
      name: 'same_call_replacement',
      description: 'Replacement tool',
      flags: ToolFlag.CANCELLABLE,
      execute: async (_, { ctx }) => {
        await ctx.update('replacement started');
        await releaseReplacementUpdate.await;
        await ctx.update('replacement still running');
        replacementUpdateFinished.resolve();
        await releaseReplacement.await;
        return 'replacement done';
      },
    });

    await executor.execute({ tool: replacement, runCtx, rawArguments: {} });
    expect(getRunningTasks(runCtx.session)).toHaveLength(1);

    releaseOriginal.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(executor.hasRunningTasks).toBe(true);
    expect(getRunningTasks(runCtx.session)).toHaveLength(1);

    releaseReplacementUpdate.resolve();
    await replacementUpdateFinished.await;
    expect(history.items).toHaveLength(2);

    releaseReplacement.resolve();
    await executor.waitForAll();
    expect(getRunningTasks(runCtx.session)).toHaveLength(0);
  });

  // An abortable tool that resolves as soon as its abortSignal fires — mirrors how
  // the example tools (abortable sleep / fetch signal) honor cancellation.
  function abortableTool(name: string, started: Future<void>, stopped: Future<void>) {
    return tool({
      name,
      description: 'Abortable cancellable lookup',
      flags: ToolFlag.CANCELLABLE,
      execute: async (_, { ctx, abortSignal }) => {
        await ctx.update('started');
        started.resolve();
        await new Promise<void>((resolve) => {
          if (abortSignal.aborted) return resolve();
          abortSignal.addEventListener('abort', () => resolve(), { once: true });
        });
        stopped.resolve();
        return 'done';
      },
    });
  }

  it('explicit cancel aborts the tool so an abortable execute() actually stops', async () => {
    const executor = new ToolExecutor();
    const { runCtx } = buildRunContext('abortable_cancel');
    const started = new Future<void>();
    const stopped = new Future<void>();

    await executor.execute({
      tool: abortableTool('abortable_cancel', started, stopped),
      runCtx,
      rawArguments: {},
    });
    await started.await;
    expect(stopped.done).toBe(false);

    await executor.cancel(runCtx.functionCall.callId);
    // The tool observes the abort signal and stops on its own (no deadline needed).
    await Promise.race([
      stopped.await,
      new Promise((_, reject) => setTimeout(() => reject(new Error('tool never stopped')), 1000)),
    ]);
    expect(stopped.done).toBe(true);
  });

  it('drain (handoff) aborts cancellable tools so an abortable execute() stops', async () => {
    const executor = new ToolExecutor();
    const { runCtx } = buildRunContext('abortable_drain');
    const started = new Future<void>();
    const stopped = new Future<void>();

    await executor.execute({
      tool: abortableTool('abortable_drain', started, stopped),
      runCtx,
      rawArguments: {},
    });
    await started.await;

    await executor.drain();
    await Promise.race([
      stopped.await,
      new Promise((_, reject) => setTimeout(() => reject(new Error('tool never stopped')), 1000)),
    ]);
    expect(stopped.done).toBe(true);
  });

  // longcw review #1: drain() must force-cancel cancellable tools at teardown even when the
  // speech disallows interruptions. cancel() throws in that case (LLM-path guard); if drain used
  // cancel() the throw would abort the loop and strand the remaining tools.
  it('drain force-cancels a cancellable tool whose speech disallows interruptions (no throw)', async () => {
    const executor = new ToolExecutor();
    const { runCtx } = buildRunContext('noninterrupt_drain', 'call_noninterrupt_drain', {
      allowInterruptions: false,
    });
    const started = new Future<void>();
    const stopped = new Future<void>();

    await executor.execute({
      tool: abortableTool('noninterrupt_drain', started, stopped),
      runCtx,
      rawArguments: {},
    });
    await started.await;
    expect(runCtx.speechHandle.allowInterruptions).toBe(false);

    // Must resolve (not throw) and actually abort the tool.
    await expect(executor.drain()).resolves.toBeUndefined();
    await Promise.race([
      stopped.await,
      new Promise((_, reject) => setTimeout(() => reject(new Error('tool never stopped')), 1000)),
    ]);
    expect(stopped.done).toBe(true);
    expect(getRunningTasks(runCtx.session)).toHaveLength(0);
  });

  it('keeps running task visibility scoped to one session', async () => {
    const executor = new ToolExecutor();
    const first = buildRunContext('session_scoped_lookup');
    const second = buildRunContext('session_scoped_lookup');
    const neverFinish = new Future<void>();
    const lookup = tool({
      name: 'session_scoped_lookup',
      description: 'Session scoped lookup',
      flags: ToolFlag.CANCELLABLE,
      execute: async (_, { ctx }) => {
        await ctx.update('started');
        await neverFinish.await;
        return 'done';
      },
    });

    await executor.execute({ tool: lookup, runCtx: first.runCtx, rawArguments: {} });

    expect(getRunningTasks(first.runCtx.session)).toHaveLength(1);
    expect(getRunningTasks(second.runCtx.session)).toHaveLength(0);

    neverFinish.resolve();
    await executor.waitForAll();
  });

  it('exposes non-cancellable calls through the session-wide running registry', async () => {
    const executor = new ToolExecutor();
    const { runCtx } = buildRunContext('non_cancellable_running');
    const release = new Future<void>();
    const lookup = tool({
      name: 'non_cancellable_running',
      description: 'Non-cancellable running lookup',
      execute: async (_, { ctx }) => {
        await ctx.update('started');
        await release.await;
        return 'done';
      },
    });

    await executor.execute({ tool: lookup, runCtx, rawArguments: {} });

    expect(getRunningTasks(runCtx.session).map((call) => call.callId)).toEqual([
      runCtx.functionCall.callId,
    ]);

    release.resolve();
    await executor.waitForAll();
  });
});
