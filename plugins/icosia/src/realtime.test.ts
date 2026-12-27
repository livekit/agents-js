// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { IncomingMessage } from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type WebSocket, WebSocketServer } from 'ws';
import { IcosiaAPIClient } from './api.js';
import { IcosiaCommandError, IcosiaError } from './errors.js';
import { IcosiaRealtimeController } from './realtime.js';

interface TestServer {
  baseUrl: string;
  receivedEvents: Record<string, unknown>[];
  receivedAudioBytes: Buffer[];
  authHeaders: string[];
  protocols: string[];
  sockets: WebSocket[];
  closedSocketCount: () => number;
  socketAudioBytes: Map<WebSocket, number>;
  socketEvents: Map<WebSocket, Record<string, unknown>[]>;
  close: () => Promise<void>;
}

type SessionStartBehavior =
  | 'ready'
  | 'error'
  | 'command_rejected'
  | 'hang'
  | ((
      attempt: number,
      ws: WebSocket,
      ev: Record<string, unknown>,
    ) => 'ready' | 'error' | 'command_rejected' | 'hang');

async function startMockWsServer(
  options: {
    rejectHandshakeStatus?: number;
    busyOnceForEvent?: string;
    rejectEvent?: string;
    sessionStartBehavior?: SessionStartBehavior;
  } = {},
): Promise<TestServer> {
  const receivedEvents: Record<string, unknown>[] = [];
  const receivedAudioBytes: Buffer[] = [];
  const authHeaders: string[] = [];
  const protocols: string[] = [];
  const sockets: WebSocket[] = [];
  const socketAudioBytes = new Map<WebSocket, number>();
  const socketEvents = new Map<WebSocket, Record<string, unknown>[]>();
  let closedSocketCount = 0;
  let startCount = 0;
  let busyTriggered = false;

  const httpServer = createServer();
  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols: (prots) => (prots.has('icosia.v1') ? 'icosia.v1' : false),
  });

  httpServer.on('upgrade', (req: IncomingMessage, socket, head) => {
    authHeaders.push(String(req.headers.authorization ?? ''));
    protocols.push(String(req.headers['sec-websocket-protocol'] ?? ''));

    if (options.rejectHandshakeStatus) {
      socket.write(
        `HTTP/1.1 ${options.rejectHandshakeStatus} Unauthorized\r\nConnection: close\r\n\r\n`,
      );
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.push(ws);
      socketAudioBytes.set(ws, 0);
      socketEvents.set(ws, []);
      ws.on('close', () => {
        closedSocketCount++;
      });
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          const buf = Buffer.from(data as Buffer);
          receivedAudioBytes.push(buf);
          socketAudioBytes.set(ws, (socketAudioBytes.get(ws) ?? 0) + buf.byteLength);
          return;
        }
        const ev = JSON.parse(data.toString()) as Record<string, unknown>;
        receivedEvents.push(ev);
        socketEvents.get(ws)!.push(ev);
        const eventName = String(ev.event ?? '');
        const id = String(ev.id ?? '');

        if (eventName === 'session.start') {
          startCount++;
          const behavior =
            typeof options.sessionStartBehavior === 'function'
              ? options.sessionStartBehavior(startCount, ws, ev)
              : options.sessionStartBehavior ?? 'ready';
          if (behavior === 'error') {
            ws.send(
              JSON.stringify({
                event: 'error',
                id,
                code: 'session_ended',
                message: 'Session already ended',
              }),
            );
            return;
          }
          if (behavior === 'command_rejected') {
            ws.send(
              JSON.stringify({
                event: 'command.rejected',
                id,
                code: 'session_not_active',
                message: 'Session start rejected',
              }),
            );
            return;
          }
          if (behavior === 'hang') {
            return;
          }
          ws.send(
            JSON.stringify({
              event: 'session.ready',
              avatar: 'av_test',
              resolution: '720x1280',
              output: '720x1280',
              fps: 25,
              cut_insert: true,
            }),
          );
        } else if (eventName === 'drive.speech.audio.start') {
          ws.send(JSON.stringify({ event: 'command.accepted', id }));
        } else if (eventName === 'drive.speech.audio.end') {
          ws.send(JSON.stringify({ event: 'command.done', id }));
        } else if (eventName === 'session.end') {
          ws.close(1000, 'ended');
        } else if (options.rejectEvent && eventName === options.rejectEvent) {
          ws.send(
            JSON.stringify({
              event: 'command.rejected',
              id,
              code: 'invalid_preset',
              message: 'Unknown preset',
            }),
          );
        } else if (
          options.busyOnceForEvent &&
          eventName === options.busyOnceForEvent &&
          !busyTriggered
        ) {
          busyTriggered = true;
          ws.send(
            JSON.stringify({
              event: 'command.rejected',
              id,
              code: 'busy',
              message: 'Engine busy',
            }),
          );
        } else {
          ws.send(JSON.stringify({ event: 'command.accepted', id }));
          ws.send(JSON.stringify({ event: 'command.on_air', id }));
          ws.send(JSON.stringify({ event: 'command.done', id }));
        }
      });
    });
  });

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    receivedEvents,
    receivedAudioBytes,
    authHeaders,
    protocols,
    sockets,
    closedSocketCount: () => closedSocketCount,
    socketAudioBytes,
    socketEvents,
    close: async () => {
      for (const s of sockets) {
        try {
          s.terminate();
        } catch {
          // ignore
        }
      }
      wss.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

describe('IcosiaRealtimeController', () => {
  const servers: TestServer[] = [];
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

  afterEach(async () => {
    vi.useRealTimers();
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
  });

  it('negotiates icosia.v1, starts avatar, streams binary PCM audio, and closes cleanly', async () => {
    const srv = await startMockWsServer();
    servers.push(srv);

    const client = new IcosiaAPIClient({
      apiKey: 'ico_test_realtime_key',
      baseUrl: srv.baseUrl,
    });
    const ctrl = new IcosiaRealtimeController(client, 'ses_rt_1', {
      heartbeatIntervalMs: 0,
    });

    const ready = await ctrl.startAvatar({
      avatarId: 'av_test',
      outputs: [{ type: 'livekit', id: 'lk-room', url: 'wss://lk.test', token: 'jwt' }],
    });

    expect(ready.avatar).toBe('av_test');
    expect(ready.resolution).toEqual([720, 1280]);
    expect(ready.fps).toBe(25);
    expect(srv.protocols[0]).toBe('icosia.v1');
    expect(srv.authHeaders[0]).toBe('Bearer ico_test_realtime_key');

    const { clipId, donePromise } = await ctrl.openAudioClip({ when: 'now', waitForDone: true });
    await ctrl.sendAudioBytes(new Uint8Array([1, 2, 3, 4]));
    await expect(ctrl.sendAudioBytes(new Uint8Array([1, 2, 3]))).rejects.toThrow(RangeError);
    await ctrl.closeAudioClip(clipId);

    const receipt = await donePromise;
    expect(receipt.id).toBe(clipId);
    expect(receipt.done?.event).toBe('command.done');
    expect(Buffer.concat(srv.receivedAudioBytes)).toEqual(Buffer.from([1, 2, 3, 4]));

    await ctrl.aclose();
    expect(ctrl.isConnected).toBe(false);
    await vi.waitFor(() => {
      expect(srv.receivedEvents.some((e) => e.event === 'session.end')).toBe(true);
    });
  });

  it('retries busy commands and rejects invalid commands with IcosiaCommandError', async () => {
    const srv = await startMockWsServer({
      busyOnceForEvent: 'intervene.state',
      rejectEvent: 'intervene.perform',
    });
    servers.push(srv);

    const client = new IcosiaAPIClient({
      apiKey: 'ico_test_retry_key',
      baseUrl: srv.baseUrl,
    });
    const ctrl = new IcosiaRealtimeController(client, 'ses_rt_2', {
      heartbeatIntervalMs: 0,
    });
    await ctrl.startAvatar({ avatarId: 'av_test' });

    const receipt = await ctrl.sendCommand(
      { event: 'intervene.state', state: 'listening' },
      { waitFor: 'done', retryOnBusy: 2 },
    );
    expect(receipt.done?.event).toBe('command.done');

    await expect(
      ctrl.sendCommand({ event: 'intervene.perform', presets: ['bad'] }),
    ).rejects.toBeInstanceOf(IcosiaCommandError);

    await ctrl.aclose();
  });

  it('does not leak Bearer API key when WebSocket handshake fails with HTTP 401', async () => {
    const srv = await startMockWsServer({ rejectHandshakeStatus: 401 });
    servers.push(srv);

    const secret = 'ico_live_super_secret_ws_token';
    const client = new IcosiaAPIClient({
      apiKey: secret,
      baseUrl: srv.baseUrl,
    });
    const ctrl = new IcosiaRealtimeController(client, 'ses_unauth', {
      heartbeatIntervalMs: 0,
      maxReconnectAttempts: 0,
    });

    try {
      await ctrl.connect();
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(IcosiaError);
      expect((err as Error).message).toContain('HTTP 401');
      expect((err as Error).message).not.toContain(secret);
    }
  });

  it('enforces handshake timeout and cancels stalled upgrades on aclose()', async () => {
    const stalledServer = createServer();
    const openSockets = new Set<Duplex>();
    let upgradeCount = 0;
    stalledServer.on('upgrade', (_req, socket) => {
      upgradeCount++;
      openSockets.add(socket);
      socket.on('close', () => openSockets.delete(socket));
      // Intentionally never respond to simulate a stalled WS upgrade.
    });
    await new Promise<void>((resolve) => stalledServer.listen(0, '127.0.0.1', resolve));
    const { port } = stalledServer.address() as AddressInfo;

    try {
      const client = new IcosiaAPIClient({
        apiKey: 'ico_test_stalled_key',
        baseUrl: `http://127.0.0.1:${port}`,
      });

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

      // 1. Handshake timeout bounds connect()
      const ctrlTimeout = new IcosiaRealtimeController(client, 'ses_timeout', {
        heartbeatIntervalMs: 0,
        maxReconnectAttempts: 0,
      });
      const timeoutPromise = ctrlTimeout.connect({ timeoutMs: 2_000 }).catch((err: unknown) => err);
      await waitUntil(() => upgradeCount === 1);
      await vi.advanceTimersByTimeAsync(2_000);
      const timeoutErr = await timeoutPromise;
      expect(timeoutErr).toBeInstanceOf(IcosiaError);
      expect((timeoutErr as Error).message).toMatch(/timed out/i);
      expect(ctrlTimeout.isConnected).toBe(false);

      // 2. aclose() cancels an in-flight stalled upgrade immediately (zero virtual time elapsed)
      const ctrlCancel = new IcosiaRealtimeController(client, 'ses_cancel', {
        heartbeatIntervalMs: 0,
        maxReconnectAttempts: 0,
      });
      const t0 = Date.now();
      const connectPromise = ctrlCancel.connect({ timeoutMs: 10_000 }).catch((err: unknown) => err);
      await waitUntil(() => upgradeCount === 2);
      await ctrlCancel.aclose();
      const cancelErr = await connectPromise;
      expect(cancelErr).toBeInstanceOf(IcosiaError);
      expect(Date.now() - t0).toBe(0);
      expect(ctrlCancel.isConnected).toBe(false);
    } finally {
      vi.useRealTimers();
      for (const s of openSockets) s.destroy();
      await new Promise<void>((resolve) => stalledServer.close(() => resolve()));
    }
  });

  it('rejects initial startAvatar immediately on command.rejected matching start id', async () => {
    const srv = await startMockWsServer({ sessionStartBehavior: 'command_rejected' });
    servers.push(srv);

    const client = new IcosiaAPIClient({
      apiKey: 'ico_test_start_rejected_key',
      baseUrl: srv.baseUrl,
    });
    const ctrl = new IcosiaRealtimeController(client, 'ses_start_rej', {
      heartbeatIntervalMs: 0,
      maxReconnectAttempts: 0,
    });

    await expect(
      ctrl.startAvatar({ avatarId: 'av_test', timeoutMs: 2_000 }),
    ).rejects.toBeInstanceOf(IcosiaCommandError);
    await ctrl.aclose();
  });

  it.each(['error', 'command_rejected'] as const)(
    'fails reconnect attempt when server rejects session.start with %s while keeping socket open, closes it, retries, and notifies disconnect when exhausted',
    async (rejectKind) => {
      const srv = await startMockWsServer({
        sessionStartBehavior: (attempt) => (attempt === 1 ? 'ready' : rejectKind),
      });
      servers.push(srv);

      const disconnected: IcosiaError[] = [];
      const client = new IcosiaAPIClient({
        apiKey: 'ico_test_reconn_reject_key',
        baseUrl: srv.baseUrl,
      });
      const ctrl = new IcosiaRealtimeController(client, 'ses_reconn_rej', {
        heartbeatIntervalMs: 0,
        maxReconnectAttempts: 2,
        reconnectBaseDelayMs: 5,
        onDisconnect: (err) => disconnected.push(err),
      });

      await ctrl.startAvatar({ avatarId: 'av_test' });
      expect(srv.sockets).toHaveLength(1);

      // Drop initial connection
      srv.sockets[0]!.close(1011, 'transient drop');

      await vi.waitFor(
        () => {
          expect(disconnected).toHaveLength(1);
        },
        { timeout: 10_000 },
      );

      // 1 initial + 2 reconnect attempts, no extra reconnect loops triggered by closing rejected sockets
      expect(srv.sockets).toHaveLength(3);
      await vi.waitFor(
        () => {
          expect(srv.closedSocketCount()).toBe(3);
        },
        { timeout: 10_000 },
      );
      expect(ctrl.isConnected).toBe(false);
      await ctrl.aclose();
    },
  );

  it('fails reconnect attempt on session.ready timeout, closes stalled socket, retries, and notifies disconnect when exhausted', async () => {
    let startAttempts = 0;
    const srv = await startMockWsServer({
      sessionStartBehavior: (attempt) => {
        startAttempts = attempt;
        return attempt === 1 ? 'ready' : 'hang';
      },
    });
    servers.push(srv);

    const disconnected: IcosiaError[] = [];
    const client = new IcosiaAPIClient({
      apiKey: 'ico_test_reconn_timeout_key',
      baseUrl: srv.baseUrl,
    });
    const ctrl = new IcosiaRealtimeController(client, 'ses_reconn_to', {
      heartbeatIntervalMs: 0,
      maxReconnectAttempts: 2,
      reconnectBaseDelayMs: 5,
      reconnectReadyTimeoutMs: 10_000,
      onDisconnect: (err) => disconnected.push(err),
    } as ConstructorParameters<typeof IcosiaRealtimeController>[2]);

    try {
      await ctrl.startAvatar({ avatarId: 'av_test' });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

      srv.sockets[0]!.close(1011, 'drop');
      await waitUntil(() => ctrl.isReconnecting);
      // Reconnect attempt 1 backoff + ready timeout
      await vi.advanceTimersByTimeAsync(10);
      await waitUntil(() => startAttempts === 2);
      await vi.advanceTimersByTimeAsync(10_000);
      await waitUntil(() => srv.closedSocketCount() === 2);

      // Reconnect attempt 2 backoff + ready timeout
      await vi.advanceTimersByTimeAsync(20);
      await waitUntil(() => startAttempts === 3);
      await vi.advanceTimersByTimeAsync(10_000);
      await waitUntil(() => disconnected.length === 1 && srv.closedSocketCount() === 3);

      expect(srv.sockets).toHaveLength(3);
      expect(ctrl.isConnected).toBe(false);
      await ctrl.aclose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('blocks sending speech audio until reconnected socket receives session.ready, then allows streaming', async () => {
    let releaseReady!: () => void;
    const readyGate = new Promise<void>((r) => {
      releaseReady = r;
    });
    let secondStartReceived!: () => void;
    const secondStartPromise = new Promise<void>((r) => {
      secondStartReceived = r;
    });

    const srv = await startMockWsServer({
      sessionStartBehavior: (attempt, ws) => {
        if (attempt === 1) return 'ready';
        secondStartReceived();
        void readyGate.then(() => {
          if (ws.readyState === ws.OPEN) {
            ws.send(
              JSON.stringify({
                event: 'session.ready',
                avatar: 'av_test',
                resolution: '720x1280',
                output: '720x1280',
                fps: 25,
                cut_insert: true,
              }),
            );
          }
        });
        return 'hang';
      },
    });
    servers.push(srv);

    const disconnected: IcosiaError[] = [];
    const client = new IcosiaAPIClient({
      apiKey: 'ico_test_unready_gate_key',
      baseUrl: srv.baseUrl,
    });
    const ctrl = new IcosiaRealtimeController(client, 'ses_unready_gate', {
      heartbeatIntervalMs: 0,
      maxReconnectAttempts: 2,
      reconnectBaseDelayMs: 5,
      reconnectReadyTimeoutMs: 15_000,
      onDisconnect: (err) => disconnected.push(err),
    } as ConstructorParameters<typeof IcosiaRealtimeController>[2]);

    await ctrl.startAvatar({ avatarId: 'av_test' });
    srv.sockets[0]!.close(1011, 'drop');
    await secondStartPromise;

    // Socket #2 is OPEN and sent session.start, but has NOT received session.ready yet
    const reconnectedWs = srv.sockets[1]!;
    expect(ctrl.isConnected).toBe(false);
    await expect(ctrl.openAudioClip({ when: 'now' })).rejects.toThrow(IcosiaError);
    await expect(ctrl.sendAudioBytes(new Uint8Array([1, 2, 3, 4]))).rejects.toThrow(IcosiaError);
    expect(srv.socketAudioBytes.get(reconnectedWs)).toBe(0);
    expect(
      srv.socketEvents.get(reconnectedWs)!.some((e) => e.event === 'drive.speech.audio.start'),
    ).toBe(false);

    // Release session.ready -> now connected and speech audio flows on socket #2
    releaseReady();
    await vi.waitFor(
      () => {
        expect(ctrl.isConnected).toBe(true);
      },
      { timeout: 10_000 },
    );
    expect(disconnected).toHaveLength(0);

    const { clipId, donePromise } = await ctrl.openAudioClip({ when: 'now', waitForDone: true });
    await ctrl.sendAudioBytes(new Uint8Array([10, 20, 30, 40]));
    await ctrl.closeAudioClip(clipId);
    const receipt = await donePromise;
    expect(receipt.done?.event).toBe('command.done');
    expect(srv.socketAudioBytes.get(reconnectedWs)).toBe(4);

    await ctrl.aclose();
  });

  it('aborts pending reconnect ready wait immediately on aclose() without unhandledRejection', async () => {
    let secondStartReceived!: () => void;
    const secondStartPromise = new Promise<void>((r) => {
      secondStartReceived = r;
    });

    const srv = await startMockWsServer({
      sessionStartBehavior: (attempt) => {
        if (attempt === 1) return 'ready';
        secondStartReceived();
        return 'hang';
      },
    });
    servers.push(srv);

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      const disconnected: IcosiaError[] = [];
      const client = new IcosiaAPIClient({
        apiKey: 'ico_test_reconn_aclose_key',
        baseUrl: srv.baseUrl,
      });
      const ctrl = new IcosiaRealtimeController(client, 'ses_reconn_aclose', {
        heartbeatIntervalMs: 0,
        maxReconnectAttempts: 3,
        reconnectBaseDelayMs: 5,
        reconnectReadyTimeoutMs: 10_000,
        onDisconnect: (err) => disconnected.push(err),
      } as ConstructorParameters<typeof IcosiaRealtimeController>[2]);

      await ctrl.startAvatar({ avatarId: 'av_test' });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      srv.sockets[0]!.close(1011, 'drop');
      await waitUntil(() => ctrl.isReconnecting);
      await vi.advanceTimersByTimeAsync(10);
      await secondStartPromise;

      const t0 = Date.now();
      await ctrl.aclose();
      expect(Date.now() - t0).toBe(0);

      await waitUntil(() => srv.closedSocketCount() === 2);
      await new Promise((r) => setImmediate(r));
      expect(disconnected).toHaveLength(0);
      expect(unhandled).toHaveLength(0);
    } finally {
      vi.useRealTimers();
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('invokes onOnAir callback on command.on_air while keeping donePromise pending until command.done', async () => {
    const srv = await startMockWsServer();
    servers.push(srv);

    const client = new IcosiaAPIClient({
      apiKey: 'ico_test_on_air_cb_key',
      baseUrl: srv.baseUrl,
    });
    const ctrl = new IcosiaRealtimeController(client, 'ses_rt_on_air', {
      heartbeatIntervalMs: 0,
    });

    await ctrl.startAvatar({ avatarId: 'av_test' });

    const onAirEvents: Record<string, unknown>[] = [];
    const { clipId, donePromise } = await ctrl.openAudioClip({
      when: 'now',
      waitForDone: true,
      onOnAir: (ev) => onAirEvents.push(ev),
    } as Parameters<IcosiaRealtimeController['openAudioClip']>[0] & {
      onOnAir: (ev: Record<string, unknown>) => void;
    });

    let doneResolved = false;
    void donePromise.then(
      () => {
        doneResolved = true;
      },
      () => undefined,
    );

    await vi.waitFor(() => {
      expect(srv.receivedEvents.some((e) => e.event === 'drive.speech.audio.start')).toBe(true);
    });

    srv.sockets[0]!.send(
      JSON.stringify({
        event: 'command.on_air',
        id: clipId,
        stream_s: 12.5,
        latency_s: 4.2,
      }),
    );

    await vi.waitFor(() => {
      expect(onAirEvents).toHaveLength(1);
    });
    expect(onAirEvents[0]).toMatchObject({
      event: 'command.on_air',
      id: clipId,
      stream_s: 12.5,
      latency_s: 4.2,
    });
    expect(doneResolved).toBe(false);

    await ctrl.closeAudioClip(clipId);
    const receipt = await donePromise;
    expect(receipt.onAir).toMatchObject({ event: 'command.on_air', id: clipId, latency_s: 4.2 });
    expect(receipt.done).toMatchObject({ event: 'command.done', id: clipId });

    await ctrl.aclose();
  });

  it('invokes onAccepted callback on command.accepted before onOnAir and command.done', async () => {
    const srv = await startMockWsServer();
    servers.push(srv);

    const client = new IcosiaAPIClient({
      apiKey: 'ico_test_on_accepted_cb_key',
      baseUrl: srv.baseUrl,
    });
    const ctrl = new IcosiaRealtimeController(client, 'ses_rt_on_accepted', {
      heartbeatIntervalMs: 0,
    });

    await ctrl.startAvatar({ avatarId: 'av_test' });

    const lifecycle: string[] = [];
    const { clipId, donePromise } = await ctrl.openAudioClip({
      when: 'now',
      waitForDone: true,
      onAccepted: () => lifecycle.push('accepted'),
      onOnAir: () => lifecycle.push('on_air'),
    } as Parameters<IcosiaRealtimeController['openAudioClip']>[0] & {
      onAccepted: (ev: Record<string, unknown>) => void;
    });

    await vi.waitFor(
      () => {
        expect(lifecycle).toEqual(['accepted']);
      },
      { timeout: 5_000 },
    );

    srv.sockets[0]!.send(
      JSON.stringify({
        event: 'command.on_air',
        id: clipId,
        stream_s: 5.0,
        latency_s: 3.5,
      }),
    );

    await vi.waitFor(
      () => {
        expect(lifecycle).toEqual(['accepted', 'on_air']);
      },
      { timeout: 5_000 },
    );

    await ctrl.closeAudioClip(clipId);
    const receipt = await donePromise;
    expect(receipt.accepted).toMatchObject({ event: 'command.accepted', id: clipId });
    expect(receipt.done).toMatchObject({ event: 'command.done', id: clipId });

    await ctrl.aclose();
  });
});
