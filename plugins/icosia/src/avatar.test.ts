// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { Plugin, voice } from '@livekit/agents';
import { AudioFrame, type RemoteParticipant, type Room, RoomEvent } from '@livekit/rtc-node';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { type WebSocket, WebSocketServer } from 'ws';
import {
  type AvatarError,
  AvatarSession,
  IcosiaAPIClient,
  IcosiaAudioOutput,
  IcosiaError,
  IcosiaRealtimeController,
} from './index.js';

interface MockIcosiaServer {
  baseUrl: string;
  deletedSessions: string[];
  keepaliveSessions: string[];
  wsEvents: Record<string, unknown>[];
  wsSockets: WebSocket[];
  wsHandshakeAttempts: number;
  rejectWsHandshake: boolean;
  holdSpeechDone: boolean;
  audioBytesTotal: number;
  close: () => Promise<void>;
}

async function startMockIcosiaServer(
  options: {
    initialState?: 'ready' | 'queued';
    failWsStart?: boolean;
    createSessionDelayMs?: number;
    holdSpeechDone?: boolean;
  } = {},
): Promise<MockIcosiaServer> {
  const deletedSessions: string[] = [];
  const keepaliveSessions: string[] = [];
  const wsEvents: Record<string, unknown>[] = [];
  const wsSockets: WebSocket[] = [];
  let wsHandshakeAttempts = 0;
  let rejectWsHandshake = false;
  let holdSpeechDone = options.holdSpeechDone ?? false;
  let audioBytesTotal = 0;
  let sessionGetCalls = 0;

  const httpServer = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? '/';
    const sendJson = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (req.method === 'GET' && url === '/v1/avatars') {
      sendJson(200, {
        avatars: [
          { id: 'av_pending', status: 'processing' },
          { id: 'av_ready_1', status: 'ready' },
        ],
      });
      return;
    }

    if (req.method === 'POST' && url === '/v1/sessions') {
      const respond = () =>
        sendJson(200, {
          id: 'ses_live_1',
          state: options.initialState ?? 'ready',
          quality: '720p',
        });
      if (options.createSessionDelayMs) {
        setTimeout(respond, options.createSessionDelayMs);
      } else {
        respond();
      }
      return;
    }

    if (req.method === 'GET' && url === '/v1/sessions/ses_live_1') {
      sessionGetCalls++;
      sendJson(200, {
        id: 'ses_live_1',
        state: sessionGetCalls >= 1 ? 'ready' : 'queued',
        quality: '720p',
      });
      return;
    }

    if (req.method === 'POST' && url === '/v1/sessions/ses_live_1/keepalive') {
      keepaliveSessions.push('ses_live_1');
      sendJson(200, { ok: true });
      return;
    }

    if (req.method === 'DELETE' && url === '/v1/sessions/ses_live_1') {
      deletedSessions.push('ses_live_1');
      sendJson(200, { id: 'ses_live_1', state: 'ended' });
      return;
    }

    sendJson(404, { error: { code: 'not_found', message: 'Not found' } });
  });

  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols: (prots) => (prots.has('icosia.v1') ? 'icosia.v1' : false),
  });

  httpServer.on('upgrade', (req, socket, head) => {
    wsHandshakeAttempts++;
    if (rejectWsHandshake) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wsSockets.push(ws);
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          audioBytesTotal += (data as Buffer).byteLength;
          return;
        }
        const ev = JSON.parse(data.toString()) as Record<string, unknown>;
        wsEvents.push(ev);
        const eventName = String(ev.event ?? '');
        const id = String(ev.id ?? '');

        if (eventName === 'session.start') {
          if (options.failWsStart) {
            ws.send(
              JSON.stringify({
                event: 'error',
                id,
                code: 'start_failed',
                message: 'Failed to boot avatar',
              }),
            );
            return;
          }
          ws.send(
            JSON.stringify({
              event: 'session.ready',
              avatar: 'av_ready_1',
              resolution: '720x1280',
              output: '720x1280',
              fps: 25,
              cut_insert: true,
            }),
          );
        } else if (eventName === 'drive.speech.audio.start') {
          ws.send(JSON.stringify({ event: 'command.accepted', id }));
        } else if (eventName === 'drive.speech.audio.end') {
          if (!holdSpeechDone) {
            ws.send(JSON.stringify({ event: 'command.done', id }));
          }
        } else if (eventName === 'session.end') {
          ws.close(1000, 'ended');
        } else {
          ws.send(JSON.stringify({ event: 'command.accepted', id }));
        }
      });
    });
  });

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    deletedSessions,
    keepaliveSessions,
    wsEvents,
    wsSockets,
    get wsHandshakeAttempts() {
      return wsHandshakeAttempts;
    },
    get rejectWsHandshake() {
      return rejectWsHandshake;
    },
    set rejectWsHandshake(val: boolean) {
      rejectWsHandshake = val;
    },
    get holdSpeechDone() {
      return holdSpeechDone;
    },
    set holdSpeechDone(val: boolean) {
      holdSpeechDone = val;
    },
    get audioBytesTotal() {
      return audioBytesTotal;
    },
    close: async () => {
      for (const sock of wsSockets) {
        try {
          sock.terminate();
        } catch {
          // ignore
        }
      }
      wss.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

class StubAudioOutput extends voice.AudioOutput {
  capturedFrames = 0;
  flushedCount = 0;
  deferFinish = false;

  override async captureFrame(frame: AudioFrame): Promise<void> {
    await super.captureFrame(frame);
    this.capturedFrames++;
    if (this.capturedFrames === 1) {
      this.onPlaybackStarted(Date.now());
    }
  }

  override flush(): void {
    super.flush();
    this.flushedCount++;
    if (!this.deferFinish) {
      this.onPlaybackFinished({ playbackPosition: 0.02, interrupted: false });
    }
  }

  clearBuffer(): void {
    if (this.pendingPlayoutSegments > 0) {
      super.flush();
      this.onPlaybackFinished({ playbackPosition: 0.01, interrupted: true });
    }
  }
}

class WrapperAudioOutput extends voice.AudioOutput {
  constructor(nextInChain: voice.AudioOutput) {
    super(nextInChain.sampleRate, nextInChain, { pause: true });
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

function createFakeAgentSession(initialAudio: voice.AudioOutput | null = null) {
  const emitter = new EventEmitter();
  const session = Object.assign(emitter, {
    _started: false,
    output: {
      audio: initialAudio,
    },
  });
  return session as unknown as voice.AgentSession;
}

function createFakeRoom(name = 'test-room', connected = false) {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    name,
    isConnected: connected,
    remoteParticipants: new Map<string, RemoteParticipant>(),
  }) as unknown as Room & {
    isConnected: boolean;
    remoteParticipants: Map<string, RemoteParticipant>;
    emit: EventEmitter['emit'];
  };
}

describe('AvatarSession', () => {
  const servers: MockIcosiaServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
  });

  it('registers the icosia plugin with LiveKit Agents', () => {
    const registered = Plugin.registeredPlugins.some(
      (p) => p.package === '@livekit/agents-plugin-icosia' && p.title === 'icosia',
    );
    expect(registered).toBe(true);
  });

  it('starts avatar session, streams audio, runs director commands, and restores audio on aclose', async () => {
    const srv = await startMockIcosiaServer({ initialState: 'queued' });
    servers.push(srv);

    const previousAudio = new StubAudioOutput();
    const agentSession = createFakeAgentSession(previousAudio);
    const room = createFakeRoom('demo-room');

    const avatar = new AvatarSession({
      apiKey: 'ico_test_avatar_key',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    const ready = await avatar.start(agentSession, room, {
      livekitUrl: 'wss://lk.example.com',
      livekitApiKey: 'devkey',
      livekitApiSecret: 'devsecret_123456789012345678901234567890',
    });

    expect(ready.avatar).toBe('av_ready_1');
    expect(avatar.sessionId).toBe('ses_live_1');
    expect(avatar.provider).toBe('icosia');
    expect(avatar.avatarIdentity).toBe('ico-avatar');
    expect(agentSession.output.audio).toBe(avatar.audioOutput);

    // Verify LiveKit BYO output payload was sent in session.start
    const startEv = srv.wsEvents.find((e) => e.event === 'session.start');
    expect(startEv?.references).toEqual([{ role: 'identity', asset: 'av_ready_1' }]);
    const outputs = startEv?.outputs as Array<Record<string, unknown>>;
    expect(outputs[0]?.type).toBe('livekit');
    expect(outputs[0]?.url).toBe('wss://lk.example.com');
    expect(outputs[0]?.identity).toBe('ico-avatar');
    expect(typeof outputs[0]?.token).toBe('string');

    // Verify standalone LiveKit token sets participant kind to 'agent'
    const tokenParts = String(outputs[0]?.token).split('.');
    const jwtPayload = JSON.parse(Buffer.from(tokenParts[1]!, 'base64url').toString('utf8')) as {
      kind?: string;
    };
    expect(jwtPayload.kind).toBe('agent');

    // Stream an audio segment through IcosiaAudioOutput
    const frame = new AudioFrame(new Int16Array(480).fill(100), 24_000, 1, 480);
    await avatar.audioOutput!.captureFrame(frame);
    avatar.audioOutput!.flush();
    const playout = await avatar.audioOutput!.waitForPlayout();
    expect(playout.interrupted).toBe(false);
    expect(playout.playbackPosition).toBeGreaterThan(0);
    expect(srv.audioBytesTotal).toBe(960);

    // Interrupt an active clip
    await avatar.audioOutput!.captureFrame(frame);
    avatar.audioOutput!.clearBuffer();
    const interrupted = await avatar.audioOutput!.waitForPlayout();
    expect(interrupted.interrupted).toBe(true);

    // Director commands
    await avatar.setState('listening', { intensity: 'subtle' });
    await avatar.perform({ presets: ['wave'], text: 'hello' });
    await avatar.showcaseProduct('pr_bottle', { holdWindows: 3 });
    await avatar.setPose({ keyframe: 'kf_1' });
    await avatar.resetAnchor();
    await avatar.interrupt({ mode: 'soft', fadeMs: 80 });

    expect(srv.wsEvents.some((e) => e.event === 'intervene.state')).toBe(true);
    expect(srv.wsEvents.some((e) => e.event === 'intervene.perform')).toBe(true);
    expect(srv.wsEvents.some((e) => e.event === 'anchor.set')).toBe(true);
    expect(srv.wsEvents.some((e) => e.event === 'anchor.reset')).toBe(true);
    expect(srv.wsEvents.some((e) => e.event === 'intervene.interrupt')).toBe(true);

    // Close and verify restoration + DELETE /v1/sessions/{id}
    await avatar.aclose();
    expect(agentSession.output.audio).toBe(previousAudio);
    expect(srv.deletedSessions).toEqual(['ses_live_1']);

    // Idempotent second close
    await avatar.aclose();
    expect(srv.deletedSessions).toEqual(['ses_live_1']);
  });

  it('rolls back and deletes the remote ICOSIA session if session.start fails', async () => {
    const srv = await startMockIcosiaServer({ failWsStart: true });
    servers.push(srv);

    const previousAudio = new StubAudioOutput();
    const agentSession = createFakeAgentSession(previousAudio);
    const room = createFakeRoom('rollback-room');

    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_rollback_key',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    await expect(
      avatar.start(agentSession, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      }),
    ).rejects.toThrow(IcosiaError);

    expect(srv.deletedSessions).toEqual(['ses_live_1']);
    expect(agentSession.output.audio).toBe(previousAudio);
    expect(avatar.sessionId).toBeNull();
  });

  it('delegates audio back to previous sink when wrapped (e.g. by RoomIO) after teardown', async () => {
    const srv = await startMockIcosiaServer();
    servers.push(srv);

    const previousAudio = new StubAudioOutput();
    const agentSession = createFakeAgentSession(previousAudio);
    const room = createFakeRoom('wrapped-room');

    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_wrapped_key',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    await avatar.start(agentSession, room, {
      livekitUrl: 'wss://lk.example.com',
      livekitApiKey: 'devkey',
      livekitApiSecret: 'devsecret_123456789012345678901234567890',
    });

    // Simulate RoomIO wrapping avatar.audioOutput with SyncedAudioOutput / RecorderIO
    const wrapper = new WrapperAudioOutput(agentSession.output.audio!);
    agentSession.output.audio = wrapper;

    await avatar.aclose();

    // Wrapper remains installed, and subsequent replies delegate cleanly to previousAudio
    expect(agentSession.output.audio).toBe(wrapper);
    const frame = new AudioFrame(new Int16Array(480).fill(50), 24_000, 1, 480);
    await wrapper.captureFrame(frame);
    wrapper.flush();
    const playout = await wrapper.waitForPlayout();
    expect(playout.interrupted).toBe(false);
    expect(previousAudio.capturedFrames).toBe(1);
    expect(previousAudio.flushedCount).toBe(1);

    // Toggling mute (onDetached -> onAttached) preserves the fallback sink
    wrapper.onDetached();
    wrapper.onAttached();
    await wrapper.captureFrame(frame);
    wrapper.flush();
    const playoutAfterUnmute = await wrapper.waitForPlayout();
    expect(playoutAfterUnmute.interrupted).toBe(false);
    expect(previousAudio.capturedFrames).toBe(2);
    expect(previousAudio.flushedCount).toBe(2);

    // Interrupting an in-flight fallback segment while muted still settles playout
    previousAudio.deferFinish = true;
    await wrapper.captureFrame(frame);
    wrapper.flush();
    wrapper.onDetached();
    wrapper.clearBuffer();
    wrapper.onAttached();
    const interruptedPlayout = await wrapper.waitForPlayout();
    expect(interruptedPlayout.interrupted).toBe(true);

    // Subsequent reply after unmuting completes normally
    previousAudio.deferFinish = false;
    await wrapper.captureFrame(frame);
    wrapper.flush();
    const finalPlayout = await wrapper.waitForPlayout();
    expect(finalPlayout.interrupted).toBe(false);
    expect(previousAudio.capturedFrames).toBe(4);
  });

  it('does not overwrite an independently replaced audio sink on teardown', async () => {
    const srv = await startMockIcosiaServer();
    servers.push(srv);

    const previousAudio = new StubAudioOutput();
    const appCustomAudio = new StubAudioOutput();
    const agentSession = createFakeAgentSession(previousAudio);
    const room = createFakeRoom('custom-sink-room');

    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_custom_key',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    await avatar.start(agentSession, room, {
      livekitUrl: 'wss://lk.example.com',
      livekitApiKey: 'devkey',
      livekitApiSecret: 'devsecret_123456789012345678901234567890',
    });

    agentSession.output.audio = appCustomAudio;
    await avatar.aclose();
    expect(agentSession.output.audio).toBe(appCustomAudio);
  });

  it('reaps a newly allocated session if aclose() interrupts createSession()', async () => {
    const srv = await startMockIcosiaServer({ createSessionDelayMs: 60 });
    servers.push(srv);

    const agentSession = createFakeAgentSession(null);
    const room = createFakeRoom('reap-room');

    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_reap_key',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    const startPromise = avatar.start(agentSession, room, {
      livekitUrl: 'wss://lk.example.com',
      livekitApiKey: 'devkey',
      livekitApiSecret: 'devsecret_123456789012345678901234567890',
    });

    await new Promise((r) => setTimeout(r, 15));
    await avatar.aclose();
    await expect(startPromise).rejects.toThrow(IcosiaError);
    expect(srv.deletedSessions).toEqual(['ses_live_1']);
  });

  it('does not allocate a session if aclose() runs while minting the LiveKit token', async () => {
    let createCalls = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      if (String(input).endsWith('/v1/sessions') && init?.method === 'POST') {
        createCalls++;
      }
      return new Response(JSON.stringify({ id: 'ses_should_not_exist', state: 'ready' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const agentSession = createFakeAgentSession(null);
    const room = createFakeRoom('token-abort-room');
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_token_abort_key',
      baseUrl: 'https://api.icosia.ai',
      keepaliveIntervalMs: 0,
      fetch: mockFetch,
    });

    const startPromise = avatar.start(agentSession, room, {
      livekitUrl: 'wss://lk.example.com',
      livekitApiKey: 'devkey',
      livekitApiSecret: 'devsecret_123456789012345678901234567890',
    });
    // Close synchronously before the async AccessToken.toJwt() resolves.
    await avatar.aclose();
    await expect(startPromise).rejects.toThrow(IcosiaError);
    expect(createCalls).toBe(0);
  });

  it('does not leave playout blocked when openAudioClip fails before a subsequent reply', async () => {
    const srv = await startMockIcosiaServer();
    servers.push(srv);

    const client = new IcosiaAPIClient({
      apiKey: 'ico_test_clip_fail_key',
      baseUrl: srv.baseUrl,
    });
    const ctrl = new IcosiaRealtimeController(client, 'ses_live_1', {
      heartbeatIntervalMs: 0,
      maxReconnectAttempts: 0,
    });
    const output = new IcosiaAudioOutput(ctrl);
    const frame = new AudioFrame(new Int16Array(480).fill(10), 24_000, 1, 480);

    // Controller is not connected yet -> openAudioClip rejects
    await expect(output.captureFrame(frame)).rejects.toThrow(IcosiaError);
    output.flush();
    expect(output.pendingPlayoutSegments).toBe(0);
    await output.waitForPlayout();

    // Connect controller -> subsequent reply succeeds and settles cleanly
    await ctrl.startAvatar({ avatarId: 'av_ready_1' });
    await output.captureFrame(frame);
    output.flush();
    const playout = await output.waitForPlayout();
    expect(playout.interrupted).toBe(false);
    expect(output.pendingPlayoutSegments).toBe(0);

    await output.aclose();
    await ctrl.aclose();
  });

  it('falls back to room audio and emits error when control WebSocket reconnects are exhausted', async () => {
    const srv = await startMockIcosiaServer();
    servers.push(srv);

    const previousAudio = new StubAudioOutput();
    const agentSession = createFakeAgentSession(previousAudio);
    const room = createFakeRoom('ws-drop-room', true);

    const avatarErrors: AvatarError[] = [];
    const sessionErrors: Array<{ type: string; error: AvatarError; source: unknown }> = [];
    const sessionCloses: unknown[] = [];

    agentSession.on(voice.AgentSessionEventTypes.Error, (ev) =>
      sessionErrors.push(ev as unknown as { type: string; error: AvatarError; source: unknown }),
    );
    agentSession.on(voice.AgentSessionEventTypes.Close, (ev) => sessionCloses.push(ev));

    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_ws_drop_key',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });
    avatar.on('error', (err) => avatarErrors.push(err));

    await avatar.start(agentSession, room, {
      livekitUrl: 'wss://lk.example.com',
      livekitApiKey: 'devkey',
      livekitApiSecret: 'devsecret_123456789012345678901234567890',
    });

    // Speed up reconnect backoff for deterministic unit testing
    (
      avatar as unknown as { controller: { reconnectBaseDelayMs: number } }
    ).controller.reconnectBaseDelayMs = 10;

    // Wrap like RoomIO does in a real session
    const wrapper = new WrapperAudioOutput(agentSession.output.audio!);
    agentSession.output.audio = wrapper;

    // Reply 1 plays through the avatar
    const frame = new AudioFrame(new Int16Array(480).fill(100), 24_000, 1, 480);
    await wrapper.captureFrame(frame);
    wrapper.flush();
    const ev1 = await wrapper.waitForPlayout();
    expect(ev1.interrupted).toBe(false);
    expect(srv.audioBytesTotal).toBe(960);
    expect(previousAudio.capturedFrames).toBe(0);

    // Kill control WS and refuse all 3 reconnect attempts
    srv.rejectWsHandshake = true;
    srv.wsSockets[0]!.close(1011, 'server died');

    for (let i = 0; i < 200; i++) {
      if (sessionErrors.length > 0 && srv.deletedSessions.length > 0) break;
      await new Promise((r) => setTimeout(r, 10));
    }

    // 1 initial handshake + 3 refused reconnects
    expect(srv.wsHandshakeAttempts).toBe(4);
    expect(srv.deletedSessions).toEqual(['ses_live_1']);
    expect(avatarErrors).toHaveLength(1);
    expect(avatarErrors[0]!.reason).toBe('websocket_disconnected');
    expect(avatarErrors[0]!.recoverable).toBe(true);
    expect(avatarErrors[0]!.error).toBeInstanceOf(IcosiaError);

    expect(sessionErrors).toHaveLength(1);
    expect(sessionErrors[0]!.source).toBe(avatar);
    expect(sessionErrors[0]!.error).toBe(avatarErrors[0]);
    expect(sessionCloses).toHaveLength(0);

    // Replies 2..4 route cleanly to the restored room audio sink
    for (let idx = 0; idx < 3; idx++) {
      await wrapper.captureFrame(frame);
      wrapper.flush();
      const ev = await wrapper.waitForPlayout();
      expect(ev.interrupted).toBe(false);
      expect(previousAudio.capturedFrames).toBe(idx + 1);
    }
    expect(srv.audioBytesTotal).toBe(960);

    await avatar.aclose();
  });

  it('falls back immediately on policy close (code 1008) without retrying', async () => {
    const srv = await startMockIcosiaServer();
    servers.push(srv);

    const previousAudio = new StubAudioOutput();
    const agentSession = createFakeAgentSession(previousAudio);
    const room = createFakeRoom('ws-1008-room', true);

    const avatarErrors: AvatarError[] = [];
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_1008_key',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });
    avatar.on('error', (err) => avatarErrors.push(err));

    await avatar.start(agentSession, room, {
      livekitUrl: 'wss://lk.example.com',
      livekitApiKey: 'devkey',
      livekitApiSecret: 'devsecret_123456789012345678901234567890',
    });

    srv.wsSockets[0]!.close(1008, 'policy violation');

    for (let i = 0; i < 100; i++) {
      if (avatarErrors.length > 0) break;
      await new Promise((r) => setTimeout(r, 10));
    }

    expect(srv.wsHandshakeAttempts).toBe(1);
    expect(agentSession.output.audio).toBe(previousAudio);
    expect(avatarErrors).toHaveLength(1);
    expect(avatarErrors[0]!.reason).toBe('websocket_disconnected');

    await avatar.aclose();
  });

  it('falls back to room audio and emits error when avatar participant leaves while WS stays up', async () => {
    const srv = await startMockIcosiaServer();
    servers.push(srv);

    const previousAudio = new StubAudioOutput();
    const agentSession = createFakeAgentSession(previousAudio);
    const room = createFakeRoom('participant-left-room', true);
    const avatarParticipant = { identity: 'ico-avatar' } as RemoteParticipant;
    const callerParticipant = { identity: 'caller-1' } as RemoteParticipant;
    room.remoteParticipants.set(avatarParticipant.identity, avatarParticipant);
    room.remoteParticipants.set(callerParticipant.identity, callerParticipant);

    const avatarErrors: AvatarError[] = [];
    const sessionErrors: Array<{ type: string; error: AvatarError; source: unknown }> = [];
    const sessionCloses: unknown[] = [];

    agentSession.on(voice.AgentSessionEventTypes.Error, (ev) =>
      sessionErrors.push(ev as unknown as { type: string; error: AvatarError; source: unknown }),
    );
    agentSession.on(voice.AgentSessionEventTypes.Close, (ev) => sessionCloses.push(ev));

    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_participant_left_key',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });
    avatar.on('error', (err) => avatarErrors.push(err));

    await avatar.start(agentSession, room, {
      livekitUrl: 'wss://lk.example.com',
      livekitApiKey: 'devkey',
      livekitApiSecret: 'devsecret_123456789012345678901234567890',
    });

    const wrapper = new WrapperAudioOutput(agentSession.output.audio!);
    agentSession.output.audio = wrapper;

    // Reply 1 plays through the avatar
    const frame = new AudioFrame(new Int16Array(480).fill(100), 24_000, 1, 480);
    await wrapper.captureFrame(frame);
    wrapper.flush();
    const ev1 = await wrapper.waitForPlayout();
    expect(ev1.interrupted).toBe(false);
    expect(srv.audioBytesTotal).toBe(960);

    // Unrelated participant leaving must NOT trigger fallback
    room.remoteParticipants.delete(callerParticipant.identity);
    room.emit(RoomEvent.ParticipantDisconnected, callerParticipant);
    expect(avatarErrors).toHaveLength(0);

    // Rejoined avatar participant (new object in remoteParticipants) must NOT trigger fallback
    const rejoined = { identity: 'ico-avatar' } as RemoteParticipant;
    room.remoteParticipants.set(rejoined.identity, rejoined);
    room.emit(RoomEvent.ParticipantDisconnected, avatarParticipant);
    expect(avatarErrors).toHaveLength(0);

    // Avatar leaves while control WS is still up and accepting audio
    room.remoteParticipants.delete(rejoined.identity);
    room.emit(RoomEvent.ParticipantDisconnected, rejoined);

    expect(avatarErrors).toHaveLength(1);
    expect(avatarErrors[0]!.reason).toBe('participant_disconnected');
    expect(avatarErrors[0]!.recoverable).toBe(true);
    expect(sessionErrors).toHaveLength(1);
    expect(sessionErrors[0]!.source).toBe(avatar);
    expect(sessionErrors[0]!.error).toBe(avatarErrors[0]);
    expect(sessionCloses).toHaveLength(0);

    // Replies 2..4 route cleanly to room audio immediately
    for (let idx = 0; idx < 3; idx++) {
      await wrapper.captureFrame(frame);
      wrapper.flush();
      const ev = await wrapper.waitForPlayout();
      expect(ev.interrupted).toBe(false);
      expect(previousAudio.capturedFrames).toBe(idx + 1);
    }
    expect(srv.audioBytesTotal).toBe(960);

    for (let i = 0; i < 100; i++) {
      if (srv.deletedSessions.length > 0) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(srv.deletedSessions).toEqual(['ses_live_1']);

    await avatar.aclose();
  });

  it('does not throw with zero error listeners, and does not emit error on intentional aclose or room disconnect', async () => {
    const srv = await startMockIcosiaServer();
    servers.push(srv);

    // 1. No error listeners attached when avatar leaves -> must not throw unhandled EventEmitter error
    const prev1 = new StubAudioOutput();
    const session1 = createFakeAgentSession(prev1);
    const room1 = createFakeRoom('no-listener-room', true);
    const avatar1 = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_no_listener_key',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });
    await avatar1.start(session1, room1, {
      livekitUrl: 'wss://lk.example.com',
      livekitApiKey: 'devkey',
      livekitApiSecret: 'devsecret_123456789012345678901234567890',
    });
    expect(() =>
      room1.emit(RoomEvent.ParticipantDisconnected, { identity: 'ico-avatar' }),
    ).not.toThrow();
    expect(session1.output.audio).toBe(prev1);
    await avatar1.aclose();

    // 2. Intentional aclose() emits no error
    const prev2 = new StubAudioOutput();
    const session2 = createFakeAgentSession(prev2);
    const room2 = createFakeRoom('aclose-no-err-room', true);
    const errors2: unknown[] = [];
    session2.on(voice.AgentSessionEventTypes.Error, (e) => errors2.push(e));
    const avatar2 = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_aclose_key',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });
    avatar2.on('error', (e) => errors2.push(e));
    await avatar2.start(session2, room2, {
      livekitUrl: 'wss://lk.example.com',
      livekitApiKey: 'devkey',
      livekitApiSecret: 'devsecret_123456789012345678901234567890',
    });
    await avatar2.aclose();
    room2.emit(RoomEvent.ParticipantDisconnected, { identity: 'ico-avatar' });
    expect(errors2).toHaveLength(0);

    // 3. Room disconnect before participant_disconnected emits no avatar-lost error
    const prev3 = new StubAudioOutput();
    const session3 = createFakeAgentSession(prev3);
    const room3 = createFakeRoom('room-disconnect-room', true);
    const errors3: unknown[] = [];
    session3.on(voice.AgentSessionEventTypes.Error, (e) => errors3.push(e));
    const avatar3 = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_room_dc_key',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });
    avatar3.on('error', (e) => errors3.push(e));
    await avatar3.start(session3, room3, {
      livekitUrl: 'wss://lk.example.com',
      livekitApiKey: 'devkey',
      livekitApiSecret: 'devsecret_123456789012345678901234567890',
    });
    room3.isConnected = false;
    room3.emit(RoomEvent.Disconnected);
    room3.emit(RoomEvent.ParticipantDisconnected, { identity: 'ico-avatar' });
    expect(errors3).toHaveLength(0);
    await avatar3.aclose();
  });

  it('settles in-flight playout when avatar disconnects mid-speech and routes next reply to room audio', async () => {
    const srv = await startMockIcosiaServer({ holdSpeechDone: true });
    servers.push(srv);

    const previousAudio = new StubAudioOutput();
    const agentSession = createFakeAgentSession(previousAudio);
    const room = createFakeRoom('mid-speech-room', true);
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_mid_speech_key',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    await avatar.start(agentSession, room, {
      livekitUrl: 'wss://lk.example.com',
      livekitApiKey: 'devkey',
      livekitApiSecret: 'devsecret_123456789012345678901234567890',
    });

    const wrapper = new WrapperAudioOutput(agentSession.output.audio!);
    agentSession.output.audio = wrapper;

    const frame = new AudioFrame(new Int16Array(480).fill(100), 24_000, 1, 480);
    await wrapper.captureFrame(frame);
    wrapper.flush();

    // Avatar leaves while reply 1 is awaiting command.done
    room.emit(RoomEvent.ParticipantDisconnected, { identity: 'ico-avatar' });
    const ev1 = await wrapper.waitForPlayout();
    expect(ev1.interrupted).toBe(true);

    // Reply 2 plays out cleanly on room audio
    await wrapper.captureFrame(frame);
    wrapper.flush();
    const ev2 = await wrapper.waitForPlayout();
    expect(ev2.interrupted).toBe(false);
    expect(previousAudio.capturedFrames).toBe(1);

    await avatar.aclose();
  });
});
