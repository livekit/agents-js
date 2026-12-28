// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { ChatContext, initializeLogger, llm } from '@livekit/agents';
import { describe, expect, it, vi } from 'vitest';
import {
  ConversationState,
  INTERRUPTED_TOOL_OUTPUT,
  MAX_TOOL_OUTPUT_RECOVERIES,
  MAX_TURN_WAIT_MS,
  REPLY_PROMPT,
  parseMissingToolOutputCallId,
} from './conversation.js';

initializeLogger({ level: 'silent', pretty: false });

function baseCtx(): ChatContext {
  const ctx = ChatContext.empty();
  ctx.addMessage({ role: 'system', content: 'You are a helpful assistant.' });
  ctx.addMessage({ role: 'user', content: 'hi' });
  return ctx;
}

/** Runs one turn to completion, as if the model streamed `text` and called `callIds`. */
async function completeTurn(
  state: ConversationState,
  ctx: ChatContext,
  { text = '', callIds = [] as string[] } = {},
) {
  const turn = state.beginTurn(ctx);
  const input = await turn.toInput();
  if (text) turn.recordText(text);
  for (const callId of callIds) turn.recordFunctionCall(callId);
  turn.commit();
  return { turn, input };
}

describe('parseMissingToolOutputCallId', () => {
  it('extracts the call id from the OpenAI error message', () => {
    expect(
      parseMissingToolOutputCallId('No tool output found for function call call_AbC-12_x.'),
    ).toBe('call_AbC-12_x');
  });

  it('ignores unrelated errors', () => {
    expect(parseMissingToolOutputCallId('Rate limit reached')).toBeUndefined();
    expect(parseMissingToolOutputCallId(undefined)).toBeUndefined();
  });
});

