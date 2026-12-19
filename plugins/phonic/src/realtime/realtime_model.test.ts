// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { llm } from '@livekit/agents';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RealtimeModel, type RealtimeSession } from './realtime_model.js';

type SentConfig = { system_prompt?: string; tools?: Array<{ tool_schema?: { name?: string } }> };

const sentConfigs = vi.hoisted(() => [] as unknown[]);

vi.mock('phonic', () => ({
  PhonicClient: class {
    conversations = {
      connect: async () => ({
        on: () => {},
        waitForOpen: async () => {},
        sendConfig: (config: unknown) => sentConfigs.push(config),
        close: () => {},
      }),
    };
  },
}));

const lookup = llm.tool({
  name: 'lookup',
  description: 'look something up',
  execute: async () => 'ok',
});

describe('Phonic initial session options', () => {
  let session: RealtimeSession | undefined;

  afterEach(async () => {
    await session?.close();
    session = undefined;
    sentConfigs.length = 0;
  });

  it('sends the config from the seeded options', async () => {
    const chatCtx = llm.ChatContext.empty();
    chatCtx.addMessage({ role: 'user', content: 'hi there' });
    session = new RealtimeModel({ apiKey: 'test-key' }).session({
      instructions: 'be brief',
      chatCtx,
      tools: new llm.ToolContext([lookup]),
    });

    await vi.waitFor(() => expect(sentConfigs).toHaveLength(1));
    const config = sentConfigs[0] as SentConfig;
    expect(config.system_prompt).toContain('be brief');
    expect(config.system_prompt).toContain('hi there');
    expect(JSON.stringify(config.tools)).toContain('lookup');
  });

  it('does not wait for tools the seeded options leave out', async () => {
    session = new RealtimeModel({ apiKey: 'test-key' }).session({ instructions: 'be brief' });

    await vi.waitFor(() => expect(sentConfigs).toHaveLength(1));
    expect((sentConfigs[0] as SentConfig).system_prompt).toBe('be brief');
  });

  it.each(['empty', 'whitespace-only'])(
    'replaces staged history when the new chat context is %s',
    async (replacement) => {
      const oldContext = llm.ChatContext.empty();
      oldContext.addMessage({ role: 'user', content: 'superseded conversation' });
      const newContext = llm.ChatContext.empty();
      if (replacement === 'whitespace-only') {
        newContext.addMessage({ role: 'user', content: ' ' });
      }

      session = new RealtimeModel({ apiKey: 'test-key' }).session({ chatCtx: oldContext });
      await session.updateChatCtx(newContext);
      await session.updateInstructions('be brief');
      await vi.waitFor(() => expect(sentConfigs).toHaveLength(1));

      expect.soft((sentConfigs[0] as SentConfig).system_prompt).toBe('be brief');
      expect(session.chatCtx.items).toEqual(newContext.items);
    },
  );

  it('waits for instructions that the options leave out', async () => {
    session = new RealtimeModel({ apiKey: 'test-key' }).session({
      tools: new llm.ToolContext([lookup]),
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sentConfigs).toHaveLength(0);

    await session.updateInstructions('be brief');
    await vi.waitFor(() => expect(sentConfigs).toHaveLength(1));
    expect(JSON.stringify((sentConfigs[0] as SentConfig).tools)).toContain('lookup');
  });

  it('keeps instructions per session', async () => {
    const model = new RealtimeModel({ apiKey: 'test-key' });
    const first = model.session({ instructions: 'first' });
    const second = model.session({ instructions: 'second' });
    // a session without instructions must not take another session's
    const third = model.session({ tools: new llm.ToolContext([lookup]) });
    try {
      await vi.waitFor(() => expect(sentConfigs).toHaveLength(2));
      await new Promise((resolve) => setTimeout(resolve, 20));
      const prompts = (sentConfigs as SentConfig[]).map((config) => config.system_prompt).sort();
      expect(prompts).toEqual(['first', 'second']);
      expect(model._options.instructions).toBeUndefined();
    } finally {
      await Promise.all([first.close(), second.close(), third.close()]);
    }
  });

  it('waits for the framework to configure a session created without options', async () => {
    session = new RealtimeModel({ apiKey: 'test-key' }).session();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sentConfigs).toHaveLength(0);

    await session._updateSession('be brief', llm.ChatContext.empty(), llm.ToolContext.empty());
    await vi.waitFor(() => expect(sentConfigs).toHaveLength(1));
  });
});
