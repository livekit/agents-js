// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { APIStatusError, initializeLogger } from '@livekit/agents';
import { once } from 'node:events';
import { OpenAI } from 'openai';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as ws from 'ws';
import { ChunkedStream, TTS } from './tts.js';

const endpoint = vi.hoisted(() => ({ url: '' }));
vi.mock('openai/realtime/ws', async () => {
  const { EventEmitter } = await import('node:events');
  const original = await import('ws');
  return {
    OpenAIRealtimeWS: class extends EventEmitter {
      socket = new original.WebSocket(endpoint.url);

      constructor() {
        super();
        this.socket.on('message', (data) => {
          const event = JSON.parse(data.toString()) as Record<string, unknown>;
          this.emit('event', event);
          if (event.type === 'error') this.emit('error', new Error('Realtime error'));
        });
      }

      static async create() {
        return new this();
      }

      send(event: unknown) {
        this.socket.send(JSON.stringify(event));
      }

      close({ code = 1000, reason = 'OK' } = {}) {
        this.socket.close(code, reason);
      }
    },
  };
});

beforeAll(() => {
  initializeLogger({ pretty: false, level: 'silent' });
});

async function collectAudio(stream: ChunkedStream) {
  const audio = [];
  for await (const chunk of stream) {
    audio.push(chunk);
  }
  return audio;
}

const servers = new Set<ws.WebSocketServer>();
async function startServer(
  respond: (socket: ws.WebSocket, messages: Record<string, unknown>[]) => void,
) {
  const server = new ws.WebSocketServer({ host: '127.0.0.1', port: 0 });
  servers.add(server);
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('expected TCP address');
  endpoint.url = `ws://127.0.0.1:${address.port}`;
  const messages: Record<string, unknown>[] = [];
  server.on('connection', (socket) => {
    socket.on('message', (data) => {
      messages.push(JSON.parse(data.toString()) as Record<string, unknown>);
      respond(socket, messages);
    });
  });
  return messages;
}

