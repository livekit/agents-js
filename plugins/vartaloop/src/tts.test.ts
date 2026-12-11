// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  type APIConnectOptions,
  APIConnectionError,
  APIStatusError,
  APITimeoutError,
  DEFAULT_API_CONNECT_OPTIONS,
  tts,
} from '@livekit/agents';
import { STT } from '@livekit/agents-plugin-openai';
import { tts as testTts } from '@livekit/agents-plugins-test';
import { once } from 'node:events';
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';
import { type AddressInfo, type Socket, createServer as createTcpServer } from 'node:net';
import { describe, expect, it } from 'vitest';
import { type WebSocket, WebSocketServer } from 'ws';
import { TagCarry } from './tags.js';
import { TTS, type TTSOptions, _prepareText, _toVartaloopBody } from './tts.js';

const hasVartaloopConfig = Boolean(process.env.VARTALOOP_API_KEY && process.env.OPENAI_API_KEY);

if (hasVartaloopConfig) {
  describe('Vartaloop', async () => {
    await testTts(new TTS(), new STT());
  });
} else {
  describe('Vartaloop', () => {
    it.skip('requires VARTALOOP_API_KEY and OPENAI_API_KEY', () => {});
  });
}

// One 80 ms frame of 24 kHz mono s16le, the size of the server's first binary message.
const FRAME_BYTES = 3840;
const STALE_CHUNK = Buffer.alloc(FRAME_BYTES, 7);

const TEST_TTS_OPTIONS: TTSOptions = {
  model: 'narad',
  voice: 'saanvi',
  expression: 'neutral',
  digits: 'auto',
  raw: false,
  sampleRate: 24000,
  apiKey: 'test-key',
  baseUrl: 'https://api.vartaloop.ai',
  chunkTimeout: 5000,
};

async function startWebSocketServer() {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(wss, 'listening');
  const address = wss.address() as AddressInfo;
  return { wss, baseURL: `http://127.0.0.1:${address.port}` };
}

async function closeWebSocketServer(wss: WebSocketServer): Promise<void> {
  for (const client of wss.clients) {
    client.close();
  }
  await new Promise<void>((resolve) => wss.close(() => resolve()));
}

interface Utterance {
  text: string;
  voice: string;
  request_id: string;
  style?: string;
  [key: string]: unknown;
}

// A minimal Vartaloop TTS WebSocket server: for every utterance it replies with start, two
// binary frames (with a first_audio_ms event between them) and end, all tagged with the
// utterance's request_id. `onUtterance` lets a test override the reply (e.g. to simulate a
// provider failure); return false to suppress the normal reply. `onConnection` runs before any
// utterance arrives.
function serveVartaloop(
  wss: WebSocketServer,
  {
    onUtterance,
    onConnection,
    audio = (n: number) => Buffer.alloc(FRAME_BYTES, n),
  }: {
    onUtterance?: (ws: WebSocket, utterance: Utterance, connectionNumber: number) => boolean;
    onConnection?: (ws: WebSocket, connectionNumber: number) => void;
    audio?: (utteranceNumber: number) => Buffer;
  } = {},
): { connectionCount: () => number; utterances: Utterance[] } {
  let connectionCount = 0;
  const utterances: Utterance[] = [];
  wss.on('connection', (ws) => {
    connectionCount++;
    const connectionNumber = connectionCount;
    onConnection?.(ws, connectionNumber);
    ws.on('message', (raw) => {
      const utterance = JSON.parse(raw.toString()) as Utterance;
      utterances.push(utterance);
      if (onUtterance && !onUtterance(ws, utterance, connectionNumber)) return;
      const requestId = utterance.request_id;
      const n = utterances.length;
      ws.send(JSON.stringify({ type: 'start', request_id: requestId, voice: utterance.voice }));
      ws.send(audio(n), { binary: true });
      ws.send(JSON.stringify({ type: 'first_audio_ms', request_id: requestId, chunk: 0, ms: 40 }));
      ws.send(audio(n), { binary: true });
      ws.send(JSON.stringify({ type: 'end', request_id: requestId, audio_s: 0.16 }));
    });
  });
  return { connectionCount: () => connectionCount, utterances };
}

async function synthesizeTurn(
  vartaloop: TTS,
  texts: string[],
  connOptions?: APIConnectOptions,
): Promise<tts.SynthesizedAudio[]> {
  const stream = vartaloop.stream({ connOptions });
  for (const text of texts) {
    stream.pushText(text);
  }
  stream.endInput();

  try {
    const events: tts.SynthesizedAudio[] = [];
    for await (const event of stream) {
      if (event !== tts.SynthesizeStream.END_OF_STREAM) events.push(event);
    }
    return events;
  } finally {
    stream.close();
  }
}

async function waitFor<T>(promise: Promise<T>, timeoutMs = 1000): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('timed out waiting for promise')), timeoutMs);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function audioOf(events: tts.SynthesizedAudio[]): Buffer {
  return Buffer.concat(
    events.map((event) =>
      Buffer.from(
        event.frame.data.buffer,
        event.frame.data.byteOffset,
        event.frame.data.byteLength,
      ),
    ),
  );
}

describe('Vartaloop request body', () => {
  it('sends only the non-default fields and never the model', () => {
    const body = _toVartaloopBody(TEST_TTS_OPTIONS, 'namaste.', 'req-1');
    expect(body).toEqual({
      text: 'namaste.',
      voice: 'saanvi',
      format: 'pcm16',
      request_id: 'req-1',
      digits: 'auto',
    });
    expect(body).not.toHaveProperty('model');

    const full = _toVartaloopBody(
      {
        ...TEST_TTS_OPTIONS,
        voice: 'sahil',
        expression: 'excited',
        digits: 'mixed',
        speed: 1.2,
        temperature: 0.5,
        seed: 42,
        postfx: false,
        profile: 'telephony',
        raw: true,
      },
      'OTP 4321 hai.',
      'req-2',
    );
    expect(full).toEqual({
      text: 'OTP 4321 hai.',
      voice: 'sahil',
      format: 'pcm16',
      request_id: 'req-2',
      style: 'excited',
      digits: 'mixed',
      speed: 1.2,
      temperature: 0.5,
      seed: 42,
      postfx: false,
      profile: 'telephony',
      raw: true,
    });
    expect(full).not.toHaveProperty('model');

    const defaults = _toVartaloopBody({ ...TEST_TTS_OPTIONS, profile: 'default' }, 'hi.', 'req-3');
    expect(defaults).not.toHaveProperty('profile');
    expect(defaults).not.toHaveProperty('style');
    expect(defaults).not.toHaveProperty('raw');
  });
});

