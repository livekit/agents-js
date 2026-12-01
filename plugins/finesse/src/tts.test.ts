// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  type APIConnectOptions,
  type APIError,
  APIStatusError,
  APITimeoutError,
  DEFAULT_API_CONNECT_OPTIONS,
  tts,
} from '@livekit/agents';
import { STT } from '@livekit/agents-plugin-openai';
import { tts as testTts } from '@livekit/agents-plugins-test';
import { once } from 'node:events';
import { type IncomingMessage, type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { type WebSocket, WebSocketServer } from 'ws';
import { TTS, toFinesseLanguage } from './tts.js';

const hasFinesseConfig = Boolean(
  process.env.FINESSE_API_KEY && process.env.FINESSE_VOICE_ID && process.env.OPENAI_API_KEY,
);

if (hasFinesseConfig) {
  describe('Finesse', async () => {
    await testTts(new TTS({ voice: process.env.FINESSE_VOICE_ID! }), new STT());
  });
} else {
  describe('Finesse', () => {
    it.skip('requires FINESSE_API_KEY, FINESSE_VOICE_ID and OPENAI_API_KEY', () => {});
  });
}

const API_KEY = 'flv_test_key_do_not_log';
const VOICE = '665f1a2b3c4d5e6f7a8b9c0d';
const CHUNK = Buffer.alloc(4800, 1); // 100 ms of 24 kHz s16le
const NO_RETRY: APIConnectOptions = { ...DEFAULT_API_CONNECT_OPTIONS, maxRetry: 0 };

type Frame = Record<string, unknown>;

/**
 * A local server that speaks the Finesse protocol: for each context it sends task_started, then
 * pairs of an audio_chunk event and the binary PCM frame it announces, then task_done once the
 * client finalizes the context.
 */
class FakeFinesse {
  wss!: WebSocketServer;
  http!: Server;
  url = '';
  httpBase = '';
  received: Frame[] = [];
  frameBytes: number[] = [];
  requests: IncomingMessage[] = [];
  offered: (string | undefined)[] = [];
  mintRequests: unknown[] = [];
  mintStatus = 201;
  connections = 0;
  rejectStatus?: number;
  answerFinalize = true;
  handshakeDelayMs = 0;
  onTask?: (ws: WebSocket, ctx: string) => void;

  async start(): Promise<void> {
    // One port serves both the session mint (POST) and the realtime socket (WS upgrade).
    this.http = createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/realtime/sessions') {
        let raw = '';
        req.on('data', (c) => (raw += c));
        req.on('end', () => {
          this.mintRequests.push(JSON.parse(raw || '{}'));
          if (this.mintStatus !== 201) {
            res.writeHead(this.mintStatus, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ code: 'insufficient_credits' }));
            return;
          }
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              data: { url: this.url, token: 'sess_token', protocol: 'finesse.v1' },
            }),
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    this.wss = new WebSocketServer({
      server: this.http,
      handleProtocols: (protocols) => (protocols.has('finesse.v1') ? 'finesse.v1' : false),
      verifyClient: (_info, done) => {
        if (this.rejectStatus) done(false, this.rejectStatus);
        else if (this.handshakeDelayMs) setTimeout(() => done(true), this.handshakeDelayMs);
        else done(true);
      },
    });
    this.http.listen(0, '127.0.0.1');
    await once(this.http, 'listening');
    const port = (this.http.address() as AddressInfo).port;
    this.url = `ws://127.0.0.1:${port}`;
    this.httpBase = `http://127.0.0.1:${port}`;
    this.wss.on('connection', (ws, req) => {
      this.connections++;
      this.requests.push(req);
      this.offered.push(req.headers['sec-websocket-protocol']);
      ws.on('message', (raw, isBinary) => {
        if (isBinary) return;
        const text = raw.toString();
        this.frameBytes.push(Buffer.byteLength(text));
        const msg = JSON.parse(text) as Frame;
        this.received.push(msg);
        const ctx = String(msg.context_id ?? '');
        if (msg.type === 'task_start') {
          if (this.onTask) this.onTask(ws, ctx);
          else answer(ws, ctx);
        }
        if (msg.finalize && this.answerFinalize) {
          ws.send(JSON.stringify({ type: 'task_done', context_id: ctx }));
        }
      });
    });
  }

  types(): string[] {
    return this.received.map((m) => String(m.type));
  }

  async stop(): Promise<void> {
    for (const client of this.wss.clients) client.terminate();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
    await new Promise<void>((resolve) => this.http.close(() => resolve()));
  }
}

