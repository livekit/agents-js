// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { inference, initializeLogger, llm, voice } from '@livekit/agents';
import { AudioFrame, type Room } from '@livekit/rtc-node';
import {
  AvatarSDKError,
  AvatarSDKErrorCode,
  newPrismSession,
  newSpectrumSession,
  prewarm as prewarmSdk,
} from '@spatius/server-sdk';
import { TokenVerifier } from 'livekit-server-sdk';
import { EventEmitter, once } from 'node:events';
import { ReadableStream, TransformStream } from 'node:stream/web';
import { setImmediate } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AvatarSession, type AvatarSessionOptions, prewarm } from './avatar.js';

const sdk = vi.hoisted(() => ({
  init: vi.fn(),
  start: vi.fn(),
  close: vi.fn(),
  interrupt: vi.fn().mockResolvedValue('id'),
  sendAudio: vi.fn().mockResolvedValue('id'),
  userSpeakStart: vi.fn().mockResolvedValue('id'),
  userSpeakEnd: vi.fn().mockResolvedValue('id'),
  beginReply: vi.fn().mockResolvedValue('id'),
  getAvatarDetail: () => ({
    availableEmotions: ['Neutral', 'Warm Welcome'],
    defaultEmotion: 'Neutral',
  }),
}));
vi.mock(import('@spatius/server-sdk'), async (importOriginal) => {
  const actual = await importOriginal();
  // Let the published SDK validate both transports without opening a connection.
  return {
    ...actual,
    newPrismSession: vi.fn((config) => Object.assign(actual.newPrismSession(config), sdk)),
    newSpectrumSession: vi.fn((config) => Object.assign(actual.newSpectrumSession(config), sdk)),
    prewarm: vi.fn(),
  };
});

initializeLogger({ pretty: false, level: 'silent' });
beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  sdk.sendAudio.mockReset().mockResolvedValue('id');
});
const frame = new AudioFrame(new Int16Array([100, 256, 2, -1]).subarray(1, 3), 24000, 1, 2);

async function setup(
  options: AvatarSessionOptions = { model: 'spectrum' },
  agent = new voice.AgentSession({ turnHandling: { turnDetection: 'manual' } }),
) {
  const avatar = new AvatarSession({ ...options, apiKey: 'key', appId: 'app', avatarId: 'avatar' });
  const handlers = new Map<
    string,
    (data: { callerIdentity: string; payload: string }) => Promise<string>
  >();
  const room = Object.assign(new EventEmitter(), {
    name: 'room',
    localParticipant: {
      identity: 'source',
      registerRpcMethod: handlers.set.bind(handlers),
      unregisterRpcMethod: handlers.delete.bind(handlers),
    },
  });
  await avatar.start(agent, room as unknown as Room, {
    livekitUrl: 'wss://example.invalid',
    livekitApiKey: 'key',
    livekitApiSecret: 'secret',
  });
  const output = agent.output.audio!;
  const finish = handlers.get('lk.playback_finished')!;
  const acknowledge = (interrupted = false) =>
    finish({
      callerIdentity: avatar.avatarIdentity,
      payload: JSON.stringify({ playback_position: 0.75, interrupted }),
    });
  const speak = (active: boolean) =>
    agent.emit(
      voice.AgentSessionEventTypes.UserStateChanged,
      voice.createUserStateChangedEvent(
        active ? 'listening' : 'speaking',
        active ? 'speaking' : 'listening',
      ),
    );
  return { agent, avatar, handlers, output, finish, acknowledge, speak };
}

it.each(['init', 'start'] as const)(
  'preserves SDK errors from %s after cleanup',
  async (method) => {
    const error = new AvatarSDKError(
      AvatarSDKErrorCode.avatarVersionMismatch,
      'Please select a Spectrum avatar.',
      { serverCode: method === 'init' ? 'AVATAR_VERSION_MISMATCH' : '4012' },
    );
    sdk[method].mockRejectedValueOnce(error);
    await expect(setup()).rejects.toBe(error);
    expect(sdk.close).toHaveBeenCalledTimes(1);
  },
);

