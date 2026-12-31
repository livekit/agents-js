// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  type APIConnectOptions,
  APIConnectionError,
  APIError,
  APIStatusError,
  initializeLogger,
  tts,
} from '@livekit/agents';
import { once } from 'node:events';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import type * as https from 'node:https';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type * as ws from 'ws';
import { type ClientOptions, type WebSocket, WebSocketServer } from 'ws';
import { TTS } from './tts.js';

const endpoint = vi.hoisted(() => ({
  url: '',
  coalesced: undefined as string | undefined,
  restPort: 0,
}));
vi.mock('node:https', async (importOriginal) => {
  const original = await importOriginal<typeof https>();
  const http = await import('node:http');
  return {
    ...original,
    request: (options: https.RequestOptions, callback?: (res: IncomingMessage) => void) =>
      http.request({ ...options, hostname: '127.0.0.1', port: endpoint.restPort }, callback),
  };
});
vi.mock('ws', async (importOriginal) => {
  const original = await importOriginal<typeof ws>();
  return {
    ...original,
    WebSocket: class extends original.WebSocket {
      constructor(_url: string, options: ClientOptions) {
        super(endpoint.url, options);
      }

      /** Emits `endpoint.coalesced` in the same turn as the next message, as one socket read. */
      override emit(event: string | symbol, ...args: unknown[]): boolean {
        const handled = super.emit(event, ...args);
        if (event === 'message' && endpoint.coalesced !== undefined) {
          const next = Buffer.from(endpoint.coalesced);
          endpoint.coalesced = undefined;
          super.emit('message', next, false);
        }
        return handled;
      }
    },
  };
});

// 100 ms of 16-bit mono PCM at the default 44.1 kHz.
const AUDIO = Buffer.alloc(8820).toString('base64');

type Connection = (ws: WebSocket, request: { request_id: number; data: string }) => void;

let wss: WebSocketServer | undefined;
let restServer: Server | undefined;

