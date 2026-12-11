// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { Behavior, type LiveServerMessage } from '@google/genai';
import { AudioFrame } from '@livekit/rtc-node';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AvatarSession } from './avatar.js';
import type { AvatarStreamDecoder } from './avatar_stream.js';
import { RealtimeModel, RealtimeSession } from './realtime_api.js';

type Generation = {
  _done: boolean;
  audioChannel: { closed: boolean; close(): Promise<void>; stream(): ReadableStream<AudioFrame> };
};

type SessionInternals = {
  currentGeneration?: Generation;
  avatarDecoder?: AvatarStreamDecoder;
  avatarTurnOpen: boolean;
  avatarTurnEnd: number;
  avatarMediaGeneration?: Generation;
  avatarInterruptedGeneration?: Generation;
  avatarToolGeneration?: Generation;
  sessionShouldClose: { isSet: boolean };
  startNewGeneration(): void;
  onAvatarAudio(frame: AudioFrame): void;
  routeAvatarMedia(message: LiveServerMessage): boolean;
  handleServerContent(content: {
    turnComplete?: boolean;
    generationComplete?: boolean;
    interrupted?: boolean;
  }): void;
  handleToolCall(call: { functionCalls: Array<{ id: string; name: string; args: object }> }): void;
  onAvatarDecoderError(error: Error): void;
  closeAvatarTurn(mediaEnd: number): void;
};

const openSessions: RealtimeSession[] = [];

function frame(peak: number, time?: number): AudioFrame {
  const data = new Int16Array(480);
  data.fill(peak);
  const result = new AudioFrame(data, 24000, 1, data.length);
  if (time !== undefined) result.userdata['lk.google.avatar_stream_time'] = time;
  return result;
}

function openAvatarSession(toolBehavior?: Behavior) {
  const closeActive = vi
    .spyOn(
      RealtimeSession.prototype as unknown as { closeActiveSession(): Promise<void> },
      'closeActiveSession',
    )
    .mockReturnValue(new Promise<void>(() => {}));
  const model = new RealtimeModel({
    model: 'gemini-3.8-live',
    apiKey: 'fake-key',
    avatarConfig: { avatarName: 'Kira' },
    toolBehavior,
  });
  const avatar = new AvatarSession(model);
  model._avatarSession = avatar;
  const session = model.session();
  closeActive.mockRestore();
  openSessions.push(session);
  return { model, avatar, session, internals: session as unknown as SessionInternals };
}

function immediateDecoder() {
  return {
    push: vi.fn(),
    callWhenDrained: (callback: () => void) => callback(),
    callWithMediaEndWhenDrained: (callback: (end: number) => void) => callback(1),
    close: vi.fn(),
  } as unknown as AvatarStreamDecoder;
}

async function openMediaGeneration(internals: SessionInternals): Promise<Generation> {
  for (let i = 0; i < 5; i++) internals.onAvatarAudio(frame(8000));
  await vi.waitFor(() => expect(internals.currentGeneration).toBeDefined());
  return internals.currentGeneration!;
}

