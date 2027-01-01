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
import { describe, expect, it, vi } from 'vitest';
import { type WebSocket, WebSocketServer } from 'ws';
import { TTS, type TTSOptions, _hasSpeech, _toVartaloopBody } from './tts.js';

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
        romanHindi: 'off',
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
      roman_hindi: 'off',
      raw: true,
    });
    expect(full).not.toHaveProperty('model');

    const defaults = _toVartaloopBody({ ...TEST_TTS_OPTIONS, profile: 'default' }, 'hi.', 'req-3');
    expect(defaults).not.toHaveProperty('profile');
    expect(defaults).not.toHaveProperty('style');
    expect(defaults).not.toHaveProperty('raw');
    expect(defaults).not.toHaveProperty('sample_rate');
    expect(defaults).not.toHaveProperty('roman_hindi');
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
      const cut = await synthesizeTurn(vartaloop, ['dropping turn.'], {
        ...DEFAULT_API_CONNECT_OPTIONS,
        maxRetry: 0,
      });
      expect(cut.some((event) => event.final)).toBe(false);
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

  it('takes 24, 16 or 8 kHz output and sends a lower rate for the server to resample', () => {
    expect(() => new TTS({ apiKey: 'test-key', sampleRate: 44100 })).toThrow(/24000/);
    for (const sampleRate of [16000, 8000]) {
      const vartaloop = new TTS({ apiKey: 'test-key', sampleRate });
      expect(vartaloop.sampleRate).toBe(sampleRate);
      expect(_toVartaloopBody({ ...TEST_TTS_OPTIONS, sampleRate }, 'hi.', 'r')).toHaveProperty(
        'sample_rate',
        sampleRate,
      );
      expect(() => vartaloop.updateOptions({ sampleRate: 24000 })).toThrow(/sampleRate/);
    }
  });

  it('refuses a sampleRate change on a stream, whose audio is framed at the TTS rate', async () => {
    const vartaloop = new TTS({ apiKey: 'test-key' });
    const stream = vartaloop.stream();
    try {
      expect(() => stream.updateOptions({ sampleRate: 8000 })).toThrow(/sampleRate/);
    } finally {
      stream.close();
      await vartaloop.close();
    }
  });

  it('never sends style to an expressive voice, which refuses it', () => {
    for (const voice of ['hx6_bela', 'hx_bela', 'x_becca']) {
      const body = _toVartaloopBody(
        { ...TEST_TTS_OPTIONS, voice, expression: 'whisper' },
        'a.',
        'r',
      );
      expect(body).not.toHaveProperty('style');
    }
    expect(
      _toVartaloopBody({ ...TEST_TTS_OPTIONS, expression: 'whisper' }, 'a.', 'r'),
    ).toHaveProperty('style', 'whisper');
  });

  it('treats punctuation alone as nothing to say', () => {
    expect(_hasSpeech('...')).toBe(false);
    expect(_hasSpeech(' - !')).toBe(false);
    expect(_hasSpeech('Welcome to our hotel.')).toBe(true);
    expect(_hasSpeech('नमस्ते।')).toBe(true);
    expect(_hasSpeech('4321')).toBe(true);
  });

  it('reports the model for metrics', () => {
    expect(new TTS({ apiKey: 'test-key' }).model).toBe('narad');
  });

  it('validates speed, temperature, digits and profile', () => {
    expect(() => new TTS({ apiKey: 'test-key', speed: 0.2 })).toThrow(/speed/);
    expect(() => new TTS({ apiKey: 'test-key', temperature: 3 })).toThrow(/temperature/);
    expect(() => new TTS({ apiKey: 'test-key', digits: 'fr' })).toThrow(/digits/);
    expect(() => new TTS({ apiKey: 'test-key', profile: 'studio' })).toThrow(/profile/);
    expect(() => new TTS({ apiKey: 'test-key', romanHindi: 'on' })).toThrow(/romanHindi/);
    // an unknown expression would be a 400 on every request
    expect(() => new TTS({ apiKey: 'test-key', expression: 'warm' })).toThrow(/expression/);
    const vartaloop = new TTS({ apiKey: 'test-key' });
    expect(() => vartaloop.updateOptions({ speed: 2.5 })).toThrow(/speed/);
    expect(() => vartaloop.updateOptions({ expression: 'warm' })).toThrow(/expression/);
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

  it('passes on the first piece of the body without waiting for the next', async () => {
    let finish = () => {};
    const http = await startHttpServer((_req, _body, res) => {
      res.writeHead(200);
      res.write(Buffer.alloc(FRAME_BYTES, 3));
      finish = () => res.end();
    });
    const vartaloop = new TTS({ apiKey: 'test-key', baseUrl: http.baseURL });
    try {
      const stream = vartaloop.synthesize('Namaste duniya.');
      const first = await waitFor(stream.next());
      finish();
      const events = [first.value as tts.SynthesizedAudio, ...(await collect(stream))];
      expect(audioOf(events).equals(Buffer.alloc(FRAME_BYTES, 3))).toBe(true);
    } finally {
      finish();
      await vartaloop.close();
      await http.close();
    }
  });

  it('does not retry a body truncated after audio was heard: the error is final', async () => {
    let hits = 0;
    const http = await startHttpServer((_req, _body, res) => {
      hits++;
      res.writeHead(200, { 'content-type': 'audio/pcm;rate=24000;channels=1' });
      // 100 ms of audio, then the connection drops.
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
      // Less than one frame, so nothing has been heard yet when the connection drops mid-body.
      res.write(Buffer.alloc(100, 5));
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
  it('does not retry once audio was heard: a drop mid-utterance is final, with no repeat', async () => {
    const { wss, baseURL } = await startWebSocketServer();
    const server = serveVartaloop(wss, {
      onUtterance: (ws, utterance) => {
        ws.send(JSON.stringify({ type: 'start', request_id: utterance.request_id }));
        for (let i = 0; i < 3; i++) ws.send(Buffer.alloc(FRAME_BYTES, 1), { binary: true });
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
      // all of it but the 20 ms that are held back to mark the end
      expect(audioOf(events)).toHaveLength(3 * FRAME_BYTES - 960);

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

  it('goes on with the next sentence when the server breaks one off in the middle', async () => {
    const { wss, baseURL } = await startWebSocketServer();
    const server = serveVartaloop(wss, {
      onUtterance: (ws, { request_id }) => {
        if (server.utterances.length > 1) return true;
        ws.send(JSON.stringify({ type: 'start', request_id }));
        ws.send(Buffer.alloc(FRAME_BYTES, 1), { binary: true });
        ws.send(JSON.stringify({ type: 'error', request_id, status: 500, error: 'frame cap' }));
        return false;
      },
    });
    const vartaloop = new TTS({ apiKey: 'test-key', baseUrl: baseURL });
    try {
      const events = await synthesizeTurn(
        vartaloop,
        ['Your number is 9876543210. ', 'Is that right, or shall I change it?'],
        { ...DEFAULT_API_CONNECT_OPTIONS, maxRetry: 0 },
      );
      // what there is of the first sentence, then the second in full
      expect(
        audioOf(events).equals(
          Buffer.concat([Buffer.alloc(FRAME_BYTES, 1), Buffer.alloc(2 * FRAME_BYTES, 2)]),
        ),
      ).toBe(true);
      expect(server.connectionCount()).toBe(1);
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

describe('Vartaloop first sound', () => {
  it('passes on the first message of a sentence without waiting for the next', async () => {
    const { wss, baseURL } = await startWebSocketServer();
    let finish = () => {};
    serveVartaloop(wss, {
      onUtterance: (ws, { request_id }) => {
        ws.send(JSON.stringify({ type: 'start', request_id }));
        ws.send(Buffer.alloc(FRAME_BYTES, 1), { binary: true });
        finish = () => ws.send(JSON.stringify({ type: 'end', request_id }));
        return false;
      },
    });
    const vartaloop = new TTS({ apiKey: 'test-key', baseUrl: baseURL });
    const stream = vartaloop.stream();
    try {
      stream.pushText('Namaste ji.');
      stream.endInput();
      const first = await waitFor(stream.next());
      finish();
      const events = [first.value as tts.SynthesizedAudio];
      for await (const event of stream) {
        if (event !== tts.SynthesizeStream.END_OF_STREAM) events.push(event);
      }
      expect(audioOf(events).equals(Buffer.alloc(FRAME_BYTES, 1))).toBe(true);
      expect(events.map((event) => event.final)).toEqual([false, false, false, true]);
    } finally {
      stream.close();
      await vartaloop.close();
      await closeWebSocketServer(wss);
    }
  });
});

describe('Vartaloop short flushed segment', () => {
  it('releases a flushed sentence as soon as it ends, while the input stays open', async () => {
    const { wss, baseURL } = await startWebSocketServer();
    // One 80 ms message per utterance. Its last frame is held back until the utterance ends.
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

      const greeting: tts.SynthesizedAudio[] = [];
      while (!greeting.at(-1)?.final) {
        const next = await waitFor(stream.next(), 200);
        expect(next.done).toBe(false);
        expect(next.value).not.toBe(tts.SynthesizeStream.END_OF_STREAM);
        greeting.push(next.value as tts.SynthesizedAudio);
      }
      expect(audioOf(greeting).equals(Buffer.alloc(FRAME_BYTES, 1))).toBe(true);

      stream.pushText('Aap kaise hain aaj?');
      stream.endInput();
      const rest: tts.SynthesizedAudio[] = [];
      for await (const event of stream) {
        if (event !== tts.SynthesizeStream.END_OF_STREAM) rest.push(event);
      }
      stream.close();

      expect(audioOf(rest).equals(Buffer.alloc(FRAME_BYTES, 1))).toBe(true);
      expect(rest[0]!.segmentId).not.toBe(greeting[0]!.segmentId);
      expect(rest.at(-1)!.final).toBe(true);
    } finally {
      await vartaloop.close();
      await closeWebSocketServer(wss);
    }
  });
});

describe('Vartaloop Hindi sentences', () => {
  it('speaks a sentence once its danda is there, and keeps hesitation dots inside it', async () => {
    const { wss, baseURL } = await startWebSocketServer();
    const server = serveVartaloop(wss);
    const vartaloop = new TTS({ apiKey: 'test-key', baseUrl: baseURL });
    const stream = vartaloop.stream();
    try {
      // the reply as an LLM writes it, and it is still writing
      for (const word of 'मुझे लगता है... कि parcel कल पहुँच जाएगा। और delivery'.split(' ')) {
        stream.pushText(`${word} `);
      }
      await vi.waitFor(() => expect(server.utterances).toHaveLength(1), { timeout: 1000 });
      expect(server.utterances[0]!.text).toBe('मुझे लगता है... कि parcel कल पहुँच जाएगा।');

      stream.pushText('free है।');
      stream.endInput();
      await vi.waitFor(() => expect(server.utterances).toHaveLength(2), { timeout: 1000 });
      expect(server.utterances[1]!.text).toBe('और delivery free है।');
    } finally {
      stream.close();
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
      const spoken: tts.SynthesizedAudio[] = [];
      while (audioOf(spoken).length < FRAME_BYTES) {
        const next = await waitFor(stream.next(), 1000);
        expect(next.value).not.toBe(tts.SynthesizeStream.END_OF_STREAM);
        spoken.push(next.value as tts.SynthesizedAudio);
      }
      expect(audioOf(spoken).equals(Buffer.alloc(FRAME_BYTES, 1))).toBe(true);
      expect(spoken.some((event) => event.final)).toBe(false);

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
      expect(marker.segmentId).toBe(spoken[0]!.segmentId);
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

describe('Vartaloop interruption', () => {
  it('stops the server and has the next connection ready', async () => {
    const { wss, baseURL } = await startWebSocketServer();
    const closed: number[] = [];
    const server = serveVartaloop(wss, {
      onConnection: (ws, connectionNumber) => ws.on('close', () => closed.push(connectionNumber)),
      onUtterance: (ws, utterance, connectionNumber) => {
        if (connectionNumber > 1) return true;
        // an utterance that never ends
        ws.send(JSON.stringify({ type: 'start', request_id: utterance.request_id }));
        for (let i = 0; i < 5; i++) ws.send(Buffer.alloc(FRAME_BYTES, 1), { binary: true });
        return false;
      },
    });

    const vartaloop = new TTS({ apiKey: 'test-key', baseUrl: baseURL });
    try {
      const stream = vartaloop.stream();
      stream.pushText('A long answer that is cut short. ');
      stream.flush();
      await waitFor(stream.next());
      stream.close();

      await vi.waitFor(() => expect(server.connectionCount()).toBe(2), { timeout: 1000 });
      expect(closed).toEqual([1]);

      expect(await synthesizeTurn(vartaloop, ['The next answer.'])).not.toHaveLength(0);
      expect(server.connectionCount()).toBe(2); // it did not have to connect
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
