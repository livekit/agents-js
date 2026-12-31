// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  FlushSentinel,
  JobContext,
  JobProcess,
  Plugin,
  llm,
  log,
  runWithJobContextAsync,
  voice,
} from '@livekit/agents';
import {
  AudioFrame,
  AudioResampler,
  AudioSource,
  type LocalAudioTrack,
  type RemoteParticipant,
  type RemoteTrackPublication,
  type Room,
  RoomEvent,
  TrackKind,
  type TrackPublishOptions,
} from '@livekit/rtc-node';
import { RoomServiceClient } from 'livekit-server-sdk';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ReadableStream, type ReadableStreamDefaultController } from 'node:stream/web';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type WebSocket, WebSocketServer } from 'ws';
import {
  type AvatarError,
  AvatarSession,
  IcosiaAPIClient,
  IcosiaAudioOutput,
  IcosiaError,
  IcosiaRealtimeController,
} from './index.js';
import * as icosiaLogModule from './log.js';

interface MockIcosiaServer {
  baseUrl: string;
  deletedSessions: string[];
  keepaliveSessions: string[];
  wsEvents: Record<string, unknown>[];
  wsSockets: WebSocket[];
  wsTimelines: Map<
    WebSocket,
    Array<{ kind: 'json'; event: Record<string, unknown> } | { kind: 'binary'; bytes: number }>
  >;
  wsHandshakeAttempts: number;
  rejectWsHandshake: boolean;
  holdSpeechDone: boolean;
  audioBytesTotal: number;
  emitAccepted: (ws: WebSocket, clipId: string) => void;
  emitOnAir: (
    ws: WebSocket,
    clipId: string,
    fields?: { latency_s?: number; stream_s?: number },
  ) => void;
  emitDone: (ws: WebSocket, clipId: string, fields?: Record<string, unknown>) => void;
  close: () => Promise<void>;
}

const realSetTimeout = globalThis.setTimeout;

async function waitUntil(check: () => boolean, timeoutMs = 10_000): Promise<void> {
  for (let i = 0; i < 20; i++) {
    if (check()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (check()) return;
    await new Promise<void>((resolve) => realSetTimeout(resolve, 2));
  }
  throw new Error('waitUntil condition not met');
}

async function finishUnderFakeTimers<T>(promise: Promise<T>, timeoutMs = 10_000): Promise<T> {
  let done = false;
  const tracked = promise.finally(() => {
    done = true;
  });
  const deadline = performance.now() + timeoutMs;
  let ticks = 0;
  while (!done && performance.now() < deadline) {
    if (ticks < 20) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    } else {
      await new Promise<void>((resolve) => realSetTimeout(resolve, 2));
    }
    ticks++;
    if (!done) {
      await vi.advanceTimersByTimeAsync(20);
    }
  }
  return tracked;
}

const mockRoomsByName = new Map<
  string,
  {
    isConnected: boolean;
    remoteParticipants: Map<string, RemoteParticipant>;
    emit: EventEmitter['emit'];
  }
>();
let mockAvatarJoinSeq = 0;

async function startMockIcosiaServer(
  options: {
    initialState?: 'ready' | 'queued';
    failWsStart?: boolean;
    createSessionDelayMs?: number;
    holdSpeechDone?: boolean;
    holdAudioAccepted?: boolean;
    autoJoin?: boolean;
    onAirDelayMs?: number;
    onAirLatencyS?: number;
    onAudioStart?: (ws: WebSocket, clipId: string, ev: Record<string, unknown>) => void;
    onSessionReadySent?: (ws: WebSocket) => void;
    onSessionStart?: (
      attempt: number,
      ws: WebSocket,
      ev: Record<string, unknown>,
    ) => 'ready' | 'hold' | 'error';
  } = {},
): Promise<MockIcosiaServer> {
  const deletedSessions: string[] = [];
  const keepaliveSessions: string[] = [];
  const wsEvents: Record<string, unknown>[] = [];
  const wsSockets: WebSocket[] = [];
  const wsTimelines = new Map<
    WebSocket,
    Array<{ kind: 'json'; event: Record<string, unknown> } | { kind: 'binary'; bytes: number }>
  >();
  const autoJoinedRooms = new WeakSet<object>();
  let wsHandshakeAttempts = 0;
  let sessionStartAttempts = 0;
  let rejectWsHandshake = false;
  let holdSpeechDone = options.holdSpeechDone ?? false;
  let audioBytesTotal = 0;
  let sessionGetCalls = 0;
  const scheduledTimers = new Set<ReturnType<typeof setTimeout>>();

  const emitAccepted = (ws: WebSocket, clipId: string) => {
    if (ws.readyState !== ws.OPEN) return;
    ws.send(JSON.stringify({ event: 'command.accepted', id: clipId }));
  };

  const emitOnAir = (
    ws: WebSocket,
    clipId: string,
    fields: { latency_s?: number; stream_s?: number } = {},
  ) => {
    if (ws.readyState !== ws.OPEN) return;
    const payload: Record<string, unknown> = {
      event: 'command.on_air',
      id: clipId,
      stream_s: fields.stream_s ?? 1.0,
    };
    if (fields.latency_s !== undefined) {
      payload.latency_s = fields.latency_s;
    }
    ws.send(JSON.stringify(payload));
  };

  const emitDone = (ws: WebSocket, clipId: string, fields: Record<string, unknown> = {}) => {
    if (ws.readyState !== ws.OPEN) return;
    ws.send(JSON.stringify({ event: 'command.done', id: clipId, ...fields }));
  };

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
      const timeline: Array<
        { kind: 'json'; event: Record<string, unknown> } | { kind: 'binary'; bytes: number }
      > = [];
      wsTimelines.set(ws, timeline);
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          const byteLength = (data as Buffer).byteLength;
          audioBytesTotal += byteLength;
          timeline.push({ kind: 'binary', bytes: byteLength });
          return;
        }
        const ev = JSON.parse(data.toString()) as Record<string, unknown>;
        wsEvents.push(ev);
        timeline.push({ kind: 'json', event: ev });
        const eventName = String(ev.event ?? '');
        const id = String(ev.id ?? '');

        if (eventName === 'session.start') {
          sessionStartAttempts++;
          const action = options.onSessionStart
            ? options.onSessionStart(sessionStartAttempts, ws, ev)
            : options.failWsStart
              ? 'error'
              : 'ready';
          if (action === 'error') {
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
          if (action === 'hold') {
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
          options.onSessionReadySent?.(ws);
          if (options.autoJoin !== false) {
            const outputs = Array.isArray(ev.outputs)
              ? (ev.outputs as Array<Record<string, unknown>>)
              : [];
            const lkOut = outputs.find((o) => o?.type === 'livekit');
            const token = typeof lkOut?.token === 'string' ? lkOut.token : '';
            const identity = typeof lkOut?.identity === 'string' ? lkOut.identity : 'ico-avatar';
            const parts = token.split('.');
            if (parts.length === 3) {
              try {
                const claims = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as {
                  video?: { room?: string };
                };
                const targetRoom = claims.video?.room
                  ? mockRoomsByName.get(claims.video.room)
                  : undefined;
                if (targetRoom && targetRoom.isConnected && !autoJoinedRooms.has(targetRoom)) {
                  autoJoinedRooms.add(targetRoom);
                  emitAvatarJoinAndVideo(targetRoom, identity, `PA_mock_${++mockAvatarJoinSeq}`);
                }
              } catch {
                // Ignore malformed test tokens
              }
            }
          }
        } else if (eventName === 'drive.speech.audio.start') {
          if (!options.holdAudioAccepted) {
            ws.send(JSON.stringify({ event: 'command.accepted', id }));
          }
          options.onAudioStart?.(ws, id, ev);
          if (options.onAirDelayMs !== undefined) {
            const delayMs = options.onAirDelayMs;
            const latencyS = options.onAirLatencyS;
            const timer = setTimeout(() => {
              scheduledTimers.delete(timer);
              emitOnAir(ws, id, latencyS !== undefined ? { latency_s: latencyS } : {});
            }, delayMs);
            timer.unref?.();
            scheduledTimers.add(timer);
          }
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
    wsTimelines,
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
    emitAccepted,
    emitOnAir,
    emitDone,
    close: async () => {
      for (const timer of scheduledTimers) {
        clearTimeout(timer);
      }
      scheduledTimers.clear();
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
  const room = Object.assign(emitter, {
    name,
    isConnected: connected,
    remoteParticipants: new Map<string, RemoteParticipant>(),
  }) as unknown as Room & {
    isConnected: boolean;
    remoteParticipants: Map<string, RemoteParticipant>;
    emit: EventEmitter['emit'];
  };
  mockRoomsByName.set(name, room);
  return room;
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
    const avatarParticipant = {
      identity: 'ico-avatar',
      sid: 'PA_avatar_existing',
      info: { kind: 4 },
      attributes: {},
      trackPublications: new Map(),
    } as unknown as RemoteParticipant;
    const callerParticipant = {
      identity: 'caller-1',
      sid: 'PA_caller_1',
      info: { kind: 0 },
      attributes: {},
      trackPublications: new Map(),
    } as unknown as RemoteParticipant;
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
    const rejoined = {
      identity: 'ico-avatar',
      sid: 'PA_avatar_rejoined',
      info: { kind: 4 },
      attributes: {},
      trackPublications: new Map(),
    } as unknown as RemoteParticipant;
    const currentAvatar = room.remoteParticipants.get('ico-avatar')!;
    room.remoteParticipants.set(rejoined.identity, rejoined);
    room.emit(RoomEvent.ParticipantDisconnected, currentAvatar);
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
    expect(() => emitAvatarDisconnect(room1)).not.toThrow();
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
    emitAvatarDisconnect(room);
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

function createRealSessionRoom(
  name = 'real-session-room',
  options?: {
    publishTrack?: ReturnType<typeof vi.fn>;
    unpublishTrack?: ReturnType<typeof vi.fn>;
    connected?: boolean;
  },
) {
  const emitter = new EventEmitter();
  const publishedTracks: Array<{ track: LocalAudioTrack; opts?: TrackPublishOptions }> = [];
  const publishTrack =
    options?.publishTrack ??
    vi.fn(async (track: LocalAudioTrack, opts?: TrackPublishOptions) => {
      publishedTracks.push({ track, opts });
      return {
        sid: `TR_room_${publishedTracks.length}`,
        waitForSubscription: vi.fn(async () => {}),
      };
    });
  const unpublishTrack = options?.unpublishTrack ?? vi.fn(async () => {});

  const room = Object.assign(emitter, {
    name,
    isConnected: options?.connected ?? true,
    remoteParticipants: new Map<string, RemoteParticipant>(),
    localParticipant: {
      identity: 'agent-local',
      publishTrack,
      unpublishTrack,
      setAttributes: vi.fn(async () => {}),
      publishTranscription: vi.fn(async () => {}),
      streamText: vi.fn(async () => ({
        write: vi.fn(async () => {}),
        close: vi.fn(async () => {}),
      })),
    },
    registerTextStreamHandler: vi.fn(),
    unregisterTextStreamHandler: vi.fn(),
    registerByteStreamHandler: vi.fn(),
    unregisterByteStreamHandler: vi.fn(),
  });

  const typedRoom = room as unknown as Room & {
    isConnected: boolean;
    remoteParticipants: Map<string, RemoteParticipant>;
    emit: EventEmitter['emit'];
  };
  mockRoomsByName.set(name, typedRoom);

  return {
    room: typedRoom,
    publishedTracks,
    publishTrack,
    unpublishTrack,
  };
}

describe('AvatarSession real AgentSession + RoomIO fallback', () => {
  const servers: MockIcosiaServer[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
  });

  it('README order (avatar.start before session.start): falls back to RoomIO audio track on avatar disconnect and delivers next reply frames', async () => {
    const srv = await startMockIcosiaServer();
    servers.push(srv);

    const { room, publishTrack, unpublishTrack } = createRealSessionRoom('readme-order-room');
    const capturedBySource: AudioFrame[] = [];
    vi.spyOn(AudioSource.prototype, 'captureFrame').mockImplementation(async (frame) => {
      capturedBySource.push(frame);
    });
    vi.spyOn(AudioSource.prototype, 'waitForPlayout').mockResolvedValue(undefined);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_readme_order_key',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });
    const avatarErrors: AvatarError[] = [];
    avatar.on('error', (err) => avatarErrors.push(err));
    const warnSpy = vi.fn();
    vi.spyOn(icosiaLogModule, 'log').mockReturnValue({
      warn: warnSpy,
      debug: vi.fn(),
      info: vi.fn(),
      error: vi.fn(),
    } as unknown as ReturnType<typeof icosiaLogModule.log>);

    try {
      // README order: avatar.start BEFORE session.start
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      // RoomIO wrapped avatar.audioOutput with SyncedAudioOutput and did NOT publish a room track yet
      const wrappedOutput = session.output.audio!;
      expect(wrappedOutput).not.toBe(avatar.audioOutput);
      expect(publishTrack).not.toHaveBeenCalled();

      // Reply 1 plays through ICOSIA avatar
      const frame1 = new AudioFrame(new Int16Array(480).fill(111), 24_000, 1, 480);
      await wrappedOutput.captureFrame(frame1);
      wrappedOutput.flush();
      const ev1 = await wrappedOutput.waitForPlayout();
      expect(ev1.interrupted).toBe(false);
      expect(srv.audioBytesTotal).toBe(960);
      expect(capturedBySource).toHaveLength(0);

      // Avatar participant leaves unexpectedly
      emitAvatarDisconnect(room);

      expect(avatarErrors).toHaveLength(1);
      expect(avatarErrors[0]!.recoverable).toBe(true);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.objectContaining({ fallbackRestored: true }),
        'ICOSIA avatar lost; restored audio output',
      );

      // Wrapper chain (transcription synchronizer) is preserved
      expect(session.output.audio).toBe(wrappedOutput);

      await vi.waitFor(() => {
        expect(publishTrack).toHaveBeenCalledTimes(1);
      });

      // Reply 2 frames reach the RoomIO participant audio track
      const frame2 = new AudioFrame(new Int16Array(480).fill(222), 24_000, 1, 480);
      await wrappedOutput.captureFrame(frame2);
      wrappedOutput.flush();
      const ev2 = await wrappedOutput.waitForPlayout();
      expect(ev2.interrupted).toBe(false);
      expect(capturedBySource).toHaveLength(1);
      expect(capturedBySource[0]).toBe(frame2);
      expect(srv.audioBytesTotal).toBe(960);
    } finally {
      await avatar.aclose();
      await session.close();
    }
    expect(unpublishTrack).toHaveBeenCalledWith('TR_room_1');
  });

  it('README order: recovers audio to RoomIO track after intentional avatar.aclose() while session continues', async () => {
    const srv = await startMockIcosiaServer();
    servers.push(srv);

    const { room, publishTrack } = createRealSessionRoom('intentional-aclose-room');
    const capturedBySource: AudioFrame[] = [];
    vi.spyOn(AudioSource.prototype, 'captureFrame').mockImplementation(async (frame) => {
      capturedBySource.push(frame);
    });
    vi.spyOn(AudioSource.prototype, 'waitForPlayout').mockResolvedValue(undefined);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_aclose_fallback_key',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      const wrappedOutput = session.output.audio!;
      await avatar.aclose();

      // Wrapper chain preserved, RoomIO fallback track published
      expect(session.output.audio).toBe(wrappedOutput);
      await vi.waitFor(() => {
        expect(publishTrack).toHaveBeenCalledTimes(1);
      });

      const frame = new AudioFrame(new Int16Array(480).fill(333), 24_000, 1, 480);
      await wrappedOutput.captureFrame(frame);
      wrappedOutput.flush();
      const ev = await wrappedOutput.waitForPlayout();
      expect(ev.interrupted).toBe(false);
      expect(capturedBySource).toHaveLength(1);
      expect(capturedBySource[0]).toBe(frame);
    } finally {
      await session.close();
    }
  });

  it('README order: does not publish a fallback audio track when AgentSession is closing', async () => {
    const srv = await startMockIcosiaServer();
    servers.push(srv);

    const { room, publishTrack } = createRealSessionRoom('session-closing-room');
    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_closing_room_key',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    await avatar.start(session, room, {
      livekitUrl: 'wss://lk.example.com',
      livekitApiKey: 'devkey',
      livekitApiSecret: 'devsecret_123456789012345678901234567890',
    });
    await session.start({
      agent: new voice.Agent({ instructions: 'test' }),
      room,
      inputOptions: { audioEnabled: false, textEnabled: false },
    });

    // Trigger session.close() AND simulate concurrent avatar disconnect while session is closing
    const closePromise = session.close();
    room.emit(RoomEvent.ParticipantDisconnected, { identity: 'ico-avatar' });
    await closePromise;
    await avatar.aclose();

    expect(publishTrack).not.toHaveBeenCalled();
  });

  it('README order: does not publish audio and reports recoverable=false when outputOptions.audioEnabled is false', async () => {
    const srv = await startMockIcosiaServer();
    servers.push(srv);

    const { room, publishTrack } = createRealSessionRoom('audio-disabled-room');
    const capturedBySource: AudioFrame[] = [];
    vi.spyOn(AudioSource.prototype, 'captureFrame').mockImplementation(async (frame) => {
      capturedBySource.push(frame);
    });

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_audio_disabled_key',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });
    const avatarErrors: AvatarError[] = [];
    avatar.on('error', (err) => avatarErrors.push(err));
    const warnSpy = vi.fn();
    vi.spyOn(icosiaLogModule, 'log').mockReturnValue({
      warn: warnSpy,
      debug: vi.fn(),
      info: vi.fn(),
      error: vi.fn(),
    } as unknown as ReturnType<typeof icosiaLogModule.log>);

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
        outputOptions: { audioEnabled: false },
      });

      const wrappedOutput = session.output.audio!;
      emitAvatarDisconnect(room);

      expect(avatarErrors).toHaveLength(1);
      expect(avatarErrors[0]!.recoverable).toBe(false);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.objectContaining({ fallbackRestored: false }),
        expect.stringContaining('detached'),
      );
      expect(publishTrack).not.toHaveBeenCalled();

      // Next reply does not hang and sends no frames to RoomIO
      const frame = new AudioFrame(new Int16Array(480).fill(50), 24_000, 1, 480);
      await wrappedOutput.captureFrame(frame);
      wrappedOutput.flush();
      const ev = await wrappedOutput.waitForPlayout();
      expect(ev.interrupted).toBe(true);
      expect(capturedBySource).toHaveLength(0);
    } finally {
      await avatar.aclose();
      await session.close();
    }
  });

  it('README order: restores user pre-set audio output instead of creating a RoomIO fallback track', async () => {
    const srv = await startMockIcosiaServer();
    servers.push(srv);

    const { room, publishTrack } = createRealSessionRoom('user-preset-output-room');
    const userOutput = new StubAudioOutput();

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    session.output.audio = userOutput;

    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_preset_output_key',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });
    const avatarErrors: AvatarError[] = [];
    avatar.on('error', (err) => avatarErrors.push(err));
    const warnSpy = vi.fn();
    vi.spyOn(icosiaLogModule, 'log').mockReturnValue({
      warn: warnSpy,
      debug: vi.fn(),
      info: vi.fn(),
      error: vi.fn(),
    } as unknown as ReturnType<typeof icosiaLogModule.log>);

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      const wrappedOutput = session.output.audio!;
      emitAvatarDisconnect(room);

      expect(avatarErrors).toHaveLength(1);
      expect(avatarErrors[0]!.recoverable).toBe(true);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.objectContaining({ fallbackRestored: true }),
        'ICOSIA avatar lost; restored audio output',
      );
      expect(publishTrack).not.toHaveBeenCalled();

      const frame = new AudioFrame(new Int16Array(480).fill(77), 24_000, 1, 480);
      await wrappedOutput.captureFrame(frame);
      wrappedOutput.flush();
      const ev = await wrappedOutput.waitForPlayout();
      expect(ev.interrupted).toBe(false);
      expect(userOutput.capturedFrames).toBe(1);
    } finally {
      await avatar.aclose();
      await session.close();
    }
  });

  it('disconnect between avatar.start and session.start clears output so RoomIO creates its own ParticipantAudioOutput', async () => {
    const srv = await startMockIcosiaServer();
    servers.push(srv);

    const { room, publishTrack } = createRealSessionRoom('pre-session-disconnect-room');
    const capturedBySource: AudioFrame[] = [];
    vi.spyOn(AudioSource.prototype, 'captureFrame').mockImplementation(async (frame) => {
      capturedBySource.push(frame);
    });
    vi.spyOn(AudioSource.prototype, 'waitForPlayout').mockResolvedValue(undefined);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_pre_session_dc_key',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });
    const avatarErrors: AvatarError[] = [];
    avatar.on('error', (err) => avatarErrors.push(err));

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      expect(session.output.audio).toBe(avatar.audioOutput);

      // Disconnect BEFORE session.start()
      emitAvatarDisconnect(room);
      expect(session.output.audio).toBeNull();
      expect(avatarErrors).toHaveLength(1);
      expect(avatarErrors[0]!.recoverable).toBe(false);

      // Now session.start() runs -> RoomIO sees output.audio === null and creates ParticipantAudioOutput normally
      const remoteParticipant = {
        identity: 'user-1',
        info: { kind: 0 },
        attributes: {},
      } as unknown as RemoteParticipant;
      room.remoteParticipants.set('user-1', remoteParticipant);

      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      await vi.waitFor(() => {
        expect(publishTrack).toHaveBeenCalledTimes(1);
      });

      const frame = new AudioFrame(new Int16Array(480).fill(88), 24_000, 1, 480);
      await session.output.audio!.captureFrame(frame);
      session.output.audio!.flush();
      const ev = await session.output.audio!.waitForPlayout();
      expect(ev.interrupted).toBe(false);
      expect(capturedBySource).toHaveLength(1);
      expect(capturedBySource[0]).toBe(frame);
    } finally {
      await avatar.aclose();
      await session.close();
    }
  });

  it('logs RoomIO fallback publish failure without unhandledRejection and does not hang subsequent replies', async () => {
    const srv = await startMockIcosiaServer();
    servers.push(srv);

    const publishTrack = vi.fn(async () => {
      throw new Error('room publish failed');
    });
    const { room } = createRealSessionRoom('publish-fail-room', { publishTrack });
    const errorSpy = vi.spyOn(log(), 'error');
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_publish_fail_key',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      const wrappedOutput = session.output.audio!;
      emitAvatarDisconnect(room);

      await vi.waitFor(() => {
        expect(errorSpy).toHaveBeenCalled();
      });

      // Subsequent replies must settle instead of hanging forever
      const frame = new AudioFrame(new Int16Array(480).fill(99), 24_000, 1, 480);
      await wrappedOutput.captureFrame(frame);
      wrappedOutput.flush();
      const ev = await wrappedOutput.waitForPlayout();
      expect(ev.interrupted).toBe(true);

      await new Promise((r) => setImmediate(r));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await avatar.aclose();
      await session.close();
    }
  });

  it('disconnect after last frame is sent and before flush settles current reply and plays next reply on room audio', async () => {
    const srv = await startMockIcosiaServer();
    servers.push(srv);

    const { room, publishTrack } = createRealSessionRoom('pre-flush-disconnect-room');
    const capturedBySource: AudioFrame[] = [];
    vi.spyOn(AudioSource.prototype, 'captureFrame').mockImplementation(async (frame) => {
      capturedBySource.push(frame);
    });
    vi.spyOn(AudioSource.prototype, 'waitForPlayout').mockResolvedValue(undefined);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_preflush_dc_key',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      const wrappedOutput = session.output.audio!;

      // Reply 1: send last frame, do NOT flush yet
      const frame1 = new AudioFrame(new Int16Array(480).fill(11), 24_000, 1, 480);
      await wrappedOutput.captureFrame(frame1);
      await vi.waitFor(() => {
        expect(srv.audioBytesTotal).toBe(960);
      });

      // Avatar disconnects before flush() is called
      emitAvatarDisconnect(room);

      // Now Reply 1 calls flush() and waitForPlayout() -> must finish cleanly
      wrappedOutput.flush();
      const ev1 = await wrappedOutput.waitForPlayout();
      expect(ev1.interrupted).toBe(true);

      await vi.waitFor(() => {
        expect(publishTrack).toHaveBeenCalledTimes(1);
      });

      // Reply 2 plays out cleanly on room audio
      const frame2 = new AudioFrame(new Int16Array(480).fill(22), 24_000, 1, 480);
      await wrappedOutput.captureFrame(frame2);
      wrappedOutput.flush();
      const ev2 = await wrappedOutput.waitForPlayout();
      expect(ev2.interrupted).toBe(false);
      expect(capturedBySource).toHaveLength(1);
      expect(capturedBySource[0]).toBe(frame2);
    } finally {
      await avatar.aclose();
      await session.close();
    }
  });
});

describe('AvatarSession startup disconnect race', () => {
  const servers: MockIcosiaServer[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
  });

  it('throws IcosiaError, preserves previous audio output, and deletes remote session if control WS closes permanently right after session.ready', async () => {
    const srv = await startMockIcosiaServer({
      onSessionReadySent: (ws) => {
        ws.close(1008, 'session terminated');
      },
    });
    servers.push(srv);

    // Deterministically yield after startAvatar receives session.ready until the
    // client socket observes the 1008 close (which triggers onDisconnect before started=true).
    const origStartAvatar = IcosiaRealtimeController.prototype.startAvatar;
    vi.spyOn(IcosiaRealtimeController.prototype, 'startAvatar').mockImplementation(async function (
      this: IcosiaRealtimeController,
      opts,
    ) {
      const ready = await origStartAvatar.call(this, opts);
      await vi.waitFor(() => {
        expect((this as unknown as { disconnectNotified: boolean }).disconnectNotified).toBe(true);
      });
      return ready;
    });

    const previousAudio = new StubAudioOutput();
    const agentSession = createFakeAgentSession(previousAudio);
    const room = createFakeRoom('j3-ws-1008-room', true);

    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_j3_1008_key',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    await expect(
      avatar.start(agentSession, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      }),
    ).rejects.toThrow(/code=1008/);

    expect(agentSession.output.audio).toBe(previousAudio);
    expect(srv.deletedSessions).toEqual(['ses_live_1']);
    expect(avatar.sessionId).toBeNull();
  });

  it('throws IcosiaError, preserves previous audio output, and deletes remote session if control WS drops (1011) right after session.ready', async () => {
    const srv = await startMockIcosiaServer({
      onSessionReadySent: (ws) => {
        ws.close(1011, 'server crashed');
      },
    });
    servers.push(srv);

    const origStartAvatar = IcosiaRealtimeController.prototype.startAvatar;
    vi.spyOn(IcosiaRealtimeController.prototype, 'startAvatar').mockImplementation(async function (
      this: IcosiaRealtimeController,
      opts,
    ) {
      const ready = await origStartAvatar.call(this, opts);
      await vi.waitFor(() => {
        expect(this.isConnected).toBe(false);
      });
      return ready;
    });

    const previousAudio = new StubAudioOutput();
    const agentSession = createFakeAgentSession(previousAudio);
    const room = createFakeRoom('j3-ws-1011-room', true);

    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_j3_1011_key',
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

    expect(agentSession.output.audio).toBe(previousAudio);
    expect(srv.deletedSessions).toEqual(['ses_live_1']);
    expect(avatar.sessionId).toBeNull();
  });

  it('throws IcosiaError, preserves previous audio output, and deletes remote session if avatar participant leaves room right after session.ready', async () => {
    const room = createFakeRoom('j3-participant-left-room', true);
    const avatarParticipant = {
      identity: 'ico-avatar',
      sid: 'PA_left_right_after_ready',
      info: { kind: 4 },
      attributes: {},
      trackPublications: new Map(),
    } as unknown as RemoteParticipant;

    const srv = await startMockIcosiaServer({
      autoJoin: false,
      onSessionReadySent: () => {
        room.remoteParticipants.delete('ico-avatar');
        room.emit(RoomEvent.ParticipantDisconnected, avatarParticipant);
      },
    });
    servers.push(srv);

    const previousAudio = new StubAudioOutput();
    const agentSession = createFakeAgentSession(previousAudio);

    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_j3_part_left_key',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    await expect(
      avatar.start(agentSession, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      }),
    ).rejects.toThrow(/left the room/i);

    expect(agentSession.output.audio).toBe(previousAudio);
    expect(srv.deletedSessions).toEqual(['ses_live_1']);
    expect(avatar.sessionId).toBeNull();
  });

  it('succeeds when avatar participant has not joined the room yet at session.ready', async () => {
    const room = createFakeRoom('j3-late-join-room', true);
    const srv = await startMockIcosiaServer({
      autoJoin: false,
      onSessionReadySent: () => {
        // Avatar joins asynchronously after session.ready
        setTimeout(() => {
          emitAvatarJoinAndVideo(room, 'ico-avatar', 'PA_late_join');
        }, 15);
      },
    });
    servers.push(srv);

    const previousAudio = new StubAudioOutput();
    const agentSession = createFakeAgentSession(previousAudio);
    // remoteParticipants does NOT contain ico-avatar yet!
    expect(room.remoteParticipants.has('ico-avatar')).toBe(false);

    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_j3_late_join_key',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    const ready = await avatar.start(agentSession, room, {
      livekitUrl: 'wss://lk.example.com',
      livekitApiKey: 'devkey',
      livekitApiSecret: 'devsecret_123456789012345678901234567890',
    });

    expect(ready.avatar).toBe('av_ready_1');
    expect(agentSession.output.audio).toBe(avatar.audioOutput);
    await avatar.aclose();
  });
});

describe('AvatarSession preexisting avatar participant handling', () => {
  const servers: MockIcosiaServer[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
  });

  it('ignores preexisting avatar participant kicked during start when new avatar is already in room', async () => {
    const room = createFakeRoom('k1-old-kicked-new-present', true);
    const oldAvatar = {
      identity: 'ico-avatar',
      sid: 'PA_old_1',
      trackPublications: new Map(),
    } as unknown as RemoteParticipant;
    room.remoteParticipants.set(oldAvatar.identity, oldAvatar);

    const srv = await startMockIcosiaServer({
      autoJoin: false,
      onSessionReadySent: () => {
        emitAvatarJoinAndVideo(room, 'ico-avatar', 'PA_new_1');
        room.emit(RoomEvent.ParticipantDisconnected, oldAvatar);
      },
    });
    servers.push(srv);

    const previousAudio = new StubAudioOutput();
    const agentSession = createFakeAgentSession(previousAudio);
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_k1_case1',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    const ready = await avatar.start(agentSession, room, {
      livekitUrl: 'wss://lk.example.com',
      livekitApiKey: 'devkey',
      livekitApiSecret: 'devsecret_123456789012345678901234567890',
    });
    expect(ready.avatar).toBe('av_ready_1');
    expect(agentSession.output.audio).toBe(avatar.audioOutput);
    await avatar.aclose();
  });

  it('ignores preexisting avatar participant kicked during start before new avatar joins room', async () => {
    const room = createFakeRoom('k1-old-kicked-new-absent', true);
    const oldAvatar = {
      identity: 'ico-avatar',
      sid: 'PA_old_2',
      trackPublications: new Map(),
    } as unknown as RemoteParticipant;
    room.remoteParticipants.set(oldAvatar.identity, oldAvatar);

    const srv = await startMockIcosiaServer({
      autoJoin: false,
      onSessionReadySent: () => {
        // Old avatar is evicted before new avatar appears in remoteParticipants, then new avatar joins
        room.remoteParticipants.delete(oldAvatar.identity);
        room.emit(RoomEvent.ParticipantDisconnected, oldAvatar);
        setTimeout(() => {
          emitAvatarJoinAndVideo(room, 'ico-avatar', 'PA_new_2');
        }, 15);
      },
    });
    servers.push(srv);

    const previousAudio = new StubAudioOutput();
    const agentSession = createFakeAgentSession(previousAudio);
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_k1_case2',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    const ready = await avatar.start(agentSession, room, {
      livekitUrl: 'wss://lk.example.com',
      livekitApiKey: 'devkey',
      livekitApiSecret: 'devsecret_123456789012345678901234567890',
    });
    expect(ready.avatar).toBe('av_ready_1');
    expect(agentSession.output.audio).toBe(avatar.audioOutput);
    await avatar.aclose();
  });

  it('ignores preexisting avatar participant kicked after start completes (by object or non-empty sid), while still falling back when the new avatar leaves', async () => {
    const room = createFakeRoom('k1-old-kicked-post-start', true);
    const oldAvatar = { identity: 'ico-avatar', sid: 'PA_old_3' } as RemoteParticipant;
    room.remoteParticipants.set(oldAvatar.identity, oldAvatar);

    const srv = await startMockIcosiaServer();
    servers.push(srv);

    const previousAudio = new StubAudioOutput();
    const agentSession = createFakeAgentSession(previousAudio);
    const avatarErrors: AvatarError[] = [];
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_k1_case3',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });
    avatar.on('error', (err) => avatarErrors.push(err));

    await avatar.start(agentSession, room, {
      livekitUrl: 'wss://lk.example.com',
      livekitApiKey: 'devkey',
      livekitApiSecret: 'devsecret_123456789012345678901234567890',
    });

    // Old avatar gets kicked after start() completes (even as a distinct object with same sid)
    room.remoteParticipants.delete(oldAvatar.identity);
    room.emit(RoomEvent.ParticipantDisconnected, {
      identity: 'ico-avatar',
      sid: 'PA_old_3',
    } as RemoteParticipant);
    expect(avatarErrors).toHaveLength(0);
    expect(agentSession.output.audio).toBe(avatar.audioOutput);

    // Later, the newly joined avatar leaves -> MUST trigger fallback
    const newAvatar = { identity: 'ico-avatar', sid: 'PA_new_3' } as RemoteParticipant;
    room.remoteParticipants.set(newAvatar.identity, newAvatar);
    room.remoteParticipants.delete(newAvatar.identity);
    room.emit(RoomEvent.ParticipantDisconnected, newAvatar);
    expect(avatarErrors).toHaveLength(1);
    expect(avatarErrors[0]!.reason).toBe('participant_disconnected');
    expect(agentSession.output.audio).toBe(previousAudio);
    await avatar.aclose();
  });

  it('fails start when newly joined avatar participant leaves during startup (even if a preexisting avatar existed earlier)', async () => {
    const room = createFakeRoom('k1-new-leaves-fail', true);
    const oldAvatar = {
      identity: 'ico-avatar',
      sid: 'PA_old_4',
      trackPublications: new Map(),
    } as unknown as RemoteParticipant;
    const newAvatar = {
      identity: 'ico-avatar',
      sid: 'PA_new_4',
      trackPublications: new Map(),
    } as unknown as RemoteParticipant;
    room.remoteParticipants.set(oldAvatar.identity, oldAvatar);

    const srv = await startMockIcosiaServer({
      autoJoin: false,
      onSessionReadySent: () => {
        // Old avatar evicted, new avatar joins, then new avatar disconnects before binding
        room.remoteParticipants.set(newAvatar.identity, newAvatar);
        room.emit(RoomEvent.ParticipantDisconnected, oldAvatar);
        room.remoteParticipants.delete(newAvatar.identity);
        room.emit(RoomEvent.ParticipantDisconnected, newAvatar);
      },
    });
    servers.push(srv);

    const previousAudio = new StubAudioOutput();
    const agentSession = createFakeAgentSession(previousAudio);
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_k1_case4',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    await expect(
      avatar.start(agentSession, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      }),
    ).rejects.toThrow(/left the room/i);

    expect(agentSession.output.audio).toBe(previousAudio);
    expect(srv.deletedSessions).toEqual(['ses_live_1']);
  });

  it('succeeds when newly joined avatar leaves during startup but rejoins before binding, while still failing if control WS permanently disconnected', async () => {
    // 1. Leaves then rejoins before binding -> succeeds
    const room1 = createFakeRoom('k1-rejoin-before-bind', true);
    const joined1 = {
      identity: 'ico-avatar',
      sid: 'PA_new_5a',
      trackPublications: new Map(),
    } as unknown as RemoteParticipant;
    let rejoined1!: RemoteParticipant;

    const srv1 = await startMockIcosiaServer({
      autoJoin: false,
      onSessionReadySent: () => {
        room1.remoteParticipants.set(joined1.identity, joined1);
        room1.remoteParticipants.delete(joined1.identity);
        room1.emit(RoomEvent.ParticipantDisconnected, joined1);
        rejoined1 = emitAvatarJoinAndVideo(room1, 'ico-avatar', 'PA_new_5b');
      },
    });
    servers.push(srv1);

    const prev1 = new StubAudioOutput();
    const session1 = createFakeAgentSession(prev1);
    const avatar1 = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_k1_case5a',
      baseUrl: srv1.baseUrl,
      keepaliveIntervalMs: 0,
    });

    const ready1 = await avatar1.start(session1, room1, {
      livekitUrl: 'wss://lk.example.com',
      livekitApiKey: 'devkey',
      livekitApiSecret: 'devsecret_123456789012345678901234567890',
    });
    expect(ready1.avatar).toBe('av_ready_1');
    expect(session1.output.audio).toBe(avatar1.audioOutput);

    // Subsequent disconnect of rejoined avatar after start() triggers fallback
    room1.remoteParticipants.delete(rejoined1.identity);
    room1.emit(RoomEvent.ParticipantDisconnected, rejoined1);
    expect(session1.output.audio).toBe(prev1);
    await avatar1.aclose();

    // 2. Replacement participant rejoined, BUT control WS permanently closed -> MUST still fail
    const room2 = createFakeRoom('k1-rejoin-but-ws-dead', true);
    const joined2 = { identity: 'ico-avatar', sid: 'PA_new_6a' } as RemoteParticipant;
    const rejoined2 = { identity: 'ico-avatar', sid: 'PA_new_6b' } as RemoteParticipant;

    const srv2 = await startMockIcosiaServer({
      autoJoin: false,
      onSessionReadySent: (ws) => {
        room2.remoteParticipants.set(joined2.identity, joined2);
        room2.remoteParticipants.delete(joined2.identity);
        room2.emit(RoomEvent.ParticipantDisconnected, joined2);
        room2.remoteParticipants.set(rejoined2.identity, rejoined2);
        ws.close(1008, 'session terminated');
      },
    });
    servers.push(srv2);

    const origStartAvatar = IcosiaRealtimeController.prototype.startAvatar;
    vi.spyOn(IcosiaRealtimeController.prototype, 'startAvatar').mockImplementation(async function (
      this: IcosiaRealtimeController,
      opts,
    ) {
      const ready = await origStartAvatar.call(this, opts);
      await vi.waitFor(() => {
        expect((this as unknown as { disconnectNotified: boolean }).disconnectNotified).toBe(true);
      });
      return ready;
    });

    const prev2 = new StubAudioOutput();
    const session2 = createFakeAgentSession(prev2);
    const avatar2 = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_k1_case5b',
      baseUrl: srv2.baseUrl,
      keepaliveIntervalMs: 0,
    });

    await expect(
      avatar2.start(session2, room2, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      }),
    ).rejects.toThrow(/code=1008/);
    expect(session2.output.audio).toBe(prev2);
    expect(srv2.deletedSessions).toEqual(['ses_live_1']);
  });
});

