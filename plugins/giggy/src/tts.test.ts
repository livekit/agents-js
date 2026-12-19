// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { DEFAULT_API_CONNECT_OPTIONS, initializeLogger } from '@livekit/agents';
import { getEventListeners, once } from 'node:events';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { TTS } from './tts.js';

initializeLogger({ level: 'silent' });
const voice = '00000000-0000-4000-8000-000000000001';
const providers: TTS[] = [];
const servers: Server[] = [];
const options = { apiKey: 'fixture-key-not-a-real-secret', voice };

async function fixture(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler);
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const provider = new TTS({ ...options, baseURL });
  providers.push(provider);
  return { provider, baseURL, server };
}

async function drain(provider: TTS, timeoutMs = 1000) {
  const errors: Error[] = [];
  provider.on('error', (event) => errors.push(event.error));
  const stream = provider.synthesize('Fixture text', {
    ...DEFAULT_API_CONNECT_OPTIONS,
    timeoutMs,
    maxRetry: 9,
  });
  const packets = [];
  for await (const packet of stream) packets.push(packet);
  await stream.waitClosed();
  return { stream, packets, errors };
}

afterEach(async () => {
  await Promise.all(providers.splice(0).map((provider) => provider.close()));
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

describe('Giggy configuration', () => {
  it.each([NaN, Infinity, 0, 0.24, 4.01])('rejects invalid speed %s', (speed) => {
    expect(() => new TTS({ ...options, speed })).toThrow('speed');
  });
  it.each([
    'http://example.com/v1',
    'https://example.com/v2',
    'https://user:password@example.com/v1',
    'https://example.com/v1?x=1',
    'https://example.com/v1#fragment',
    'file:///v1',
  ])('rejects unsafe base %s', (baseURL) => {
    expect(() => new TTS({ ...options, baseURL })).toThrow('baseURL');
  });
  it('requires credentials, a real voice identifier and complete text', () => {
    expect(() => new TTS({ ...options, apiKey: '' })).toThrow('API key');
    expect(() => new TTS({ ...options, voice: 'invented' })).toThrow('UUID');
    const provider = new TTS(options);
    providers.push(provider);
    expect(() => provider.synthesize(' ')).toThrow('text');
    expect(() => provider.stream()).toThrow('complete text');
    expect(provider.capabilities).toEqual({ streaming: false, alignedTranscript: false });
    expect(provider.model).toBe('giggyspeech');
    expect(provider.provider).toBe('Giggy');
    expect(() =>
      provider.synthesize('hello', { ...DEFAULT_API_CONNECT_OPTIONS, timeoutMs: NaN }),
    ).toThrow('timeoutMs');
  });
});

describe('Giggy progressive HTTP lifecycle', () => {
  it('sends the canonical contract once and preserves PCM across odd HTTP chunks', async () => {
    let calls = 0;
    let body = '';
    const pcm = Buffer.alloc(4802);
    for (let i = 0; i < pcm.length; i++) pcm[i] = i % 251;
    const { provider } = await fixture((req, res) => {
      calls++;
      expect(req.url).toBe('/v1/audio/speech');
      expect(req.headers.authorization).toBe(`Bearer ${options.apiKey}`);
      expect(req.headers.cookie).toBeUndefined();
      expect(req.headers['idempotency-key']).toBeUndefined();
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.write(pcm.subarray(0, 3));
        setTimeout(() => res.end(pcm.subarray(3)), 15);
      });
    });
    const result = await drain(provider);
    expect(result.errors).toEqual([]);
    expect(calls).toBe(1);
    expect(JSON.parse(body)).toEqual({
      input: 'Fixture text',
      voice,
      model: 'giggyspeech',
      response_format: 'pcm',
      sample_rate: 24000,
      speed: 1,
    });
    const actual = Buffer.concat(
      result.packets.map(({ frame }) =>
        Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength),
      ),
    );
    expect(actual).toEqual(pcm);
    expect(result.packets.filter((packet) => packet.final)).toHaveLength(1);
    expect(result.packets.at(-1)?.final).toBe(true);
    expect(
      result.packets.every(({ frame }) => frame.sampleRate === 24000 && frame.channels === 1),
    ).toBe(true);
  });

  it('delivers audio before the HTTP response completes', async () => {
    let end: (() => void) | undefined;
    const { provider } = await fixture((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'audio/pcm' });
      res.write(Buffer.alloc(4800));
      end = () => res.end(Buffer.alloc(480));
    });
    const stream = provider.synthesize('Fixture');
    const first = await stream.next();
    expect(first.done).toBe(false);
    expect(first.value?.final).toBe(false);
    end!();
    for await (const _packet of stream) {
      /* drain */
    }
    await stream.waitClosed();
  });

  it.each([302, 401, 429, 500])('rejects HTTP %s without following or retrying', async (status) => {
    let calls = 0;
    const { provider } = await fixture((_req, res) => {
      calls++;
      res.writeHead(status, { Location: 'http://127.0.0.1:1/credential-leak' });
      res.end('provider body must not surface');
    });
    const result = await drain(provider);
    expect(calls).toBe(1);
    expect(result.packets).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]?.message).toBe('Giggy TTS HTTP request failed.');
    expect(result.stream.error).toBe(result.errors[0]);
  });

  it.each([
    ['application/json', Buffer.from('{}')],
    ['audio/pcm', Buffer.alloc(0)],
    ['audio/pcm', Buffer.alloc(3)],
  ])('rejects invalid audio %s/%s', async (contentType, body) => {
    const { provider } = await fixture((_req, res) => {
      res.writeHead(200, { 'Content-Type': contentType });
      res.end(body);
    });
    expect((await drain(provider)).errors).toHaveLength(1);
  });

  it('bounds stalled headers without a retry', async () => {
    let calls = 0;
    const { provider } = await fixture(() => {
      calls++;
    });
    const result = await drain(provider, 50);
    expect(calls).toBe(1);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]?.message).not.toContain(options.apiKey);
  });

  it('bounds an idle response body and never fabricates a final frame', async () => {
    const { provider } = await fixture((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'audio/pcm' });
      res.write(Buffer.alloc(4800));
    });
    const result = await drain(provider, 50);
    expect(result.errors).toHaveLength(1);
    expect(result.packets.some((packet) => packet.final)).toBe(false);
  });

  it('does not submit when the caller signal was already aborted', async () => {
    let calls = 0;
    const { provider } = await fixture((_req, res) => {
      calls++;
      res.end();
    });
    const controller = new AbortController();
    controller.abort();
    const stream = provider.synthesize('Fixture', undefined, controller.signal);
    for await (const _packet of stream) {
      /* drain */
    }
    await stream.waitClosed();
    expect(calls).toBe(0);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('honors caller abort during a request and removes its listener', async () => {
    let ready!: () => void;
    const arrived = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const { provider } = await fixture((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'audio/pcm' });
      res.write(Buffer.alloc(4800));
      ready();
    });
    const controller = new AbortController();
    const stream = provider.synthesize('Fixture', undefined, controller.signal);
    await arrived;
    controller.abort();
    await stream.waitClosed();
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    expect((await stream.next()).done).toBe(true);
  });

  it('removes the caller listener after successful completion', async () => {
    const { provider } = await fixture((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'audio/pcm' });
      res.end(Buffer.alloc(960));
    });
    const controller = new AbortController();
    const stream = provider.synthesize('Fixture', undefined, controller.signal);
    for await (const _packet of stream) {
      /* drain */
    }
    await stream.waitClosed();
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('aborts all concurrent requests and rejects synthesis after provider shutdown', async () => {
    let calls = 0;
    let ready!: () => void;
    const arrived = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const { provider } = await fixture((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'audio/pcm' });
      res.write(Buffer.alloc(4800));
      if (++calls === 2) ready();
    });
    const streams = [provider.synthesize('one'), provider.synthesize('two')];
    await arrived;
    await provider.close();
    await Promise.all(streams.map((stream) => stream.waitClosed()));
    expect(calls).toBe(2);
    expect(() => provider.synthesize('three')).toThrow('closed');
  });
});
