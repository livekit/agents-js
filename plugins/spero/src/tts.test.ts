// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  type APIConnectOptions,
  APIError,
  APIStatusError,
  APITimeoutError,
  DEFAULT_API_CONNECT_OPTIONS,
  tts,
} from '@livekit/agents';
import { once } from 'node:events';
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { TTS_MAX_STREAM_CHARS, TTS_STREAMING_SAMPLE_RATE } from './models.js';
import { TTS, _buildSperoTtsPayload, _splitTextForStreaming } from './tts.js';

interface ReceivedRequest {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: Record<string, unknown>;
}

const serversToClose: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(serversToClose.splice(0).map((close) => close()));
});

async function startTtsServer(
  handler: (req: ReceivedRequest, res: ServerResponse) => void,
): Promise<{ baseUrl: string; requests: ReceivedRequest[] }> {
  const requests: ReceivedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const parsed: ReceivedRequest = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
      };
      requests.push(parsed);
      handler(parsed, res);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  serversToClose.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { baseUrl: `http://127.0.0.1:${port}/v1`, requests };
}

function makePcmBuffer(samples: number, value = 42): Buffer {
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    buf.writeInt16LE(value, i * 2);
  }
  return buf;
}

function makeWavBuffer(pcm: Buffer, sampleRate = 24000): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.byteLength, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.byteLength, 40);
  return Buffer.concat([header, pcm]);
}

describe('Spero TTS options, payload, and text chunking', () => {
  it('requires an API key', () => {
    const prev = process.env.SPERO_API_KEY;
    delete process.env.SPERO_API_KEY;
    try {
      expect(() => new TTS()).toThrow('SPERO_API_KEY');
    } finally {
      if (prev !== undefined) process.env.SPERO_API_KEY = prev;
    }
  });

  it('uses expected defaults and supports public voices spero-f1 and spero-m1', () => {
    const female = new TTS({ apiKey: 'test-key' });
    expect(female.label).toBe('spero.TTS');
    expect(female.model).toBe('spero-v1');
    expect(female.provider).toBe('Spero');
    expect(female.sampleRate).toBe(TTS_STREAMING_SAMPLE_RATE);
    expect(female.numChannels).toBe(1);
    expect(female.capabilities.streaming).toBe(true);

    const male = new TTS({ apiKey: 'test-key', voice: 'spero-m1' });
    expect(male.sampleRate).toBe(24000);
  });

  it('validates speed and sampleRate bounds', () => {
    expect(() => new TTS({ apiKey: 'test-key', speed: 0.8 })).toThrow('speed');
    expect(() => new TTS({ apiKey: 'test-key', speed: 1.2 })).toThrow('speed');
    expect(() => new TTS({ apiKey: 'test-key', sampleRate: 44100 as 24000 })).toThrow('sampleRate');
    expect(() => new TTS({ apiKey: 'test-key', sampleRate: 16000, stream: true })).toThrow(
      'streaming TTS only supports sampleRate 24000',
    );
    expect(
      () => new TTS({ apiKey: 'test-key', sampleRate: 16000, speed: 1.05, stream: false }),
    ).not.toThrow();
  });

  it('omits speed and sample_rate when stream is true, includes them when stream is false', () => {
    const spero = new TTS({ apiKey: 'test-key' });
    const streamPayload = _buildSperoTtsPayload(
      {
        apiKey: 'test-key',
        baseUrl: 'https://api.spero.audio/v1',
        model: 'spero-v1',
        voice: 'spero-f1',
        responseFormat: 'pcm',
        stream: true,
        speed: 1.05,
        sampleRate: 24000,
        sentenceTokenizer: spero.synthesize('a').inputText as never,
        zeroDataRetention: false,
      },
      'Hello world.',
      true,
    );
    expect(streamPayload).toEqual({
      model: 'spero-v1',
      input: 'Hello world.',
      voice: 'spero-f1',
      response_format: 'pcm',
      stream: true,
    });
    expect(streamPayload).not.toHaveProperty('speed');
    expect(streamPayload).not.toHaveProperty('sample_rate');

    const filePayload = _buildSperoTtsPayload(
      {
        apiKey: 'test-key',
        baseUrl: 'https://api.spero.audio/v1',
        model: 'spero-v1',
        voice: 'spero-m1',
        responseFormat: 'pcm',
        stream: false,
        speed: 1.05,
        sampleRate: 16000,
        sentenceTokenizer: spero.synthesize('a').inputText as never,
        zeroDataRetention: false,
      },
      'Hello world.',
      false,
    );
    expect(filePayload).toEqual({
      model: 'spero-v1',
      input: 'Hello world.',
      voice: 'spero-m1',
      response_format: 'pcm',
      stream: false,
      speed: 1.05,
      sample_rate: 16000,
    });
  });

  it('splits multi-paragraph and >600-char text into <=600-char single-paragraph chunks', () => {
    const longParagraph = Array.from(
      { length: 30 },
      (_, i) => `Sentence number ${i + 1} is here.`,
    ).join(' ');
    const input = `First paragraph.\n\n${longParagraph}\nLast paragraph.`;
    const chunks = _splitTextForStreaming(input);

    expect(chunks.length).toBeGreaterThan(3);
    expect(chunks[0]).toBe('First paragraph.');
    expect(chunks[chunks.length - 1]).toBe('Last paragraph.');
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(TTS_MAX_STREAM_CHARS);
      expect(chunk).not.toMatch(/[\r\n]/);
    }
  });
});