const answer = (ws: WebSocket, ctx: string, chunks = 2) => {
  ws.send(JSON.stringify({ type: 'task_started', context_id: ctx, sample_rate: 24000 }));
  for (let i = 0; i < chunks; i++) {
    ws.send(JSON.stringify({ type: 'audio_chunk', context_id: ctx, chunk_index: i }));
    ws.send(CHUNK);
  }
  ws.send(JSON.stringify({ type: 'sentence_done', context_id: ctx }));
};

let server: FakeFinesse;
let finesse: TTS | undefined;

const makeTTS = async (opts: Partial<ConstructorParameters<typeof TTS>[0]> = {}) => {
  server = new FakeFinesse();
  await server.start();
  finesse = new TTS({ apiKey: API_KEY, voice: VOICE, ...opts });
  finesse._wsUrl = server.url;
  return finesse;
};

const makeDirectTTS = async (opts: Partial<ConstructorParameters<typeof TTS>[0]> = {}) => {
  server = new FakeFinesse();
  await server.start();
  finesse = new TTS({ apiKey: API_KEY, voice: VOICE, useDirectSession: true, ...opts });
  // The mint lives on the fake's HTTP base; its response points the socket back at the fake.
  finesse._apiBase = server.httpBase;
  return finesse;
};

afterEach(async () => {
  await finesse?.close();
  finesse = undefined;
  await server?.stop();
});

const collect = async (stream: AsyncIterable<tts.SynthesizedAudio | symbol>): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  for await (const ev of stream) {
    if (ev === tts.SynthesizeStream.END_OF_STREAM) break;
    const audio = ev as tts.SynthesizedAudio;
    chunks.push(
      Buffer.from(
        audio.frame.data.buffer,
        audio.frame.data.byteOffset,
        audio.frame.data.byteLength,
      ),
    );
  }
  return Buffer.concat(chunks);
};

const errorOf = async (t: TTS, run: () => void): Promise<APIError> => {
  const event = once(t, 'error') as Promise<Parameters<tts.TTSCallbacks['error']>>;
  run();
  const [{ error }] = await event;
  return error as APIError;
};