describe('Vartaloop streaming pool', () => {
  it('sends each sentence as its own utterance, in order, and drops stale leftovers', async () => {
    const { wss, baseURL } = await startWebSocketServer();
    const server = serveVartaloop(wss, {
      onConnection: (ws) => {
        // What an interrupted previous turn left on a pooled socket.
        ws.send(JSON.stringify({ type: 'start', request_id: 'stale-request-id' }));
        ws.send(STALE_CHUNK, { binary: true });
        ws.send(JSON.stringify({ type: 'end', request_id: 'stale-request-id' }));
      },
    });

    const vartaloop = new TTS({ apiKey: 'test-key', baseUrl: baseURL });
    try {
      const events = await synthesizeTurn(vartaloop, [
        'Pehla vaakya yahan khatam hota hai. ',
        'Doosra vaakya bhi yahan khatam hota hai.',
      ]);

      expect(server.utterances).toHaveLength(2);
      expect(server.utterances[0]!.text).toBe('Pehla vaakya yahan khatam hota hai.');
      expect(server.utterances[1]!.text).toBe('Doosra vaakya bhi yahan khatam hota hai.');
      expect(server.utterances[0]!.request_id).not.toBe(server.utterances[1]!.request_id);
      expect(server.utterances.every((u) => !('model' in u))).toBe(true);

      const audio = audioOf(events);
      expect(audio).toHaveLength(4 * FRAME_BYTES);
      expect(audio.subarray(0, 2 * FRAME_BYTES).equals(Buffer.alloc(2 * FRAME_BYTES, 1))).toBe(
        true,
      );
      expect(audio.subarray(2 * FRAME_BYTES).equals(Buffer.alloc(2 * FRAME_BYTES, 2))).toBe(true);
      expect(audio.includes(STALE_CHUNK)).toBe(false);
      expect(events.at(-1)!.final).toBe(true);
      expect(events.slice(0, -1).every((event) => !event.final)).toBe(true);
    } finally {
      await vartaloop.close();
      await closeWebSocketServer(wss);
    }
  });

  it('rejects with a retryable APIStatusError when the server is busy (503)', async () => {
    const { wss, baseURL } = await startWebSocketServer();
    serveVartaloop(wss, {
      onUtterance: (ws, utterance) => {
        ws.send(
          JSON.stringify({
            type: 'error',
            request_id: utterance.request_id,
            error: 'all workers busy',
            status: 503,
            retry_after: 2,
          }),
        );
        return false;
      },
    });

    const vartaloop = new TTS({ apiKey: 'test-key', baseUrl: baseURL });
    const errorEvent = once(vartaloop, 'error') as Promise<Parameters<tts.TTSCallbacks['error']>>;
    try {
      const events = await synthesizeTurn(vartaloop, ['busy turn.'], {
        ...DEFAULT_API_CONNECT_OPTIONS,
        maxRetry: 0,
      });
      expect(events).toHaveLength(0);

      const [{ error }] = await errorEvent;
      expect(error).toBeInstanceOf(APIStatusError);
      expect((error as APIStatusError).statusCode).toBe(503);
      expect((error as APIStatusError).retryable).toBe(true);
      expect(error.message).toContain('retry after 2s');
    } finally {
      await vartaloop.close();
      await closeWebSocketServer(wss);
    }
  });

  it('rejects with a non-retryable APIStatusError on a 400', async () => {
    const { wss, baseURL } = await startWebSocketServer();
    serveVartaloop(wss, {
      onUtterance: (ws, utterance) => {
        ws.send(
          JSON.stringify({
            type: 'error',
            request_id: utterance.request_id,
            error: 'unknown style',
            status: 400,
          }),
        );
        return false;
      },
    });

    const vartaloop = new TTS({ apiKey: 'test-key', baseUrl: baseURL });
    const errorEvent = once(vartaloop, 'error') as Promise<Parameters<tts.TTSCallbacks['error']>>;
    try {
      expect(await synthesizeTurn(vartaloop, ['bad turn.'])).toHaveLength(0);

      const [{ error }] = await errorEvent;
      expect(error).toBeInstanceOf(APIStatusError);
      expect((error as APIStatusError).statusCode).toBe(400);
      expect((error as APIStatusError).retryable).toBe(false);
    } finally {
      await vartaloop.close();
      await closeWebSocketServer(wss);
    }
  });

  it('rejects with a retryable APIStatusError when rate limited (429)', async () => {
    const { wss, baseURL } = await startWebSocketServer();
    serveVartaloop(wss, {
      onUtterance: (ws, utterance) => {
        ws.send(
          JSON.stringify({
            type: 'error',
            request_id: utterance.request_id,
            error: 'too many requests',
            status: 429,
          }),
        );
        return false;
      },
    });

    const vartaloop = new TTS({ apiKey: 'test-key', baseUrl: baseURL });
    const errorEvent = once(vartaloop, 'error') as Promise<Parameters<tts.TTSCallbacks['error']>>;
    try {
      expect(await synthesizeTurn(vartaloop, ['busy turn.'])).toHaveLength(0);

      const [{ error }] = await errorEvent;
      expect(error).toBeInstanceOf(APIStatusError);
      expect((error as APIStatusError).statusCode).toBe(429);
      expect((error as APIStatusError).retryable).toBe(true);
    } finally {
      await vartaloop.close();
      await closeWebSocketServer(wss);
    }
  });

  it('applies updateOptions to the next utterance without reconnecting', async () => {
    const { wss, baseURL } = await startWebSocketServer();
    const server = serveVartaloop(wss);

    const vartaloop = new TTS({ apiKey: 'test-key', baseUrl: baseURL });
    try {
      expect(await synthesizeTurn(vartaloop, ['first turn.'])).not.toHaveLength(0);
      expect(server.utterances[0]).toMatchObject({ voice: 'saanvi' });
      expect(server.utterances[0]).not.toHaveProperty('style');

      vartaloop.updateOptions({ voice: 'sahil', expression: 'excited' });
      expect(await synthesizeTurn(vartaloop, ['second turn.'])).not.toHaveLength(0);
      expect(server.utterances[1]).toMatchObject({ voice: 'sahil', style: 'excited' });
      expect(server.connectionCount()).toBe(1);
    } finally {
      await vartaloop.close();
      await closeWebSocketServer(wss);
    }
  });

  it('prewarms and reuses the ready websocket', async () => {
    const { wss, baseURL } = await startWebSocketServer();
    const server = serveVartaloop(wss);
    const connected = once(wss, 'connection');

    const vartaloop = new TTS({ apiKey: 'test-key', baseUrl: baseURL });
    try {
      vartaloop.prewarm();
      await connected;
      expect(await synthesizeTurn(vartaloop, ['prewarmed turn.'])).not.toHaveLength(0);
      expect(server.connectionCount()).toBe(1);
    } finally {
      await vartaloop.close();
      await closeWebSocketServer(wss);
    }
  });

  it('discards the socket when it drops mid-utterance and reconnects for the next turn', async () => {
    const { wss, baseURL } = await startWebSocketServer();
    const server = serveVartaloop(wss, {
      onUtterance: (ws, utterance, connectionNumber) => {
        if (connectionNumber === 1) {
          ws.send(JSON.stringify({ type: 'start', request_id: utterance.request_id }));
          ws.send(Buffer.alloc(FRAME_BYTES, 1), { binary: true });
          setTimeout(() => ws.close(1011, 'mid-speech drop'), 5);
          return false;
        }
        return true;
      },
    });

    const vartaloop = new TTS({ apiKey: 'test-key', baseUrl: baseURL });
    try {
      expect(
        await synthesizeTurn(vartaloop, ['dropping turn.'], {
          ...DEFAULT_API_CONNECT_OPTIONS,
          maxRetry: 0,
        }),
      ).toHaveLength(0);
      expect(await synthesizeTurn(vartaloop, ['recovery turn.'])).not.toHaveLength(0);
      expect(server.connectionCount()).toBe(2);
    } finally {
      await vartaloop.close();
      await closeWebSocketServer(wss);
    }
  });
});

