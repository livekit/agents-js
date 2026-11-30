// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { runWithJobContextAsync, voice } from '@livekit/agents';
import { AudioFrame, type Room } from '@livekit/rtc-node';
import type { EventEmitter } from 'node:events';
import { performance } from 'node:perf_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FaceModeAPI, type StartSessionOptions } from './api.js';
import { AvatarSession } from './avatar.js';
import type { SessionDetails, SessionInputProvider } from './models.js';

type MockSocket = EventEmitter & {
  readonly protocols: string[];
  readonly options: Record<string, unknown>;
  readonly sent: unknown[];
  readyState: number;
};

const websocketState = vi.hoisted(() => ({ instances: [] as MockSocket[], autoStart: true }));

vi.mock('ws', async () => {
  const { EventEmitter } = await import('node:events');
  class MockWebSocket extends EventEmitter {
    static readonly OPEN = 1;
    static readonly CLOSED = 3;

    readonly sent: unknown[] = [];
    readyState = MockWebSocket.OPEN;

    constructor(
      readonly _url: string,
      readonly protocols: string[],
      readonly options: Record<string, unknown>,
    ) {
      super();
      websocketState.instances.push(this as unknown as MockSocket);
      queueMicrotask(() => this.emit('open'));
    }

    send(data: unknown): void {
      this.sent.push(data);
      if (typeof data !== 'string') return;
      const message = JSON.parse(data) as { type?: string; session_id?: string };
      if (message.type === 'start' && websocketState.autoStart) {
        queueMicrotask(() =>
          this.emit(
            'message',
            Buffer.from(
              JSON.stringify({
                type: 'started',
                session_id: message.session_id,
                server_sample_rate: 48000,
                server_channels: 1,
              }),
            ),
          ),
        );
      } else if (message.type === 'end_session') {
        queueMicrotask(() => this.emit('message', Buffer.from('{"type":"ended"}')));
      }
    }

    close(): void {
      this.readyState = MockWebSocket.CLOSED;
    }

    terminate(): void {
      this.readyState = MockWebSocket.CLOSED;
      queueMicrotask(() => this.emit('close', 1006));
    }
  }

  return { WebSocket: MockWebSocket };
});

const LIVEKIT = {
  livekitUrl: 'wss://livekit.example.test',
  livekitApiKey: 'livekit-api-key',
  livekitApiSecret: 'livekit-api-secret',
};

function fakeRoom(): Room {
  return {
    name: 'test-room',
    isConnected: true,
    localParticipant: {
      identity: 'local-agent',
      registerRpcMethod: vi.fn(),
    },
  } as unknown as Room;
}

function fakeAgentSession(): voice.AgentSession {
  return {
    _started: true,
    output: { audio: null as voice.AudioOutput | null },
  } as unknown as voice.AgentSession;
}

function sessionDetails(options: StartSessionOptions): SessionDetails {
  return {
    sessionId: 'facemode-session-1',
    roomName: options.roomName,
    room: options.room,
    ingestion: {
      ready: true,
      url: 'wss://ingestion.example.test',
      wsToken: 'ws-token',
      headers: { 'x-ingestion': 'test' },
    },
  };
}

async function settleWrites(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function oneSecondFrame(): AudioFrame {
  return new AudioFrame(new Int16Array(16000), 16000, 1, 16000);
}

function playbackFinishedEvents(audioOutput: voice.AudioOutput): voice.PlaybackFinishedEvent[] {
  const events: voice.PlaybackFinishedEvent[] = [];
  audioOutput.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (event: voice.PlaybackFinishedEvent) =>
    events.push(event),
  );
  return events;
}

