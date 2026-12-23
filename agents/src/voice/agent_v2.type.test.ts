// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { ChatContext } from '../llm/index.js';
import { FlushSentinel } from '../types.js';
import { Agent } from './agent.js';

describe('Agent.create llmNode hook', () => {
  it('can yield FlushSentinel', async () => {
    const agent = Agent.create({
      instructions: 'test',
      async *llmNode() {
        yield 'first part.';
        yield FlushSentinel;
        yield 'second part.';
      },
    });

    const result = await agent.llmNode(new ChatContext(), agent.toolCtx, {});
    const chunks: unknown[] = [];
    for await (const chunk of result!) chunks.push(chunk);

    expect(chunks).toEqual(['first part.', FlushSentinel, 'second part.']);
  });
});