describe('Vartaloop options', () => {
  it('requires an API key', () => {
    const saved = process.env.VARTALOOP_API_KEY;
    delete process.env.VARTALOOP_API_KEY;
    try {
      expect(() => new TTS()).toThrow(/VARTALOOP_API_KEY/);
    } finally {
      if (saved !== undefined) process.env.VARTALOOP_API_KEY = saved;
    }
  });

  it('accepts only 24 kHz output', () => {
    expect(() => new TTS({ apiKey: 'test-key', sampleRate: 16000 })).toThrow(/24000/);
  });

  it('validates speed, temperature, digits and profile', () => {
    expect(() => new TTS({ apiKey: 'test-key', speed: 0.2 })).toThrow(/speed/);
    expect(() => new TTS({ apiKey: 'test-key', temperature: 3 })).toThrow(/temperature/);
    expect(() => new TTS({ apiKey: 'test-key', digits: 'fr' })).toThrow(/digits/);
    expect(() => new TTS({ apiKey: 'test-key', profile: 'studio' })).toThrow(/profile/);
    const vartaloop = new TTS({ apiKey: 'test-key' });
    expect(() => vartaloop.updateOptions({ speed: 2.5 })).toThrow(/speed/);
  });
});

describe('Vartaloop chunked synthesis', () => {
  async function startHttpServer(
    handler: (req: IncomingMessage, body: Record<string, unknown>, res: ServerResponse) => void,
  ) {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () =>
        handler(req, JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>, res),
      );
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address() as AddressInfo;
    return {
      baseURL: `http://127.0.0.1:${address.port}`,
      close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
  }

  async function collect(stream: tts.ChunkedStream): Promise<tts.SynthesizedAudio[]> {
    const events: tts.SynthesizedAudio[] = [];
    for await (const event of stream) events.push(event);
    return events;
  }

  it('posts one utterance and forwards the chunked PCM body as it arrives', async () => {
    let seen: { url?: string; auth?: string; agent?: string; body?: Record<string, unknown> } = {};
    const http = await startHttpServer((req, body, res) => {
      seen = {
        url: req.url,
        auth: req.headers.authorization,
        agent: req.headers['user-agent'],
        body,
      };
      res.writeHead(200, {
        'content-type': 'audio/pcm;rate=24000;channels=1;encoding=signed-integer;bits=16',
        'x-request-id': String(body.request_id),
      });
      res.write(Buffer.alloc(FRAME_BYTES, 3));
      setTimeout(() => res.end(Buffer.alloc(FRAME_BYTES, 4)), 5);
    });

    const vartaloop = new TTS({ apiKey: 'test-key', baseUrl: http.baseURL, voice: 'meera' });
    try {
      const events = await collect(vartaloop.synthesize('Namaste duniya.'));
      expect(seen.url).toBe('/v1/tts');
      expect(seen.auth).toBe('Bearer test-key');
      expect(seen.agent).toMatch(/^agents-plugin-vartaloop\//);
      expect(seen.body).toMatchObject({
        text: 'Namaste duniya.',
        voice: 'meera',
        format: 'pcm16',
        digits: 'auto',
        stream: true,
      });
      expect(seen.body).not.toHaveProperty('model');
      const audio = audioOf(events);
      expect(audio).toHaveLength(2 * FRAME_BYTES);
      expect(audio.subarray(0, FRAME_BYTES).equals(Buffer.alloc(FRAME_BYTES, 3))).toBe(true);
      expect(audio.subarray(FRAME_BYTES).equals(Buffer.alloc(FRAME_BYTES, 4))).toBe(true);
    } finally {
      await vartaloop.close();
      await http.close();
    }
  });

  it('does not retry a body truncated after audio was heard: the error is final', async () => {
    let hits = 0;
    const http = await startHttpServer((_req, _body, res) => {
      hits++;
      res.writeHead(200, { 'content-type': 'audio/pcm;rate=24000;channels=1' });
      // One full 100 ms frame (the byte stream's frame size), then the connection drops.
      res.write(Buffer.alloc(4800, 6));
      setTimeout(() => res.destroy(), 5);
    });

    const vartaloop = new TTS({ apiKey: 'test-key', baseUrl: http.baseURL });
    const errorEvent = once(vartaloop, 'error') as Promise<Parameters<tts.TTSCallbacks['error']>>;
    try {
      const events = await collect(
        vartaloop.synthesize('cut off after a frame.', {
          ...DEFAULT_API_CONNECT_OPTIONS,
          maxRetry: 2,
          retryIntervalMs: 0,
        }),
      );
      expect(events).toHaveLength(1);
      expect(audioOf(events).equals(Buffer.alloc(4800, 6))).toBe(true);
      const [{ error }] = await errorEvent;
      expect(error).toBeInstanceOf(APIConnectionError);
      expect((error as APIConnectionError).retryable).toBe(false);
      expect(hits).toBe(1);
    } finally {
      await vartaloop.close();
      await http.close();
    }
  });

  it('rejects a truncated body with a retryable APIConnectionError', async () => {
    const http = await startHttpServer((_req, _body, res) => {
      res.writeHead(200, { 'content-type': 'audio/pcm;rate=24000;channels=1' });
      res.write(Buffer.alloc(FRAME_BYTES, 5));
      // The connection drops mid-body, before the chunked encoding's terminator.
      setTimeout(() => res.destroy(), 5);
    });

    const vartaloop = new TTS({ apiKey: 'test-key', baseUrl: http.baseURL });
    const errorEvent = once(vartaloop, 'error') as Promise<Parameters<tts.TTSCallbacks['error']>>;
    try {
      await collect(
        vartaloop.synthesize('cut off.', { ...DEFAULT_API_CONNECT_OPTIONS, maxRetry: 0 }),
      );
      const [{ error }] = await errorEvent;
      expect(error).toBeInstanceOf(APIConnectionError);
      expect((error as APIConnectionError).retryable).toBe(true);
    } finally {
      await vartaloop.close();
      await http.close();
    }
  });

  it('turns a non-200 response into an APIStatusError with the status', async () => {
    const http = await startHttpServer((_req, _body, res) => {
      res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '3' });
      res.end(JSON.stringify({ error: 'all workers busy' }));
    });

    const vartaloop = new TTS({ apiKey: 'test-key', baseUrl: http.baseURL });
    const errorEvent = once(vartaloop, 'error') as Promise<Parameters<tts.TTSCallbacks['error']>>;
    try {
      const events = await collect(
        vartaloop.synthesize('busy.', { ...DEFAULT_API_CONNECT_OPTIONS, maxRetry: 0 }),
      );
      expect(events).toHaveLength(0);
      const [{ error }] = await errorEvent;
      expect(error).toBeInstanceOf(APIStatusError);
      expect((error as APIStatusError).statusCode).toBe(503);
      expect((error as APIStatusError).retryable).toBe(true);
      expect(error.message).toContain('all workers busy (retry after 3s)');
    } finally {
      await vartaloop.close();
      await http.close();
    }
  });
});