const until = async (check: () => boolean, timeoutMs = 2000) => {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe('configuration', () => {
  it('requires an API key', () => {
    const saved = process.env.FINESSE_API_KEY;
    delete process.env.FINESSE_API_KEY;
    try {
      expect(() => new TTS({ voice: VOICE })).toThrow(/API key/);
    } finally {
      if (saved !== undefined) process.env.FINESSE_API_KEY = saved;
    }
  });

  it('reads the API key from the environment', () => {
    const saved = process.env.FINESSE_API_KEY;
    process.env.FINESSE_API_KEY = 'flv_env';
    try {
      expect(new TTS({ voice: VOICE }).provider).toBe('Finesse');
    } finally {
      if (saved === undefined) delete process.env.FINESSE_API_KEY;
      else process.env.FINESSE_API_KEY = saved;
    }
  });

  it('uses 24 kHz mono and streams', () => {
    const t = new TTS({ apiKey: API_KEY, voice: VOICE });
    expect(t.sampleRate).toBe(24000);
    expect(t.numChannels).toBe(1);
    expect(t.capabilities.streaming).toBe(true);
  });

  it.each([
    [{ voice: '  ' }, /voice/],
    [{ sampleRate: 16000 }, /sampleRate/],
    [{ sampleRate: 96000 }, /sampleRate/],
    [{ numStep: 0 }, /numStep/],
    [{ guidanceScale: 11 }, /guidanceScale/],
    [{ lengthScale: 0 }, /lengthScale/],
    [{ idleFlushMs: 100 }, /idleFlushMs/],
  ])('rejects %o', (opts, match) => {
    expect(() => new TTS({ apiKey: API_KEY, voice: VOICE, ...opts })).toThrow(match);
  });

  it('rejects invalid updates without changing anything', async () => {
    const t = await makeTTS();
    expect(() => t.updateOptions({ voice: 'other', lengthScale: 0 })).toThrow(/lengthScale/);
    const stream = t.stream({ connOptions: NO_RETRY });
    stream.pushText('Hi.');
    stream.endInput();
    await collect(stream);
    expect(server.received[0]!.voice_id).toBe(VOICE);
    expect(server.received[0]!.length_scale).toBeUndefined();
  });

  it.each([
    ['en', 'en'],
    ['hi-IN', 'hi'],
    ['tamil', 'ta'],
    ['ar', 'arb'],
    ['ar-SA', 'arb'],
    ['ar-EG', 'arz'],
    ['ar-AE', 'afb'],
    ['ar-KW', 'afb'],
    ['ne-NP', 'npi'],
    ['no', 'nb'],
    ['or-IN', 'ory'],
    ['arz', 'arz'],
    ['ars', 'ars'],
    ['yue', 'yue'],
    ['mni', 'mni'],
  ])('maps the language %s to %s', (language, expected) => {
    expect(toFinesseLanguage(language)).toBe(expected);
  });
});

describe('streaming', () => {
  it('requests 8 kHz telephony audio as is', async () => {
    const t = await makeTTS({ sampleRate: 8000 });
    expect(t.sampleRate).toBe(8000);
    const stream = t.stream({ connOptions: NO_RETRY });
    stream.pushText('Hello.');
    stream.endInput();
    await collect(stream);
    expect(server.received[0]).toMatchObject({ type: 'task_start', sample_rate: 8000 });
  });

  it('sends text as it arrives and finalizes the context', async () => {
    const t = await makeTTS({ language: 'hi', numStep: 16 });
    const stream = t.stream({ connOptions: NO_RETRY });
    stream.pushText('Hello');
    stream.pushText(' world.');
    stream.flush();
    stream.endInput();

    const audio = await collect(stream);

    expect(audio.equals(Buffer.concat([CHUNK, CHUNK]))).toBe(true);
    expect(server.types()).toEqual(['task_start', 'task_continue', 'task_continue']);
    const [start, more, final] = server.received;
    expect(start).toEqual({
      type: 'task_start',
      context_id: start!.context_id,
      voice_id: VOICE,
      text: 'Hello',
      finalize: false,
      language: 'hi',
      output_format: 's16le',
      sample_rate: 24000,
      num_step: 16,
    });
    expect(more).toEqual({
      type: 'task_continue',
      context_id: start!.context_id,
      text: ' world.',
      finalize: false,
    });
    expect(final).toEqual({
      type: 'task_continue',
      context_id: start!.context_id,
      text: '',
      finalize: true,
    });
    const req = server.requests[0]!;
    expect(req.headers['sec-websocket-protocol']).toBe('finesse.v1');
    expect(req.headers['x-api-key']).toBe(API_KEY);
    expect(String(req.headers['x-finesse-client'])).toMatch(/^livekit-agents-js\//);
  });

  it('waits for real text before opening the context', async () => {
    const t = await makeTTS();
    const stream = t.stream({ connOptions: NO_RETRY });
    stream.pushText('  ');
    stream.pushText('Hi.');
    stream.endInput();
    await collect(stream);
    expect(server.received[0]).toMatchObject({ type: 'task_start', text: '  Hi.' });
  });

  it('sends nothing for a stream without text', async () => {
    const t = await makeTTS();
    const stream = t.stream({ connOptions: NO_RETRY });
    stream.endInput();
    expect((await collect(stream)).length).toBe(0);
    expect(server.received).toEqual([]);
  });

  it('drops audio for other contexts', async () => {
    const t = await makeTTS();
    server.onTask = (ws, ctx) => {
      // The tail of an earlier, cancelled context arrives first on a reused connection.
      ws.send(JSON.stringify({ type: 'audio_chunk', context_id: 'stale' }));
      ws.send(Buffer.alloc(4800, 9));
      ws.send(JSON.stringify({ type: 'task_done', context_id: 'stale' }));
      answer(ws, ctx, 1);
    };
    const stream = t.stream({ connOptions: NO_RETRY });
    stream.pushText('Hi.');
    stream.endInput();
    expect((await collect(stream)).equals(CHUNK)).toBe(true);
  });

  it('reuses one connection across streams', async () => {
    const t = await makeTTS();
    for (const text of ['One.', 'Two.']) {
      const stream = t.stream({ connOptions: NO_RETRY });
      stream.pushText(text);
      stream.endInput();
      await collect(stream);
    }
    expect(server.connections).toBe(1);
    const starts = server.received.filter((m) => m.type === 'task_start');
    expect(starts.map((m) => m.text)).toEqual(['One.', 'Two.']);
    expect(starts[0]!.context_id).not.toBe(starts[1]!.context_id);
  });

  it('cancels the context on the server when the stream is interrupted', async () => {
    const t = await makeTTS();
    let started = false;
    server.onTask = (ws, ctx) => {
      ws.send(JSON.stringify({ type: 'task_started', context_id: ctx }));
      ws.send(JSON.stringify({ type: 'audio_chunk', context_id: ctx }));
      ws.send(CHUNK);
      started = true; // then keep the turn open, as a long reply would
    };
    const stream = t.stream({ connOptions: NO_RETRY });
    stream.pushText('A long reply that the user talks over.');
    await until(() => started);
    stream.close();

    await until(() => server.types().includes('task_cancel'));
    const start = server.received[0]!;
    expect(server.received).toContainEqual({ type: 'task_cancel', context_id: start.context_id });
  });

  it('keeps speaking through a pause in the text longer than the timeout', async () => {
    const t = await makeTTS();
    const stream = t.stream({ connOptions: { ...NO_RETRY, timeoutMs: 50 } });
    stream.pushText('Let me check that for you.');
    setTimeout(() => {
      // e.g. a tool call, well past the 50 ms timeout
      stream.pushText(' Your order shipped today.');
      stream.endInput();
    }, 100);

    const audio = await collect(stream);

    expect(audio.length).toBe(2 * CHUNK.length);
    expect(server.received.map((m) => m.text)).toEqual([
      'Let me check that for you.',
      ' Your order shipped today.',
      '',
    ]);
  });

  it('times out once the input is finalized and the server stalls', async () => {
    const t = await makeTTS();
    server.answerFinalize = false;
    const error = await errorOf(t, () => {
      const stream = t.stream({ connOptions: { ...NO_RETRY, timeoutMs: 50 } });
      stream.pushText('Hello.');
      stream.endInput();
      void collect(stream);
    });
    expect(error).toBeInstanceOf(APITimeoutError);
  });

  it('synthesizes a whole text as one finalized context', async () => {
    const t = await makeTTS();
    const audio = await collect(t.synthesize('Hello there.', NO_RETRY));
    expect(audio.length).toBeGreaterThanOrEqual(2 * CHUNK.length);
    expect(server.types()).toEqual(['task_start', 'task_continue']);
    expect(server.received[0]).toMatchObject({ text: 'Hello there.', finalize: false });
    expect(server.received[1]).toMatchObject({ text: '', finalize: true });
  });

  it.each(['😀', '\u0001', 'नमस्ते'])(
    'splits long %j text into frames under 1 MiB',
    async (char) => {
      const t = await makeTTS();
      const text = char.repeat(200_000).slice(0, 200_000);
      await collect(t.synthesize(text, NO_RETRY));
      expect(server.received.map((m) => m.text).join('')).toBe(text);
      expect(Math.max(...server.frameBytes)).toBeLessThan(1024 * 1024);
    },
  );
});

describe('errors', () => {
  const failWith = async (event: Frame) => {
    const t = await makeTTS();
    server.onTask = (ws, ctx) => ws.send(JSON.stringify({ ...event, context_id: ctx }));
    return errorOf(t, () => {
      const stream = t.stream({ connOptions: NO_RETRY });
      stream.pushText('Hello.');
      stream.endInput();
      void collect(stream);
    });
  };

  it.each([
    [{ type: 'task_failed', code: 'voice_not_found' }, false],
    [{ type: 'error', code: 'insufficient_credits', fatal: true }, false],
    [{ type: 'error', code: 'upstream_closed', fatal: true }, true],
  ])('maps %o to retryable=%s', async (event, retryable) => {
    const error = await failWith(event);
    expect(error).toBeInstanceOf(APIStatusError);
    expect(error.body).toEqual({ code: event.code });
    expect(error.retryable).toBe(retryable);
  });

  it('reports a context the server cancelled', async () => {
    const error = await failWith({ type: 'task_cancelled' });
    expect(error).toBeInstanceOf(APIStatusError);
    expect(error.message).toMatch(/cancelled/);
  });

  it('does not report error codes that are not identifiers', async () => {
    const error = await failWith({ type: 'task_failed', code: 'Hello, this is speech' });
    expect(error.body).toEqual({ code: 'unknown_error' });
    expect(error.message).not.toContain('speech');
  });

  it.each([
    [1000, true],
    [1011, true],
    [1013, true],
    [1008, false],
    [1009, false],
  ])('treats an unexpected close %i as retryable=%s', async (code, retryable) => {
    const t = await makeTTS();
    server.onTask = (ws) => ws.close(code);
    const error = await errorOf(t, () => {
      const stream = t.stream({ connOptions: NO_RETRY });
      stream.pushText('Hello.');
      stream.endInput();
      void collect(stream);
    });
    expect(error).toBeInstanceOf(APIStatusError);
    expect((error as APIStatusError).statusCode).toBe(code);
    expect(error.retryable).toBe(retryable);
  });

  it.each([
    [401, false],
    [429, true],
    [503, true],
  ])('reports a refused handshake %i without the API key', async (status, retryable) => {
    const t = await makeTTS();
    server.rejectStatus = status;
    const error = await errorOf(t, () => {
      const stream = t.stream({ connOptions: NO_RETRY });
      stream.pushText('Hello.');
      stream.endInput();
      void collect(stream);
    });
    expect(error).toBeInstanceOf(APIStatusError);
    expect((error as APIStatusError).statusCode).toBe(status);
    expect(error.retryable).toBe(retryable);
    expect(error.message).not.toContain(API_KEY);
    expect(error.toString()).not.toContain(API_KEY);
  });
});

describe('direct session', () => {
  const BUDGET = 200000;

  it('mints a session and connects with the token as the second subprotocol', async () => {
    const t = await makeDirectTTS();
    const audio = await collect(t.synthesize('Hello there.', NO_RETRY));
    expect(audio.length).toBeGreaterThan(CHUNK.length);
    expect(server.mintRequests).toEqual([{ voice_ids: [VOICE], budget_chars: BUDGET }]);
    // The socket is authed by the token as the second subprotocol, not by the API key.
    expect(server.offered[0]).toContain('sess_token');
    expect(server.requests[0]!.headers['x-api-key']).toBeUndefined();
    expect(server.requests[0]!.headers['x-finesse-client']).toMatch(/^livekit-agents-js\//);
  });

  it('reuses one session across turns', async () => {
    const t = await makeDirectTTS();
    for (const text of ['One.', 'Two.']) await collect(t.synthesize(text, NO_RETRY));
    expect(server.mintRequests.length).toBe(1);
    expect(server.connections).toBe(1);
  });

  it('caps the direct pool lifetime below the server session TTL', async () => {
    const t = await makeDirectTTS();
    await collect(t.synthesize('One.', NO_RETRY));
    // The server ends a direct session ~1h (3_600_000 ms) after it is minted, regardless of use,
    // so the pool must cap the connection below that and not refresh the clock on reuse -- else a
    // connection used often enough never ages out and the server kills it mid-reply.
    const pool = t.poolFor(VOICE) as unknown as {
      maxSessionDuration?: number;
      markRefreshedOnGet: boolean;
    };
    expect(pool.markRefreshedOnGet).toBe(false);
    expect(pool.maxSessionDuration).toBeDefined();
    expect(pool.maxSessionDuration!).toBeGreaterThan(0);
    expect(pool.maxSessionDuration!).toBeLessThan(3_600_000);
  });

  it('re-mints when the voice changes', async () => {
    const t = await makeDirectTTS();
    await collect(t.synthesize('One.', NO_RETRY));
    t.updateOptions({ voice: '221100ffeeddccbbaa998877' });
    await collect(t.synthesize('Two.', NO_RETRY));
    expect(server.mintRequests).toEqual([
      { voice_ids: [VOICE], budget_chars: BUDGET },
      { voice_ids: ['221100ffeeddccbbaa998877'], budget_chars: BUDGET },
    ]);
  });

  it('closes the pool for a voice no longer in use', async () => {
    const OTHER = '221100ffeeddccbbaa998877';
    const t = await makeDirectTTS();
    await collect(t.synthesize('One.', NO_RETRY)); // mints VOICE
    t.updateOptions({ voice: OTHER });
    await collect(t.synthesize('Two.', NO_RETRY)); // mints OTHER, closes the idle VOICE pool
    t.updateOptions({ voice: VOICE });
    await collect(t.synthesize('Three.', NO_RETRY)); // VOICE pool was closed, so it mints again
    expect(server.mintRequests.map((m) => (m as { voice_ids: string[] }).voice_ids[0])).toEqual([
      VOICE,
      OTHER,
      VOICE,
    ]);
    await t.close();
  });

  it("mints for the stream's snapshot voice, not the live one", async () => {
    const t = await makeDirectTTS();
    // The stream snapshots the current voice when it is created...
    const stream = t.synthesize('Hello there.', NO_RETRY);
    // ...and the caller switches voices before it has minted or connected.
    t.updateOptions({ voice: '221100ffeeddccbbaa998877' });
    await collect(stream);
    // The session is minted for the voice the stream snapshotted, so the minted session and the
    // task_start it carries always name the same voice.
    expect(server.mintRequests).toEqual([{ voice_ids: [VOICE], budget_chars: BUDGET }]);
    expect(server.received.find((m) => m.type === 'task_start')!.voice_id).toBe(VOICE);
  });

  it('treats a spent session budget as retryable', async () => {
    const t = await makeDirectTTS();
    server.onTask = (ws, ctx) =>
      ws.send(
        JSON.stringify({
          type: 'error',
          code: 'insufficient_credits',
          fatal: true,
          context_id: ctx,
        }),
      );
    const error = await errorOf(t, () => {
      const stream = t.stream({ connOptions: NO_RETRY });
      stream.pushText('Hello.');
      stream.endInput();
      void collect(stream);
    });
    expect(error).toBeInstanceOf(APIStatusError);
    expect(error.body).toEqual({ code: 'insufficient_credits' });
    // Retryable here (classic mode is not): a new session is minted and the turn continues.
    expect(error.retryable).toBe(true);
  });

  it('surfaces a refused mint without retrying it', async () => {
    const t = await makeDirectTTS();
    server.mintStatus = 402; // the account really is out of credits
    const error = await errorOf(t, () => {
      const stream = t.stream({ connOptions: NO_RETRY });
      stream.pushText('Hello.');
      stream.endInput();
      void collect(stream);
    });
    expect(error).toBeInstanceOf(APIStatusError);
    expect((error as APIStatusError).statusCode).toBe(402);
    expect(error.retryable).toBe(false);
  });

  it('fails before connecting when the mint leaves no time for the handshake', async () => {
    const t = await makeDirectTTS();
    // A mint that spends the whole connect budget leaves 0 ms for the handshake; ws reads
    // handshakeTimeout 0 as "no timeout", so connectDirect must fail rather than open a socket that
    // could hang holding the pool lock.
    (
      t as unknown as {
        mintSession: (timeout: number, voice: string) => Promise<{ url: string; token: string }>;
      }
    ).mintSession = async (timeout) => {
      await new Promise((r) => setTimeout(r, timeout + 10));
      return { url: server.url, token: 'sess_token' };
    };
    await expect(t.connectDirect(50, VOICE)).rejects.toBeInstanceOf(APITimeoutError);
  });

  it('keeps a pool that is switched back to while it is being released', async () => {
    const OTHER = '221100ffeeddccbbaa998877';
    const t = await makeDirectTTS();
    await collect(t.synthesize('One.', NO_RETRY)); // mints + pools VOICE
    const voicePool = t.poolFor(VOICE);
    t.updateOptions({ voice: OTHER }); // VOICE is now evictable...
    // ...but flip back to VOICE (as a prewarm would) while its releaseIdle() is in flight: the
    // window where a fresh connection enters the very pool the sweep is about to drop.
    const realReleaseIdle = voicePool.releaseIdle.bind(voicePool);
    let flipped = false;
    (voicePool as unknown as { releaseIdle: () => Promise<void> }).releaseIdle = async () => {
      await realReleaseIdle();
      if (!flipped) {
        flipped = true;
        t.updateOptions({ voice: VOICE });
      }
    };
    await t.releaseDirect(OTHER);
    // The pool is current again, so the sweep must keep it rather than orphan the new connection.
    expect(t.poolFor(VOICE)).toBe(voicePool);
  });
});

describe('review fixes', () => {
  const RETRY_ONCE: APIConnectOptions = {
    ...DEFAULT_API_CONNECT_OPTIONS,
    maxRetry: 1,
    retryIntervalMs: 0,
  };

  it('replays all of the text on a retry', async () => {
    const t = await makeTTS();
    server.onTask = (ws, ctx) => {
      // The first connection fails after receiving the text; the retry gets a working one.
      if (server.connections === 1) ws.close(1011);
      else answer(ws, ctx);
    };
    const stream = t.stream({ connOptions: RETRY_ONCE });
    stream.pushText('Hello there.');
    stream.endInput();

    const audio = await collect(stream);

    expect(audio.equals(Buffer.concat([CHUNK, CHUNK]))).toBe(true);
    expect(server.connections).toBe(2);
    const starts = server.received.filter((m) => m.type === 'task_start');
    expect(starts.map((m) => m.text)).toEqual(['Hello there.', 'Hello there.']);
  });

  it('does not retry once audio has played, so nothing is spoken twice', async () => {
    const t = await makeTTS();
    server.answerFinalize = false; // the connection drops before the turn finishes
    server.onTask = (ws, ctx) => {
      ws.send(JSON.stringify({ type: 'audio_chunk', context_id: ctx }));
      ws.send(CHUNK);
      ws.send(CHUNK); // a second frame pushes the first one out to the listener
      ws.send(JSON.stringify({ type: 'audio_chunk', context_id: ctx }));
      ws.send(CHUNK);
      setTimeout(() => ws.close(1011), 50);
    };
    const error = await errorOf(t, () => {
      const stream = t.stream({ connOptions: RETRY_ONCE });
      stream.pushText('Hello there.');
      stream.endInput();
      void collect(stream);
    });
    expect(error).toBeInstanceOf(APIStatusError);
    expect(error.retryable).toBe(false);
    expect(server.connections).toBe(1);
  });

  it('survives an idle pooled socket closing, and reconnects for the next reply', async () => {
    const t = await makeTTS();
    const first = t.stream({ connOptions: NO_RETRY });
    first.pushText('One.');
    first.endInput();
    await collect(first);

    // Break the idle pooled socket between replies.
    for (const client of server.wss.clients) client.terminate();
    await new Promise((r) => setTimeout(r, 50));

    const second = t.stream({ connOptions: NO_RETRY });
    second.pushText('Two.');
    second.endInput();
    expect((await collect(second)).length).toBe(2 * CHUNK.length);
    expect(server.connections).toBe(2);
  });

  it('forgets a stream once it is done', async () => {
    const t = await makeTTS();
    const forgotten: unknown[] = [];
    const original = t._forgetStream.bind(t);
    t._forgetStream = (s) => {
      forgotten.push(s);
      original(s);
    };
    const stream = t.stream({ connOptions: NO_RETRY });
    stream.pushText('Hi.');
    stream.endInput();
    await collect(stream);
    await until(() => forgotten.length === 1);
    expect(forgotten[0]).toBe(stream);
  });

  it('stops sending once the turn has failed', async () => {
    const t = await makeTTS();
    server.onTask = (ws, ctx) =>
      ws.send(JSON.stringify({ type: 'task_failed', context_id: ctx, code: 'voice_not_found' }));
    const stream = t.stream({ connOptions: NO_RETRY });
    const error = await errorOf(t, () => {
      stream.pushText('Hello.');
      void collect(stream);
    });
    expect(error.body).toEqual({ code: 'voice_not_found' });
    stream.pushText(' More text after the failure.');
    await new Promise((r) => setTimeout(r, 100));
    expect(server.types()).toEqual(['task_start']);
  });

  it('never splits an emoji between two frames', async () => {
    const t = await makeTTS();
    const text = 'a'.repeat(99_999) + '😀' + 'b'.repeat(10);
    await collect(t.synthesize(text, NO_RETRY));
    const texts = server.received.map((m) => String(m.text));
    expect(texts.join('')).toBe(text);
    for (const chunk of texts.filter((c) => c.length > 0)) {
      const first = chunk.charCodeAt(0);
      const last = chunk.charCodeAt(chunk.length - 1);
      expect(first >= 0xdc00 && first <= 0xdfff).toBe(false);
      expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
    }
  });

  it.each([
    ['idle', 'idle'],
    ['Hello, this is speech', undefined],
  ])('keeps a session_ended reason %j only if it is an identifier', async (reason, kept) => {
    const t = await makeTTS();
    server.onTask = (ws) => ws.send(JSON.stringify({ type: 'session_ended', reason }));
    const error = await errorOf(t, () => {
      const stream = t.stream({ connOptions: NO_RETRY });
      stream.pushText('Hello.');
      stream.endInput();
      void collect(stream);
    });
    expect(error.body).toEqual({ reason: kept });
  });
});

describe('synthesize', () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('reports a failed synthesis on the stream itself', async () => {
    const t = await makeTTS();
    server.onTask = (ws, ctx) =>
      ws.send(JSON.stringify({ type: 'error', context_id: ctx, code: 'voice_not_found' }));
    const errors: unknown[] = [];
    t.on('error', (e) => errors.push(e));
    const stream = t.synthesize('Hello.', NO_RETRY);
    expect((await collect(stream)).length).toBe(0);
    await until(() => stream.error !== undefined);
    expect(stream.error).toBeInstanceOf(APIStatusError);
    expect((stream.error as APIStatusError).retryable).toBe(false);
    expect(errors).toHaveLength(1);
  });

  it('reports usage once per synthesis', async () => {
    const t = await makeTTS();
    let metrics = 0;
    t.on('metrics_collected', () => metrics++);
    await collect(t.synthesize('Hello.', NO_RETRY));
    await sleep(50);
    expect(metrics).toBe(1);
  });

  it('sends nothing for a synthesis cancelled before it starts', async () => {
    const t = await makeTTS();
    const cancel = new AbortController();
    cancel.abort();
    await collect(t.synthesize('Hello.', NO_RETRY, cancel.signal));
    await sleep(50);
    expect(server.types()).not.toContain('task_start');
  });

  it('does not keep a connection that opens after close()', async () => {
    const t = await makeTTS();
    server.handshakeDelayMs = 150;
    const stream = t.stream({ connOptions: NO_RETRY });
    stream.pushText('Hello.');
    stream.endInput();
    await sleep(30); // the handshake is in flight
    await t.close();
    await sleep(300); // it completes after close()
    expect(server.wss.clients.size).toBe(0);
  });

  it('ends a synthesis quietly when the TTS is closed mid-turn', async () => {
    const t = await makeTTS();
    server.answerFinalize = false; // the turn is still running when close() is called
    server.onTask = () => {};
    const errors: unknown[] = [];
    t.on('error', (e) => errors.push(e));
    const stream = t.synthesize('Hello.', { ...NO_RETRY, maxRetry: 2, retryIntervalMs: 0 });
    const done = collect(stream);
    await until(() => server.types().includes('task_start'));
    await t.close();
    await done;
    await sleep(100);
    expect(stream.error).toBeUndefined();
    expect(errors).toHaveLength(0);
    // No retry started after shutdown.
    expect(server.types().filter((type) => type === 'task_start')).toHaveLength(1);
  });

  it('closes the connection of a stream closed before any text, and the next one works', async () => {
    const t = await makeTTS();
    const idle = t.stream({ connOptions: NO_RETRY });
    await until(() => server.connections === 1);
    idle.close();
    // The pool discards a connection whose operation was aborted.
    await until(() => server.wss.clients.size === 0);
    const stream = t.stream({ connOptions: NO_RETRY });
    stream.pushText('Hello.');
    stream.endInput();
    expect((await collect(stream)).length).toBeGreaterThan(0);
    // The stream closed before any text sent nothing.
    expect(server.types().filter((type) => type === 'task_start')).toHaveLength(1);
  });
});
