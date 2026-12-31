// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { APIStatusError, initializeLogger, tts } from '@livekit/agents';
import { once } from 'node:events';
import http from 'node:http';
import { ReadableStream, type ReadableStreamDefaultController } from 'node:stream/web';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { TTS } from './tts.js';

initializeLogger({ pretty: false });

interface Message {
  type: string;
  turn_id?: string;
  text?: string;
  instructions?: string;
}

let server: WebSocketServer;
let provider: TTS;
let requests: URL[];
let events: Message[];
let limits: Record<string, number>;
let failure: string | undefined;
let ready: Promise<void> | undefined;

beforeEach(async () => {
  requests = [];
  events = [];
  limits = {};
  failure = undefined;
  ready = undefined;
  server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test port');
  const baseURL = 'http://127.0.0.1:' + address.port;
  server.on('connection', (socket, request) => {
    requests.push(new URL(request.url!, baseURL));
    const send = (type: string, fields?: object) =>
      socket.send(JSON.stringify({ type, ...fields }));
    if (ready) void ready.then(() => send('session.ready', limits));
    else send('session.ready', limits);
    socket.on('message', (data) => {
      const message: Message = JSON.parse(data.toString());
      events.push(message);
      const { type, turn_id } = message;
      const cancelled = messages('turn.cancel')[0];
      if (cancelled && failure === type) {
        failure = undefined;
        send('error', { turn_id: cancelled.turn_id, code: 'VALIDATION_ERROR' });
        send('turn.cancelled', { turn_id: cancelled.turn_id });
      }
      if (failure === 'rollover' && type === 'turn.start' && messages(type).length === 2) {
        failure = undefined;
        send('error', { code: 'RATE_LIMITED', meta: { retry_after_ms: 150 } });
      } else if (failure === 'cooldown' && type === 'turn.start') {
        send('error', { code: 'RATE_LIMITED', meta: { retry_after_seconds: 15 } });
      } else if (failure === type) {
        failure = undefined;
        send('error', { turn_id, code: 'CAPACITY_EXCEEDED', message: 'private input' });
      } else if (type === 'session.update') {
        send('session.updated');
      } else if (type === 'turn.start') {
        send('turn.started', { turn_id });
        if (cancelled) {
          send('audio.started', { turn_id: cancelled.turn_id });
          socket.send(Buffer.alloc(1920, 2));
        }
      } else if (type === 'text.append') {
        send('audio.started', { turn_id });
        socket.send(Buffer.alloc(1920, 1));
      } else if (type === 'turn.end') {
        send('turn.done', { turn_id });
      }
    });
  });
  provider = new TTS({
    voice: 'voice',
    baseURL,
    apiKey: 'key',
    language: 'en-US',
    voiceSettings: { speed: 1.1, volume: 0.8 },
  });
  provider.on('error', vi.fn());
});

