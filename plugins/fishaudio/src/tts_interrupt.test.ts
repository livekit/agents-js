// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { decode, encode } from '@msgpack/msgpack';
import { once } from 'node:events';
import { type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type WebSocket, WebSocketServer } from 'ws';
import { TTS } from './tts.js';

// The plugin only speaks https; the local server is plain http.
vi.mock('node:https', async () => ({ request: (await import('node:http')).request }));

describe('FishAudio interruption', () => {
  // An error thrown in a socket event handler reaches no promise: it ends the process.
  const uncaught: unknown[] = [];
  const onUncaught = (error: unknown) => uncaught.push(error);

  beforeEach(() => {
    uncaught.length = 0;
    process.on('uncaughtException', onUncaught);
  });

  afterEach(() => {
    process.off('uncaughtException', onUncaught);
  });

  it('drops websocket audio that arrives after the stream is closed', async () => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(wss, 'listening');
    // Each socket answers a sentence with audio filled with its own number.
    const sockets: WebSocket[] = [];
    wss.on('connection', (ws) => {
      const fill = sockets.push(ws);
      ws.on('message', (raw) => {
        const { event } = decode(raw as Buffer) as { event: string };
        if (event === 'text') ws.send(encode({ event: 'audio', audio: Buffer.alloc(4800, fill) }));
        if (event === 'stop') ws.send(encode({ event: 'finish', reason: 'stop' }));
      });
    });
    const { port } = wss.address() as AddressInfo;
    const fishAudio = new TTS({ apiKey: 'test-key', baseURL: `http://127.0.0.1:${port}` });

    try {
      const interrupted = fishAudio.stream();
      interrupted.pushText('A sentence that is still being spoken.');
      interrupted.flush();
      expect((await interrupted.next()).done).toBe(false);
      interrupted.close();
      sockets[0]!.send(encode({ event: 'audio', audio: Buffer.alloc(4800, 1) }));
      await vi.waitFor(() => expect(wss.clients.size).toBe(0));
      expect(uncaught).toEqual([]);

      const next = fishAudio.stream();
      next.pushText('Next turn.');
      next.endInput();
      const samples: number[] = [];
      for await (const event of next) {
        if (typeof event !== 'symbol') samples.push(...event.frame.data);
      }
      expect(new Set(samples)).toEqual(new Set([0x0202]));
    } finally {
      await fishAudio.close();
      for (const ws of wss.clients) ws.terminate();
      wss.close();
    }
  });

  it('drops HTTP audio left over when the stream is closed', async () => {
    let response: ServerResponse | undefined;
    const server = createServer((_request, res) => {
      response = res;
      // One whole frame and the start of the next.
      res.write(Buffer.alloc(5000));
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const fishAudio = new TTS({ apiKey: 'test-key', baseURL: `https://127.0.0.1:${port}` });

    try {
      const interrupted = fishAudio.synthesize('A sentence that is still being spoken.');
      expect((await interrupted.next()).done).toBe(false);
      const disconnected = once(response!, 'close');
      interrupted.close();
      await disconnected;
      expect(uncaught).toEqual([]);
    } finally {
      await fishAudio.close();
      server.closeAllConnections();
      server.close();
    }
  });
});