describe('ConversationState', () => {
  it('sends system messages as instructions instead of conversation items', async () => {
    const state = new ConversationState('conv_1');
    const ctx = baseCtx();
    ctx.addMessage({ role: 'developer', content: 'Greet the user.' });

    const turn = state.beginTurn(ctx);

    expect(turn.conversationId).toBe('conv_1');
    expect(turn.instructions).toBe('You are a helpful assistant.\n\nGreet the user.');
    expect(await turn.toInput()).toEqual([{ role: 'user', content: 'hi' }]);
  });

  it('only sends items the conversation does not hold yet', async () => {
    const state = new ConversationState('conv_1');
    const ctx = baseCtx();
    await completeTurn(state, ctx, { text: 'Hello! How can I help?' });

    ctx.addMessage({ role: 'assistant', content: 'Hello! How can I help?' });
    ctx.addMessage({ role: 'user', content: 'what is my history?' });

    expect(await state.beginTurn(ctx).toInput()).toEqual([
      { role: 'user', content: 'what is my history?' },
    ]);
  });

  it('skips an assistant message truncated by an interruption', async () => {
    const state = new ConversationState('conv_1');
    const ctx = baseCtx();
    await completeTurn(state, ctx, { text: 'Hello! How can I help you today?' });

    ctx.addMessage({ role: 'assistant', content: 'Hello! How can', interrupted: true });
    ctx.addMessage({ role: 'user', content: 'stop' });

    expect(await state.beginTurn(ctx).toInput()).toEqual([{ role: 'user', content: 'stop' }]);
  });

  it('sends assistant messages the model did not produce (e.g. session.say)', async () => {
    const state = new ConversationState('conv_1');
    const ctx = baseCtx();
    await completeTurn(state, ctx, { text: 'Hello!' });

    ctx.addMessage({ role: 'assistant', content: 'Hello!' });
    ctx.addMessage({ role: 'assistant', content: 'Please hold on.' });
    ctx.addMessage({ role: 'user', content: 'ok' });

    expect(await state.beginTurn(ctx).toInput()).toEqual([
      { role: 'assistant', content: 'Please hold on.' },
      { role: 'user', content: 'ok' },
    ]);
  });

  it('sends a tool output whose call is stored server-side', async () => {
    const state = new ConversationState('conv_1');
    const ctx = baseCtx();
    await completeTurn(state, ctx, { callIds: ['call_1'] });

    ctx.insert([
      llm.FunctionCall.create({ callId: 'call_1', name: 'get_history', args: '{}' }),
      llm.FunctionCallOutput.create({ callId: 'call_1', output: 'none', isError: false }),
    ]);

    // ChatContext.toProviderFormat would drop this output because its call is not in the input.
    expect(await state.beginTurn(ctx).toInput()).toEqual([
      { type: 'function_call_output', call_id: 'call_1', output: 'none' },
    ]);
  });

  it('answers a stored call that never got an output before anything else', async () => {
    const state = new ConversationState('conv_1');
    const ctx = baseCtx();
    await completeTurn(state, ctx, { callIds: ['call_1'] });

    ctx.addMessage({ role: 'user', content: 'never mind' });
    const { input } = await completeTurn(state, ctx);

    expect(input).toEqual([
      { type: 'function_call_output', call_id: 'call_1', output: INTERRUPTED_TOOL_OUTPUT },
      { role: 'user', content: 'never mind' },
    ]);

    // Once answered, the placeholder is not sent again.
    ctx.addMessage({ role: 'user', content: 'next' });
    expect(await state.beginTurn(ctx).toInput()).toEqual([{ role: 'user', content: 'next' }]);
  });

  it('sends a result that arrives after its call was answered with a placeholder', async () => {
    const state = new ConversationState('conv_1');
    const ctx = baseCtx();
    await completeTurn(state, ctx, { callIds: ['call_1'] });
    ctx.addMessage({ role: 'user', content: 'are you there?' });
    await completeTurn(state, ctx);

    ctx.insert([
      llm.FunctionCall.create({ callId: 'call_1', name: 'lookup', args: '{"id":1}' }),
      llm.FunctionCallOutput.create({ callId: 'call_1', output: 'found', isError: false }),
    ]);
    const { input } = await completeTurn(state, ctx);

    expect(input).toEqual([
      { type: 'function_call', call_id: 'call_1_late', name: 'lookup', arguments: '{"id":1}' },
      { type: 'function_call_output', call_id: 'call_1_late', output: 'found' },
    ]);

    // The result is only sent once.
    ctx.addMessage({ role: 'user', content: 'thanks' });
    expect(await state.beginTurn(ctx).toInput()).toEqual([{ role: 'user', content: 'thanks' }]);
  });

  it('does not send a running placeholder for a call that already has an output', async () => {
    const state = new ConversationState('conv_1');
    const ctx = baseCtx();
    await completeTurn(state, ctx, { callIds: ['call_1'] });
    ctx.addMessage({ role: 'user', content: 'hello?' });
    await completeTurn(state, ctx);

    ctx.insert(
      llm.FunctionCallOutput.create({
        id: 'lk_running_placeholder/call_1',
        callId: 'call_1',
        output: 'The tool call is still in progress.',
        isError: false,
      }),
    );
    ctx.addMessage({ role: 'user', content: 'still there?' });

    expect(await state.beginTurn(ctx).toInput()).toEqual([
      { role: 'user', content: 'still there?' },
    ]);
  });

  it('drops a tool output whose call is unknown', async () => {
    const state = new ConversationState('conv_1');
    const ctx = baseCtx();
    ctx.insert(llm.FunctionCallOutput.create({ callId: 'call_gone', output: 'x', isError: false }));

    expect(await state.beginTurn(ctx).toInput()).toEqual([{ role: 'user', content: 'hi' }]);
  });

  it('sends a reply prompt when a turn has only instructions', async () => {
    const state = new ConversationState('conv_1');
    const ctx = ChatContext.empty();
    ctx.addMessage({ role: 'system', content: 'Greet the user.' });

    const turn = state.beginTurn(ctx);

    expect(turn.instructions).toBe('Greet the user.');
    expect(await turn.toInput()).toEqual([REPLY_PROMPT]);
  });

  it('places a placeholder right after a local call that has no output', async () => {
    const state = new ConversationState('conv_1');
    const ctx = baseCtx();
    ctx.insert(llm.FunctionCall.create({ callId: 'call_2', name: 'lookup', args: '{}' }));

    expect(await state.beginTurn(ctx).toInput()).toEqual([
      { role: 'user', content: 'hi' },
      { type: 'function_call', call_id: 'call_2', name: 'lookup', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_2', output: INTERRUPTED_TOOL_OUTPUT },
    ]);
  });

  it('resends the input of a turn that never completed', async () => {
    const state = new ConversationState('conv_1');
    const ctx = baseCtx();
    const abandoned = state.beginTurn(ctx);
    await abandoned.toInput();

    ctx.addMessage({ role: 'user', content: 'are you there?' });

    expect(await state.beginTurn(ctx).toInput()).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'user', content: 'are you there?' },
    ]);
  });

  it('patches calls reported missing by the server within a bounded budget', async () => {
    const state = new ConversationState('conv_1');
    const turn = state.beginTurn(baseCtx());

    expect(turn.recoverMissingToolOutput('call_old')).toBe(true);
    expect(turn.recoverMissingToolOutput('call_old')).toBe(false);
    expect((await turn.toInput())[0]).toEqual({
      type: 'function_call_output',
      call_id: 'call_old',
      output: INTERRUPTED_TOOL_OUTPUT,
    });

    for (let i = 1; i < MAX_TOOL_OUTPUT_RECOVERIES; i++) {
      expect(turn.recoverMissingToolOutput(`call_${i}`)).toBe(true);
    }
    expect(turn.recoverMissingToolOutput('call_over_budget')).toBe(false);
  });
});

describe('ConversationState.runTurn', () => {
  const never = new AbortController().signal;

  it('keeps later turns waiting when a turn between them is aborted', async () => {
    const state = new ConversationState('conv_1');
    const order: string[] = [];
    let finishFirst = () => {};
    const first = state.runTurn(baseCtx(), never, async () => {
      order.push('first');
      await new Promise<void>((resolve) => (finishFirst = resolve));
    });
    const aborted = new AbortController();
    const second = state.runTurn(baseCtx(), aborted.signal, async () => void order.push('second'));
    const third = state.runTurn(baseCtx(), never, async () => void order.push('third'));

    aborted.abort();
    await second;
    expect(order).toEqual(['first']);

    finishFirst();
    await Promise.all([first, third]);
    expect(order).toEqual(['first', 'third']);
  });

  it('lets the next turn run after one fails', async () => {
    const state = new ConversationState('conv_1');
    const failed = state.runTurn(baseCtx(), never, async () => {
      throw new Error('request failed');
    });
    const send = vi.fn(async () => {});
    const next = state.runTurn(baseCtx(), never, send);

    await expect(failed).rejects.toThrow('request failed');
    await next;
    expect(send).toHaveBeenCalledOnce();
  });

  it('stops waiting for a response that never finishes', async () => {
    vi.useFakeTimers();
    try {
      const state = new ConversationState('conv_1');
      void state.runTurn(baseCtx(), never, () => new Promise(() => {}));
      const send = vi.fn(async () => {});
      const next = state.runTurn(baseCtx(), never, send);

      await vi.advanceTimersByTimeAsync(MAX_TURN_WAIT_MS - 1);
      expect(send).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await next;
      expect(send).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});