afterEach(async () => {
  await provider.close();
  for (const client of server.clients) client.terminate();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function messages(type: string) {
  return events.filter((e) => e.type === type);
}

async function collect(stream: tts.SynthesizeStream | tts.ChunkedStream) {
  const frames: tts.SynthesizedAudio[] = [];
  try {
    for await (const audio of stream) {
      if (audio !== tts.SynthesizeStream.END_OF_STREAM) frames.push(audio);
    }
    if (stream.error) throw stream.error;
    return frames;
  } finally {
    stream.close();
  }
}

it('streams before end of input and reuses the socket across requests', async () => {
  const connected = once(server, 'connection');
  const metrics = vi.fn();
  provider.on('metrics_collected', metrics);
  const stream = provider.stream();
  let source!: ReadableStreamDefaultController<string>;
  stream.updateInputStream(
    new ReadableStream<string>({
      start(controller) {
        source = controller;
      },
    }),
  );
  source.enqueue('Hello.');
  expect((await stream.next()).done).toBe(false);
  expect(messages('turn.end')).toHaveLength(0);
  source.enqueue(' Bye.');
  source.close();
  expect((await collect(stream)).filter((frame) => frame.final)).toHaveLength(1);
  expect(messages('text.append').map((e) => e.text)).toEqual(['Hello.', ' Bye.']);
  expect(messages('turn.start')).toHaveLength(1);
  await collect(provider.synthesize('Next.'));
  expect(messages('turn.end')).toHaveLength(2);
  expect(requests).toHaveLength(1);
  const [, request] = await connected;
  expect(request.headers).toMatchObject({
    'xi-api-key': 'key',
    'user-agent': `livekit-agents-plugin-breezeblue/${__PACKAGE_VERSION__}`,
  });
  expect(requests[0]?.pathname).toBe('/v1/text-to-speech/voice/stream-input-bidi');
  expect(Object.fromEntries(requests[0]!.searchParams)).toEqual({
    model_id: 'breeze-tts-2.6',
    enable_logging: 'false',
    language_code: 'en',
    speed: '1.1',
    volume: '0.8',
  });
  expect(messages('session.update')).toHaveLength(0);
  expect(metrics).toHaveBeenCalledTimes(2);
});

it('respects byte and character limits without ending the LiveKit segment early', async () => {
  limits = { max_append_bytes: 4, max_turn_characters: 4 };
  const frames = await collect(provider.synthesize('a🌊café!'));
  const chunks = messages('text.append');
  expect(chunks.map((e) => e.text)).toEqual(['a', '🌊', 'caf', 'é', '!']);
  expect(chunks[2]?.turn_id).toBe(chunks[3]?.turn_id);
  expect(new Set(chunks.map((e) => e.turn_id)).size).toBe(3);
  expect(new Set(frames.map((frame) => frame.segmentId)).size).toBe(1);
  expect(frames.filter((frame) => frame.final)).toHaveLength(1);
  expect(frames.at(-1)?.final).toBe(true);
});

it('keeps a word split across deltas together when rolling over', async () => {
  limits = { max_turn_characters: 14 };
  const stream = provider.stream();
  stream.pushText('An inter');
  stream.pushText('rup');
  stream.pushText('tion.');
  stream.endInput();
  await collect(stream);
  const turns = messages('turn.start').map(({ turn_id }) =>
    messages('text.append')
      .filter((e) => e.turn_id === turn_id)
      .map((e) => e.text)
      .join(''),
  );
  expect(turns).toEqual(['An ', 'interruption.']);
});

it('hard splits an unbroken word longer than a turn without losing text', async () => {
  limits = { max_turn_characters: 4 };
  await collect(provider.synthesize('abcdefghij'));
  expect(messages('text.append').map((e) => e.text)).toEqual(['abcd', 'efgh', 'ij']);
});

it('skips blank segments and honors explicit flushes', async () => {
  const stream = provider.stream();
  stream.pushText('  ');
  stream.flush();
  stream.pushText('First');
  stream.flush();
  stream.pushText('Second');
  stream.endInput();
  const frames = await collect(stream);
  expect(messages('turn.start')).toHaveLength(2);
  expect(frames.filter((frame) => frame.final)).toHaveLength(2);
});

it('applies instructions between turns and clears them on a fresh socket', async () => {
  provider.updateOptions({ instructions: 'Softly.' });
  await collect(provider.synthesize('One.'));
  provider.updateOptions({ instructions: 'Slowly.' });
  await collect(provider.synthesize('Two.'));
  provider.updateOptions({ instructions: '' });
  await collect(provider.synthesize('Three.'));
  expect(messages('session.update').map((e) => e.instructions)).toEqual(['Softly.', 'Slowly.']);
  expect(requests).toHaveLength(2);
  expect(requests[0]?.searchParams.has('instructions')).toBe(false);
});

it.each(['session.update', 'turn.start', 'text.append'])(
  'ignores late errors and audio from a cancelled turn during %s',
  async (phase) => {
    const stream = provider.stream();
    stream.pushText('One.');
    await stream.next();
    stream.close();
    await vi.waitFor(() => expect(messages('turn.cancel')).toHaveLength(1));
    failure = phase;
    if (phase === 'session.update') provider.updateOptions({ instructions: 'Clearly.' });
    const frames = await collect(provider.synthesize('Next.'));
    expect(failure).toBeUndefined();
    expect(requests).toHaveLength(1);
    expect(frames).toHaveLength(2);
    expect(frames.every(({ frame }) => frame.data[0] === 257)).toBe(true);
  },
);

it('opens lazily and discards a handshake for a replaced voice', async () => {
  let release!: () => void;
  ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  provider.prewarm();
  await collect(provider.synthesize('  '));
  expect(requests).toHaveLength(0);
  const connected = once(server, 'connection');
  const first = collect(provider.synthesize('Hello.'));
  await connected;
  provider.updateOptions({ voice: 'new' });
  release();
  await first;
  await collect(provider.synthesize('Again.'));
  expect(requests.map((request) => request.pathname)).toEqual([
    '/v1/text-to-speech/voice/stream-input-bidi',
    '/v1/text-to-speech/new/stream-input-bidi',
  ]);
  expect(messages('turn.start')).toHaveLength(2);
});

it('propagates long cooldowns immediately so a backup provider can speak', async () => {
  failure = 'cooldown';
  await expect(collect(provider.synthesize('Hello.'))).rejects.toMatchObject({
    statusCode: 429,
    retryAfterMs: 15000,
    retryable: false,
  });
  await expect(collect(provider.synthesize('Recovery probe.'))).rejects.toMatchObject({
    statusCode: 429,
    retryable: false,
  });
  expect(requests).toHaveLength(1);
  expect(messages('text.append')).toHaveLength(0);
});

it('never retries or speaks after a cancelled handshake', async () => {
  server.once('headers', (headers) => {
    headers[0] = 'HTTP/1.1 499 Client Closed Request';
  });
  expect(await collect(provider.synthesize('Cancelled.'))).toHaveLength(0);
  expect(requests).toHaveLength(1);
  expect(messages('text.append')).toHaveLength(0);
});

it('retries rejected admission before sending any text', async () => {
  failure = 'turn.start';
  const stream = provider.stream();
  stream.pushText('Hello.');
  stream.endInput();
  await collect(stream);
  expect(requests).toHaveLength(2);
  expect(messages('text.append')).toHaveLength(1);
});

it('reports a provider failure while input is open without replaying submitted text', async () => {
  failure = 'text.append';
  const stream = provider.stream();
  stream.pushText('Hello.');
  await expect(collect(stream)).rejects.toMatchObject({
    message: 'Breeze error: CAPACITY_EXCEEDED',
    retryable: false,
  });
  expect(stream.error).toBeInstanceOf(APIStatusError);
  expect(requests).toHaveLength(1);
});

it('shares the cooldown and retries only the unsent remainder without a blank turn', async () => {
  limits = { max_turn_characters: 5 };
  failure = 'rollover';
  const connected = once(server, 'connection');
  const start = performance.now();
  const reply = collect(provider.synthesize('Hello more  '));
  const [first] = await connected;
  await once(first, 'close');
  try {
    await expect(collect(provider.synthesize('Probe'))).rejects.toMatchObject({
      statusCode: 429,
      retryable: false,
    });
  } finally {
    const frames = await reply;
    expect(frames.filter((frame) => frame.final)).toHaveLength(1);
  }
  expect(performance.now() - start).toBeGreaterThanOrEqual(145);
  expect(messages('turn.start')).toHaveLength(3);
  expect(messages('text.append').map((e) => e.text)).toEqual(['Hello', ' more']);
  expect(requests).toHaveLength(2);
});

it('does not connect if the caller has already cancelled synthesis', async () => {
  const stream = provider.synthesize('Cancelled.', undefined, AbortSignal.abort());
  expect(await collect(stream)).toHaveLength(0);
  expect(requests).toHaveLength(0);
});

it('closes a pending handshake before any text can be submitted', async () => {
  let release!: () => void;
  ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  const connected = once(server, 'connection');
  const reply = collect(provider.synthesize('Cancelled.'));
  await connected;
  await provider.close();
  release();
  expect(await reply).toHaveLength(0);
  expect(messages('turn.start')).toHaveLength(0);
});

it('applies handshake cooldowns to a second request already queued for a connection', async () => {
  server.once('headers', (headers) => {
    headers[0] = 'HTTP/1.1 429 Too Many Requests';
    headers.push('Retry-After: 15');
  });
  const replies = await Promise.allSettled([
    collect(provider.synthesize('First.')),
    collect(provider.synthesize('Second.')),
  ]);
  expect(requests).toHaveLength(1);
  for (const reply of replies) {
    expect(reply).toMatchObject({ status: 'rejected', reason: { statusCode: 429 } });
  }
  expect(messages('text.append')).toHaveLength(0);
});

it('uses the process HTTP agent for WebSocket upgrades', async () => {
  const connect = vi.spyOn(http.globalAgent, 'createConnection');
  try {
    await collect(provider.synthesize('Hello.'));
    expect(connect).toHaveBeenCalledOnce();
  } finally {
    connect.mockRestore();
  }
});
