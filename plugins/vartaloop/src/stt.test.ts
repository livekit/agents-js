// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
//
// The Vartaloop STT against a local server that speaks `WS /v1/stt/stream` and `POST /v1/stt`.
import { type APIConnectOptions, initializeLogger, log, stt } from '@livekit/agents';
import { AudioFrame } from '@livekit/rtc-node';
import { once } from 'node:events';
import { type IncomingMessage, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type WebSocket, WebSocketServer } from 'ws';
import { STT, type STTOptions } from './stt.js';

const RATE = 24000; // what an AgentSession takes from the room
const { START_OF_SPEECH, INTERIM_TRANSCRIPT, FINAL_TRANSCRIPT, END_OF_SPEECH, RECOGNITION_USAGE } =
  stt.SpeechEventType;

const until = (condition: () => unknown) =>
  vi.waitFor(() => expect(condition()).toBeTruthy(), { timeout: 3000, interval: 5 });

/** Audio that tells where it belongs: the value of a sample is its millisecond. */
const pcm = (startMs: number, durationMs: number, rate = RATE) => {
  const perMs = rate / 1000;
  return Int16Array.from({ length: durationMs * perMs }, (_, i) => startMs + Math.floor(i / perMs));
};
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);

/** One connection as the server sees it. */
class Peer {
  messages: Record<string, unknown>[] = [];
  audio: Buffer[] = [];
  query: Record<string, string>;
  closed = false;

  constructor(
    readonly ws: WebSocket,
    readonly request: IncomingMessage,
  ) {
    this.query = Object.fromEntries(new URL(request.url!, 'http://localhost').searchParams);
    ws.on('close', () => (this.closed = true));
    ws.on('message', (data: Buffer, isBinary) => {
      if (isBinary) {
        this.audio.push(data);
        return;
      }
      const message = JSON.parse(data.toString());
      this.messages.push(message);
      if (message.type === 'end') {
        this.final('', 0, 0, { from_finalize: true });
        ws.close(1000);
      }
    });
  }

  say(event: Record<string, unknown>) {
    this.ws.send(JSON.stringify(event));
  }

  final(text: string, startMs: number, endMs: number, fields: Record<string, unknown> = {}) {
    const words = text ? text.split(' ') : [];
    const step = (endMs - startMs) / Math.max(1, words.length);
    this.say({
      type: 'final',
      text,
      spoken: text,
      start_ms: startMs,
      end_ms: endMs,
      confidence: 0.9,
      words: words.map((word, i) => ({
        word,
        start_ms: startMs + i * step,
        end_ms: startMs + (i + 1) * step,
        confidence: 0.9,
      })),
      speech_final: true,
      from_finalize: false,
      ...fields,
    });
  }

  sent(type: string) {
    return this.messages.filter((message) => message.type === type);
  }

  /** The milliseconds the audio is from. */
  heard(rate = RATE) {
    const data = Buffer.concat(this.audio);
    const step = (rate / 1000) * 2;
    return range(0, data.length / step).map((i) => data.readInt16LE(i * step));
  }
}

let http: ReturnType<typeof createServer>;
let peers: Peer[];
let requests: { request: IncomingMessage; body: Buffer }[];
let answer: { status: number; body: unknown };
let refuse: number | undefined;
let clients: { stream: stt.SpeechStream }[];

beforeAll(() => initializeLogger({ pretty: false, level: 'silent' }));

