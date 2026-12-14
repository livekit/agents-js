// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { APIConnectionError, APIError, APIStatusError, log, type stt } from '@livekit/agents';
import { AudioFrame } from '@livekit/rtc-node';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as ws from 'ws';
import { STT } from './stt.js';

const endpoint = vi.hoisted(() => ({ url: '' }));
vi.mock('ws', async (importOriginal) => {
  const original = await importOriginal<typeof ws>();
  return {
    ...original,
    WebSocket: class extends original.WebSocket {
      constructor(_url: string, options: ws.ClientOptions) {
        super(endpoint.url, options);
      }
    },
  };
});

let server: ws.WebSocketServer;
let stream: stt.SpeechStream | undefined;
const connOptions = { maxRetry: 0, retryIntervalMs: 1, timeoutMs: 1000 };
async function startServer(options: ws.ServerOptions = {}) {
  server = new ws.WebSocketServer({ host: '127.0.0.1', port: 0, ...options });
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('expected TCP address');
  endpoint.url = `ws://127.0.0.1:${address.port}`;
}
function startStream(maxRetry = 0) {
  const provider = new STT({ apiKey: 'test', wsURL: endpoint.url });
  const onError = vi.fn();
  provider.on('error', onError);
  stream = provider.stream({ connOptions: { ...connOptions, maxRetry } });
  return { provider, stream, onError };
}
async function drain(value: stt.SpeechStream) {
  for await (const _ of value) {
    /* drain */
  }
}
function frame(value: number) {
  return new AudioFrame(new Int16Array(1600).fill(value), 16000, 1, 1600);
}
beforeEach(() => {
  const realSetTimeout = globalThis.setTimeout;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, ms, ...args) =>
    realSetTimeout(callback, ms === 5000 || ms === 10000 ? 0 : ms, ...args),
  );
});
afterEach(async () => {
  stream?.close();
  stream = undefined;
  for (const client of server.clients) client.terminate();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  vi.restoreAllMocks();
});

describe('inworld STT recovery', () => {
  it.each([1000, 1006, 1011])(
    'preserves an API error after unexpected closure %i',
    async (code) => {
      await startServer();
      server.on('connection', (socket) => {
        if (code === 1006) socket.terminate();
        else socket.close(code);
      });
      const { stream } = startStream();
      await drain(stream);
      expect(stream.terminalError).toBeInstanceOf(APIConnectionError);
    },
  );

  it('reports a rejected handshake without retrying authentication failures', async () => {
    const verifyClient = vi.fn((_info: unknown, done: (ok: boolean, code: number) => void) =>
      done(false, 401),
    );
    await startServer({ verifyClient });
    const { stream } = startStream();
    await drain(stream);
    expect(stream.terminalError).toBeInstanceOf(APIStatusError);
    expect((stream.terminalError as APIStatusError).statusCode).toBe(401);
    expect(verifyClient).toHaveBeenCalledOnce();
  });

  it('delivers every new frame after reconnecting', async () => {
    await startServer();
    let readyConnections = 0;
    const received: number[] = [];
    server.on('connection', (socket) => {
      socket.once('pong', () => {
        readyConnections++;
      });
      socket.ping();
      socket.on('message', (raw) => {
        const pcm = JSON.parse(raw.toString()).audioChunk?.content
          ? Buffer.from(JSON.parse(raw.toString()).audioChunk.content, 'base64')
          : undefined;
        if (!pcm?.length) return;
        if (readyConnections === 1) socket.close(1011);
        else received.push(pcm.readInt16LE(0));
      });
    });
    const { stream } = startStream(1);
    await vi.waitFor(() => expect(readyConnections).toBe(1));
    stream.pushFrame(frame(100));
    await vi.waitFor(() => expect(readyConnections).toBe(2));
    for (let value = 1; value <= 6; value++) stream.pushFrame(frame(value));
    await vi.waitFor(() => expect(received).toEqual([1, 2, 3, 4, 5, 6]));
  });

  it.each([
    { samples: 480, explicitFlush: false },
    { samples: 2080, explicitFlush: false },
    { samples: 480, explicitFlush: true },
  ])(
    'delivers all $samples samples before ending input (explicit flush: $explicitFlush)',
    async ({ samples, explicitFlush }) => {
      await startServer();
      let configured = false;
      const received: Array<Buffer | 'endTurn' | 'closeStream'> = [];
      server.on('connection', (socket) => {
        socket.on('message', (raw) => {
          const message = JSON.parse(raw.toString());
          if (message.transcribeConfig) configured = true;
          if (message.audioChunk) {
            received.push(Buffer.from(message.audioChunk.content, 'base64'));
          }
          if (message.endTurn) received.push('endTurn');
          if (message.closeStream) {
            received.push('closeStream');
            socket.close();
          }
        });
      });

      const { stream } = startStream();
      await vi.waitFor(() => expect(configured).toBe(true));
      const backing = Int16Array.from({ length: samples + 2 }, (_, index) => index);
      const audio = backing.subarray(1, samples + 1);
      stream.pushFrame(new AudioFrame(audio, 16000, 1, samples));
      if (explicitFlush) stream.flush();
      stream.endInput();
      await drain(stream);

      const expectedLengths: number[] = [];
      for (let offset = 0; offset < samples; offset += 1600) {
        expectedLengths.push(Math.min(1600, samples - offset) * Int16Array.BYTES_PER_ELEMENT);
      }
      expect(
        received.map((message) => (Buffer.isBuffer(message) ? message.length : message)),
      ).toEqual([...expectedLengths, 'endTurn', 'closeStream']);
      const receivedAudio = Buffer.concat(received.filter(Buffer.isBuffer));
      const expectedAudio = Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength);
      expect(receivedAudio.equals(expectedAudio)).toBe(true);
      expect(stream.terminalError).toBeUndefined();
    },
  );

  it.each(['close', 'endInput'] as const)('shuts down quietly on %s', async (shutdown) => {
    await startServer();
    let ready = false;
    server.on('connection', (socket) => {
      socket.once('pong', () => {
        ready = true;
      });
      socket.ping();
      socket.on('message', (raw, isBinary) => {
        if (isBinary) return;
        const message = JSON.parse(raw.toString());
        if (message.closeStream) socket.close();
      });
    });
    const { stream, onError } = startStream();
    await vi.waitFor(() => expect(ready).toBe(true));
    stream[shutdown]();
    await drain(stream);
    expect(stream.terminalError).toBeUndefined();
    expect(onError).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(server.clients.size).toBe(0));
  });
  it('propagates provider errors while the socket stays open', async () => {
    await startServer();
    const sensitive = 'private speech from the caller';
    const body = { error: { message: sensitive }, transcript: sensitive };
    const warnLog = vi.spyOn(log(), 'warn');
    const errorLog = vi.spyOn(log(), 'error');
    server.on('connection', (socket) => {
      socket.once('pong', () => socket.send(JSON.stringify(body)));
      socket.ping();
    });
    const { stream } = startStream();
    await drain(stream);
    expect(stream.terminalError).toBeInstanceOf(APIError);
    expect((stream.terminalError as APIError).body).toEqual(body);
    expect(stream.terminalError).toBeInstanceOf(APIStatusError);
    for (const args of [...warnLog.mock.calls, ...errorLog.mock.calls]) {
      const message = typeof args[0] === 'string' ? args[0] : args[1];
      expect(message).not.toContain(sensitive);
    }
    expect(warnLog).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.objectContaining({ body }) }),
      expect.any(String),
    );
  });
});