describe('Vartaloop streaming recovery', () => {
  it('does not retry a 503 once the first sentence was heard: the error is final', async () => {
    const { wss, baseURL } = await startWebSocketServer();
    // The first sentence is served; the server is busy for the second.
    const server = serveVartaloop(wss, {
      onUtterance: (ws, utterance) => {
        if (server.utterances.length === 2) {
          ws.send(
            JSON.stringify({
              type: 'error',
              request_id: utterance.request_id,
              error: 'all workers busy',
              status: 503,
              retry_after: 1,
            }),
          );
          return false;
        }
        return true;
      },
    });

    const vartaloop = new TTS({ apiKey: 'test-key', baseUrl: baseURL });
    const errorEvent = once(vartaloop, 'error') as Promise<Parameters<tts.TTSCallbacks['error']>>;
    try {
      const events = await synthesizeTurn(
        vartaloop,
        ['Pehla vaakya yahan khatam hota hai. ', 'Doosra vaakya bhi yahan khatam hota hai.'],
        { ...DEFAULT_API_CONNECT_OPTIONS, maxRetry: 3, retryIntervalMs: 0 },
      );

      // The first sentence was heard once, in full; no retry re-sent it.
      expect(audioOf(events).equals(Buffer.alloc(2 * FRAME_BYTES, 1))).toBe(true);
      expect(server.connectionCount()).toBe(1);
      expect(server.utterances).toHaveLength(2);

      const [{ error }] = await errorEvent;
      expect(error).toBeInstanceOf(APIStatusError);
      expect((error as APIStatusError).statusCode).toBe(503);
      expect((error as APIStatusError).retryable).toBe(false);
    } finally {
      await vartaloop.close();
      await closeWebSocketServer(wss);
    }
  });

  it('times out a server that goes silent after an utterance was sent', async () => {
    const { wss, baseURL } = await startWebSocketServer();
    serveVartaloop(wss, { onUtterance: () => false });

    const vartaloop = new TTS({ apiKey: 'test-key', baseUrl: baseURL, chunkTimeout: 100 });
    const errorEvent = once(vartaloop, 'error') as Promise<Parameters<tts.TTSCallbacks['error']>>;
    try {
      expect(
        await synthesizeTurn(vartaloop, ['silent turn.'], {
          ...DEFAULT_API_CONNECT_OPTIONS,
          maxRetry: 0,
        }),
      ).toHaveLength(0);
      const [{ error }] = await errorEvent;
      expect(error).toBeInstanceOf(APITimeoutError);
      // The stuck socket was discarded, not pooled; give the close frame a beat to land.
      await waitFor(
        (async () => {
          while (wss.clients.size > 0) await new Promise((r) => setTimeout(r, 5));
        })(),
      );
      expect(wss.clients.size).toBe(0);
    } finally {
      await vartaloop.close();
      await closeWebSocketServer(wss);
    }
  });

  it('applies updateOptions to the next utterance of a stream already running', async () => {
    const { wss, baseURL } = await startWebSocketServer();
    let firstUtteranceSeen: (() => void) | undefined;
    const firstUtterance = new Promise<void>((resolve) => {
      firstUtteranceSeen = resolve;
    });
    const server = serveVartaloop(wss, {
      onUtterance: () => {
        firstUtteranceSeen?.();
        return true;
      },
    });

    const vartaloop = new TTS({ apiKey: 'test-key', baseUrl: baseURL });
    try {
      const stream = vartaloop.stream();
      stream.pushText('Pehla vaakya yahan khatam hota hai. ');
      stream.flush();
      await firstUtterance;
      vartaloop.updateOptions({ voice: 'sahil', expression: 'sad' });
      stream.pushText('Doosra vaakya bhi yahan khatam hota hai.');
      stream.endInput();

      const events: tts.SynthesizedAudio[] = [];
      for await (const event of stream) {
        if (event !== tts.SynthesizeStream.END_OF_STREAM) events.push(event);
      }
      stream.close();

      expect(events).not.toHaveLength(0);
      expect(server.utterances).toHaveLength(2);
      expect(server.utterances[0]).toMatchObject({ voice: 'saanvi' });
      expect(server.utterances[0]).not.toHaveProperty('style');
      expect(server.utterances[1]).toMatchObject({ voice: 'sahil', style: 'sad' });
      expect(server.connectionCount()).toBe(1);
    } finally {
      await vartaloop.close();
      await closeWebSocketServer(wss);
    }
  });

  it('ignores an error event of an utterance that is not ours', async () => {
    const { wss, baseURL } = await startWebSocketServer();
    serveVartaloop(wss, {
      onUtterance: (ws) => {
        ws.send(
          JSON.stringify({
            type: 'error',
            request_id: 'old',
            error: 'engine timeout',
            status: 500,
          }),
        );
        return true;
      },
    });

    const vartaloop = new TTS({ apiKey: 'test-key', baseUrl: baseURL });
    let errored = false;
    vartaloop.on('error', () => {
      errored = true;
    });
    try {
      const events = await synthesizeTurn(vartaloop, ['current turn.'], {
        ...DEFAULT_API_CONNECT_OPTIONS,
        maxRetry: 0,
      });
      expect(audioOf(events)).toHaveLength(2 * FRAME_BYTES);
      expect(errored).toBe(false);
    } finally {
      await vartaloop.close();
      await closeWebSocketServer(wss);
    }
  });
});