afterEach(async () => {
  for (const server of servers) {
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  servers.clear();
});

describe('OpenAI TTS sample rates', () => {
  it.each([-1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10.5, NaN, Infinity])(
    'rejects sampleRate %s before synthesis',
    (sampleRate) => {
      expect(() => new TTS({ apiKey: 'test-key', sampleRate })).toThrow(
        'sampleRate must be an integer of at least 10 Hz',
      );
    },
  );

  it.each([
    { name: 'omitted', opts: {}, expectedRate: 24000 },
    { name: 'undefined', opts: { sampleRate: undefined }, expectedRate: 24000 },
    { name: 'minimum', opts: { sampleRate: 10 }, expectedRate: 10 },
    { name: '44.1 kHz', opts: { sampleRate: 44100 }, expectedRate: 44100 },
  ])('preserves PCM and frame metadata for $name sampleRate', async ({ opts, expectedRate }) => {
    const samples = Int16Array.from(
      { length: Math.floor(expectedRate / 10) + 1 },
      (_, i) => i % 32768,
    );
    const client = new OpenAI({
      apiKey: 'test-key',
      fetch: async () => new Response(samples.buffer),
    });
    const tts = new TTS({ ...opts, client, model: 'gpt-4o-mini-tts' });
    const audio = await collectAudio(tts.synthesize('hello'));

    expect(tts.sampleRate).toBe(expectedRate);
    expect(audio.map(({ frame }) => frame.sampleRate)).toEqual([expectedRate, expectedRate]);
    expect(audio.map(({ frame }) => frame.channels)).toEqual([1, 1]);
    expect(audio.flatMap(({ frame }) => [...frame.data])).toEqual([...samples]);
    expect(audio.map(({ final }) => final)).toEqual([false, true]);
    await tts.close();
  });

  it('supports the three-argument ChunkedStream constructor', async () => {
    const tts = new TTS({ apiKey: 'test-key' });
    const samples = new Int16Array(2400);
    const stream = new ChunkedStream(tts, 'hello', Promise.resolve(new Response(samples.buffer)));
    const audio = await collectAudio(stream);

    expect(audio).toHaveLength(1);
    expect(audio[0]?.frame.sampleRate).toBe(24000);
    expect(audio[0]?.frame.samplesPerChannel).toBe(samples.length);
    await tts.close();
  });

  it('preserves connection options and abort signal positions in ChunkedStream', async () => {
    const tts = new TTS({ apiKey: 'test-key', sampleRate: 44100 });
    const samples = new Int16Array(4410);
    const abortController = new AbortController();
    const stream = new ChunkedStream(
      tts,
      'hello',
      Promise.resolve(new Response(samples.buffer)),
      { maxRetry: 0, retryIntervalMs: 0, timeoutMs: 1000 },
      abortController.signal,
    );
    const audio = await collectAudio(stream);

    expect(audio).toHaveLength(1);
    expect(audio[0]?.frame.sampleRate).toBe(44100);
    expect(stream.abortSignal.aborted).toBe(false);
    abortController.abort();
    expect(stream.abortSignal.aborted).toBe(true);
    await tts.close();
  });
});

describe('OpenAI Realtime TTS', () => {
  it.each([24000, 16000])('streams default Realtime PCM at %i Hz', async (sampleRate) => {
    const pcm = Int16Array.from({ length: 4800 }, (_, i) => Math.round(Math.sin(i / 10) * 1000));
    const bytes = Buffer.from(pcm.buffer);
    const messages = await startServer((socket, sent) => {
      if (sent.length !== 2) return;
      socket.send(
        JSON.stringify({
          type: 'response.output_audio.delta',
          response_id: 'resp',
          delta: bytes.subarray(0, 2400).toString('base64'),
        }),
      );
      socket.send(
        JSON.stringify({
          type: 'response.output_audio.delta',
          response_id: 'resp',
          delta: bytes.subarray(2400).toString('base64'),
        }),
      );
      socket.send(
        JSON.stringify({
          type: 'response.done',
          response: {
            id: 'resp',
            status: 'completed',
            usage: { input_tokens: 5, output_tokens: 10 },
          },
        }),
      );
    });
    const provider = new TTS({
      apiKey: 'test',
      voice: 'marin',
      speed: 1.1,
      instructions: 'Speak softly.',
      sampleRate,
    });

    const audio = await collectAudio(
      provider.synthesize('hello', { maxRetry: 0, retryIntervalMs: 0, timeoutMs: 1000 }),
    );
    expect(provider.model).toBe('gpt-realtime-2.1-mini');
    expect(messages[0]).toMatchObject({
      type: 'session.update',
      session: {
        audio: {
          output: {
            format: { type: 'audio/pcm', rate: 24000 },
            voice: 'marin',
            speed: 1.1,
          },
        },
      },
    });
    expect(messages[1]).toMatchObject({
      type: 'response.create',
      response: {
        input: [{ content: [{ type: 'input_text', text: 'hello' }] }],
        instructions: expect.stringContaining('Speak softly.'),
      },
    });
    const samples = audio.flatMap(({ frame }) => [...frame.data]);
    if (sampleRate === 24000) expect(samples).toEqual([...pcm]);
    else expect(samples.some(Boolean)).toBe(true);
    expect(audio.at(-1)?.final).toBe(true);
    await provider.close();
  });

  it.each(['failed', 'incomplete', 'completed'])(
    'rejects a %s Realtime response without audio',
    async (status) => {
      await startServer((socket, sent) => {
        if (sent.length !== 2) return;
        socket.send(
          JSON.stringify({
            type: 'response.done',
            response: { id: 'resp', status, status_details: null },
          }),
        );
      });
      const provider = new TTS({ apiKey: 'test', model: 'gpt-realtime-2.1-mini' });
      const stream = provider.synthesize('hello', {
        maxRetry: 0,
        retryIntervalMs: 0,
        timeoutMs: 1000,
      });
      await collectAudio(stream);
      expect(stream.error).toBeInstanceOf(APIStatusError);
      expect(stream.error?.message).toContain(`status=${status}`);
      await provider.close();
    },
  );

  it.each([
    ['https://compatible.example.com/v1', undefined, 'gpt-4o-mini-tts'],
    ['https://compatible.example.com/v1', 'gpt-realtime-2.1-mini', 'gpt-realtime-2.1-mini'],
    ['https://api.openai.com/v1', 'tts-1', 'tts-1'],
  ])('keeps the Speech API for %s with model %s', async (baseURL, model, expected) => {
    const pcm = new Int16Array(2400);
    const client = new OpenAI({
      apiKey: 'test',
      baseURL,
      fetch: async (_url, init) => {
        expect(JSON.parse(String(init?.body))).toMatchObject({ model: expected });
        return new Response(pcm.buffer);
      },
    });
    const provider = new TTS({ client, ...(model ? { model } : {}) });
    expect(await collectAudio(provider.synthesize('hello'))).toHaveLength(1);
    expect(provider.model).toBe(expected);
    await provider.close();
  });
});