/** Starts a Resemble stand-in that handles connection N with `connections[N]`. */
async function startServer(
  connections: Connection[],
  {
    rejectHandshakes = 0,
    rejectionStatus = 503,
    firstHandshakeDelayMs = 0,
  }: { rejectHandshakes?: number; rejectionStatus?: number; firstHandshakeDelayMs?: number } = {},
): Promise<{ handshakes: () => number; texts: string[][] }> {
  let handshakes = 0;
  const texts: string[][] = [];
  wss = new WebSocketServer({
    host: '127.0.0.1',
    port: 0,
    verifyClient: ({ req }, done) => {
      handshakes++;
      if (handshakes === 1 && firstHandshakeDelayMs > 0) {
        const timer = setTimeout(() => done(true), firstHandshakeDelayMs);
        req.socket.once('close', () => clearTimeout(timer));
        return;
      }
      if (handshakes <= rejectHandshakes) done(false, rejectionStatus);
      else done(true);
    },
  });
  wss.on('connection', (ws) => {
    const handle = connections[texts.length]!;
    const received: string[] = [];
    texts.push(received);
    ws.on('message', (raw) => {
      const request = JSON.parse(raw.toString()) as { request_id: number; data: string };
      received.push(request.data.trim());
      handle(ws, request);
    });
  });
  await once(wss, 'listening');
  endpoint.url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`;
  return { handshakes: () => handshakes, texts };
}

const respond: Connection = (ws, { request_id }) => {
  ws.send(JSON.stringify({ request_id, audio_content: AUDIO }));
  ws.send(JSON.stringify({ request_id, type: 'audio_end' }));
};

async function synthesize(provider: TTS, text: string, connOptions?: APIConnectOptions) {
  const stream = provider.stream({ connOptions });
  const audio: tts.SynthesizedAudio[] = [];
  try {
    stream.pushText(text);
    stream.endInput();
    for await (const event of stream) {
      if (event !== tts.SynthesizeStream.END_OF_STREAM) audio.push(event);
    }
  } finally {
    stream.close();
  }
  return audio;
}

beforeAll(() => {
  initializeLogger({ pretty: false, level: 'silent' });
});

afterEach(async () => {
  endpoint.coalesced = undefined;
  for (const client of wss?.clients ?? []) client.terminate();
  await new Promise<void>((resolve) => (wss ? wss.close(() => resolve()) : resolve()));
  wss = undefined;
  restServer?.closeAllConnections();
  await new Promise<void>((resolve) =>
    restServer ? restServer.close(() => resolve()) : resolve(),
  );
  restServer = undefined;
});

describe('Resemble SynthesizeStream retries', () => {
  const text = 'Please read this whole sentence before any audio arrives.';

  it('retries a rejected handshake and returns the retry audio', async () => {
    const server = await startServer([respond], { rejectHandshakes: 1 });
    const provider = new TTS({ apiKey: 'test-key' });
    const errors: { recoverable: boolean }[] = [];
    provider.on('error', (error) => errors.push(error));

    const audio = await synthesize(provider, text);

    expect(server.handshakes()).toBe(2);
    expect(server.texts).toEqual([[text]]);
    expect(audio.length).toBeGreaterThan(0);
    expect(errors).toEqual([]);
  });

  it('retries when the WebSocket handshake exceeds the configured deadline', async () => {
    const server = await startServer([respond], { firstHandshakeDelayMs: 750 });
    const provider = new TTS({ apiKey: 'test-key' });
    const errors: unknown[] = [];
    provider.on('error', (error) => errors.push(error));

    const audio = await synthesize(provider, text, {
      maxRetry: 1,
      retryIntervalMs: 0,
      timeoutMs: 150,
    });

    expect(server.handshakes()).toBe(2);
    expect(server.texts).toEqual([[text]]);
    expect(audio.length).toBeGreaterThan(0);
    expect(errors).toEqual([]);
  });

  it('does not retry a transient handshake failure with maxRetry set to zero', async () => {
    const server = await startServer([respond], { rejectHandshakes: 1 });
    const provider = new TTS({ apiKey: 'test-key' });
    const errors: unknown[] = [];
    provider.on('error', (error) => errors.push(error));

    const audio = await synthesize(provider, text, {
      maxRetry: 0,
      retryIntervalMs: 0,
      timeoutMs: 1000,
    });

    expect(server.handshakes()).toBe(1);
    expect(audio).toEqual([]);
    expect(errors).toEqual([expect.objectContaining({ recoverable: false })]);
  });

  it('does not retry a rejected handshake when the credentials are invalid', async () => {
    const server = await startServer([respond], { rejectHandshakes: 1, rejectionStatus: 401 });
    const provider = new TTS({ apiKey: 'test-key' });
    const errors: unknown[] = [];
    provider.on('error', (error) => errors.push(error));

    expect(await synthesize(provider, text)).toEqual([]);
    expect(server.handshakes()).toBe(1);
    expect(errors).toEqual([expect.objectContaining({ recoverable: false })]);
  });

  it('retries a socket that closes before audio instead of ending the stream', async () => {
    const server = await startServer([(ws) => ws.close(1011), respond]);
    const provider = new TTS({ apiKey: 'test-key' });
    const errors: { recoverable: boolean }[] = [];
    provider.on('error', (error) => errors.push(error));

    const audio = await synthesize(provider, text);

    expect(server.texts).toEqual([[text], [text]]);
    expect(audio.length).toBeGreaterThan(0);
    expect(errors).toEqual([]);
  });

  it('fails without a retry when the socket closes after audio', async () => {
    const server = await startServer([
      (ws, { request_id }) => {
        ws.send(JSON.stringify({ request_id, audio_content: AUDIO }));
        ws.send(JSON.stringify({ request_id, audio_content: AUDIO }), () => ws.close(1011));
      },
      respond,
    ]);
    const provider = new TTS({ apiKey: 'test-key' });
    const errors: { recoverable: boolean }[] = [];
    provider.on('error', (error) => errors.push(error));

    const audio = await synthesize(provider, text);

    expect(server.texts).toEqual([[text]]);
    expect(audio.length).toBeGreaterThan(0);
    expect(errors.map((error) => error.recoverable)).toEqual([false]);
  });

  it('neither retries nor reports an error when the stream is closed mid-request', async () => {
    let received!: () => void;
    const requested = new Promise<void>((resolve) => (received = resolve));
    const server = await startServer([() => received(), respond]);
    const provider = new TTS({ apiKey: 'test-key' });
    const errors: { recoverable: boolean }[] = [];
    provider.on('error', (error) => errors.push(error));
    const stream = provider.stream();
    stream.pushText(text);
    stream.endInput();

    await requested;
    stream.close();
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(server.texts).toEqual([[text]]);
    expect(errors).toEqual([]);
  });

  it.each(['open', 'ended'] as const)(
    'reports a provider error read together with audio, with %s input',
    async (input) => {
      const server = await startServer([
        (ws, { request_id }) => ws.send(JSON.stringify({ request_id, audio_content: AUDIO })),
        respond,
      ]);
      endpoint.coalesced = JSON.stringify({ success: false, error_name: 'InvalidVoice' });
      const provider = new TTS({ apiKey: 'test-key' });
      const errors: { error: Error; recoverable: boolean }[] = [];
      provider.on('error', (error) => errors.push(error));
      const stream = provider.stream();
      try {
        stream.pushText(text);
        if (input === 'ended') stream.endInput();
        else stream.flush();
        for await (const _event of stream) {
          // Drain until the failure closes the output.
        }

        expect(server.texts).toEqual([[text]]);
        expect(errors).toHaveLength(1);
        expect(errors[0]!.recoverable).toBe(false);
        expect(errors[0]!.error.message).toBe('Resemble API error: InvalidVoice');
        expect(errors[0]!.error).not.toBeInstanceOf(APIConnectionError);
        expect(stream.error).toBe(errors[0]!.error);
      } finally {
        stream.close();
      }
    },
  );
});

describe('Resemble ChunkedStream errors', () => {
  const text = 'Please read this whole sentence.';
  const noRetry = { maxRetry: 0, retryIntervalMs: 0, timeoutMs: 1000 };

  async function startRestServer(
    handle: (req: IncomingMessage, res: ServerResponse) => void,
  ): Promise<{ requests: () => number }> {
    let requests = 0;
    restServer = createServer((req, res) => {
      requests++;
      req.resume();
      req.on('end', () => handle(req, res));
    });
    restServer.listen(0, '127.0.0.1');
    await once(restServer, 'listening');
    endpoint.restPort = (restServer.address() as AddressInfo).port;
    return { requests: () => requests };
  }

  async function collect(provider: TTS, connOptions: APIConnectOptions) {
    const stream = provider.synthesize(text, connOptions);
    const audio: tts.SynthesizedAudio[] = [];
    for await (const event of stream) audio.push(event);
    return { audio, error: stream.error };
  }

  it('returns audio for a successful response', async () => {
    await startRestServer((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ success: true, audio_content: AUDIO }));
    });
    const provider = new TTS({ apiKey: 'test-key' });
    const errors: unknown[] = [];
    provider.on('error', (error) => errors.push(error));

    const { audio, error } = await collect(provider, noRetry);

    expect(audio.length).toBeGreaterThan(0);
    expect(audio.at(-1)!.final).toBe(true);
    expect(error).toBeUndefined();
    expect(errors).toEqual([]);
  });

  it('reports an HTTP error status instead of ending without audio', async () => {
    const server = await startRestServer((_req, res) => {
      res.statusCode = 401;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ success: false, message: 'Invalid API token' }));
    });
    const provider = new TTS({ apiKey: 'test-key' });
    const errors: { error: Error; recoverable: boolean }[] = [];
    provider.on('error', (error) => errors.push(error));

    const { audio, error } = await collect(provider, { ...noRetry, maxRetry: 2 });

    expect(audio).toEqual([]);
    expect(server.requests()).toBe(1);
    expect(error).toBeInstanceOf(APIStatusError);
    expect((error as APIStatusError).statusCode).toBe(401);
    expect(error!.message).toBe('Resemble TTS request failed with status 401: Invalid API token');
    expect(errors).toHaveLength(1);
    expect(errors[0]!.error).toBe(error);
    expect(errors[0]!.recoverable).toBe(false);
  });

  it('retries a server error and returns the retry audio', async () => {
    let attempt = 0;
    const server = await startRestServer((_req, res) => {
      attempt++;
      res.setHeader('content-type', 'application/json');
      if (attempt === 1) {
        res.statusCode = 503;
        res.end('{}');
        return;
      }
      res.end(JSON.stringify({ success: true, audio_content: AUDIO }));
    });
    const provider = new TTS({ apiKey: 'test-key' });
    const errors: unknown[] = [];
    provider.on('error', (error) => errors.push(error));

    const { audio, error } = await collect(provider, { ...noRetry, maxRetry: 1 });

    expect(server.requests()).toBe(2);
    expect(audio.length).toBeGreaterThan(0);
    expect(error).toBeUndefined();
    expect(errors).toEqual([]);
  });

  it('reports a failure the API returns in the response body', async () => {
    await startRestServer((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ success: false, issues: ['voice not found'] }));
    });
    const provider = new TTS({ apiKey: 'test-key' });
    const errors: unknown[] = [];
    provider.on('error', (error) => errors.push(error));

    const { audio, error } = await collect(provider, noRetry);

    expect(audio).toEqual([]);
    expect(error).toBeInstanceOf(APIError);
    expect(error!.message).toBe('Resemble API returned failure: voice not found');
    expect(errors).toHaveLength(1);
  });

  it.each(['null', '{"success":false,"issues":"bad voice"}', '<html></html>'])(
    'reports a malformed response body %s as an API error',
    async (responseBody) => {
      await startRestServer((_req, res) => res.end(responseBody));
      const provider = new TTS({ apiKey: 'test-key' });

      const { audio, error } = await collect(provider, noRetry);

      expect(audio).toEqual([]);
      expect(error).toBeInstanceOf(APIError);
    },
  );

  it('reports a connection failure', async () => {
    await startRestServer((req) => req.socket.destroy());
    const provider = new TTS({ apiKey: 'test-key' });
    const errors: unknown[] = [];
    provider.on('error', (error) => errors.push(error));

    const { audio, error } = await collect(provider, noRetry);

    expect(audio).toEqual([]);
    expect(error).toBeInstanceOf(APIConnectionError);
    expect(errors).toHaveLength(1);
  });
});