describe('Vartaloop partial audio', () => {
  // The byte stream frames audio in 100 ms (4800 B) frames and holds the latest one back until
  // the next arrives, so three 80 ms server frames put exactly one frame on the queue.
  const THREE_SERVER_FRAMES = 3;

  it('does not retry once audio was heard: a drop mid-utterance is final, with no repeat', async () => {
    const { wss, baseURL } = await startWebSocketServer();
    const server = serveVartaloop(wss, {
      onUtterance: (ws, utterance) => {
        ws.send(JSON.stringify({ type: 'start', request_id: utterance.request_id }));
        for (let i = 0; i < THREE_SERVER_FRAMES; i++) {
          ws.send(Buffer.alloc(FRAME_BYTES, 1), { binary: true });
        }
        setTimeout(() => ws.close(1011, 'mid-speech drop'), 5);
        return false;
      },
    });

    const vartaloop = new TTS({ apiKey: 'test-key', baseUrl: baseURL });
    const errorEvent = once(vartaloop, 'error') as Promise<Parameters<tts.TTSCallbacks['error']>>;
    try {
      // Retries are allowed, yet none happens: the audio already heard must not be repeated.
      const events = await synthesizeTurn(vartaloop, ['dropping turn.'], {
        ...DEFAULT_API_CONNECT_OPTIONS,
        maxRetry: 3,
        retryIntervalMs: 0,
      });
      expect(events).toHaveLength(1);
      expect(audioOf(events)).toHaveLength(4800);

      const [{ error }] = await errorEvent;
      expect(error).toBeInstanceOf(APIConnectionError);
      expect((error as APIConnectionError).retryable).toBe(false);
      expect(server.connectionCount()).toBe(1);
      expect(server.utterances).toHaveLength(1);
    } finally {
      await vartaloop.close();
      await closeWebSocketServer(wss);
    }
  });

  it('closes each segment with a final frame under its own segment id', async () => {
    const { wss, baseURL } = await startWebSocketServer();
    serveVartaloop(wss);

    const vartaloop = new TTS({ apiKey: 'test-key', baseUrl: baseURL });
    try {
      const stream = vartaloop.stream();
      stream.pushText('Pehla vaakya yahan khatam hota hai. ');
      stream.flush();
      stream.pushText('Doosra vaakya bhi yahan khatam hota hai.');
      stream.endInput();

      const events: tts.SynthesizedAudio[] = [];
      for await (const event of stream) {
        if (event !== tts.SynthesizeStream.END_OF_STREAM) events.push(event);
      }
      stream.close();

      const segments = [...new Set(events.map((event) => event.segmentId))];
      expect(segments).toHaveLength(2);
      const [first, second] = segments as [string, string];
      const firstEvents = events.filter((event) => event.segmentId === first);
      const secondEvents = events.filter((event) => event.segmentId === second);
      expect(audioOf(firstEvents).equals(Buffer.alloc(2 * FRAME_BYTES, 1))).toBe(true);
      expect(audioOf(secondEvents).equals(Buffer.alloc(2 * FRAME_BYTES, 2))).toBe(true);
      expect(firstEvents.at(-1)!.final).toBe(true);
      expect(firstEvents.slice(0, -1).every((event) => !event.final)).toBe(true);
      expect(secondEvents.at(-1)!.final).toBe(true);
      expect(secondEvents.slice(0, -1).every((event) => !event.final)).toBe(true);
      // The first segment is closed before the second one opens.
      expect(events.indexOf(firstEvents.at(-1)!)).toBeLessThan(events.indexOf(secondEvents[0]!));
    } finally {
      await vartaloop.close();
      await closeWebSocketServer(wss);
    }
  });

  it('reconnects after an error that is not tagged with an utterance', async () => {
    const { wss, baseURL } = await startWebSocketServer();
    let failed = false;
    const server = serveVartaloop(wss, {
      onUtterance: (ws) => {
        if (failed) return true;
        failed = true;
        // The session's own error, not one utterance's: the socket must not be reused.
        ws.send(JSON.stringify({ type: 'error', error: 'upstream closed', status: 500 }));
        return false;
      },
    });

    const vartaloop = new TTS({ apiKey: 'test-key', baseUrl: baseURL });
    try {
      const events = await synthesizeTurn(vartaloop, ['Ek hi vaakya.'], {
        ...DEFAULT_API_CONNECT_OPTIONS,
        maxRetry: 1,
        retryIntervalMs: 0,
      });

      expect(server.connectionCount()).toBe(2);
      expect(audioOf(events)).toHaveLength(2 * FRAME_BYTES);
    } finally {
      await vartaloop.close();
      await closeWebSocketServer(wss);
    }
  });

  it('retries a 503 of the only utterance in flight on the same socket', async () => {
    const { wss, baseURL } = await startWebSocketServer();
    let busy = true;
    const server = serveVartaloop(wss, {
      onUtterance: (ws, utterance) => {
        if (busy) {
          busy = false;
          ws.send(
            JSON.stringify({
              type: 'error',
              request_id: utterance.request_id,
              error: 'all workers busy',
              status: 503,
            }),
          );
          return false;
        }
        return true;
      },
    });

    const vartaloop = new TTS({ apiKey: 'test-key', baseUrl: baseURL });
    try {
      const events = await synthesizeTurn(vartaloop, ['Ek hi vaakya.'], {
        ...DEFAULT_API_CONNECT_OPTIONS,
        maxRetry: 1,
        retryIntervalMs: 0,
      });

      // The server ended only the failed utterance: the retry reuses the healthy socket.
      expect(server.connectionCount()).toBe(1);
      expect(server.utterances.map((u) => u.text)).toEqual(['Ek hi vaakya.', 'Ek hi vaakya.']);
      expect(audioOf(events)).toHaveLength(2 * FRAME_BYTES);
    } finally {
      await vartaloop.close();
      await closeWebSocketServer(wss);
    }
  });

  it('keeps the segment id when a 503 before any audio is retried on a new socket', async () => {
    const { wss, baseURL } = await startWebSocketServer();
    const server = serveVartaloop(wss, {
      onUtterance: (ws, utterance, connectionNumber) => {
        if (connectionNumber === 1) {
          ws.send(
            JSON.stringify({
              type: 'error',
              request_id: utterance.request_id,
              error: 'all workers busy',
              status: 503,
              retry_after: 1,
            }),
          );
          // and the socket goes, so the retry has to open a new one
          ws.terminate();
          return false;
        }
        return true;
      },
    });

    const vartaloop = new TTS({ apiKey: 'test-key', baseUrl: baseURL });
    try {
      const stream = vartaloop.stream({
        connOptions: { ...DEFAULT_API_CONNECT_OPTIONS, maxRetry: 1, retryIntervalMs: 0 },
      });
      stream.pushText('Pehla vaakya yahan khatam hota hai. ');
      stream.flush();
      stream.pushText('Doosra vaakya bhi yahan khatam hota hai.');
      stream.endInput();

      const events: tts.SynthesizedAudio[] = [];
      for await (const event of stream) {
        if (event !== tts.SynthesizeStream.END_OF_STREAM) events.push(event);
      }
      stream.close();

      expect(server.connectionCount()).toBe(2);
      // The first sentence on the first socket (the second segment waits for the first one's
      // audio), then both on the second: the retry starts over because nothing was heard.
      expect(server.utterances.map((u) => u.text)).toEqual([
        'Pehla vaakya yahan khatam hota hai.',
        'Pehla vaakya yahan khatam hota hai.',
        'Doosra vaakya bhi yahan khatam hota hai.',
      ]);

      // Audio once, from the retry (utterances 2 and 3), in two segments with stable ids:
      // the same two ids the first attempt reported, so the user-facing segment sequence is
      // unaffected by the retry.
      const audio = audioOf(events);
      expect(audio).toHaveLength(4 * FRAME_BYTES);
      expect(audio.subarray(0, 2 * FRAME_BYTES).equals(Buffer.alloc(2 * FRAME_BYTES, 2))).toBe(
        true,
      );
      expect(audio.subarray(2 * FRAME_BYTES).equals(Buffer.alloc(2 * FRAME_BYTES, 3))).toBe(true);
      const segments = [...new Set(events.map((event) => event.segmentId))];
      expect(segments).toHaveLength(2);
      expect(events.filter((e) => e.final)).toHaveLength(2);
    } finally {
      await vartaloop.close();
      await closeWebSocketServer(wss);
    }
  });
});

