// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { llm } from '@livekit/agents';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RealtimeModel, type RealtimeSession } from './realtime_model.js';

type SentConfig = {
  model?: string;
  system_prompt?: string;
  tools?: Array<{ tool_schema?: { name?: string } }>;
};

const sentConfigs = vi.hoisted(() => [] as unknown[]);
const sentResets = vi.hoisted(() => [] as unknown[]);

vi.mock('phonic', () => ({
  PhonicClient: class {
    conversations = {
      connect: async () => ({
        on: () => {},
        waitForOpen: async () => {},
        sendConfig: (config: unknown) => sentConfigs.push(config),
        sendReset: (reset: { config: unknown }) => sentResets.push(reset.config),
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

describe('Phonic model option', () => {
  let session: RealtimeSession | undefined;

  afterEach(async () => {
    await session?.close();
    session = undefined;
    sentConfigs.length = 0;
    sentResets.length = 0;
  });

  it.each([
    [{}, undefined],
    [{ model: 'phonic-1' }, 'phonic-1'],
    [{ phonicModel: 'phonic_v0_5' as const }, 'phonic-0.5'],
    [{ phonicModel: 'phonic_v1' as const }, 'phonic-1'],
    [{ phonicModel: 'phonic_v1_1' as const }, 'phonic-1.1'],
    [{ model: 'phonic_v1' }, 'phonic-1'],
    [{ model: 'phonic-latest' }, 'phonic-latest'],
    [{ model: 'some-future-model' }, 'some-future-model'],
    [{ model: 'phonic-1.1', phonicModel: 'phonic_v1' as const }, 'phonic-1.1'],
    [{ model: 'merritt', phonicModel: 'phonic_v1' as const }, 'phonic-1'],
  ])('sends %j as model %s', async (options, expected) => {
    const model = new RealtimeModel({ apiKey: 'test-key', ...options });
    session = model.session({ instructions: 'be brief' });

    await vi.waitFor(() => expect(sentConfigs).toHaveLength(1));
    expect((sentConfigs[0] as SentConfig).model).toBe(expected);
    expect(sentConfigs[0]).not.toHaveProperty('phonic_model');
    expect(model.model).toBe(expected ?? 'merritt');
  });

  it.each([{ model: 'phonic-1.1' }, { phonicModel: 'phonic_v1_1' as const }])(
    'sends an update with %j as model in the reset',
    async (update) => {
      const model = new RealtimeModel({ apiKey: 'test-key', model: 'phonic-1' });
      session = model.session({ instructions: 'be brief' });
      await vi.waitFor(() => expect(sentConfigs).toHaveLength(1));
      (session as unknown as { readyToStart: { resolve: () => void } }).readyToStart.resolve();

      model.updateOptions(update);
      await vi.waitFor(() => expect(sentResets).toHaveLength(1));
      expect((sentResets[0] as SentConfig).model).toBe('phonic-1.1');
      expect(sentResets[0]).not.toHaveProperty('phonic_model');
    },
  );

  it.each([{}, { model: undefined }, { phonicModel: undefined }])(
    'keeps the model in a reset for another option with %j',
    async (unset) => {
      const model = new RealtimeModel({ apiKey: 'test-key', model: 'phonic-1' });
      session = model.session({ instructions: 'be brief' });
      await vi.waitFor(() => expect(sentConfigs).toHaveLength(1));
      (session as unknown as { readyToStart: { resolve: () => void } }).readyToStart.resolve();

      model.updateOptions({ voice: 'grant', ...unset });
      await vi.waitFor(() => expect(sentResets).toHaveLength(1));
      expect((sentResets[0] as SentConfig).model).toBe('phonic-1');
      expect(model.model).toBe('phonic-1');
    },
  );
});
