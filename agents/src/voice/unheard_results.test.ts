// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { ChatMessage, FunctionCall, FunctionCallOutput } from '../llm/chat_context.js';
import { _DelegatedResponse } from '../llm/delegation.js';
import { _UnheardResults } from './generation.js';

function said(role: 'user' | 'assistant', text: string, at: number): ChatMessage {
  return ChatMessage.create({ role, content: [text], createdAt: at });
}

function failed(at: number = 1_000, options: { replyRequired?: boolean } = {}): FunctionCallOutput {
  return FunctionCallOutput.create({
    callId: 'c1',
    output: 'FAILED',
    isError: false,
    createdAt: at,
    ...options,
  });
}

describe('_UnheardResults', () => {
  it('quotes the tail of a long heard reply', () => {
    const results = new _UnheardResults();
    results.add([failed()]);
    const heard = 'a'.repeat(100) + 'b'.repeat(200);
    results.onReplyEnded({ generatedAt: 2_000, text: heard, interrupted: true, duplex: false });
    expect(results.note()).toContain(`They heard up to: "...${'b'.repeat(200)}"`);
  });

  it('keeps results unheard after a cut-off reply until one plays out', () => {
    const results = new _UnheardResults();
    results.add([failed()]);
    const note = results.onReplyEnded({
      generatedAt: 2_000,
      text: 'Unfortunately,',
      interrupted: true,
      duplex: false,
    });
    expect(note).toBe(results.note());
    expect(note).toContain('"FAILED"');
    expect(note).toContain('They heard up to: "Unfortunately,"');

    expect(
      results.onReplyEnded({ generatedAt: 3_000, text: '', interrupted: true, duplex: false }),
    ).toBeUndefined();
    expect(results.note()).toBe(note);

    expect(
      results.onReplyEnded({
        generatedAt: 4_000,
        text: 'It failed.',
        interrupted: false,
        duplex: false,
      }),
    ).toBeUndefined();
    expect(results.note()).toBeUndefined();
    expect(results.hasResults).toBe(false);
  });

  it('does not treat a reply generated before the results as about them', () => {
    const results = new _UnheardResults();
    results.add([failed(2_000)]);
    results.onReplyEnded({
      generatedAt: 1_000,
      text: 'Checking.',
      interrupted: true,
      duplex: true,
    });
    expect(results.note()).toBeUndefined();
    expect(results.hasResults).toBe(true);
  });

  it('leaves results unheard for a duplex reply after the user spoke', () => {
    let results = new _UnheardResults();
    for (const duplex of [false, true]) {
      results = new _UnheardResults();
      results.add([failed()]);
      results.onUserMessage(said('user', 'Reschedule.', 2_000));
      results.onReplyEnded({
        generatedAt: 3_000,
        text: 'What day?',
        interrupted: false,
        duplex,
      });
      expect(results.note() !== undefined).toBe(duplex);
    }

    results.onReplyEnded({
      generatedAt: 4_000,
      text: 'It failed.',
      interrupted: false,
      duplex: true,
    });
    expect(results.note()).toBeUndefined();
    expect(results.hasResults).toBe(false);
  });

  it('quotes every duplex reply playing when a result arrived', () => {
    const results = new _UnheardResults();
    results.add([failed(2_000)]);
    results.onReplyEnded({
      generatedAt: 1_000,
      text: 'Checking. It failed.',
      interrupted: true,
      duplex: true,
    });
    results.onUserMessage(said('user', 'Reschedule.', 3_000));
    results.add([failed(5_000)]);
    const answer = 'b'.repeat(300);
    results.onReplyEnded({
      generatedAt: 4_000,
      text: answer,
      interrupted: false,
      duplex: true,
    });
    expect(results.note()).toContain(
      `They heard up to: "Checking. It failed. ... ...${answer.slice(-200)}"`,
    );
  });

  it('quotes a reply playing when a result arrived in a cut-off duplex note', () => {
    const results = new _UnheardResults();
    results.add([failed(2_000)]);
    results.onReplyEnded({
      generatedAt: 1_000,
      text: 'It failed.',
      interrupted: true,
      duplex: true,
    });
    results.onReplyEnded({
      generatedAt: 3_000,
      text: 'Okay.',
      interrupted: true,
      duplex: true,
    });
    expect(results.note()).toContain('They heard up to: "It failed. ... Okay."');
  });

  it('keeps results for three user turns at most', () => {
    const results = new _UnheardResults();
    results.add([failed()]);
    const turns = [['Reschedule.'], ['Tuesday.', 'In the morning.'], ['At ten.'], ['Bye.']];
    turns.forEach((messages, turn) => {
      results.onReplyEnded({
        generatedAt: turn * 10_000 + 2_000,
        text: 'The',
        interrupted: true,
        duplex: false,
      });
      messages.forEach((text, index) =>
        results.onUserMessage(said('user', text, turn * 10_000 + 3_000 + index * 1_000)),
      );
      expect(results.hasResults).toBe(turn < 3);
    });
  });

  it('tracks outputs requiring replies and final delegated responses', () => {
    const output = failed();
    const delegated = new _DelegatedResponse({
      delegationId: 'd1',
      provider: 'openai',
      model: 'm',
      startedAt: 1_000,
      endedAt: 1_000,
      text: 'Done.',
      final: true,
    });
    const results = new _UnheardResults();
    results.add([failed(1_000, { replyRequired: false }), output, output, delegated]);
    results.onReplyEnded({ generatedAt: 2_000, text: '', interrupted: true, duplex: false });
    expect(results.note()).toContain('1. "FAILED"\n2. "Done."\nThey heard none of that reply.');
  });

  it('uses a delegation rather than its delegated call output', () => {
    const response = {
      delegationId: 'd1',
      provider: 'openai',
      model: 'm',
      startedAt: 1_000,
    };
    const call = FunctionCall.create({ callId: 'c1', name: 'cancel', args: '{}' });
    const results = new _UnheardResults();
    results.add([
      failed(),
      new _DelegatedResponse({ ...response, endedAt: 1_000, functionCalls: [call] }),
    ]);
    results.add([failed()]);
    expect(results.hasResults).toBe(false);
    results.add([
      new _DelegatedResponse({
        ...response,
        endedAt: 1_000,
        text: 'It failed.',
        final: true,
      }),
    ]);
    expect(results._delegatedToolCalls.size).toBe(0);
    results.onReplyEnded({ generatedAt: 2_000, text: '', interrupted: true, duplex: true });
    expect(results.note()).toContain('\n1. "It failed."\nThey heard');
  });

  it('sends the note again when a reply that had it is cut off', () => {
    const now = Date.now();
    const results = new _UnheardResults();
    results.add([failed(now - 10_000)]);
    const note = results.onReplyEnded({
      generatedAt: now - 5_000,
      text: 'The',
      interrupted: true,
      duplex: false,
    });
    expect(note).toBeDefined();

    expect(
      results.onReplyEnded({
        generatedAt: now - 3_000,
        text: '',
        interrupted: true,
        duplex: false,
      }),
    ).toBeUndefined();
    expect(
      results.onReplyEnded({
        generatedAt: Date.now() + 1_000,
        text: '',
        interrupted: true,
        duplex: false,
      }),
    ).toBe(note);
  });
});
