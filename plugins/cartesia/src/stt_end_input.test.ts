// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { DEFAULT_API_CONNECT_OPTIONS, initializeLogger } from '@livekit/agents';
import { AudioFrame } from '@livekit/rtc-node';
import { once } from 'node:events';
import { beforeAll, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { STT } from './stt.js';

beforeAll(() => initializeLogger({ pretty: false, level: 'silent' }));

it.each([
  { samples: 640, flush: false, packetCount: 1 },
  { samples: 640, flush: true, packetCount: 1 },
  { samples: 3200, flush: false, packetCount: 2 },
])(
  'sends $samples samples before close (explicit flush: $flush)',
  async ({ samples, flush, packetCount }) => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('Expected TCP server');

    const sent: (Buffer | string)[] = [];
    server.on('connection', (socket) => {
      socket.on('message', (data: Buffer, binary: boolean) => {
        sent.push(binary ? data : data.toString());
        if (!binary) socket.close(1000);
      });
    });

    const recognizer = new STT({ apiKey: 'test-key', baseUrl: `http://127.0.0.1:${address.port}` });
    const stream = recognizer.stream({
      connOptions: { ...DEFAULT_API_CONNECT_OPTIONS, maxRetry: 0 },
    });
    try {
      // Send 40ms or 200ms against the provider's default 160ms packet buffer.
      const pcm = Int16Array.from({ length: samples }, (_, index) => index - 320);
      stream.pushFrame(new AudioFrame(pcm, 16000, 1, pcm.length));
      if (flush) stream.flush();
      stream.endInput();

      for await (const _ of stream) {
        // Drain through the server's close response.
      }

      expect(sent).toHaveLength(packetCount + 1);
      expect(sent.at(-1)).toBe(JSON.stringify({ type: 'close' }));
      expect(Buffer.concat(sent.filter(Buffer.isBuffer))).toEqual(Buffer.from(pcm.buffer));
    } finally {
      stream.close();
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  },
);