describe('AvatarSession mid-speech reconnect recovery', () => {
  const servers: MockIcosiaServer[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
  });

  function createControllableAudioStream() {
    let controller!: ReadableStreamDefaultController<AudioFrame>;
    const stream = new ReadableStream<AudioFrame>({
      start(c) {
        controller = c;
      },
    });
    return {
      stream,
      push: (frame: AudioFrame) => controller.enqueue(frame),
      end: () => controller.close(),
    };
  }

  it('reopens clip on reconnected socket for remaining frames in a real AgentSession without duplicate playbackStarted or orphan PCM/audio.end', async () => {
    const srv = await startMockIcosiaServer();
    servers.push(srv);

    const { room } = createRealSessionRoom('k2-remaining-frames-room');
    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_k2_remaining',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
      (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;

      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      const startedEvents: voice.PlaybackStartedEvent[] = [];
      const finishedEvents: voice.PlaybackFinishedEvent[] = [];
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_STARTED, (ev) =>
        startedEvents.push(ev),
      );
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) =>
        finishedEvents.push(ev),
      );

      const audio = createControllableAudioStream();
      const handle = session.say('hello world', { audio: audio.stream });

      // Push frame 1 on initial socket ws1
      const frame1 = new AudioFrame(new Int16Array(480).fill(11), 24_000, 1, 480);
      audio.push(frame1);
      await vi.waitFor(() => {
        expect(srv.audioBytesTotal).toBe(960);
      });
      const ws1 = srv.wsSockets[0]!;
      const oldStartEv = srv.wsTimelines
        .get(ws1)!
        .find((entry) => entry.kind === 'json' && entry.event.event === 'drive.speech.audio.start');
      const oldClipId = String(
        (oldStartEv as { kind: 'json'; event: Record<string, unknown> }).event.id,
      );

      // Drop ws1 mid-speech and wait until ws2 reconnects and becomes ready
      ws1.close(1011, 'transient drop');
      await vi.waitFor(() => {
        expect(srv.wsSockets).toHaveLength(2);
        expect(ctrl.isConnected).toBe(true);
      });
      const ws2 = srv.wsSockets[1]!;

      // Push remaining frame 2 after ws2 is ready, then end speech
      const frame2 = new AudioFrame(new Int16Array(480).fill(22), 24_000, 1, 480);
      audio.push(frame2);
      audio.end();

      await handle.waitForPlayout();

      // Single playback segment: 1 playbackStarted, 1 playbackFinished with cumulative duration (40ms)
      expect(startedEvents).toHaveLength(1);
      expect(finishedEvents).toHaveLength(1);
      expect(finishedEvents[0]!.interrupted).toBe(false);
      expect(finishedEvents[0]!.playbackPosition).toBeCloseTo(0.04, 5);

      // Verify exact ordered timeline on ws2:
      // session.start -> drive.speech.audio.start(newId) -> binary(960) -> drive.speech.audio.end(newId)
      const ws2Timeline = srv.wsTimelines.get(ws2)!;
      expect(ws2Timeline).toHaveLength(4);
      expect(ws2Timeline[0]).toMatchObject({ kind: 'json', event: { event: 'session.start' } });
      expect(ws2Timeline[1]).toMatchObject({
        kind: 'json',
        event: { event: 'drive.speech.audio.start' },
      });
      const newClipId = String(
        (ws2Timeline[1] as { kind: 'json'; event: Record<string, unknown> }).event.id,
      );
      expect(newClipId).not.toBe(oldClipId);
      expect(ws2Timeline[2]).toEqual({ kind: 'binary', bytes: 960 });
      expect(ws2Timeline[3]).toMatchObject({
        kind: 'json',
        event: { event: 'drive.speech.audio.end', id: newClipId },
      });
    } finally {
      await avatar.aclose();
      await session.close();
    }
  });

  it('drains submitted audio after reconnect when no remaining frames arrive before flush, sending no stale audio.end to new socket', async () => {
    const srv = await startMockIcosiaServer();
    servers.push(srv);

    const { room } = createRealSessionRoom('k2-no-remaining-frames-room');
    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_k2_no_remaining',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
      (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;

      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      const finishedEvents: voice.PlaybackFinishedEvent[] = [];
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) =>
        finishedEvents.push(ev),
      );

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

      const audio1 = createControllableAudioStream();
      const handle1 = session.say('first', { audio: audio1.stream });
      audio1.push(new AudioFrame(new Int16Array(480).fill(33), 24_000, 1, 480));
      await waitUntil(() => srv.audioBytesTotal === 960);

      // Drop ws1 and wait for ws2 ready before ending audio1 (no remaining frames)
      srv.wsSockets[0]!.close(1011, 'drop');
      await waitUntil(() => ctrl.isReconnecting);
      await vi.advanceTimersByTimeAsync(20);
      await waitUntil(() => srv.wsSockets.length === 2 && ctrl.isConnected);
      const ws2 = srv.wsSockets[1]!;

      audio1.end();
      await waitUntil(
        () =>
          (avatar.audioOutput as unknown as { tailDrainWaiter: unknown }).tailDrainWaiter !== null,
      );
      await vi.advanceTimersByTimeAsync(8_600);
      await finishUnderFakeTimers(handle1.waitForPlayout());

      expect(finishedEvents).toHaveLength(1);
      expect(finishedEvents[0]!.interrupted).toBe(false);
      expect(finishedEvents[0]!.playbackPosition).toBeCloseTo(0.02, 2);

      // ws2 must ONLY have received session.start — no stale audio.end or raw PCM
      const ws2TimelineBeforeNext = [...srv.wsTimelines.get(ws2)!];
      expect(ws2TimelineBeforeNext).toHaveLength(1);
      expect(ws2TimelineBeforeNext[0]).toMatchObject({
        kind: 'json',
        event: { event: 'session.start' },
      });

      // Next utterance speaks normally on ws2
      const audio2 = createControllableAudioStream();
      const handle2 = session.say('second', { audio: audio2.stream });
      audio2.push(new AudioFrame(new Int16Array(480).fill(44), 24_000, 1, 480));
      audio2.end();
      await finishUnderFakeTimers(handle2.waitForPlayout());

      expect(finishedEvents).toHaveLength(2);
      expect(finishedEvents[1]!.interrupted).toBe(false);

      // Verify full ws2 timeline after handle2 settles: no stale audio.end or raw PCM from handle1
      const ws2Timeline = srv.wsTimelines.get(ws2)!;
      expect(ws2Timeline).toHaveLength(4);
      expect(ws2Timeline[0]).toMatchObject({ kind: 'json', event: { event: 'session.start' } });
      expect(ws2Timeline[1]).toMatchObject({
        kind: 'json',
        event: { event: 'drive.speech.audio.start' },
      });
      const clip2Id = String(
        (ws2Timeline[1] as { kind: 'json'; event: Record<string, unknown> }).event.id,
      );
      expect(ws2Timeline[2]).toEqual({ kind: 'binary', bytes: 960 });
      expect(ws2Timeline[3]).toMatchObject({
        kind: 'json',
        event: { event: 'drive.speech.audio.end', id: clip2Id },
      });
    } finally {
      await avatar.aclose();
      await finishUnderFakeTimers(session.close());
      vi.useRealTimers();
    }
  });

  it('throws IcosiaError for frames arriving during unready reconnect in a real AgentSession, finishes utterance as interrupted, and plays next utterance after reconnect', async () => {
    let releaseSecondReady!: () => void;
    const secondReadyGate = new Promise<void>((r) => {
      releaseSecondReady = r;
    });
    let secondStartArrived!: () => void;
    const secondStartPromise = new Promise<void>((r) => {
      secondStartArrived = r;
    });

    const srv = await startMockIcosiaServer({
      onSessionStart: (attempt, ws) => {
        if (attempt === 1) return 'ready';
        secondStartArrived();
        void secondReadyGate.then(() => {
          if (ws.readyState === ws.OPEN) {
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
          }
        });
        return 'hold';
      },
    });
    servers.push(srv);

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    const { room } = createRealSessionRoom('k2-frame-during-reconnect-room');
    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_k2_during_reconn',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
      (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;

      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
        outputOptions: { audioEnabled: false },
      });

      const finishedEvents: voice.PlaybackFinishedEvent[] = [];
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) =>
        finishedEvents.push(ev),
      );

      // Utterance 1: frame 1 sent on ws1
      const audio1 = createControllableAudioStream();
      const handle1 = session.say('utterance one', { audio: audio1.stream });
      audio1.push(new AudioFrame(new Int16Array(480).fill(55), 24_000, 1, 480));
      await vi.waitFor(() => {
        expect(srv.audioBytesTotal).toBe(960);
      });

      // Drop ws1; wait until ws2 has connected and sent session.start (but is NOT ready yet)
      srv.wsSockets[0]!.close(1011, 'drop');
      await secondStartPromise;
      expect(ctrl.isConnected).toBe(false);
      const ws2 = srv.wsSockets[1]!;

      // Frame 2 arrives while ws2 is NOT ready -> captureFrame rejects with IcosiaError,
      // utterance 1 finishes as interrupted (no hang)
      const captureSpy = vi.spyOn(avatar.audioOutput!, 'captureFrame');
      audio1.push(new AudioFrame(new Int16Array(480).fill(66), 24_000, 1, 480));
      audio1.end();

      await handle1.waitForPlayout();
      expect(captureSpy).toHaveBeenCalled();
      await expect(captureSpy.mock.results[0]!.value).rejects.toThrow(IcosiaError);
      expect(finishedEvents).toHaveLength(1);
      expect(finishedEvents[0]!.interrupted).toBe(true);

      // Nothing from utterance 1 leaked onto ws2
      expect(srv.wsTimelines.get(ws2)!).toHaveLength(1);
      expect(srv.wsTimelines.get(ws2)![0]).toMatchObject({
        kind: 'json',
        event: { event: 'session.start' },
      });

      // Now ws2 becomes ready -> Utterance 2 speaks cleanly on ws2
      releaseSecondReady();
      await vi.waitFor(() => {
        expect(ctrl.isConnected).toBe(true);
      });

      const audio2 = createControllableAudioStream();
      const handle2 = session.say('utterance two', { audio: audio2.stream });
      audio2.push(new AudioFrame(new Int16Array(480).fill(77), 24_000, 1, 480));
      audio2.end();
      await handle2.waitForPlayout();

      expect(finishedEvents).toHaveLength(2);
      expect(finishedEvents[1]!.interrupted).toBe(false);

      const ws2Timeline = srv.wsTimelines.get(ws2)!;
      expect(ws2Timeline).toHaveLength(5);
      expect(ws2Timeline[0]).toMatchObject({ kind: 'json', event: { event: 'session.start' } });
      expect(ws2Timeline[1]).toMatchObject({
        kind: 'json',
        event: { event: 'intervene.interrupt' },
      });
      expect(ws2Timeline[2]).toMatchObject({
        kind: 'json',
        event: { event: 'drive.speech.audio.start' },
      });
      const clip2Id = String(
        (ws2Timeline[2] as { kind: 'json'; event: Record<string, unknown> }).event.id,
      );
      expect(ws2Timeline[3]).toEqual({ kind: 'binary', bytes: 960 });
      expect(ws2Timeline[4]).toMatchObject({
        kind: 'json',
        event: { event: 'drive.speech.audio.end', id: clip2Id },
      });

      await new Promise((r) => setImmediate(r));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await avatar.aclose();
      await session.close();
    }
  });

  it('stays compatible with clearBuffer interruption, aclose, and room audio fallback during/after mid-speech reconnect without unhandledRejection', async () => {
    const srv = await startMockIcosiaServer();
    servers.push(srv);

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    const { room, publishTrack } = createRealSessionRoom('k2-compat-room');
    const capturedBySource: AudioFrame[] = [];
    vi.spyOn(AudioSource.prototype, 'captureFrame').mockImplementation(async (frame) => {
      capturedBySource.push(frame);
    });
    vi.spyOn(AudioSource.prototype, 'waitForPlayout').mockResolvedValue(undefined);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_k2_compat',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
      (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;

      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      const wrapped = session.output.audio!;
      const frame = new AudioFrame(new Int16Array(480).fill(88), 24_000, 1, 480);

      // 1. Mid-speech reconnect followed by clearBuffer() interruption
      await wrapped.captureFrame(frame);
      await vi.waitFor(() => {
        expect(srv.audioBytesTotal).toBe(960);
      });
      srv.wsSockets[0]!.close(1011, 'drop');
      await vi.waitFor(() => {
        expect(srv.wsSockets).toHaveLength(2);
        expect(ctrl.isConnected).toBe(true);
      });
      wrapped.clearBuffer();
      const evInterrupted = await wrapped.waitForPlayout();
      expect(evInterrupted.interrupted).toBe(true);

      // 2. Continue speaking on ws2, then lose avatar completely (avatar leaves room) -> immediate fallback to room audio
      await wrapped.captureFrame(frame);
      srv.rejectWsHandshake = true;
      const avatarParticipant = room.remoteParticipants.get('ico-avatar')!;
      room.remoteParticipants.delete('ico-avatar');
      room.emit(RoomEvent.ParticipantDisconnected, avatarParticipant);
      await vi.waitFor(() => {
        expect(publishTrack).toHaveBeenCalledTimes(1);
      });
      wrapped.flush();
      const evLost = await wrapped.waitForPlayout();
      expect(evLost.interrupted).toBe(true);

      // Next reply plays cleanly on room audio
      await wrapped.captureFrame(frame);
      wrapped.flush();
      const evFallback = await wrapped.waitForPlayout();
      expect(evFallback.interrupted).toBe(false);
      expect(capturedBySource).toHaveLength(1);

      await new Promise((r) => setImmediate(r));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await avatar.aclose();
      await session.close();
    }
  });
});

describe('AvatarSession temporary room audio fallback during reconnect', () => {
  const servers: MockIcosiaServer[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
  });

  function createControllableAudioStream() {
    let controller!: ReadableStreamDefaultController<AudioFrame>;
    const stream = new ReadableStream<AudioFrame>({
      start(c) {
        controller = c;
      },
    });
    return {
      stream,
      push: (frame: AudioFrame) => controller.enqueue(frame),
      end: () => controller.close(),
    };
  }

  function createControlledReconnectServer() {
    let holdReconnect = true;
    const heldReadyWaiters: Array<() => void> = [];
    const reconnectStarts: Array<() => void> = [];
    let onNextReconnectStart: (() => void) | null = null;

    const waitForReconnectStart = () =>
      new Promise<void>((resolve) => {
        if (reconnectStarts.length > 0) {
          reconnectStarts.shift()!();
          resolve();
          return;
        }
        onNextReconnectStart = resolve;
      });

    const releaseReconnectReady = () => {
      holdReconnect = false;
      while (heldReadyWaiters.length > 0) {
        heldReadyWaiters.shift()!();
      }
    };

    const setHoldReconnect = (hold: boolean) => {
      holdReconnect = hold;
    };

    const startedClips: Array<{ ws: WebSocket; clipId: string }> = [];
    const start = () =>
      startMockIcosiaServer({
        onAudioStart: (ws, clipId) => startedClips.push({ ws, clipId }),
        onSessionStart: (attempt, ws) => {
          if (attempt === 1) return 'ready';
          if (onNextReconnectStart) {
            const cb = onNextReconnectStart;
            onNextReconnectStart = null;
            cb();
          } else {
            reconnectStarts.push(() => undefined);
          }
          if (!holdReconnect) {
            return 'ready';
          }
          heldReadyWaiters.push(() => {
            if (ws.readyState === ws.OPEN) {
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
            }
          });
          return 'hold';
        },
      });

    return {
      start,
      startedClips,
      waitForReconnectStart,
      releaseReconnectReady,
      setHoldReconnect,
    };
  }

  it.each(['avatar-first', 'session-first'] as const)(
    'routes new replies to room audio immediately when control WebSocket drops while idle, logs once without error event, and returns to avatar after reconnect (%s)',
    async (order) => {
      const helper = createControlledReconnectServer();
      const srv = await helper.start();
      servers.push(srv);

      const { room, publishTrack } = createRealSessionRoom(`idle-reconn-${order}`);
      const capturedBySource: AudioFrame[] = [];
      vi.spyOn(AudioSource.prototype, 'captureFrame').mockImplementation(async (frame) => {
        capturedBySource.push(frame);
      });
      vi.spyOn(AudioSource.prototype, 'waitForPlayout').mockResolvedValue(undefined);

      const remoteUser = {
        identity: 'user-1',
        info: { kind: 0 },
        attributes: {},
      } as unknown as RemoteParticipant;
      room.remoteParticipants.set('user-1', remoteUser);

      const warnSpy = vi.fn();
      vi.spyOn(icosiaLogModule, 'log').mockReturnValue({
        warn: warnSpy,
        debug: vi.fn(),
        info: vi.fn(),
        error: vi.fn(),
      } as unknown as ReturnType<typeof icosiaLogModule.log>);

      const session = new voice.AgentSession({
        vad: null,
        turnHandling: { turnDetection: null },
      });
      const avatar = new AvatarSession({
        avatarId: 'av_ready_1',
        apiKey: `ico_test_idle_${order}`,
        baseUrl: srv.baseUrl,
        keepaliveIntervalMs: 0,
      });
      const avatarErrors: AvatarError[] = [];
      const sessionErrors: unknown[] = [];
      avatar.on('error', (e) => avatarErrors.push(e));
      session.on(voice.AgentSessionEventTypes.Error, (e) => sessionErrors.push(e));

      try {
        if (order === 'avatar-first') {
          await avatar.start(session, room, {
            livekitUrl: 'wss://lk.example.com',
            livekitApiKey: 'devkey',
            livekitApiSecret: 'devsecret_123456789012345678901234567890',
          });
          await session.start({
            agent: new voice.Agent({ instructions: 'test' }),
            room,
            inputOptions: { audioEnabled: false, textEnabled: false },
          });
        } else {
          await session.start({
            agent: new voice.Agent({ instructions: 'test' }),
            room,
            inputOptions: { audioEnabled: false, textEnabled: false },
          });
          await vi.waitFor(() => {
            expect(publishTrack).toHaveBeenCalledTimes(1);
          });
          await avatar.start(session, room, {
            livekitUrl: 'wss://lk.example.com',
            livekitApiKey: 'devkey',
            livekitApiSecret: 'devsecret_123456789012345678901234567890',
          });
        }

        const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
        (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;

        // Drop control WS while idle (no active playback segment)
        srv.wsSockets[0]!.close(1011, 'transient drop');
        await helper.waitForReconnectStart();
        expect(ctrl.isConnected).toBe(false);

        // No error events emitted; temporary switch logged once with fixed message
        expect(avatarErrors).toHaveLength(0);
        expect(sessionErrors).toHaveLength(0);
        expect(warnSpy).toHaveBeenCalledWith(
          expect.objectContaining({ sessionId: 'ses_live_1' }),
          'ICOSIA control WebSocket reconnecting; temporarily routing audio to room output',
        );

        // Reply during reconnect plays completely over room audio
        const audio1 = createControllableAudioStream();
        const handle1 = session.say('during reconnect', { audio: audio1.stream });
        const frame1 = new AudioFrame(new Int16Array(480).fill(11), 24_000, 1, 480);
        audio1.push(frame1);
        audio1.end();
        await handle1.waitForPlayout();

        expect(capturedBySource).toHaveLength(1);
        expect(capturedBySource[0]).toBe(frame1);
        expect(srv.audioBytesTotal).toBe(0);

        // Complete reconnect -> switches back to avatar
        helper.releaseReconnectReady();
        await vi.waitFor(() => {
          expect(ctrl.isConnected).toBe(true);
        });

        // Next reply routes back to ICOSIA avatar on ws2
        const audio2 = createControllableAudioStream();
        const handle2 = session.say('after reconnect', { audio: audio2.stream });
        const frame2 = new AudioFrame(new Int16Array(480).fill(22), 24_000, 1, 480);
        audio2.push(frame2);
        audio2.end();
        await handle2.waitForPlayout();

        expect(capturedBySource).toHaveLength(1);
        expect(srv.audioBytesTotal).toBe(960);
        expect(avatarErrors).toHaveLength(0);
        expect(sessionErrors).toHaveLength(0);
      } finally {
        await avatar.aclose();
        await session.close();
      }
    },
  );

  it('waits max(1s, estimated unplayed duration) mid-speech before switching to room audio without losing the waiting frame and with single playbackStarted/playbackFinished', async () => {
    const helper = createControlledReconnectServer();
    const srv = await helper.start();
    servers.push(srv);

    const { room } = createRealSessionRoom('mid-speech-grace-fallback-room');
    const capturedBySource: AudioFrame[] = [];
    vi.spyOn(AudioSource.prototype, 'captureFrame').mockImplementation(async (frame) => {
      capturedBySource.push(frame);
    });
    vi.spyOn(AudioSource.prototype, 'waitForPlayout').mockResolvedValue(undefined);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_mid_grace',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });
    const avatarErrors: AvatarError[] = [];
    avatar.on('error', (e) => avatarErrors.push(e));

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
      (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;

      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      const startedEvents: voice.PlaybackStartedEvent[] = [];
      const finishedEvents: voice.PlaybackFinishedEvent[] = [];
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_STARTED, (ev) =>
        startedEvents.push(ev),
      );
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) =>
        finishedEvents.push(ev),
      );

      // Case 1: unplayed > 1s (1.5s of audio sent on ws1, command.on_air received, no audio.end) ->
      // waits 1.5s + 0.5s tail margin + 3.0s unflushed window margin = 5.0s
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const audio1 = createControllableAudioStream();
      const handle1 = session.say('long buffered speech', { audio: audio1.stream });
      // 1.5s at 24kHz mono = 36,000 samples = 72,000 bytes
      const frame1 = new AudioFrame(new Int16Array(36_000).fill(5), 24_000, 1, 36_000);
      audio1.push(frame1);
      await waitUntil(() => srv.audioBytesTotal === 72_000 && helper.startedClips.length === 1);
      srv.emitOnAir(helper.startedClips[0]!.ws, helper.startedClips[0]!.clipId, { latency_s: 0 });
      await waitUntil(() => startedEvents.length === 1);

      // Drop ws1 while speaking; wait for client reconnect loop to arm its timer, then advance 10ms
      srv.wsSockets[0]!.close(1011, 'drop');
      await waitUntil(() => ctrl.isReconnecting);
      await vi.advanceTimersByTimeAsync(10);
      await helper.waitForReconnectStart();

      // Send frame 2 while still reconnecting -> wait for it to enter the grace wait
      const frame2 = new AudioFrame(new Int16Array(480).fill(66), 24_000, 1, 480);
      audio1.push(frame2);
      await waitUntil(
        () =>
          (avatar.audioOutput as unknown as { reconnectWaiter: unknown }).reconnectWaiter !== null,
      );

      // At 4500ms (< 1.5s unplayed + 0.5s tail margin + 3.0s unflushed window margin), must NOT switch yet
      await vi.advanceTimersByTimeAsync(4_500);
      expect(capturedBySource).toHaveLength(0);

      // Advance past remaining ~500ms -> switches to room audio and delivers waiting frame2 without loss
      await vi.advanceTimersByTimeAsync(600);
      await waitUntil(() => capturedBySource.length === 1);
      expect(capturedBySource[0]).toBe(frame2);

      // End speech -> finishes cleanly with single started and single finished
      audio1.end();
      await finishUnderFakeTimers(handle1.waitForPlayout());

      expect(startedEvents).toHaveLength(1);
      expect(finishedEvents).toHaveLength(1);
      expect(finishedEvents[0]!.interrupted).toBe(false);
      expect(avatarErrors).toHaveLength(0);

      // Complete reconnect and return to avatar for Case 2 (remaining < 1s -> 1s floor)
      helper.releaseReconnectReady();
      await waitUntil(() => ctrl.isConnected);

      helper.setHoldReconnect(true);
      const audio2 = createControllableAudioStream();
      const handle2 = session.say('short buffered speech', { audio: audio2.stream });
      const shortFrame1 = new AudioFrame(new Int16Array(480).fill(7), 24_000, 1, 480);
      audio2.push(shortFrame1);
      await waitUntil(() => srv.audioBytesTotal === 72_960 && helper.startedClips.length === 2);
      srv.emitOnAir(helper.startedClips[1]!.ws, helper.startedClips[1]!.clipId, { latency_s: 0 });
      await waitUntil(() => startedEvents.length === 2);

      // Advance 3.5s after on_air so remaining estimated window is ~20ms (< 1s floor)
      await vi.advanceTimersByTimeAsync(3_500);

      srv.wsSockets[1]!.close(1011, 'drop 2');
      await waitUntil(() => ctrl.isReconnecting);
      await vi.advanceTimersByTimeAsync(10);
      await helper.waitForReconnectStart();

      const shortFrame2 = new AudioFrame(new Int16Array(480).fill(8), 24_000, 1, 480);
      audio2.push(shortFrame2);
      await waitUntil(
        () =>
          (avatar.audioOutput as unknown as { reconnectWaiter: unknown }).reconnectWaiter !== null,
      );
      // At 900ms (< 1s floor), must still be waiting
      await vi.advanceTimersByTimeAsync(900);
      expect(capturedBySource).toHaveLength(1);

      // At 1050ms (>= 1s floor), switches to room audio and delivers shortFrame2
      await vi.advanceTimersByTimeAsync(150);
      await waitUntil(() => capturedBySource.length === 2);
      expect(capturedBySource[1]).toBe(shortFrame2);

      audio2.end();
      await finishUnderFakeTimers(handle2.waitForPlayout());
      expect(startedEvents).toHaveLength(2);
      expect(finishedEvents).toHaveLength(2);
    } finally {
      await avatar.aclose();
      await finishUnderFakeTimers(session.close());
      vi.useRealTimers();
    }
  });

  it('reopens clip with when=queue when control WebSocket reconnects before mid-speech grace window expires', async () => {
    const helper = createControlledReconnectServer();
    const srv = await helper.start();
    servers.push(srv);

    const { room } = createRealSessionRoom('mid-speech-reopen-queue-room');
    const capturedBySource: AudioFrame[] = [];
    vi.spyOn(AudioSource.prototype, 'captureFrame').mockImplementation(async (frame) => {
      capturedBySource.push(frame);
    });

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_reopen_queue',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
      (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;

      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      const startedEvents: voice.PlaybackStartedEvent[] = [];
      const finishedEvents: voice.PlaybackFinishedEvent[] = [];
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_STARTED, (ev) =>
        startedEvents.push(ev),
      );
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) =>
        finishedEvents.push(ev),
      );

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const audio = createControllableAudioStream();
      const handle = session.say('continue on avatar', { audio: audio.stream });
      audio.push(new AudioFrame(new Int16Array(480).fill(10), 24_000, 1, 480));
      await waitUntil(() => srv.audioBytesTotal === 960);

      // Drop ws1 and push frame2 while ws2 is still unready
      srv.wsSockets[0]!.close(1011, 'drop');
      await waitUntil(() => ctrl.isReconnecting);
      await vi.advanceTimersByTimeAsync(10);
      await helper.waitForReconnectStart();

      audio.push(new AudioFrame(new Int16Array(480).fill(20), 24_000, 1, 480));
      audio.end();
      await waitUntil(
        () =>
          (avatar.audioOutput as unknown as { reconnectWaiter: unknown }).reconnectWaiter !== null,
      );

      // Reconnect succeeds after 200ms (< 1s grace) -> must reopen on ws2 with when='queue', NOT fall back to room audio
      await vi.advanceTimersByTimeAsync(200);
      helper.releaseReconnectReady();
      await waitUntil(() => ctrl.isConnected);
      await waitUntil(() => finishedEvents.length === 1);

      await finishUnderFakeTimers(handle.waitForPlayout());

      expect(capturedBySource).toHaveLength(0);
      expect(startedEvents).toHaveLength(1);
      expect(finishedEvents).toHaveLength(1);
      expect(finishedEvents[0]!.interrupted).toBe(false);
      expect(finishedEvents[0]!.playbackPosition).toBeCloseTo(0.04, 5);

      const ws2 = srv.wsSockets[1]!;
      const ws2Timeline = srv.wsTimelines.get(ws2)!;
      expect(ws2Timeline).toHaveLength(4);
      expect(ws2Timeline[0]).toMatchObject({ kind: 'json', event: { event: 'session.start' } });
      expect(ws2Timeline[1]).toMatchObject({
        kind: 'json',
        event: { event: 'drive.speech.audio.start', when: 'queue' },
      });
      const newClipId = String(
        (ws2Timeline[1] as { kind: 'json'; event: Record<string, unknown> }).event.id,
      );
      expect(ws2Timeline[2]).toEqual({ kind: 'binary', bytes: 960 });
      expect(ws2Timeline[3]).toMatchObject({
        kind: 'json',
        event: { event: 'drive.speech.audio.end', id: newClipId },
      });
    } finally {
      await avatar.aclose();
      await finishUnderFakeTimers(session.close());
      vi.useRealTimers();
    }
  });

  it.each(['interrupt', 'aclose', 'session-close'] as const)(
    'immediately unblocks a frame waiting on mid-speech reconnect grace on %s',
    async (trigger) => {
      const helper = createControlledReconnectServer();
      const srv = await helper.start();
      servers.push(srv);

      const { room } = createRealSessionRoom(`unblock-wait-${trigger}`);
      vi.spyOn(AudioSource.prototype, 'captureFrame').mockResolvedValue(undefined);
      vi.spyOn(AudioSource.prototype, 'waitForPlayout').mockResolvedValue(undefined);

      const session = new voice.AgentSession({
        vad: null,
        turnHandling: { turnDetection: null },
      });
      const avatar = new AvatarSession({
        avatarId: 'av_ready_1',
        apiKey: `ico_test_unblock_${trigger}`,
        baseUrl: srv.baseUrl,
        keepaliveIntervalMs: 0,
      });

      try {
        await avatar.start(session, room, {
          livekitUrl: 'wss://lk.example.com',
          livekitApiKey: 'devkey',
          livekitApiSecret: 'devsecret_123456789012345678901234567890',
        });
        const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
        (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;

        await session.start({
          agent: new voice.Agent({ instructions: 'test' }),
          room,
          inputOptions: { audioEnabled: false, textEnabled: false },
        });

        const wrapped = session.output.audio!;
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

        const frame1 = new AudioFrame(new Int16Array(36_000).fill(5), 24_000, 1, 36_000);
        await wrapped.captureFrame(frame1);
        await waitUntil(() => srv.audioBytesTotal === 72_000);

        srv.wsSockets[0]!.close(1011, 'drop');
        await waitUntil(() => ctrl.isReconnecting);
        await vi.advanceTimersByTimeAsync(10);
        await helper.waitForReconnectStart();

        // Start waiting on frame2 (grace would wait seconds if not unblocked immediately)
        const frame2 = new AudioFrame(new Int16Array(480).fill(9), 24_000, 1, 480);
        const pendingCapture = wrapped.captureFrame(frame2);
        await waitUntil(
          () =>
            (avatar.audioOutput as unknown as { reconnectWaiter: unknown }).reconnectWaiter !==
            null,
        );

        const t0 = Date.now();
        if (trigger === 'interrupt') {
          wrapped.clearBuffer();
          await pendingCapture;
          const ev = await wrapped.waitForPlayout();
          expect(ev.interrupted).toBe(true);
        } else if (trigger === 'aclose') {
          await avatar.aclose();
          await pendingCapture;
        } else {
          await finishUnderFakeTimers(session.close());
          await pendingCapture;
        }

        expect(Date.now() - t0).toBeLessThan(500);
      } finally {
        await avatar.aclose();
        await finishUnderFakeTimers(session.close());
        vi.useRealTimers();
      }
    },
  );

  it('waits for in-flight room audio reply to finish before switching back to avatar, and handles a second disconnect or queued reply during switchback', async () => {
    const helper = createControlledReconnectServer();
    const srv = await helper.start();
    servers.push(srv);

    const { room } = createRealSessionRoom('switchback-race-room');
    const capturedBySource: AudioFrame[] = [];
    let releasePlayout!: () => void;
    let playoutStarted!: () => void;
    let playoutStartedPromise = new Promise<void>((r) => {
      playoutStarted = r;
    });
    let playoutGate = new Promise<void>((r) => {
      releasePlayout = r;
    });

    vi.spyOn(AudioSource.prototype, 'captureFrame').mockImplementation(async (frame) => {
      capturedBySource.push(frame);
    });
    vi.spyOn(AudioSource.prototype, 'waitForPlayout').mockImplementation(async () => {
      playoutStarted();
      await playoutGate;
    });

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_switchback',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
      (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;

      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      // Drop ws1 while idle -> immediately switches to room audio
      srv.wsSockets[0]!.close(1011, 'drop 1');
      await helper.waitForReconnectStart();

      // Start reply 1 on room audio and hold its playout open
      const wrapped = session.output.audio!;
      const frame1 = new AudioFrame(new Int16Array(480).fill(1), 24_000, 1, 480);
      await wrapped.captureFrame(frame1);
      wrapped.flush();
      await playoutStartedPromise;
      expect(capturedBySource).toHaveLength(1);

      // Reconnect succeeds while reply 1 is STILL playing on room audio
      helper.releaseReconnectReady();
      await vi.waitFor(() => {
        expect(ctrl.isConnected).toBe(true);
      });

      // Before reply 1 finishes playout, reply 2 arrives -> must wait for reply 1 to drain,
      // then switch back and play reply 2 on the reconnected avatar (ws2)
      const frame2 = new AudioFrame(new Int16Array(480).fill(2), 24_000, 1, 480);
      const reply2Capture = wrapped.captureFrame(frame2);
      await new Promise((r) => setImmediate(r));
      expect(srv.audioBytesTotal).toBe(0);

      // Finish reply 1 playout -> reply 2 now routes to ws2
      releasePlayout();
      await reply2Capture;
      wrapped.flush();
      const ev2 = await wrapped.waitForPlayout();
      expect(ev2.interrupted).toBe(false);
      expect(srv.audioBytesTotal).toBe(960);
      expect(capturedBySource).toHaveLength(1);

      // Now test disconnecting AGAIN during switchback!
      playoutStartedPromise = new Promise<void>((r) => {
        playoutStarted = r;
      });
      playoutGate = new Promise<void>((r) => {
        releasePlayout = r;
      });
      helper.setHoldReconnect(true);
      srv.wsSockets[1]!.close(1011, 'drop 2');
      await helper.waitForReconnectStart();

      // Reply 3 starts on room audio and holds playout
      const frame3 = new AudioFrame(new Int16Array(480).fill(3), 24_000, 1, 480);
      await wrapped.captureFrame(frame3);
      wrapped.flush();
      await playoutStartedPromise;

      // ws3 reconnects, then drops AGAIN before reply 3 finishes!
      helper.releaseReconnectReady();
      await vi.waitFor(() => {
        expect(srv.wsSockets).toHaveLength(3);
        expect(ctrl.isConnected).toBe(true);
      });
      helper.setHoldReconnect(true);
      srv.wsSockets[2]!.close(1011, 'drop 3 during switchback');
      await helper.waitForReconnectStart();

      // Finish reply 3 -> must STAY on room audio, so reply 4 plays on room audio
      releasePlayout();
      await wrapped.waitForPlayout();

      playoutGate = Promise.resolve();
      const frame4 = new AudioFrame(new Int16Array(480).fill(4), 24_000, 1, 480);
      await wrapped.captureFrame(frame4);
      wrapped.flush();
      const ev4 = await wrapped.waitForPlayout();
      expect(ev4.interrupted).toBe(false);
      expect(capturedBySource).toHaveLength(3);
      expect(capturedBySource[2]).toBe(frame4);
      expect(srv.audioBytesTotal).toBe(960);
    } finally {
      releasePlayout?.();
      await avatar.aclose();
      await session.close();
    }
  });

  it.each(['avatar-first', 'session-first'] as const)(
    'does not interrupt an in-flight room audio reply when reconnect attempts are exhausted, and emits AvatarError once (%s)',
    async (order) => {
      const helper = createControlledReconnectServer();
      const srv = await helper.start();
      servers.push(srv);

      const { room, publishTrack } = createRealSessionRoom(`exhaust-mid-room-${order}`);
      const capturedBySource: AudioFrame[] = [];
      let releasePlayout!: () => void;
      let playoutStarted!: () => void;
      const playoutStartedPromise = new Promise<void>((r) => {
        playoutStarted = r;
      });
      let playoutGate = new Promise<void>((r) => {
        releasePlayout = r;
      });

      vi.spyOn(AudioSource.prototype, 'captureFrame').mockImplementation(async (frame) => {
        capturedBySource.push(frame);
      });
      vi.spyOn(AudioSource.prototype, 'waitForPlayout').mockImplementation(async () => {
        playoutStarted();
        await playoutGate;
      });

      const remoteUser = {
        identity: 'user-1',
        info: { kind: 0 },
        attributes: {},
      } as unknown as RemoteParticipant;
      room.remoteParticipants.set('user-1', remoteUser);

      const session = new voice.AgentSession({
        vad: null,
        turnHandling: { turnDetection: null },
      });
      const avatar = new AvatarSession({
        avatarId: 'av_ready_1',
        apiKey: `ico_test_exhaust_${order}`,
        baseUrl: srv.baseUrl,
        keepaliveIntervalMs: 0,
      });
      const avatarErrors: AvatarError[] = [];
      const sessionErrors: unknown[] = [];
      avatar.on('error', (e) => avatarErrors.push(e));
      session.on(voice.AgentSessionEventTypes.Error, (e) => sessionErrors.push(e));

      try {
        if (order === 'avatar-first') {
          await avatar.start(session, room, {
            livekitUrl: 'wss://lk.example.com',
            livekitApiKey: 'devkey',
            livekitApiSecret: 'devsecret_123456789012345678901234567890',
          });
          await session.start({
            agent: new voice.Agent({ instructions: 'test' }),
            room,
            inputOptions: { audioEnabled: false, textEnabled: false },
          });
        } else {
          await session.start({
            agent: new voice.Agent({ instructions: 'test' }),
            room,
            inputOptions: { audioEnabled: false, textEnabled: false },
          });
          await vi.waitFor(() => {
            expect(publishTrack).toHaveBeenCalledTimes(1);
          });
          await avatar.start(session, room, {
            livekitUrl: 'wss://lk.example.com',
            livekitApiKey: 'devkey',
            livekitApiSecret: 'devsecret_123456789012345678901234567890',
          });
        }

        const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
        (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;

        // Drop ws1 while idle -> switches to room audio immediately
        srv.wsSockets[0]!.close(1011, 'drop');
        await helper.waitForReconnectStart();

        // Start reply 1 on room audio and hold its playout open
        const audio1 = createControllableAudioStream();
        const handle1 = session.say('must not be interrupted', { audio: audio1.stream });
        const frame1 = new AudioFrame(new Int16Array(480).fill(50), 24_000, 1, 480);
        audio1.push(frame1);
        audio1.end();
        await playoutStartedPromise;

        // Now fail all reconnect attempts while reply 1 is STILL playing on room audio
        srv.rejectWsHandshake = true;
        srv.wsSockets[1]!.close(1011, 'reject attempt 1');

        await vi.waitFor(() => {
          expect(avatarErrors).toHaveLength(1);
        });
        expect(sessionErrors).toHaveLength(1);
        expect(avatarErrors[0]!.reason).toBe('websocket_disconnected');
        expect(avatarErrors[0]!.recoverable).toBe(true);

        // Release reply 1 playout -> must complete with interrupted=false!
        const finishedEvents: voice.PlaybackFinishedEvent[] = [];
        session.output.audio!.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) =>
          finishedEvents.push(ev),
        );
        releasePlayout();
        await handle1.waitForPlayout();

        expect(handle1.interrupted).toBe(false);
        expect(capturedBySource).toHaveLength(1);

        // Reply 2 also plays cleanly on room audio, and error count stays 1
        playoutGate = Promise.resolve();
        const audio2 = createControllableAudioStream();
        const handle2 = session.say('after exhaustion', { audio: audio2.stream });
        const frame2 = new AudioFrame(new Int16Array(480).fill(60), 24_000, 1, 480);
        audio2.push(frame2);
        audio2.end();
        await handle2.waitForPlayout();

        expect(capturedBySource).toHaveLength(2);
        expect(avatarErrors).toHaveLength(1);
        expect(sessionErrors).toHaveLength(1);
      } finally {
        releasePlayout?.();
        await avatar.aclose();
        await session.close();
      }
    },
  );

  it('keeps existing interrupted behavior without logging temporary room routing when outputOptions.audioEnabled is false', async () => {
    const helper = createControlledReconnectServer();
    const srv = await helper.start();
    servers.push(srv);

    const { room, publishTrack } = createRealSessionRoom('no-room-audio-reconn');
    const warnSpy = vi.fn();
    vi.spyOn(icosiaLogModule, 'log').mockReturnValue({
      warn: warnSpy,
      debug: vi.fn(),
      info: vi.fn(),
      error: vi.fn(),
    } as unknown as ReturnType<typeof icosiaLogModule.log>);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_no_room_audio',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
      (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;

      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
        outputOptions: { audioEnabled: false },
      });

      const finishedEvents: voice.PlaybackFinishedEvent[] = [];
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) =>
        finishedEvents.push(ev),
      );

      const audio1 = createControllableAudioStream();
      const handle1 = session.say('utterance', { audio: audio1.stream });
      audio1.push(new AudioFrame(new Int16Array(480).fill(1), 24_000, 1, 480));
      await vi.waitFor(() => {
        expect(srv.audioBytesTotal).toBe(960);
      });

      srv.wsSockets[0]!.close(1011, 'drop');
      await helper.waitForReconnectStart();

      // No room audio published, no temporary routing log
      expect(publishTrack).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalledWith(
        expect.anything(),
        'ICOSIA control WebSocket reconnecting; temporarily routing audio to room output',
      );

      // Frame during unready reconnect fails and utterance settles as interrupted without hanging
      audio1.push(new AudioFrame(new Int16Array(480).fill(2), 24_000, 1, 480));
      audio1.end();
      await handle1.waitForPlayout();

      expect(finishedEvents).toHaveLength(1);
      expect(finishedEvents[0]!.interrupted).toBe(true);
    } finally {
      await avatar.aclose();
      await session.close();
    }
  });
});