beforeEach(async () => {
  [peers, requests, clients, refuse] = [[], [], [], undefined];
  http = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      requests.push({ request, body: Buffer.concat(chunks) });
      response.writeHead(answer.status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(answer.body));
    });
  });
  const wss = new WebSocketServer({ noServer: true });
  http.on('upgrade', (request, socket, head) => {
    if (refuse) {
      socket.end(`HTTP/1.1 ${refuse} No\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => peers.push(new Peer(ws, request)));
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
});

afterEach(async () => {
  for (const { stream } of clients) stream.close();
  for (const peer of peers) peer.ws.terminate();
  http.closeAllConnections();
  await new Promise((resolve) => http.close(resolve));
});

const baseUrl = () => `http://127.0.0.1:${(http.address() as AddressInfo).port}`;

const open = (opts: Partial<STTOptions> = {}, connOptions: Partial<APIConnectOptions> = {}) => {
  const instance = new STT({ apiKey: 'test-key', baseUrl: baseUrl(), ...opts });
  const errors: { error: Error }[] = [];
  instance.on('error', (error) => errors.push(error));
  const stream = instance.stream({
    connOptions: { maxRetry: 2, retryIntervalMs: 1, timeoutMs: 2000, ...connOptions },
  });
  const events: stt.SpeechEvent[] = [];
  const done = (async () => {
    for await (const event of stream) events.push(event);
  })();
  const client = {
    instance,
    stream,
    events,
    errors,
    done,
    of: (type: stt.SpeechEventType) => events.filter((event) => event.type === type),
    push: (data: Int16Array, rate = RATE, channels = 1) =>
      stream.pushFrame(new AudioFrame(data, rate, channels, data.length / channels)),
  };
  clients.push(client);
  return client;
};

const peer = async (index = 0) => {
  await until(() => peers.length > index);
  return peers[index]!;
};

describe('Vartaloop STT: what goes out', () => {
  it.each([
    [24000, 50],
    [48000, 10],
    [8000, 20],
  ])('sends audio as it comes: %i Hz in frames of %i ms', async (rate, frameMs) => {
    const client = open();
    const server = await peer();
    for (let i = 0; i < 3; i++) {
      client.push(pcm(i * frameMs, frameMs, rate), rate);
      await until(() => server.audio.length === i + 1); // each one by itself, at once
    }
    expect(server.heard(rate)).toEqual(range(0, 3 * frameMs));
    expect(server.messages).toEqual([{ type: 'start', format: `audio/l16;rate=${rate}` }]);
  });

  it('mixes several channels down to one', async () => {
    const client = open();
    client.push(Int16Array.from([100, 300, -4, 0]), RATE, 2);
    const server = await peer();
    await until(() => server.audio.length);
    expect([...new Int16Array(Uint8Array.from(server.audio[0]!).buffer)]).toEqual([200, -2]);
  });

  it('puts the settings in the query and the key in a header', async () => {
    open();
    expect((await peer(0)).query).toEqual({ language: 'hi', endpointing: '160' });
    expect(peers[0]!.request.headers.authorization).toBe('Bearer test-key');
    expect(peers[0]!.request.headers['sec-websocket-extensions']).toBeUndefined();
    open({
      language: 'auto',
      script: 'roman',
      endpointingMs: 0,
      expect: 'digits',
      verbatim: true,
    });
    expect((await peer(1)).query).toEqual({
      language: 'auto',
      script: 'roman',
      expect: 'digits',
      verbatim: 'true',
    });
  });

  it('takes a language with a region, and warns about one it does not know', async () => {
    const warn = vi.spyOn(log(), 'warn');
    open({ language: 'hi-IN' });
    expect((await peer(0)).query.language).toBe('hi');
    open({ language: 'multi' });
    expect((await peer(1)).query.language).toBe('auto');
    expect(warn).not.toHaveBeenCalled();
    open({ language: 'ta' });
    expect((await peer(2)).query.language).toBe('ta');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("'ta' is not one of hi, en, auto"));
    warn.mockRestore();
  });

  it.each([{ script: 'latin' }, { expect: 'phone' }, { endpointingMs: -1 }])(
    'refuses %o',
    (options) => {
      expect(() => new STT({ apiKey: 'k', ...options })).toThrow(/must be/);
      expect(() => new STT({ apiKey: 'k' }).updateOptions(options)).toThrow(/must be/);
    },
  );

  it('reads the key from the environment', async () => {
    vi.stubEnv('VARTALOOP_STT_API_KEY', '');
    vi.stubEnv('VARTALOOP_API_KEY', '');
    expect(() => new STT()).toThrow('$VARTALOOP_STT_API_KEY or $VARTALOOP_API_KEY');
    vi.stubEnv('VARTALOOP_API_KEY', 'account');
    open({ apiKey: undefined });
    expect((await peer(0)).request.headers.authorization).toBe('Bearer account');
    vi.stubEnv('VARTALOOP_STT_API_KEY', 'speech-to-text');
    open({ apiKey: undefined });
    expect((await peer(1)).request.headers.authorization).toBe('Bearer speech-to-text');
    vi.unstubAllEnvs();
  });
});

describe('Vartaloop STT: what comes back', () => {
  it('turns an utterance into events with times', async () => {
    const client = open();
    client.stream.startTimeOffset = 10;
    const server = await peer();
    client.push(pcm(0, 1200));
    await until(() => server.audio.length);
    server.say({ type: 'speech_started', start_ms: 192 });
    const words = [{ word: 'घर', start_ms: 200, end_ms: 500, confidence: 0.8 }];
    server.say({ type: 'partial', text: 'घर', words, start_ms: 0, end_ms: 520 });
    server.final('घर जाना', 200, 800, { speech_end_ms: 780 });
    await until(() => client.of(END_OF_SPEECH).length);

    expect(client.events.map((event) => event.type)).toEqual([
      START_OF_SPEECH,
      INTERIM_TRANSCRIPT,
      FINAL_TRANSCRIPT,
      END_OF_SPEECH,
    ]);
    const final = client.events[2]!.alternatives![0];
    expect(final).toMatchObject({ text: 'घर जाना', language: 'hi', confidence: 0.9 });
    expect(final.startTime).toBeCloseTo(10.2);
    expect(final.words!.map((word) => word.text)).toEqual(['घर', 'जाना']);
    expect(final.words![1]!.startTime).toBeCloseTo(10.5);
    // the session counts its endpointing delay from here, not from the arrival of the event
    expect(client.events[3]!.alternatives![0].endTime).toBeCloseTo(10.78);
    expect(server.sent('finalize')).toEqual([]);
  });

  it('lets the session flush only if the server ends no utterance', () => {
    // its flush follows the turn detector and may cut in two what the user says next
    const instance = new STT({ apiKey: 'key' });
    expect(instance.capabilities.manualFlush).toBe(false);
    instance.updateOptions({ endpointingMs: 0 });
    expect(instance.capabilities.manualFlush).toBe(true);
    instance.updateOptions({ language: 'en' });
    expect(instance.capabilities.manualFlush).toBe(true);
    expect(new STT({ apiKey: 'key', endpointingMs: 0 }).capabilities.manualFlush).toBe(true);
  });

  it('answers a flush even if nothing is left to say', async () => {
    const client = open();
    const server = await peer();
    client.push(pcm(0, 100));
    client.stream.flush();
    await until(() => server.sent('finalize').length);
    server.final('', 0, 100, { from_finalize: true, speech_final: false });
    await until(() => client.of(FINAL_TRANSCRIPT).length);
    expect(client.of(FINAL_TRANSCRIPT)[0]!.alternatives![0].text).toBe('');
  });

  it('takes words without times for words all the same', async () => {
    const client = open();
    const server = await peer();
    client.push(pcm(0, 500));
    await until(() => server.audio.length);
    server.say({ type: 'partial', text: 'हाँ', start_ms: 100, end_ms: 300 });
    server.say({ type: 'final', text: 'हाँ', start_ms: 100, end_ms: 300, speech_final: true });
    await until(() => client.of(END_OF_SPEECH).length);
    for (const type of [INTERIM_TRANSCRIPT, FINAL_TRANSCRIPT]) {
      const data = client.of(type)[0]!.alternatives![0];
      expect(data).toMatchObject({ text: 'हाँ', endTime: 0, words: undefined });
    }
  });

  it('makes no transcript of a noise', async () => {
    const client = open();
    const server = await peer();
    client.push(pcm(0, 500));
    await until(() => server.audio.length);
    server.say({ type: 'speech_started', start_ms: 100 });
    server.final('', 0, 300, { speech_end_ms: 250 });
    await until(() => client.of(END_OF_SPEECH).length);
    expect(client.of(END_OF_SPEECH)[0]!.alternatives![0].endTime).toBeCloseTo(0.25);
    expect(client.of(FINAL_TRANSCRIPT)).toEqual([]);
  });

  it('emits no interim transcripts when they are turned off', async () => {
    const client = open({ interimResults: false });
    expect(client.instance.capabilities.interimResults).toBe(false);
    const server = await peer();
    client.push(pcm(0, 500));
    await until(() => server.audio.length);
    server.say({ type: 'partial', text: 'हाँ', start_ms: 0, end_ms: 300 });
    server.final('हाँ', 100, 300);
    await until(() => client.of(END_OF_SPEECH).length);
    expect(client.events.map((event) => event.type)).toEqual([
      START_OF_SPEECH,
      FINAL_TRANSCRIPT,
      END_OF_SPEECH,
    ]);
  });

  it('names the language that was spoken with auto', async () => {
    const client = open({ language: 'auto', script: 'roman' });
    const server = await peer();
    client.push(pcm(0, 500));
    await until(() => server.audio.length);
    server.final('mera order', 0, 200, { spoken: 'मेरा order' });
    server.final('my order', 200, 400);
    server.final('', 400, 500, { from_finalize: true });
    await until(() => client.of(FINAL_TRANSCRIPT).length === 3);
    const languages = client.of(FINAL_TRANSCRIPT).map((e) => e.alternatives![0].language);
    expect(languages).toEqual(['hi', 'en', 'hi']);
  });

  it('reports usage while the call goes on', async () => {
    const client = open();
    await peer();
    for (let i = 0; i < 6; i++) client.push(pcm(i * 1000, 1000));
    await until(() => client.of(RECOGNITION_USAGE).length);
    expect(client.of(RECOGNITION_USAGE)[0]!.recognitionUsage!.audioDuration).toBeCloseTo(5);
    client.stream.endInput();
    await client.done;
    const durations = client
      .of(RECOGNITION_USAGE)
      .map((event) => event.recognitionUsage!.audioDuration);
    expect(durations.reduce((a, b) => a + b)).toBeCloseTo(6);
    expect(client.errors).toEqual([]);
  });
});

describe('Vartaloop STT: nothing is lost', () => {
  it('sends what no final covered again after a broken connection', async () => {
    const client = open();
    const first = await peer(0);
    client.push(pcm(0, 3000));
    await until(() => first.audio.length);
    first.final('पहला वाक्य', 200, 1000);
    await until(() => client.of(FINAL_TRANSCRIPT).length);
    first.say({ type: 'speech_started', start_ms: 1200 });
    await until(() => client.of(START_OF_SPEECH).length);
    first.ws.terminate();

    const second = await peer(1);
    await until(() => second.audio.length);
    client.push(pcm(3000, 500));
    await until(() => second.audio.length === 2);
    // from the end of the last final, in order, nothing twice
    expect(second.heard()).toEqual(range(1000, 3500));
    expect(second.messages).toEqual([{ type: 'start', format: `audio/l16;rate=${RATE}` }]);
    // on the second connection's clock, which starts at 1000 ms, the times are right again
    second.final('दूसरा', 500, 900);
    await until(() => client.of(FINAL_TRANSCRIPT).length === 2);
    expect(client.of(FINAL_TRANSCRIPT)[1]!.alternatives![0].startTime).toBeCloseTo(1.5);
    expect(client.errors).toEqual([]);
  });

  it('asks again for a flush that was never answered', async () => {
    const client = open();
    const first = await peer(0);
    client.push(pcm(0, 65));
    client.stream.flush();
    await until(() => first.sent('finalize').length);
    first.ws.terminate();
    const second = await peer(1);
    await until(() => second.sent('finalize').length);
    expect(second.heard()).toEqual(range(0, 65));
    second.final('हाँ', 0, 60, { from_finalize: true });
    await until(() => client.of(FINAL_TRANSCRIPT).length);
    expect(client.of(FINAL_TRANSCRIPT)[0]!.alternatives![0].text).toBe('हाँ');
  });

  it('sends little again while nobody speaks', async () => {
    const client = open();
    const first = await peer(0);
    client.push(pcm(0, 20_000));
    await until(() => first.audio.length);
    first.ws.terminate();
    const second = await peer(1);
    await until(() => second.audio.length);
    expect(second.heard()).toEqual(range(8_000, 20_000));
  });

  it('gets the last words although the connection breaks at the very end', async () => {
    const client = open();
    const first = await peer(0);
    first.ws.removeAllListeners('message'); // it never answers the end
    client.push(pcm(0, 400));
    client.stream.endInput();
    await new Promise((resolve) => setTimeout(resolve, 50));
    first.ws.terminate();
    const second = await peer(1);
    await client.done;
    expect(second.heard()).toEqual(range(0, 400));
    expect(second.sent('end')).toHaveLength(1);
    expect(client.errors).toEqual([]);
  });

  it('changes expect without a new connection', async () => {
    const client = open();
    const server = await peer();
    client.instance.updateOptions({ expect: 'digits' });
    await until(() => server.messages.length);
    expect(server.messages).toEqual([{ type: 'expect', expect: 'digits' }]);
    client.instance.updateOptions({ expect: 'digits' }); // no change, nothing to say
    client.push(pcm(0, 20));
    await until(() => server.audio.length);
    expect(server.messages).toHaveLength(2);
    expect(peers).toHaveLength(1);
  });

  it('hands the open utterance over to a new language', async () => {
    const client = open();
    const first = await peer(0);
    client.push(pcm(0, 400));
    await until(() => first.audio.length);
    client.instance.updateOptions({ language: 'en' });
    const second = await peer(1);
    expect(second.query.language).toBe('en');
    client.push(pcm(400, 100));
    await until(() => second.audio.length === 2);
    expect(second.heard()).toEqual(range(0, 500));
    second.final('go home', 100, 400);
    await until(() => client.of(FINAL_TRANSCRIPT).length);
    const final = client.of(FINAL_TRANSCRIPT)[0]!.alternatives![0];
    expect(final.language).toBe('en');
    expect(final.startTime).toBeCloseTo(0.1);
    await until(() => first.closed);
  });

  it('applies options that change while it connects', async () => {
    const client = open();
    client.instance.updateOptions({ expect: 'amount', script: 'roman' });
    await until(() => peers.at(-1)?.query.script === 'roman');
    expect(peers.at(-1)!.query.expect).toBe('amount');
    client.push(pcm(0, 20));
    await until(() => peers.at(-1)!.audio.length);
    expect(client.errors).toEqual([]);
  });
});

describe('Vartaloop STT: errors', () => {
  it('retries when every stream is taken, and says so when that does not help', async () => {
    refuse = 503;
    const client = open({}, { maxRetry: 1 });
    client.push(pcm(0, 60));
    await until(() => client.errors.length);
    expect(client.errors[0]!.error).toMatchObject({ statusCode: 503, retryable: true });
    await client.done;

    const patient = open({}, { maxRetry: 3, retryIntervalMs: 100 });
    patient.push(pcm(0, 60));
    await new Promise((resolve) => setTimeout(resolve, 50));
    refuse = undefined;
    const server = await peer();
    await until(() => server.audio.length);
    expect(server.heard()).toEqual(range(0, 60));
    expect(patient.errors).toEqual([]);
  });

  it('does not retry a wrong key, and names the reason', async () => {
    refuse = 401;
    const client = open();
    await until(() => client.errors.length);
    expect(client.errors[0]!.error).toMatchObject({ statusCode: 401, retryable: false });
    expect(client.errors[0]!.error.message).toContain('may need a key of its own');
    await client.done;
  });

  it('does not retry a setting the server refuses', async () => {
    const client = open();
    const server = await peer();
    client.push(pcm(0, 60));
    await until(() => server.audio.length);
    server.say({ type: 'error', status: 400, error: 'sample rate 7000 is not supported' });
    server.ws.close(1008);
    await until(() => client.errors.length);
    expect(client.errors[0]!.error).toMatchObject({ statusCode: 400, retryable: false });
    expect(client.errors[0]!.error.message).toContain('sample rate 7000 is not supported');
    await client.done;
    expect(peers).toHaveLength(1);
  });

  it('leaves no connection behind when it is closed', async () => {
    const client = open();
    const server = await peer();
    client.push(pcm(0, 60));
    await until(() => server.audio.length);
    await client.instance.close();
    await client.done;
    await until(() => server.closed);
    expect(client.errors).toEqual([]);
    expect(peers).toHaveLength(1);
  });
});

describe('Vartaloop STT: one recording', () => {
  it('posts a mono WAV', async () => {
    const words = [{ word: 'नमस्ते', start_ms: 100, end_ms: 600, confidence: 0.9 }];
    answer = { status: 200, body: { text: 'नमस्ते', spoken: 'नमस्ते', confidence: 0.9, words } };
    const instance = new STT({ apiKey: 'test-key', baseUrl: baseUrl(), script: 'roman' });
    const stereo = new AudioFrame(new Int16Array(3200), 16000, 2, 1600);
    const event = await instance.recognize([stereo, stereo]);
    expect(event.alternatives![0]).toMatchObject({ text: 'नमस्ते', language: 'hi', endTime: 0.6 });
    const { request, body } = requests[0]!;
    expect(request.url).toBe('/v1/stt?language=hi&script=roman');
    expect(request.headers.authorization).toBe('Bearer test-key');
    expect(body.toString('latin1', 0, 4)).toBe('RIFF');
    expect(body.readUInt16LE(22)).toBe(1);
    expect(body.readUInt32LE(24)).toBe(16000);
    expect(body.readUInt32LE(40)).toBe(3200 * 2);
    expect(body.length).toBe(44 + 3200 * 2);
  });

  it("reports the server's error", async () => {
    answer = { status: 413, body: { error: 'more than 2 minutes of audio' } };
    const instance = new STT({ apiKey: 'test-key', baseUrl: baseUrl() });
    const frame = new AudioFrame(new Int16Array(160), 16000, 1, 160);
    await expect(instance.recognize(frame)).rejects.toMatchObject({
      statusCode: 413,
      retryable: false,
      message: expect.stringContaining('more than 2 minutes of audio'),
    });
  });
});