describe('Vartaloop short flushed segment', () => {
  it('releases a flushed sentence as soon as it ends, while the input stays open', async () => {
    const { wss, baseURL } = await startWebSocketServer();
    // One 80 ms frame per utterance: less than the byte stream's 100 ms frame, so the audio
    // only comes out of the flush at the utterance's end.
    serveVartaloop(wss, {
      onUtterance: (ws, utterance) => {
        ws.send(JSON.stringify({ type: 'start', request_id: utterance.request_id }));
        ws.send(Buffer.alloc(FRAME_BYTES, 1), { binary: true });
        ws.send(JSON.stringify({ type: 'end', request_id: utterance.request_id }));
        return false;
      },
    });

    const vartaloop = new TTS({ apiKey: 'test-key', baseUrl: baseURL });
    try {
      const stream = vartaloop.stream();
      stream.pushText('Namaste ji. ');
      stream.flush();

      const first = await waitFor(stream.next(), 200);
      expect(first.done).toBe(false);
      const greeting = first.value as tts.SynthesizedAudio;
      expect(greeting).not.toBe(tts.SynthesizeStream.END_OF_STREAM);
      expect(audioOf([greeting]).equals(Buffer.alloc(FRAME_BYTES, 1))).toBe(true);
      expect(greeting.final).toBe(true);

      stream.pushText('Aap kaise hain aaj?');
      stream.endInput();
      const rest: tts.SynthesizedAudio[] = [];
      for await (const event of stream) {
        if (event !== tts.SynthesizeStream.END_OF_STREAM) rest.push(event);
      }
      stream.close();

      expect(rest).toHaveLength(1);
      expect(rest[0]!.segmentId).not.toBe(greeting.segmentId);
      expect(rest[0]!.final).toBe(true);
    } finally {
      await vartaloop.close();
      await closeWebSocketServer(wss);
    }
  });
});

