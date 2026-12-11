// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { voice } from '@livekit/agents';
import { AudioFrame, Room, VideoBufferType, VideoFrame } from '@livekit/rtc-node';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AvatarSession, _AvatarPlayoutOutput } from './avatar.js';
import { markAvatarFrame } from './avatar_stream.js';
import { RealtimeModel } from './realtime_api.js';

type AvatarInternals = {
  frames: { values: Array<{ frame: AudioFrame | VideoFrame; idle: boolean }> };
  idleFrames: VideoFrame[];
  modelStopped: boolean;
  localAudio: number[];
  streamsStarted: number;
};

class Output extends voice.AudioOutput {
  override clearBuffer(): void {}
}

class Wrapper extends voice.AudioOutput {
  constructor(next: voice.AudioOutput) {
    super(next.sampleRate, next);
  }

  override async captureFrame(frame: AudioFrame): Promise<void> {
    await super.captureFrame(frame);
    await this.nextInChain!.captureFrame(frame);
  }

  override flush(): void {
    super.flush();
    this.nextInChain!.flush();
  }

  override clearBuffer(): void {
    this.nextInChain!.clearBuffer();
  }
}

function agentSession() {
  return new voice.AgentSession({ vad: null, turnHandling: { turnDetection: null } });
}

function audio(peak: number, sampleRate = 24000, channels = 1): AudioFrame {
  const samples = new Int16Array(480 * channels);
  samples.fill(peak);
  return new AudioFrame(samples, sampleRate, channels, 480);
}

function video(value: number): VideoFrame {
  return new VideoFrame(new Uint8Array(6).fill(value), 2, 2, VideoBufferType.I420);
}

function avatar() {
  const model = new RealtimeModel({
    model: 'gemini-3.8-live',
    apiKey: 'fake-key',
    avatarConfig: { avatarName: 'Kira' },
  });
  const session = new AvatarSession(model);
  return { model, session, internals: session as unknown as AvatarInternals };
}

function queuedAudio(internals: AvatarInternals): AudioFrame {
  return internals.frames.values.at(-1)!.frame as AudioFrame;
}