describe('Spero TTS streaming and synthesize()', () => {
  it('streams 24 kHz PCM frames via SynthesizeStream and marks only the final frame', async () => {
    const pcm = makePcmBuffer(2400); // 100ms at 24 kHz
    const { baseUrl, requests } = await startTtsServer((_req, res) => {
      res.writeHead(200, {
        'content-type': 'audio/pcm',
        'x-request-id': 'req_tts_1',
      });
      res.write(pcm.subarray(0, 1200));
      res.end(pcm.subarray(1200));
    });

    const spero = new TTS({
      apiKey: 'tts-secret',
      baseUrl,
      voice: 'spero-m1',
      zeroDataRetention: true,
    });

    const stream = spero.stream();
    stream.pushText('Hello from Spero! ');
    stream.pushText('How are you today?');
    stream.endInput();

    const frames: tts.SynthesizedAudio[] = [];
    let sawEndOfStream = false;
    for await (const ev of stream) {
      if (ev === tts.SynthesizeStream.END_OF_STREAM) {
        sawEndOfStream = true;
      } else {
        frames.push(ev);
      }
    }

    expect(sawEndOfStream).toBe(true);
    expect(frames.length).toBeGreaterThanOrEqual(2);
    expect(frames.slice(0, -1).every((f) => f.final === false)).toBe(true);
    expect(frames[frames.length - 1]!.final).toBe(true);

    const totalSamples = frames.reduce((acc, f) => acc + f.frame.samplesPerChannel, 0);
    expect(totalSamples).toBe(2400);
    expect(frames[0]!.frame.sampleRate).toBe(24000);
    expect(frames[0]!.frame.channels).toBe(1);

    expect(requests.length).toBeGreaterThanOrEqual(1);
    const firstReq = requests[0]!;
    expect(firstReq.method).toBe('POST');
    expect(firstReq.url).toBe('/v1/audio/speech');
    expect(firstReq.headers.authorization).toBe('Bearer tts-secret');
    expect(firstReq.headers['x-data-retention']).toBe('zero');
    expect(firstReq.body).toMatchObject({
      model: 'spero-v1',
      voice: 'spero-m1',
      response_format: 'pcm',
      stream: true,
    });
    expect(firstReq.body).not.toHaveProperty('speed');
    expect(firstReq.body).not.toHaveProperty('sample_rate');
  });

  it('synthesizes long multi-paragraph text via ChunkedStream and collects PCM frames', async () => {
    const pcmPerChunk = makePcmBuffer(1200);
    const { baseUrl, requests } = await startTtsServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'audio/pcm' });
      res.end(pcmPerChunk);
    });

    const spero = new TTS({ apiKey: 'test-key', baseUrl });
    const longText = `${'A'.repeat(500)}.\n\n${'B'.repeat(500)}.`;
    const audio = await spero.synthesize(longText).collect();

    expect(requests).toHaveLength(2);
    expect(requests[0]!.body.input).toBe(`${'A'.repeat(500)}.`);
    expect(requests[1]!.body.input).toBe(`${'B'.repeat(500)}.`);
    expect(audio.sampleRate).toBe(24000);
    expect(audio.samplesPerChannel).toBe(2400);
  });

  it('supports file mode (stream: false) with speed and sample_rate and strips WAV header when wav is requested', async () => {
    const pcm = makePcmBuffer(1600, 77); // 100ms at 16 kHz
    const wav = makeWavBuffer(pcm, 16000);
    const { baseUrl, requests } = await startTtsServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'audio/wav' });
      res.end(wav);
    });

    const spero = new TTS({
      apiKey: 'test-key',
      baseUrl,
      stream: false,
      responseFormat: 'wav',
      speed: 1.05,
      sampleRate: 16000,
    });

    const audio = await spero.synthesize('Testing file mode.').collect();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.body).toEqual({
      model: 'spero-v1',
      input: 'Testing file mode.',
      voice: 'spero-f1',
      response_format: 'wav',
      stream: false,
      speed: 1.05,
      sample_rate: 16000,
    });
    expect(audio.sampleRate).toBe(16000);
    expect(audio.samplesPerChannel).toBe(1600);
    expect(audio.data[0]).toBe(77);
  });

  it('retries transient 503 errors before emitting audio, and fails cleanly on 401', async () => {
    let attempts = 0;
    const pcm = makePcmBuffer(480);
    const { baseUrl } = await startTtsServer((_req, res) => {
      attempts++;
      if (attempts === 1) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'temporarily unavailable' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'audio/pcm' });
      res.end(pcm);
    });

    const fastRetry: APIConnectOptions = { maxRetry: 1, retryIntervalMs: 0, timeoutMs: 5000 };
    const spero = new TTS({ apiKey: 'test-key', baseUrl });
    const stream = spero.stream({ connOptions: fastRetry });
    stream.pushText('Retry test.');
    stream.endInput();

    const events: tts.SynthesizedAudio[] = [];
    for await (const ev of stream) {
      if (ev !== tts.SynthesizeStream.END_OF_STREAM) events.push(ev);
    }
    expect(attempts).toBe(2);
    expect(events.length).toBeGreaterThan(0);

    const { baseUrl: authFailUrl } = await startTtsServer((_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid key' }));
    });
    const badSpero = new TTS({ apiKey: 'secret-bad-key', baseUrl: authFailUrl });
    const errPromise = once(badSpero, 'error') as Promise<Parameters<tts.TTSCallbacks['error']>>;
    const badStream = badSpero.stream({
      connOptions: { ...DEFAULT_API_CONNECT_OPTIONS, maxRetry: 2, retryIntervalMs: 0 },
    });
    badStream.pushText('Auth fail.');
    badStream.endInput();
    for await (const _ of badStream) {
      // drain
    }
    const [{ error }] = await errPromise;
    expect(error).toBeInstanceOf(APIStatusError);
    expect((error as APIStatusError).statusCode).toBe(401);
    expect(error.message).not.toContain('secret-bad-key');
  });

  it('surfaces APITimeoutError when server stalls past timeoutMs', async () => {
    const { baseUrl } = await startTtsServer((_req, _res) => {
      // intentionally never respond
    });

    const spero = new TTS({ apiKey: 'test-key', baseUrl });
    const errPromise = once(spero, 'error') as Promise<Parameters<tts.TTSCallbacks['error']>>;
    const stream = spero.stream({
      connOptions: { maxRetry: 0, retryIntervalMs: 0, timeoutMs: 80 },
    });
    stream.pushText('Timeout test.');
    stream.endInput();
    for await (const _ of stream) {
      // drain
    }
    const [{ error }] = await errPromise;
    expect(error).toBeInstanceOf(APIError);
    expect(error).toBeInstanceOf(APITimeoutError);
  });

  it('retries later SynthesizeStream chunks on transient 503 without replaying earlier chunks', async () => {
    const pcmFirst = makePcmBuffer(960, 11); // 40ms (2 frames) at 24 kHz
    const pcmSecond = makePcmBuffer(960, 22); // 40ms (2 frames) at 24 kHz
    let secondAttempts = 0;

    const { baseUrl, requests } = await startTtsServer((req, res) => {
      const input = String(req.body.input ?? '');
      if (input.includes('First')) {
        res.writeHead(200, { 'content-type': 'audio/pcm' });
        res.end(pcmFirst);
        return;
      }
      secondAttempts++;
      if (secondAttempts === 1) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'temporarily unavailable' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'audio/pcm' });
      res.end(pcmSecond);
    });

    const spero = new TTS({ apiKey: 'test-key', baseUrl });
    const stream = spero.stream({
      connOptions: { maxRetry: 1, retryIntervalMs: 0, timeoutMs: 5000 },
    });
    stream.pushText('First sentence is long enough to emit. ');
    stream.pushText('Second sentence is also long enough.');
    stream.endInput();

    const frames: tts.SynthesizedAudio[] = [];
    for await (const ev of stream) {
      if (ev !== tts.SynthesizeStream.END_OF_STREAM) frames.push(ev);
    }

    expect(requests).toHaveLength(3);
    expect(secondAttempts).toBe(2);
    expect(frames).toHaveLength(4);
    expect(frames[0]!.frame.data[0]).toBe(11);
    expect(frames[1]!.frame.data[0]).toBe(11);
    expect(frames[2]!.frame.data[0]).toBe(22);
    expect(frames[3]!.frame.data[0]).toBe(22);
    expect(frames.slice(0, -1).every((f) => f.final === false)).toBe(true);
    expect(frames[3]!.final).toBe(true);
  });

  it('discards held frame from failed chunk attempt while preserving prior chunk held frame in resume mode', async () => {
    const pcmFirst = makePcmBuffer(480, 11); // 1 frame (20ms) held at end of chunk 1
    const pcmBadChunk = makePcmBuffer(480, 99); // 1 frame (20ms) held before chunk 2 drops
    const pcmSecond = makePcmBuffer(960, 22); // 2 frames (40ms) on chunk 2 retry
    let secondAttempts = 0;

    const { baseUrl, requests } = await startTtsServer((req, res) => {
      const input = String(req.body.input ?? '');
      if (input.includes('First')) {
        res.writeHead(200, { 'content-type': 'audio/pcm' });
        res.end(pcmFirst);
        return;
      }
      secondAttempts++;
      if (secondAttempts === 1) {
        res.writeHead(200, { 'content-type': 'audio/pcm' });
        res.write(pcmBadChunk, () => {
          setTimeout(() => res.destroy(), 10);
        });
        return;
      }
      res.writeHead(200, { 'content-type': 'audio/pcm' });
      res.end(pcmSecond);
    });

    const spero = new TTS({ apiKey: 'test-key', baseUrl });
    const stream = spero.stream({
      connOptions: { maxRetry: 1, retryIntervalMs: 0, timeoutMs: 5000 },
    });
    stream.pushText('First sentence is long enough to emit. ');
    stream.pushText('Second sentence is also long enough.');
    stream.endInput();

    const frames: tts.SynthesizedAudio[] = [];
    for await (const ev of stream) {
      if (ev !== tts.SynthesizeStream.END_OF_STREAM) frames.push(ev);
    }

    expect(requests).toHaveLength(3);
    expect(frames).toHaveLength(3);
    expect(frames.map((f) => f.frame.data[0])).toEqual([11, 22, 22]);
    expect(frames.map((f) => f.final)).toEqual([false, false, true]);
  });

  it('does not retry a later SynthesizeStream chunk once its own frames reached output', async () => {
    const pcmFirst = makePcmBuffer(960, 11);
    const pcmBadChunk = makePcmBuffer(960, 99); // 2 frames -> first 99 frame reaches output
    let secondAttempts = 0;

    const { baseUrl, requests } = await startTtsServer((req, res) => {
      const input = String(req.body.input ?? '');
      if (input.includes('First')) {
        res.writeHead(200, { 'content-type': 'audio/pcm' });
        res.end(pcmFirst);
        return;
      }
      secondAttempts++;
      res.writeHead(200, { 'content-type': 'audio/pcm' });
      res.write(pcmBadChunk, () => {
        setTimeout(() => res.destroy(), 10);
      });
    });

    const spero = new TTS({ apiKey: 'test-key', baseUrl });
    const errPromise = once(spero, 'error') as Promise<Parameters<tts.TTSCallbacks['error']>>;
    const stream = spero.stream({
      connOptions: { maxRetry: 1, retryIntervalMs: 0, timeoutMs: 5000 },
    });
    stream.pushText('First sentence is long enough to emit. ');
    stream.pushText('Second sentence is also long enough.');
    stream.endInput();

    const frames: tts.SynthesizedAudio[] = [];
    for await (const ev of stream) {
      if (ev !== tts.SynthesizeStream.END_OF_STREAM) frames.push(ev);
    }
    const [{ error }] = await errPromise;

    expect(requests).toHaveLength(2);
    expect(secondAttempts).toBe(1);
    expect(error).toBeInstanceOf(APIError);
    expect((error as APIError).retryable).toBe(false);
    expect(frames.map((f) => f.frame.data[0])).toEqual([11, 11, 99]);
  });

  it('keeps stream-wide replay guard for ChunkedStream when a later chunk fails with 503', async () => {
    const pcmFirst = makePcmBuffer(960, 11);
    let secondAttempts = 0;

    const { baseUrl, requests } = await startTtsServer((req, res) => {
      const input = String(req.body.input ?? '');
      if (input.startsWith('A')) {
        res.writeHead(200, { 'content-type': 'audio/pcm' });
        res.end(pcmFirst);
        return;
      }
      secondAttempts++;
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'temporarily unavailable' }));
    });

    const spero = new TTS({ apiKey: 'test-key', baseUrl });
    const errPromise = once(spero, 'error') as Promise<Parameters<tts.TTSCallbacks['error']>>;
    const longText = `${'A'.repeat(500)}.\n\n${'B'.repeat(500)}.`;
    const stream = spero.synthesize(longText, {
      maxRetry: 1,
      retryIntervalMs: 0,
      timeoutMs: 5000,
    });

    const frames: tts.SynthesizedAudio[] = [];
    for await (const ev of stream) {
      frames.push(ev);
    }
    const [{ error }] = await errPromise;

    expect(requests).toHaveLength(2);
    expect(secondAttempts).toBe(1);
    expect(error).toBeInstanceOf(APIStatusError);
    expect((error as APIStatusError).statusCode).toBe(503);
    expect((error as APIStatusError).retryable).toBe(false);
    expect(frames.length).toBeGreaterThan(0);
  });
});
