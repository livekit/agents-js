// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { ChatContext, ChatMessage, FunctionCall, FunctionCallOutput } from '../chat_context.js';
import { groupToolCalls } from './utils.js';

describe('groupToolCalls', () => {
  describe('when different turns reuse a call ID', () => {
    const callId = 'fake_call_0';
    const paris = new FunctionCall({ callId, name: 'weather', args: '{"city":"Paris"}' });
    const sunny = new FunctionCallOutput({ callId, output: 'sunny', isError: false });
    const user = ChatMessage.create({ role: 'user', content: 'And in London?' });
    const london = new FunctionCall({ callId, name: 'weather', args: '{"city":"London"}' });
    const rainy = new FunctionCallOutput({ callId, output: 'rainy', isError: false });

    it.each([
      { order: 'both calls first in their turn', items: [paris, sunny, user, london, rainy] },
      { order: 'first output early', items: [sunny, paris, user, london, rainy] },
      { order: 'second output early', items: [paris, sunny, user, rainy, london] },
      { order: 'both outputs early', items: [sunny, paris, user, rainy, london] },
      { order: 'two pending outputs', items: [sunny, rainy, paris, user, london] },
      { order: 'first output late', items: [paris, user, london, rainy, sunny] },
    ])('pairs each output with its own call ($order)', ({ items }) => {
      const groups = groupToolCalls(new ChatContext(items));
      expect(groups.map((group) => group.flatten())).toEqual([
        [paris, sunny],
        [user],
        [london, rainy],
      ]);
    });

    it('matches the latest unanswered call when the earlier output is missing', () => {
      const groups = groupToolCalls(new ChatContext([paris, user, london, rainy]));
      expect(groups.flatMap((group) => group.flatten())).toEqual([user, london, rainy]);
    });
  });

  it('preserves output order when a parallel call arrives after its result', () => {
    const first = new FunctionCall({ callId: 'a', name: 'weather', args: '{}', groupId: 'turn' });
    const second = new FunctionCall({ callId: 'b', name: 'time', args: '{}', groupId: 'turn' });
    const weather = new FunctionCallOutput({ callId: 'a', output: 'sunny', isError: false });
    const time = new FunctionCallOutput({ callId: 'b', output: 'noon', isError: false });
    const groups = groupToolCalls(new ChatContext([first, time, weather, second]));
    expect(groups.map((group) => group.flatten())).toEqual([[first, second, time, weather]]);
  });

  it('preserves insertion order for non-assistant message groups', () => {
    const chatCtx = new ChatContext([
      ChatMessage.create({
        id: '10',
        role: 'user',
        content: 'first',
      }),
      ChatMessage.create({
        id: '2',
        role: 'system',
        content: 'second',
      }),
    ]);

    const groups = groupToolCalls(chatCtx);
    const itemIds = groups.map((group) => group.flatten()[0]!.id);

    expect(itemIds).toEqual(['10', '2']);
  });
});