describe('Vartaloop segment finality', () => {
  it('closes a segment whose last utterance delivered no audio with a silent final marker', async () => {
    const { wss, baseURL } = await startWebSocketServer();
    // The first utterance speaks one 80 ms frame; the second (text that normalises to nothing)
    // is answered with start and end only.
    const server = serveVartaloop(wss, {
      onUtterance: (ws, utterance) => {
        ws.send(JSON.stringify({ type: 'start', request_id: utterance.request_id }));
        if (server.utterances.length === 1) {
          ws.send(Buffer.alloc(FRAME_BYTES, 1), { binary: true });
        }
        ws.send(JSON.stringify({ type: 'end', request_id: utterance.request_id }));
        return false;
      },
    });

    const vartaloop = new TTS({ apiKey: 'test-key', baseUrl: baseURL });
    try {
      const stream = vartaloop.stream();
      // Two sentences of one segment: the first is sent as soon as the second follows it; the
      // second stays in the tokenizer until the input ends.
      stream.pushText(
        'Pehla vaakya yahan khatam hota hai. Doosra vaakya bhi yahan khatam hota hai. ',
      );

      // Sentence 1 ends with nothing pending and its segment still open: released non-final.
      const first = await waitFor(stream.next(), 1000);
      const spoken = first.value as tts.SynthesizedAudio;
      expect(spoken).not.toBe(tts.SynthesizeStream.END_OF_STREAM);
      expect(audioOf([spoken]).equals(Buffer.alloc(FRAME_BYTES, 1))).toBe(true);
      expect(spoken.final).toBe(false);

      stream.endInput();
      const rest: tts.SynthesizedAudio[] = [];
      for await (const event of stream) {
        if (event !== tts.SynthesizeStream.END_OF_STREAM) rest.push(event);
      }
      stream.close();

      expect(server.utterances).toHaveLength(2);
      // Exactly one final frame closes the segment: the 10 ms silent marker.
      expect(rest).toHaveLength(1);
      const marker = rest[0]!;
      expect(marker.segmentId).toBe(spoken.segmentId);
      expect(marker.final).toBe(true);
      expect(marker.frame.samplesPerChannel).toBe(240);
      expect(marker.frame.sampleRate).toBe(24000);
      expect(audioOf([marker]).equals(Buffer.alloc(480))).toBe(true);
    } finally {
      await vartaloop.close();
      await closeWebSocketServer(wss);
    }
  });
});

describe('Vartaloop metrics', () => {
  it('emits metrics for every segment queued before any audio', async () => {
    const { wss, baseURL } = await startWebSocketServer();
    // Hold every reply for a moment, so both segments are queued before the server answers.
    serveVartaloop(wss, {
      onUtterance: (ws, utterance) => {
        const requestId = utterance.request_id;
        setTimeout(() => {
          ws.send(JSON.stringify({ type: 'start', request_id: requestId, voice: utterance.voice }));
          ws.send(Buffer.alloc(FRAME_BYTES, 1), { binary: true });
          ws.send(Buffer.alloc(FRAME_BYTES, 1), { binary: true });
          ws.send(JSON.stringify({ type: 'end', request_id: requestId, audio_s: 0.16 }));
        }, 50);
        return false;
      },
    });

    const vartaloop = new TTS({ apiKey: 'test-key', baseUrl: baseURL });
    const metrics: { charactersCount: number; audioDurationMs: number; ttfbMs: number }[] = [];
    vartaloop.on('metrics_collected', (m) => metrics.push(m));
    const first = 'Pehla vaakya yahan khatam hota hai.';
    const second = 'Doosra vaakya bhi yahan khatam hota hai.';
    try {
      const stream = vartaloop.stream();
      stream.pushText(first);
      stream.flush();
      stream.pushText(second);
      stream.endInput();
      const events: tts.SynthesizedAudio[] = [];
      for await (const event of stream) {
        if (event !== tts.SynthesizeStream.END_OF_STREAM) events.push(event);
      }
      stream.close();

      expect(new Set(events.map((event) => event.segmentId)).size).toBe(2);
      expect(metrics).toHaveLength(2);
      expect(metrics.map((m) => m.charactersCount)).toEqual([first.length, second.length]);
      expect(metrics.map((m) => m.audioDurationMs)).toEqual([160, 160]);
      // Each segment's time to first byte is measured from its own send, not the first one's.
      for (const m of metrics) {
        expect(m.ttfbMs).toBeGreaterThanOrEqual(40);
        expect(m.ttfbMs).toBeLessThan(1000);
      }
    } finally {
      await vartaloop.close();
      await closeWebSocketServer(wss);
    }
  });
});

describe('Vartaloop options while a segment waits', () => {
  it('applies TTS- and stream-level updates made while the next segment waits', async () => {
    const { wss, baseURL } = await startWebSocketServer();
    // Hold the first utterance's reply until released, so the second segment is waiting.
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let firstSeen!: () => void;
    const firstUtterance = new Promise<void>((resolve) => (firstSeen = resolve));
    const server = serveVartaloop(wss, {
      onUtterance: (ws, utterance) => {
        if (server.utterances.length !== 1) return true;
        firstSeen();
        const requestId = utterance.request_id;
        void released.then(() => {
          ws.send(JSON.stringify({ type: 'start', request_id: requestId, voice: utterance.voice }));
          ws.send(Buffer.alloc(FRAME_BYTES, 1), { binary: true });
          ws.send(JSON.stringify({ type: 'end', request_id: requestId, audio_s: 0.08 }));
        });
        return false;
      },
    });

    const vartaloop = new TTS({ apiKey: 'test-key', baseUrl: baseURL });
    try {
      const stream = vartaloop.stream();
      stream.pushText('Pehla vaakya yahan khatam hota hai.');
      stream.flush();
      stream.pushText('Doosra vaakya bhi yahan khatam hota hai.');
      stream.endInput();
      await waitFor(firstUtterance);
      // Give the sender time to reach the second sentence and start waiting.
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(server.utterances).toHaveLength(1);

      vartaloop.updateOptions({ voice: 'sahil' });
      stream.updateOptions({ expression: 'sad' });
      release();

      for await (const event of stream) {
        if (event === tts.SynthesizeStream.END_OF_STREAM) break;
      }
      stream.close();

      expect(server.utterances).toHaveLength(2);
      expect(server.utterances[0]).toMatchObject({ voice: 'saanvi' });
      expect(server.utterances[0]).not.toHaveProperty('style');
      expect(server.utterances[1]).toMatchObject({ voice: 'sahil', style: 'sad' });
    } finally {
      await vartaloop.close();
      await closeWebSocketServer(wss);
    }
  });
});

