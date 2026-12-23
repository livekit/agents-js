// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { llm } from '@livekit/agents';
import { AudioFrame } from '@livekit/rtc-node';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeMuLaw, encodeMuLaw } from './mulaw.js';
import { RealtimeModel, type RealtimeSession } from './realtime_model.js';

type SentConfig = { system_prompt?: string; tools?: Array<{ tool_schema?: { name?: string } }> };

const sentConfigs = vi.hoisted(() => [] as unknown[]);
const sentAudio = vi.hoisted(() => [] as Array<{ audio: string }>);
const handlers = vi.hoisted(() => new Map<string, (event: unknown) => void>());

vi.mock('phonic', () => ({
  PhonicClient: class {
    conversations = {
      connect: async () => ({
        on: (event: string, handler: (event: unknown) => void) => handlers.set(event, handler),
        waitForOpen: async () => {},
        sendConfig: (config: unknown) => sentConfigs.push(config),
        sendAudioChunk: (payload: { audio: string }) => sentAudio.push(payload),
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

describe('Phonic audio formats', () => {
  const tone = (sampleRate: number) =>
    Int16Array.from({ length: sampleRate }, (_, i) =>
      Math.round(10000 * Math.sin((2 * Math.PI * 440 * i) / sampleRate)),
    );

  afterEach(() => {
    sentConfigs.length = 0;
    sentAudio.length = 0;
    handlers.clear();
  });

  it.each([
    { options: {}, input: ['pcm_24000', 960], output: ['pcm_24000', 24000] },
    {
      options: { inputFormat: 'pcm_16000', outputFormat: 'mulaw_8000' },
      input: ['pcm_16000', 640],
      output: ['mulaw_8000', 8000],
    },
    {
      options: { inputFormat: 'mulaw_8000', outputFormat: 'pcm_44100' },
      input: ['mulaw_8000', 160],
      output: ['pcm_44100', 44100],
    },
  ] as const)('converts audio for $options', async ({ options, input, output }) => {
    const [inputFormat, inputChunkBytes] = input;
    const [outputFormat, outputSampleRate] = output;
    const session = new RealtimeModel({ apiKey: 'test-key', ...options }).session({
      instructions: 'be brief',
    });
    try {
      await vi.waitFor(() => expect(sentConfigs).toHaveLength(1));
      expect(sentConfigs[0]).toMatchObject({
        input_format: inputFormat,
        output_format: outputFormat,
      });

      session.pushAudio(new AudioFrame(tone(48000), 48000, 1, 48000));
      const chunks = sentAudio.map(({ audio }) => Buffer.from(audio, 'base64'));
      expect(new Set(chunks.map((chunk) => chunk.length))).toEqual(new Set([inputChunkBytes]));
      // 1s of audio in 20ms chunks, less what the resampler still holds
      expect(chunks.length).toBeGreaterThanOrEqual(45);
      expect(chunks.length).toBeLessThanOrEqual(50);

      const generation = new Promise<llm.GenerationCreatedEvent>((resolve) =>
        session.once('generation_created', resolve),
      );
      const pcm = tone(outputSampleRate);
      const audio = outputFormat === 'mulaw_8000' ? encodeMuLaw(pcm) : Buffer.from(pcm.buffer);
      handlers.get('message')!({
        type: 'audio_chunk',
        text: 'hello',
        audio: audio.toString('base64'),
      });
      const { value: message } = await (await generation).messageStream.getReader().read();
      const { value: frame } = await message!.audioStream.getReader().read();
      const { value: text } = await message!.textStream.getReader().read();
      expect(frame!.sampleRate).toBe(outputSampleRate);
      expect(frame!.samplesPerChannel).toBe(outputSampleRate);
      expect(text).toMatchObject({ startTime: 0, endTime: 1 });
    } finally {
      await session.close();
    }
  });

  it('encodes and decodes G.711 mu-law', () => {
    const samples = Int16Array.of(0, 1000, -1000, 32767, -32768, -3, -4, -5);
    const encoded = [0xff, 0xce, 0x4e, 0x80, 0x00, 0x7f, 0x7f, 0x7e];
    expect([...encodeMuLaw(samples)]).toEqual(encoded);

    const decoded = decodeMuLaw(Uint8Array.from(encoded));
    expect(encoded.map((_, i) => decoded.readInt16LE(i * 2))).toEqual([
      0, 988, -988, 32124, -32124, 0, 0, -8,
    ]);
  });
});
