// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { startWebSocketHeartbeat } from './_utils.js';

const servers: WebSocketServer[] = [];

/** A client that is watched, and a server that counts its pings. */
async function connect(options: { autoPong: boolean }) {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, ...options });
  servers.push(server);
  await once(server, 'listening');
  const onPing = vi.fn();
  server.on('connection', (socket) => socket.on('ping', onPing));

  const client = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`);
  startWebSocketHeartbeat(client);
  await once(client, 'open');
  return { client, onPing };
}

afterEach(async () => {
  vi.useRealTimers();
  for (const server of servers.splice(0)) {
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe('startWebSocketHeartbeat', () => {
  it('terminates a connection that stops answering', async () => {
    const { client, onPing } = await connect({ autoPong: false });
    const closed = once(client, 'close');

    vi.advanceTimersByTime(6000);
    await vi.waitFor(() => expect(onPing).toHaveBeenCalledTimes(3));
    expect(client.readyState).toBe(WebSocket.OPEN);
    vi.advanceTimersByTime(2000);

    expect(await closed).toEqual([1006, expect.anything()]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps a quiet connection that answers', async () => {
    const { client, onPing } = await connect({ autoPong: true });

    for (let pings = 1; pings <= 10; pings++) {
      const pong = once(client, 'pong');
      vi.advanceTimersByTime(2000);
      await pong;
      expect(onPing).toHaveBeenCalledTimes(pings);
    }

    expect(client.readyState).toBe(WebSocket.OPEN);
    client.close();
    await once(client, 'close');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not watch a connection that is already closed', async () => {
    const { client } = await connect({ autoPong: true });
    client.terminate();
    await once(client, 'close');

    startWebSocketHeartbeat(client);

    expect(vi.getTimerCount()).toBe(0);
  });
});