describe('Gemini Live Avatar realtime routing', () => {
  afterEach(async () => {
    await Promise.all(openSessions.splice(0).map((session) => session.close()));
    vi.restoreAllMocks();
  });

  it('routes an idle avatar stream without opening a generation', () => {
    const { internals } = openAvatarSession();
    const decoder = immediateDecoder();
    internals.avatarDecoder = decoder;
    const message = {
      serverContent: {
        modelTurn: {
          parts: [
            { inlineData: { mimeType: 'video/mp4', data: Buffer.from('mp4').toString('base64') } },
          ],
        },
      },
    } as LiveServerMessage;

    expect(internals.routeAvatarMedia(message)).toBe(false);
    expect(decoder.push as ReturnType<typeof vi.fn>).toHaveBeenCalledOnce();
    expect(internals.currentGeneration).toBeUndefined();
  });

  it('feeds avatar speech to generation audio', async () => {
    const { internals } = openAvatarSession();
    const generation = await openMediaGeneration(internals);
    const reader = generation.audioChannel.stream().getReader();
    internals.onAvatarAudio(frame(8000));
    expect((await reader.read()).value?.data[0]).toBe(8000);
  });

  it('keeps idle lead-in out of reply playout', async () => {
    const { internals } = openAvatarSession();
    internals.onAvatarAudio(frame(0));
    internals.onAvatarAudio(frame(0));
    expect(internals.currentGeneration).toBeUndefined();
    await openMediaGeneration(internals);
    expect(internals.avatarTurnOpen).toBe(true);
  });

  it('does not open a reply for a stray loud frame', () => {
    const { internals } = openAvatarSession();
    internals.onAvatarAudio(frame(8000));
    internals.onAvatarAudio(frame(0));
    expect(internals.currentGeneration).toBeUndefined();
  });

  it('closes a media-only reply after quiet', async () => {
    const { internals } = openAvatarSession();
    const generation = await openMediaGeneration(internals);
    for (let i = 0; i < 100; i++) internals.onAvatarAudio(frame(0));
    expect(generation._done).toBe(true);
    expect(internals.avatarTurnOpen).toBe(false);
  });

  it('leaves a transcript-opened reply to the server', () => {
    const { internals } = openAvatarSession();
    internals.startNewGeneration();
    const generation = internals.currentGeneration!;
    for (let i = 0; i < 100; i++) internals.onAvatarAudio(frame(0));
    expect(generation._done).toBe(false);
  });

  it('keeps interrupted reply speech silent', async () => {
    const { avatar, session, internals } = openAvatarSession();
    const generation = await openMediaGeneration(internals);
    internals.avatarInterruptedGeneration = generation;
    avatar._setAudioMuted(true);
    internals.onAvatarAudio(frame(8000));
    expect(generation._done).toBe(false);
    expect(session).toBeDefined();
  });

  it('does not read avatar media as PCM after the decoder closes', () => {
    const { internals } = openAvatarSession();
    internals.avatarDecoder = undefined;
    const message = {
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { mimeType: 'video/mp4', data: 'AAAA' } }],
        },
      },
    } as LiveServerMessage;
    expect(internals.routeAvatarMedia(message)).toBe(false);
    expect(internals.currentGeneration).toBeUndefined();
  });

  it('restarts the Live connection after a decoder error', () => {
    const { internals } = openAvatarSession();
    internals.onAvatarDecoderError(new Error('decode failed'));
    expect(internals.sessionShouldClose.isSet).toBe(true);
  });

  it('waits for received frames before ending the turn', async () => {
    const { internals } = openAvatarSession();
    const generation = await openMediaGeneration(internals);
    let drain: ((end: number) => void) | undefined;
    internals.avatarDecoder = {
      callWithMediaEndWhenDrained: (callback: (end: number) => void) => (drain = callback),
      close: vi.fn(),
    } as unknown as AvatarStreamDecoder;
    internals.handleServerContent({ turnComplete: true });
    expect(generation._done).toBe(false);
    drain?.(2);
    expect(generation._done).toBe(true);
    expect(internals.avatarTurnEnd).toBe(2);
  });

  it('does not let a closed turn codec tail open a reply', () => {
    const { internals } = openAvatarSession();
    internals.closeAvatarTurn(3);
    internals.onAvatarAudio(frame(8000, 2.9));
    expect(internals.currentGeneration).toBeUndefined();
  });

  it('opens the next reply from its first sustained speech onset', async () => {
    const { internals } = openAvatarSession();
    internals.closeAvatarTurn(1);
    const generation = await openMediaGeneration(internals);
    expect(generation._done).toBe(false);
  });

  it('keeps speech with its server turn until that turn ends', async () => {
    const { internals } = openAvatarSession();
    const generation = await openMediaGeneration(internals);
    generation._done = true;
    internals.onAvatarAudio(frame(8000));
    expect(internals.currentGeneration).toBe(generation);
  });

  it('keeps a local interruption before first speech frame muted', () => {
    const { internals } = openAvatarSession();
    internals.startNewGeneration();
    const generation = internals.currentGeneration!;
    internals.avatarInterruptedGeneration = generation;
    internals.onAvatarAudio(frame(8000));
    expect(internals.currentGeneration).toBe(generation);
  });

  it('does not mute the generation opened by new reply speech', async () => {
    const { internals } = openAvatarSession();
    const generation = await openMediaGeneration(internals);
    expect(internals.avatarInterruptedGeneration).not.toBe(generation);
  });

  it('closes reply audio only after its fragments decode', async () => {
    const { internals } = openAvatarSession();
    const generation = await openMediaGeneration(internals);
    let drain: (() => void) | undefined;
    internals.avatarDecoder = {
      callWhenDrained: (callback: () => void) => (drain = callback),
      close: vi.fn(),
    } as unknown as AvatarStreamDecoder;
    internals.handleServerContent({ generationComplete: true });
    expect(generation.audioChannel.closed).toBe(false);
    drain?.();
    await vi.waitFor(() => expect(generation.audioChannel.closed).toBe(true));
  });

  it('closes reply audio when the avatar stream fails to decode', async () => {
    const { internals } = openAvatarSession();
    const generation = await openMediaGeneration(internals);
    internals.onAvatarDecoderError(new Error('decode failed'));
    expect(internals.sessionShouldClose.isSet).toBe(true);
    expect(generation.audioChannel.closed).toBe(false);
  });

  it('keeps reply audio open through turnComplete while decoding', async () => {
    const { internals } = openAvatarSession();
    const generation = await openMediaGeneration(internals);
    let drain: ((end: number) => void) | undefined;
    internals.avatarDecoder = {
      callWithMediaEndWhenDrained: (callback: (end: number) => void) => (drain = callback),
      close: vi.fn(),
    } as unknown as AvatarStreamDecoder;
    internals.handleServerContent({ turnComplete: true });
    expect(generation.audioChannel.closed).toBe(false);
    drain?.(1);
    await vi.waitFor(() => expect(generation.audioChannel.closed).toBe(true));
  });

  it('fulfills generateReply from a media-only reply', async () => {
    const { session, internals } = openAvatarSession();
    const requested = session.generateReply();
    internals.onAvatarAudio(frame(8000));
    const event = await requested;
    expect(event.userInitiated).toBe(true);
    expect(internals.currentGeneration).toBeDefined();
  });

  it.each(['interrupted', 'completed'])('starts a requested reply after a turn %s', async () => {
    const { session, internals } = openAvatarSession();
    await openMediaGeneration(internals);
    internals.closeAvatarTurn(1);
    internals.currentGeneration!._done = true;
    await internals.currentGeneration!.audioChannel.close();
    const requested = session.generateReply();
    internals.onAvatarAudio(frame(8000, 1.1));
    expect((await requested).userInitiated).toBe(true);
  });

  it('keeps onset speech when a transcript opens the reply', async () => {
    const { internals } = openAvatarSession();
    internals.onAvatarAudio(frame(8000));
    internals.onAvatarAudio(frame(8000));
    internals.startNewGeneration();
    const generation = internals.currentGeneration!;
    const reader = generation.audioChannel.stream().getReader();
    internals.onAvatarAudio(frame(8000));
    expect((await reader.read()).value?.data[0]).toBe(8000);
  });

  it('keeps the sentence announcing a tool call with its reply', async () => {
    const { internals } = openAvatarSession();
    internals.avatarDecoder = immediateDecoder();
    internals.startNewGeneration();
    const generation = internals.currentGeneration!;
    const reader = generation.audioChannel.stream().getReader();
    internals.handleToolCall({ functionCalls: [{ id: 'call', name: 'tool', args: {} }] });
    internals.onAvatarAudio(frame(8000));
    expect((await reader.read()).value?.data[0]).toBe(8000);
  });

  it('opens tool-result speech in the next turn', async () => {
    const { internals } = openAvatarSession();
    internals.avatarDecoder = immediateDecoder();
    internals.startNewGeneration();
    const toolGeneration = internals.currentGeneration!;
    internals.handleToolCall({ functionCalls: [{ id: 'call', name: 'tool', args: {} }] });
    internals.handleServerContent({ turnComplete: true });
    await vi.waitFor(() => expect(toolGeneration.audioChannel.closed).toBe(true));
    for (let i = 0; i < 5; i++) internals.onAvatarAudio(frame(8000));
    expect(internals.currentGeneration).not.toBe(toolGeneration);
  });

  it('ends a tool turn without a marker once the stream is quiet', () => {
    const { internals } = openAvatarSession(Behavior.BLOCKING);
    internals.avatarDecoder = immediateDecoder();
    internals.startNewGeneration();
    internals.handleToolCall({ functionCalls: [{ id: 'call', name: 'tool', args: {} }] });
    for (let i = 0; i < 100; i++) internals.onAvatarAudio(frame(0));
    expect(internals.avatarToolGeneration).toBeUndefined();
  });

  it('ends a tool called without a sentence once the stream is quiet', () => {
    const { internals } = openAvatarSession(Behavior.BLOCKING);
    internals.avatarDecoder = immediateDecoder();
    internals.startNewGeneration();
    internals.handleToolCall({ functionCalls: [{ id: 'call', name: 'tool', args: {} }] });
    expect(internals.avatarTurnOpen).toBe(false);
    for (let i = 0; i < 100; i++) internals.onAvatarAudio(frame(0));
    expect(internals.avatarToolGeneration).toBeUndefined();
  });

  it('keeps a non-blocking tool call open for a late sentence', () => {
    const { internals } = openAvatarSession();
    internals.avatarDecoder = immediateDecoder();
    internals.startNewGeneration();
    const generation = internals.currentGeneration!;
    internals.handleToolCall({ functionCalls: [{ id: 'call', name: 'tool', args: {} }] });
    for (let i = 0; i < 100; i++) internals.onAvatarAudio(frame(0));
    expect(generation.audioChannel.closed).toBe(false);
  });

  it('keeps an interrupted turn open through a long pause', async () => {
    const { internals } = openAvatarSession();
    internals.startNewGeneration();
    const generation = internals.currentGeneration!;
    internals.avatarTurnOpen = true;
    internals.avatarInterruptedGeneration = generation;
    for (let i = 0; i < 100; i++) internals.onAvatarAudio(frame(0));
    expect(internals.avatarTurnOpen).toBe(true);
  });

  it('closes a tool turn ended by generationComplete once quiet', () => {
    const { internals } = openAvatarSession(Behavior.BLOCKING);
    internals.avatarDecoder = immediateDecoder();
    internals.startNewGeneration();
    internals.handleToolCall({ functionCalls: [{ id: 'call', name: 'tool', args: {} }] });
    internals.handleServerContent({ generationComplete: true });
    for (let i = 0; i < 100; i++) internals.onAvatarAudio(frame(0));
    expect(internals.avatarTurnOpen).toBe(false);
  });

  it('does not feed the end of a closed turn to the next reply', () => {
    const { internals } = openAvatarSession();
    internals.closeAvatarTurn(2);
    internals.startNewGeneration();
    const next = internals.currentGeneration!;
    internals.onAvatarAudio(frame(8000, 1.9));
    expect(internals.currentGeneration).toBe(next);
    expect(internals.avatarTurnOpen).toBe(false);
  });
});
