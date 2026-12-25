// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { IncomingMessage } from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { IcosiaAPIClient } from './api.js';
import { IcosiaCommandError, IcosiaError } from './errors.js';
import { IcosiaRealtimeController } from './realtime.js';

interface TestServer {
  baseUrl: string;
  receivedEvents: Record<string, unknown>[];
  receivedAudioBytes: Buffer[];
  authHeaders: string[];
  protocols: string[];
  close: () => Promise<void>;
}

async function startMockWsServer(
  options: {
    rejectHandshakeStatus?: number;
    busyOnceForEvent?: string;
    rejectEvent?: string;
  } = {},
): Promise<TestServer> {
  const receivedEvents: Record<string, unknown>[] = [];
  const receivedAudioBytes: Buffer[] = [];
  const authHeaders: string[] = [];
  const protocols: string[] = [];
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
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          receivedAudioBytes.push(Buffer.from(data as Buffer));
          return;
        }
        const ev = JSON.parse(data.toString()) as Record<string, unknown>;
        receivedEvents.push(ev);
        const eventName = String(ev.event ?? '');
        const id = String(ev.id ?? '');

        if (eventName === 'session.start') {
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
    close: async () => {
      wss.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

describe('IcosiaRealtimeController', () => {
  const servers: TestServer[] = [];

  afterEach(async () => {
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
    stalledServer.on('upgrade', (_req, socket) => {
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

      // 1. Handshake timeout bounds connect()
      const ctrlTimeout = new IcosiaRealtimeController(client, 'ses_timeout', {
        heartbeatIntervalMs: 0,
        maxReconnectAttempts: 0,
      });
      await expect(ctrlTimeout.connect({ timeoutMs: 60 })).rejects.toThrow(/timed out/i);
      expect(ctrlTimeout.isConnected).toBe(false);

      // 2. aclose() cancels an in-flight stalled upgrade immediately
      const ctrlCancel = new IcosiaRealtimeController(client, 'ses_cancel', {
        heartbeatIntervalMs: 0,
        maxReconnectAttempts: 0,
      });
      const connectPromise = ctrlCancel.connect({ timeoutMs: 10_000 });
      await new Promise((r) => setTimeout(r, 20));
      await ctrlCancel.aclose();
      await expect(connectPromise).rejects.toThrow(IcosiaError);
      expect(ctrlCancel.isConnected).toBe(false);
    } finally {
      for (const s of openSockets) s.destroy();
      await new Promise<void>((resolve) => stalledServer.close(() => resolve()));
    }
  });
});