function emitAvatarDisconnect(
  room: {
    remoteParticipants: Map<string, RemoteParticipant>;
    emit: EventEmitter['emit'];
  },
  identity = 'ico-avatar',
): void {
  const participant =
    room.remoteParticipants.get(identity) ?? ({ identity } as unknown as RemoteParticipant);
  room.remoteParticipants.delete(identity);
  room.emit(RoomEvent.ParticipantDisconnected, participant);
}

function emitAvatarJoinAndVideo(
  room: {
    remoteParticipants: Map<string, RemoteParticipant>;
    emit: EventEmitter['emit'];
  },
  identity = 'ico-avatar',
  sid = 'PA_avatar_joined',
): RemoteParticipant {
  const videoPub = {
    sid: `TR_video_${sid}`,
    kind: TrackKind.KIND_VIDEO,
  } as unknown as RemoteTrackPublication;
  const participant = {
    identity,
    sid,
    info: { kind: 4 },
    attributes: {},
    trackPublications: new Map<string, RemoteTrackPublication>([[videoPub.sid!, videoPub]]),
  } as unknown as RemoteParticipant;
  room.remoteParticipants.set(identity, participant);
  room.emit(RoomEvent.ParticipantConnected, participant);
  room.emit(RoomEvent.TrackPublished, videoPub, participant);
  return participant;
}

describe('AvatarSession room join verification during startup', () => {
  const servers: MockIcosiaServer[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
  });

  it.each(['avatar-first', 'session-first'] as const)(
    'waits for avatar participant to join and publish video after session.ready before binding audio output (%s)',
    async (order) => {
      const srv = await startMockIcosiaServer({ autoJoin: false });
      servers.push(srv);

      const { room, publishTrack } = createRealSessionRoom(`join-verify-${order}`);
      const remoteUser = {
        identity: 'user-1',
        info: { kind: 0 },
        attributes: {},
        trackPublications: new Map(),
      } as unknown as RemoteParticipant;
      room.remoteParticipants.set('user-1', remoteUser);

      const session = new voice.AgentSession({
        vad: null,
        turnHandling: { turnDetection: null },
      });
      const avatar = new AvatarSession({
        avatarId: 'av_ready_1',
        apiKey: `ico_test_join_${order}`,
        baseUrl: srv.baseUrl,
        keepaliveIntervalMs: 0,
        joinTimeoutMs: 15_000,
      } as ConstructorParameters<typeof AvatarSession>[0]);

      try {
        if (order === 'session-first') {
          await session.start({
            agent: new voice.Agent({ instructions: 'test' }),
            room,
            inputOptions: { audioEnabled: false, textEnabled: false },
          });
          await waitUntil(() => publishTrack.mock.calls.length === 1);
        }
        const initialOutput = session.output.audio;

        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

        let resolved = false;
        const startPromise = avatar
          .start(session, room, {
            livekitUrl: 'wss://lk.example.com',
            livekitApiKey: 'devkey',
            livekitApiSecret: 'devsecret_123456789012345678901234567890',
          })
          .then((r) => {
            resolved = true;
            return r;
          });

        // Wait deterministically until session.ready has been received and join verification started
        await waitUntil(
          () =>
            (avatar as unknown as { joinWaitAbortController: unknown }).joinWaitAbortController !==
            null,
        );
        await vi.advanceTimersByTimeAsync(500);

        // Avatar has NOT joined the room yet -> start() must still be waiting and audio output untouched
        expect(resolved).toBe(false);
        expect(session.output.audio).toBe(initialOutput);

        // Avatar participant joins WITHOUT video yet -> still waiting
        const participant = {
          identity: 'ico-avatar',
          sid: 'PA_new_join',
          info: { kind: 4 },
          attributes: {},
          trackPublications: new Map<string, RemoteTrackPublication>(),
        } as unknown as RemoteParticipant;
        room.remoteParticipants.set('ico-avatar', participant);
        room.emit(RoomEvent.ParticipantConnected, participant);
        await vi.advanceTimersByTimeAsync(500);
        expect(resolved).toBe(false);
        expect(session.output.audio).toBe(initialOutput);

        // Avatar publishes video track -> start() resolves and binds audio output
        const videoPub = {
          sid: 'TR_video_new',
          kind: TrackKind.KIND_VIDEO,
        } as unknown as RemoteTrackPublication;
        participant.trackPublications.set(videoPub.sid!, videoPub);
        room.emit(RoomEvent.TrackPublished, videoPub, participant);

        const ready = await startPromise;
        expect(ready.avatar).toBe('av_ready_1');
        expect(session.output.audio).toBe(avatar.audioOutput);

        if (order === 'avatar-first') {
          await session.start({
            agent: new voice.Agent({ instructions: 'test' }),
            room,
            inputOptions: { audioEnabled: false, textEnabled: false },
          });
        }
      } finally {
        await avatar.aclose();
        await finishUnderFakeTimers(session.close());
        vi.useRealTimers();
      }
    },
  );

  it('throws IcosiaError, preserves previous audio output, and deletes remote session when avatar fails to join within joinTimeoutMs', async () => {
    const srv = await startMockIcosiaServer({ autoJoin: false });
    servers.push(srv);

    const { room } = createRealSessionRoom('join-timeout-room');
    const previousAudio = new StubAudioOutput();
    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    session.output.audio = previousAudio;

    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_join_timeout',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
      joinTimeoutMs: 15_000,
    } as ConstructorParameters<typeof AvatarSession>[0]);

    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const startErrPromise = avatar
        .start(session, room, {
          livekitUrl: 'wss://unreachable.example.com',
          livekitApiKey: 'devkey',
          livekitApiSecret: 'devsecret_123456789012345678901234567890',
        })
        .catch((err: unknown) => err);

      await waitUntil(
        () =>
          (avatar as unknown as { joinWaitAbortController: unknown }).joinWaitAbortController !==
          null,
      );
      await vi.advanceTimersByTimeAsync(15_000);
      const err = await startErrPromise;
      expect(err).toBeInstanceOf(IcosiaError);

      expect(session.output.audio).toBe(previousAudio);
      expect(srv.deletedSessions).toEqual(['ses_live_1']);
      expect(avatar.sessionId).toBeNull();
    } finally {
      await finishUnderFakeTimers(session.close());
      vi.useRealTimers();
    }
  });

  it('ignores preexisting avatar participant and its video track during join verification', async () => {
    const srv = await startMockIcosiaServer({ autoJoin: false });
    servers.push(srv);

    const { room } = createRealSessionRoom('join-ignore-preexisting-room');
    const oldVideo = {
      sid: 'TR_old_video',
      kind: TrackKind.KIND_VIDEO,
    } as unknown as RemoteTrackPublication;
    const oldAvatar = {
      identity: 'ico-avatar',
      sid: 'PA_old_avatar',
      trackPublications: new Map<string, RemoteTrackPublication>([[oldVideo.sid!, oldVideo]]),
    } as unknown as RemoteParticipant;
    room.remoteParticipants.set(oldAvatar.identity, oldAvatar);

    const previousAudio = new StubAudioOutput();
    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    session.output.audio = previousAudio;

    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_join_preexisting',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
      joinTimeoutMs: 15_000,
    } as ConstructorParameters<typeof AvatarSession>[0]);

    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      // Old avatar is already in room with a video track, new avatar never joins -> MUST time out!
      const startErrPromise = avatar
        .start(session, room, {
          livekitUrl: 'wss://unreachable.example.com',
          livekitApiKey: 'devkey',
          livekitApiSecret: 'devsecret_123456789012345678901234567890',
        })
        .catch((err: unknown) => err);

      await waitUntil(
        () =>
          (avatar as unknown as { joinWaitAbortController: unknown }).joinWaitAbortController !==
          null,
      );
      await vi.advanceTimersByTimeAsync(15_000);
      const err = await startErrPromise;
      expect(err).toBeInstanceOf(IcosiaError);

      expect(session.output.audio).toBe(previousAudio);
      expect(srv.deletedSessions).toEqual(['ses_live_1']);
    } finally {
      await finishUnderFakeTimers(session.close());
      vi.useRealTimers();
    }
  });

  it.each(['ws-disconnect', 'aclose', 'session-close', 'avatar-leaves'] as const)(
    'immediately aborts room join wait on %s',
    async (trigger) => {
      const srv = await startMockIcosiaServer({ autoJoin: false });
      servers.push(srv);

      const { room } = createRealSessionRoom(`join-abort-${trigger}`);
      const previousAudio = new StubAudioOutput();
      const session = new voice.AgentSession({
        vad: null,
        turnHandling: { turnDetection: null },
      });
      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
        outputOptions: { audioEnabled: false, transcriptionEnabled: false },
      });
      session.output.audio = previousAudio;

      const avatar = new AvatarSession({
        avatarId: 'av_ready_1',
        apiKey: `ico_test_join_abort_${trigger}`,
        baseUrl: srv.baseUrl,
        keepaliveIntervalMs: 0,
        joinTimeoutMs: 10_000,
      } as ConstructorParameters<typeof AvatarSession>[0]);

      try {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        const startPromise = avatar
          .start(session, room, {
            livekitUrl: 'wss://lk.example.com',
            livekitApiKey: 'devkey',
            livekitApiSecret: 'devsecret_123456789012345678901234567890',
          })
          .catch((err: unknown) => err);

        await waitUntil(
          () =>
            (avatar as unknown as { joinWaitAbortController: unknown }).joinWaitAbortController !==
            null,
        );

        const t0 = Date.now();
        if (trigger === 'ws-disconnect') {
          srv.wsSockets[0]!.close(1008, 'terminated');
        } else if (trigger === 'aclose') {
          await avatar.aclose();
        } else if (trigger === 'session-close') {
          await finishUnderFakeTimers(session.close());
        } else {
          // New avatar joins without video and immediately leaves
          const joined = {
            identity: 'ico-avatar',
            sid: 'PA_join_leave',
            info: { kind: 4 },
            attributes: {},
            trackPublications: new Map<string, RemoteTrackPublication>(),
          } as unknown as RemoteParticipant;
          room.remoteParticipants.set('ico-avatar', joined);
          room.emit(RoomEvent.ParticipantConnected, joined);
          room.remoteParticipants.delete('ico-avatar');
          room.emit(RoomEvent.ParticipantDisconnected, joined);
        }

        const err = await startPromise;
        expect(err).toBeInstanceOf(IcosiaError);
        expect(Date.now() - t0).toBeLessThan(1_000);
        expect(srv.deletedSessions).toEqual(['ses_live_1']);
        if (trigger !== 'session-close') {
          expect(session.output.audio).toBe(previousAudio);
        }
      } finally {
        await avatar.aclose();
        await finishUnderFakeTimers(session.close());
        vi.useRealTimers();
      }
    },
  );

  it('does not deadlock when room is not connected yet at avatar.start, and falls back to room audio if avatar never joins after room connects', async () => {
    const srv = await startMockIcosiaServer({ autoJoin: false });
    servers.push(srv);

    const { room, publishTrack } = createRealSessionRoom('unconnected-room', { connected: false });
    const capturedBySource: AudioFrame[] = [];
    vi.spyOn(AudioSource.prototype, 'captureFrame').mockImplementation(async (frame) => {
      capturedBySource.push(frame);
    });
    vi.spyOn(AudioSource.prototype, 'waitForPlayout').mockResolvedValue(undefined);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_unconnected_room',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
      joinTimeoutMs: 15_000,
    } as ConstructorParameters<typeof AvatarSession>[0]);
    const avatarErrors: AvatarError[] = [];
    avatar.on('error', (err) => avatarErrors.push(err));

    try {
      // Room is NOT connected yet -> start() must succeed without deadlocking
      await avatar.start(session, room, {
        livekitUrl: 'wss://unreachable.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

      // Now room connects (simulating ctx.connect()), but avatar never joins -> falls back after joinTimeoutMs
      room.isConnected = true;
      room.emit(RoomEvent.ConnectionStateChanged, 1);

      await waitUntil(
        () => (avatar as unknown as { deferredJoinTimer: unknown }).deferredJoinTimer !== null,
      );
      await vi.advanceTimersByTimeAsync(15_000);
      await waitUntil(() => avatarErrors.length === 1);
      expect(avatarErrors[0]!.recoverable).toBe(true);
      expect(avatarErrors[0]!.reason).toBe('participant_disconnected');
      await waitUntil(() => publishTrack.mock.calls.length === 1);

      // Subsequent reply plays over RoomIO fallback
      const frame = new AudioFrame(new Int16Array(480).fill(42), 24_000, 1, 480);
      await session.output.audio!.captureFrame(frame);
      session.output.audio!.flush();
      const ev = await finishUnderFakeTimers(session.output.audio!.waitForPlayout());
      expect(ev.interrupted).toBe(false);
      expect(capturedBySource).toHaveLength(1);
    } finally {
      await avatar.aclose();
      await finishUnderFakeTimers(session.close());
      vi.useRealTimers();
    }
  });
});

describe('AvatarSession flushed playout drain on reconnect', () => {
  const servers: MockIcosiaServer[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
  });

  function createControllableAudioStream() {
    let controller!: ReadableStreamDefaultController<AudioFrame>;
    const stream = new ReadableStream<AudioFrame>({
      start(c) {
        controller = c;
      },
    });
    return {
      stream,
      push: (frame: AudioFrame) => controller.enqueue(frame),
      end: () => controller.close(),
    };
  }

  it.each(['still-reconnecting', 'reconnected-during-drain'] as const)(
    'drains flushed utterance to full duration with interrupted=false when control WebSocket drops after audio.end (%s)',
    async (mode) => {
      const { room } = createRealSessionRoom(`flushed-drain-${mode}`);
      const startedClips: Array<{ ws: WebSocket; clipId: string }> = [];
      let holdReconnect = true;
      const heldReady: Array<() => void> = [];
      let reconnectStarted = false;
      const srv = await startMockIcosiaServer({
        holdSpeechDone: true,
        onAudioStart: (ws, clipId) => startedClips.push({ ws, clipId }),
        onSessionReadySent: () => {
          if (!room.remoteParticipants.has('ico-avatar')) {
            emitAvatarJoinAndVideo(room);
          }
        },
        onSessionStart: (attempt, ws) => {
          if (attempt === 1) return 'ready';
          reconnectStarted = true;
          if (!holdReconnect) return 'ready';
          heldReady.push(() => {
            if (ws.readyState === ws.OPEN) {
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
            }
          });
          return 'hold';
        },
      });
      servers.push(srv);

      const capturedBySource: AudioFrame[] = [];
      vi.spyOn(AudioSource.prototype, 'captureFrame').mockImplementation(async (frame) => {
        capturedBySource.push(frame);
      });
      vi.spyOn(AudioSource.prototype, 'waitForPlayout').mockResolvedValue(undefined);

      const session = new voice.AgentSession({
        vad: null,
        turnHandling: { turnDetection: null },
      });
      const avatar = new AvatarSession({
        avatarId: 'av_ready_1',
        apiKey: `ico_test_drain_${mode}`,
        baseUrl: srv.baseUrl,
        keepaliveIntervalMs: 0,
      });

      try {
        await avatar.start(session, room, {
          livekitUrl: 'wss://lk.example.com',
          livekitApiKey: 'devkey',
          livekitApiSecret: 'devsecret_123456789012345678901234567890',
        });

        const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
        (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;

        await session.start({
          agent: new voice.Agent({ instructions: 'test' }),
          room,
          inputOptions: { audioEnabled: false, textEnabled: false },
        });

        const startedEvents: voice.PlaybackStartedEvent[] = [];
        const finishedEvents: voice.PlaybackFinishedEvent[] = [];
        avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_STARTED, (ev) =>
          startedEvents.push(ev),
        );
        avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) =>
          finishedEvents.push(ev),
        );

        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

        // Utterance 1: 1.0s of audio (24,000 samples = 48,000 bytes), flushed and audio.end delivered,
        // command.on_air received -> estimated playout end = 1.0s + 0.5s tail margin = 1.5s
        const audio1 = createControllableAudioStream();
        const handle1 = session.say('sentence one', { audio: audio1.stream });
        audio1.push(new AudioFrame(new Int16Array(24_000).fill(5), 24_000, 1, 24_000));
        audio1.end();
        await waitUntil(
          () =>
            srv.wsEvents.some((e) => e.event === 'drive.speech.audio.end') &&
            startedClips.length === 1,
        );
        srv.emitOnAir(startedClips[0]!.ws, startedClips[0]!.clipId, { latency_s: 0 });
        await waitUntil(() => startedEvents.length === 1);

        // Drop control WS while server is still playing the 1.0s clip
        srv.wsSockets[0]!.close(1011, 'drop after audio.end');
        await waitUntil(() => ctrl.isReconnecting);
        await vi.advanceTimersByTimeAsync(10);
        await waitUntil(() => reconnectStarted);

        // Queue utterance 2 right away -> must NOT start playing while utterance 1 is still draining!
        const audio2 = createControllableAudioStream();
        const handle2 = session.say('sentence two', { audio: audio2.stream });
        const frame2 = new AudioFrame(new Int16Array(480).fill(9), 24_000, 1, 480);
        audio2.push(frame2);
        audio2.end();

        // At 1000ms (< 1.0s clip duration + 0.5s tail margin): utterance 1 MUST still be draining
        await vi.advanceTimersByTimeAsync(1_000);
        expect(finishedEvents).toHaveLength(0);
        expect(capturedBySource).toHaveLength(0);

        if (mode === 'reconnected-during-drain') {
          srv.holdSpeechDone = false;
          holdReconnect = false;
          heldReady.forEach((fn) => fn());
          await waitUntil(() => ctrl.isConnected);
          // Still draining utterance 1 at 1000ms -> utterance 1 not finished yet, ws2 has no audio.start yet
          expect(finishedEvents).toHaveLength(0);
          expect(
            srv.wsTimelines
              .get(srv.wsSockets[1]!)!
              .some((e) => e.kind === 'json' && e.event.event === 'drive.speech.audio.start'),
          ).toBe(false);
        }

        // Advance past remaining 500ms margin -> utterance 1 finishes as interrupted=false with full 1.0s duration!
        await vi.advanceTimersByTimeAsync(550);
        await waitUntil(() => finishedEvents.length >= 1);
        expect(finishedEvents[0]!.interrupted).toBe(false);
        expect(finishedEvents[0]!.playbackPosition).toBeCloseTo(1.0, 2);

        await finishUnderFakeTimers(handle1.waitForPlayout());
        await finishUnderFakeTimers(handle2.waitForPlayout());

        if (mode === 'still-reconnecting') {
          // Utterance 2 played on room audio AFTER utterance 1 finished draining
          expect(capturedBySource).toHaveLength(1);
          expect(capturedBySource[0]).toBe(frame2);
        } else {
          // Utterance 2 played on reconnected avatar AFTER utterance 1 finished draining
          expect(capturedBySource).toHaveLength(0);
          expect(
            srv.wsTimelines
              .get(srv.wsSockets[1]!)!
              .some((e) => e.kind === 'json' && e.event.event === 'drive.speech.audio.start'),
          ).toBe(true);
        }
      } finally {
        await avatar.aclose();
        await finishUnderFakeTimers(session.close());
        vi.useRealTimers();
      }
    },
  );

  it.each(['interrupt', 'aclose', 'session-close'] as const)(
    'immediately cancels flushed playout drain wait on %s',
    async (trigger) => {
      const { room } = createRealSessionRoom(`drain-cancel-${trigger}`);
      const srv = await startMockIcosiaServer({
        holdSpeechDone: true,
        onSessionReadySent: () => {
          if (!room.remoteParticipants.has('ico-avatar')) {
            emitAvatarJoinAndVideo(room);
          }
        },
      });
      servers.push(srv);

      const session = new voice.AgentSession({
        vad: null,
        turnHandling: { turnDetection: null },
      });
      const avatar = new AvatarSession({
        avatarId: 'av_ready_1',
        apiKey: `ico_test_drain_cancel_${trigger}`,
        baseUrl: srv.baseUrl,
        keepaliveIntervalMs: 0,
      });

      try {
        await avatar.start(session, room, {
          livekitUrl: 'wss://lk.example.com',
          livekitApiKey: 'devkey',
          livekitApiSecret: 'devsecret_123456789012345678901234567890',
        });

        const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
        (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 500;

        await session.start({
          agent: new voice.Agent({ instructions: 'test' }),
          room,
          inputOptions: { audioEnabled: false, textEnabled: false },
        });

        const wrapped = session.output.audio!;
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        // 3.0s audio clip flushed and audio.end delivered
        const frame = new AudioFrame(new Int16Array(72_000).fill(5), 24_000, 1, 72_000);
        await wrapped.captureFrame(frame);
        wrapped.flush();
        await waitUntil(() => srv.wsEvents.some((e) => e.event === 'drive.speech.audio.end'));

        // Drop WS so finishClip enters drain wait
        srv.wsSockets[0]!.close(1011, 'drop');
        await waitUntil(
          () =>
            ctrl.isReconnecting &&
            (avatar.audioOutput as unknown as { tailDrainWaiter: unknown }).tailDrainWaiter !==
              null,
        );

        const t0 = Date.now();
        const playoutPromise = wrapped.waitForPlayout();
        if (trigger === 'interrupt') {
          wrapped.clearBuffer();
          const ev = await playoutPromise;
          expect(ev.interrupted).toBe(true);
        } else if (trigger === 'aclose') {
          await avatar.aclose();
          const ev = await playoutPromise;
          expect(ev.interrupted).toBe(true);
        } else {
          await finishUnderFakeTimers(session.close());
          const ev = await playoutPromise;
          expect(ev.interrupted).toBe(true);
        }
        expect(Date.now() - t0).toBeLessThan(500);
      } finally {
        await avatar.aclose();
        await finishUnderFakeTimers(session.close());
        vi.useRealTimers();
      }
    },
  );
});

describe('AvatarSession deferred interrupt replay after reconnect', () => {
  const servers: MockIcosiaServer[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
  });

  function createControllableAudioStream() {
    let controller!: ReadableStreamDefaultController<AudioFrame>;
    const stream = new ReadableStream<AudioFrame>({
      start(c) {
        controller = c;
      },
    });
    return {
      stream,
      push: (frame: AudioFrame) => controller.enqueue(frame),
      end: () => controller.close(),
    };
  }

  it('replays undelivered interrupt after reconnect before opening next clip when old audio is still playing, without cutting off the new reply', async () => {
    const { room } = createRealSessionRoom('deferred-interrupt-replay-room');
    let holdReconnect = true;
    const heldReady: Array<() => void> = [];
    let reconnectStarted = false;
    const srv = await startMockIcosiaServer({
      onSessionReadySent: () => {
        if (!room.remoteParticipants.has('ico-avatar')) {
          emitAvatarJoinAndVideo(room);
        }
      },
      onSessionStart: (attempt, ws) => {
        if (attempt === 1) return 'ready';
        reconnectStarted = true;
        if (!holdReconnect) return 'ready';
        heldReady.push(() => {
          if (ws.readyState === ws.OPEN) {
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
          }
        });
        return 'hold';
      },
    });
    servers.push(srv);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_deferred_int',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });

      const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
      (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;

      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      const finishedEvents: voice.PlaybackFinishedEvent[] = [];
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) =>
        finishedEvents.push(ev),
      );

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

      // Start a 2.0s speech clip on ws1
      const audio1 = createControllableAudioStream();
      const handle1 = session.say('long utterance', { audio: audio1.stream });
      audio1.push(new AudioFrame(new Int16Array(48_000).fill(5), 24_000, 1, 48_000));
      await waitUntil(() => srv.audioBytesTotal === 96_000);

      // Drop ws1; ws2 connects (still unready)
      srv.wsSockets[0]!.close(1011, 'drop');
      await waitUntil(() => ctrl.isReconnecting);
      await vi.advanceTimersByTimeAsync(10);
      await waitUntil(() => reconnectStarted);

      // User interrupts while control WS is disconnected! (still ~1.99s left on server)
      handle1.interrupt();
      await finishUnderFakeTimers(handle1.waitForPlayout());
      expect(finishedEvents).toHaveLength(1);
      expect(finishedEvents[0]!.interrupted).toBe(true);

      // Reconnect succeeds while old audio is still estimated to be playing (< 2.0s)
      holdReconnect = false;
      heldReady.forEach((fn) => fn());
      await waitUntil(() => ctrl.isConnected);

      // Immediately start a new reply on ws2 -> interrupt MUST be sent BEFORE new clip's audio.start
      const audio2 = createControllableAudioStream();
      const handle2 = session.say('new reply after interrupt', { audio: audio2.stream });
      audio2.push(new AudioFrame(new Int16Array(480).fill(9), 24_000, 1, 480));
      audio2.end();
      await finishUnderFakeTimers(handle2.waitForPlayout());
      await waitUntil(() => finishedEvents.length === 2);

      expect(finishedEvents[1]!.interrupted).toBe(false);

      // Verify exact timeline on ws2:
      // session.start -> intervene.interrupt -> drive.speech.audio.start -> binary(960) -> drive.speech.audio.end
      const ws2Timeline = srv.wsTimelines.get(srv.wsSockets[1]!)!;
      expect(ws2Timeline).toHaveLength(5);
      expect(ws2Timeline[0]).toMatchObject({ kind: 'json', event: { event: 'session.start' } });
      expect(ws2Timeline[1]).toMatchObject({
        kind: 'json',
        event: { event: 'intervene.interrupt' },
      });
      expect(ws2Timeline[2]).toMatchObject({
        kind: 'json',
        event: { event: 'drive.speech.audio.start' },
      });
      const clip2Id = String(
        (ws2Timeline[2] as { kind: 'json'; event: Record<string, unknown> }).event.id,
      );
      expect(ws2Timeline[3]).toEqual({ kind: 'binary', bytes: 960 });
      expect(ws2Timeline[4]).toMatchObject({
        kind: 'json',
        event: { event: 'drive.speech.audio.end', id: clip2Id },
      });
    } finally {
      await avatar.aclose();
      await finishUnderFakeTimers(session.close());
      vi.useRealTimers();
    }
  });

  it('skips replaying undelivered interrupt after reconnect when old audio is already estimated to have finished', async () => {
    const { room } = createRealSessionRoom('deferred-interrupt-expired-room');
    const startedClips: Array<{ ws: WebSocket; clipId: string }> = [];
    let holdReconnect = true;
    const heldReady: Array<() => void> = [];
    let reconnectStarted = false;
    const srv = await startMockIcosiaServer({
      onAudioStart: (ws, clipId) => startedClips.push({ ws, clipId }),
      onSessionReadySent: () => {
        if (!room.remoteParticipants.has('ico-avatar')) {
          emitAvatarJoinAndVideo(room);
        }
      },
      onSessionStart: (attempt, ws) => {
        if (attempt === 1) return 'ready';
        reconnectStarted = true;
        if (!holdReconnect) return 'ready';
        heldReady.push(() => {
          if (ws.readyState === ws.OPEN) {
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
          }
        });
        return 'hold';
      },
    });
    servers.push(srv);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_deferred_int_expired',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });

      const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
      (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;

      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      const startedEvents: voice.PlaybackStartedEvent[] = [];
      const finishedEvents: voice.PlaybackFinishedEvent[] = [];
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_STARTED, (ev) =>
        startedEvents.push(ev),
      );
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) =>
        finishedEvents.push(ev),
      );

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

      // Start a short 200ms unflushed clip on ws1 and receive command.on_air ->
      // estimated end = 200ms + 500ms tail margin + 3000ms unflushed window margin = 3700ms
      const audio1 = createControllableAudioStream();
      const handle1 = session.say('short utterance', { audio: audio1.stream });
      audio1.push(new AudioFrame(new Int16Array(4_800).fill(5), 24_000, 1, 4_800));
      await waitUntil(() => srv.audioBytesTotal === 9_600 && startedClips.length === 1);
      srv.emitOnAir(startedClips[0]!.ws, startedClips[0]!.clipId, { latency_s: 0 });
      await waitUntil(() => startedEvents.length === 1);

      // Drop ws1; ws2 connects (still unready)
      srv.wsSockets[0]!.close(1011, 'drop');
      await waitUntil(() => ctrl.isReconnecting);
      await vi.advanceTimersByTimeAsync(10);
      await waitUntil(() => reconnectStarted);

      // User interrupts while disconnected (at t=10ms)
      handle1.interrupt();
      await finishUnderFakeTimers(handle1.waitForPlayout());

      // Advance past the 200ms clip + 500ms margin + 3000ms unflushed window margin BEFORE reconnect completes
      await vi.advanceTimersByTimeAsync(3_800);
      holdReconnect = false;
      heldReady.forEach((fn) => fn());
      await waitUntil(() => ctrl.isConnected);

      // New reply on ws2 -> NO intervene.interrupt should be sent!
      const audio2 = createControllableAudioStream();
      const handle2 = session.say('reply after old finished', { audio: audio2.stream });
      audio2.push(new AudioFrame(new Int16Array(480).fill(9), 24_000, 1, 480));
      audio2.end();
      await finishUnderFakeTimers(handle2.waitForPlayout());
      await waitUntil(() => finishedEvents.length === 2);

      const ws2Timeline = srv.wsTimelines.get(srv.wsSockets[1]!)!;
      expect(ws2Timeline).toHaveLength(4);
      expect(ws2Timeline[0]).toMatchObject({ kind: 'json', event: { event: 'session.start' } });
      expect(ws2Timeline[1]).toMatchObject({
        kind: 'json',
        event: { event: 'drive.speech.audio.start' },
      });
      expect(
        ws2Timeline.some((e) => e.kind === 'json' && e.event.event === 'intervene.interrupt'),
      ).toBe(false);
    } finally {
      await avatar.aclose();
      await finishUnderFakeTimers(session.close());
      vi.useRealTimers();
    }
  });
});