describe('FaceMode AvatarSession', () => {
  beforeEach(() => {
    websocketState.instances.length = 0;
    websocketState.autoStart = true;
    vi.spyOn(voice.AvatarSession.prototype, 'start').mockResolvedValue(undefined);
    vi.spyOn(voice.AvatarSession.prototype, 'aclose').mockResolvedValue(undefined);
    vi.spyOn(FaceModeAPI.prototype, 'startSession').mockImplementation(async (options) =>
      sessionDetails(options),
    );
    vi.spyOn(FaceModeAPI.prototype, 'deleteSession').mockResolvedValue({});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('validates inputProvider', () => {
    expect(
      () =>
        new AvatarSession({
          apiKey: 'facemode-key',
          inputProvider: 'unsupported' as SessionInputProvider,
        }),
    ).toThrow(
      'inputProvider must be one of: cartesia, custom, deepgram, elevenlabs, gemini, gnani, openai, sarvam',
    );
  });

  it('uses the FACEMODE_API_KEY environment variable', () => {
    vi.stubEnv('FACEMODE_API_KEY', 'facemode-key');

    expect(() => new AvatarSession()).not.toThrow();
  });

  it('calls base AvatarSession.start first', async () => {
    const sentinel = new Error('super-start-called');
    vi.mocked(voice.AvatarSession.prototype.start).mockRejectedValueOnce(sentinel);
    const avatar = new AvatarSession({ apiKey: 'facemode-key' });

    await expect(avatar.start(fakeAgentSession(), fakeRoom(), LIVEKIT)).rejects.toThrow(sentinel);
    expect(FaceModeAPI.prototype.startSession).not.toHaveBeenCalled();
  });

  it('mints the expected worker token without a data publish grant', async () => {
    const avatar = new AvatarSession({
      apiKey: 'facemode-key',
      avatarParticipantIdentity: 'facemode-worker',
      avatarParticipantName: 'FaceMode Worker',
    });

    await avatar.start(fakeAgentSession(), fakeRoom(), LIVEKIT);

    const request = vi.mocked(FaceModeAPI.prototype.startSession).mock.calls[0]![0];
    const tokenPart = request.room.token.split('.')[1];
    if (!tokenPart) throw new Error('worker token was not a JWT');
    const claims = JSON.parse(Buffer.from(tokenPart, 'base64url').toString('utf8')) as {
      sub: string;
      name: string;
      kind: string;
      attributes: Record<string, string>;
      video: Record<string, unknown>;
    };
    expect(claims).toMatchObject({
      sub: 'facemode-worker',
      name: 'FaceMode Worker',
      kind: 'agent',
      attributes: { 'lk.publish_on_behalf': 'local-agent' },
      video: {
        roomJoin: true,
        room: 'test-room',
        canPublish: true,
        canSubscribe: true,
      },
    });
    expect(claims.video).not.toHaveProperty('canPublishData');
    expect(request.room).toMatchObject({
      type: 'livekit',
      url: LIVEKIT.livekitUrl,
      name: 'test-room',
    });

    await avatar.aclose();
  });

  it('uses the job room and agent identity before the RTC room connects', async () => {
    const avatar = new AvatarSession({ apiKey: 'facemode-key', avatarId: 'avatar-1' });
    const room = fakeRoom() as unknown as {
      name: string;
      isConnected: boolean;
      localParticipant?: { identity: string };
    };
    room.name = '';
    room.isConnected = false;
    delete room.localParticipant;
    const jobCtx = {
      job: { room: { name: 'job-room' } },
      info: { acceptArguments: { identity: 'job-agent' } },
      addShutdownCallback() {},
    };

    await runWithJobContextAsync(jobCtx as never, async () => {
      await avatar.start(fakeAgentSession(), room as unknown as Room, LIVEKIT);
    });

    const request = vi.mocked(FaceModeAPI.prototype.startSession).mock.calls[0]![0];
    expect(request.roomName).toBe('job-room');
    const tokenPart = request.room.token.split('.')[1];
    if (!tokenPart) throw new Error('worker token was not a JWT');
    const claims = JSON.parse(Buffer.from(tokenPart, 'base64url').toString('utf8')) as {
      attributes: Record<string, string>;
      video: Record<string, unknown>;
    };
    expect(claims.attributes['lk.publish_on_behalf']).toBe('job-agent');
    expect(claims.video.room).toBe('job-room');

    await avatar.aclose();
  });

  it('cancels startup during ingestion polling and deletes the created session', async () => {
    vi.mocked(FaceModeAPI.prototype.startSession).mockImplementationOnce(async (options) => ({
      ...sessionDetails(options),
      ingestion: { ready: false, authority: 'websocket' },
    }));
    vi.spyOn(FaceModeAPI.prototype, 'getSession').mockImplementation(
      async (_sessionId, fallback) => ({
        ...fallback!,
        ingestion: { ready: false, authority: 'websocket' },
      }),
    );
    const deleteSession = vi.spyOn(FaceModeAPI.prototype, 'deleteSession').mockResolvedValue({});

    const avatar = new AvatarSession({ apiKey: 'facemode-key', avatarId: 'avatar-1' });
    const startPromise = avatar.start(fakeAgentSession(), fakeRoom(), LIVEKIT);
    await vi.waitFor(() => {
      expect(FaceModeAPI.prototype.getSession).toHaveBeenCalled();
    });

    await avatar.stop();
    await expect(startPromise).rejects.toThrow('FaceMode avatar startup was cancelled');
    expect(deleteSession).toHaveBeenCalledWith('facemode-session-1');
    expect(websocketState.instances).toHaveLength(0);
  });

  it('does not memoize shutdown before the first start', async () => {
    const deleteSession = vi.spyOn(FaceModeAPI.prototype, 'deleteSession').mockResolvedValue({});
    const avatar = new AvatarSession({ apiKey: 'facemode-key', avatarId: 'avatar-1' });
    await avatar.stop();

    await avatar.start(fakeAgentSession(), fakeRoom(), LIVEKIT);
    if (!websocketState.instances[0]) throw new Error('FaceMode WebSocket was not created');
    await avatar.aclose();

    expect(deleteSession).toHaveBeenCalledWith('facemode-session-1');
  });

  it('cancels startup after session creation without orphaning the session', async () => {
    let resolveCreate!: (session: SessionDetails) => void;
    vi.mocked(FaceModeAPI.prototype.startSession).mockImplementationOnce(
      (options) =>
        new Promise<SessionDetails>((resolve) => {
          resolveCreate = resolve;
          void options;
        }),
    );
    const deleteSession = vi.spyOn(FaceModeAPI.prototype, 'deleteSession').mockResolvedValue({});
    const avatar = new AvatarSession({ apiKey: 'facemode-key', avatarId: 'avatar-1' });
    const startPromise = avatar.start(fakeAgentSession(), fakeRoom(), LIVEKIT);
    await vi.waitFor(() => {
      expect(FaceModeAPI.prototype.startSession).toHaveBeenCalled();
    });

    await avatar.stop();
    resolveCreate(
      sessionDetails({
        avatarId: 'avatar-1',
        room: { type: 'livekit', url: LIVEKIT.livekitUrl, token: 'token', name: 'test-room' },
        roomName: 'test-room',
      }),
    );

    await expect(startPromise).rejects.toThrow('FaceMode avatar startup was cancelled');
    expect(deleteSession).toHaveBeenCalledWith('facemode-session-1');
    expect(websocketState.instances).toHaveLength(0);
  });

  it('sends the canonical utterance lifecycle and audio messages', async () => {
    const avatar = new AvatarSession({ apiKey: 'facemode-key', avatarId: 'avatar-1' });
    const agentSession = fakeAgentSession();
    await avatar.start(agentSession, fakeRoom(), LIVEKIT);

    const audioOutput = agentSession.output.audio;
    if (!audioOutput) throw new Error('FaceMode audio output was not installed');
    const frame = new AudioFrame(new Int16Array([1, -1]), 16000, 1, 2);
    await audioOutput.captureFrame(frame);
    const socket = websocketState.instances[0];
    if (!socket) throw new Error('FaceMode WebSocket was not created');

    expect(socket.protocols).toEqual(['facemode.ws-token']);
    expect(socket.options).toMatchObject({
      handshakeTimeout: 240000,
      perMessageDeflate: false,
      headers: { 'x-ingestion': 'test' },
    });
    expect(socket.sent[0]).toBe(
      JSON.stringify({
        type: 'start',
        session_id: 'facemode-session-1',
        audio_encoding: 'pcm_s16le',
        sample_rate: 16000,
        channels: 1,
        avatar_id: 'avatar-1',
        metadata: { source: 'livekit-agents-js' },
      }),
    );
    expect(socket.sent[1]).toBe('{"type":"start_utterance","seq":0}');
    expect(Buffer.isBuffer(socket.sent[2])).toBe(true);

    audioOutput.flush();
    await settleWrites();
    expect(socket.sent[3]).toBe('{"type":"end_utterance","seq":1}');

    await audioOutput.captureFrame(frame);
    audioOutput.clearBuffer();
    await settleWrites();
    expect(socket.sent[4]).toBe('{"type":"start_utterance","seq":2}');
    expect(Buffer.isBuffer(socket.sent[5])).toBe(true);
    expect(socket.sent[6]).toBe('{"type":"cancel_utterance","seq":3}');

    await avatar.aclose();
    expect(socket.sent[7]).toBe('{"type":"end_session","seq":4}');
  });

  it('settles a counted segment when audio capture rejects', async () => {
    const avatar = new AvatarSession({ apiKey: 'facemode-key', avatarId: 'avatar-1' });
    const agentSession = fakeAgentSession();
    await avatar.start(agentSession, fakeRoom(), LIVEKIT);

    const audioOutput = agentSession.output.audio;
    if (!audioOutput) throw new Error('FaceMode audio output was not installed');
    const finished: Array<{ interrupted: boolean; playbackPosition: number }> = [];
    audioOutput.on('playbackFinished', (event) => finished.push(event));

    const validFrame = new AudioFrame(new Int16Array([1, -1]), 16000, 1, 2);
    await audioOutput.captureFrame(validFrame);
    await expect(
      audioOutput.captureFrame(new AudioFrame(new Int16Array([1, -1]), 8000, 1, 2)),
    ).rejects.toThrow('audio format changed');

    expect(finished).toHaveLength(1);
    expect(finished[0]?.interrupted).toBe(true);
    expect(audioOutput.pendingPlayoutSegments).toBe(0);

    await audioOutput.captureFrame(validFrame);
    expect(audioOutput.capturedPlayoutSegments).toBe(2);
  });

  it('reports flushed playback only after the matching utterance_ended confirmation', async () => {
    const avatar = new AvatarSession({ apiKey: 'facemode-key', avatarId: 'avatar-1' });
    const agentSession = fakeAgentSession();
    await avatar.start(agentSession, fakeRoom(), LIVEKIT);

    const audioOutput = agentSession.output.audio;
    if (!audioOutput) throw new Error('FaceMode audio output was not installed');
    const events = playbackFinishedEvents(audioOutput);
    await audioOutput.captureFrame(oneSecondFrame());
    const socket = websocketState.instances[0];
    if (!socket) throw new Error('FaceMode WebSocket was not created');

    audioOutput.flush();
    await settleWrites();
    expect(socket.sent[3]).toBe('{"type":"end_utterance","seq":1}');
    expect(events).toEqual([]);

    socket.emit('message', Buffer.from(JSON.stringify({ type: 'utterance_ended', seq: 99 })));
    await settleWrites();
    expect(events).toEqual([]);

    socket.emit('message', Buffer.from(JSON.stringify({ type: 'utterance_ended', seq: 1 })));
    await settleWrites();
    expect(events).toEqual([{ playbackPosition: 1, interrupted: false }]);

    socket.emit('message', Buffer.from(JSON.stringify({ type: 'utterance_ended', seq: 1 })));
    await settleWrites();
    expect(events).toHaveLength(1);

    await avatar.aclose();
  });

  it('settles unconfirmed playback as interrupted and sends cancel after end', async () => {
    const avatar = new AvatarSession({ apiKey: 'facemode-key', avatarId: 'avatar-1' });
    const agentSession = fakeAgentSession();
    await avatar.start(agentSession, fakeRoom(), LIVEKIT);

    const audioOutput = agentSession.output.audio;
    if (!audioOutput) throw new Error('FaceMode audio output was not installed');
    const events = playbackFinishedEvents(audioOutput);
    await audioOutput.captureFrame(oneSecondFrame());
    const socket = websocketState.instances[0];
    if (!socket) throw new Error('FaceMode WebSocket was not created');

    audioOutput.flush();
    await settleWrites();
    audioOutput.clearBuffer();
    await settleWrites();

    expect(events).toHaveLength(1);
    expect(events[0]?.interrupted).toBe(true);
    expect(events[0]?.playbackPosition).toBeLessThan(0.2);
    const controlTypes = socket.sent
      .filter((message): message is string => typeof message === 'string')
      .map((message) => (JSON.parse(message) as { type?: string }).type);
    const endIndex = controlTypes.indexOf('end_utterance');
    const cancelIndex = controlTypes.indexOf('cancel_utterance');
    expect(endIndex).not.toBe(-1);
    expect(cancelIndex).not.toBe(-1);
    expect(endIndex).toBeLessThan(cancelIndex);
    expect(socket.sent[4]).toBe('{"type":"cancel_utterance","seq":2}');

    socket.emit('message', Buffer.from(JSON.stringify({ type: 'utterance_ended', seq: 1 })));
    await settleWrites();
    expect(events).toHaveLength(1);

    await avatar.aclose();
  });

  it('reports a streaming interruption at the elapsed segment position', async () => {
    const avatar = new AvatarSession({ apiKey: 'facemode-key', avatarId: 'avatar-1' });
    const agentSession = fakeAgentSession();
    await avatar.start(agentSession, fakeRoom(), LIVEKIT);

    const audioOutput = agentSession.output.audio;
    if (!audioOutput) throw new Error('FaceMode audio output was not installed');
    const events = playbackFinishedEvents(audioOutput);
    const socket = websocketState.instances[0];
    if (!socket) throw new Error('FaceMode WebSocket was not created');

    const wallClock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const monotonic = vi.spyOn(performance, 'now').mockReturnValue(1000);
    try {
      await audioOutput.captureFrame(oneSecondFrame());
      wallClock.mockReturnValue(1250);
      monotonic.mockReturnValue(1250);
      audioOutput.clearBuffer();
      await settleWrites();

      expect(events).toEqual([{ playbackPosition: 0.25, interrupted: true }]);
      expect(socket.sent[3]).toBe('{"type":"cancel_utterance","seq":1}');
    } finally {
      wallClock.mockRestore();
      monotonic.mockRestore();
    }
    await avatar.aclose();
  });

  it('terminates a silent socket when application pongs time out', async () => {
    const avatar = new AvatarSession({ apiKey: 'facemode-key', avatarId: 'avatar-1' });
    const agentSession = fakeAgentSession();
    await avatar.start(agentSession, fakeRoom(), LIVEKIT);
    const audioOutput = agentSession.output.audio;
    if (!audioOutput) throw new Error('FaceMode audio output was not installed');
    await audioOutput.captureFrame(new AudioFrame(new Int16Array([1, -1]), 16000, 1, 2));
    const socket = websocketState.instances[0];
    if (!socket) throw new Error('FaceMode WebSocket was not created');

    vi.useFakeTimers();
    try {
      (avatar as unknown as { startApplicationKeepalive(): void }).startApplicationKeepalive();
      (avatar as unknown as { lastPongAt: number }).lastPongAt = -1000000;
      vi.advanceTimersByTime(15001);
      expect(socket.readyState).toBe(3);
    } finally {
      vi.useRealTimers();
    }

    await avatar.aclose();
  });

  it('treats negotiation timeout as transport failure and settles later speech', async () => {
    websocketState.autoStart = false;
    vi.spyOn(FaceModeAPI.prototype, 'reconnectSession').mockImplementation(
      async (_sessionId, room, fallback) =>
        sessionDetails({
          avatarId: 'avatar-1',
          room,
          roomName: fallback?.roomName ?? 'test-room',
        }),
    );
    const avatar = new AvatarSession({ apiKey: 'facemode-key', avatarId: 'avatar-1' });
    await avatar.start(fakeAgentSession(), fakeRoom(), LIVEKIT);
    (avatar as unknown as { protocolResponseTimeoutMs: number }).protocolResponseTimeoutMs = 20;

    const ensure = avatar as unknown as {
      ensureProtocolStarted(sampleRate: number, channels: number): Promise<void>;
    };
    await expect(ensure.ensureProtocolStarted(16000, 1)).rejects.toThrow(
      'FaceMode reconnect failed after 2 attempts',
    );
    await expect(ensure.ensureProtocolStarted(16000, 1)).rejects.toThrow(
      'FaceMode reconnect failed after 2 attempts',
    );
    expect(websocketState.instances).toHaveLength(3);

    await avatar.aclose();
  });

  it('settles pending playback on reconnect and redeclares the utterance', async () => {
    vi.spyOn(FaceModeAPI.prototype, 'reconnectSession').mockImplementation(
      async (_sessionId, room, fallback) =>
        sessionDetails({
          avatarId: 'avatar-1',
          room,
          roomName: fallback?.roomName ?? 'test-room',
        }),
    );
    const avatar = new AvatarSession({ apiKey: 'facemode-key', avatarId: 'avatar-1' });
    const agentSession = fakeAgentSession();
    await avatar.start(agentSession, fakeRoom(), LIVEKIT);

    const audioOutput = agentSession.output.audio;
    if (!audioOutput) throw new Error('FaceMode audio output was not installed');
    const events = playbackFinishedEvents(audioOutput);
    const firstSocket = websocketState.instances[0];
    if (!firstSocket) throw new Error('FaceMode WebSocket was not created');

    await audioOutput.captureFrame(oneSecondFrame());
    audioOutput.flush();
    await settleWrites();
    await audioOutput.captureFrame(oneSecondFrame());

    firstSocket.readyState = 3;
    firstSocket.emit('close', 1006);
    await settleWrites();

    const secondSocket = websocketState.instances[1];
    if (!secondSocket) throw new Error('FaceMode reconnect WebSocket was not created');
    expect(events).toHaveLength(1);
    expect(events[0]?.interrupted).toBe(true);
    expect(events[0]?.playbackPosition).toBeLessThan(0.2);

    await audioOutput.captureFrame(oneSecondFrame());
    await settleWrites();
    expect(secondSocket.sent[1]).toBe('{"type":"cancel_utterance","seq":3}');
    expect(secondSocket.sent[2]).toBe('{"type":"start_utterance","seq":4}');
    expect(Buffer.isBuffer(secondSocket.sent[3])).toBe(true);

    await avatar.aclose();
  });

  it('deletes the session when stopping before protocol negotiation', async () => {
    websocketState.autoStart = false;
    const avatar = new AvatarSession({ apiKey: 'facemode-key', avatarId: 'avatar-1' });
    await avatar.start(fakeAgentSession(), fakeRoom(), LIVEKIT);

    await avatar.aclose();

    expect(FaceModeAPI.prototype.deleteSession).toHaveBeenCalledWith('facemode-session-1');
  });

  it('does not delete the session after a confirmed graceful end', async () => {
    const avatar = new AvatarSession({ apiKey: 'facemode-key', avatarId: 'avatar-1' });
    const agentSession = fakeAgentSession();
    await avatar.start(agentSession, fakeRoom(), LIVEKIT);
    const audioOutput = agentSession.output.audio;
    if (!audioOutput) throw new Error('FaceMode audio output was not installed');
    await audioOutput.captureFrame(oneSecondFrame());

    await avatar.aclose();

    expect(FaceModeAPI.prototype.deleteSession).not.toHaveBeenCalled();
  });

  it('replays interruption cancel after reconnect before new speech', async () => {
    vi.spyOn(FaceModeAPI.prototype, 'reconnectSession').mockImplementation(
      async (_sessionId, room, fallback) =>
        sessionDetails({
          avatarId: 'avatar-1',
          room,
          roomName: fallback?.roomName ?? 'test-room',
        }),
    );
    const avatar = new AvatarSession({ apiKey: 'facemode-key', avatarId: 'avatar-1' });
    const agentSession = fakeAgentSession();
    await avatar.start(agentSession, fakeRoom(), LIVEKIT);
    const audioOutput = agentSession.output.audio;
    if (!audioOutput) throw new Error('FaceMode audio output was not installed');
    const firstSocket = websocketState.instances[0];
    if (!firstSocket) throw new Error('FaceMode WebSocket was not created');

    await audioOutput.captureFrame(oneSecondFrame());
    audioOutput.flush();
    await settleWrites();
    websocketState.autoStart = false;
    firstSocket.readyState = 3;
    firstSocket.emit('close', 1006);
    audioOutput.clearBuffer();
    await settleWrites();

    const secondSocket = websocketState.instances[1];
    if (!secondSocket) throw new Error('FaceMode reconnect WebSocket was not created');
    secondSocket.emit(
      'message',
      Buffer.from(
        JSON.stringify({
          type: 'started',
          session_id: 'facemode-session-1',
          server_sample_rate: 48000,
          server_channels: 1,
        }),
      ),
    );
    await settleWrites();
    expect(secondSocket.sent[1]).toBe('{"type":"cancel_utterance","seq":2}');

    await audioOutput.captureFrame(oneSecondFrame());
    await settleWrites();
    expect(secondSocket.sent[2]).toBe('{"type":"start_utterance","seq":3}');

    await avatar.aclose();
  });

  it('does not send audio when clearBuffer wins the first capture await', async () => {
    const avatar = new AvatarSession({ apiKey: 'facemode-key', avatarId: 'avatar-1' });
    const agentSession = fakeAgentSession();
    await avatar.start(agentSession, fakeRoom(), LIVEKIT);
    const audioOutput = agentSession.output.audio;
    if (!audioOutput) throw new Error('FaceMode audio output was not installed');
    const socket = websocketState.instances[0];
    if (!socket) throw new Error('FaceMode WebSocket was not created');
    const events = playbackFinishedEvents(audioOutput);

    const capture = audioOutput.captureFrame(oneSecondFrame());
    audioOutput.clearBuffer();
    await capture;
    await settleWrites();

    expect(
      socket.sent.some(
        (message) => typeof message === 'string' && message.includes('"type":"start_utterance"'),
      ),
    ).toBe(false);
    expect(socket.sent.some((message) => typeof message !== 'string')).toBe(false);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ interrupted: true, playbackPosition: 0 });

    await avatar.aclose();
  });

  it('closes the framework segment when clearBuffer interrupts capture', async () => {
    const avatar = new AvatarSession({ apiKey: 'facemode-key', avatarId: 'avatar-1' });
    const agentSession = fakeAgentSession();
    await avatar.start(agentSession, fakeRoom(), LIVEKIT);
    const audioOutput = agentSession.output.audio;
    if (!audioOutput) throw new Error('FaceMode audio output was not installed');

    await audioOutput.captureFrame(oneSecondFrame());
    audioOutput.clearBuffer();
    await audioOutput.captureFrame(oneSecondFrame());

    expect(
      (audioOutput as unknown as { capturedPlayoutSegments: number }).capturedPlayoutSegments,
    ).toBe(2);

    await avatar.aclose();
  });

  it('settles an open capture segment during stop', async () => {
    const avatar = new AvatarSession({ apiKey: 'facemode-key', avatarId: 'avatar-1' });
    const agentSession = fakeAgentSession();
    await avatar.start(agentSession, fakeRoom(), LIVEKIT);
    const audioOutput = agentSession.output.audio;
    if (!audioOutput) throw new Error('FaceMode audio output was not installed');
    const events = playbackFinishedEvents(audioOutput);

    await audioOutput.captureFrame(oneSecondFrame());
    expect(events).toHaveLength(0);
    await avatar.aclose();

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ interrupted: true });
  });
});