describe('Vartaloop connection release', () => {
  it('aborts a stalled prewarm handshake instead of waiting for the connect timeout', async () => {
    // Accepts TCP and never answers the WebSocket upgrade. The key is unique, so the test watches
    // its own socket and not a stray reconnect from an earlier test that reused the port.
    const apiKey = `stall-${Math.random().toString(36).slice(2)}`;
    const sockets: Socket[] = [];
    let resolveOurs!: (socket: Socket) => void;
    const ours = new Promise<Socket>((resolve) => (resolveOurs = resolve));
    const server = createTcpServer((socket) => {
      sockets.push(socket);
      let head = '';
      socket.on('data', (chunk) => {
        head += chunk.toString('latin1');
        if (head.includes(apiKey)) resolveOurs(socket);
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;

    const vartaloop = new TTS({ apiKey, baseUrl: `http://127.0.0.1:${port}` });
    try {
      vartaloop.prewarm();
      const socket = await waitFor(ours, 2000);
      const closed: Promise<unknown> = socket.destroyed ? Promise.resolve() : once(socket, 'close');

      const started = performance.now();
      await waitFor(vartaloop.releaseIdleConnections(), 2000);
      expect(performance.now() - started).toBeLessThan(1000);
      await waitFor(closed, 1000);
    } finally {
      await vartaloop.close();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('expressive voices (hx_ Hinglish v5, x_ English (US))', () => {
  const carry = (sentences: string[], expression?: string) => {
    const c = new TagCarry();
    return sentences.map((x) => c.prepare(x, expression)).filter((x) => x !== undefined);
  };

  it('reopens a mood that spans sentences in each of them', () => {
    expect(carry(['<warm> Namaste, swagat hai.', 'Suite taiyaar hai. </warm>', 'Plain.'])).toEqual([
      '<warm> Namaste, swagat hai.',
      '<warm> Suite taiyaar hai. </warm>',
      'Plain.',
    ]);
  });

  it('never sends a tag on its own', () => {
    expect(carry(['<cheerful> Kuch aur?', '</cheerful>'])).toEqual(['<cheerful> Kuch aur?']);
    expect(carry(['Sorry.', '<sighs>', 'Galti humari thi.'])).toEqual([
      'Sorry.',
      '<sighs> Galti humari thi.',
    ]);
    expect(carry(['<warm> Swagat hai.', '</warm> <whispers> Ek raaz?'])).toEqual([
      '<warm> Swagat hai.',
      '<whispers> Ek raaz?',
    ]);
    // other angle brackets are text, and are spoken
    expect(carry(['<button>.'])).toEqual(['<button>.']);
  });

  it('carries the intensity with its mood and keeps a final sound for the end', () => {
    const c = new TagCarry();
    expect(c.prepare('<very> <happy> Jeet gaye!')).toBe('<very> <happy> Jeet gaye!');
    expect(c.prepare('Party kab hai? </happy> <laughs>')).toBe(
      '<very> <happy> Party kab hai? </happy> <laughs>',
    );
    expect(c.prepare('</whispers> <giggles>')).toBeUndefined();
    expect(c.finish()).toBe('<giggles>');
    expect(c.finish()).toBeUndefined();
  });

  it('sends expression as a mood on an expressive voice, never as style', () => {
    const opts: TTSOptions = { ...TEST_TTS_OPTIONS, voice: 'hx_bela', expression: 'whisper' };
    const body = _toVartaloopBody(opts, _prepareText(opts, 'Ek raaz.'), 'r');
    expect(body.style).toBeUndefined();
    expect(body.text).toBe('<whispers> Ek raaz. </whispers>');
    expect(carry(['Hello there.', '<sad> Bad news. </sad>'], 'excited')).toEqual([
      '<excited> Hello there. </excited>',
      '<sad> Bad news. </sad>',
    ]);
    expect(() => new TTS({ apiKey: 'k', voice: 'x_becca', expression: 'glad' })).toThrow();
    const plain: TTSOptions = { ...TEST_TTS_OPTIONS, voice: 'saanvi', expression: 'excited' };
    expect(_toVartaloopBody(plain, 'Hi', 'r').style).toBe('excited');
  });

  it('gives every untagged sentence the expression, even in a shared request', () => {
    expect(
      carry(['<warm> Welcome to our hotel.', '</warm> Your room is ready now.'], 'excited'),
    ).toEqual(['<warm> Welcome to our hotel.', '<excited> Your room is ready now. </excited>']);
    expect(carry(['<sad> Bad news. </sad> Good news too. <laughs> Really!'], 'excited')).toEqual([
      '<sad> Bad news. </sad> <excited> Good news too. <laughs> Really! </excited>',
    ]);
  });

  it('removes the tags for a voice that would read them aloud, and sends romanHindi when off', () => {
    const opts: TTSOptions = { ...TEST_TTS_OPTIONS, voice: 'saanvi' };
    expect(_prepareText(opts, '<warm> Namaste, <laughs> kaise ho? </warm> <b>')).toBe(
      'Namaste, kaise ho? <b>',
    );
    expect(_toVartaloopBody(opts, 'x', 'r').roman_hindi).toBeUndefined();
    expect(_toVartaloopBody({ ...opts, romanHindi: 'off' }, 'x', 'r').roman_hindi).toBe('off');
    expect(() => new TTS({ apiKey: 'k', romanHindi: 'maybe' })).toThrow();
  });

  it('streams a tagged reply as sentences that each carry their mood', async () => {
    const { wss, baseURL } = await startWebSocketServer();
    const server = serveVartaloop(wss);
    const vartaloop = new TTS({ apiKey: 'test-key', baseUrl: baseURL, voice: 'hx_sahil' });
    try {
      const reply =
        '<warm> Namaste, Aurelian mein aapka swagat hai. Aapka suite taiyaar hai. </warm> ' +
        '<whispers> Ek baat bataun? Aaj kuch khaas hai. </whispers> <laughs>';
      const chunks = reply.match(/.{1,7}/gs) ?? [];
      expect((await synthesizeTurn(vartaloop, chunks)).length).toBeGreaterThan(0);
      expect(server.utterances.map((u) => u.text)).toEqual([
        '<warm> Namaste, Aurelian mein aapka swagat hai.',
        '<warm> Aapka suite taiyaar hai.',
        '<whispers> Ek baat bataun?',
        // the tokenizer keeps the short tail with the last sentence
        '<whispers> Aaj kuch khaas hai. </whispers> <laughs>',
      ]);
      expect(server.utterances.every((u) => u.style === undefined)).toBe(true);
    } finally {
      await vartaloop.close();
      await closeWebSocketServer(wss);
    }
  });

  it('speaks a reply of only a sound', async () => {
    const { wss, baseURL } = await startWebSocketServer();
    const server = serveVartaloop(wss);
    const vartaloop = new TTS({ apiKey: 'test-key', baseUrl: baseURL, voice: 'hx_bela' });
    try {
      expect((await synthesizeTurn(vartaloop, ['<laughs>'])).length).toBeGreaterThan(0);
      expect(server.utterances.map((u) => u.text)).toEqual(['<laughs>']);
    } finally {
      await vartaloop.close();
      await closeWebSocketServer(wss);
    }
  });
});
