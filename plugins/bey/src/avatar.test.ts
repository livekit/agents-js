// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type * as Agents from '@livekit/agents';
import { voice } from '@livekit/agents';
import type { Room } from '@livekit/rtc-node';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AvatarSession } from './avatar.js';

vi.mock('@livekit/agents', async (importOriginal) => {
  const actual = await importOriginal<typeof Agents>();
  class FakeDataStreamAudioOutput {
    constructor(readonly opts: unknown) {}
  }
  return {
    ...actual,
    waitForParticipant: vi.fn(async () => undefined),
    waitForTrackPublication: vi.fn(async () => undefined),
    voice: { ...actual.voice, DataStreamAudioOutput: FakeDataStreamAudioOutput },
  };
});

const START_OPTIONS = {
  livekitUrl: 'wss://example.livekit.cloud',
  livekitApiKey: 'lk-key',
  livekitApiSecret: 'lk-secret',
};

function startedAvatar(options: { attachAudioOutput?: boolean } = {}) {
  vi.spyOn(voice.AvatarSession.prototype, 'start').mockResolvedValue(undefined);
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));
  const previous = { name: 'room-output' };
  const agentSession = { _started: true, output: { audio: previous } };
  const room = {
    name: 'room',
    isConnected: true,
    localParticipant: { identity: 'agent' },
  };
  const avatar = new AvatarSession({ apiKey: 'bey-test-key' });
  // Only the fields start() reads: the session's output and the room's identity.
  const started = avatar.start(
    agentSession as unknown as voice.AgentSession,
    room as unknown as Room,
    {
      ...START_OPTIONS,
      ...options,
    },
  );
  return { agentSession, previous, started };
}

describe('Bey AvatarSession', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('calls base AvatarSession.start first', async () => {
    const sentinel = new Error('super-start-called');
    const superStartSpy = vi
      .spyOn(voice.AvatarSession.prototype, 'start')
      .mockRejectedValue(sentinel);

    const avatar = new AvatarSession({
      apiKey: 'bey-test-key',
    });

    await expect(
      avatar.start({ _started: false, output: { audio: null } } as any, {} as any),
    ).rejects.toThrow('super-start-called');
    expect(superStartSpy).toHaveBeenCalledTimes(1);
  });

  it('routes the agent audio to the avatar and returns its output', async () => {
    const { agentSession, started } = startedAvatar();

    const audioOutput = await started;

    expect(agentSession.output.audio).toBe(audioOutput);
  });

  it('leaves the session audio output alone with attachAudioOutput: false', async () => {
    const { agentSession, previous, started } = startedAvatar({ attachAudioOutput: false });

    const audioOutput = await started;

    expect(agentSession.output.audio).toBe(previous);
    expect(audioOutput).toMatchObject({
      opts: { destinationIdentity: 'bey-avatar-agent' },
    });
  });
});