it.each([undefined, 'spectrum'] as const)(
  'routes %s audio and waits for remote playout',
  async (model) => {
    const { avatar, output, handlers, finish } = await setup({ model });
    try {
      let token: string;
      if (model === 'spectrum') {
        const transport = vi.mocked(newSpectrumSession).mock.calls[0]![0].transport;
        if (transport.type !== 'livekit') throw new Error('expected LiveKit transport');
        token = transport.token;
        expect(newSpectrumSession).toHaveBeenCalledWith(
          expect.objectContaining({
            transport: expect.objectContaining({
              type: 'livekit',
              agentIdentity: 'source',
              token: expect.any(String),
            }),
          }),
        );
      } else {
        token = vi.mocked(newPrismSession).mock.calls[0]![0].livekitEgress!.apiToken!;
        expect(avatar.availableEmotions).toEqual([]);
        expect(() => avatar.expressionTool()).toThrow('Spectrum');
        expect(newPrismSession).toHaveBeenCalledWith(
          expect.objectContaining({
            livekitEgress: expect.objectContaining({
              roomName: 'room',
              publisherId: avatar.avatarIdentity,
              extraAttributes: expect.objectContaining({ livekit_agent_identity: 'source' }),
            }),
          }),
        );
      }
      const claims = await new TokenVerifier('key', 'secret').verify(token);
      expect(claims).toMatchObject({
        sub: avatar.avatarIdentity,
        kind: 'agent',
        attributes: { 'lk.publish_on_behalf': 'source' },
        video: { room: 'room', roomJoin: true, canSubscribe: false, canPublishData: true },
      });
      await output.captureFrame(frame);
      output.flush();
      await setImmediate();
      expect(sdk.sendAudio.mock.calls.slice(-2)).toEqual([
        [new Uint8Array([0, 1, 2, 0]), false],
        [new Uint8Array(), true],
      ]);
      const payload = JSON.stringify({ playback_position: 0.75, interrupted: false });
      expect(await finish({ callerIdentity: 'other', payload })).toBe('reject');
      expect(await finish({ callerIdentity: avatar.avatarIdentity, payload: '{}' })).toBe('reject');
      expect(output.pendingPlayoutSegments).toBe(1);
      const playout = output.waitForPlayout();
      expect(await finish({ callerIdentity: avatar.avatarIdentity, payload })).toBe('ok');
      await expect(playout).resolves.toMatchObject({ playbackPosition: 0.75, interrupted: false });
      await output.captureFrame(frame);
      const lastPlayout = output.waitForPlayout();
      await avatar.aclose();
      await expect(lastPlayout).resolves.toMatchObject({ interrupted: true });
      expect(handlers.size).toBe(0);
    } finally {
      vi.useRealTimers();
      await avatar.aclose();
    }
  },
);

it('warms the selected model without requiring an avatar ID', async () => {
  vi.stubEnv('SPATIUS_APP_ID', 'app');
  vi.stubEnv('SPATIUS_API_KEY', 'key');
  await prewarm();
  expect(prewarmSdk).toHaveBeenCalledWith(
    expect.objectContaining({ model: 'prism', prefetchSessionToken: true }),
  );
  await prewarm({ model: 'spectrum', prefetchSessionToken: false });
  expect(prewarmSdk).toHaveBeenLastCalledWith(
    expect.objectContaining({ model: 'spectrum', prefetchSessionToken: false }),
  );
});

it.each([
  [22050, {}, 24000],
  [22050, { model: 'spectrum' }, 24000],
  [48000, {}, 48000],
  [22050, { audioFormat: 'pcm_s16le' }, 22050],
  [22050, { sampleRate: 16000 }, 16000],
] as const)(
  'matches output and encoder rates for %i Hz TTS with %o',
  async (sampleRate, options, expected) => {
    const tts = new inference.TTS({
      model: 'cartesia/sonic-3',
      sampleRate,
      apiKey: 'key',
      apiSecret: 'secret',
    });
    const { avatar, output } = await setup(options, new voice.AgentSession({ tts }));
    try {
      const create = 'model' in options ? newSpectrumSession : newPrismSession;
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ sampleRate: expected }));
      expect(output.sampleRate).toBe(expected);
    } finally {
      await avatar.aclose();
    }
  },
);

it('rejects an explicitly unsupported Opus rate', async () => {
  await expect(setup({ sampleRate: 22050 })).rejects.toThrow(/Opus sampleRate/);
});