describe('AvatarSession on-air playback timing', () => {
  const servers: MockIcosiaServer[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
  });

  function createControllableAudioStream() {
    let controller!: ReadableStreamDefaultController<AudioFrame>;
    const stream = new ReadableStream<AudioFrame>({
      start(c) {
        controller = c;
      },
    });
    return {
      stream,
      push: (frame: AudioFrame) => controller.enqueue(frame),
      end: () => controller.close(),
    };
  }

  it('defers playbackStarted until command.on_air and preserves agent state and transcript sync', async () => {
    const { room } = createRealSessionRoom('on-air-deferred-start-room');
    const startedClips: Array<{ ws: WebSocket; clipId: string }> = [];
    const srv = await startMockIcosiaServer({
      holdSpeechDone: true,
      onAudioStart: (ws, clipId) => startedClips.push({ ws, clipId }),
      onSessionReadySent: () => {
        if (!room.remoteParticipants.has('ico-avatar')) {
          emitAvatarJoinAndVideo(room);
        }
      },
    });
    servers.push(srv);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_on_air_start',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    const agentStates: string[] = [];
    session.on(voice.AgentSessionEventTypes.AgentStateChanged, (ev) => {
      agentStates.push(ev.newState);
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      const startedEvents: voice.PlaybackStartedEvent[] = [];
      const finishedEvents: voice.PlaybackFinishedEvent[] = [];
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_STARTED, (ev) =>
        startedEvents.push(ev),
      );
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) =>
        finishedEvents.push(ev),
      );

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const openTime = Date.now();

      const audio = createControllableAudioStream();
      const handle = session.say('Hello from on air', { audio: audio.stream });
      audio.push(new AudioFrame(new Int16Array(24_000).fill(5), 24_000, 1, 24_000));
      audio.end();

      await waitUntil(() => srv.wsEvents.some((e) => e.event === 'drive.speech.audio.end'));
      expect(startedClips).toHaveLength(1);

      // Even after 4000ms (before command.on_air), playbackStarted MUST NOT have fired yet
      await vi.advanceTimersByTimeAsync(4_000);
      expect(startedEvents).toHaveLength(0);
      expect(agentStates).not.toContain('speaking');

      // At 4500ms, server sends command.on_air -> playbackStarted fires with on_air timestamp
      await vi.advanceTimersByTimeAsync(500);
      const expectedOnAirTime = Date.now();
      expect(expectedOnAirTime - openTime).toBe(4_500);
      srv.emitOnAir(startedClips[0]!.ws, startedClips[0]!.clipId, {
        latency_s: 4.5,
        stream_s: 10.2,
      });

      await waitUntil(() => startedEvents.length === 1);
      expect(startedEvents[0]!.createdAt).toBe(expectedOnAirTime);
      await waitUntil(() => agentStates.includes('speaking'));

      // At +1000ms, server sends command.done -> finishes cleanly with single started/finished
      await vi.advanceTimersByTimeAsync(1_000);
      srv.emitDone(startedClips[0]!.ws, startedClips[0]!.clipId);
      await finishUnderFakeTimers(handle.waitForPlayout());

      expect(startedEvents).toHaveLength(1);
      expect(finishedEvents).toHaveLength(1);
      expect(finishedEvents[0]!.interrupted).toBe(false);
      expect(finishedEvents[0]!.playbackPosition).toBeCloseTo(1.0, 2);
      const assistantMsgs = session.history.items.filter(
        (item) => item.type === 'message' && item.role === 'assistant',
      );
      expect(assistantMsgs).toHaveLength(1);
      expect(assistantMsgs[0]!.type === 'message' ? assistantMsgs[0]!.textContent : '').toBe(
        'Hello from on air',
      );
    } finally {
      await avatar.aclose();
      await finishUnderFakeTimers(session.close());
      vi.useRealTimers();
    }
  });

  it('reports playbackPosition=0 and omits playbackStarted when interrupted before command.on_air', async () => {
    const { room } = createRealSessionRoom('interrupt-before-on-air-room');
    const startedClips: Array<{ ws: WebSocket; clipId: string }> = [];
    const srv = await startMockIcosiaServer({
      holdSpeechDone: true,
      onAudioStart: (ws, clipId) => startedClips.push({ ws, clipId }),
      onSessionReadySent: () => {
        if (!room.remoteParticipants.has('ico-avatar')) {
          emitAvatarJoinAndVideo(room);
        }
      },
    });
    servers.push(srv);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_int_before_on_air',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      const startedEvents: voice.PlaybackStartedEvent[] = [];
      const finishedEvents: voice.PlaybackFinishedEvent[] = [];
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_STARTED, (ev) =>
        startedEvents.push(ev),
      );
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) =>
        finishedEvents.push(ev),
      );

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

      const audio1 = createControllableAudioStream();
      const handle1 = session.say('Never spoken before interrupt', { audio: audio1.stream });
      audio1.push(new AudioFrame(new Int16Array(48_000).fill(5), 24_000, 1, 48_000));
      await waitUntil(() => srv.audioBytesTotal === 96_000);

      // Advance 2500ms while server has still not sent command.on_air, then interrupt
      await vi.advanceTimersByTimeAsync(2_500);
      handle1.interrupt();
      await finishUnderFakeTimers(handle1.waitForPlayout());

      expect(startedEvents).toHaveLength(0);
      expect(finishedEvents).toHaveLength(1);
      expect(finishedEvents[0]!.interrupted).toBe(true);
      expect(finishedEvents[0]!.playbackPosition).toBe(0);

      // Next utterance still works normally after pre-on-air interruption
      const audio2 = createControllableAudioStream();
      const handle2 = session.say('Spoken second reply', { audio: audio2.stream });
      audio2.push(new AudioFrame(new Int16Array(24_000).fill(6), 24_000, 1, 24_000));
      audio2.end();
      await waitUntil(() => startedClips.length === 2);
      srv.emitOnAir(startedClips[1]!.ws, startedClips[1]!.clipId, { latency_s: 4.0 });
      await waitUntil(() => startedEvents.length === 1);
      srv.emitDone(startedClips[1]!.ws, startedClips[1]!.clipId);
      await finishUnderFakeTimers(handle2.waitForPlayout());

      expect(startedEvents).toHaveLength(1);
      expect(finishedEvents).toHaveLength(2);
      expect(finishedEvents[1]!.interrupted).toBe(false);
    } finally {
      await avatar.aclose();
      await finishUnderFakeTimers(session.close());
      vi.useRealTimers();
    }
  });

  it('continues on avatar without switching to room audio when reconnecting in 2.2s before command.on_air', async () => {
    const { room } = createRealSessionRoom('reconnect-2200ms-before-on-air-room');
    let holdReconnect = true;
    const heldReady: Array<() => void> = [];
    let reconnectStarted = false;
    const srv = await startMockIcosiaServer({
      onSessionReadySent: () => {
        if (!room.remoteParticipants.has('ico-avatar')) {
          emitAvatarJoinAndVideo(room);
        }
      },
      onSessionStart: (attempt, ws) => {
        if (attempt === 1) return 'ready';
        reconnectStarted = true;
        if (!holdReconnect) return 'ready';
        heldReady.push(() => {
          if (ws.readyState === ws.OPEN) {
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
          }
        });
        return 'hold';
      },
    });
    servers.push(srv);

    const capturedBySource: AudioFrame[] = [];
    vi.spyOn(AudioSource.prototype, 'captureFrame').mockImplementation(async (frame) => {
      capturedBySource.push(frame);
    });
    vi.spyOn(AudioSource.prototype, 'waitForPlayout').mockResolvedValue(undefined);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_reconn_2200ms',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
      (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;

      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      const startedEvents: voice.PlaybackStartedEvent[] = [];
      const finishedEvents: voice.PlaybackFinishedEvent[] = [];
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_STARTED, (ev) =>
        startedEvents.push(ev),
      );
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) =>
        finishedEvents.push(ev),
      );

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

      // Push 0.5s of audio on ws1 (old timing would expire after 1.0s grace and wrongly switch to room audio at 2.2s!)
      const audio = createControllableAudioStream();
      const handle = session.say('keep speaking on avatar after 2.2s reconnect', {
        audio: audio.stream,
      });
      audio.push(new AudioFrame(new Int16Array(12_000).fill(5), 24_000, 1, 12_000));
      await waitUntil(() => srv.audioBytesTotal === 24_000);

      // Drop ws1 before on_air; push frame 2 while reconnecting
      srv.wsSockets[0]!.close(1011, 'transient drop');
      await waitUntil(() => ctrl.isReconnecting);
      await vi.advanceTimersByTimeAsync(10);
      await waitUntil(() => reconnectStarted);

      audio.push(new AudioFrame(new Int16Array(12_000).fill(6), 24_000, 1, 12_000));
      audio.end();
      await waitUntil(
        () =>
          (avatar.audioOutput as unknown as { reconnectWaiter: unknown }).reconnectWaiter !== null,
      );

      // Reconnect takes 2.2s (well inside default 5s on_air delay + 0.5s audio + 0.5s margin = 6.0s)
      await vi.advanceTimersByTimeAsync(2_200);
      expect(capturedBySource).toHaveLength(0);

      holdReconnect = false;
      heldReady.forEach((fn) => fn());
      await waitUntil(() => ctrl.isConnected);
      await waitUntil(() => finishedEvents.length === 1);
      await finishUnderFakeTimers(handle.waitForPlayout());

      // Never switched to room audio; reopened with when='queue' on ws2
      expect(capturedBySource).toHaveLength(0);
      expect(startedEvents).toHaveLength(1);
      expect(finishedEvents).toHaveLength(1);
      expect(finishedEvents[0]!.interrupted).toBe(false);
      expect(finishedEvents[0]!.playbackPosition).toBeCloseTo(1.0, 2);

      const ws2Timeline = srv.wsTimelines.get(srv.wsSockets[1]!)!;
      expect(ws2Timeline[1]).toMatchObject({
        kind: 'json',
        event: { event: 'drive.speech.audio.start', when: 'queue' },
      });
    } finally {
      await avatar.aclose();
      await finishUnderFakeTimers(session.close());
      vi.useRealTimers();
    }
  });

  it('waits until estimated on_air plus duration and safety margin before switching to room audio on long mid-speech disconnect', async () => {
    const { room } = createRealSessionRoom('long-disconnect-before-on-air-room');
    let reconnectStarted = false;
    const srv = await startMockIcosiaServer({
      onSessionReadySent: () => {
        if (!room.remoteParticipants.has('ico-avatar')) {
          emitAvatarJoinAndVideo(room);
        }
      },
      onSessionStart: (attempt) => {
        if (attempt === 1) return 'ready';
        reconnectStarted = true;
        return 'hold';
      },
    });
    servers.push(srv);

    const capturedBySource: AudioFrame[] = [];
    vi.spyOn(AudioSource.prototype, 'captureFrame').mockImplementation(async (frame) => {
      capturedBySource.push(frame);
    });
    vi.spyOn(AudioSource.prototype, 'waitForPlayout').mockResolvedValue(undefined);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_long_drop_on_air',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
      (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;

      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      const startedEvents: voice.PlaybackStartedEvent[] = [];
      const finishedEvents: voice.PlaybackFinishedEvent[] = [];
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_STARTED, (ev) =>
        startedEvents.push(ev),
      );
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) =>
        finishedEvents.push(ev),
      );

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const openTime = Date.now();

      // Send 2.0s unflushed audio on ws1 (no on_air, no audio.end -> estimated start = +5000ms,
      // end = +5000 + 2000 + 500 + 3000 = +10500ms)
      const audio = createControllableAudioStream();
      const handle = session.say('long disconnect mid speech', { audio: audio.stream });
      audio.push(new AudioFrame(new Int16Array(48_000).fill(5), 24_000, 1, 48_000));
      await waitUntil(() => srv.audioBytesTotal === 96_000);

      srv.wsSockets[0]!.close(1011, 'long drop');
      await waitUntil(() => ctrl.isReconnecting);
      await vi.advanceTimersByTimeAsync(10);
      await waitUntil(() => reconnectStarted);

      const frame2 = new AudioFrame(new Int16Array(480).fill(77), 24_000, 1, 480);
      audio.push(frame2);
      await waitUntil(
        () =>
          (avatar.audioOutput as unknown as { reconnectWaiter: unknown }).reconnectWaiter !== null,
      );

      // At 2500ms (past 2.0s audio duration, before 5.0s on_air): MUST NOT switch yet
      await vi.advanceTimersByTimeAsync(2_490);
      expect(capturedBySource).toHaveLength(0);

      // At 10100ms (inside 500ms tail + 3000ms unflushed window margin): MUST NOT switch yet
      await vi.advanceTimersByTimeAsync(7_600);
      expect(capturedBySource).toHaveLength(0);
      // Estimated playbackStarted already fired at +5000ms
      expect(startedEvents).toHaveLength(1);
      expect(startedEvents[0]!.createdAt).toBe(openTime + 5_000);

      // At 10600ms (past 5000 + 2000 + 500 + 3000): switches to room audio and delivers waiting frame2
      await vi.advanceTimersByTimeAsync(500);
      await waitUntil(() => capturedBySource.length === 1);
      expect(capturedBySource[0]).toBe(frame2);

      audio.end();
      await finishUnderFakeTimers(handle.waitForPlayout());

      expect(startedEvents).toHaveLength(1);
      expect(finishedEvents).toHaveLength(1);
      expect(finishedEvents[0]!.interrupted).toBe(false);
    } finally {
      await avatar.aclose();
      await finishUnderFakeTimers(session.close());
      vi.useRealTimers();
    }
  });

  it('waits until estimated on_air plus duration and margin when control WebSocket drops after audio.end before on_air', async () => {
    const { room } = createRealSessionRoom('flushed-before-on-air-room');
    let reconnectStarted = false;
    const srv = await startMockIcosiaServer({
      holdSpeechDone: true,
      onSessionReadySent: () => {
        if (!room.remoteParticipants.has('ico-avatar')) {
          emitAvatarJoinAndVideo(room);
        }
      },
      onSessionStart: (attempt) => {
        if (attempt === 1) return 'ready';
        reconnectStarted = true;
        return 'hold';
      },
    });
    servers.push(srv);

    const capturedBySource: AudioFrame[] = [];
    vi.spyOn(AudioSource.prototype, 'captureFrame').mockImplementation(async (frame) => {
      capturedBySource.push(frame);
    });
    vi.spyOn(AudioSource.prototype, 'waitForPlayout').mockResolvedValue(undefined);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_flushed_pre_on_air',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
      (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;

      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      const startedEvents: voice.PlaybackStartedEvent[] = [];
      const finishedEvents: Array<{ ev: voice.PlaybackFinishedEvent; at: number }> = [];
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_STARTED, (ev) =>
        startedEvents.push(ev),
      );
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) =>
        finishedEvents.push({ ev, at: Date.now() }),
      );

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const openTime = Date.now();

      // 1.0s audio flushed and audio.end sent before on_air -> estimated end = +5000 + 1000 + 500 = +6500ms
      const audio1 = createControllableAudioStream();
      const handle1 = session.say('flushed before on air', { audio: audio1.stream });
      audio1.push(new AudioFrame(new Int16Array(24_000).fill(5), 24_000, 1, 24_000));
      audio1.end();
      await waitUntil(() => srv.wsEvents.some((e) => e.event === 'drive.speech.audio.end'));

      srv.wsSockets[0]!.close(1011, 'drop after audio.end');
      await waitUntil(() => ctrl.isReconnecting);
      await vi.advanceTimersByTimeAsync(10);
      await waitUntil(() => reconnectStarted);

      const audio2 = createControllableAudioStream();
      const handle2 = session.say('next reply', { audio: audio2.stream });
      const frame2 = new AudioFrame(new Int16Array(480).fill(9), 24_000, 1, 480);
      audio2.push(frame2);
      audio2.end();

      // At 2000ms (past 1.0s duration, before 5.0s estimated on_air): still draining!
      await vi.advanceTimersByTimeAsync(1_990);
      expect(finishedEvents).toHaveLength(0);
      expect(capturedBySource).toHaveLength(0);

      // At 6100ms (inside 500ms margin): still draining!
      await vi.advanceTimersByTimeAsync(4_100);
      expect(finishedEvents).toHaveLength(0);
      expect(capturedBySource).toHaveLength(0);

      // At 6600ms (past 6500ms): utterance 1 completes normally, utterance 2 plays on room audio
      await vi.advanceTimersByTimeAsync(500);
      await waitUntil(() => finishedEvents.length >= 1);
      expect(finishedEvents[0]!.ev.interrupted).toBe(false);
      expect(finishedEvents[0]!.ev.playbackPosition).toBeCloseTo(1.0, 2);
      expect(startedEvents[0]!.createdAt).toBe(openTime + 5_000);
      expect(startedEvents[0]!.createdAt).toBeLessThanOrEqual(finishedEvents[0]!.at);

      await finishUnderFakeTimers(handle1.waitForPlayout());
      await finishUnderFakeTimers(handle2.waitForPlayout());
      expect(capturedBySource).toHaveLength(1);
      expect(capturedBySource[0]).toBe(frame2);
    } finally {
      await avatar.aclose();
      await finishUnderFakeTimers(session.close());
      vi.useRealTimers();
    }
  });

  it('uses actual command.on_air timing when disconnecting after on_air and learns latency_s for later pre-on-air estimates', async () => {
    const { room } = createRealSessionRoom('after-on-air-and-learned-latency-room');
    const startedClips: Array<{ ws: WebSocket; clipId: string }> = [];
    let holdReconnect = false;
    const heldReady: Array<() => void> = [];
    const srv = await startMockIcosiaServer({
      holdSpeechDone: true,
      onAudioStart: (ws, clipId) => startedClips.push({ ws, clipId }),
      onSessionReadySent: () => {
        if (!room.remoteParticipants.has('ico-avatar')) {
          emitAvatarJoinAndVideo(room);
        }
      },
      onSessionStart: (attempt, ws) => {
        if (attempt === 1 || !holdReconnect) return 'ready';
        heldReady.push(() => {
          if (ws.readyState === ws.OPEN) {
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
          }
        });
        return 'hold';
      },
    });
    servers.push(srv);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_learned_latency',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
      (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;

      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      const startedEvents: voice.PlaybackStartedEvent[] = [];
      const finishedEvents: voice.PlaybackFinishedEvent[] = [];
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_STARTED, (ev) =>
        startedEvents.push(ev),
      );
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) =>
        finishedEvents.push(ev),
      );

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

      // Utterance 1 (1.0s audio): receives on_air at +3000ms with latency_s=2.5, then drops at +3500ms
      // Remaining after drop: 0.5s audio + 0.5s margin = 1.0s (finishes at +4500ms)
      const audio1 = createControllableAudioStream();
      const handle1 = session.say('after on air drop', { audio: audio1.stream });
      audio1.push(new AudioFrame(new Int16Array(24_000).fill(5), 24_000, 1, 24_000));
      audio1.end();
      await waitUntil(() => srv.wsEvents.some((e) => e.event === 'drive.speech.audio.end'));

      await vi.advanceTimersByTimeAsync(3_000);
      srv.emitOnAir(startedClips[0]!.ws, startedClips[0]!.clipId, { latency_s: 2.5 });
      await waitUntil(() => startedEvents.length === 1);
      await vi.advanceTimersByTimeAsync(500);

      holdReconnect = true;
      srv.wsSockets[0]!.close(1011, 'drop after on_air');
      await waitUntil(() => ctrl.isReconnecting);
      await vi.advanceTimersByTimeAsync(10);

      // At +700ms after drop (< 1.0s remaining including 0.5s margin): still draining
      await vi.advanceTimersByTimeAsync(690);
      expect(finishedEvents).toHaveLength(0);

      // At +1100ms after drop (> 1.0s remaining): finishes cleanly
      await vi.advanceTimersByTimeAsync(400);
      await waitUntil(() => finishedEvents.length === 1);
      expect(finishedEvents[0]!.interrupted).toBe(false);
      expect(finishedEvents[0]!.playbackPosition).toBeCloseTo(1.0, 2);
      await finishUnderFakeTimers(handle1.waitForPlayout());

      // Reconnect so Utterance 2 runs on avatar, testing learned latency_s = 2.5s (NOT default 5s!)
      holdReconnect = false;
      heldReady.forEach((fn) => fn());
      await waitUntil(() => ctrl.isConnected);

      // Utterance 2 (1.0s audio): drops BEFORE on_air -> uses learned 2500ms + 1000ms + 500ms = 4000ms
      const audio2 = createControllableAudioStream();
      const handle2 = session.say('learned latency drop', { audio: audio2.stream });
      audio2.push(new AudioFrame(new Int16Array(24_000).fill(6), 24_000, 1, 24_000));
      audio2.end();
      await waitUntil(() => startedClips.length === 2);
      await waitUntil(
        () => srv.wsEvents.filter((e) => e.event === 'drive.speech.audio.end').length === 2,
      );

      holdReconnect = true;
      srv.wsSockets[1]!.close(1011, 'drop 2 before on_air');
      await waitUntil(() => ctrl.isReconnecting);
      await vi.advanceTimersByTimeAsync(10);

      // At 3600ms (< 4000ms): still draining
      await vi.advanceTimersByTimeAsync(3_590);
      expect(finishedEvents).toHaveLength(1);

      // At 4100ms (> 4000ms, well before default 6500ms): finished using learned latency_s=2.5s!
      await vi.advanceTimersByTimeAsync(500);
      await waitUntil(() => finishedEvents.length === 2);
      expect(finishedEvents[1]!.interrupted).toBe(false);
      await finishUnderFakeTimers(handle2.waitForPlayout());
    } finally {
      await avatar.aclose();
      await finishUnderFakeTimers(session.close());
      vi.useRealTimers();
    }
  });

  it('replays undelivered interrupt after reconnect when disconnected before on_air and clip is still estimated to be playing', async () => {
    const { room } = createRealSessionRoom('interrupt-during-drop-before-on-air-room');
    let holdReconnect = true;
    const heldReady: Array<() => void> = [];
    let reconnectStarted = false;
    const srv = await startMockIcosiaServer({
      onSessionReadySent: () => {
        if (!room.remoteParticipants.has('ico-avatar')) {
          emitAvatarJoinAndVideo(room);
        }
      },
      onSessionStart: (attempt, ws) => {
        if (attempt === 1) return 'ready';
        reconnectStarted = true;
        if (!holdReconnect) return 'ready';
        heldReady.push(() => {
          if (ws.readyState === ws.OPEN) {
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
          }
        });
        return 'hold';
      },
    });
    servers.push(srv);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_int_drop_pre_on_air',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
      (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;

      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      const startedEvents: voice.PlaybackStartedEvent[] = [];
      const finishedEvents: voice.PlaybackFinishedEvent[] = [];
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_STARTED, (ev) =>
        startedEvents.push(ev),
      );
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) =>
        finishedEvents.push(ev),
      );

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

      // Short 500ms audio clip without on_air -> estimated start 5000ms, end 6000ms
      const audio1 = createControllableAudioStream();
      const handle1 = session.say('short clip interrupted during drop', { audio: audio1.stream });
      audio1.push(new AudioFrame(new Int16Array(12_000).fill(5), 24_000, 1, 12_000));
      await waitUntil(() => srv.audioBytesTotal === 24_000);

      srv.wsSockets[0]!.close(1011, 'drop');
      await waitUntil(() => ctrl.isReconnecting);
      await vi.advanceTimersByTimeAsync(10);
      await waitUntil(() => reconnectStarted);

      // Interrupt at 10ms (before estimated on_air -> playbackPosition=0, no playbackStarted)
      handle1.interrupt();
      await finishUnderFakeTimers(handle1.waitForPlayout());
      expect(startedEvents).toHaveLength(0);
      expect(finishedEvents).toHaveLength(1);
      expect(finishedEvents[0]!.interrupted).toBe(true);
      expect(finishedEvents[0]!.playbackPosition).toBe(0);

      // Advance 2200ms (past 500ms audio duration, but well before 6000ms estimated end!)
      await vi.advanceTimersByTimeAsync(2_200);
      holdReconnect = false;
      heldReady.forEach((fn) => fn());
      await waitUntil(() => ctrl.isConnected);

      const audio2 = createControllableAudioStream();
      const handle2 = session.say('reply after interrupt', { audio: audio2.stream });
      audio2.push(new AudioFrame(new Int16Array(480).fill(9), 24_000, 1, 480));
      audio2.end();
      await finishUnderFakeTimers(handle2.waitForPlayout());

      const ws2Timeline = srv.wsTimelines.get(srv.wsSockets[1]!)!;
      expect(ws2Timeline[1]).toMatchObject({
        kind: 'json',
        event: { event: 'intervene.interrupt' },
      });
      expect(ws2Timeline[2]).toMatchObject({
        kind: 'json',
        event: { event: 'drive.speech.audio.start' },
      });
    } finally {
      await avatar.aclose();
      await finishUnderFakeTimers(session.close());
      vi.useRealTimers();
    }
  });

  it('ensures consecutive queued clip after reconnect does not estimate start earlier than prior clip end', async () => {
    const { room } = createRealSessionRoom('queued-clip-monotonic-start-room');
    const startedClips: Array<{ ws: WebSocket; clipId: string }> = [];
    let holdReconnect = false;
    const heldReady: Array<() => void> = [];
    const srv = await startMockIcosiaServer({
      holdSpeechDone: true,
      onAudioStart: (ws, clipId) => startedClips.push({ ws, clipId }),
      onSessionReadySent: () => {
        if (!room.remoteParticipants.has('ico-avatar')) {
          emitAvatarJoinAndVideo(room);
        }
      },
      onSessionStart: (attempt, ws) => {
        if (attempt === 1 || !holdReconnect) return 'ready';
        heldReady.push(() => {
          if (ws.readyState === ws.OPEN) {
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
          }
        });
        return 'hold';
      },
    });
    servers.push(srv);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_queued_monotonic',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
      (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;

      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      const startedEvents: voice.PlaybackStartedEvent[] = [];
      const finishedEvents: voice.PlaybackFinishedEvent[] = [];
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_STARTED, (ev) =>
        startedEvents.push(ev),
      );
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) =>
        finishedEvents.push(ev),
      );

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

      // Clip 1: 4.0s audio, receives on_air at +1000ms with latency_s=1.0 -> plays until 1000+4000+500 = 5500ms
      const audio = createControllableAudioStream();
      const handle = session.say('two part queued clip', { audio: audio.stream });
      audio.push(new AudioFrame(new Int16Array(96_000).fill(5), 24_000, 1, 96_000));
      await waitUntil(() => srv.audioBytesTotal === 192_000);

      await vi.advanceTimersByTimeAsync(1_000);
      srv.emitOnAir(startedClips[0]!.ws, startedClips[0]!.clipId, { latency_s: 1.0 });
      await waitUntil(() => startedEvents.length === 1);

      // Drop ws1 at 1500ms, reconnect at 2000ms, push 0.5s frame 2 + end -> reopens clip 2 with when='queue'
      await vi.advanceTimersByTimeAsync(500);
      holdReconnect = true;
      srv.wsSockets[0]!.close(1011, 'drop 1');
      await waitUntil(() => ctrl.isReconnecting);
      await vi.advanceTimersByTimeAsync(10);

      audio.push(new AudioFrame(new Int16Array(12_000).fill(6), 24_000, 1, 12_000));
      audio.end();
      await waitUntil(
        () =>
          (avatar.audioOutput as unknown as { reconnectWaiter: unknown }).reconnectWaiter !== null,
      );

      await vi.advanceTimersByTimeAsync(490);
      holdReconnect = false;
      heldReady.forEach((fn) => fn());
      await waitUntil(() => ctrl.isConnected);
      await waitUntil(
        () => srv.wsEvents.filter((e) => e.event === 'drive.speech.audio.end').length === 1,
      );

      // Now t=2000ms: clip 1 (unflushed 4.0s, on_air=+1000ms) ends at 1000+4000+500+3000 = 8500ms.
      // Clip 2 (flushed 0.5s) was opened at t=2000ms with learned latency=1000ms, so naive start
      // would be 3000ms (end 4000ms), BEFORE clip 1 ends at 8500ms!
      // Drop ws2 immediately at t=2000ms -> clip 2 must estimate start >= 8500ms, end >= 9500ms!
      holdReconnect = true;
      srv.wsSockets[1]!.close(1011, 'drop 2');
      await waitUntil(() => ctrl.isReconnecting);
      await vi.advanceTimersByTimeAsync(10);

      // At t=8800ms (past naive 4000ms, inside clip 2): MUST still be draining!
      await vi.advanceTimersByTimeAsync(6_790);
      expect(finishedEvents).toHaveLength(0);

      // At t=9600ms (past 8500 + 500 + 500 = 9500ms): completes cleanly!
      await vi.advanceTimersByTimeAsync(800);
      await waitUntil(() => finishedEvents.length === 1);
      expect(finishedEvents[0]!.interrupted).toBe(false);
      expect(finishedEvents[0]!.playbackPosition).toBeCloseTo(4.5, 2);
      await finishUnderFakeTimers(handle.waitForPlayout());
    } finally {
      await avatar.aclose();
      await finishUnderFakeTimers(session.close());
      vi.useRealTimers();
    }
  });

  it('does not cut offline drain at clipDoneTimeoutMs while still bounding it by maxOfflineWaitMs if on_air never arrives', async () => {
    const srv = await startMockIcosiaServer({ holdSpeechDone: true });
    servers.push(srv);

    const client = new IcosiaAPIClient({
      apiKey: 'ico_test_bounded_wait',
      baseUrl: srv.baseUrl,
    });
    const ctrl = new IcosiaRealtimeController(client, 'ses_live_1', {
      heartbeatIntervalMs: 0,
      maxReconnectAttempts: 3,
      reconnectBaseDelayMs: 5_000,
    });
    await ctrl.startAvatar({ avatarId: 'av_ready_1' });

    // clipDoneTimeoutMs=1000ms must NOT cap offline drain; scaled maxOfflineWaitMs=3000ms bounds it
    const output = new IcosiaAudioOutput(ctrl, { clipDoneTimeoutMs: 1_000 });
    (output as unknown as { maxOfflineWaitMs: number }).maxOfflineWaitMs = 3_000;
    const startedEvents: voice.PlaybackStartedEvent[] = [];
    const finishedEvents: Array<{ ev: voice.PlaybackFinishedEvent; at: number }> = [];
    output.on(voice.AudioOutput.EVENT_PLAYBACK_STARTED, (ev) => startedEvents.push(ev));
    output.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) =>
      finishedEvents.push({ ev, at: Date.now() }),
    );

    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      await output.captureFrame(new AudioFrame(new Int16Array(24_000).fill(5), 24_000, 1, 24_000));
      output.flush();
      await waitUntil(() => srv.wsEvents.some((e) => e.event === 'drive.speech.audio.end'));

      // Drop ws without ever sending command.on_air (estimated remaining = 5000+1000+500 = 6500ms)
      srv.wsSockets[0]!.close(1011, 'drop without on_air');
      await waitUntil(() => ctrl.isReconnecting);

      // At 2000ms (> clipDoneTimeoutMs 1000ms, < maxOfflineWaitMs 3000ms): still waiting
      await vi.advanceTimersByTimeAsync(2_000);
      expect(finishedEvents).toHaveLength(0);

      // Must complete within bounded maxOfflineWaitMs=3000ms (never hangs) and started <= finished
      await vi.advanceTimersByTimeAsync(1_100);
      await waitUntil(() => finishedEvents.length === 1);
      expect(finishedEvents[0]!.ev.interrupted).toBe(false);
      expect(startedEvents).toHaveLength(1);
      expect(startedEvents[0]!.createdAt).toBeLessThanOrEqual(finishedEvents[0]!.at);
    } finally {
      await output.aclose();
      await ctrl.aclose();
      vi.useRealTimers();
    }
  });

  it('falls back to local on-air elapsed time when command.on_air omits latency_s', async () => {
    const { room } = createRealSessionRoom('local-on-air-latency-fallback-room');
    const startedClips: Array<{ ws: WebSocket; clipId: string }> = [];
    let holdReconnect = false;
    const srv = await startMockIcosiaServer({
      holdSpeechDone: true,
      onAudioStart: (ws, clipId) => startedClips.push({ ws, clipId }),
      onSessionReadySent: () => {
        if (!room.remoteParticipants.has('ico-avatar')) {
          emitAvatarJoinAndVideo(room);
        }
      },
      onSessionStart: (attempt) => (attempt === 1 || !holdReconnect ? 'ready' : 'hold'),
    });
    servers.push(srv);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_local_latency_fb',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
      (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;

      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      const startedEvents: voice.PlaybackStartedEvent[] = [];
      const finishedEvents: voice.PlaybackFinishedEvent[] = [];
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_STARTED, (ev) =>
        startedEvents.push(ev),
      );
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) =>
        finishedEvents.push(ev),
      );

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

      // Utterance 1 receives command.on_air at +2000ms WITHOUT latency_s -> local delay = 2000ms
      const audio1 = createControllableAudioStream();
      const handle1 = session.say('measure local delay', { audio: audio1.stream });
      audio1.push(new AudioFrame(new Int16Array(12_000).fill(5), 24_000, 1, 12_000));
      audio1.end();
      await waitUntil(() => startedClips.length === 1);
      await vi.advanceTimersByTimeAsync(2_000);
      srv.emitOnAir(startedClips[0]!.ws, startedClips[0]!.clipId);
      await waitUntil(() => startedEvents.length === 1);
      srv.emitDone(startedClips[0]!.ws, startedClips[0]!.clipId);
      await finishUnderFakeTimers(handle1.waitForPlayout());

      // Utterance 2 (1.0s audio) drops before on_air -> uses learned local 2000ms + 1000ms + 500ms = 3500ms
      const audio2 = createControllableAudioStream();
      const handle2 = session.say('use learned local delay', { audio: audio2.stream });
      audio2.push(new AudioFrame(new Int16Array(24_000).fill(6), 24_000, 1, 24_000));
      audio2.end();
      await waitUntil(
        () => srv.wsEvents.filter((e) => e.event === 'drive.speech.audio.end').length === 2,
      );

      holdReconnect = true;
      srv.wsSockets[0]!.close(1011, 'drop before on_air');
      await waitUntil(() => ctrl.isReconnecting);
      await vi.advanceTimersByTimeAsync(10);

      // At 3100ms (< 3500ms): still draining
      await vi.advanceTimersByTimeAsync(3_090);
      expect(finishedEvents).toHaveLength(1);

      // At 3600ms (> 3500ms, well before default 6500ms): completes using learned local 2000ms delay
      await vi.advanceTimersByTimeAsync(500);
      await waitUntil(() => finishedEvents.length === 2);
      expect(finishedEvents[1]!.interrupted).toBe(false);
      await finishUnderFakeTimers(handle2.waitForPlayout());
    } finally {
      await avatar.aclose();
      await finishUnderFakeTimers(session.close());
      vi.useRealTimers();
    }
  });
});

describe('AvatarSession long utterances and command.done status', () => {
  const servers: MockIcosiaServer[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
  });

  function createControllableAudioStream() {
    let controller!: ReadableStreamDefaultController<AudioFrame>;
    const stream = new ReadableStream<AudioFrame>({
      start(c) {
        controller = c;
      },
    });
    return {
      stream,
      push: (frame: AudioFrame) => controller.enqueue(frame),
      end: () => controller.close(),
    };
  }

  it('does not truncate a 42-second utterance at the old 30-second command.done timeout', async () => {
    const { room } = createRealSessionRoom('long-42s-utterance-room');
    const startedClips: Array<{ ws: WebSocket; clipId: string }> = [];
    const srv = await startMockIcosiaServer({
      holdSpeechDone: true,
      onAudioStart: (ws, clipId) => startedClips.push({ ws, clipId }),
      onSessionReadySent: () => {
        if (!room.remoteParticipants.has('ico-avatar')) {
          emitAvatarJoinAndVideo(room);
        }
      },
    });
    servers.push(srv);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_long_42s',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      const startedEvents: voice.PlaybackStartedEvent[] = [];
      const finishedEvents: voice.PlaybackFinishedEvent[] = [];
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_STARTED, (ev) =>
        startedEvents.push(ev),
      );
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) =>
        finishedEvents.push(ev),
      );

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

      // Push 42.0s of 24kHz mono audio (1,008,000 samples = 2,016,000 bytes)
      const audio1 = createControllableAudioStream();
      const handle1 = session.say('long forty two second response', { audio: audio1.stream });
      const samples42s = 42 * 24_000;
      audio1.push(new AudioFrame(new Int16Array(samples42s).fill(3), 24_000, 1, samples42s));
      audio1.end();

      await waitUntil(
        () =>
          srv.wsEvents.some((e) => e.event === 'drive.speech.audio.end') &&
          startedClips.length === 1,
      );

      // Server goes on air at +4.5s
      await vi.advanceTimersByTimeAsync(4_500);
      srv.emitOnAir(startedClips[0]!.ws, startedClips[0]!.clipId, { latency_s: 4.5 });
      await waitUntil(() => startedEvents.length === 1);

      // Advance past old hardcoded 30s timeout (to +35s after flush) -> MUST NOT have timed out!
      await vi.advanceTimersByTimeAsync(31_000);
      expect(finishedEvents).toHaveLength(0);

      // Advance to +46.5s (4.5s on_air + 42s audio), server sends command.done -> finishes cleanly
      await vi.advanceTimersByTimeAsync(11_000);
      srv.emitDone(startedClips[0]!.ws, startedClips[0]!.clipId, { success: true });
      await finishUnderFakeTimers(handle1.waitForPlayout());

      expect(startedEvents).toHaveLength(1);
      expect(finishedEvents).toHaveLength(1);
      expect(finishedEvents[0]!.interrupted).toBe(false);
      expect(finishedEvents[0]!.playbackPosition).toBeCloseTo(42.0, 1);

      // Follow-up utterance plays cleanly without cutting off the first
      const audio2 = createControllableAudioStream();
      const handle2 = session.say('second response', { audio: audio2.stream });
      audio2.push(new AudioFrame(new Int16Array(24_000).fill(4), 24_000, 1, 24_000));
      audio2.end();
      await waitUntil(() => startedClips.length === 2);
      srv.emitOnAir(startedClips[1]!.ws, startedClips[1]!.clipId, { latency_s: 4.0 });
      srv.emitDone(startedClips[1]!.ws, startedClips[1]!.clipId, { success: true });
      await finishUnderFakeTimers(handle2.waitForPlayout());

      expect(finishedEvents).toHaveLength(2);
      expect(finishedEvents[1]!.interrupted).toBe(false);
    } finally {
      await avatar.aclose();
      await finishUnderFakeTimers(session.close());
      vi.useRealTimers();
    }
  });

  it('does not truncate offline disconnect drain for a 35-second flushed utterance at 30 seconds', async () => {
    const { room } = createRealSessionRoom('long-35s-offline-drain-room');
    const startedClips: Array<{ ws: WebSocket; clipId: string }> = [];
    const srv = await startMockIcosiaServer({
      holdSpeechDone: true,
      onAudioStart: (ws, clipId) => startedClips.push({ ws, clipId }),
      onSessionReadySent: () => {
        if (!room.remoteParticipants.has('ico-avatar')) {
          emitAvatarJoinAndVideo(room);
        }
      },
      onSessionStart: (attempt) => (attempt === 1 ? 'ready' : 'hold'),
    });
    servers.push(srv);

    const capturedBySource: AudioFrame[] = [];
    vi.spyOn(AudioSource.prototype, 'captureFrame').mockImplementation(async (frame) => {
      capturedBySource.push(frame);
    });
    vi.spyOn(AudioSource.prototype, 'waitForPlayout').mockResolvedValue(undefined);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_long_offline_drain',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
      (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;

      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      const startedEvents: voice.PlaybackStartedEvent[] = [];
      const finishedEvents: voice.PlaybackFinishedEvent[] = [];
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_STARTED, (ev) =>
        startedEvents.push(ev),
      );
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) =>
        finishedEvents.push(ev),
      );

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

      // 35.0s audio flushed and on_air received -> estimated end = 35.0s + 0.5s = 35.5s
      const audio1 = createControllableAudioStream();
      const handle1 = session.say('long offline drain utterance', { audio: audio1.stream });
      const samples35s = 35 * 24_000;
      audio1.push(new AudioFrame(new Int16Array(samples35s).fill(3), 24_000, 1, samples35s));
      audio1.end();
      await waitUntil(
        () =>
          srv.wsEvents.some((e) => e.event === 'drive.speech.audio.end') &&
          startedClips.length === 1,
      );
      srv.emitOnAir(startedClips[0]!.ws, startedClips[0]!.clipId, { latency_s: 0 });
      await waitUntil(() => startedEvents.length === 1);

      // Drop control WS right after on_air (35.5s remaining > old 30s cap!)
      srv.wsSockets[0]!.close(1011, 'drop during 35s clip');
      await waitUntil(() => ctrl.isReconnecting);
      await vi.advanceTimersByTimeAsync(10);

      // Queue utterance 2 -> must wait for the full 35.5s drain
      const audio2 = createControllableAudioStream();
      const handle2 = session.say('after 35s drain', { audio: audio2.stream });
      const frame2 = new AudioFrame(new Int16Array(480).fill(9), 24_000, 1, 480);
      audio2.push(frame2);
      audio2.end();

      // At 31s (> old 30s cap, < 35.5s): utterance 1 MUST still be draining, utterance 2 NOT started!
      await vi.advanceTimersByTimeAsync(31_000);
      expect(finishedEvents).toHaveLength(0);
      expect(capturedBySource).toHaveLength(0);

      // At 35.6s: utterance 1 finishes normally and utterance 2 plays on room audio
      await vi.advanceTimersByTimeAsync(4_600);
      await waitUntil(() => finishedEvents.length >= 1);
      expect(finishedEvents[0]!.interrupted).toBe(false);
      expect(finishedEvents[0]!.playbackPosition).toBeCloseTo(35.0, 1);

      await finishUnderFakeTimers(handle1.waitForPlayout());
      await finishUnderFakeTimers(handle2.waitForPlayout());
      expect(capturedBySource).toHaveLength(1);
      expect(capturedBySource[0]).toBe(frame2);
    } finally {
      await avatar.aclose();
      await finishUnderFakeTimers(session.close());
      vi.useRealTimers();
    }
  });

  it.each([
    {
      name: 'code=interrupted before on_air',
      sendOnAir: false,
      doneFields: { code: 'interrupted', message: 'dropped before it went on air' },
      expectedPos: 0,
      expectedStarted: 0,
    },
    {
      name: 'interrupted=true after on_air',
      sendOnAir: true,
      doneFields: { interrupted: true, message: 'interrupted mid playback' },
      expectedPos: 0.5,
      expectedStarted: 1,
    },
    {
      name: 'success=false after on_air',
      sendOnAir: true,
      doneFields: { success: false, code: 'render_error', message: 'render aborted' },
      expectedPos: 0.5,
      expectedStarted: 1,
    },
  ])(
    'marks clip as interrupted when command.done signals failure or interruption ($name)',
    async ({ sendOnAir, doneFields, expectedPos, expectedStarted }) => {
      const { room } = createRealSessionRoom(`done-status-${expectedStarted}-${expectedPos}`);
      const startedClips: Array<{ ws: WebSocket; clipId: string }> = [];
      const srv = await startMockIcosiaServer({
        holdSpeechDone: true,
        onAudioStart: (ws, clipId) => startedClips.push({ ws, clipId }),
        onSessionReadySent: () => {
          if (!room.remoteParticipants.has('ico-avatar')) {
            emitAvatarJoinAndVideo(room);
          }
        },
      });
      servers.push(srv);

      const session = new voice.AgentSession({
        vad: null,
        turnHandling: { turnDetection: null },
      });
      const avatar = new AvatarSession({
        avatarId: 'av_ready_1',
        apiKey: 'ico_test_done_status',
        baseUrl: srv.baseUrl,
        keepaliveIntervalMs: 0,
      });

      try {
        await avatar.start(session, room, {
          livekitUrl: 'wss://lk.example.com',
          livekitApiKey: 'devkey',
          livekitApiSecret: 'devsecret_123456789012345678901234567890',
        });
        await session.start({
          agent: new voice.Agent({ instructions: 'test' }),
          room,
          inputOptions: { audioEnabled: false, textEnabled: false },
        });

        const startedEvents: voice.PlaybackStartedEvent[] = [];
        const finishedEvents: voice.PlaybackFinishedEvent[] = [];
        avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_STARTED, (ev) =>
          startedEvents.push(ev),
        );
        avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) =>
          finishedEvents.push(ev),
        );

        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

        const audio = createControllableAudioStream();
        const handle = session.say('interrupted by server done', { audio: audio.stream });
        audio.push(new AudioFrame(new Int16Array(48_000).fill(5), 24_000, 1, 48_000));
        audio.end();
        await waitUntil(
          () =>
            srv.wsEvents.some((e) => e.event === 'drive.speech.audio.end') &&
            startedClips.length === 1,
        );

        if (sendOnAir) {
          srv.emitOnAir(startedClips[0]!.ws, startedClips[0]!.clipId, { latency_s: 0 });
          await waitUntil(() => startedEvents.length === 1);
          await vi.advanceTimersByTimeAsync(500);
        }

        srv.emitDone(startedClips[0]!.ws, startedClips[0]!.clipId, doneFields);
        await waitUntil(() => finishedEvents.length === 1);
        await finishUnderFakeTimers(handle.waitForPlayout());

        expect(startedEvents).toHaveLength(expectedStarted);
        expect(finishedEvents).toHaveLength(1);
        expect(finishedEvents[0]!.interrupted).toBe(true);
        expect(finishedEvents[0]!.playbackPosition).toBeCloseTo(expectedPos, 2);
      } finally {
        await avatar.aclose();
        await finishUnderFakeTimers(session.close());
        vi.useRealTimers();
      }
    },
  );
});

