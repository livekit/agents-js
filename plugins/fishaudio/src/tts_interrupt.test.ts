// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { decode, encode } from '@msgpack/msgpack';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { getEventListeners, once } from 'node:events';
import {
  ClientRequest,
  type IncomingMessage,
  type ServerResponse,
  createServer,
  globalAgent,
} from 'node:http';
import { type AddressInfo, type Socket, createServer as createTcpServer } from 'node:net';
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
    // Vitest reports no uncaught exception while another listener is installed, so check for one
    // thrown after the test's own assertions, and leave anything later to Vitest.
    process.off('uncaughtException', onUncaught);
    expect(uncaught).toEqual([]);
  });

  it('drops websocket messages that arrive after the stream is closed', async () => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(wss, 'listening');
    // Each socket answers a sentence with audio filled with its own number.
    const sockets: WebSocket[] = [];
    wss.on('connection', (ws) => {
      const fill = sockets.push(ws);
      ws.on('message', (raw) => {
        const { event } = decode(raw as Buffer) as { event: string };
        // One whole frame and the start of the next.
        if (event === 'text') ws.send(encode({ event: 'audio', audio: Buffer.alloc(5000, fill) }));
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
      sockets[0]!.send(encode({ event: 'audio', audio: Buffer.alloc(5000, 1) }));
      sockets[0]!.send(encode({ event: 'finish', reason: 'stop' }));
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

  it('ends a synthesize() stream aborted before the response headers arrive', async () => {
    // Never answers.
    const server = createServer().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const fishAudio = new TTS({ apiKey: 'test-key', baseURL: `https://127.0.0.1:${port}` });
    const errors: unknown[] = [];
    fishAudio.on('error', (event) => errors.push(event));

    try {
      const requested = once(server, 'request');
      const controller = new AbortController();
      const aborted = fishAudio.synthesize('Never spoken.', undefined, controller.signal);
      let result: IteratorResult<unknown> | undefined;
      void aborted.next().then((next) => (result = next));
      const [, response] = await requested;
      const disconnected = once(response, 'close');
      controller.abort();
      await vi.waitFor(() => expect(result?.done).toBe(true));
      await disconnected;
      expect(errors).toEqual([]);
    } finally {
      await fishAudio.close();
      server.closeAllConnections();
      server.close();
    }
  });

  it('ends a synthesize() stream aborted while an error body is arriving', async () => {
    // Sends the status and never finishes the body.
    let disconnected = false;
    const server = createServer((_request, res) => {
      res.on('close', () => (disconnected = true));
      res.statusCode = 401;
      res.write('partial');
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const fishAudio = new TTS({ apiKey: 'bad-key', baseURL: `https://127.0.0.1:${port}` });
    const errors: unknown[] = [];
    fishAudio.on('error', (event) => errors.push(event));
    const controller = new AbortController();
    let responses = 0;
    // Abort only once the client is reading the error body.
    const abort = (message: unknown) => {
      const { request, response } = message as {
        request: ClientRequest;
        response: IncomingMessage;
      };
      if (request.getHeader('host') !== `127.0.0.1:${port}`) return;
      responses++;
      response.once('data', () => controller.abort());
    };
    subscribe('http.client.response.finish', abort);

    try {
      const aborted = fishAudio.synthesize('Never spoken.', undefined, controller.signal);
      let result: IteratorResult<unknown> | undefined;
      void aborted.next().then((next) => (result = next));
      await vi.waitFor(() => expect(result?.done).toBe(true));
      await vi.waitFor(() => expect(disconnected).toBe(true));
      expect(responses).toBe(1);
      expect(errors).toEqual([]);
    } finally {
      unsubscribe('http.client.response.finish', abort);
      await fishAudio.close();
      server.closeAllConnections();
      server.close();
    }
  });

  it('sends nothing when the signal is already aborted', async () => {
    // Never answers.
    let requests = 0;
    const server = createServer(() => requests++).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const fishAudio = new TTS({ apiKey: 'test-key', baseURL: `https://127.0.0.1:${port}` });
    const errors: unknown[] = [];
    fishAudio.on('error', (event) => errors.push(event));

    try {
      const aborted = fishAudio.synthesize('Never sent.', undefined, AbortSignal.abort());
      let result: IteratorResult<unknown> | undefined;
      void aborted.next().then((next) => (result = next));
      await vi.waitFor(() => expect(result?.done).toBe(true));

      // A request of the aborted stream would arrive before this one.
      const requested = once(server, 'request');
      const next = fishAudio.synthesize('Sent.');
      await requested;
      expect(requests).toBe(1);
      expect(errors).toEqual([]);
      next.close();
    } finally {
      await fishAudio.close();
      server.closeAllConnections();
      server.close();
    }
  });

  it('sends nothing when aborted while the request is being created', async () => {
    // Never answers.
    const server = createServer().listen(0, '127.0.0.1');
    let received = '';
    server.on('connection', (socket) => socket.on('data', (chunk) => (received += chunk)));
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const fishAudio = new TTS({ apiKey: 'test-key', baseURL: `https://127.0.0.1:${port}` });
    const errors: unknown[] = [];
    fishAudio.on('error', (event) => errors.push(event));
    const controller = new AbortController();
    const created: ClientRequest[] = [];
    // Runs inside request(), before it returns.
    const abort = (message: unknown) => {
      const { request } = message as { request: ClientRequest };
      if (request.getHeader('host') !== `127.0.0.1:${port}`) return;
      created.push(request);
      controller.abort();
    };
    subscribe('http.client.request.created', abort);

    try {
      const aborted = fishAudio.synthesize('Never sent.', undefined, controller.signal);
      let result: IteratorResult<unknown> | undefined;
      void aborted.next().then((next) => (result = next));
      await vi.waitFor(() => expect(result?.done).toBe(true));
      expect(created).toHaveLength(1);
      expect(created[0]).toMatchObject({ destroyed: true, writableEnded: false });
      expect(getEventListeners(aborted.abortSignal, 'abort')).toEqual([]);

      // Bytes of the aborted request would arrive before this one.
      const next = fishAudio.synthesize('Sent.');
      await vi.waitFor(() => expect(received).toContain('Sent.'));
      expect(received.match(/POST /g)).toHaveLength(1);
      expect(received).not.toContain('Never sent.');
      expect(errors).toEqual([]);
      next.close();
    } finally {
      unsubscribe('http.client.request.created', abort);
      await fishAudio.close();
      server.closeAllConnections();
      server.close();
    }
  });

  it('cleans up when the request cannot be set up', async () => {
    const connOptions = { maxRetry: 0, retryIntervalMs: 0, timeoutMs: 1000 };
    const errors: unknown[] = [];

    // Node rejects the header.
    const badKey = new TTS({ apiKey: 'test-key\n', baseURL: 'https://127.0.0.1:1' });
    badKey.on('error', ({ error }) => errors.push(error));
    const rejected = badKey.synthesize('Never sent.', connOptions);
    expect((await rejected.next()).done).toBe(true);
    expect(errors).toHaveLength(1);
    expect(getEventListeners(rejected.abortSignal, 'abort')).toEqual([]);

    const write = vi.spyOn(ClientRequest.prototype, 'write').mockImplementationOnce(() => {
      throw new Error('write failed');
    });
    try {
      const fishAudio = new TTS({ apiKey: 'test-key', baseURL: 'https://127.0.0.1:1' });
      fishAudio.on('error', ({ error }) => errors.push(error));
      const failed = fishAudio.synthesize('Never sent.', connOptions);
      expect((await failed.next()).done).toBe(true);
      expect(errors).toHaveLength(2);
      expect(getEventListeners(failed.abortSignal, 'abort')).toEqual([]);
      expect(write.mock.contexts[0]).toHaveProperty('destroyed', true);
    } finally {
      write.mockRestore();
    }
  });

  it('reports an error response that is cut off mid-body', async () => {
    const server = createServer((_request, res) => {
      res.statusCode = 500;
      res.write('partial', () => res.destroy());
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const fishAudio = new TTS({ apiKey: 'test-key', baseURL: `https://127.0.0.1:${port}` });
    const errors: unknown[] = [];
    fishAudio.on('error', ({ error }) => errors.push(error));

    try {
      const connOptions = { maxRetry: 0, retryIntervalMs: 0, timeoutMs: 1000 };
      const failed = fishAudio.synthesize('Never spoken.', connOptions);
      let result: IteratorResult<unknown> | undefined;
      void failed.next().then((next) => (result = next));
      await vi.waitFor(() => expect(result?.done).toBe(true));
      expect(errors).toEqual([expect.objectContaining({ statusCode: 500 })]);
    } finally {
      await fishAudio.close();
      server.closeAllConnections();
      server.close();
    }
  });

  it('tears down a request that is answered before its upload is finished', async () => {
    // Answers at once and stops reading; an HTTP server would read the rest of the upload.
    const sockets: Socket[] = [];
    const server = createTcpServer((socket) => {
      sockets.push(socket);
      socket.on('error', () => {});
      socket.once('data', () => {
        socket.pause();
        socket.write('HTTP/1.1 500 Internal Server Error\r\nContent-Length: 6\r\n\r\nfailed');
      });
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const fishAudio = new TTS({ apiKey: 'test-key', baseURL: `https://127.0.0.1:${port}` });
    const errors: unknown[] = [];
    fishAudio.on('error', ({ error }) => errors.push(error));
    const created: ClientRequest[] = [];
    const onCreated = (message: unknown) => {
      const { request } = message as { request: ClientRequest };
      if (request.getHeader('host') === `127.0.0.1:${port}`) created.push(request);
    };
    subscribe('http.client.request.created', onCreated);

    try {
      const connOptions = { maxRetry: 1, retryIntervalMs: 0, timeoutMs: 1000 };
      // More than the socket buffers hold.
      const failed = fishAudio.synthesize('a'.repeat(32 * 1024 * 1024), connOptions);
      expect((await failed.next()).done).toBe(true);
      expect(errors).toEqual([expect.objectContaining({ statusCode: 500 })]);
      expect(created.map((request) => request.destroyed)).toEqual([true, true]);
      // A finished upload would leave the socket open for the next request.
      expect(created.map((request) => request.socket?.destroyed)).toEqual([true, true]);
      expect(getEventListeners(failed.abortSignal, 'abort')).toEqual([]);
    } finally {
      unsubscribe('http.client.request.created', onCreated);
      await fishAudio.close();
      for (const socket of sockets) socket.destroy();
      server.close();
    }
  });

  it('ends an aborted synthesize() stream that has no socket yet', async () => {
    // Never answers, so the first stream holds the only socket.
    const server = createServer().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const fishAudio = new TTS({ apiKey: 'test-key', baseURL: `https://127.0.0.1:${port}` });
    const errors: unknown[] = [];
    fishAudio.on('error', (event) => errors.push(event));
    const { maxSockets } = globalAgent;
    globalAgent.maxSockets = 1;
    const waiting = () =>
      Object.entries(globalAgent.requests).flatMap(([origin, requests]) =>
        origin.startsWith(`127.0.0.1:${port}:`) ? requests ?? [] : [],
      );

    try {
      const requested = once(server, 'request');
      const first = fishAudio.synthesize('Holds the socket.');
      const ended: [string, boolean | undefined][] = [];
      void first.next().then(({ done }) => ended.push(['first', done]));
      await requested;

      const controller = new AbortController();
      const queued = fishAudio.synthesize('Never sent.', undefined, controller.signal);
      void queued.next().then(({ done }) => ended.push(['queued', done]));
      await vi.waitFor(() => expect(waiting()).toHaveLength(1));
      const [request] = waiting();
      controller.abort();
      await vi.waitFor(() => expect(ended).toEqual([['queued', true]]));
      expect(request).toHaveProperty('destroyed', true);

      const early = new AbortController();
      const notStarted = fishAudio.synthesize('Never sent.', undefined, early.signal);
      void notStarted.next().then(({ done }) => ended.push(['not started', done]));
      early.abort();
      await vi.waitFor(() => expect(ended.slice(1)).toEqual([['not started', true]]));
      expect(errors).toEqual([]);
      first.close();
    } finally {
      globalAgent.maxSockets = maxSockets;
      await fishAudio.close();
      server.closeAllConnections();
      server.close();
    }
  });

  it('keeps the status of an error response when the connection is reset', async () => {
    let requests = 0;
    let response: ServerResponse | undefined;
    const server = createServer((_request, res) => {
      requests++;
      response = res;
      res.statusCode = 401;
      res.write('partial');
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const fishAudio = new TTS({ apiKey: 'bad-key', baseURL: `https://127.0.0.1:${port}` });
    const errors: unknown[] = [];
    fishAudio.on('error', ({ error }) => errors.push(error));
    // Reset only once the client has the headers.
    const reset = (message: unknown) => {
      const { request } = message as { request: ClientRequest };
      if (request.getHeader('host') === `127.0.0.1:${port}`) response?.socket?.resetAndDestroy();
    };
    subscribe('http.client.response.finish', reset);

    try {
      const connOptions = { maxRetry: 1, retryIntervalMs: 0, timeoutMs: 1000 };
      const failed = fishAudio.synthesize('Never spoken.', connOptions);
      expect((await failed.next()).done).toBe(true);
      expect(errors).toEqual([expect.objectContaining({ statusCode: 401 })]);
      expect(requests).toBe(1);
    } finally {
      unsubscribe('http.client.response.finish', reset);
      await fishAudio.close();
      server.closeAllConnections();
      server.close();
    }
  });
});