describe('Gemini Live Avatar playout', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('silences an interrupted reply until the next reply', async () => {
    const { session, internals } = avatar();
    const output = new _AvatarPlayoutOutput(session);
    const speech = audio(8000);
    markAvatarFrame(speech);
    await output.captureFrame(speech);
    output.clearBuffer();
    session._pushFrame(speech);
    expect([...queuedAudio(internals).data]).toEqual([...new Int16Array(480)]);

    await output.captureFrame(speech);
    session._pushFrame(speech);
    expect(queuedAudio(internals).data[0]).toBe(8000);
  });

  it('finishes a playing reply when the avatar closes', async () => {
    vi.useFakeTimers();
    const { session } = avatar();
    const output = new _AvatarPlayoutOutput(session);
    const frame = audio(8000);
    markAvatarFrame(frame);
    await output.captureFrame(frame);
    output.flush();
    const finished = output.waitForPlayout();
    await vi.runAllTimersAsync();
    expect((await finished).interrupted).toBe(false);
  });

  it('is silent while session audio output is disabled', () => {
    const { session, internals } = avatar();
    const output = new _AvatarPlayoutOutput(session);
    output.onDetached();
    session._pushFrame(audio(8000));
    expect(queuedAudio(internals).data[0]).toBe(0);
    output.onAttached();
    session._pushFrame(audio(8000));
    expect(queuedAudio(internals).data[0]).toBe(8000);
  });

  it('loops listening frames instead of speech while silenced', () => {
    const { session, internals } = avatar();
    for (let i = 1; i <= 10; i++) {
      session._pushFrame(audio(0));
      session._pushFrame(video(i));
    }
    internals.frames.values.length = 0;
    session._setAudioMuted(true);
    session._pushFrame(audio(8000));
    session._pushFrame(video(200));
    expect((internals.frames.values.at(-1)!.frame as VideoFrame).data[0]).not.toBe(200);
  });

  it('publishes scripted speech with avatar audio without duplicating model audio', async () => {
    const { session, internals } = avatar();
    const output = new _AvatarPlayoutOutput(session);
    await output.captureFrame(audio(1000));
    expect(internals.localAudio.length).toBe(480);
    const modelAudio = audio(2000);
    markAvatarFrame(modelAudio);
    await output.captureFrame(modelAudio);
    expect(internals.localAudio.length).toBe(480);
  });

  it.each(['clearBuffer', 'onDetached'] as const)(
    'drops queued speech when playout is cut with %s',
    async (method) => {
      const { session, internals } = avatar();
      const output = new _AvatarPlayoutOutput(session);
      await output.captureFrame(audio(1000));
      output[method]();
      expect(internals.localAudio).toHaveLength(0);
    },
  );

  it('keeps scripted speech silent while session audio is off', async () => {
    const { session, internals } = avatar();
    const output = new _AvatarPlayoutOutput(session);
    output.onDetached();
    await output.captureFrame(audio(1000));
    expect(internals.localAudio).toHaveLength(0);
    output.onAttached();
    await output.captureFrame(audio(1000));
    expect(internals.localAudio).toHaveLength(480);
  });

  it('does not let scripted speech unmute an interrupted reply', async () => {
    const { session, internals } = avatar();
    const output = new _AvatarPlayoutOutput(session);
    const modelAudio = audio(8000);
    markAvatarFrame(modelAudio);
    await output.captureFrame(modelAudio);
    output.clearBuffer();
    await output.captureFrame(audio(1000));
    session._pushFrame(modelAudio);
    expect(queuedAudio(internals).data[0]).toBe(0);
  });

  it('does not queue speech after a handoff to another model', async () => {
    const { session, internals } = avatar();
    const output = new _AvatarPlayoutOutput(session);
    session._onModelSessionsClosed();
    await output.captureFrame(audio(1000));
    expect(internals.localAudio).toHaveLength(0);
    session._onModelSessionOpened();
    await output.captureFrame(audio(1000));
    expect(internals.localAudio).toHaveLength(480);
  });

  it('restores the previous audio output when the avatar closes', async () => {
    const { session } = avatar();
    const agent = agentSession();
    const previous = new Output();
    const wrapper = new Wrapper(previous);
    agent.output.audio = wrapper;
    await wrapper.captureFrame(audio(1000));
    expect(wrapper.pendingPlayoutSegments).toBe(1);
    await session.start(agent, new Room());
    expect(agent.output.audio).toBe(wrapper);
    expect(wrapper.nextInChain).not.toBe(previous);
    expect(wrapper.pendingPlayoutSegments).toBe(0);
    await session.aclose();
    expect(agent.output.audio).toBe(wrapper);
    expect(wrapper.nextInChain).toBe(previous);
  });

  it('leaves no audio output when there was no previous one', async () => {
    const { session } = avatar();
    const agent = agentSession();
    await session.start(agent, new Room());
    session._pushFrame(video(1));
    await session.aclose();
    expect(agent.output.audio).toBeNull();
  });

  it('ends a mid-reply close as interrupted', async () => {
    const { session } = avatar();
    const output = new _AvatarPlayoutOutput(session);
    const finished = vi.fn();
    output.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, finished);
    const speech = audio(8000);
    markAvatarFrame(speech);
    await output.captureFrame(speech);
    output.clearBuffer();
    expect(finished).toHaveBeenCalledWith(expect.objectContaining({ interrupted: true }));
  });

  it('interrupts only the reply playing when the avatar closes', async () => {
    const { session } = avatar();
    const output = new _AvatarPlayoutOutput(session);
    const speech = audio(8000);
    markAvatarFrame(speech);
    await output.captureFrame(speech);
    output.clearBuffer();
    expect(output.pendingPlayoutSegments).toBe(0);
  });

  it('keeps scripted speech video over an idle backlog', async () => {
    const { session, internals } = avatar();
    const output = new _AvatarPlayoutOutput(session);
    for (let i = 0; i < 10; i++) {
      session._pushFrame(audio(0));
      session._pushFrame(video(i));
    }
    await output.captureFrame(audio(1000));
    expect(internals.localAudio.length).toBeGreaterThan(0);
    expect(internals.frames.values.some(({ frame }) => frame instanceof VideoFrame)).toBe(true);
  });

  it('does not let interrupted backlog delay following speech', async () => {
    const { session, internals } = avatar();
    const output = new _AvatarPlayoutOutput(session);
    for (let i = 0; i < 10; i++) session._pushFrame(audio(8000));
    output.clearBuffer();
    for (let i = 0; i < 7; i++) session._pushFrame(audio(0));
    expect(internals.frames.values.at(-1)!.idle).toBe(true);
  });

  it('keeps a pause between words with its backlog audio', () => {
    const { session, internals } = avatar();
    session._pushFrame(audio(8000));
    session._pushFrame(audio(0));
    expect(internals.frames.values.at(-1)!.idle).toBe(false);
  });

  it('keeps scripted speech length across two input formats', async () => {
    const { session, internals } = avatar();
    const output = new _AvatarPlayoutOutput(session);
    await output.captureFrame(audio(1000, 24000));
    await output.captureFrame(audio(1000, 48000));
    output.flush();
    expect(internals.localAudio.length).toBeGreaterThanOrEqual(700);
  });

  it('drops scripted speech whose clock elapsed during reconnect', async () => {
    const { session, internals } = avatar();
    const output = new _AvatarPlayoutOutput(session);
    await output.captureFrame(audio(1000));
    internals.localAudio.push(...new Array(24000).fill(1000));
    session._onStreamStarted();
    session._onStreamStarted();
    expect(internals.streamsStarted).toBe(2);
    expect(internals.localAudio.length).toBeLessThan(24480);
  });

  it('does not wait on itself when closed from a function tool', async () => {
    const { session } = avatar();
    const output = new _AvatarPlayoutOutput(session);
    const frame = audio(8000);
    markAvatarFrame(frame);
    await output.captureFrame(frame);
    output.dropRestOfSegment(vi.fn());
    expect(output.pendingPlayoutSegments).toBe(0);
  });

  it('drops the rest of a tool sentence when the avatar closes', async () => {
    const { session } = avatar();
    const output = new _AvatarPlayoutOutput(session);
    const dropped = vi.fn();
    const frame = audio(8000);
    markAvatarFrame(frame);
    await output.captureFrame(frame);
    output.dropRestOfSegment(dropped);
    await output.captureFrame(frame);
    output.flush();
    expect(dropped).toHaveBeenCalledOnce();
  });

  it('keeps running after a failed frame push', () => {
    const { session, internals } = avatar();
    session._pushFrame(audio(0));
    session._pushFrame(video(1));
    expect(internals.frames.values).toHaveLength(2);
  });

  it('queues frames until the room connects before publishing', () => {
    const { session, internals } = avatar();
    session._pushFrame(video(1));
    expect(internals.frames.values).toHaveLength(1);
  });

  it('unpublishes avatar tracks without removing the agent', async () => {
    const { session } = avatar();
    const unpublishTrack = vi.fn();
    Object.assign(session as unknown as Record<string, unknown>, {
      room: { isConnected: true, localParticipant: { unpublishTrack } },
      publications: [{ sid: 'audio' }, { sid: 'video' }],
    });
    await session.aclose();
    expect(unpublishTrack).toHaveBeenCalledTimes(2);
  });
});