describe('AvatarSession permanent disconnect playout drain', () => {
  const servers: MockIcosiaServer[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
  });

  function createControllableAudioStream() {
    let controller!: ReadableStreamDefaultController<AudioFrame>;
    const stream = new ReadableStream<AudioFrame>({
      start(c) {
        controller = c;
      },
    });
    return {
      stream,
      push: (frame: AudioFrame) => controller.enqueue(frame),
      end: () => controller.close(),
    };
  }

  it.each(['avatar-first', 'session-first'] as const)(
    'emits error once immediately, keeps keepalive running, waits for avatar playout end before playing remaining frames on room audio and deleting session (%s)',
    async (order) => {
      const { room, publishTrack } = createRealSessionRoom(`perm-drain-mid-${order}`);
      room.remoteParticipants.set('user-1', {
        identity: 'user-1',
        info: { kind: 0 },
        attributes: {},
      } as unknown as RemoteParticipant);
      const startedClips: Array<{ ws: WebSocket; clipId: string }> = [];
      const srv = await startMockIcosiaServer({
        holdSpeechDone: true,
        onAudioStart: (ws, clipId) => startedClips.push({ ws, clipId }),
        onSessionReadySent: () => {
          if (!room.remoteParticipants.has('ico-avatar')) {
            emitAvatarJoinAndVideo(room);
          }
        },
      });
      servers.push(srv);

      const capturedBySource: AudioFrame[] = [];
      vi.spyOn(AudioSource.prototype, 'captureFrame').mockImplementation(async (frame) => {
        capturedBySource.push(frame);
      });
      vi.spyOn(AudioSource.prototype, 'waitForPlayout').mockResolvedValue(undefined);

      const session = new voice.AgentSession({
        vad: null,
        turnHandling: { turnDetection: null },
      });
      const avatar = new AvatarSession({
        avatarId: 'av_ready_1',
        apiKey: `ico_test_perm_drain_${order}`,
        baseUrl: srv.baseUrl,
        keepaliveIntervalMs: 1_000,
      });

      const avatarErrors: AvatarError[] = [];
      const sessionErrors: unknown[] = [];
      avatar.on('error', (e) => avatarErrors.push(e));
      session.on(voice.AgentSessionEventTypes.Error, (e) => sessionErrors.push(e));

      try {
        vi.useFakeTimers({
          toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
        });

        if (order === 'avatar-first') {
          await avatar.start(session, room, {
            livekitUrl: 'wss://lk.example.com',
            livekitApiKey: 'devkey',
            livekitApiSecret: 'devsecret_123456789012345678901234567890',
          });
          await session.start({
            agent: new voice.Agent({ instructions: 'test' }),
            room,
            inputOptions: { audioEnabled: false, textEnabled: false },
          });
        } else {
          await session.start({
            agent: new voice.Agent({ instructions: 'test' }),
            room,
            inputOptions: { audioEnabled: false, textEnabled: false },
          });
          await waitUntil(() => publishTrack.mock.calls.length === 1);
          await avatar.start(session, room, {
            livekitUrl: 'wss://lk.example.com',
            livekitApiKey: 'devkey',
            livekitApiSecret: 'devsecret_123456789012345678901234567890',
          });
        }

        const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
        (ctrl as unknown as { maxReconnectAttempts: number }).maxReconnectAttempts = 1;
        (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;

        const startedEvents: voice.PlaybackStartedEvent[] = [];
        const finishedEvents: voice.PlaybackFinishedEvent[] = [];
        avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_STARTED, (ev) =>
          startedEvents.push(ev),
        );
        avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) =>
          finishedEvents.push(ev),
        );

        // Utterance 1 pushes 3.0s unflushed frame 1 and receives on_air ->
        // estimated end = 3.0s + 0.5s tail + 3.0s unflushed window margin = +6.5s
        const audio1 = createControllableAudioStream();
        const handle1 = session.say('mid speech permanent disconnect', { audio: audio1.stream });
        audio1.push(new AudioFrame(new Int16Array(72_000).fill(5), 24_000, 1, 72_000));
        await waitUntil(() => srv.audioBytesTotal === 144_000 && startedClips.length === 1);
        srv.emitOnAir(startedClips[0]!.ws, startedClips[0]!.clipId, { latency_s: 0 });
        await waitUntil(() => startedEvents.length === 1);

        // Fail all reconnects at t=200ms while avatar still has 6.3s left to play
        await vi.advanceTimersByTimeAsync(200);
        srv.rejectWsHandshake = true;
        srv.wsSockets[0]!.close(1011, 'server died');
        await waitUntil(() => ctrl.isReconnecting);
        await vi.advanceTimersByTimeAsync(20);
        await waitUntil(() => avatarErrors.length === 1);

        // Error emitted immediately once; session NOT deleted yet; room audio NOT started yet
        expect(avatarErrors).toHaveLength(1);
        expect(avatarErrors[0]!.reason).toBe('websocket_disconnected');
        expect(avatarErrors[0]!.recoverable).toBe(true);
        expect(sessionErrors).toHaveLength(1);
        expect(srv.deletedSessions).toEqual([]);
        expect(capturedBySource).toHaveLength(0);

        // Remaining half of utterance 1 arrives -> must wait until avatar finishes playing first half
        const frame2 = new AudioFrame(new Int16Array(480).fill(88), 24_000, 1, 480);
        audio1.push(frame2);
        const keepaliveBefore = srv.keepaliveSessions.length;

        // At t=5220ms (< 6500ms): keepalive continued, session still alive, room audio still waiting
        await vi.advanceTimersByTimeAsync(5_000);
        await waitUntil(() => srv.keepaliveSessions.length > keepaliveBefore);
        expect(srv.deletedSessions).toEqual([]);
        expect(capturedBySource).toHaveLength(0);

        // At t=6620ms (> 6500ms): room audio delivers frame2 without loss, then session is deleted
        await vi.advanceTimersByTimeAsync(1_400);
        await waitUntil(() => capturedBySource.length === 1 && srv.deletedSessions.length === 1);
        expect(capturedBySource[0]).toBe(frame2);
        expect(srv.deletedSessions).toEqual(['ses_live_1']);

        audio1.end();
        await finishUnderFakeTimers(handle1.waitForPlayout());
        expect(startedEvents).toHaveLength(1);
        expect(finishedEvents).toHaveLength(1);
        expect(finishedEvents[0]!.interrupted).toBe(false);
        expect(avatarErrors).toHaveLength(1);

        // Keepalive no longer fires after session deletion
        const keepaliveAfterDelete = srv.keepaliveSessions.length;
        await vi.advanceTimersByTimeAsync(2_500);
        expect(srv.keepaliveSessions.length).toBe(keepaliveAfterDelete);

        // Subsequent reply plays cleanly on room audio
        const audio2 = createControllableAudioStream();
        const handle2 = session.say('reply after permanent drain', { audio: audio2.stream });
        const frame3 = new AudioFrame(new Int16Array(480).fill(99), 24_000, 1, 480);
        audio2.push(frame3);
        audio2.end();
        await finishUnderFakeTimers(handle2.waitForPlayout());

        expect(capturedBySource).toHaveLength(2);
        expect(capturedBySource[1]).toBe(frame3);
        expect(avatarErrors).toHaveLength(1);
      } finally {
        await avatar.aclose();
        await finishUnderFakeTimers(session.close());
        vi.useRealTimers();
      }
    },
  );

  it('drains flushed utterance on permanent disconnect before routing next reply to room audio and deleting session', async () => {
    const { room } = createRealSessionRoom('perm-drain-flushed-room');
    const startedClips: Array<{ ws: WebSocket; clipId: string }> = [];
    const srv = await startMockIcosiaServer({
      holdSpeechDone: true,
      onAudioStart: (ws, clipId) => startedClips.push({ ws, clipId }),
      onSessionReadySent: () => {
        if (!room.remoteParticipants.has('ico-avatar')) {
          emitAvatarJoinAndVideo(room);
        }
      },
    });
    servers.push(srv);

    const capturedBySource: AudioFrame[] = [];
    vi.spyOn(AudioSource.prototype, 'captureFrame').mockImplementation(async (frame) => {
      capturedBySource.push(frame);
    });
    vi.spyOn(AudioSource.prototype, 'waitForPlayout').mockResolvedValue(undefined);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_perm_drain_flushed',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });
    const avatarErrors: AvatarError[] = [];
    avatar.on('error', (e) => avatarErrors.push(e));

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
      (ctrl as unknown as { maxReconnectAttempts: number }).maxReconnectAttempts = 1;
      (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;

      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      const startedEvents: voice.PlaybackStartedEvent[] = [];
      const finishedEvents: voice.PlaybackFinishedEvent[] = [];
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_STARTED, (ev) =>
        startedEvents.push(ev),
      );
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) =>
        finishedEvents.push(ev),
      );

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

      // Utterance 1: 2.0s audio flushed + audio.end + on_air -> estimated end = 2.5s
      const audio1 = createControllableAudioStream();
      const handle1 = session.say('flushed perm disconnect', { audio: audio1.stream });
      audio1.push(new AudioFrame(new Int16Array(48_000).fill(5), 24_000, 1, 48_000));
      audio1.end();
      await waitUntil(
        () =>
          srv.wsEvents.some((e) => e.event === 'drive.speech.audio.end') &&
          startedClips.length === 1,
      );
      srv.emitOnAir(startedClips[0]!.ws, startedClips[0]!.clipId, { latency_s: 0 });
      await waitUntil(() => startedEvents.length === 1);

      // Fail reconnects right away
      srv.rejectWsHandshake = true;
      srv.wsSockets[0]!.close(1011, 'perm drop');
      await waitUntil(() => ctrl.isReconnecting);
      await vi.advanceTimersByTimeAsync(20);
      await waitUntil(() => avatarErrors.length === 1);

      // Queue utterance 2 -> must wait for utterance 1 to finish playing on avatar
      const audio2 = createControllableAudioStream();
      const handle2 = session.say('next on room audio', { audio: audio2.stream });
      const frame2 = new AudioFrame(new Int16Array(480).fill(12), 24_000, 1, 480);
      audio2.push(frame2);
      audio2.end();

      // At 1500ms (< 2500ms): utterance 1 still draining, session not deleted, utterance 2 not started
      await vi.advanceTimersByTimeAsync(1_500);
      expect(finishedEvents).toHaveLength(0);
      expect(srv.deletedSessions).toEqual([]);
      expect(capturedBySource).toHaveLength(0);

      // At 2600ms (> 2500ms): utterance 1 completes normally, utterance 2 plays on room audio, session deleted
      await vi.advanceTimersByTimeAsync(1_100);
      await waitUntil(
        () =>
          finishedEvents.length >= 1 &&
          capturedBySource.length === 1 &&
          srv.deletedSessions.length === 1,
      );
      expect(finishedEvents[0]!.interrupted).toBe(false);
      expect(finishedEvents[0]!.playbackPosition).toBeCloseTo(2.0, 2);
      expect(capturedBySource[0]).toBe(frame2);
      expect(srv.deletedSessions).toEqual(['ses_live_1']);

      await finishUnderFakeTimers(handle1.waitForPlayout());
      await finishUnderFakeTimers(handle2.waitForPlayout());
      expect(avatarErrors).toHaveLength(1);
    } finally {
      await avatar.aclose();
      await finishUnderFakeTimers(session.close());
      vi.useRealTimers();
    }
  });

  it.each(['interrupt', 'participant-disconnected', 'aclose', 'session-close'] as const)(
    'immediately releases permanent disconnect playout drain and deletes session on %s',
    async (trigger) => {
      const { room } = createRealSessionRoom(`perm-drain-release-${trigger}`);
      const startedClips: Array<{ ws: WebSocket; clipId: string }> = [];
      const srv = await startMockIcosiaServer({
        holdSpeechDone: true,
        onAudioStart: (ws, clipId) => startedClips.push({ ws, clipId }),
        onSessionReadySent: () => {
          if (!room.remoteParticipants.has('ico-avatar')) {
            emitAvatarJoinAndVideo(room);
          }
        },
      });
      servers.push(srv);

      const capturedBySource: AudioFrame[] = [];
      vi.spyOn(AudioSource.prototype, 'captureFrame').mockImplementation(async (frame) => {
        capturedBySource.push(frame);
      });
      vi.spyOn(AudioSource.prototype, 'waitForPlayout').mockResolvedValue(undefined);

      const session = new voice.AgentSession({
        vad: null,
        turnHandling: { turnDetection: null },
      });
      const avatar = new AvatarSession({
        avatarId: 'av_ready_1',
        apiKey: `ico_test_perm_release_${trigger}`,
        baseUrl: srv.baseUrl,
        keepaliveIntervalMs: 0,
      });
      const avatarErrors: AvatarError[] = [];
      avatar.on('error', (e) => avatarErrors.push(e));

      try {
        await avatar.start(session, room, {
          livekitUrl: 'wss://lk.example.com',
          livekitApiKey: 'devkey',
          livekitApiSecret: 'devsecret_123456789012345678901234567890',
        });
        const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
        (ctrl as unknown as { maxReconnectAttempts: number }).maxReconnectAttempts = 1;
        (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;

        await session.start({
          agent: new voice.Agent({ instructions: 'test' }),
          room,
          inputOptions: { audioEnabled: false, textEnabled: false },
        });

        const startedEvents: voice.PlaybackStartedEvent[] = [];
        const finishedEvents: voice.PlaybackFinishedEvent[] = [];
        avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_STARTED, (ev) =>
          startedEvents.push(ev),
        );
        avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) =>
          finishedEvents.push(ev),
        );

        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

        // 5.0s audio + on_air -> 5.5s estimated playout
        const audio1 = createControllableAudioStream();
        const handle1 = session.say('long clip to release early', { audio: audio1.stream });
        audio1.push(new AudioFrame(new Int16Array(120_000).fill(5), 24_000, 1, 120_000));
        await waitUntil(() => srv.audioBytesTotal === 240_000 && startedClips.length === 1);
        srv.emitOnAir(startedClips[0]!.ws, startedClips[0]!.clipId, { latency_s: 0 });
        await waitUntil(() => startedEvents.length === 1);

        // Exhaust reconnects at t=100ms -> enters permanent drain
        await vi.advanceTimersByTimeAsync(100);
        srv.rejectWsHandshake = true;
        srv.wsSockets[0]!.close(1011, 'perm drop');
        await waitUntil(() => ctrl.isReconnecting);
        await vi.advanceTimersByTimeAsync(20);
        await waitUntil(() => avatarErrors.length === 1);
        expect(srv.deletedSessions).toEqual([]);

        const frame2 = new AudioFrame(new Int16Array(480).fill(77), 24_000, 1, 480);
        audio1.push(frame2);
        await waitUntil(
          () =>
            (avatar.audioOutput as unknown as { reconnectWaiter: unknown }).reconnectWaiter !==
            null,
        );

        const timeBeforeTrigger = Date.now();
        if (trigger === 'interrupt') {
          handle1.interrupt();
          await finishUnderFakeTimers(handle1.waitForPlayout());
          await waitUntil(() => srv.deletedSessions.length === 1);
          expect(finishedEvents[0]!.interrupted).toBe(true);
          expect(Date.now() - timeBeforeTrigger).toBeLessThan(500);
        } else if (trigger === 'participant-disconnected') {
          const avatarP = room.remoteParticipants.get('ico-avatar')!;
          room.remoteParticipants.delete('ico-avatar');
          room.emit(RoomEvent.ParticipantDisconnected, avatarP);
          await waitUntil(() => capturedBySource.length === 1 && srv.deletedSessions.length === 1);
          expect(capturedBySource[0]).toBe(frame2);
          audio1.end();
          await finishUnderFakeTimers(handle1.waitForPlayout());
          expect(Date.now() - timeBeforeTrigger).toBeLessThan(500);
          expect(avatarErrors).toHaveLength(1);
        } else if (trigger === 'aclose') {
          await finishUnderFakeTimers(avatar.aclose());
          await waitUntil(() => srv.deletedSessions.length === 1);
          await finishUnderFakeTimers(handle1.waitForPlayout());
          expect(handle1.interrupted).toBe(true);
          expect(Date.now() - timeBeforeTrigger).toBeLessThan(500);
        } else {
          await finishUnderFakeTimers(session.close());
          await waitUntil(() => srv.deletedSessions.length === 1);
          expect(Date.now() - timeBeforeTrigger).toBeLessThan(500);
        }
        expect(srv.deletedSessions).toEqual(['ses_live_1']);
        expect(avatarErrors).toHaveLength(1);
      } finally {
        await avatar.aclose();
        await finishUnderFakeTimers(session.close());
        vi.useRealTimers();
      }
    },
  );

  it('switches immediately and deletes session without drain wait when idle or when avatar participant leaves mid-speech', async () => {
    for (const scenario of ['idle-ws-lost', 'mid-speech-participant-left'] as const) {
      const { room } = createRealSessionRoom(`immediate-loss-${scenario}`);
      const startedClips: Array<{ ws: WebSocket; clipId: string }> = [];
      const srv = await startMockIcosiaServer({
        holdSpeechDone: true,
        onAudioStart: (ws, clipId) => startedClips.push({ ws, clipId }),
        onSessionReadySent: () => {
          if (!room.remoteParticipants.has('ico-avatar')) {
            emitAvatarJoinAndVideo(room);
          }
        },
      });
      servers.push(srv);

      const capturedBySource: AudioFrame[] = [];
      vi.spyOn(AudioSource.prototype, 'captureFrame').mockImplementation(async (frame) => {
        capturedBySource.push(frame);
      });
      vi.spyOn(AudioSource.prototype, 'waitForPlayout').mockResolvedValue(undefined);

      const session = new voice.AgentSession({
        vad: null,
        turnHandling: { turnDetection: null },
      });
      const avatar = new AvatarSession({
        avatarId: 'av_ready_1',
        apiKey: `ico_test_imm_${scenario}`,
        baseUrl: srv.baseUrl,
        keepaliveIntervalMs: 0,
      });
      const avatarErrors: AvatarError[] = [];
      avatar.on('error', (e) => avatarErrors.push(e));

      try {
        await avatar.start(session, room, {
          livekitUrl: 'wss://lk.example.com',
          livekitApiKey: 'devkey',
          livekitApiSecret: 'devsecret_123456789012345678901234567890',
        });
        const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
        (ctrl as unknown as { maxReconnectAttempts: number }).maxReconnectAttempts = 0;

        await session.start({
          agent: new voice.Agent({ instructions: 'test' }),
          room,
          inputOptions: { audioEnabled: false, textEnabled: false },
        });

        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

        if (scenario === 'idle-ws-lost') {
          const t0 = Date.now();
          srv.wsSockets[0]!.close(1011, 'idle drop');
          await waitUntil(() => avatarErrors.length === 1 && srv.deletedSessions.length === 1);
          expect(Date.now() - t0).toBe(0);
          expect(avatarErrors[0]!.reason).toBe('websocket_disconnected');
        } else {
          const audio1 = createControllableAudioStream();
          const handle1 = session.say('mid speech participant left', { audio: audio1.stream });
          audio1.push(new AudioFrame(new Int16Array(72_000).fill(5), 24_000, 1, 72_000));
          await waitUntil(() => srv.audioBytesTotal === 144_000 && startedClips.length === 1);

          const t0 = Date.now();
          const avatarP = room.remoteParticipants.get('ico-avatar')!;
          room.remoteParticipants.delete('ico-avatar');
          room.emit(RoomEvent.ParticipantDisconnected, avatarP);
          await waitUntil(() => avatarErrors.length === 1 && srv.deletedSessions.length === 1);
          expect(Date.now() - t0).toBe(0);
          expect(avatarErrors[0]!.reason).toBe('participant_disconnected');

          await finishUnderFakeTimers(handle1.waitForPlayout());
          expect(handle1.interrupted).toBe(true);
        }

        // Next reply plays immediately on room audio
        const audioNext = createControllableAudioStream();
        const handleNext = session.say('after immediate switch', { audio: audioNext.stream });
        const frameNext = new AudioFrame(new Int16Array(480).fill(15), 24_000, 1, 480);
        audioNext.push(frameNext);
        audioNext.end();
        await finishUnderFakeTimers(handleNext.waitForPlayout());
        expect(capturedBySource).toContain(frameNext);
      } finally {
        await avatar.aclose();
        await finishUnderFakeTimers(session.close());
        vi.useRealTimers();
      }
    }
  });
});

describe('AvatarSession unflushed window margin and on-air latency estimation', () => {
  const servers: MockIcosiaServer[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
  });

  function createControllableAudioStream() {
    let controller!: ReadableStreamDefaultController<AudioFrame>;
    const stream = new ReadableStream<AudioFrame>({
      start(c) {
        controller = c;
      },
    });
    return {
      stream,
      push: (frame: AudioFrame) => controller.enqueue(frame),
      end: () => controller.close(),
    };
  }

  it('adds a 3-second window margin to unflushed clips on disconnect without affecting flushed clips or interrupt playbackPosition', async () => {
    // Part 1: unflushed mid-speech permanent disconnect with 4.0s audio + on_air -> 4.0 + 0.5 + 3.0 = 7.5s
    const { room: room1 } = createRealSessionRoom('unflushed-window-margin-room');
    const startedClips1: Array<{ ws: WebSocket; clipId: string }> = [];
    const srv1 = await startMockIcosiaServer({
      holdSpeechDone: true,
      onAudioStart: (ws, clipId) => startedClips1.push({ ws, clipId }),
      onSessionReadySent: () => {
        if (!room1.remoteParticipants.has('ico-avatar')) {
          emitAvatarJoinAndVideo(room1);
        }
      },
    });
    servers.push(srv1);

    const captured1: AudioFrame[] = [];
    vi.spyOn(AudioSource.prototype, 'captureFrame').mockImplementation(async (frame) => {
      captured1.push(frame);
    });
    vi.spyOn(AudioSource.prototype, 'waitForPlayout').mockResolvedValue(undefined);

    const session1 = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar1 = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_unflushed_margin',
      baseUrl: srv1.baseUrl,
      keepaliveIntervalMs: 0,
    });
    const errors1: AvatarError[] = [];
    avatar1.on('error', (e) => errors1.push(e));

    try {
      await avatar1.start(session1, room1, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      const ctrl1 = (avatar1 as unknown as { controller: IcosiaRealtimeController }).controller;
      (ctrl1 as unknown as { maxReconnectAttempts: number }).maxReconnectAttempts = 1;
      (ctrl1 as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;

      await session1.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room: room1,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      const startedEvents1: voice.PlaybackStartedEvent[] = [];
      avatar1.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_STARTED, (ev) =>
        startedEvents1.push(ev),
      );

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

      const audio1 = createControllableAudioStream();
      const handle1 = session1.say('four second unflushed clip', { audio: audio1.stream });
      audio1.push(new AudioFrame(new Int16Array(96_000).fill(5), 24_000, 1, 96_000));
      await waitUntil(() => srv1.audioBytesTotal === 192_000 && startedClips1.length === 1);
      srv1.emitOnAir(startedClips1[0]!.ws, startedClips1[0]!.clipId, { latency_s: 0 });
      await waitUntil(() => startedEvents1.length === 1);

      // Exhaust reconnect right after on_air -> estimated end = 4.0 + 0.5 + 3.0 = 7.5s
      srv1.rejectWsHandshake = true;
      srv1.wsSockets[0]!.close(1011, 'perm drop');
      await waitUntil(() => ctrl1.isReconnecting);
      await vi.advanceTimersByTimeAsync(20);
      await waitUntil(() => errors1.length === 1);

      const frame2 = new AudioFrame(new Int16Array(480).fill(11), 24_000, 1, 480);
      audio1.push(frame2);
      await waitUntil(
        () =>
          (avatar1.audioOutput as unknown as { reconnectWaiter: unknown }).reconnectWaiter !== null,
      );

      // At 6.0s (past 4.5s without window margin, inside 7.5s with 3s window margin): still waiting
      await vi.advanceTimersByTimeAsync(6_000);
      expect(captured1).toHaveLength(0);
      expect(srv1.deletedSessions).toEqual([]);

      // At 7.6s: switches to room audio and deletes session
      await vi.advanceTimersByTimeAsync(1_600);
      await waitUntil(() => captured1.length === 1 && srv1.deletedSessions.length === 1);
      expect(captured1[0]).toBe(frame2);

      audio1.end();
      await finishUnderFakeTimers(handle1.waitForPlayout());
    } finally {
      await avatar1.aclose();
      await finishUnderFakeTimers(session1.close());
      vi.useRealTimers();
    }

    // Part 2: flushed clip (audio.end delivered) does NOT add the 3s window margin (4.0 + 0.5 = 4.5s)
    // and interrupting an unflushed clip still reports actual played position (not inflated by 3s)
    const { room: room2 } = createRealSessionRoom('flushed-no-window-margin-room');
    const startedClips2: Array<{ ws: WebSocket; clipId: string }> = [];
    let holdReconnect2 = true;
    const heldReady2: Array<() => void> = [];
    const srv2 = await startMockIcosiaServer({
      holdSpeechDone: true,
      onAudioStart: (ws, clipId) => startedClips2.push({ ws, clipId }),
      onSessionReadySent: () => {
        if (!room2.remoteParticipants.has('ico-avatar')) {
          emitAvatarJoinAndVideo(room2);
        }
      },
      onSessionStart: (attempt, ws) => {
        if (attempt === 1 || !holdReconnect2) return 'ready';
        heldReady2.push(() => {
          if (ws.readyState === ws.OPEN) {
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
          }
        });
        return 'hold';
      },
    });
    servers.push(srv2);

    const session2 = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar2 = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_flushed_no_margin',
      baseUrl: srv2.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      await avatar2.start(session2, room2, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      const ctrl2 = (avatar2 as unknown as { controller: IcosiaRealtimeController }).controller;
      (ctrl2 as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;

      await session2.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room: room2,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      const startedEvents2: voice.PlaybackStartedEvent[] = [];
      const finishedEvents2: voice.PlaybackFinishedEvent[] = [];
      avatar2.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_STARTED, (ev) =>
        startedEvents2.push(ev),
      );
      avatar2.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) =>
        finishedEvents2.push(ev),
      );

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

      // Flushed 4.0s clip -> ends at 4.5s (NO 3s window margin)
      const audioF = createControllableAudioStream();
      const handleF = session2.say('flushed four seconds', { audio: audioF.stream });
      audioF.push(new AudioFrame(new Int16Array(96_000).fill(5), 24_000, 1, 96_000));
      audioF.end();
      await waitUntil(
        () =>
          srv2.wsEvents.some((e) => e.event === 'drive.speech.audio.end') &&
          startedClips2.length === 1,
      );
      srv2.emitOnAir(startedClips2[0]!.ws, startedClips2[0]!.clipId, { latency_s: 0 });
      await waitUntil(() => startedEvents2.length === 1);

      srv2.wsSockets[0]!.close(1011, 'drop flushed');
      await waitUntil(() => ctrl2.isReconnecting);
      await vi.advanceTimersByTimeAsync(10);

      await vi.advanceTimersByTimeAsync(4_100);
      expect(finishedEvents2).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(500);
      await waitUntil(() => finishedEvents2.length === 1);
      expect(finishedEvents2[0]!.interrupted).toBe(false);
      expect(finishedEvents2[0]!.playbackPosition).toBeCloseTo(4.0, 2);
      await finishUnderFakeTimers(handleF.waitForPlayout());

      // Reconnect, then interrupt an unflushed 4.0s clip at 1.2s after on_air while disconnected:
      // playbackPosition must be ~1.2s (NOT inflated by 3s), while interrupt replays at 5.5s (< 7.5s)
      holdReconnect2 = false;
      heldReady2.forEach((fn) => fn());
      await waitUntil(() => ctrl2.isConnected);

      const audioU = createControllableAudioStream();
      const handleU = session2.say('unflushed interrupt pos', { audio: audioU.stream });
      audioU.push(new AudioFrame(new Int16Array(96_000).fill(6), 24_000, 1, 96_000));
      await waitUntil(() => startedClips2.length === 2 && srv2.audioBytesTotal === 384_000);
      srv2.emitOnAir(startedClips2[1]!.ws, startedClips2[1]!.clipId, { latency_s: 0 });
      await waitUntil(() => startedEvents2.length === 2);

      holdReconnect2 = true;
      srv2.wsSockets[1]!.close(1011, 'drop unflushed');
      await waitUntil(() => ctrl2.isReconnecting);
      await vi.advanceTimersByTimeAsync(1_200);

      handleU.interrupt();
      await finishUnderFakeTimers(handleU.waitForPlayout());
      expect(finishedEvents2).toHaveLength(2);
      expect(finishedEvents2[1]!.interrupted).toBe(true);
      expect(finishedEvents2[1]!.playbackPosition).toBeCloseTo(1.2, 1);

      // Advance to t=5.5s after on_air (past 4.5s, inside 7.5s window margin) and reconnect ->
      // deferred interrupt MUST still be replayed before next clip!
      await vi.advanceTimersByTimeAsync(4_300);
      holdReconnect2 = false;
      heldReady2.forEach((fn) => fn());
      await waitUntil(() => ctrl2.isConnected);

      srv2.holdSpeechDone = false;
      const audioNext = createControllableAudioStream();
      const handleNext = session2.say('next after unflushed interrupt', {
        audio: audioNext.stream,
      });
      audioNext.push(new AudioFrame(new Int16Array(480).fill(7), 24_000, 1, 480));
      audioNext.end();
      await finishUnderFakeTimers(handleNext.waitForPlayout());

      const ws3Timeline = srv2.wsTimelines.get(srv2.wsSockets[2]!)!;
      expect(ws3Timeline[1]).toMatchObject({
        kind: 'json',
        event: { event: 'intervene.interrupt' },
      });
      expect(ws3Timeline[2]).toMatchObject({
        kind: 'json',
        event: { event: 'drive.speech.audio.start' },
      });
    } finally {
      await avatar2.aclose();
      await finishUnderFakeTimers(session2.close());
      vi.useRealTimers();
    }
  });

  it('estimates pre-on-air start using local open-to-on-air elapsed time before accepted and accepted+latency_s once accepted arrives', async () => {
    const { room } = createRealSessionRoom('accepted-vs-open-latency-room');
    const startedClips: Array<{ ws: WebSocket; clipId: string }> = [];
    let holdReconnect = false;
    const heldReady: Array<() => void> = [];
    const srv = await startMockIcosiaServer({
      holdSpeechDone: true,
      holdAudioAccepted: true,
      onAudioStart: (ws, clipId) => startedClips.push({ ws, clipId }),
      onSessionReadySent: () => {
        if (!room.remoteParticipants.has('ico-avatar')) {
          emitAvatarJoinAndVideo(room);
        }
      },
      onSessionStart: (attempt, ws) => {
        if (attempt === 1 || !holdReconnect) return 'ready';
        heldReady.push(() => {
          if (ws.readyState === ws.OPEN) {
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
          }
        });
        return 'hold';
      },
    });
    servers.push(srv);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_accepted_latency',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
      (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;

      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      const startedEvents: voice.PlaybackStartedEvent[] = [];
      const finishedEvents: voice.PlaybackFinishedEvent[] = [];
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_STARTED, (ev) =>
        startedEvents.push(ev),
      );
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) =>
        finishedEvents.push(ev),
      );

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

      // Utterance 1: open=0, accepted=+1200ms, on_air=+5200ms with latency_s=4.0
      // -> local open-to-on-air = 5200ms, accepted-to-on-air = 4000ms
      const audio1 = createControllableAudioStream();
      const handle1 = session.say('calibrate delays', { audio: audio1.stream });
      audio1.push(new AudioFrame(new Int16Array(12_000).fill(5), 24_000, 1, 12_000));
      audio1.end();
      await waitUntil(() => startedClips.length === 1);

      await vi.advanceTimersByTimeAsync(1_200);
      srv.emitAccepted(startedClips[0]!.ws, startedClips[0]!.clipId);
      await vi.advanceTimersByTimeAsync(4_000);
      srv.emitOnAir(startedClips[0]!.ws, startedClips[0]!.clipId, { latency_s: 4.0 });
      await waitUntil(() => startedEvents.length === 1);
      srv.emitDone(startedClips[0]!.ws, startedClips[0]!.clipId);
      await finishUnderFakeTimers(handle1.waitForPlayout());

      // Utterance 2 (1.0s flushed): drops BEFORE command.accepted arrives ->
      // MUST use local open-to-on-air (5200ms), NOT latency_s (4000ms)!
      // Estimated end = 5200 + 1000 + 500 = 6700ms (old buggy open+latency_s would end at 5500ms!)
      const audio2 = createControllableAudioStream();
      const handle2 = session.say('drop before accepted', { audio: audio2.stream });
      audio2.push(new AudioFrame(new Int16Array(24_000).fill(6), 24_000, 1, 24_000));
      audio2.end();
      await waitUntil(
        () => srv.wsEvents.filter((e) => e.event === 'drive.speech.audio.end').length === 2,
      );

      holdReconnect = true;
      srv.wsSockets[0]!.close(1011, 'drop before accepted');
      await waitUntil(() => ctrl.isReconnecting);
      await vi.advanceTimersByTimeAsync(10);

      // At 6000ms (past buggy 5500ms, before 6700ms): MUST still be draining!
      await vi.advanceTimersByTimeAsync(5_990);
      expect(finishedEvents).toHaveLength(1);

      // At 6800ms (> 6700ms): finishes cleanly!
      await vi.advanceTimersByTimeAsync(800);
      await waitUntil(() => finishedEvents.length === 2);
      expect(finishedEvents[1]!.interrupted).toBe(false);
      await finishUnderFakeTimers(handle2.waitForPlayout());

      // Reconnect for Utterance 3 (1.0s flushed): receives command.accepted at +1500ms, then drops
      // -> uses acceptedAtMs (+1500ms) + latency_s (4000ms) = 5500ms -> end = 5500 + 1000 + 500 = 7000ms
      holdReconnect = false;
      heldReady.forEach((fn) => fn());
      await waitUntil(() => ctrl.isConnected);

      const audio3 = createControllableAudioStream();
      const handle3 = session.say('drop after accepted', { audio: audio3.stream });
      audio3.push(new AudioFrame(new Int16Array(24_000).fill(7), 24_000, 1, 24_000));
      audio3.end();
      await waitUntil(
        () =>
          startedClips.length === 3 &&
          srv.wsEvents.filter((e) => e.event === 'drive.speech.audio.end').length === 3,
      );

      await vi.advanceTimersByTimeAsync(1_500);
      srv.emitAccepted(startedClips[2]!.ws, startedClips[2]!.clipId);
      await waitUntil(
        () =>
          (avatar.audioOutput as unknown as { activeClip: { acceptedAtMs: number | null } | null })
            .activeClip?.acceptedAtMs !== null,
      );

      holdReconnect = true;
      srv.wsSockets[1]!.close(1011, 'drop after accepted');
      await waitUntil(() => ctrl.isReconnecting);
      await vi.advanceTimersByTimeAsync(10);

      // At t=6800ms since open (5300ms after accepted, < 7000ms): still draining!
      await vi.advanceTimersByTimeAsync(5_290);
      expect(finishedEvents).toHaveLength(2);

      // At t=7100ms since open (> 7000ms): finishes cleanly!
      await vi.advanceTimersByTimeAsync(300);
      await waitUntil(() => finishedEvents.length === 3);
      expect(finishedEvents[2]!.interrupted).toBe(false);
      await finishUnderFakeTimers(handle3.waitForPlayout());
    } finally {
      await avatar.aclose();
      await finishUnderFakeTimers(session.close());
      vi.useRealTimers();
    }
  });

  it('never estimates below the maximum of recent measured on-air delays', async () => {
    const { room } = createRealSessionRoom('recent-max-latency-room');
    const startedClips: Array<{ ws: WebSocket; clipId: string }> = [];
    let holdReconnect = false;
    const heldReady: Array<() => void> = [];
    const srv = await startMockIcosiaServer({
      holdSpeechDone: true,
      holdAudioAccepted: true,
      onAudioStart: (ws, clipId) => startedClips.push({ ws, clipId }),
      onSessionReadySent: () => {
        if (!room.remoteParticipants.has('ico-avatar')) {
          emitAvatarJoinAndVideo(room);
        }
      },
      onSessionStart: (attempt, ws) => {
        if (attempt === 1 || !holdReconnect) return 'ready';
        heldReady.push(() => {
          if (ws.readyState === ws.OPEN) {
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
          }
        });
        return 'hold';
      },
    });
    servers.push(srv);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_recent_max_latency',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
      (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;

      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      const startedEvents: voice.PlaybackStartedEvent[] = [];
      const finishedEvents: voice.PlaybackFinishedEvent[] = [];
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_STARTED, (ev) =>
        startedEvents.push(ev),
      );
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) =>
        finishedEvents.push(ev),
      );

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

      // Three calibration utterances: peak is #2 (local=6000ms, latency_s=4.5s); #3 is lower (local=3000ms, latency_s=2.5s)
      const samples = [
        { acceptMs: 500, onAirAfterAcceptMs: 2_000, latencyS: 2.0 },
        { acceptMs: 1_500, onAirAfterAcceptMs: 4_500, latencyS: 4.5 },
        { acceptMs: 500, onAirAfterAcceptMs: 2_500, latencyS: 2.5 },
      ];
      for (let i = 0; i < samples.length; i++) {
        const s = samples[i]!;
        const audio = createControllableAudioStream();
        const handle = session.say(`sample ${i}`, { audio: audio.stream });
        audio.push(new AudioFrame(new Int16Array(12_000).fill(5), 24_000, 1, 12_000));
        audio.end();
        await waitUntil(() => startedClips.length === i + 1);
        await vi.advanceTimersByTimeAsync(s.acceptMs);
        srv.emitAccepted(startedClips[i]!.ws, startedClips[i]!.clipId);
        await vi.advanceTimersByTimeAsync(s.onAirAfterAcceptMs);
        srv.emitOnAir(startedClips[i]!.ws, startedClips[i]!.clipId, { latency_s: s.latencyS });
        await waitUntil(() => startedEvents.length === i + 1);
        srv.emitDone(startedClips[i]!.ws, startedClips[i]!.clipId);
        await finishUnderFakeTimers(handle.waitForPlayout());
      }

      // Utterance 4 (1.0s flushed, drops BEFORE accepted): MUST use recent max open-to-on-air = 6000ms
      // Estimated end = 6000 + 1000 + 500 = 7500ms (NOT latest 3000 + 1500 = 4500ms!)
      const audio4 = createControllableAudioStream();
      const handle4 = session.say('use max open delay', { audio: audio4.stream });
      audio4.push(new AudioFrame(new Int16Array(24_000).fill(6), 24_000, 1, 24_000));
      audio4.end();
      await waitUntil(
        () => srv.wsEvents.filter((e) => e.event === 'drive.speech.audio.end').length === 4,
      );

      holdReconnect = true;
      srv.wsSockets[0]!.close(1011, 'drop 4');
      await waitUntil(() => ctrl.isReconnecting);
      await vi.advanceTimersByTimeAsync(10);

      // At 7200ms (well past latest 4500ms, before max 7500ms): MUST still be draining
      await vi.advanceTimersByTimeAsync(7_190);
      expect(finishedEvents).toHaveLength(3);

      // At 7600ms (> 7500ms): finishes cleanly
      await vi.advanceTimersByTimeAsync(400);
      await waitUntil(() => finishedEvents.length === 4);
      expect(finishedEvents[3]!.interrupted).toBe(false);
      await finishUnderFakeTimers(handle4.waitForPlayout());

      // Reconnect -> Utterance 5 (1.0s flushed, accepted at +1000ms, then drops):
      // MUST use accepted (+1000ms) + max latency_s (4500ms) = 5500ms -> end = 7000ms (NOT latest 2500ms -> 5000ms!)
      holdReconnect = false;
      heldReady.forEach((fn) => fn());
      await waitUntil(() => ctrl.isConnected);

      const audio5 = createControllableAudioStream();
      const handle5 = session.say('use max accepted latency', { audio: audio5.stream });
      audio5.push(new AudioFrame(new Int16Array(24_000).fill(7), 24_000, 1, 24_000));
      audio5.end();
      await waitUntil(
        () =>
          startedClips.length === 5 &&
          srv.wsEvents.filter((e) => e.event === 'drive.speech.audio.end').length === 5,
      );

      await vi.advanceTimersByTimeAsync(1_000);
      srv.emitAccepted(startedClips[4]!.ws, startedClips[4]!.clipId);
      await waitUntil(
        () =>
          (avatar.audioOutput as unknown as { activeClip: { acceptedAtMs: number | null } | null })
            .activeClip?.acceptedAtMs !== null,
      );

      holdReconnect = true;
      srv.wsSockets[1]!.close(1011, 'drop 5');
      await waitUntil(() => ctrl.isReconnecting);
      await vi.advanceTimersByTimeAsync(10);

      // At t=6700ms since open (5700ms after accepted, < 7000ms): still draining
      await vi.advanceTimersByTimeAsync(5_690);
      expect(finishedEvents).toHaveLength(4);

      // At t=7100ms since open (> 7000ms): finishes cleanly
      await vi.advanceTimersByTimeAsync(400);
      await waitUntil(() => finishedEvents.length === 5);
      expect(finishedEvents[4]!.interrupted).toBe(false);
      await finishUnderFakeTimers(handle5.waitForPlayout());
    } finally {
      await avatar.aclose();
      await finishUnderFakeTimers(session.close());
      vi.useRealTimers();
    }
  });
});