it('passes PCM without enabling the Opus encoder', async () => {
  vi.stubEnv('SPATIUS_AUDIO_FORMAT', 'pcm_s16le');
  const { avatar } = await setup({ model: 'spectrum', sampleRate: 16000, idleTimeoutInS: 17 });
  expect(vi.mocked(newSpectrumSession).mock.calls[0]![0]).toMatchObject({
    sampleRate: 16000,
    audioFormat: 'pcm_s16le',
    oggOpusEncoder: undefined,
    transport: { idleTimeout: 17 },
  });
  await avatar.aclose();
});

it.each(['backchannel', 'interruption', 'still speaking', 'greeting'])(
  'handles %s during Spectrum playback',
  async (overlap) => {
    const { avatar, output, speak, acknowledge } = await setup();
    try {
      speak(true);
      if (overlap !== 'greeting') speak(false);
      await output.captureFrame(frame);
      expect(sdk.userSpeakStart).toHaveBeenCalledBefore(sdk.userSpeakEnd);
      expect(sdk.userSpeakEnd).toHaveBeenCalledBefore(sdk.sendAudio);
      output.flush();
      if (overlap !== 'greeting') speak(true);
      if (overlap === 'backchannel' || overlap === 'interruption') speak(false);
      if (overlap === 'interruption') output.clearBuffer();
      await setImmediate();
      expect(sdk.userSpeakStart).toHaveBeenCalledTimes(1);
      expect(sdk.interrupt).toHaveBeenCalledTimes(overlap === 'interruption' ? 1 : 0);
      sdk.sendAudio.mockClear();
      const next = overlap === 'interruption' ? output.captureFrame(frame) : undefined;
      await setImmediate();
      expect(sdk.sendAudio).not.toHaveBeenCalled();
      await acknowledge(overlap === 'interruption');
      if (overlap === 'still speaking' || overlap === 'greeting') speak(false);
      await (next ?? output.captureFrame(frame));
      const turns = overlap === 'backchannel' ? 1 : 2;
      expect(sdk.userSpeakStart).toHaveBeenCalledTimes(turns);
      expect(sdk.userSpeakEnd).toHaveBeenCalledTimes(turns);
      expect(sdk.userSpeakEnd.mock.invocationCallOrder.at(-1)).toBeLessThan(
        sdk.sendAudio.mock.invocationCallOrder[0]!,
      );
    } finally {
      await avatar.aclose();
    }
  },
);

it('discards a cleared frame before sending without waiting for an impossible RPC', async () => {
  const { avatar, output } = await setup();
  const pending = output.captureFrame(frame);
  output.clearBuffer();
  await pending;
  await expect(output.waitForPlayout()).resolves.toMatchObject({ interrupted: true });
  expect(sdk.sendAudio).not.toHaveBeenCalled();
  expect(sdk.interrupt).not.toHaveBeenCalled();
  await avatar.aclose();
});

it.each(['prism', 'spectrum'] as const)(
  'handles a missing %s interrupt acknowledgement',
  async (model) => {
    const { avatar, agent, output } = await setup({ model });
    await agent.start({ agent: new voice.Agent({ instructions: 'Test' }) });
    try {
      const closed = once(agent, voice.AgentSessionEventTypes.Close);
      await output.captureFrame(frame);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      output.clearBuffer();
      await vi.advanceTimersByTimeAsync(1999);
      expect(output.pendingPlayoutSegments).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      vi.useRealTimers();
      await expect(output.waitForPlayout()).resolves.toMatchObject({ interrupted: true });
      if (model === 'spectrum') {
        await closed;
        expect(() => agent.say('next')).toThrow(/not running|closing/);
      } else {
        await output.captureFrame(frame);
        expect(sdk.sendAudio).toHaveBeenCalledTimes(2);
      }
    } finally {
      vi.useRealTimers();
      await avatar.aclose();
      await agent.close();
    }
  },
);

it.each(['userSpeakStart', 'beginReply', 'sendAudio'] as const)(
  'stops the agent when %s fails',
  async (method) => {
    const { avatar, agent, speak, handlers } = await setup();
    await agent.start({ agent: new voice.Agent({ instructions: 'Test' }) });
    try {
      const closed = once(agent, voice.AgentSessionEventTypes.Close);
      sdk[method].mockRejectedValueOnce(new Error('Connection lost'));
      if (method === 'userSpeakStart') speak(true);
      else {
        const speech = agent.say('Hello', { audio: ReadableStream.from([frame]) });
        avatar.setReplyExpression('Neutral', speech);
      }
      await closed;
      expect(sdk[method]).toHaveBeenCalledTimes(1);
      expect(avatar.availableEmotions).toEqual([]);
      expect(handlers.size).toBe(0);
      expect(() => agent.say('Next')).toThrow(/not running|closing/);
    } finally {
      await avatar.aclose();
      await agent.close();
    }
  },
);