describe('AvatarSession fallback format conversion, publish recovery, reconnect flush drain, unsubscribed handback, and startup rollback', () => {
  const servers: MockIcosiaServer[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
  });

  function createControllableAudioStream() {
    let controller!: ReadableStreamDefaultController<AudioFrame>;
    const stream = new ReadableStream<AudioFrame>({
      start(c) {
        controller = c;
      },
    });
    return {
      stream,
      push: (frame: AudioFrame) => controller.enqueue(frame),
      end: () => controller.close(),
    };
  }

  it('resamples and adapts channels at fallback boundary for a 48 kHz stereo room, flushes resampler tail before fallback flush, and resets on interrupt or return', async () => {
    const srv = await startMockIcosiaServer();
    servers.push(srv);

    const { room } = createRealSessionRoom('fallback-48k-stereo-room');
    const capturedBySource: AudioFrame[] = [];
    vi.spyOn(AudioSource.prototype, 'captureFrame').mockImplementation(async (frame) => {
      capturedBySource.push(frame);
    });
    vi.spyOn(AudioSource.prototype, 'waitForPlayout').mockResolvedValue(undefined);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_48k_fallback',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
        outputOptions: { audioSampleRate: 48_000, audioNumChannels: 2 },
      });

      // Avatar leaves -> permanent fallback to 48 kHz stereo RoomIO track (still wrapped by 24 kHz synchronizer)
      const avatarP = room.remoteParticipants.get('ico-avatar')!;
      room.remoteParticipants.delete('ico-avatar');
      room.emit(RoomEvent.ParticipantDisconnected, avatarP);
      await waitUntil(() => srv.deletedSessions.length === 1);

      // Push two 20ms 24kHz mono frames (480 samples each = 960 input samples = 40ms)
      const audio1 = createControllableAudioStream();
      const handle1 = session.say('forty eight kilohertz fallback', { audio: audio1.stream });
      audio1.push(new AudioFrame(new Int16Array(480).fill(1_000), 24_000, 1, 480));
      audio1.push(new AudioFrame(new Int16Array(480).fill(1_000), 24_000, 1, 480));
      audio1.end();
      await handle1.waitForPlayout();

      expect(capturedBySource.length).toBeGreaterThan(0);
      let totalOutSamples = 0;
      for (const f of capturedBySource) {
        expect(f.sampleRate).toBe(48_000);
        expect(f.channels).toBe(2);
        totalOutSamples += f.samplesPerChannel;
      }
      // 40ms at 48kHz = 1920 samples per channel (tail flushed cleanly, within small FIR filter tolerance)
      expect(totalOutSamples).toBeGreaterThanOrEqual(1_850);
      expect(totalOutSamples).toBeLessThanOrEqual(2_050);

      // Interruption resets converter cleanly so next utterance also produces clean 48kHz stereo frames
      // without leaking buffered resampler state from the interrupted utterance.
      const countBeforeInterrupt = capturedBySource.length;
      const audio2 = createControllableAudioStream();
      const handle2 = session.say('interrupted fallback', { audio: audio2.stream });
      audio2.push(new AudioFrame(new Int16Array(480).fill(2_000), 24_000, 1, 480));
      audio2.push(new AudioFrame(new Int16Array(480).fill(2_000), 24_000, 1, 480));
      await waitUntil(() => capturedBySource.length > countBeforeInterrupt);
      handle2.interrupt();
      await handle2.waitForPlayout();

      const countBeforeReply3 = capturedBySource.length;
      const audio3 = createControllableAudioStream();
      const handle3 = session.say('after interrupt fallback', { audio: audio3.stream });
      audio3.push(new AudioFrame(new Int16Array(480).fill(3_000), 24_000, 1, 480));
      audio3.end();
      await handle3.waitForPlayout();

      const reply3Frames = capturedBySource.slice(countBeforeReply3);
      expect(reply3Frames.length).toBeGreaterThan(0);
      let reply3Samples = 0;
      for (const f of reply3Frames) {
        expect(f.sampleRate).toBe(48_000);
        expect(f.channels).toBe(2);
        reply3Samples += f.samplesPerChannel;
      }
      // 20ms at 48kHz = 960 samples per channel (flushed cleanly even for a single-frame utterance)
      expect(reply3Samples).toBeGreaterThanOrEqual(900);
      expect(reply3Samples).toBeLessThanOrEqual(1_050);
    } finally {
      await avatar.aclose();
      await session.close();
    }
  });

  it('recovers room fallback publishing on a subsequent disconnect after an earlier publish failure', async () => {
    let holdReconnect = true;
    const heldReady: Array<() => void> = [];
    const srv = await startMockIcosiaServer({
      onSessionStart: (attempt, ws) => {
        if (attempt === 1 || !holdReconnect) return 'ready';
        heldReady.push(() => {
          if (ws.readyState === ws.OPEN) {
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
          }
        });
        return 'hold';
      },
    });
    servers.push(srv);

    let publishCalls = 0;
    const publishTrack = vi.fn(async () => {
      publishCalls++;
      if (publishCalls === 1) {
        throw new Error('transient room publish failure');
      }
      return {
        sid: `TR_recover_${publishCalls}`,
        waitForSubscription: vi.fn(async () => {}),
      };
    });
    const { room, unpublishTrack } = createRealSessionRoom('publish-recovery-room', {
      publishTrack,
    });
    const capturedBySource: AudioFrame[] = [];
    vi.spyOn(AudioSource.prototype, 'captureFrame').mockImplementation(async (frame) => {
      capturedBySource.push(frame);
    });
    vi.spyOn(AudioSource.prototype, 'waitForPlayout').mockResolvedValue(undefined);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_publish_recovery',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
      (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;

      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      // Disconnect 1 while idle -> triggers fallback publish #1 which FAILS
      srv.wsSockets[0]!.close(1011, 'drop 1');
      await waitUntil(() => publishTrack.mock.calls.length === 1);
      await waitUntil(() => srv.wsSockets.length === 2);

      // Reconnect succeeds -> avatar returns and speaks again
      holdReconnect = false;
      heldReady.forEach((fn) => fn());
      await waitUntil(() => ctrl.isConnected);

      const audio1 = createControllableAudioStream();
      const handle1 = session.say('back on avatar', { audio: audio1.stream });
      audio1.push(new AudioFrame(new Int16Array(480).fill(10), 24_000, 1, 480));
      audio1.end();
      await handle1.waitForPlayout();

      // Disconnect 2 (avatar leaves) -> RoomIO MUST publish a fresh track (#2) and play room audio!
      const avatarP = room.remoteParticipants.get('ico-avatar')!;
      room.remoteParticipants.delete('ico-avatar');
      room.emit(RoomEvent.ParticipantDisconnected, avatarP);
      await waitUntil(() => publishTrack.mock.calls.length === 2);

      const audio2 = createControllableAudioStream();
      const handle2 = session.say('recovered room audio', { audio: audio2.stream });
      const frame2 = new AudioFrame(new Int16Array(480).fill(22), 24_000, 1, 480);
      audio2.push(frame2);
      audio2.end();
      await handle2.waitForPlayout();

      expect(capturedBySource).toHaveLength(1);
      expect(capturedBySource[0]).toBe(frame2);
    } finally {
      await avatar.aclose();
      await session.close();
    }
    expect(unpublishTrack).toHaveBeenCalledWith('TR_recover_2');
  });

  it('waits for buffered avatar playout when TTS flushes during temporary reconnect without sending stale audio.end to new socket', async () => {
    const { room } = createRealSessionRoom('temp-reconnect-flush-drain-room');
    const startedClips: Array<{ ws: WebSocket; clipId: string }> = [];
    let holdReconnect = true;
    const heldReady: Array<() => void> = [];
    let reconnectStarted = false;
    const srv = await startMockIcosiaServer({
      holdSpeechDone: true,
      onAudioStart: (ws, clipId) => startedClips.push({ ws, clipId }),
      onSessionReadySent: () => {
        if (!room.remoteParticipants.has('ico-avatar')) {
          emitAvatarJoinAndVideo(room);
        }
      },
      onSessionStart: (attempt, ws) => {
        if (attempt === 1 || !holdReconnect) return 'ready';
        reconnectStarted = true;
        heldReady.push(() => {
          if (ws.readyState === ws.OPEN) {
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
          }
        });
        return 'hold';
      },
    });
    servers.push(srv);

    const capturedBySource: AudioFrame[] = [];
    vi.spyOn(AudioSource.prototype, 'captureFrame').mockImplementation(async (frame) => {
      capturedBySource.push(frame);
    });
    vi.spyOn(AudioSource.prototype, 'waitForPlayout').mockResolvedValue(undefined);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_temp_reconn_flush',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
      (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;

      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      const startedEvents: voice.PlaybackStartedEvent[] = [];
      const finishedEvents: voice.PlaybackFinishedEvent[] = [];
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_STARTED, (ev) =>
        startedEvents.push(ev),
      );
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) =>
        finishedEvents.push(ev),
      );

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

      // Utterance 1 sends 3.0s unflushed audio and receives on_air -> estimated end = 3.0 + 0.5 + 3.0 = 6.5s
      const audio1 = createControllableAudioStream();
      const handle1 = session.say('buffered before temp drop', { audio: audio1.stream });
      audio1.push(new AudioFrame(new Int16Array(72_000).fill(5), 24_000, 1, 72_000));
      await waitUntil(() => srv.audioBytesTotal === 144_000 && startedClips.length === 1);
      srv.emitOnAir(startedClips[0]!.ws, startedClips[0]!.clipId, { latency_s: 0 });
      await waitUntil(() => startedEvents.length === 1);

      // Control WS drops and enters temporary reconnect (NOT permanent disconnect!)
      srv.wsSockets[0]!.close(1011, 'temp drop');
      await waitUntil(() => ctrl.isReconnecting);
      await vi.advanceTimersByTimeAsync(10);
      await waitUntil(() => reconnectStarted);

      // TTS finishes (flush) while reconnecting -> must NOT finish immediately or overlap with utterance 2!
      audio1.end();
      await waitUntil(
        () =>
          (avatar.audioOutput as unknown as { tailDrainWaiter: unknown }).tailDrainWaiter !== null,
      );

      const audio2 = createControllableAudioStream();
      const handle2 = session.say('next turn while draining', { audio: audio2.stream });
      const frame2 = new AudioFrame(new Int16Array(480).fill(9), 24_000, 1, 480);
      audio2.push(frame2);
      audio2.end();

      // At 5.0s (< 6.5s): utterance 1 MUST still be draining and utterance 2 MUST NOT play on room audio!
      await vi.advanceTimersByTimeAsync(5_000);
      expect(finishedEvents).toHaveLength(0);
      expect(capturedBySource).toHaveLength(0);

      // At 6.6s (> 6.5s): utterance 1 drains fully as NOT interrupted, utterance 2 plays on room audio
      await vi.advanceTimersByTimeAsync(1_600);
      await waitUntil(() => finishedEvents.length >= 1 && capturedBySource.length === 1);
      expect(finishedEvents[0]!.interrupted).toBe(false);
      expect(finishedEvents[0]!.playbackPosition).toBeCloseTo(3.0, 2);
      expect(capturedBySource[0]).toBe(frame2);

      await finishUnderFakeTimers(handle1.waitForPlayout());
      expect(handle1.interrupted).toBe(false);
      await finishUnderFakeTimers(handle2.waitForPlayout());

      // When ws2 finally connects, it must NEVER receive stale audio.end for clip 1
      holdReconnect = false;
      heldReady.forEach((fn) => fn());
      await waitUntil(() => ctrl.isConnected);
      const ws2Events = srv.wsTimelines.get(srv.wsSockets[1]!)!;
      expect(
        ws2Events.some((e) => e.kind === 'json' && e.event.event === 'drive.speech.audio.end'),
      ).toBe(false);
    } finally {
      await avatar.aclose();
      await finishUnderFakeTimers(session.close());
      vi.useRealTimers();
    }
  });

  it.each(['interrupt', 'aclose', 'participant-disconnected'] as const)(
    'immediately releases temporary-reconnect flush drain on %s',
    async (trigger) => {
      const { room } = createRealSessionRoom(`temp-flush-release-${trigger}`);
      const startedClips: Array<{ ws: WebSocket; clipId: string }> = [];
      const srv = await startMockIcosiaServer({
        holdSpeechDone: true,
        onAudioStart: (ws, clipId) => startedClips.push({ ws, clipId }),
        onSessionReadySent: () => {
          if (!room.remoteParticipants.has('ico-avatar')) {
            emitAvatarJoinAndVideo(room);
          }
        },
        onSessionStart: (attempt) => (attempt === 1 ? 'ready' : 'hold'),
      });
      servers.push(srv);

      const session = new voice.AgentSession({
        vad: null,
        turnHandling: { turnDetection: null },
      });
      const avatar = new AvatarSession({
        avatarId: 'av_ready_1',
        apiKey: `ico_test_temp_flush_rel_${trigger}`,
        baseUrl: srv.baseUrl,
        keepaliveIntervalMs: 0,
      });

      try {
        await avatar.start(session, room, {
          livekitUrl: 'wss://lk.example.com',
          livekitApiKey: 'devkey',
          livekitApiSecret: 'devsecret_123456789012345678901234567890',
        });
        const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
        (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;

        await session.start({
          agent: new voice.Agent({ instructions: 'test' }),
          room,
          inputOptions: { audioEnabled: false, textEnabled: false },
        });

        const startedEvents: voice.PlaybackStartedEvent[] = [];
        const finishedEvents: voice.PlaybackFinishedEvent[] = [];
        avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_STARTED, (ev) =>
          startedEvents.push(ev),
        );
        avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) =>
          finishedEvents.push(ev),
        );

        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

        const audio1 = createControllableAudioStream();
        const handle1 = session.say('buffered speech to release', { audio: audio1.stream });
        audio1.push(new AudioFrame(new Int16Array(72_000).fill(5), 24_000, 1, 72_000));
        await waitUntil(() => srv.audioBytesTotal === 144_000 && startedClips.length === 1);
        srv.emitOnAir(startedClips[0]!.ws, startedClips[0]!.clipId, { latency_s: 0 });
        await waitUntil(() => startedEvents.length === 1);

        srv.wsSockets[0]!.close(1011, 'temp drop');
        await waitUntil(() => ctrl.isReconnecting);
        await vi.advanceTimersByTimeAsync(10);

        audio1.end();
        await waitUntil(
          () =>
            (avatar.audioOutput as unknown as { tailDrainWaiter: unknown }).tailDrainWaiter !==
            null,
        );

        const t0 = Date.now();
        if (trigger === 'interrupt') {
          handle1.interrupt();
        } else if (trigger === 'aclose') {
          await finishUnderFakeTimers(avatar.aclose());
        } else {
          const avatarP = room.remoteParticipants.get('ico-avatar')!;
          room.remoteParticipants.delete('ico-avatar');
          room.emit(RoomEvent.ParticipantDisconnected, avatarP);
        }

        await finishUnderFakeTimers(handle1.waitForPlayout());
        expect(finishedEvents).toHaveLength(1);
        expect(finishedEvents[0]!.interrupted).toBe(true);
        expect(Date.now() - t0).toBeLessThan(500);
      } finally {
        await avatar.aclose();
        await finishUnderFakeTimers(session.close());
        vi.useRealTimers();
      }
    },
  );

  it.each(['avatar-first', 'session-first'] as const)(
    'unblocks a reply waiting for a room-audio subscriber when control WebSocket reconnects and plays it on the avatar without leaking stale frames (%s)',
    async (order) => {
      let holdReconnect = true;
      const heldReady: Array<() => void> = [];
      let reconnectStarted = false;
      const srv = await startMockIcosiaServer({
        onSessionStart: (attempt, ws) => {
          if (attempt === 1 || !holdReconnect) return 'ready';
          reconnectStarted = true;
          heldReady.push(() => {
            if (ws.readyState === ws.OPEN) {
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
            }
          });
          return 'hold';
        },
      });
      servers.push(srv);

      // Room track publishes, but NO subscriber subscribes yet (waitForSubscription stays pending)
      let releaseSubscription!: () => void;
      const subscriptionGate = new Promise<void>((r) => {
        releaseSubscription = r;
      });
      const publishTrack = vi.fn(async () => ({
        sid: 'TR_unsubscribed_1',
        waitForSubscription: vi.fn(() => subscriptionGate),
      }));
      const { room } = createRealSessionRoom(`unsubscribed-fallback-${order}`, { publishTrack });
      room.remoteParticipants.set('user-1', {
        identity: 'user-1',
        info: { kind: 0 },
        attributes: {},
      } as unknown as RemoteParticipant);

      const capturedBySource: AudioFrame[] = [];
      vi.spyOn(AudioSource.prototype, 'captureFrame').mockImplementation(async (frame) => {
        capturedBySource.push(frame);
      });
      vi.spyOn(AudioSource.prototype, 'waitForPlayout').mockResolvedValue(undefined);

      const session = new voice.AgentSession({
        vad: null,
        turnHandling: { turnDetection: null },
      });
      const avatar = new AvatarSession({
        avatarId: 'av_ready_1',
        apiKey: `ico_test_unsub_${order}`,
        baseUrl: srv.baseUrl,
        keepaliveIntervalMs: 0,
      });

      try {
        if (order === 'avatar-first') {
          await avatar.start(session, room, {
            livekitUrl: 'wss://lk.example.com',
            livekitApiKey: 'devkey',
            livekitApiSecret: 'devsecret_123456789012345678901234567890',
          });
          await session.start({
            agent: new voice.Agent({ instructions: 'test' }),
            room,
            inputOptions: { audioEnabled: false, textEnabled: false },
          });
        } else {
          await session.start({
            agent: new voice.Agent({ instructions: 'test' }),
            room,
            inputOptions: { audioEnabled: false, textEnabled: false },
          });
          await waitUntil(() => publishTrack.mock.calls.length === 1);
          await avatar.start(session, room, {
            livekitUrl: 'wss://lk.example.com',
            livekitApiKey: 'devkey',
            livekitApiSecret: 'devsecret_123456789012345678901234567890',
          });
        }

        const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
        (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;

        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

        // Drop WS while idle -> activates temporary fallback (whose track has NO subscriber yet!)
        srv.wsSockets[0]!.close(1011, 'idle drop');
        await waitUntil(() => ctrl.isReconnecting);
        await vi.advanceTimersByTimeAsync(10);
        await waitUntil(() => reconnectStarted && publishTrack.mock.calls.length === 1);

        // Reply 1 arrives while fallback track is waiting for a subscriber
        const audio1 = createControllableAudioStream();
        const handle1 = session.say('stuck waiting for subscriber', { audio: audio1.stream });
        audio1.push(new AudioFrame(new Int16Array(480).fill(55), 24_000, 1, 480));
        audio1.end();
        await waitUntil(() => capturedBySource.length === 0 && srv.audioBytesTotal === 0);
        // Yield a few ticks to ensure captureFrame entered the unsubscribed wait
        await vi.advanceTimersByTimeAsync(50);
        expect(capturedBySource).toHaveLength(0);

        // Control WS reconnects while room fallback STILL has no subscriber ->
        // reply 1 MUST unblock, return to avatar, and play completely on ws2!
        holdReconnect = false;
        heldReady.forEach((fn) => fn());
        await waitUntil(() => ctrl.isConnected);
        await finishUnderFakeTimers(handle1.waitForPlayout());

        expect(capturedBySource).toHaveLength(0);
        expect(srv.audioBytesTotal).toBe(960);
        const ws2Timeline = srv.wsTimelines.get(srv.wsSockets[1]!)!;
        expect(
          ws2Timeline.some(
            (e) => e.kind === 'json' && e.event.event === 'drive.speech.audio.start',
          ),
        ).toBe(true);
        expect(
          ws2Timeline.some((e) => e.kind === 'json' && e.event.event === 'drive.speech.audio.end'),
        ).toBe(true);

        // Even if a subscriber later connects to the room track, ZERO stale frames leak into AudioSource!
        releaseSubscription();
        await vi.advanceTimersByTimeAsync(50);
        expect(capturedBySource).toHaveLength(0);
      } finally {
        releaseSubscription();
        await avatar.aclose();
        await finishUnderFakeTimers(session.close());
        vi.useRealTimers();
      }
    },
  );

  it('does not kick a preexisting same-identity avatar participant via RoomServiceClient on startup failure, while still removing owned participant on normal aclose', async () => {
    const removeParticipantSpy = vi
      .spyOn(RoomServiceClient.prototype, 'removeParticipant')
      .mockResolvedValue(undefined);

    const makeJobContext = (room: Room) =>
      new JobContext(
        new JobProcess(),
        {
          job: { id: 'job-test', room: { name: room.name } } as unknown as ConstructorParameters<
            typeof JobContext
          >[1]['job'],
          url: 'https://lk.example.com',
          token: 'tok',
          workerId: 'worker-1',
          acceptArguments: { name: 'test-agent', identity: 'agent-local', metadata: '' },
          apiKey: 'devkey',
          apiSecret: 'devsecret_123456789012345678901234567890',
        },
        room,
        vi.fn(),
        vi.fn(),
        { doInference: vi.fn() },
      );

    // Case 1: Startup fails during join timeout while preexisting 'ico-avatar' is in the room
    const srv1 = await startMockIcosiaServer({ autoJoin: false });
    servers.push(srv1);
    const { room: room1 } = createRealSessionRoom('preexisting-no-kick-timeout');
    const oldVideo = {
      sid: 'TR_old_vid',
      kind: TrackKind.KIND_VIDEO,
    } as unknown as RemoteTrackPublication;
    const oldAvatar = {
      identity: 'ico-avatar',
      sid: 'PA_preexisting_1',
      trackPublications: new Map<string, RemoteTrackPublication>([[oldVideo.sid!, oldVideo]]),
    } as unknown as RemoteParticipant;
    room1.remoteParticipants.set(oldAvatar.identity, oldAvatar);

    const session1 = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar1 = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_no_kick_1',
      baseUrl: srv1.baseUrl,
      keepaliveIntervalMs: 0,
      joinTimeoutMs: 15_000,
    });

    await runWithJobContextAsync(makeJobContext(room1), async () => {
      try {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        const startErrPromise = avatar1
          .start(session1, room1, {
            livekitUrl: 'wss://lk.example.com',
            livekitApiKey: 'devkey',
            livekitApiSecret: 'devsecret_123456789012345678901234567890',
          })
          .catch((e: unknown) => e);
        await waitUntil(
          () =>
            (avatar1 as unknown as { joinWaitAbortController: unknown }).joinWaitAbortController !==
            null,
        );
        await vi.advanceTimersByTimeAsync(15_000);
        const err = await startErrPromise;
        expect(err).toBeInstanceOf(IcosiaError);
      } finally {
        await finishUnderFakeTimers(session1.close());
        vi.useRealTimers();
      }
    });

    expect(srv1.deletedSessions).toEqual(['ses_live_1']);
    expect(removeParticipantSpy).not.toHaveBeenCalled();

    // Case 2: Startup fails BEFORE attachRoomListeners (ws start error) while preexisting 'ico-avatar' is in the room
    const srv2 = await startMockIcosiaServer({ failWsStart: true, autoJoin: false });
    servers.push(srv2);
    const { room: room2 } = createRealSessionRoom('preexisting-no-kick-early');
    room2.remoteParticipants.set(oldAvatar.identity, oldAvatar);

    const session2 = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar2 = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_no_kick_2',
      baseUrl: srv2.baseUrl,
      keepaliveIntervalMs: 0,
    });

    await runWithJobContextAsync(makeJobContext(room2), async () => {
      await expect(
        avatar2.start(session2, room2, {
          livekitUrl: 'wss://lk.example.com',
          livekitApiKey: 'devkey',
          livekitApiSecret: 'devsecret_123456789012345678901234567890',
        }),
      ).rejects.toThrow(IcosiaError);
      await session2.close();
    });

    expect(srv2.deletedSessions).toEqual(['ses_live_1']);
    expect(removeParticipantSpy).not.toHaveBeenCalled();

    // Case 3: Normal startup where our avatar joins -> normal aclose() DOES remove our owned participant
    const srv3 = await startMockIcosiaServer();
    servers.push(srv3);
    const { room: room3 } = createRealSessionRoom('owned-avatar-normal-aclose');
    const session3 = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar3 = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_owned_kick_3',
      baseUrl: srv3.baseUrl,
      keepaliveIntervalMs: 0,
    });

    await runWithJobContextAsync(makeJobContext(room3), async () => {
      await avatar3.start(session3, room3, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      await avatar3.aclose();
      await session3.close();
    });

    expect(removeParticipantSpy).toHaveBeenCalledTimes(1);
    expect(removeParticipantSpy).toHaveBeenCalledWith('owned-avatar-normal-aclose', 'ico-avatar');
  });

  it('finishes the fallback segment and keeps subsequent replies working when resampler tail captureFrame rejects during flush', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    const srv = await startMockIcosiaServer();
    servers.push(srv);

    const { room } = createRealSessionRoom('fallback-tail-reject-room');
    const capturedBySource: AudioFrame[] = [];
    let captureCount = 0;
    let rejectNextTail = false;
    vi.spyOn(AudioSource.prototype, 'captureFrame').mockImplementation(async (frame) => {
      captureCount++;
      if (rejectNextTail && captureCount === 2) {
        rejectNextTail = false;
        throw new Error('simulated tail capture failure');
      }
      capturedBySource.push(frame);
    });
    vi.spyOn(AudioSource.prototype, 'waitForPlayout').mockResolvedValue(undefined);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_tail_reject',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
        outputOptions: { audioSampleRate: 48_000, audioNumChannels: 2 },
      });

      const audioOutput = avatar.audioOutput!;

      // Avatar leaves -> permanent fallback to 48 kHz stereo room audio
      const avatarP = room.remoteParticipants.get('ico-avatar')!;
      room.remoteParticipants.delete('ico-avatar');
      room.emit(RoomEvent.ParticipantDisconnected, avatarP);
      await waitUntil(() => srv.deletedSessions.length === 1);

      // Push 2 frames (frame 1 buffered by 24->48k FIR, frame 2 emits 1st output frame, flush emits 2nd/tail frame)
      // Tail frame captureFrame rejects!
      rejectNextTail = true;
      const audio1 = createControllableAudioStream();
      const handle1 = session.say('tail fails on flush', { audio: audio1.stream });
      audio1.push(new AudioFrame(new Int16Array(480).fill(1_000), 24_000, 1, 480));
      audio1.push(new AudioFrame(new Int16Array(480).fill(1_000), 24_000, 1, 480));
      audio1.end();

      // Must settle cleanly without hanging even though the tail capture rejected
      await handle1.waitForPlayout();

      const fallbackOut = (audioOutput as unknown as { fallbackOutput: voice.AudioOutput | null })
        .fallbackOutput;
      expect(fallbackOut).not.toBeNull();
      expect(audioOutput.pendingPlayoutSegments).toBe(0);
      expect(fallbackOut!.pendingPlayoutSegments).toBe(0);

      // Next reply must play out normally on the 48 kHz stereo fallback
      const countBeforeReply2 = capturedBySource.length;
      const audio2 = createControllableAudioStream();
      const handle2 = session.say('after tail reject', { audio: audio2.stream });
      audio2.push(new AudioFrame(new Int16Array(480).fill(2_000), 24_000, 1, 480));
      audio2.push(new AudioFrame(new Int16Array(480).fill(2_000), 24_000, 1, 480));
      audio2.end();
      await handle2.waitForPlayout();

      const reply2Frames = capturedBySource.slice(countBeforeReply2);
      expect(reply2Frames.length).toBeGreaterThan(0);
      for (const f of reply2Frames) {
        expect(f.sampleRate).toBe(48_000);
        expect(f.channels).toBe(2);
      }
      expect(audioOutput.pendingPlayoutSegments).toBe(0);
      expect(fallbackOut!.pendingPlayoutSegments).toBe(0);
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await avatar.aclose();
      await session.close();
    }
  });

  it('settles fallback playback cleanly when the resampler emits all samples on flush or emits zero frames for an ultra-short segment', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    const srv = await startMockIcosiaServer();
    servers.push(srv);

    const { room } = createRealSessionRoom('fallback-short-zero-frames-room');
    const capturedBySource: AudioFrame[] = [];
    vi.spyOn(AudioSource.prototype, 'captureFrame').mockImplementation(async (frame) => {
      capturedBySource.push(frame);
    });
    vi.spyOn(AudioSource.prototype, 'waitForPlayout').mockResolvedValue(undefined);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_short_zero',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
        outputOptions: { audioSampleRate: 48_000, audioNumChannels: 2 },
      });

      const audioOutput = avatar.audioOutput!;
      const avatarP = room.remoteParticipants.get('ico-avatar')!;
      room.remoteParticipants.delete('ico-avatar');
      room.emit(RoomEvent.ParticipantDisconnected, avatarP);
      await waitUntil(() => srv.deletedSessions.length === 1);

      const fallbackOut = (audioOutput as unknown as { fallbackOutput: voice.AudioOutput | null })
        .fallbackOutput!;

      // Subcase 1: Very short 10ms frame buffered entirely in AudioResampler until flush()
      const audio1 = createControllableAudioStream();
      const handle1 = session.say('flush only segment', { audio: audio1.stream });
      audio1.push(new AudioFrame(new Int16Array(240).fill(500), 24_000, 1, 240));
      audio1.end();
      await handle1.waitForPlayout();

      expect(capturedBySource.length).toBeGreaterThan(0);
      expect(audioOutput.pendingPlayoutSegments).toBe(0);
      expect(fallbackOut.pendingPlayoutSegments).toBe(0);

      // Subcase 2: Zero-sample frame where resampler produces no audible samples
      const countBeforeZero = capturedBySource.length;
      const audio2 = createControllableAudioStream();
      const handle2 = session.say('zero sample segment', { audio: audio2.stream });
      audio2.push(new AudioFrame(new Int16Array(0), 24_000, 1, 0));
      audio2.end();
      await handle2.waitForPlayout();

      expect(capturedBySource.length).toBe(countBeforeZero);
      expect(audioOutput.pendingPlayoutSegments).toBe(0);
      expect(fallbackOut.pendingPlayoutSegments).toBe(0);

      // Subcase 3: Resampler emits [] on both push and flush
      const pushSpy = vi.spyOn(AudioResampler.prototype, 'push').mockReturnValueOnce([]);
      const flushSpy = vi.spyOn(AudioResampler.prototype, 'flush').mockReturnValueOnce([]);
      const audio3 = createControllableAudioStream();
      const handle3 = session.say('empty resampler output', { audio: audio3.stream });
      audio3.push(new AudioFrame(new Int16Array(480).fill(700), 24_000, 1, 480));
      audio3.end();
      await handle3.waitForPlayout();
      pushSpy.mockRestore();
      flushSpy.mockRestore();

      expect(audioOutput.pendingPlayoutSegments).toBe(0);
      expect(fallbackOut.pendingPlayoutSegments).toBe(0);

      // Next normal reply still works cleanly
      const countBeforeReply4 = capturedBySource.length;
      const audio4 = createControllableAudioStream();
      const handle4 = session.say('normal after zero frames', { audio: audio4.stream });
      audio4.push(new AudioFrame(new Int16Array(480).fill(900), 24_000, 1, 480));
      audio4.push(new AudioFrame(new Int16Array(480).fill(900), 24_000, 1, 480));
      audio4.end();
      await handle4.waitForPlayout();

      expect(capturedBySource.length).toBeGreaterThan(countBeforeReply4);
      expect(audioOutput.pendingPlayoutSegments).toBe(0);
      expect(fallbackOut.pendingPlayoutSegments).toBe(0);
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await avatar.aclose();
      await session.close();
    }
  });

  it('recovers cleanly when fallback captureFrame or resampler flush throws without leaking resampler state or pending segments', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    const srv = await startMockIcosiaServer();
    servers.push(srv);

    const { room } = createRealSessionRoom('fallback-capture-throw-room');
    const capturedBySource: AudioFrame[] = [];
    let failFirstCapture = true;
    vi.spyOn(AudioSource.prototype, 'captureFrame').mockImplementation(async (frame) => {
      if (failFirstCapture) {
        failFirstCapture = false;
        throw new Error('simulated mid-segment capture failure');
      }
      capturedBySource.push(frame);
    });
    vi.spyOn(AudioSource.prototype, 'waitForPlayout').mockResolvedValue(undefined);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_capture_throw',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
        outputOptions: { audioSampleRate: 48_000, audioNumChannels: 2 },
      });

      const audioOutput = avatar.audioOutput!;
      const avatarP = room.remoteParticipants.get('ico-avatar')!;
      room.remoteParticipants.delete('ico-avatar');
      room.emit(RoomEvent.ParticipantDisconnected, avatarP);
      await waitUntil(() => srv.deletedSessions.length === 1);

      const fallbackOut = (audioOutput as unknown as { fallbackOutput: voice.AudioOutput | null })
        .fallbackOutput!;

      // Utterance 1: captureFrame throws mid-segment -> resampler resets, segment finishes, no tail pushed
      const audio1 = createControllableAudioStream();
      const handle1 = session.say('capture throws mid segment', { audio: audio1.stream });
      audio1.push(new AudioFrame(new Int16Array(480).fill(1_000), 24_000, 1, 480));
      audio1.push(new AudioFrame(new Int16Array(480).fill(1_000), 24_000, 1, 480));
      audio1.end();
      await handle1.waitForPlayout();

      await waitUntil(
        () => audioOutput.pendingPlayoutSegments === 0 && fallbackOut.pendingPlayoutSegments === 0,
      );
      // Because captureFallbackFrame reset the adapter on failure, no tail frame from utterance 1 was pushed
      expect(capturedBySource).toHaveLength(0);

      // Utterance 2: resampler.flush() throws -> still flushes fallback and settles segments
      const flushThrowSpy = vi
        .spyOn(AudioResampler.prototype, 'flush')
        .mockImplementationOnce(() => {
          throw new Error('simulated native resampler flush failure');
        });
      const audio2 = createControllableAudioStream();
      const handle2 = session.say('resampler flush throws', { audio: audio2.stream });
      audio2.push(new AudioFrame(new Int16Array(480).fill(2_000), 24_000, 1, 480));
      audio2.push(new AudioFrame(new Int16Array(480).fill(2_000), 24_000, 1, 480));
      audio2.end();
      await handle2.waitForPlayout();
      flushThrowSpy.mockRestore();

      expect(audioOutput.pendingPlayoutSegments).toBe(0);
      expect(fallbackOut.pendingPlayoutSegments).toBe(0);

      // Utterance 3: subsequent normal reply works cleanly
      const countBefore3 = capturedBySource.length;
      const audio3 = createControllableAudioStream();
      const handle3 = session.say('healthy after errors', { audio: audio3.stream });
      audio3.push(new AudioFrame(new Int16Array(480).fill(3_000), 24_000, 1, 480));
      audio3.push(new AudioFrame(new Int16Array(480).fill(3_000), 24_000, 1, 480));
      audio3.end();
      await handle3.waitForPlayout();

      expect(capturedBySource.length).toBeGreaterThan(countBefore3);
      expect(audioOutput.pendingPlayoutSegments).toBe(0);
      expect(fallbackOut.pendingPlayoutSegments).toBe(0);
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await avatar.aclose();
      await session.close();
    }
  });

  it('preserves an in-flight reply waiting for an unsubscribed room-audio subscriber when reconnect exhausts in session-first mode', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    let rejectReconnect!: () => void;
    const srv = await startMockIcosiaServer({
      onSessionStart: (attempt, ws) => {
        if (attempt === 1) return 'ready';
        rejectReconnect = () => {
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ event: 'error', code: 'session_ended', message: 'gone' }));
            ws.close(1008, 'gone');
          }
        };
        return 'hold';
      },
    });
    servers.push(srv);

    let resolveSub!: () => void;
    const subPromise = new Promise<void>((r) => {
      resolveSub = r;
    });
    const publishTrack = vi.fn(async () => ({
      sid: 'TR_session_first_unsub_exhaust',
      waitForSubscription: vi.fn(() => subPromise),
    }));
    const { room } = createRealSessionRoom('session-first-unsub-exhaust-room', { publishTrack });
    room.remoteParticipants.set('user-1', {
      identity: 'user-1',
      info: { kind: 0 },
      attributes: {},
    } as unknown as RemoteParticipant);
    const capturedBySource: AudioFrame[] = [];
    vi.spyOn(AudioSource.prototype, 'captureFrame').mockImplementation(async (frame) => {
      capturedBySource.push(frame);
    });
    vi.spyOn(AudioSource.prototype, 'waitForPlayout').mockResolvedValue(undefined);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_sf_unsub_exhaust',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      // session-first: RoomIO creates and owns ParticipantAudioOutput (unsubscribed!)
      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });
      await waitUntil(() => publishTrack.mock.calls.length === 1);
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
      (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;
      (ctrl as unknown as { maxReconnectAttempts: number }).maxReconnectAttempts = 1;

      const audioOutput = avatar.audioOutput!;

      // Drop WS1 while idle -> activates temporary fallback (unsubscribed)
      srv.wsSockets[0]!.close(1011, 'drop');
      await waitUntil(
        () => (audioOutput as unknown as { tempFallbackActive: boolean }).tempFallbackActive,
      );
      await waitUntil(() => typeof rejectReconnect === 'function');

      // Start reply while waiting for subscriber
      const audio1 = createControllableAudioStream();
      const handle1 = session.say('survives permanent exhaustion', { audio: audio1.stream });
      const frame1 = new AudioFrame(new Int16Array(480).fill(42), 24_000, 1, 480);
      audio1.push(frame1);
      audio1.end();

      await waitUntil(
        () => (audioOutput as unknown as { fallbackWaiter: unknown }).fallbackWaiter !== null,
      );

      // Reconnect exhausts while reply is still waiting for subscriber -> permanent fallback
      rejectReconnect();
      await waitUntil(() => srv.deletedSessions.length === 1);

      // Subscriber now joins -> in-flight reply MUST play out on room audio without dropping frame1!
      resolveSub();
      await handle1.waitForPlayout();

      expect(capturedBySource).toHaveLength(1);
      expect(capturedBySource[0]).toBe(frame1);
      expect(audioOutput.pendingPlayoutSegments).toBe(0);
      expect(session.output.audio).not.toBe(audioOutput);
      expect(unhandled).toHaveLength(0);
    } finally {
      resolveSub();
      process.off('unhandledRejection', onUnhandled);
      await avatar.aclose();
      await session.close();
    }
  });

  it('settles pending fallback segments cleanly when session closes while an async resampler tail flush is in flight', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    const srv = await startMockIcosiaServer();
    servers.push(srv);

    const { room } = createRealSessionRoom('fallback-close-during-tail-room');

    let captureCalls = 0;
    let tailStartedResolve!: () => void;
    const tailStarted = new Promise<void>((r) => {
      tailStartedResolve = r;
    });
    let releaseTailCapture!: () => void;
    const tailGate = new Promise<void>((r) => {
      releaseTailCapture = r;
    });
    let clearBufferCalls = 0;

    class SlowTailFallbackOutput extends voice.AudioOutput {
      constructor() {
        super(48_000, undefined, { pause: false });
      }
      override async captureFrame(frame: AudioFrame): Promise<void> {
        captureCalls++;
        await super.captureFrame(frame);
        if (captureCalls === 2) {
          tailStartedResolve();
          await tailGate;
        }
      }
      override flush(): void {
        super.flush();
        while (this.pendingPlayoutSegments > 0) {
          this.onPlaybackFinished({ playbackPosition: 0.04, interrupted: false });
        }
      }
      override clearBuffer(): void {
        clearBufferCalls++;
        super.flush();
        while (this.pendingPlayoutSegments > 0) {
          this.onPlaybackFinished({ playbackPosition: 0.02, interrupted: true });
        }
      }
    }

    const customFallback = new SlowTailFallbackOutput();
    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_close_during_tail',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      session.output.audio = customFallback;
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
        outputOptions: { audioEnabled: false },
      });

      const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
      (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 60_000;
      const audioOutput = avatar.audioOutput!;

      // Drop WS1 while idle -> activates temporary fallback to 48 kHz customFallback
      srv.wsSockets[0]!.close(1011, 'drop');
      await waitUntil(
        () => (audioOutput as unknown as { tempFallbackActive: boolean }).tempFallbackActive,
      );

      const audio1 = createControllableAudioStream();
      const handle1 = session.say('tail blocked then session closes', { audio: audio1.stream });
      audio1.push(new AudioFrame(new Int16Array(480).fill(1_000), 24_000, 1, 480));
      audio1.push(new AudioFrame(new Int16Array(480).fill(1_000), 24_000, 1, 480));
      audio1.end();

      // Wait until the async fallbackFlushTask is blocked sending the tail frame
      await tailStarted;

      // Session begins closing and avatar.aclose() aborts the in-flight tail flush -> must
      // clearBuffer fallback and settle pending segments to 0 without hanging or unhandled rejections
      audioOutput._onSessionClosing();
      const aclosePromise = avatar.aclose();
      releaseTailCapture();
      await aclosePromise;
      await handle1.waitForPlayout();

      expect(clearBufferCalls).toBeGreaterThanOrEqual(1);
      expect(audioOutput.pendingPlayoutSegments).toBe(0);
      expect(customFallback.pendingPlayoutSegments).toBe(0);
      expect(unhandled).toHaveLength(0);
    } finally {
      releaseTailCapture();
      process.off('unhandledRejection', onUnhandled);
      await avatar.aclose();
      await session.close();
    }
  });

  it('closes the open capture segment when fallback playback_finished arrives before a slow-cancelling forwarding flush, so the next reply registers a new segment', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    let holdReconnect = true;
    const heldReady: Array<() => void> = [];
    const srv = await startMockIcosiaServer({
      onSessionStart: (attempt, ws) => {
        if (attempt === 1 || !holdReconnect) return 'ready';
        heldReady.push(() => {
          if (ws.readyState === ws.OPEN) {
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
          }
        });
        return 'hold';
      },
    });
    servers.push(srv);

    const { room } = createRealSessionRoom('fallback-early-finish-slow-cancel-room');

    class EarlyFinishFallbackOutput extends voice.AudioOutput {
      readonly frames: AudioFrame[] = [];
      constructor() {
        super(24_000, undefined, { pause: false });
      }
      override async captureFrame(frame: AudioFrame): Promise<void> {
        await super.captureFrame(frame);
        this.frames.push(frame);
      }
      override flush(): void {
        super.flush();
      }
      override clearBuffer(): void {
        super.flush();
        while (this.pendingPlayoutSegments > 0) {
          this.onPlaybackFinished({ playbackPosition: 0.02, interrupted: true });
        }
      }
      emitEarlyFinish(): void {
        super.flush();
        this.onPlaybackFinished({ playbackPosition: 0.02, interrupted: true });
      }
    }

    const customFallback = new EarlyFinishFallbackOutput();
    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_early_finish_slow_cancel',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    let releaseCancel!: () => void;
    const cancelGate = new Promise<void>((r) => {
      releaseCancel = r;
    });
    let cancelStartedResolve!: () => void;
    const cancelStarted = new Promise<void>((r) => {
      cancelStartedResolve = r;
    });

    try {
      session.output.audio = customFallback;
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
        outputOptions: { audioEnabled: false },
      });

      const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
      (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;
      const audioOutput = avatar.audioOutput!;

      // Drop WS1 while idle -> activates temporary fallback to customFallback
      srv.wsSockets[0]!.close(1011, 'drop');
      await waitUntil(
        () => (audioOutput as unknown as { tempFallbackActive: boolean }).tempFallbackActive,
      );
      await waitUntil(() => heldReady.length === 1);

      // Reply 1 uses an audio stream whose cancel() awaits cancelGate when interrupted
      let pushed = false;
      const slowCancelStream = new ReadableStream<AudioFrame>({
        pull(controller) {
          if (!pushed) {
            pushed = true;
            controller.enqueue(new AudioFrame(new Int16Array(480).fill(11), 24_000, 1, 480));
          }
        },
        async cancel() {
          cancelStartedResolve();
          await cancelGate;
        },
      });

      const handle1 = session.say('interrupted with slow cancel', { audio: slowCancelStream });
      await waitUntil(() => customFallback.frames.length === 1);
      const segmentsAfterReply1 = audioOutput.capturedPlayoutSegments;
      expect(segmentsAfterReply1).toBe(1);

      // Control WS reconnects while reply 1 is still open on fallback
      holdReconnect = false;
      heldReady.forEach((fn) => fn());
      await waitUntil(() => ctrl.isConnected);

      // Interrupt reply 1 -> reader.cancel() starts awaiting cancelGate, so forwardAudio has NOT called flush() yet
      handle1.interrupt();
      await cancelStarted;

      // Fallback emits playback_finished BEFORE forwardAudio's flush() arrives!
      customFallback.emitEarlyFinish();

      // The open capture segment & fallbackCapturing must be closed immediately (allowing return to avatar),
      // and when slow cancel releases and forwardAudio calls flush() late, _capturing stays closed.
      expect((audioOutput as unknown as { fallbackCapturing: boolean }).fallbackCapturing).toBe(
        false,
      );
      expect((audioOutput as unknown as { tempFallbackActive: boolean }).tempFallbackActive).toBe(
        false,
      );

      releaseCancel();
      await handle1.waitForPlayout();

      // Reply 2 on the reconnected avatar MUST register a new playback segment and finish cleanly!
      const finishedEvents: voice.PlaybackFinishedEvent[] = [];
      audioOutput.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) => finishedEvents.push(ev));

      const audio2 = createControllableAudioStream();
      const handle2 = session.say('reply two after early finish', { audio: audio2.stream });
      audio2.push(new AudioFrame(new Int16Array(480).fill(22), 24_000, 1, 480));
      audio2.end();
      await handle2.waitForPlayout();

      expect(audioOutput.capturedPlayoutSegments).toBe(segmentsAfterReply1 + 1);
      expect(finishedEvents).toHaveLength(1);
      expect(finishedEvents[0]!.interrupted).toBe(false);
      expect(audioOutput.pendingPlayoutSegments).toBe(0);
      expect(unhandled).toHaveLength(0);
    } finally {
      releaseCancel();
      process.off('unhandledRejection', onUnhandled);
      await avatar.aclose();
      await session.close();
    }
  });

  it('closes the open capture segment when completeClip finishes an unflushed clip before flush() arrives', async () => {
    const srv = await startMockIcosiaServer();
    servers.push(srv);

    const { room } = createRealSessionRoom('unflushed-complete-clip-room');
    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_unflushed_complete',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
        outputOptions: { audioEnabled: false },
      });

      const audioOutput = avatar.audioOutput!;
      const finishedEvents: voice.PlaybackFinishedEvent[] = [];
      audioOutput.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) => finishedEvents.push(ev));

      // Capture frame 1 without calling flush() yet
      await audioOutput.captureFrame(new AudioFrame(new Int16Array(480).fill(10), 24_000, 1, 480));
      expect(audioOutput.capturedPlayoutSegments).toBe(1);
      expect(audioOutput.pendingPlayoutSegments).toBe(1);

      // Simulate permanent drain / participant disconnect completing the unflushed clip before forwarding calls flush()
      const activeClip = (audioOutput as unknown as { activeClip: unknown }).activeClip;
      expect(activeClip).not.toBeNull();
      (
        audioOutput as unknown as {
          completeClip: (clip: unknown, pos: number, interrupted: boolean) => void;
        }
      ).completeClip(activeClip, 0.02, true);

      // Late flush() arrives after clip was already cleared
      audioOutput.flush();

      expect(finishedEvents).toHaveLength(1);
      expect(audioOutput.pendingPlayoutSegments).toBe(0);

      // Next utterance MUST register a fresh segment (capturedPlayoutSegments === 2) and emit playback_finished
      await audioOutput.captureFrame(new AudioFrame(new Int16Array(480).fill(20), 24_000, 1, 480));
      audioOutput.flush();
      await audioOutput.waitForPlayout();

      expect(audioOutput.capturedPlayoutSegments).toBe(2);
      expect(finishedEvents).toHaveLength(2);
      expect(finishedEvents[1]!.interrupted).toBe(false);
      expect(audioOutput.pendingPlayoutSegments).toBe(0);
    } finally {
      await avatar.aclose();
      await session.close();
    }
  });

  it.each([
    'avatar_leaves',
    'service_lost_participant_first',
    'service_lost_during_drain',
    'avatar_aclose',
  ] as const)(
    'marks a flushed mid-reply speech and chat history interrupted at played position on %s (bare room audio)',
    async (lossMode) => {
      const { room } = createRealSessionRoom(`mid-reply-bare-${lossMode}`);
      const startedClips: Array<{ ws: WebSocket; clipId: string }> = [];
      const srv = await startMockIcosiaServer({
        holdSpeechDone: true,
        onAudioStart: (ws, clipId) => startedClips.push({ ws, clipId }),
        onSessionReadySent: () => {
          if (!room.remoteParticipants.has('ico-avatar')) {
            emitAvatarJoinAndVideo(room);
          }
        },
      });
      servers.push(srv);

      class StubRoomAudio extends voice.AudioOutput {
        capturedFrames = 0;
        constructor() {
          super(24_000, undefined, { pause: false });
        }
        override async captureFrame(frame: AudioFrame): Promise<void> {
          await super.captureFrame(frame);
          this.capturedFrames++;
          this.onPlaybackStarted(Date.now());
        }
        override flush(): void {
          super.flush();
          this.onPlaybackFinished({ playbackPosition: 0.04, interrupted: false });
        }
        override clearBuffer(): void {
          if (this.pendingPlayoutSegments > 0) {
            this.onPlaybackFinished({ playbackPosition: 0, interrupted: true });
          }
        }
      }

      const roomAudio = new StubRoomAudio();
      const session = new voice.AgentSession({
        vad: null,
        turnHandling: { turnDetection: null },
      });
      const history = new Map<string, boolean>();
      session.on(voice.AgentSessionEventTypes.ConversationItemAdded, (ev) => {
        if (ev.item.type === 'message') {
          history.set(ev.item.textContent ?? '', ev.item.interrupted);
        }
      });
      const avatarErrors: AvatarError[] = [];
      const sessionErrors: unknown[] = [];
      session.on(voice.AgentSessionEventTypes.Error, (ev) => sessionErrors.push(ev));

      const avatar = new AvatarSession({
        avatarId: 'av_ready_1',
        apiKey: `ico_test_mid_${lossMode}`,
        baseUrl: srv.baseUrl,
        keepaliveIntervalMs: 0,
      });
      avatar.on('error', (err) => avatarErrors.push(err));

      const makeStream = (samples: number) =>
        new ReadableStream<AudioFrame>({
          start(c) {
            c.enqueue(new AudioFrame(new Int16Array(samples).fill(7), 24_000, 1, samples));
            c.close();
          },
        });

      try {
        session.output.audio = roomAudio;
        await session.start({
          agent: new voice.Agent({ instructions: 'test' }),
          inputOptions: { audioEnabled: false, textEnabled: false },
        });
        await avatar.start(session, room, {
          livekitUrl: 'wss://lk.example.com',
          livekitApiKey: 'devkey',
          livekitApiSecret: 'devsecret_123456789012345678901234567890',
        });
        const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
        (ctrl as unknown as { maxReconnectAttempts: number }).maxReconnectAttempts = 0;

        const finishedEvents: voice.PlaybackFinishedEvent[] = [];
        avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) =>
          finishedEvents.push(ev),
        );

        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

        // Reply 2 is 3 s long and disallows normal user interruptions; avatar loss still forces interruption
        const reply2 = session.say('reply 2', {
          audio: makeStream(72_000),
          allowInterruptions: false,
        });
        await waitUntil(
          () =>
            startedClips.length === 1 &&
            srv.wsEvents.some(
              (ev) => ev.event === 'drive.speech.audio.end' && ev.id === startedClips[0]!.clipId,
            ),
        );
        srv.emitOnAir(startedClips[0]!.ws, startedClips[0]!.clipId, { latency_s: 0.1 });
        await waitUntil(
          () =>
            (avatar.audioOutput as unknown as { activeClip: { onAirAtMs: number | null } | null })
              .activeClip?.onAirAtMs !== null,
        );

        // Advance 1.0 s into the 3.0 s reply
        await vi.advanceTimersByTimeAsync(1_000);

        if (lossMode === 'avatar_leaves') {
          const avatarP = room.remoteParticipants.get('ico-avatar')!;
          room.remoteParticipants.delete('ico-avatar');
          room.emit(RoomEvent.ParticipantDisconnected, avatarP);
        } else if (lossMode === 'service_lost_participant_first') {
          srv.rejectWsHandshake = true;
          srv.wsSockets[0]!.close(1011, 'service lost');
          const avatarP = room.remoteParticipants.get('ico-avatar')!;
          room.remoteParticipants.delete('ico-avatar');
          room.emit(RoomEvent.ParticipantDisconnected, avatarP);
        } else if (lossMode === 'service_lost_during_drain') {
          srv.rejectWsHandshake = true;
          srv.wsSockets[0]!.close(1011, 'ws permanently lost');
          await waitUntil(() => avatarErrors.length === 1);
          const avatarP = room.remoteParticipants.get('ico-avatar')!;
          room.remoteParticipants.delete('ico-avatar');
          room.emit(RoomEvent.ParticipantDisconnected, avatarP);
        } else {
          await finishUnderFakeTimers(avatar.aclose());
        }

        await finishUnderFakeTimers(reply2.waitForPlayout());
        expect(reply2.interrupted).toBe(true);
        expect(history.get('reply 2')).toBe(true);
        expect(finishedEvents).toHaveLength(1);
        expect(finishedEvents[0]!.interrupted).toBe(true);
        expect(finishedEvents[0]!.playbackPosition).toBeGreaterThanOrEqual(0.95);
        expect(finishedEvents[0]!.playbackPosition).toBeLessThanOrEqual(1.1);

        if (lossMode === 'avatar_aclose') {
          expect(avatarErrors).toHaveLength(0);
          expect(sessionErrors).toHaveLength(0);
        } else {
          expect(avatarErrors).toHaveLength(1);
          expect(sessionErrors).toHaveLength(1);
          expect(avatarErrors[0]!.recoverable).toBe(true);
        }

        // Replies 3 and 4 play out cleanly on fallback room audio and are saved as complete
        for (const idx of [3, 4]) {
          const reply = session.say(`reply ${idx}`, { audio: makeStream(960) });
          await finishUnderFakeTimers(reply.waitForPlayout());
          expect(reply.interrupted).toBe(false);
          expect(history.get(`reply ${idx}`)).toBe(false);
        }
        expect(roomAudio.capturedFrames).toBe(2);
      } finally {
        await avatar.aclose();
        await finishUnderFakeTimers(session.close());
        vi.useRealTimers();
      }
    },
  );

  it('interrupts only the active mid-capture reply without leaking frames to fallback or cancelling a queued reply', async () => {
    const { room } = createRealSessionRoom('mid-capture-queued-reply');
    const startedClips: Array<{ ws: WebSocket; clipId: string }> = [];
    const srv = await startMockIcosiaServer({
      holdSpeechDone: true,
      onAudioStart: (ws, clipId) => startedClips.push({ ws, clipId }),
      onSessionReadySent: () => {
        if (!room.remoteParticipants.has('ico-avatar')) {
          emitAvatarJoinAndVideo(room);
        }
      },
    });
    servers.push(srv);

    const capturedBySource: AudioFrame[] = [];
    vi.spyOn(AudioSource.prototype, 'captureFrame').mockImplementation(async (frame) => {
      capturedBySource.push(frame);
    });
    vi.spyOn(AudioSource.prototype, 'waitForPlayout').mockResolvedValue(undefined);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const history = new Map<string, boolean>();
    session.on(voice.AgentSessionEventTypes.ConversationItemAdded, (ev) => {
      if (ev.item.type === 'message') {
        history.set(ev.item.textContent ?? '', ev.item.interrupted);
      }
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_mid_capture_queued',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      const finishedEvents: voice.PlaybackFinishedEvent[] = [];
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) =>
        finishedEvents.push(ev),
      );

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

      let c2!: ReadableStreamDefaultController<AudioFrame>;
      const stream2 = new ReadableStream<AudioFrame>({
        start(c) {
          c2 = c;
        },
      });
      const reply2 = session.say('reply 2', { audio: stream2 });
      c2.enqueue(new AudioFrame(new Int16Array(48_000).fill(5), 24_000, 1, 48_000));
      await waitUntil(() => srv.audioBytesTotal === 96_000 && startedClips.length === 1);
      srv.emitOnAir(startedClips[0]!.ws, startedClips[0]!.clipId, { latency_s: 0.1 });
      await waitUntil(
        () =>
          (avatar.audioOutput as unknown as { activeClip: { onAirAtMs: number | null } | null })
            .activeClip?.onAirAtMs !== null,
      );
      await vi.advanceTimersByTimeAsync(1_000);

      // Queue reply 3 behind reply 2 before the avatar leaves
      const frame3 = new AudioFrame(new Int16Array(960).fill(21), 24_000, 1, 960);
      const reply3 = session.say('reply 3', {
        audio: new ReadableStream<AudioFrame>({
          start(c) {
            c.enqueue(frame3);
            c.close();
          },
        }),
      });

      const avatarP = room.remoteParticipants.get('ico-avatar')!;
      room.remoteParticipants.delete('ico-avatar');
      room.emit(RoomEvent.ParticipantDisconnected, avatarP);

      await finishUnderFakeTimers(reply2.waitForPlayout());
      expect(reply2.interrupted).toBe(true);
      expect(finishedEvents[0]!.interrupted).toBe(true);
      expect(finishedEvents[0]!.playbackPosition).toBeGreaterThanOrEqual(0.95);
      expect(finishedEvents[0]!.playbackPosition).toBeLessThanOrEqual(1.1);

      await finishUnderFakeTimers(reply3.waitForPlayout());
      expect(reply3.interrupted).toBe(false);
      expect(history.get('reply 3')).toBe(false);
      expect(capturedBySource).toEqual([frame3]);
    } finally {
      await avatar.aclose();
      await finishUnderFakeTimers(session.close());
      vi.useRealTimers();
    }
  });

  it('marks speech and chat history interrupted when ICOSIA finishes a clip with interrupted=true', async () => {
    const { room } = createRealSessionRoom('server-side-interrupted-done');
    const startedClips: Array<{ ws: WebSocket; clipId: string }> = [];
    const srv = await startMockIcosiaServer({
      holdSpeechDone: true,
      onAudioStart: (ws, clipId) => startedClips.push({ ws, clipId }),
      onSessionReadySent: () => {
        if (!room.remoteParticipants.has('ico-avatar')) {
          emitAvatarJoinAndVideo(room);
        }
      },
    });
    servers.push(srv);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const history = new Map<string, boolean>();
    session.on(voice.AgentSessionEventTypes.ConversationItemAdded, (ev) => {
      if (ev.item.type === 'message') {
        history.set(ev.item.textContent ?? '', ev.item.interrupted);
      }
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_server_interrupted',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    const makeStream = (samples: number) =>
      new ReadableStream<AudioFrame>({
        start(c) {
          c.enqueue(new AudioFrame(new Int16Array(samples).fill(9), 24_000, 1, samples));
          c.close();
        },
      });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      const finishedEvents: voice.PlaybackFinishedEvent[] = [];
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) =>
        finishedEvents.push(ev),
      );

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

      const reply1 = session.say('reply 1', { audio: makeStream(72_000) });
      await waitUntil(
        () =>
          startedClips.length === 1 &&
          srv.wsEvents.some(
            (ev) => ev.event === 'drive.speech.audio.end' && ev.id === startedClips[0]!.clipId,
          ),
      );
      srv.emitOnAir(startedClips[0]!.ws, startedClips[0]!.clipId, { latency_s: 0.1 });
      await waitUntil(
        () =>
          (avatar.audioOutput as unknown as { activeClip: { onAirAtMs: number | null } | null })
            .activeClip?.onAirAtMs !== null,
      );
      await vi.advanceTimersByTimeAsync(1_000);

      // Server finishes clip 1 with interrupted=true
      startedClips[0]!.ws.send(
        JSON.stringify({ event: 'command.done', id: startedClips[0]!.clipId, interrupted: true }),
      );

      await finishUnderFakeTimers(reply1.waitForPlayout());
      expect(reply1.interrupted).toBe(true);
      expect(history.get('reply 1')).toBe(true);
      expect(finishedEvents).toHaveLength(1);
      expect(finishedEvents[0]!.interrupted).toBe(true);
      expect(finishedEvents[0]!.playbackPosition).toBeGreaterThanOrEqual(0.95);
      expect(finishedEvents[0]!.playbackPosition).toBeLessThanOrEqual(1.1);

      // Subsequent reply completes normally on avatar (no spurious intervene.interrupt sent)
      const reply2 = session.say('reply 2', { audio: makeStream(960) });
      await waitUntil(
        () =>
          startedClips.length === 2 &&
          srv.wsEvents.some(
            (ev) => ev.event === 'drive.speech.audio.end' && ev.id === startedClips[1]!.clipId,
          ),
      );
      startedClips[1]!.ws.send(
        JSON.stringify({ event: 'command.done', id: startedClips[1]!.clipId }),
      );
      await finishUnderFakeTimers(reply2.waitForPlayout());
      expect(reply2.interrupted).toBe(false);
      expect(history.get('reply 2')).toBe(false);
      expect(srv.wsEvents.some((ev) => ev.event === 'intervene.interrupt')).toBe(false);
    } finally {
      await avatar.aclose();
      await finishUnderFakeTimers(session.close());
      vi.useRealTimers();
    }
  });

  it('truncates synchronized transcript and marks chat history interrupted on wrapped mid-reply avatar loss', async () => {
    const { room } = createRealSessionRoom('mid-reply-wrapped-sync');
    const startedClips: Array<{ ws: WebSocket; clipId: string }> = [];
    const srv = await startMockIcosiaServer({
      holdSpeechDone: true,
      onAudioStart: (ws, clipId) => startedClips.push({ ws, clipId }),
      onSessionReadySent: () => {
        if (!room.remoteParticipants.has('ico-avatar')) {
          emitAvatarJoinAndVideo(room);
        }
      },
    });
    servers.push(srv);

    const capturedBySource: AudioFrame[] = [];
    vi.spyOn(AudioSource.prototype, 'captureFrame').mockImplementation(async (frame) => {
      capturedBySource.push(frame);
    });
    vi.spyOn(AudioSource.prototype, 'waitForPlayout').mockResolvedValue(undefined);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const historyItems: Array<{ text: string; interrupted: boolean }> = [];
    session.on(voice.AgentSessionEventTypes.ConversationItemAdded, (ev) => {
      if (ev.item.type === 'message') {
        historyItems.push({ text: ev.item.textContent ?? '', interrupted: ev.item.interrupted });
      }
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_wrapped_sync',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    const makeStream = (samples: number) =>
      new ReadableStream<AudioFrame>({
        start(c) {
          c.enqueue(new AudioFrame(new Int16Array(samples).fill(7), 24_000, 1, samples));
          c.close();
        },
      });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
        outputOptions: { audioEnabled: true, transcriptionEnabled: true, syncTranscription: true },
      });

      const finishedEvents: voice.PlaybackFinishedEvent[] = [];
      session.output.audio!.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) =>
        finishedEvents.push(ev),
      );

      const fullText = 'one two three four five six seven eight nine ten eleven twelve';
      const reply2 = session.say(fullText, {
        audio: makeStream(72_000),
        allowInterruptions: false,
      });
      await waitUntil(
        () =>
          startedClips.length === 1 &&
          srv.wsEvents.some(
            (ev) => ev.event === 'drive.speech.audio.end' && ev.id === startedClips[0]!.clipId,
          ),
      );
      srv.emitOnAir(startedClips[0]!.ws, startedClips[0]!.clipId, { latency_s: 0.1 });
      await waitUntil(
        () =>
          (avatar.audioOutput as unknown as { activeClip: { onAirAtMs: number | null } | null })
            .activeClip?.onAirAtMs !== null,
      );
      // Let TranscriptionSynchronizer pace through the first ~1 s of the 3 s reply
      await new Promise((r) => setTimeout(r, 900));

      const avatarP = room.remoteParticipants.get('ico-avatar')!;
      room.remoteParticipants.delete('ico-avatar');
      room.emit(RoomEvent.ParticipantDisconnected, avatarP);

      await reply2.waitForPlayout();
      expect(reply2.interrupted).toBe(true);
      expect(finishedEvents).toHaveLength(1);
      expect(finishedEvents[0]!.interrupted).toBe(true);
      expect(finishedEvents[0]!.playbackPosition).toBeGreaterThan(0.5);
      expect(finishedEvents[0]!.playbackPosition).toBeLessThan(2.0);
      expect(historyItems).toHaveLength(1);
      expect(historyItems[0]!.interrupted).toBe(true);
      expect(historyItems[0]!.text.length).toBeGreaterThan(0);
      expect(historyItems[0]!.text.length).toBeLessThan(fullText.length);
      expect(fullText.startsWith(historyItems[0]!.text)).toBe(true);

      // Next reply completes normally on room audio
      const reply3 = session.say('reply 3', { audio: makeStream(960) });
      await reply3.waitForPlayout();
      expect(reply3.interrupted).toBe(false);
      expect(historyItems[1]).toEqual({ text: 'reply 3', interrupted: false });
      expect(capturedBySource.length).toBeGreaterThan(0);
    } finally {
      await avatar.aclose();
      await session.close();
    }
  });

  it('continues subsequent FlushSentinel segments of the same reply on the reconnected avatar after segment 1 drains during temporary reconnect', async () => {
    const { room } = createRealSessionRoom('flush-sentinel-reconnect-avatar-room');
    const startedClips: Array<{ ws: WebSocket; clipId: string }> = [];
    let holdReconnect = true;
    const heldReady: Array<() => void> = [];
    let reconnectStarted = false;
    const srv = await startMockIcosiaServer({
      holdSpeechDone: true,
      onAudioStart: (ws, clipId) => startedClips.push({ ws, clipId }),
      onSessionReadySent: () => {
        if (!room.remoteParticipants.has('ico-avatar')) {
          emitAvatarJoinAndVideo(room);
        }
      },
      onSessionStart: (attempt, ws) => {
        if (attempt === 1 || !holdReconnect) return 'ready';
        reconnectStarted = true;
        heldReady.push(() => {
          if (ws.readyState === ws.OPEN) {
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
          }
        });
        return 'hold';
      },
    });
    servers.push(srv);

    const seg1Audio = createControllableAudioStream();
    let seg2TtsCalls = 0;

    class DummyLLM extends llm.LLM {
      override label(): string {
        return 'dummy-llm';
      }
      override chat(): llm.LLMStream {
        throw new Error('not used when llmNode is overridden');
      }
    }

    class TwoSegmentAgent extends voice.Agent {
      constructor() {
        super({ instructions: 'test', llm: new DummyLLM() });
      }
      override async llmNode(): Promise<ReadableStream<string | FlushSentinel>> {
        return new ReadableStream<string | FlushSentinel>({
          start(controller) {
            controller.enqueue('segment one ');
            controller.enqueue(FlushSentinel);
            controller.enqueue('segment two');
            controller.close();
          },
        });
      }
      override async ttsNode(
        text: ReadableStream<string> | AsyncIterable<string>,
      ): Promise<ReadableStream<AudioFrame>> {
        let collected = '';
        for await (const chunk of text) {
          collected += chunk;
        }
        if (collected.includes('one')) {
          return seg1Audio.stream;
        }
        seg2TtsCalls++;
        return new ReadableStream<AudioFrame>({
          start(controller) {
            controller.enqueue(new AudioFrame(new Int16Array(960).fill(33), 24_000, 1, 960));
            controller.close();
          },
        });
      }
    }

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const historyItems: Array<{ text: string; interrupted: boolean }> = [];
    session.on(voice.AgentSessionEventTypes.ConversationItemAdded, (ev) => {
      if (ev.item.type === 'message') {
        historyItems.push({ text: ev.item.textContent ?? '', interrupted: ev.item.interrupted });
      }
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_flush_sentinel_reconn',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
      (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;

      await session.start({
        agent: new TwoSegmentAgent(),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      const finishedEvents: voice.PlaybackFinishedEvent[] = [];
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) =>
        finishedEvents.push(ev),
      );

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

      // Start multi-segment reply: segment 1 sends 3.0s audio and goes on_air
      const handle = session.generateReply();
      seg1Audio.push(new AudioFrame(new Int16Array(72_000).fill(5), 24_000, 1, 72_000));
      await waitUntil(() => srv.audioBytesTotal === 144_000 && startedClips.length === 1);
      srv.emitOnAir(startedClips[0]!.ws, startedClips[0]!.clipId, { latency_s: 0 });
      await waitUntil(
        () =>
          (avatar.audioOutput as unknown as { activeClip: { onAirAtMs: number | null } | null })
            .activeClip?.onAirAtMs !== null,
      );

      // Control WS drops BEFORE segment 1 TTS ends; avatar stays in room
      srv.wsSockets[0]!.close(1011, 'temp drop');
      await waitUntil(() => ctrl.isReconnecting);
      await vi.advanceTimersByTimeAsync(10);
      await waitUntil(() => reconnectStarted);

      // Segment 1 TTS finishes -> flush() enters tail drain wait (3.0 + 0.5 + 3.0 = 6.5s)
      seg1Audio.end();
      await waitUntil(
        () =>
          (avatar.audioOutput as unknown as { tailDrainWaiter: unknown }).tailDrainWaiter !== null,
      );

      // Control WS reconnects while segment 1 is still draining
      holdReconnect = false;
      heldReady.forEach((fn) => fn());
      await waitUntil(() => ctrl.isConnected);

      // Drain timer expires -> segment 1 completes as NOT interrupted with full 3.0s duration
      await vi.advanceTimersByTimeAsync(6_600);
      await waitUntil(() => finishedEvents.length >= 1);
      expect(finishedEvents[0]!.interrupted).toBe(false);
      expect(finishedEvents[0]!.playbackPosition).toBeCloseTo(3.0, 2);
      expect(handle.interrupted).toBe(false);

      // Segment 2 MUST continue on the reconnected avatar (ws2)!
      await waitUntil(() => startedClips.length === 2);
      expect(seg2TtsCalls).toBe(1);
      const seg2Clip = startedClips[1]!;
      expect(seg2Clip.ws).toBe(srv.wsSockets[1]);
      await waitUntil(() =>
        srv.wsEvents.some(
          (ev) => ev.event === 'drive.speech.audio.end' && ev.id === seg2Clip.clipId,
        ),
      );
      srv.emitOnAir(seg2Clip.ws, seg2Clip.clipId, { latency_s: 0 });
      srv.emitDone(seg2Clip.ws, seg2Clip.clipId);

      await finishUnderFakeTimers(handle.waitForPlayout());
      expect(handle.interrupted).toBe(false);
      expect(finishedEvents).toHaveLength(2);
      expect(finishedEvents[1]!.interrupted).toBe(false);
      expect(historyItems).toHaveLength(1);
      expect(historyItems[0]!.interrupted).toBe(false);
      expect(historyItems[0]!.text).toContain('segment one');
      expect(historyItems[0]!.text).toContain('segment two');
    } finally {
      await avatar.aclose();
      await finishUnderFakeTimers(session.close());
      vi.useRealTimers();
    }
  });

  it.each(['avatar-first', 'session-first'] as const)(
    'continues subsequent FlushSentinel segments of the same reply on room audio after segment 1 drains during permanent reconnect exhaustion (%s)',
    async (order) => {
      const { room } = createRealSessionRoom(`flush-sentinel-perm-fallback-${order}`);
      room.remoteParticipants.set('user-1', {
        identity: 'user-1',
        info: { kind: 0 },
        attributes: {},
      } as unknown as RemoteParticipant);
      const startedClips: Array<{ ws: WebSocket; clipId: string }> = [];
      const srv = await startMockIcosiaServer({
        holdSpeechDone: true,
        onAudioStart: (ws, clipId) => startedClips.push({ ws, clipId }),
        onSessionReadySent: () => {
          if (!room.remoteParticipants.has('ico-avatar')) {
            emitAvatarJoinAndVideo(room);
          }
        },
      });
      servers.push(srv);

      const capturedBySource: AudioFrame[] = [];
      vi.spyOn(AudioSource.prototype, 'captureFrame').mockImplementation(async (frame) => {
        capturedBySource.push(frame);
      });
      vi.spyOn(AudioSource.prototype, 'waitForPlayout').mockResolvedValue(undefined);

      const seg1Audio = createControllableAudioStream();
      const seg2Frame = new AudioFrame(new Int16Array(960).fill(44), 24_000, 1, 960);
      let seg2TtsCalls = 0;

      class DummyLLM extends llm.LLM {
        override label(): string {
          return 'dummy-llm';
        }
        override chat(): llm.LLMStream {
          throw new Error('not used when llmNode is overridden');
        }
      }

      class TwoSegmentAgent extends voice.Agent {
        constructor() {
          super({ instructions: 'test', llm: new DummyLLM() });
        }
        override async llmNode(): Promise<ReadableStream<string | FlushSentinel>> {
          return new ReadableStream<string | FlushSentinel>({
            start(controller) {
              controller.enqueue('segment one ');
              controller.enqueue(FlushSentinel);
              controller.enqueue('segment two');
              controller.close();
            },
          });
        }
        override async ttsNode(
          text: ReadableStream<string> | AsyncIterable<string>,
        ): Promise<ReadableStream<AudioFrame>> {
          let collected = '';
          for await (const chunk of text) {
            collected += chunk;
          }
          if (collected.includes('one')) {
            return seg1Audio.stream;
          }
          seg2TtsCalls++;
          return new ReadableStream<AudioFrame>({
            start(controller) {
              controller.enqueue(seg2Frame);
              controller.close();
            },
          });
        }
      }

      const session = new voice.AgentSession({
        vad: null,
        turnHandling: { turnDetection: null },
      });
      const avatar = new AvatarSession({
        avatarId: 'av_ready_1',
        apiKey: `ico_test_flush_sentinel_perm_${order}`,
        baseUrl: srv.baseUrl,
        keepaliveIntervalMs: 0,
      });

      try {
        if (order === 'avatar-first') {
          await avatar.start(session, room, {
            livekitUrl: 'wss://lk.example.com',
            livekitApiKey: 'devkey',
            livekitApiSecret: 'devsecret_123456789012345678901234567890',
          });
          await session.start({
            agent: new TwoSegmentAgent(),
            room,
            inputOptions: { audioEnabled: false, textEnabled: false },
          });
        } else {
          await session.start({
            agent: new TwoSegmentAgent(),
            room,
            inputOptions: { audioEnabled: false, textEnabled: false },
          });
          await avatar.start(session, room, {
            livekitUrl: 'wss://lk.example.com',
            livekitApiKey: 'devkey',
            livekitApiSecret: 'devsecret_123456789012345678901234567890',
          });
        }

        const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
        (ctrl as unknown as { maxReconnectAttempts: number }).maxReconnectAttempts = 1;
        (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;

        const audioOutput = avatar.audioOutput!;
        const finishedEvents: voice.PlaybackFinishedEvent[] = [];
        audioOutput.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) => finishedEvents.push(ev));

        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

        const handle = session.generateReply();
        seg1Audio.push(new AudioFrame(new Int16Array(72_000).fill(5), 24_000, 1, 72_000));
        await waitUntil(() => srv.audioBytesTotal === 144_000 && startedClips.length === 1);
        srv.emitOnAir(startedClips[0]!.ws, startedClips[0]!.clipId, { latency_s: 0 });
        await waitUntil(
          () =>
            (audioOutput as unknown as { activeClip: { onAirAtMs: number | null } | null })
              .activeClip?.onAirAtMs !== null,
        );

        // Control WS drops and reconnect exhausts -> enters permanent disconnect drain while avatar is in room
        srv.rejectWsHandshake = true;
        srv.wsSockets[0]!.close(1011, 'perm drop');
        await waitUntil(() => ctrl.isReconnecting);
        await vi.advanceTimersByTimeAsync(20);
        await waitUntil(
          () => (audioOutput as unknown as { permanentDrainActive: boolean }).permanentDrainActive,
        );

        // Segment 1 TTS ends during permanent drain -> waits for buffered playout
        seg1Audio.end();
        await waitUntil(
          () => (audioOutput as unknown as { tailDrainWaiter: unknown }).tailDrainWaiter !== null,
        );

        // Drain timer expires -> segment 1 completes NOT interrupted, session switches to room audio,
        // and segment 2 of the SAME reply plays on room audio!
        await vi.advanceTimersByTimeAsync(6_600);
        await finishUnderFakeTimers(handle.waitForPlayout());

        expect(finishedEvents[0]!.interrupted).toBe(false);
        expect(finishedEvents[0]!.playbackPosition).toBeCloseTo(3.0, 2);
        expect(seg2TtsCalls).toBe(1);
        expect(capturedBySource).toContain(seg2Frame);
        expect(handle.interrupted).toBe(false);
        await waitUntil(() => srv.deletedSessions.length === 1);
        expect(srv.deletedSessions).toEqual(['ses_live_1']);
        if (order === 'session-first') {
          expect(session.output.audio).not.toBe(audioOutput);
        }
      } finally {
        await avatar.aclose();
        await finishUnderFakeTimers(session.close());
        vi.useRealTimers();
      }
    },
  );

  it('does not interrupt the speech handle when clearBuffer is called directly on IcosiaAudioOutput', async () => {
    const { room } = createRealSessionRoom('clear-buffer-no-speech-interrupt');
    const startedClips: Array<{ ws: WebSocket; clipId: string }> = [];
    const srv = await startMockIcosiaServer({
      holdSpeechDone: true,
      onAudioStart: (ws, clipId) => startedClips.push({ ws, clipId }),
      onSessionReadySent: () => {
        if (!room.remoteParticipants.has('ico-avatar')) {
          emitAvatarJoinAndVideo(room);
        }
      },
    });
    servers.push(srv);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_clear_no_interrupt',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
        outputOptions: { audioEnabled: false },
      });

      const audio1 = createControllableAudioStream();
      const handle1 = session.say('clear buffer direct', { audio: audio1.stream });
      audio1.push(new AudioFrame(new Int16Array(480).fill(5), 24_000, 1, 480));
      await waitUntil(() => startedClips.length === 1);

      // Direct clearBuffer() must complete the clip without force-interrupting the SpeechHandle
      avatar.audioOutput!.clearBuffer();
      expect(handle1.interrupted).toBe(false);

      audio1.end();
      await handle1.waitForPlayout();
      expect(handle1.interrupted).toBe(false);
    } finally {
      await avatar.aclose();
      await session.close();
    }
  });

  it('freezes reported playbackPosition at the moment the avatar leaves even if forwarding cancellation finishes much later', async () => {
    const { room } = createRealSessionRoom('freeze-position-on-leave-room');
    const startedClips: Array<{ ws: WebSocket; clipId: string }> = [];
    const srv = await startMockIcosiaServer({
      holdSpeechDone: true,
      onAudioStart: (ws, clipId) => startedClips.push({ ws, clipId }),
      onSessionReadySent: () => {
        if (!room.remoteParticipants.has('ico-avatar')) {
          emitAvatarJoinAndVideo(room);
        }
      },
    });
    servers.push(srv);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_freeze_pos',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    let releaseCancel!: () => void;
    const cancelGate = new Promise<void>((r) => {
      releaseCancel = r;
    });
    let cancelStartedResolve!: () => void;
    const cancelStarted = new Promise<void>((r) => {
      cancelStartedResolve = r;
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      const finishedEvents: voice.PlaybackFinishedEvent[] = [];
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) =>
        finishedEvents.push(ev),
      );

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

      let pushed = false;
      const slowCancelStream = new ReadableStream<AudioFrame>({
        pull(controller) {
          if (!pushed) {
            pushed = true;
            controller.enqueue(new AudioFrame(new Int16Array(72_000).fill(7), 24_000, 1, 72_000));
          }
        },
        async cancel() {
          cancelStartedResolve();
          await cancelGate;
        },
      });

      const handle1 = session.say('three second frozen position', {
        audio: slowCancelStream,
        allowInterruptions: false,
      });
      await waitUntil(() => srv.audioBytesTotal === 144_000 && startedClips.length === 1);
      srv.emitOnAir(startedClips[0]!.ws, startedClips[0]!.clipId, { latency_s: 0 });
      await waitUntil(
        () =>
          (avatar.audioOutput as unknown as { activeClip: { onAirAtMs: number | null } | null })
            .activeClip?.onAirAtMs !== null,
      );

      // Advance 1.0s into the 3.0s reply, then avatar leaves
      await vi.advanceTimersByTimeAsync(1_000);
      const avatarP = room.remoteParticipants.get('ico-avatar')!;
      room.remoteParticipants.delete('ico-avatar');
      room.emit(RoomEvent.ParticipantDisconnected, avatarP);

      // Wait until cancellation is blocked in slow stream cancel(), then advance clock 5.0s!
      await cancelStarted;
      await vi.advanceTimersByTimeAsync(5_000);
      releaseCancel();

      await finishUnderFakeTimers(handle1.waitForPlayout());
      expect(handle1.interrupted).toBe(true);
      expect(finishedEvents).toHaveLength(1);
      expect(finishedEvents[0]!.interrupted).toBe(true);
      // Position must stay frozen at ~1.0s (when avatar left), NOT recomputed to 3.0s after the 5s delay
      expect(finishedEvents[0]!.playbackPosition).toBeGreaterThanOrEqual(0.95);
      expect(finishedEvents[0]!.playbackPosition).toBeLessThanOrEqual(1.1);
    } finally {
      releaseCancel();
      await avatar.aclose();
      await finishUnderFakeTimers(session.close());
      vi.useRealTimers();
    }
  });

  it.each(['avatar-first', 'session-first'] as const)(
    'plays a separately queued session.say() reply on room audio after a draining avatar clip finishes on permanent reconnect exhaustion (%s)',
    async (order) => {
      const { room } = createRealSessionRoom(`queued-reply-perm-drain-${order}`);
      room.remoteParticipants.set('user-1', {
        identity: 'user-1',
        info: { kind: 0 },
        attributes: {},
      } as unknown as RemoteParticipant);
      const startedClips: Array<{ ws: WebSocket; clipId: string }> = [];
      const srv = await startMockIcosiaServer({
        holdSpeechDone: true,
        onAudioStart: (ws, clipId) => startedClips.push({ ws, clipId }),
        onSessionReadySent: () => {
          if (!room.remoteParticipants.has('ico-avatar')) {
            emitAvatarJoinAndVideo(room);
          }
        },
      });
      servers.push(srv);

      const capturedBySource: AudioFrame[] = [];
      vi.spyOn(AudioSource.prototype, 'captureFrame').mockImplementation(async (frame) => {
        capturedBySource.push(frame);
      });
      vi.spyOn(AudioSource.prototype, 'waitForPlayout').mockResolvedValue(undefined);

      const session = new voice.AgentSession({
        vad: null,
        turnHandling: { turnDetection: null },
      });
      const historyItems: Array<{ text: string; interrupted: boolean }> = [];
      session.on(voice.AgentSessionEventTypes.ConversationItemAdded, (ev) => {
        if (ev.item.type === 'message') {
          historyItems.push({ text: ev.item.textContent ?? '', interrupted: ev.item.interrupted });
        }
      });
      const avatar = new AvatarSession({
        avatarId: 'av_ready_1',
        apiKey: `ico_test_queued_perm_drain_${order}`,
        baseUrl: srv.baseUrl,
        keepaliveIntervalMs: 0,
      });

      try {
        if (order === 'avatar-first') {
          await avatar.start(session, room, {
            livekitUrl: 'wss://lk.example.com',
            livekitApiKey: 'devkey',
            livekitApiSecret: 'devsecret_123456789012345678901234567890',
          });
          await session.start({
            agent: new voice.Agent({ instructions: 'test' }),
            room,
            inputOptions: { audioEnabled: false, textEnabled: false },
          });
        } else {
          await session.start({
            agent: new voice.Agent({ instructions: 'test' }),
            room,
            inputOptions: { audioEnabled: false, textEnabled: false },
          });
          await avatar.start(session, room, {
            livekitUrl: 'wss://lk.example.com',
            livekitApiKey: 'devkey',
            livekitApiSecret: 'devsecret_123456789012345678901234567890',
          });
        }

        const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
        (ctrl as unknown as { maxReconnectAttempts: number }).maxReconnectAttempts = 1;
        (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;

        const audioOutput = avatar.audioOutput!;
        const finishedEvents: voice.PlaybackFinishedEvent[] = [];
        audioOutput.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) => finishedEvents.push(ev));

        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

        // Reply 1: 2.0s flushed clip on avatar, on_air received
        const audio1 = createControllableAudioStream();
        const handle1 = session.say('draining reply one', { audio: audio1.stream });
        audio1.push(new AudioFrame(new Int16Array(48_000).fill(5), 24_000, 1, 48_000));
        audio1.end();
        await waitUntil(
          () =>
            startedClips.length === 1 &&
            srv.wsEvents.some(
              (ev) => ev.event === 'drive.speech.audio.end' && ev.id === startedClips[0]!.clipId,
            ),
        );
        srv.emitOnAir(startedClips[0]!.ws, startedClips[0]!.clipId, { latency_s: 0 });
        await waitUntil(
          () =>
            (audioOutput as unknown as { activeClip: { onAirAtMs: number | null } | null })
              .activeClip?.onAirAtMs !== null,
        );

        // Drop WS and exhaust reconnects -> enters permanent disconnect drain
        srv.rejectWsHandshake = true;
        srv.wsSockets[0]!.close(1011, 'perm drop');
        await waitUntil(() => ctrl.isReconnecting);
        await vi.advanceTimersByTimeAsync(20);
        await waitUntil(
          () => (audioOutput as unknown as { permanentDrainActive: boolean }).permanentDrainActive,
        );

        // Queue a SECOND separate session.say() BEFORE reply 1 finishes draining!
        // Its ttsTaskImpl captures IcosiaAudioOutput before waiting for authorization.
        const audio2 = createControllableAudioStream();
        const handle2 = session.say('queued reply two', { audio: audio2.stream });
        const frame2 = new AudioFrame(new Int16Array(960).fill(42), 24_000, 1, 960);
        audio2.push(frame2);
        audio2.end();

        // Drain expires (> 2.5s) -> reply 1 completes cleanly, reply 2 MUST play on room audio!
        await vi.advanceTimersByTimeAsync(2_600);
        await finishUnderFakeTimers(handle1.waitForPlayout());
        await finishUnderFakeTimers(handle2.waitForPlayout());

        expect(finishedEvents[0]!.interrupted).toBe(false);
        expect(finishedEvents[0]!.playbackPosition).toBeCloseTo(2.0, 2);
        expect(handle1.interrupted).toBe(false);
        expect(handle2.interrupted).toBe(false);
        expect(capturedBySource).toContain(frame2);
        expect(historyItems).toEqual([
          { text: 'draining reply one', interrupted: false },
          { text: 'queued reply two', interrupted: false },
        ]);

        // After queued reply 2 finishes, session-first swaps session.output.audio back to room output
        if (order === 'session-first') {
          expect(session.output.audio).not.toBe(audioOutput);
        }

        // Subsequent reply 3 also plays audibly on room audio
        const audio3 = createControllableAudioStream();
        const handle3 = session.say('reply three', { audio: audio3.stream });
        const frame3 = new AudioFrame(new Int16Array(960).fill(55), 24_000, 1, 960);
        audio3.push(frame3);
        audio3.end();
        await finishUnderFakeTimers(handle3.waitForPlayout());
        expect(capturedBySource).toContain(frame3);
        expect(handle3.interrupted).toBe(false);
      } finally {
        await avatar.aclose();
        await finishUnderFakeTimers(session.close());
        vi.useRealTimers();
      }
    },
  );

  it.each(['avatar-leaves', 'avatar-aclose'] as const)(
    'plays a queued reply on room audio when %s happens mid-reply in session-first mode',
    async (trigger) => {
      const { room } = createRealSessionRoom(`queued-reply-mid-loss-${trigger}`);
      room.remoteParticipants.set('user-1', {
        identity: 'user-1',
        info: { kind: 0 },
        attributes: {},
      } as unknown as RemoteParticipant);
      const startedClips: Array<{ ws: WebSocket; clipId: string }> = [];
      const srv = await startMockIcosiaServer({
        holdSpeechDone: true,
        onAudioStart: (ws, clipId) => startedClips.push({ ws, clipId }),
        onSessionReadySent: () => {
          if (!room.remoteParticipants.has('ico-avatar')) {
            emitAvatarJoinAndVideo(room);
          }
        },
      });
      servers.push(srv);

      const capturedBySource: AudioFrame[] = [];
      vi.spyOn(AudioSource.prototype, 'captureFrame').mockImplementation(async (frame) => {
        capturedBySource.push(frame);
      });
      vi.spyOn(AudioSource.prototype, 'waitForPlayout').mockResolvedValue(undefined);

      const session = new voice.AgentSession({
        vad: null,
        turnHandling: { turnDetection: null },
      });
      const avatar = new AvatarSession({
        avatarId: 'av_ready_1',
        apiKey: `ico_test_queued_mid_loss_${trigger}`,
        baseUrl: srv.baseUrl,
        keepaliveIntervalMs: 0,
      });

      try {
        await session.start({
          agent: new voice.Agent({ instructions: 'test' }),
          room,
          inputOptions: { audioEnabled: false, textEnabled: false },
        });
        await avatar.start(session, room, {
          livekitUrl: 'wss://lk.example.com',
          livekitApiKey: 'devkey',
          livekitApiSecret: 'devsecret_123456789012345678901234567890',
        });

        const audioOutput = avatar.audioOutput!;
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

        // Reply 1: 3.0s audio on avatar
        const audio1 = createControllableAudioStream();
        const handle1 = session.say('interrupted reply one', {
          audio: audio1.stream,
          allowInterruptions: false,
        });
        audio1.push(new AudioFrame(new Int16Array(72_000).fill(5), 24_000, 1, 72_000));
        audio1.end();
        await waitUntil(
          () =>
            startedClips.length === 1 &&
            srv.wsEvents.some(
              (ev) => ev.event === 'drive.speech.audio.end' && ev.id === startedClips[0]!.clipId,
            ),
        );
        srv.emitOnAir(startedClips[0]!.ws, startedClips[0]!.clipId, { latency_s: 0 });
        await waitUntil(
          () =>
            (audioOutput as unknown as { activeClip: { onAirAtMs: number | null } | null })
              .activeClip?.onAirAtMs !== null,
        );

        // Queue reply 2 while reply 1 is still active on avatar
        const audio2 = createControllableAudioStream();
        const handle2 = session.say('queued reply after loss', { audio: audio2.stream });
        const frame2 = new AudioFrame(new Int16Array(960).fill(66), 24_000, 1, 960);
        audio2.push(frame2);
        audio2.end();

        await vi.advanceTimersByTimeAsync(1_000);

        if (trigger === 'avatar-leaves') {
          const avatarP = room.remoteParticipants.get('ico-avatar')!;
          room.remoteParticipants.delete('ico-avatar');
          room.emit(RoomEvent.ParticipantDisconnected, avatarP);
        } else {
          await finishUnderFakeTimers(avatar.aclose());
        }

        await finishUnderFakeTimers(handle1.waitForPlayout());
        await finishUnderFakeTimers(handle2.waitForPlayout());

        expect(handle1.interrupted).toBe(true);
        expect(handle2.interrupted).toBe(false);
        expect(capturedBySource).toContain(frame2);
        expect(session.output.audio).not.toBe(audioOutput);
      } finally {
        await avatar.aclose();
        await finishUnderFakeTimers(session.close());
        vi.useRealTimers();
      }
    },
  );

  it('interrupts the speech handle and does not save an unheard reply as delivered when a connected avatar times out without on_air or done', async () => {
    const { room } = createRealSessionRoom('connected-timeout-no-onair-room');
    const startedClips: Array<{ ws: WebSocket; clipId: string }> = [];
    const srv = await startMockIcosiaServer({
      holdSpeechDone: true,
      onAudioStart: (ws, clipId) => startedClips.push({ ws, clipId }),
      onSessionReadySent: () => {
        if (!room.remoteParticipants.has('ico-avatar')) {
          emitAvatarJoinAndVideo(room);
        }
      },
    });
    servers.push(srv);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const historyItems: Array<{ text: string; interrupted: boolean }> = [];
    session.on(voice.AgentSessionEventTypes.ConversationItemAdded, (ev) => {
      if (ev.item.type === 'message') {
        historyItems.push({ text: ev.item.textContent ?? '', interrupted: ev.item.interrupted });
      }
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_connected_timeout',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      const finishedEvents: voice.PlaybackFinishedEvent[] = [];
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) =>
        finishedEvents.push(ev),
      );

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

      // Connected server accepts audio.start/PCM/audio.end but NEVER sends on_air or done
      const audio1 = createControllableAudioStream();
      const handle1 = session.say('Your reservation is confirmed', {
        audio: audio1.stream,
        allowInterruptions: false,
      });
      audio1.push(new AudioFrame(new Int16Array(24_000).fill(5), 24_000, 1, 24_000));
      audio1.end();
      await waitUntil(
        () =>
          startedClips.length === 1 &&
          srv.wsEvents.some(
            (ev) => ev.event === 'drive.speech.audio.end' && ev.id === startedClips[0]!.clipId,
          ),
      );

      // Advance past default on_air (5s) + clip duration (1s) + margin (0.5s) + headroom (30s)
      await vi.advanceTimersByTimeAsync(37_000);
      await finishUnderFakeTimers(handle1.waitForPlayout());

      expect(finishedEvents).toHaveLength(1);
      expect(finishedEvents[0]!.interrupted).toBe(true);
      expect(finishedEvents[0]!.playbackPosition).toBe(0);
      expect(handle1.interrupted).toBe(true);
      // Unheard confirmation must NOT enter chat history as delivered
      expect(historyItems).toHaveLength(0);

      // Next normal reply on the still-connected avatar works cleanly
      const audio2 = createControllableAudioStream();
      const handle2 = session.say('try again', { audio: audio2.stream });
      audio2.push(new AudioFrame(new Int16Array(960).fill(7), 24_000, 1, 960));
      audio2.end();
      await waitUntil(
        () =>
          startedClips.length === 2 &&
          srv.wsEvents.some(
            (ev) => ev.event === 'drive.speech.audio.end' && ev.id === startedClips[1]!.clipId,
          ),
      );
      srv.emitOnAir(startedClips[1]!.ws, startedClips[1]!.clipId, { latency_s: 0 });
      srv.emitDone(startedClips[1]!.ws, startedClips[1]!.clipId);
      await finishUnderFakeTimers(handle2.waitForPlayout());

      expect(handle2.interrupted).toBe(false);
      expect(historyItems).toEqual([{ text: 'try again', interrupted: false }]);
    } finally {
      await avatar.aclose();
      await finishUnderFakeTimers(session.close());
      vi.useRealTimers();
    }
  });

  it('drains buffered avatar playout until estimated end when control socket reconnects quickly before TTS ends without more frames', async () => {
    const { room } = createRealSessionRoom('fast-reconnect-before-flush-room');
    const startedClips: Array<{ ws: WebSocket; clipId: string }> = [];
    const srv = await startMockIcosiaServer({
      holdSpeechDone: true,
      onAudioStart: (ws, clipId) => startedClips.push({ ws, clipId }),
      onSessionReadySent: () => {
        if (!room.remoteParticipants.has('ico-avatar')) {
          emitAvatarJoinAndVideo(room);
        }
      },
    });
    servers.push(srv);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_fast_reconnect_flush',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
      (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;

      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      const finishedEvents: voice.PlaybackFinishedEvent[] = [];
      avatar.audioOutput!.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) =>
        finishedEvents.push(ev),
      );

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

      // Reply 1: 3.0s unflushed clip goes on_air at t=0 -> estimated end at t=6.5s (3.0 + 0.5 + 3.0)
      const audio1 = createControllableAudioStream();
      const handle1 = session.say('fast reconnect buffered reply', { audio: audio1.stream });
      audio1.push(new AudioFrame(new Int16Array(72_000).fill(5), 24_000, 1, 72_000));
      await waitUntil(() => srv.audioBytesTotal === 144_000 && startedClips.length === 1);
      srv.emitOnAir(startedClips[0]!.ws, startedClips[0]!.clipId, { latency_s: 0 });
      await waitUntil(
        () =>
          (avatar.audioOutput as unknown as { activeClip: { onAirAtMs: number | null } | null })
            .activeClip?.onAirAtMs !== null,
      );

      // Advance 0.5s, drop WS1, reconnect WS2 quickly before TTS ends
      await vi.advanceTimersByTimeAsync(500);
      srv.wsSockets[0]!.close(1011, 'brief drop');
      await waitUntil(() => ctrl.isReconnecting);
      await vi.advanceTimersByTimeAsync(20);
      await waitUntil(() => srv.wsSockets.length === 2 && ctrl.isConnected);
      expect(ctrl.isReconnecting).toBe(false);
      const ws2 = srv.wsSockets[1]!;

      // TTS ends at t≈0.52s with NO remaining frames -> MUST drain buffered playout, NOT finish early!
      audio1.end();
      await waitUntil(
        () =>
          (avatar.audioOutput as unknown as { tailDrainWaiter: unknown }).tailDrainWaiter !== null,
      );

      // Queue reply 2 -> must NOT cut off reply 1 while reply 1 is still draining
      const audio2 = createControllableAudioStream();
      const handle2 = session.say('reply two after drain', { audio: audio2.stream });
      audio2.push(new AudioFrame(new Int16Array(960).fill(9), 24_000, 1, 960));
      audio2.end();

      // At t=3.5s (< 6.5s): reply 1 MUST still be draining and ws2 must NOT have started reply 2!
      await vi.advanceTimersByTimeAsync(3_000);
      expect(finishedEvents).toHaveLength(0);
      expect(handle1.done()).toBe(false);
      expect(startedClips).toHaveLength(1);

      // At t=6.6s (> 6.5s): reply 1 completes cleanly (interrupted=false, 3.0s) and reply 2 runs on ws2
      await vi.advanceTimersByTimeAsync(3_100);
      await finishUnderFakeTimers(handle1.waitForPlayout());
      expect(finishedEvents).toHaveLength(1);
      expect(finishedEvents[0]!.interrupted).toBe(false);
      expect(finishedEvents[0]!.playbackPosition).toBeCloseTo(3.0, 2);
      expect(handle1.interrupted).toBe(false);

      // ws2 must NOT have received stale audio.end for clip 1; reply 2 opens cleanly on ws2
      await waitUntil(() => startedClips.length === 2);
      const clip2 = startedClips[1]!;
      expect(clip2.ws).toBe(ws2);
      expect(
        srv.wsTimelines
          .get(ws2)!
          .some(
            (e) =>
              e.kind === 'json' &&
              e.event.event === 'drive.speech.audio.end' &&
              e.event.id === startedClips[0]!.clipId,
          ),
      ).toBe(false);

      await waitUntil(() =>
        srv.wsEvents.some((ev) => ev.event === 'drive.speech.audio.end' && ev.id === clip2.clipId),
      );
      srv.emitOnAir(clip2.ws, clip2.clipId, { latency_s: 0 });
      srv.emitDone(clip2.ws, clip2.clipId);
      await finishUnderFakeTimers(handle2.waitForPlayout());
      expect(handle2.interrupted).toBe(false);
    } finally {
      await avatar.aclose();
      await finishUnderFakeTimers(session.close());
      vi.useRealTimers();
    }
  });

  it.each(['avatar-first', 'session-first'] as const)(
    'marks queued unheard replies as interrupted instead of delivered when avatar leaves and room audio is disabled (%s)',
    async (order) => {
      const { room } = createRealSessionRoom(`queued-no-room-audio-${order}`);
      const startedClips: Array<{ ws: WebSocket; clipId: string }> = [];
      const srv = await startMockIcosiaServer({
        holdSpeechDone: true,
        onAudioStart: (ws, clipId) => startedClips.push({ ws, clipId }),
        onSessionReadySent: () => {
          if (!room.remoteParticipants.has('ico-avatar')) {
            emitAvatarJoinAndVideo(room);
          }
        },
      });
      servers.push(srv);

      const session = new voice.AgentSession({
        vad: null,
        turnHandling: { turnDetection: null },
      });
      const historyItems: Array<{ text: string; interrupted: boolean }> = [];
      session.on(voice.AgentSessionEventTypes.ConversationItemAdded, (ev) => {
        if (ev.item.type === 'message') {
          historyItems.push({ text: ev.item.textContent ?? '', interrupted: ev.item.interrupted });
        }
      });
      const avatar = new AvatarSession({
        avatarId: 'av_ready_1',
        apiKey: `ico_test_queued_no_audio_${order}`,
        baseUrl: srv.baseUrl,
        keepaliveIntervalMs: 0,
      });

      try {
        if (order === 'avatar-first') {
          await avatar.start(session, room, {
            livekitUrl: 'wss://lk.example.com',
            livekitApiKey: 'devkey',
            livekitApiSecret: 'devsecret_123456789012345678901234567890',
          });
          await session.start({
            agent: new voice.Agent({ instructions: 'test' }),
            room,
            inputOptions: { audioEnabled: false, textEnabled: false },
            outputOptions: { audioEnabled: false },
          });
        } else {
          await session.start({
            agent: new voice.Agent({ instructions: 'test' }),
            room,
            inputOptions: { audioEnabled: false, textEnabled: false },
            outputOptions: { audioEnabled: false },
          });
          await avatar.start(session, room, {
            livekitUrl: 'wss://lk.example.com',
            livekitApiKey: 'devkey',
            livekitApiSecret: 'devsecret_123456789012345678901234567890',
          });
        }

        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

        const audio1 = createControllableAudioStream();
        const handle1 = session.say('reply one before leave', {
          audio: audio1.stream,
          allowInterruptions: false,
        });
        audio1.push(new AudioFrame(new Int16Array(72_000).fill(5), 24_000, 1, 72_000));
        audio1.end();
        await waitUntil(() => startedClips.length === 1);
        srv.emitOnAir(startedClips[0]!.ws, startedClips[0]!.clipId, { latency_s: 0 });
        await waitUntil(
          () =>
            (avatar.audioOutput as unknown as { activeClip: { onAirAtMs: number | null } | null })
              .activeClip?.onAirAtMs !== null,
        );

        // Queue reply 2 while audioEnabled is false
        const audio2 = createControllableAudioStream();
        const handle2 = session.say('unheard queued reply two', {
          audio: audio2.stream,
          allowInterruptions: false,
        });
        audio2.push(new AudioFrame(new Int16Array(960).fill(8), 24_000, 1, 960));
        audio2.end();

        await vi.advanceTimersByTimeAsync(1_000);
        const avatarP = room.remoteParticipants.get('ico-avatar')!;
        room.remoteParticipants.delete('ico-avatar');
        room.emit(RoomEvent.ParticipantDisconnected, avatarP);

        await finishUnderFakeTimers(handle1.waitForPlayout());
        await finishUnderFakeTimers(handle2.waitForPlayout());

        expect(handle1.interrupted).toBe(true);
        // Queued reply 2 had NO audible output -> MUST be marked interrupted, NOT delivered in history!
        expect(handle2.interrupted).toBe(true);
        expect(historyItems.some((item) => item.text.includes('unheard queued reply two'))).toBe(
          false,
        );
      } finally {
        await avatar.aclose();
        await finishUnderFakeTimers(session.close());
        vi.useRealTimers();
      }
    },
  );

  it('marks speech interrupted instead of delivered when room audio is disabled and a mid-reconnect frame throws', async () => {
    let releaseSecondReady!: () => void;
    const secondReadyGate = new Promise<void>((r) => {
      releaseSecondReady = r;
    });
    let secondStartResolve!: () => void;
    const secondStartPromise = new Promise<void>((r) => {
      secondStartResolve = r;
    });

    const srv = await startMockIcosiaServer({
      onSessionStart: (attempt, ws) => {
        if (attempt === 1) return 'ready';
        secondStartResolve();
        void secondReadyGate.then(() => {
          if (ws.readyState === ws.OPEN) {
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
          }
        });
        return 'hold';
      },
    });
    servers.push(srv);

    const { room } = createRealSessionRoom('capture-failed-no-room-audio-history');
    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const historyItems: Array<{ text: string; interrupted: boolean }> = [];
    session.on(voice.AgentSessionEventTypes.ConversationItemAdded, (ev) => {
      if (ev.item.type === 'message') {
        historyItems.push({ text: ev.item.textContent ?? '', interrupted: ev.item.interrupted });
      }
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_capture_failed_history',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      const ctrl = (avatar as unknown as { controller: IcosiaRealtimeController }).controller;
      (ctrl as unknown as { reconnectBaseDelayMs: number }).reconnectBaseDelayMs = 5;

      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
        outputOptions: { audioEnabled: false },
      });

      const audio1 = createControllableAudioStream();
      const handle1 = session.say('partial unheard utterance', {
        audio: audio1.stream,
        allowInterruptions: false,
      });
      audio1.push(new AudioFrame(new Int16Array(480).fill(5), 24_000, 1, 480));
      await waitUntil(() => srv.audioBytesTotal === 960);

      srv.wsSockets[0]!.close(1011, 'drop');
      await secondStartPromise;

      // Frame 2 arrives while unready with audioEnabled: false -> capture throws IcosiaError
      audio1.push(new AudioFrame(new Int16Array(480).fill(6), 24_000, 1, 480));
      audio1.end();
      await handle1.waitForPlayout();

      expect(handle1.interrupted).toBe(true);
      expect(historyItems.some((item) => !item.interrupted)).toBe(false);

      releaseSecondReady();
      await waitUntil(() => ctrl.isConnected);
    } finally {
      releaseSecondReady();
      await avatar.aclose();
      await session.close();
    }
  });

  it('sends intervene.interrupt before the next reply after a connected clip times out without done, and sends no interrupt after server command.done interrupted', async () => {
    const { room } = createRealSessionRoom('timeout-vs-server-done-interrupt-room');
    const startedClips: Array<{ ws: WebSocket; clipId: string }> = [];
    const srv = await startMockIcosiaServer({
      holdSpeechDone: true,
      onAudioStart: (ws, clipId) => startedClips.push({ ws, clipId }),
      onSessionReadySent: () => {
        if (!room.remoteParticipants.has('ico-avatar')) {
          emitAvatarJoinAndVideo(room);
        }
      },
    });
    servers.push(srv);

    const session = new voice.AgentSession({
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const avatar = new AvatarSession({
      avatarId: 'av_ready_1',
      apiKey: 'ico_test_timeout_interrupt_order',
      baseUrl: srv.baseUrl,
      keepaliveIntervalMs: 0,
    });

    try {
      await avatar.start(session, room, {
        livekitUrl: 'wss://lk.example.com',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'devsecret_123456789012345678901234567890',
      });
      await session.start({
        agent: new voice.Agent({ instructions: 'test' }),
        room,
        inputOptions: { audioEnabled: false, textEnabled: false },
      });

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

      // Part 1: Connected clip times out without on_air/done -> MUST send intervene.interrupt BEFORE reply 2's audio.start
      const audio1 = createControllableAudioStream();
      const handle1 = session.say('timed out clip', {
        audio: audio1.stream,
        allowInterruptions: false,
      });
      audio1.push(new AudioFrame(new Int16Array(24_000).fill(5), 24_000, 1, 24_000));
      audio1.end();
      await waitUntil(
        () =>
          startedClips.length === 1 &&
          srv.wsEvents.some(
            (ev) => ev.event === 'drive.speech.audio.end' && ev.id === startedClips[0]!.clipId,
          ),
      );

      await vi.advanceTimersByTimeAsync(37_000);
      await finishUnderFakeTimers(handle1.waitForPlayout());
      expect(handle1.interrupted).toBe(true);

      // Reply 2 starts on the same connected socket -> intervene.interrupt must already be sent BEFORE clip 2's audio.start
      const audio2 = createControllableAudioStream();
      const handle2 = session.say('after timeout', {
        audio: audio2.stream,
        allowInterruptions: false,
      });
      audio2.push(new AudioFrame(new Int16Array(24_000).fill(7), 24_000, 1, 24_000));
      audio2.end();
      await waitUntil(
        () =>
          startedClips.length === 2 &&
          srv.wsEvents.some(
            (ev) => ev.event === 'drive.speech.audio.end' && ev.id === startedClips[1]!.clipId,
          ),
      );

      const ws1Timeline = srv.wsTimelines.get(srv.wsSockets[0]!)!;
      const interruptIdx = ws1Timeline.findIndex(
        (e) => e.kind === 'json' && e.event.event === 'intervene.interrupt',
      );
      const clip2StartIdx = ws1Timeline.findIndex(
        (e) =>
          e.kind === 'json' &&
          e.event.event === 'drive.speech.audio.start' &&
          e.event.id === startedClips[1]!.clipId,
      );
      expect(interruptIdx).toBeGreaterThan(-1);
      expect(clip2StartIdx).toBeGreaterThan(interruptIdx);

      // Part 2: Server actively ends clip 2 with command.done interrupted -> MUST NOT send another intervene.interrupt
      const interruptCountBeforeServerAbort = ws1Timeline.filter(
        (e) => e.kind === 'json' && e.event.event === 'intervene.interrupt',
      ).length;
      expect(interruptCountBeforeServerAbort).toBe(1);

      srv.emitOnAir(startedClips[1]!.ws, startedClips[1]!.clipId, { latency_s: 0 });
      await vi.advanceTimersByTimeAsync(200);
      srv.emitDone(startedClips[1]!.ws, startedClips[1]!.clipId, {
        interrupted: true,
        code: 'interrupted',
      });
      await finishUnderFakeTimers(handle2.waitForPlayout());
      expect(handle2.interrupted).toBe(true);

      const interruptCountAfterServerAbort = ws1Timeline.filter(
        (e) => e.kind === 'json' && e.event.event === 'intervene.interrupt',
      ).length;
      expect(interruptCountAfterServerAbort).toBe(1);
    } finally {
      await avatar.aclose();
      await finishUnderFakeTimers(session.close());
      vi.useRealTimers();
    }
  });
});