it('rejects changes after the first frame of a scripted reply', async () => {
  const { avatar, agent, acknowledge } = await setup();
  await agent.start({ agent: new voice.Agent({ instructions: 'Test' }) });
  try {
    const stream = new TransformStream<AudioFrame, AudioFrame>();
    const writer = stream.writable.getWriter();
    const speech = agent.say('Hello', { audio: stream.readable });
    expect(() => avatar.setReplyExpression('unknown', speech)).toThrow(/Choose an emotion/);
    avatar.setReplyExpression('Warm Welcome', speech);
    await writer.write(frame);
    await vi.waitFor(() => expect(sdk.sendAudio).toHaveBeenCalled());
    expect(sdk.beginReply).toHaveBeenCalledWith({ expressions: ['Warm Welcome'] });
    expect(() => avatar.setReplyExpression('Neutral', speech)).toThrow(/already started/);
    await writer.close();
    await vi.waitFor(() => expect(sdk.sendAudio).toHaveBeenLastCalledWith(new Uint8Array(), true));
    await acknowledge();
    await speech.waitForPlayout();
    expect(() => avatar.setReplyExpression('Neutral', speech)).toThrow(/already ended/);
  } finally {
    await avatar.aclose();
    await agent.close();
  }
});

it('applies the expression tool only to the handle that called it', async () => {
  const lookup = llm.tool({
    name: 'lookup',
    description: 'Check booking.',
    execute: async () => 'confirmed',
  });
  const model = new voice.testing.FakeLLM([
    {
      input: 'Hello',
      content: 'Let me check.',
      toolCalls: [{ name: 'lookup', args: {} }],
    },
    {
      input: JSON.stringify('confirmed'),
      toolCalls: [{ name: 'set_reply_expression', args: { emotion: 'Warm Welcome' } }],
    },
    {
      input: JSON.stringify(
        'Selected Warm Welcome for this reply. Continue with the spoken answer.',
      ),
      content: 'Welcome!',
    },
  ]);
  const session = new voice.AgentSession({ llm: model, turnHandling: { turnDetection: 'manual' } });
  const { avatar, acknowledge } = await setup({ model: 'spectrum' }, session);
  const tool = avatar.expressionTool();
  expect(tool.parameters).toMatchObject({
    properties: { emotion: { enum: ['Neutral', 'Warm Welcome'] } },
  });
  class Concierge extends voice.Agent {
    override async ttsNode(text: AsyncIterable<string>) {
      let reply = '';
      for await (const chunk of text) reply += chunk;
      return ReadableStream.from(reply ? [frame] : []);
    }
  }
  sdk.sendAudio.mockImplementation(async (_, end) => {
    if (end) await acknowledge();
    return 'id';
  });
  await session.start({
    agent: new Concierge({ instructions: 'Greet guests.', tools: [lookup, tool] }),
  });
  try {
    await session.generateReply({ userInput: 'Hello' }).waitForPlayout();
    expect(sdk.beginReply).toHaveBeenCalledWith({ expressions: ['Warm Welcome'] });
    expect(sdk.sendAudio.mock.calls.map(([, end]) => end)).toEqual([false, true, false, true]);
    const begin = sdk.beginReply.mock.invocationCallOrder[0]!;
    expect(begin).toBeGreaterThan(sdk.sendAudio.mock.invocationCallOrder[1]!);
    expect(begin).toBeLessThan(sdk.sendAudio.mock.invocationCallOrder[2]!);
    const cancelled = session.say('Cancelled', { audio: ReadableStream.from([frame]) });
    avatar.setReplyExpression('Neutral', cancelled);
    cancelled.interrupt();
    await session.say('Next', { audio: ReadableStream.from([frame]) }).waitForPlayout();
    expect(sdk.beginReply).toHaveBeenCalledTimes(1);
  } finally {
    await avatar.aclose();
    await session.close();
  }
});
