// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  type APIConnectOptions,
  APIConnectionError,
  APIStatusError,
  DEFAULT_API_CONNECT_OPTIONS,
  log,
  tokenize,
  type tts,
} from '@livekit/agents';
import { once } from 'node:events';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import {
  TTS,
  type TTSOptions,
  _InputText,
  _MAX_REQUEST_CHARS,
  _WORD_TIMESTAMPS_GRACE,
  _errorFromFrame,
  _requestSeparator,
  _splitRequestText,
  _wordTexts,
} from './tts.js';

const AUDREY = '49c443a4-8a1d-5f7e-b70b-98bdbd9823c3';
const DEFAULT_MODEL = 'assemblyai-tts-1-1';
const SAMPLE_RATE = 24000;
// 80 ms per Audio frame at 24 kHz pcm_s16le, as the service sends.
const FRAME_BYTES = (SAMPLE_RATE * 2 * 80) / 1000;
const CONN_OPTIONS: APIConnectOptions = {
  ...DEFAULT_API_CONNECT_OPTIONS,
  maxRetry: 0,
  timeoutMs: 5000,
};

type Json = Record<string, unknown>;
type FlushIdModel = 'live' | 'documented';

function errorFrame(code: number, text: string, fields: Json = {}): Json {
  return { type: 'Error', error_code: code, error: text, ...fields };
}

function pcm(numBytes: number, seed: number): Buffer {
  const result = Buffer.allocUnsafe(numBytes);
  for (let i = 0; i < numBytes / 2; i++) {
    result.writeInt16LE(((i * 97 + seed) % 2000) - 1000, i * 2);
  }
  return result;
}

const HAN_KANA = '\\u3040-\\u30ff\\u3400-\\u4dbf\\u4e00-\\u9fff';
const UNIT_PIECE = new RegExp(`[${HAN_KANA}]|[^${HAN_KANA}]+`, 'gu');
const RUN_PARTS = /^(\W*)(.*?\w)?(\W*)$/su;
const OPENING_MARKS = '「『（([{"“‘';

function splitOpening(marks: string): [string, string] {
  let end = marks.length;
  while (end && OPENING_MARKS.includes(marks[end - 1]!)) end -= 1;
  return [marks.slice(0, end), marks.slice(end)];
}

function tokenUnits(token: string): string[] {
  const units: string[] = [];
  let carry = '';
  const attachBefore = (marks: string): string => {
    if (units.length) {
      units[units.length - 1] += marks;
      return '';
    }
    return marks;
  };
  for (const piece of token.match(UNIT_PIECE) ?? []) {
    if (new RegExp(`^[${HAN_KANA}]$`, 'u').test(piece)) {
      units.push(carry + piece);
      carry = '';
      continue;
    }
    const match = RUN_PARTS.exec(piece)!;
    const leading = match[1]!;
    const core = match[2];
    const trailing = match[3]!;
    const [before, opening] = splitOpening(leading);
    carry += attachBefore(before) + opening;
    if (core === undefined) continue;
    const [close, openingAfter] = splitOpening(trailing);
    units.push(carry + core + close);
    carry = openingAfter;
  }
  if (carry) {
    if (units.length) units[units.length - 1] += carry;
    else units.push(carry);
  }
  return units;
}

function wordUnits(text: string, language: string): string[] {
  const tokens = text.split(/\s+/u).filter(Boolean);
  if (!['japanese', 'chinese', 'cantonese'].includes(language)) return tokens;
  return tokens.flatMap(tokenUnits);
}

function boolParam(value: string | undefined): boolean | undefined {
  return value === undefined ? undefined : ['true', '1'].includes(value.toLowerCase());
}

function sessionModel(params: Record<string, string>): string {
  const model = params.model_id;
  return model === undefined || model === 'latest' ? DEFAULT_MODEL : model;
}

class EagerSentenceStream extends tokenize.SentenceStream {
  #buffer = '';
  readonly #rewrite: (text: string) => string;

  constructor(rewrite: (text: string) => string = (text) => text) {
    super();
    this.#rewrite = rewrite;
  }

  override pushText(text: string): void {
    this.#buffer += text;
    let match: RegExpExecArray | null;
    while ((match = /[.?!。？！]/u.exec(this.#buffer))) {
      const sentence = this.#buffer.slice(0, match.index + match[0].length).trim();
      this.#buffer = this.#buffer.slice(match.index + match[0].length);
      if (sentence) this.queue.put({ segmentId: 'test', token: this.#rewrite(sentence) });
    }
  }

  override flush(): void {
    const sentence = this.#buffer.trim();
    if (sentence) this.queue.put({ segmentId: 'test', token: this.#rewrite(sentence) });
    this.#buffer = '';
  }

  override endInput(): void {
    this.flush();
    this.queue.close();
  }
}

class EagerTokenizer extends tokenize.SentenceTokenizer {
  readonly #rewrite: (text: string) => string;

  constructor(rewrite?: (text: string) => string) {
    super();
    this.#rewrite = rewrite ?? ((text) => text);
  }

  tokenize(text: string): string[] {
    return [this.#rewrite(text)];
  }

  stream(): tokenize.SentenceStream {
    return new EagerSentenceStream(this.#rewrite);
  }
}

interface Session {
  params: Record<string, string>;
  authorization?: string;
  received: Json[];
  ws: WebSocket;
  wordTimingsFrame?: 'WordTimestamps' | 'WordBoundaries';
}

interface FakeServerOptions {
  framesPerRequest?: number;
  frameDelay?: number;
  wordTimestamps?: boolean;
  dropWordTimestamps?: boolean | Set<number>;
  connectError?: Json;
  errorAfterBegin?: Json;
  tailFramesAfterCancel?: number;
  cancelledDelay?: number;
  lateWordTimestamps?: boolean;
  holdLateWordTimestamps?: boolean;
  errorAfterFlushDones?: [number, Json];
  beginDelay?: number;
  flushIdModel?: FlushIdModel;
  sessionSeconds?: number;
  wordTimestampsAfterCancelled?: boolean;
  silentTexts?: Set<string>;
  legacyNames?: boolean;
}

interface WorkItem {
  assigned?: number;
  text: string;
}

interface ServerState {
  flushId: number;
  timelineMs: number;
  inFlight: number;
}

/** Local stand-in for wss://tts.us.assemblyai.com/v1/ws. */
class FakeServer {
  framesPerRequest: number;
  frameDelay: number;
  cancelledDelay: number;
  readonly sessions: Session[] = [];
  readonly audioByRequest: Buffer[] = [];
  flushDones = 0;
  baseUrl = '';

  readonly #wordTimestamps: boolean;
  readonly #dropWordTimestamps: boolean | Set<number>;
  readonly #connectError?: Json;
  readonly #errorAfterBegin?: Json;
  readonly #tailFramesAfterCancel: number;
  readonly #lateWordTimestamps: boolean;
  readonly #holdLateWordTimestamps: boolean;
  readonly #errorAfterFlushDones?: [number, Json];
  readonly #beginDelay: number;
  readonly #flushIdModel: FlushIdModel;
  readonly #sessionSeconds: number;
  readonly #silentTexts: Set<string>;
  readonly #legacyNames: boolean;
  #wordTimestampsAfterCancelled: boolean;
  readonly #heldWordTimestamps: Json[] = [];
  #wss?: WebSocketServer;

  constructor(options: FakeServerOptions = {}) {
    this.framesPerRequest = options.framesPerRequest ?? 3;
    this.frameDelay = options.frameDelay ?? 0;
    this.#wordTimestamps = options.wordTimestamps ?? true;
    this.#dropWordTimestamps = options.dropWordTimestamps ?? false;
    this.#connectError = options.connectError;
    this.#errorAfterBegin = options.errorAfterBegin;
    this.#tailFramesAfterCancel = options.tailFramesAfterCancel ?? 0;
    this.cancelledDelay = options.cancelledDelay ?? 0;
    this.#lateWordTimestamps = options.lateWordTimestamps ?? false;
    this.#holdLateWordTimestamps = options.holdLateWordTimestamps ?? false;
    this.#errorAfterFlushDones = options.errorAfterFlushDones;
    this.#beginDelay = options.beginDelay ?? 0;
    this.#flushIdModel = options.flushIdModel ?? 'live';
    this.#sessionSeconds = options.sessionSeconds ?? 3600;
    this.#silentTexts = options.silentTexts ?? new Set();
    this.#legacyNames = options.legacyNames ?? false;
    this.#wordTimestampsAfterCancelled = options.wordTimestampsAfterCancelled ?? false;
  }

  async start(): Promise<this> {
    this.#wss = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/v1/ws' });
    this.#wss.on('connection', (ws, request) => void this.#handle(ws, request));
    await once(this.#wss, 'listening');
    const address = this.#wss.address() as AddressInfo;
    this.baseUrl = `ws://127.0.0.1:${address.port}`;
    return this;
  }

  async close(): Promise<void> {
    if (!this.#wss) return;
    for (const client of this.#wss.clients) client.terminate();
    await new Promise<void>((resolve) => this.#wss!.close(() => resolve()));
    this.#wss = undefined;
  }

  frames(kind: string): Json[] {
    return this.sessions.flatMap((session) =>
      session.received.filter((message) => message.type === kind),
    );
  }

  async #handle(ws: WebSocket, request: IncomingMessage): Promise<void> {
    const url = new URL(request.url ?? '/v1/ws', 'ws://localhost');
    const session: Session = {
      params: Object.fromEntries(url.searchParams),
      authorization:
        typeof request.headers.authorization === 'string'
          ? request.headers.authorization
          : undefined,
      received: [],
      ws,
    };
    this.sessions.push(session);

    if (this.#connectError) {
      ws.send(JSON.stringify(this.#connectError));
      ws.close(Number(this.#connectError.error_code), 'See Error message for details');
      return;
    }

    const timestamps = this.#legacyNames ? undefined : boolParam(session.params.word_timestamps);
    const boundaries = boolParam(session.params.word_boundaries);
    const name = timestamps === undefined ? 'word_boundaries' : 'word_timestamps';
    const requested = timestamps ?? boundaries ?? true;
    if (this.#wordTimestamps && requested) {
      session.wordTimingsFrame = timestamps === undefined ? 'WordBoundaries' : 'WordTimestamps';
    }

    await delay(this.#beginDelay);
    if (ws.readyState !== WebSocket.OPEN) return;
    ws.send(
      JSON.stringify({
        type: 'Begin',
        id: `session-${this.sessions.length}`,
        expires_at: Math.floor(Date.now() / 1000 + this.#sessionSeconds),
        configuration: {
          voice: session.params.voice_id ?? 'jane',
          language: session.params.language ?? 'english',
          model: sessionModel(session.params),
          sample_rate: Number(session.params.sample_rate ?? SAMPLE_RATE),
          encoding: session.params.encoding,
          inactivity_timeout: null,
          [name]: session.wordTimingsFrame !== undefined,
          [`${name}_requested`]: requested,
          voice_clone: false,
          voice_clone_preprocess: false,
        },
      }),
    );

    if (this.#errorAfterBegin) {
      await delay(50);
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(this.#errorAfterBegin));
        ws.close(Number(this.#errorAfterBegin.error_code), 'See Error message for details');
      }
      return;
    }

    const state: ServerState = { flushId: 0, timelineMs: 0, inFlight: 0 };
    let buffer: string[] = [];
    let queue: WorkItem[] = [];
    let workerAbort = new AbortController();
    let wakeWorker: (() => void) | undefined;
    let worker = this.#synthesize(
      ws,
      () => queue.shift(),
      state,
      session,
      workerAbort.signal,
      () =>
        new Promise<void>((resolve) => {
          wakeWorker = resolve;
        }),
    );

    let messageChain = Promise.resolve();
    ws.on('message', (raw) => {
      messageChain = messageChain.then(async () => {
        const data = JSON.parse(raw.toString()) as Json;
        session.received.push(data);
        switch (data.type) {
          case 'Generate':
            buffer.push(String(data.text));
            break;
          case 'Flush':
            queue.push({
              assigned: this.#flushIdModel === 'documented' ? state.flushId++ : undefined,
              text: buffer.join(''),
            });
            buffer = [];
            wakeWorker?.();
            wakeWorker = undefined;
            break;
          case 'Cancel': {
            buffer = [];
            queue = [];
            workerAbort.abort();
            await worker.catch(() => {});
            for (let i = 0; i < this.#tailFramesAfterCancel; i++) {
              this.#send(ws, {
                type: 'Audio',
                audio: pcm(FRAME_BYTES, 777).toString('base64'),
                flush_id: state.inFlight,
              });
              state.timelineMs += 80;
            }
            state.flushId++;
            await delay(this.cancelledDelay);
            this.#send(ws, { type: 'Cancelled', audio_duration_seconds: 0 });
            if (this.#wordTimestampsAfterCancelled) {
              this.#wordTimestampsAfterCancelled = false;
              for (const held of this.#heldWordTimestamps) this.#send(ws, held);
            }
            workerAbort = new AbortController();
            worker = this.#synthesize(
              ws,
              () => queue.shift(),
              state,
              session,
              workerAbort.signal,
              () =>
                new Promise<void>((resolve) => {
                  wakeWorker = resolve;
                }),
            );
            break;
          }
          case 'Terminate':
            workerAbort.abort();
            ws.close();
            break;
        }
      });
    });
    ws.once('close', () => workerAbort.abort());
  }

  async #synthesize(
    ws: WebSocket,
    take: () => WorkItem | undefined,
    state: ServerState,
    session: Session,
    signal: AbortSignal,
    wait: () => Promise<void>,
  ): Promise<void> {
    const language = session.params.language ?? 'english';
    let late: Json | undefined;
    while (!signal.aborted) {
      let item = take();
      if (!item) {
        if (late && !this.#holdLateWordTimestamps) {
          this.#send(ws, late);
          late = undefined;
        }
        await Promise.race([wait(), aborted(signal)]);
        if (signal.aborted) return;
        item = take();
        if (!item) continue;
      }

      const flushId = item.assigned ?? state.flushId;
      state.inFlight = flushId;
      const audioStartMs = state.timelineMs;
      const frameCount = this.#silentTexts.has(item.text.trim()) ? 0 : this.framesPerRequest;
      const frames = Array.from({ length: frameCount }, () => pcm(FRAME_BYTES, flushId));
      for (let i = 0; i < frames.length; i++) {
        await Promise.race([delay(this.frameDelay), aborted(signal)]);
        if (signal.aborted) return;
        this.#send(ws, {
          type: 'Audio',
          audio: frames[i]!.toString('base64'),
          flush_id: flushId,
        });
        state.timelineMs += 80;
        if (i === 0 && late) {
          this.#send(ws, late);
          late = undefined;
        }
      }
      this.audioByRequest.push(Buffer.concat(frames));
      const durationMs = frameCount * 80;
      if (item.assigned === undefined) state.flushId++;
      this.flushDones++;
      this.#send(ws, {
        type: 'FlushDone',
        flush_id: flushId,
        audio_duration_ms: durationMs,
      });
      if (this.#errorAfterFlushDones?.[0] === this.flushDones) {
        const providerError = this.#errorAfterFlushDones[1];
        this.#send(ws, providerError);
        ws.close(Number(providerError.error_code), 'See Error message for details');
        return;
      }

      const dropped = this.#dropWordTimestamps;
      if (
        session.wordTimingsFrame !== undefined &&
        frameCount > 0 &&
        dropped !== true &&
        !(dropped instanceof Set && dropped.has(flushId))
      ) {
        const tokens = wordUnits(item.text, language);
        const step = Math.floor(durationMs / Math.max(tokens.length, 1));
        const wordTimestamps: Json = {
          type: session.wordTimingsFrame,
          flush_id: flushId,
          audio_start_ms: audioStartMs,
          words: tokens.map((word, i) => ({
            word,
            start: audioStartMs + i * step,
            end: audioStartMs + (i + 1) * step,
            confidence: 0.9,
          })),
        };
        if (this.#wordTimestampsAfterCancelled) this.#heldWordTimestamps.push(wordTimestamps);
        else if (this.#lateWordTimestamps) late = wordTimestamps;
        else this.#send(ws, wordTimestamps);
      }
    }
  }

  #send(ws: WebSocket, value: Json): void {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(value));
  }
}

function delay(ms: number): Promise<void> {
  if (!ms) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function aborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) =>
    signal.addEventListener('abort', () => resolve(), { once: true }),
  );
}

async function withServer(
  options: FakeServerOptions,
  run: (server: FakeServer) => Promise<void>,
): Promise<void> {
  const server = await new FakeServer(options).start();
  try {
    await run(server);
  } finally {
    await server.close();
  }
}

function makeTts(server: FakeServer, options: Partial<TTSOptions> = {}): TTS {
  return new TTS({ apiKey: 'test-key', baseUrl: server.baseUrl, ...options });
}

interface SpeakResult {
  audio: Buffer;
  timed: NonNullable<tts.SynthesizedAudio['timedTranscripts']>;
  segments: Set<string>;
}

async function speak(engine: TTS, chunks: string[], maxRetry = 0): Promise<SpeakResult> {
  const stream = engine.stream({
    connOptions: { ...CONN_OPTIONS, maxRetry },
  });
  const audio: Buffer[] = [];
  const timed: SpeakResult['timed'] = [];
  const segments = new Set<string>();
  for (const chunk of chunks) stream.pushText(chunk);
  stream.endInput();
  try {
    for await (const event of stream) {
      if (typeof event === 'symbol') continue;
      audio.push(frameBuffer(event.frame.data));
      timed.push(...(event.timedTranscripts ?? []));
      segments.add(event.segmentId);
    }
    if (stream.error) throw stream.error;
    return { audio: Buffer.concat(audio), timed, segments };
  } finally {
    stream.close();
  }
}

async function speakEagerly(
  engine: TTS,
  chunks: string[],
  waitAfter: Set<number>,
  flushFirst = false,
): Promise<string> {
  const stream = engine.stream({ connOptions: CONN_OPTIONS });
  const timed: SpeakResult['timed'] = [];
  const events = stream[Symbol.asyncIterator]();
  try {
    if (flushFirst) stream.flush();
    for (let index = 0; index < chunks.length; index++) {
      stream.pushText(chunks[index]!);
      if (waitAfter.has(index)) {
        const pushed = timed.length;
        while (timed.length === pushed) {
          const event = await events.next();
          if (event.done) break;
          if (typeof event.value !== 'symbol') timed.push(...(event.value.timedTranscripts ?? []));
        }
      }
    }
    stream.endInput();
    while (true) {
      const event = await events.next();
      if (event.done) break;
      if (typeof event.value !== 'symbol') timed.push(...(event.value.timedTranscripts ?? []));
    }
    return timedText(timed);
  } finally {
    stream.close();
  }
}

function frameBuffer(data: Int16Array): Buffer {
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

function stripPadding(audio: Buffer, expectedLength: number): Buffer {
  expect([...audio.subarray(expectedLength)].every((byte) => byte === 0)).toBe(true);
  return audio.subarray(0, expectedLength);
}

function timedText(timed: SpeakResult['timed']): string {
  return timed.map((word) => word.text).join('');
}

function optionsOf(engine: TTS): TTSOptions {
  return (engine as TTS & { _opts: TTSOptions })._opts;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('AssemblyAI TTS configuration', () => {
  it('normalizes voice and language', () => {
    let engine = new TTS({ apiKey: 'k' });
    expect([optionsOf(engine).voice, optionsOf(engine).language, optionsOf(engine).model]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    expect(engine.model).toBe(DEFAULT_MODEL);

    engine = new TTS({ apiKey: 'k', voice: null, language: null, model: null });
    expect([optionsOf(engine).voice, optionsOf(engine).language, optionsOf(engine).model]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);

    engine = new TTS({ apiKey: 'k', voice: ' aai-vera ' });
    expect([optionsOf(engine).voice, optionsOf(engine).language]).toEqual(['aai-vera', undefined]);
    for (const language of ['spanish', 'Spanish', 'es', 'es-MX', 'spa']) {
      expect(optionsOf(new TTS({ apiKey: 'k', language })).language).toBe('spanish');
    }
    expect(optionsOf(new TTS({ apiKey: 'k', language: 'pt-BR' })).language).toBe('portuguese');
    expect(optionsOf(new TTS({ apiKey: 'k', language: 'ja' })).language).toBe('japanese');
    expect(optionsOf(new TTS({ apiKey: 'k', language: 'Klingon' })).language).toBe('klingon');
    expect(() => new TTS({ apiKey: 'k', voice: ' ' })).toThrow(/voice/i);
    expect(() => new TTS({ apiKey: 'k', language: '' })).toThrow(/language/i);
  });

  it.each([
    ['yue', 'cantonese'],
    ['yue-HK', 'cantonese'],
    ['zh-HK', 'cantonese'],
    ['zh_hk', 'cantonese'],
    ['zh-Hant-HK', 'cantonese'],
    ['zh-MO', 'cantonese'],
    ['Cantonese', 'cantonese'],
    ['zh', 'chinese'],
    ['zh-CN', 'chinese'],
    ['zh-TW', 'chinese'],
    ['zh-Hant', 'chinese'],
    ['cmn', 'chinese'],
    ['mandarin', 'chinese'],
    ['Mandarin', 'chinese'],
    ['cmn-HK', 'chinese'],
    ['cmn-Hans-HK', 'chinese'],
    ['cmn-Hant-MO', 'chinese'],
    ['zh-cmn-HK', 'chinese'],
    ['zh-yue', 'cantonese'],
    ['zh-yue-HK', 'cantonese'],
    ['no', 'norwegian'],
    ['nb', 'norwegian'],
    ['nb-NO', 'norwegian'],
    ['nn', 'norwegian'],
    ['nob', 'norwegian'],
    ['nno', 'norwegian'],
    ['norwegian', 'norwegian'],
    ['he', 'hebrew'],
    ['he-IL', 'hebrew'],
    ['iw', 'hebrew'],
    ['iw-IL', 'hebrew'],
    ['vi', 'vietnamese'],
    ['sv', 'swedish'],
    ['nl', 'dutch'],
    ['ru', 'russian'],
    ['da', 'danish'],
    ['hi', 'hindi'],
    ['ar', 'arabic'],
    ['ro', 'romanian'],
    ['fi', 'finnish'],
    ['ko', 'korean'],
    ['ur', 'urdu'],
    ['ca', 'catalan'],
    ['tr', 'turkish'],
    ['af', 'afrikaans'],
  ])('maps language %s to %s', (language, expected) => {
    expect(optionsOf(new TTS({ apiKey: 'k', language })).language).toBe(expected);
  });

  it('accepts custom voices and models', () => {
    const clone = '01a142a4-66f3-7315-b15f-668b6edfb595';
    let engine = new TTS({ apiKey: 'k', voice: ` ${clone} ` });
    expect([optionsOf(engine).voice, optionsOf(engine).language, optionsOf(engine).model]).toEqual([
      clone,
      undefined,
      undefined,
    ]);
    engine = new TTS({ apiKey: 'k', voice: 'my-voice', language: 'es', model: 'latest' });
    expect([optionsOf(engine).voice, optionsOf(engine).language, engine.model]).toEqual([
      'my-voice',
      'spanish',
      'latest',
    ]);
    expect(() => new TTS({ apiKey: 'k', model: ' ' })).toThrow(/model/i);
  });

  it('updates options', () => {
    const engine = new TTS({ apiKey: 'k', voice: 'aai-vera', language: 'es' });
    engine.updateOptions({ voice: 'clone', language: 'fr', model: 'latest' });
    expect([optionsOf(engine).voice, optionsOf(engine).language, engine.model]).toEqual([
      'clone',
      'french',
      'latest',
    ]);
    engine.updateOptions({ language: null });
    expect([optionsOf(engine).voice, optionsOf(engine).language]).toEqual(['clone', undefined]);
    engine.updateOptions({ voice: null, model: null });
    expect([optionsOf(engine).voice, optionsOf(engine).model, engine.model]).toEqual([
      undefined,
      undefined,
      DEFAULT_MODEL,
    ]);
    expect(() => engine.updateOptions({ voice: ' ' })).toThrow(/voice/i);
    expect(() => engine.updateOptions({ model: ' ' })).toThrow(/model/i);
  });

  it('rejects an invalid sample rate', () => {
    expect(() => new TTS({ apiKey: 'k', sampleRate: 12345 })).toThrow(/sample.?rate/i);
  });

  it('requires an API key or reads it from the environment', () => {
    vi.stubEnv('ASSEMBLYAI_API_KEY', '');
    expect(() => new TTS()).toThrow(/API key/i);
    vi.stubEnv('ASSEMBLYAI_API_KEY', 'from-env');
    expect(optionsOf(new TTS()).apiKey).toBe('from-env');
  });

  it('updates each option independently', () => {
    const engine = new TTS({ apiKey: 'k', voice: 'aai-anna' });
    engine.updateOptions({ language: 'fr' });
    expect([optionsOf(engine).voice, optionsOf(engine).language]).toEqual(['aai-anna', 'french']);
    engine.updateOptions({ voice: 'aai-linda-3' });
    expect([optionsOf(engine).voice, optionsOf(engine).language]).toEqual([
      'aai-linda-3',
      'french',
    ]);
  });

  it('splits request text at service limits', () => {
    expect(_splitRequestText('  hello there  ')).toEqual(['hello there']);
    expect(_splitRequestText('   ')).toEqual([]);
    const words = Array(1000).fill('word').join(' ');
    let pieces = _splitRequestText(words);
    expect(pieces.every((piece) => piece.length <= _MAX_REQUEST_CHARS)).toBe(true);
    expect(pieces.join(' ')).toBe(words);

    const blob = 'é'.repeat(85);
    expect(_splitRequestText(`The digest is ${blob}.`)).toEqual([`The digest is ${blob}.`]);

    const chinese = '我用拍照。'.repeat(900);
    pieces = _splitRequestText(chinese);
    expect(pieces.map((piece) => Array.from(piece).length)).toEqual([2000, 2000, 500]);
    expect(pieces.join('')).toBe(chinese);

    const lines = Array(100).fill('w'.repeat(39)).join('\n');
    pieces = _splitRequestText(lines);
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.every((piece) => piece.length <= _MAX_REQUEST_CHARS)).toBe(true);
    expect(pieces.flatMap((piece) => piece.split(/\s+/).map((run) => run.length))).toEqual(
      Array(100).fill(39),
    );
  });

  it.each([
    ['Hello.', ' '],
    ['He said "hi."', ' '],
    ['你好。', ''],
    ['他说：“好的，我们明天见。”', ''],
    ['好的……', ''],
    ['ありがとうございます!また来てね?', ''],
    ['我用iPhone15。', ''],
    ['Hello」', ''],
    ['...', ' '],
  ])('chooses the transcript separator for %s', (text, separator) => {
    expect(_requestSeparator(text)).toBe(separator);
  });

  it.each([
    [
      'Hi, thanks for calling.',
      ['Hi,', 'thanks', 'for', 'calling.'],
      ['Hi, ', 'thanks ', 'for ', 'calling. '],
    ],
    [
      '我用iPhone15拍照。',
      ['我', '用', 'iPhone15', '拍', '照。'],
      ['我', '用', 'iPhone15', '拍', '照。'],
    ],
    ['今日は 晴れ', ['今', '日', 'は', '晴', 'れ'], ['今', '日', 'は ', '晴', 'れ']],
    ['one  two\nthree', ['one', 'two', 'three'], ['one  ', 'two\n', 'three ']],
    ['one two three', ['one', 'two'], ['one ', 'two three ']],
    ['one two three', ['one', 'too', 'three'], ['one ', 'too ', 'three ']],
    [
      'Hi, thanks for calling.',
      ['Hi', 'thanks', 'for', 'calling'],
      ['Hi ', 'thanks ', 'for ', 'calling '],
    ],
    ['anything', [], []],
  ])('slices word units from request text %#', (text, units, expected) => {
    expect(
      _wordTexts(text as string, units as string[], _requestSeparator(text as string)),
    ).toEqual(expected);
  });

  it('uses the supplied final word separator', () => {
    expect(_wordTexts('你好。', ['你', '好。'], ' ')).toEqual(['你', '好。 ']);
    expect(_wordTexts('Hello.', ['Hello.'], '\n')).toEqual(['Hello.\n']);
  });

  it.each([
    ['「はい」「……」と彼は言った。', ['「は', 'い」「……」', 'と', '彼', 'は', '言', 'っ', 'た。']],
    ['気温は3.5度です。', ['気', '温', 'は', '3.5', '度', 'で', 'す。']],
    ['我用iPhone15拍照。', ['我', '用', 'iPhone15', '拍', '照。']],
    ['你好。「Your', ['你', '好。', '「Your']],
  ])('models CJK word-boundary units for %s', (text, expected) => {
    const language = /[\u3040-\u30ff]/u.test(text) ? 'japanese' : 'chinese';
    expect(wordUnits(text, language)).toEqual(expected);
    expect(wordUnits(text, language).join('')).toBe(text.split(/\s+/u).join(''));
  });

  it('tracks input text while ignoring tokenizer whitespace changes', () => {
    const source = new _InputText();
    source.push('Hello  there.\nHow ');
    source.push('are you?');
    expect(source.locate('Hello there.')).toEqual([0, 13]);
    expect(source.separatorAfter(13)).toBe('\n');
    expect(source.locate('How are you?')).toEqual([14, 26]);
    expect(source.separatorAfter(26)).toBeUndefined();
    source.push('  Fine.');
    expect(source.separatorAfter(26)).toBe('  ');
    expect(source.locate('   ')).toBeUndefined();
  });

  it('stops aligning input text after a mismatch', () => {
    const source = new _InputText();
    source.push('Hello there. How are you?');
    expect(source.locate('HELLO there.')).toBeUndefined();
    expect(source.locate('How are you?')).toBeUndefined();
  });
});

describe('AssemblyAI TTS streaming', () => {
  it('sends one request per sentence', async () => {
    await withServer({}, async (server) => {
      const engine = makeTts(server, { voice: 'aai-anna', language: 'en' });
      try {
        const { audio, timed, segments } = await speak(engine, [
          'Hi, thanks for ',
          'calling. How can I ',
          'help you today?',
        ]);
        const session = server.sessions[0]!;
        expect(session.authorization).toBe('test-key');
        expect(session.params).toEqual({
          voice_id: 'aai-anna',
          language: 'english',
          sample_rate: '24000',
          encoding: 'pcm_s16le',
          word_timestamps: 'true',
        });
        expect(server.frames('Generate').map((frame) => frame.text)).toEqual([
          'Hi, thanks for calling.',
          'How can I help you today?',
        ]);
        expect(server.frames('Flush')).toHaveLength(2);
        const expected = Buffer.concat(server.audioByRequest);
        expect(stripPadding(audio, expected.length)).toEqual(expected);
        expect(segments.size).toBe(1);
        expect(timed.map((word) => word.text)).toEqual([
          'Hi, ',
          'thanks ',
          'for ',
          'calling. ',
          'How ',
          'can ',
          'I ',
          'help ',
          'you ',
          'today? ',
        ]);
        const starts = timed.map((word) => word.startTime!);
        expect(starts).toEqual([...starts].sort((a, b) => a - b));
        expect(starts[0]).toBeCloseTo(0);
        const secondRequestStart = server.framesPerRequest * 0.08;
        expect(timed[4]!.startTime).toBeCloseTo(secondRequestStart);
        expect(timed.at(-1)!.endTime).toBeCloseTo(2 * secondRequestStart);
      } finally {
        await engine.close();
      }
    });
  });

  it('reuses the connection and drops stale frames', async () => {
    await withServer({}, async (server) => {
      const engine = makeTts(server);
      try {
        const firstResult = await speak(engine, ['First reply here.']);
        const secondResult = await speak(engine, ['Second reply here.']);
        expect(server.sessions).toHaveLength(1);
        expect(server.frames('Cancel')).toEqual([]);
        expect(stripPadding(firstResult.audio, server.audioByRequest[0]!.length)).toEqual(
          server.audioByRequest[0],
        );
        expect(stripPadding(secondResult.audio, server.audioByRequest[1]!.length)).toEqual(
          server.audioByRequest[1],
        );
        expect(timedText(firstResult.timed)).toBe('First reply here. ');
        expect(timedText(secondResult.timed)).toBe('Second reply here. ');
        expect(secondResult.timed[0]!.startTime).toBeCloseTo(0);
      } finally {
        await engine.close();
      }
    });
  });

  it.each<FlushIdModel>(['live', 'documented'])(
    'cancels an interrupted stream and frees the socket (%s ids)',
    async (flushIdModel) => {
      await withServer({ framesPerRequest: 40, frameDelay: 10, flushIdModel }, async (server) => {
        const engine = makeTts(server);
        try {
          const stream = engine.stream({ connOptions: CONN_OPTIONS });
          stream.pushText('This reply gets interrupted by the user.');
          stream.endInput();
          for await (const event of stream) {
            if (typeof event !== 'symbol') break;
          }
          stream.close();
          await stream.done.await;
          server.framesPerRequest = 2;
          server.frameDelay = 0;
          const result = await speak(engine, ['After the interruption.']);
          expect(server.sessions).toHaveLength(1);
          expect(server.frames('Cancel')).toHaveLength(1);
          const expected = server.audioByRequest.at(-1)!;
          expect(stripPadding(result.audio, expected.length)).toEqual(expected);
          expect(timedText(result.timed)).toBe('After the interruption. ');
        } finally {
          await engine.close();
        }
      });
    },
  );

  it('falls back to sentence timing when word timestamps are missing', async () => {
    await withServer({ dropWordTimestamps: true }, async (server) => {
      const engine = makeTts(server);
      try {
        const { timed } = await speak(engine, [
          'The first sentence is right here. The second one is over there.',
        ]);
        expect(timed.map((value) => value.text)).toEqual([
          'The first sentence is right here. ',
          'The second one is over there. ',
        ]);
        expect(timed[0]!.startTime).toBeCloseTo(0);
        expect(timed[1]!.startTime).toBeCloseTo(server.framesPerRequest * 0.08);
      } finally {
        await engine.close();
      }
    });
  });

  it('keeps transcript order when one request misses word timestamps', async () => {
    await withServer({ dropWordTimestamps: new Set([0]) }, async (server) => {
      const engine = makeTts(server);
      try {
        const { timed } = await speak(engine, [
          'The first sentence is right here. The second one is over there.',
        ]);
        expect(timed.map((value) => value.text)).toEqual([
          'The first sentence is right here. ',
          ...'The second one is over there.'.split(' ').map((word) => `${word} `),
        ]);
        const starts = timed.map((word) => word.startTime!);
        expect(starts).toEqual([...starts].sort((a, b) => a - b));
      } finally {
        await engine.close();
      }
    });
  });

  it.each([false, true])('supports word timings under %s names', async (legacyNames) => {
    await withServer({ legacyNames }, async (server) => {
      const warn = vi.spyOn(log(), 'warn').mockImplementation(() => undefined);
      const engine = makeTts(server);
      try {
        const { timed } = await speak(engine, ['The first sentence. The second one.']);
        const session = server.sessions[0]!;
        expect(session.params.word_timestamps).toBe('true');
        expect(session.params.word_boundaries).toBeUndefined();
        expect(session.wordTimingsFrame).toBe(legacyNames ? 'WordBoundaries' : 'WordTimestamps');
        expect(timed.map((word) => word.text)).toEqual([
          'The ',
          'first ',
          'sentence. ',
          'The ',
          'second ',
          'one. ',
        ]);
        expect(warn).not.toHaveBeenCalledWith(
          expect.anything(),
          expect.stringContaining('cannot supply word timings'),
        );
      } finally {
        await engine.close();
        warn.mockRestore();
      }
    });
  });

  it.each([false, true])(
    'paces per sentence when the session has no word timestamps (legacy=%s)',
    async (legacyNames) => {
      await withServer({ wordTimestamps: false, legacyNames }, async (server) => {
        const warn = vi.spyOn(log(), 'warn').mockImplementation(() => undefined);
        const engine = makeTts(server);
        try {
          const { timed } = await speak(engine, [
            'The first sentence is right here. The second one is over there.',
          ]);
          expect(timed.map((value) => value.text)).toEqual([
            'The first sentence is right here. ',
            'The second one is over there. ',
          ]);
          expect(warn).toHaveBeenCalledWith(
            expect.anything(),
            expect.stringContaining('cannot supply word timings'),
          );
        } finally {
          await engine.close();
          warn.mockRestore();
        }
      });
    },
  );

  it.each([false, true])('can disable word timestamps (legacy=%s)', async (legacyNames) => {
    await withServer({ legacyNames }, async (server) => {
      const engine = makeTts(server, { wordTimestamps: false });
      try {
        expect(engine.capabilities.alignedTranscript).toBe(false);
        const { timed } = await speak(engine, ['Nothing timed here.']);
        expect(server.sessions[0]!.params.word_timestamps).toBe('false');
        expect(server.sessions[0]!.wordTimingsFrame).toBe(
          legacyNames ? 'WordBoundaries' : undefined,
        );
        expect(timed).toEqual([]);
      } finally {
        await engine.close();
      }
    });
  });

  it('supports one-shot synthesis', async () => {
    await withServer({}, async (server) => {
      const engine = makeTts(server);
      try {
        const frame = await engine.synthesize('A one-shot synthesis.', CONN_OPTIONS).collect();
        expect(frame.sampleRate).toBe(SAMPLE_RATE);
        const expected = server.audioByRequest[0]!;
        expect(stripPadding(frameBuffer(frame.data), expected.length)).toEqual(expected);
      } finally {
        await engine.close();
      }
    });
  });

  it('splits a long sentence into requests', async () => {
    const text = `${Array(900).fill('word').join(' ')}.`;
    await withServer({ framesPerRequest: 1 }, async (server) => {
      const engine = makeTts(server);
      try {
        await speak(engine, [text]);
        const generates = server.frames('Generate').map((frame) => String(frame.text));
        expect(generates).toHaveLength(3);
        expect(generates.every((value) => value.length <= _MAX_REQUEST_CHARS)).toBe(true);
        expect(server.frames('Flush')).toHaveLength(3);
      } finally {
        await engine.close();
      }
    });
  });

  it('opens a new session after options change', async () => {
    await withServer({}, async (server) => {
      const engine = makeTts(server);
      try {
        await speak(engine, ['Hello.']);
        engine.updateOptions({ voice: 'aai-paul', language: 'it' });
        await speak(engine, ['Ciao.']);
        expect(server.sessions.map(({ params }) => [params.voice_id, params.language])).toEqual([
          [AUDREY, undefined],
          ['aai-paul', 'italian'],
        ]);
      } finally {
        await engine.close();
      }
    });
  });

  it('drops a prewarmed session when options change during its handshake', async () => {
    await withServer({ beginDelay: 200 }, async (server) => {
      const engine = makeTts(server);
      try {
        engine.prewarm();
        await delay(50);
        engine.updateOptions({ voice: 'aai-paul' });
        await speak(engine, ['Hello.']);
        expect(server.sessions.map(({ params }) => params.voice_id)).toEqual([AUDREY, 'aai-paul']);
        expect(server.frames('Generate')).toHaveLength(1);
        expect(server.sessions[0]!.received).toEqual([]);
      } finally {
        await engine.close();
      }
    });
  });

  it('sends voice and model when connecting', async () => {
    await withServer({}, async (server) => {
      const engine = makeTts(server, { voice: 'clone', model: 'some-model' });
      try {
        await speak(engine, ['Hello.']);
        engine.updateOptions({ voice: 'aai-jane', model: 'assemblyai-tts-1' });
        await speak(engine, ['Hello again.']);
        engine.updateOptions({ model: null });
        await speak(engine, ['And again.']);
        expect(
          server.sessions.map(({ params }) => [
            params.voice,
            params.voice_id,
            params.language,
            params.model_id,
          ]),
        ).toEqual([
          [undefined, 'clone', undefined, 'some-model'],
          [undefined, 'aai-jane', undefined, 'assemblyai-tts-1'],
          [undefined, 'aai-jane', undefined, undefined],
        ]);
      } finally {
        await engine.close();
      }
    });
  });

  it('lets the server select and report the model unless one is set', async () => {
    await withServer({}, async (server) => {
      const engine = makeTts(server, { language: 'ja' });
      try {
        expect(engine.model).toBe(DEFAULT_MODEL);
        await speak(engine, ['こんにちは。']);
        expect(engine.model).toBe(DEFAULT_MODEL);

        engine.updateOptions({ language: 'es', model: 'assemblyai-tts-1' });
        expect(engine.model).toBe(DEFAULT_MODEL);
        await speak(engine, ['Hola.']);
        expect(engine.model).toBe('assemblyai-tts-1');

        engine.updateOptions({ model: 'latest' });
        await speak(engine, ['Hola otra vez.']);
        expect(engine.model).toBe(DEFAULT_MODEL);

        engine.updateOptions({ model: null });
        await speak(engine, ['Hola de nuevo.']);
        expect(engine.model).toBe(DEFAULT_MODEL);
        expect(server.sessions.map(({ params }) => params.model_id)).toEqual([
          undefined,
          'assemblyai-tts-1',
          'latest',
          undefined,
        ]);
      } finally {
        await engine.close();
      }
    });
  });

  it('does not take the model from a stale prewarmed session', async () => {
    await withServer({ beginDelay: 500 }, async (server) => {
      const engine = makeTts(server);
      try {
        engine.prewarm();
        await delay(200);
        engine.updateOptions({ model: 'assemblyai-tts-1' });
        await delay(600);
        expect(engine.model).toBe('assemblyai-tts-1');
      } finally {
        await engine.close();
      }
    });
  });

  it('keeps a reply on its session model after options change', async () => {
    await withServer({ frameDelay: 50 }, async (server) => {
      const engine = makeTts(server);
      const models: string[] = [];
      engine.on('metrics_collected', (metrics) => models.push(metrics.metadata?.modelName ?? ''));
      const stream = engine.stream({ connOptions: CONN_OPTIONS });
      const events = stream[Symbol.asyncIterator]();
      try {
        stream.pushText('Hello there.');
        stream.endInput();
        let event = await events.next();
        while (!event.done && typeof event.value === 'symbol') event = await events.next();
        engine.updateOptions({ language: 'es' });
        while (!(await events.next()).done) {}
        await delay(50);
        expect(models).toEqual([DEFAULT_MODEL]);
      } finally {
        stream.close();
        await engine.close();
      }
    });
  });

  it('uses Audrey only for English when no voice is set', async () => {
    await withServer({}, async (server) => {
      const engine = makeTts(server);
      try {
        await speak(engine, ['Hello.']);
        engine.updateOptions({ language: 'ja' });
        await speak(engine, ['こんにちは。']);
        engine.updateOptions({ voice: 'aai-anna' });
        await speak(engine, ['こんにちは。']);
        engine.updateOptions({ voice: null, language: null });
        await speak(engine, ['Hello again.']);
        expect(server.sessions.map(({ params }) => [params.voice_id, params.language])).toEqual([
          [AUDREY, undefined],
          [undefined, 'japanese'],
          ['aai-anna', 'japanese'],
          [AUDREY, undefined],
        ]);
      } finally {
        await engine.close();
      }
    });
  });

  it.each([
    ['ja', ['今日はいい天気ですね。', '東京タワーに行きました！']],
    ['zh', ['我用iPhone15拍照。', '「你好」，他说。']],
    ['yue', ['我哋今日去飲茶。', '「你好」，佢話。']],
  ])('keeps %s aligned transcripts unspaced', async (language, sentences) => {
    await withServer({}, async (server) => {
      const engine = makeTts(server, {
        language,
        tokenizer: new tokenize.blingfire.SentenceTokenizer({ minSentenceLength: 1 }),
      });
      try {
        const { timed } = await speak(engine, [sentences.join('')]);
        expect(server.frames('Generate').map((frame) => frame.text)).toEqual(sentences);
        expect(timedText(timed)).toBe(sentences.join(''));
      } finally {
        await engine.close();
      }
    });
  });

  it.each([false, true])(
    'keeps original sentence spacing with word timings disabled=%s',
    async (dropWordTimestamps) => {
      const text = '您的订单已经确认。\n明天就会送达。\nYour order is confirmed.\n请留意配送通知。';
      await withServer({ dropWordTimestamps }, async (server) => {
        const engine = makeTts(server, {
          language: 'zh',
          tokenizer: new tokenize.blingfire.SentenceTokenizer({ minSentenceLength: 1 }),
        });
        try {
          const { timed } = await speak(engine, [text]);
          expect(timedText(timed)).toBe(text);
        } finally {
          await engine.close();
        }
      });
    },
  );

  it.each([false, true])(
    'keeps the input spacing across sentence boundaries with word timings disabled=%s',
    async (dropWordTimestamps) => {
      const cases: Array<[string, string, string]> = [
        [
          'ja',
          'ご予約ありがとうございます。12時にお越しください。',
          'ご予約ありがとうございます。12時にお越しください。',
        ],
        [
          'zh',
          '你好。「Your order is confirmed.」好的。',
          '你好。「Your order is confirmed.」好的。',
        ],
        [
          'zh',
          '你好。 「Your order is confirmed.」 好的。',
          '你好。 「Your order is confirmed.」 好的。',
        ],
        [
          'en',
          'Hi, thanks for calling.  How can I help you today?',
          'Hi, thanks for calling.  How can I help you today? ',
        ],
      ];
      for (const [language, text, expected] of cases) {
        await withServer({ dropWordTimestamps }, async (server) => {
          const engine = makeTts(server, {
            language,
            tokenizer: new tokenize.blingfire.SentenceTokenizer({ minSentenceLength: 1 }),
          });
          try {
            const { timed } = await speak(engine, [text]);
            expect(timedText(timed)).toBe(expected);
          } finally {
            await engine.close();
          }
        });
      }
    },
  );

  it.each([false, true])(
    'drops whitespace introduced by the tokenizer with word timings disabled=%s',
    async (dropWordTimestamps) => {
      await withServer({ dropWordTimestamps }, async (server) => {
        const engine = makeTts(server, {
          language: 'zh',
          tokenizer: new tokenize.blingfire.SentenceTokenizer({ minSentenceLength: 1 }),
        });
        try {
          const { timed } = await speak(engine, ['你好。世界。']);
          expect(timedText(timed)).toBe('你好。世界。');
        } finally {
          await engine.close();
        }
      });
    },
  );

  it.each([
    ['zh', ['你好。', ' Hello there.', ' 世界。']],
    ['en', ['Hello there.', '\nHow are you?', '\nFine.']],
  ])('keeps %s spacing when later text arrives after timings', async (language, chunks) => {
    await withServer({}, async (server) => {
      const engine = makeTts(server, { language, tokenizer: new EagerTokenizer() });
      try {
        const transcript = await speakEagerly(
          engine,
          chunks,
          new Set(chunks.slice(0, -1).map((_, index) => index)),
        );
        expect(transcript).toBe(chunks.join('') + _requestSeparator(chunks.at(-1)!));
      } finally {
        await engine.close();
      }
    });
  });

  it('ends pending transcript whitespace at end of input', async () => {
    await withServer({}, async (server) => {
      const engine = makeTts(server, { tokenizer: new EagerTokenizer() });
      try {
        expect(await speakEagerly(engine, ['Hello there.', '\n'], new Set([0]))).toBe(
          'Hello there. ',
        );
      } finally {
        await engine.close();
      }
    });
  });

  it('carries pending whitespace across a request without audio', async () => {
    await withServer({ silentTexts: new Set(['.']) }, async (server) => {
      const engine = makeTts(server, { tokenizer: new EagerTokenizer() });
      try {
        expect(
          await speakEagerly(engine, ['Hello there.', ' .', ' How are you?'], new Set([0])),
        ).toBe('Hello there. How are you? ');
      } finally {
        await engine.close();
      }
    });
  });

  it.each([
    ['zh', ['你好。', ' Hello there.', ' 世界。']],
    ['en', ['Hello there.', '\n\nHow are you?']],
  ])('does not end %s input on a flush before text', async (language, chunks) => {
    await withServer({}, async (server) => {
      const engine = makeTts(server, { language, tokenizer: new EagerTokenizer() });
      try {
        const transcript = await speakEagerly(
          engine,
          chunks,
          new Set(chunks.slice(0, -1).map((_, index) => index)),
          true,
        );
        expect(transcript).toBe(chunks.join('') + _requestSeparator(chunks.at(-1)!));
      } finally {
        await engine.close();
      }
    });
  });

  it.each([false, true])(
    'falls back after a tokenizer rewrite with word timings disabled=%s',
    async (dropWordTimestamps) => {
      await withServer({ dropWordTimestamps }, async (server) => {
        const engine = makeTts(server, {
          language: 'zh',
          tokenizer: new EagerTokenizer((text) => text.replaceAll('&', 'and')),
        });
        try {
          const { timed } = await speak(engine, ['你好。\nTom & Jerry.\n世界。\nBye.']);
          expect(timedText(timed)).toBe('你好。\nTom and Jerry. 世界。Bye. ');
        } finally {
          await engine.close();
        }
      });
    },
  );

  it('replaces a socket closed while idle', async () => {
    await withServer({}, async (server) => {
      const engine = makeTts(server);
      try {
        await speak(engine, ['Hello.']);
        server.sessions[0]!.ws.send(
          JSON.stringify(
            errorFrame(3008, 'Session reached its maximum duration; open a new connection', {
              error_type: 'session_expired',
              retryable: true,
            }),
          ),
        );
        server.sessions[0]!.ws.close(3008);
        await delay(50);
        const { audio } = await speak(engine, ['Still here.']);
        expect(server.sessions).toHaveLength(2);
        expect(audio.length).toBeGreaterThan(0);
      } finally {
        await engine.close();
      }
    });
  });

  it.each<FlushIdModel>(['live', 'documented'])(
    'waits for Cancelled and drops tail audio (%s ids)',
    async (flushIdModel) => {
      await interruptedFollowupCase(
        {
          framesPerRequest: 40,
          frameDelay: 10,
          tailFramesAfterCancel: 3,
          cancelledDelay: 200,
          flushIdModel,
        },
        'After the interruption.',
      );
    },
  );

  it.each<FlushIdModel>(['live', 'documented'])(
    'handles a second interrupt before the first Cancelled (%s ids)',
    async (flushIdModel) => {
      await withServer(
        { framesPerRequest: 40, frameDelay: 10, cancelledDelay: 300, flushIdModel },
        async (server) => {
          const engine = makeTts(server);
          try {
            let stream = engine.stream({ connOptions: CONN_OPTIONS });
            stream.pushText('The first reply gets interrupted.');
            stream.endInput();
            for await (const event of stream) if (typeof event !== 'symbol') break;
            stream.close();
            await stream.done.await;
            stream = engine.stream({ connOptions: CONN_OPTIONS });
            stream.pushText('The second reply never gets a word in.');
            stream.endInput();
            await delay(100);
            stream.close();
            await stream.done.await;
            server.framesPerRequest = 2;
            server.frameDelay = 0;
            server.cancelledDelay = 0;
            const result = await speak(engine, ['The third reply is heard.']);
            expect(server.sessions).toHaveLength(1);
            expect(server.frames('Cancel')).toHaveLength(2);
            const expected = server.audioByRequest.at(-1)!;
            expect(stripPadding(result.audio, expected.length)).toEqual(expected);
            expect(timedText(result.timed)).toBe('The third reply is heard. ');
          } finally {
            await engine.close();
          }
        },
      );
    },
  );

  it.each<FlushIdModel>(['live', 'documented'])(
    'drops word timestamps arriving after Cancelled (%s ids)',
    async (flushIdModel) => {
      await cancelAfterCompletedRequestCase({
        wordTimestampsAfterCancelled: true,
        flushIdModel,
      });
    },
  );

  it.each<FlushIdModel>(['live', 'documented'])(
    'cancels after some requests completed (%s ids)',
    async (flushIdModel) => {
      await cancelAfterCompletedRequestCase({ flushIdModel });
    },
  );

  it('reads word timings while waiting for more text', async () => {
    await withServer({}, async (server) => {
      const engine = makeTts(server);
      const stream = engine.stream({ connOptions: CONN_OPTIONS });
      const timed: SpeakResult['timed'] = [];
      try {
        stream.pushText('The first sentence. ');
        stream.flush();
        await Promise.race([
          (async () => {
            for await (const event of stream) {
              if (typeof event === 'symbol') continue;
              timed.push(...(event.timedTranscripts ?? []));
              if (timed.length) return;
            }
          })(),
          delay(2000).then(() => {
            throw new Error('timed out waiting for word timestamps');
          }),
        ]);
        stream.endInput();
        expect(timed.every((word) => typeof word.startTime === 'number')).toBe(true);
        expect(timed).toHaveLength(3);
      } finally {
        stream.close();
        await engine.close();
      }
    });
  });

  it('ignores word timestamps from the previous stream', async () => {
    await withServer({ lateWordTimestamps: true, holdLateWordTimestamps: true }, async (server) => {
      const engine = makeTts(server);
      try {
        await speak(engine, ['The first reply.']);
        const { timed } = await speak(engine, ['The second reply.']);
        expect(server.sessions).toHaveLength(1);
        expect(timedText(timed)).toBe('The second reply. ');
      } finally {
        await engine.close();
      }
    });
  });

  it('handles word timestamps trailing the next request audio', async () => {
    await withServer({ lateWordTimestamps: true }, async (server) => {
      const engine = makeTts(server);
      try {
        const { timed } = await speak(engine, [
          'The first sentence is right here. The second one is over there. And a third.',
        ]);
        expect(timedText(timed)).toBe(
          'The first sentence is right here. The second one is over there. And a third. ',
        );
        const starts = timed.map((word) => word.startTime!);
        expect(starts).toEqual([...starts].sort((a, b) => a - b));
        const requestDuration = server.framesPerRequest * 0.08;
        expect(timed[6]!.startTime).toBeCloseTo(requestDuration);
        expect(timed.at(-1)!.endTime).toBeCloseTo(3 * requestDuration);
      } finally {
        await engine.close();
      }
    });
  });

  it('does not hold back audio while word timestamps are missing', async () => {
    await withServer({ dropWordTimestamps: true }, async (server) => {
      const engine = makeTts(server);
      const stream = engine.stream({ connOptions: CONN_OPTIONS });
      try {
        const started = performance.now();
        stream.pushText('A short reply that ends the turn.');
        stream.endInput();
        let received = 0;
        let allAudioAt: number | undefined;
        for await (const event of stream) {
          if (typeof event === 'symbol') continue;
          received += event.frame.data.byteLength;
          if (allAudioAt === undefined && received >= server.framesPerRequest * FRAME_BYTES) {
            allAudioAt = performance.now() - started;
          }
        }
        expect(allAudioAt).toBeDefined();
        expect(allAudioAt!).toBeLessThan(_WORD_TIMESTAMPS_GRACE / 2);
      } finally {
        stream.close();
        await engine.close();
      }
    });
  });

  it('leaks no work when interrupted while connecting', async () => {
    await withServer({ beginDelay: 300 }, async (server) => {
      const engine = makeTts(server, { textPacing: true });
      try {
        for (let i = 0; i < 3; i++) {
          const stream = engine.stream({ connOptions: CONN_OPTIONS });
          stream.pushText('Interrupted before the session opens.');
          await delay(50);
          stream.close();
          await stream.done.await;
        }
      } finally {
        await engine.close();
      }
      for (
        let i = 0;
        i < 20 && server.sessions.some(({ ws }) => ws.readyState === WebSocket.OPEN);
        i++
      ) {
        await delay(10);
      }
      expect(server.sessions.every(({ ws }) => ws.readyState !== WebSocket.OPEN)).toBe(true);
    });
  });
});

async function interruptedFollowupCase(
  options: FakeServerOptions,
  followup: string,
): Promise<void> {
  await withServer(options, async (server) => {
    const engine = makeTts(server);
    try {
      const stream = engine.stream({ connOptions: CONN_OPTIONS });
      stream.pushText('This reply gets interrupted by the user.');
      stream.endInput();
      for await (const event of stream) if (typeof event !== 'symbol') break;
      stream.close();
      await stream.done.await;
      server.framesPerRequest = 2;
      server.frameDelay = 0;
      const result = await speak(engine, [followup]);
      expect(server.sessions).toHaveLength(1);
      const expected = server.audioByRequest.at(-1)!;
      expect(stripPadding(result.audio, expected.length)).toEqual(expected);
      expect(timedText(result.timed)).toBe(`${followup} `);
      expect(result.timed[0]!.startTime).toBeCloseTo(0);
    } finally {
      await engine.close();
    }
  });
}

async function cancelAfterCompletedRequestCase(options: FakeServerOptions): Promise<void> {
  await withServer({ framesPerRequest: 10, frameDelay: 30, ...options }, async (server) => {
    const engine = makeTts(server);
    try {
      const stream = engine.stream({ connOptions: CONN_OPTIONS });
      stream.pushText('The first sentence finishes playing. The second one is cut off.');
      stream.endInput();
      let received = 0;
      for await (const event of stream) {
        if (typeof event === 'symbol') continue;
        received += event.frame.data.byteLength;
        if (received > 12 * FRAME_BYTES) break;
      }
      stream.close();
      await stream.done.await;
      server.framesPerRequest = 2;
      server.frameDelay = 0;
      const result = await speak(engine, ['A fresh reply.']);
      expect(server.frames('Cancel')).toHaveLength(1);
      const expected = server.audioByRequest.at(-1)!;
      expect(stripPadding(result.audio, expected.length)).toEqual(expected);
      expect(timedText(result.timed)).toBe('A fresh reply. ');
      if (options.wordTimestampsAfterCancelled) {
        expect(result.timed[0]!.startTime).toBeCloseTo(0);
      }
    } finally {
      await engine.close();
    }
  });
}

describe('AssemblyAI TTS errors', () => {
  it('does not retry rejected credentials', async () => {
    await withServer(
      { connectError: errorFrame(1008, 'Unauthorized: Invalid API key') },
      async (server) => {
        const engine = makeTts(server);
        try {
          const error = await caught(() => speak(engine, ['Hello.'], 2));
          expect(error).toBeInstanceOf(APIStatusError);
          expect((error as APIStatusError).statusCode).toBe(1008);
          expect((error as APIStatusError).retryable).toBe(false);
          expect(error.message).toContain('Invalid API key');
          expect(server.sessions).toHaveLength(1);
        } finally {
          await engine.close();
        }
      },
    );
  });

  it('reports an unsupported voice error after Begin', async () => {
    await withServer(
      {
        errorAfterBegin: errorFrame(
          3006,
          "Unsupported preset voice 'nobody'. Available on this connection: ['jane'].",
        ),
      },
      async (server) => {
        const engine = makeTts(server, { voice: 'nobody' });
        try {
          const error = await caught(() => speak(engine, ['Hello.'], 2));
          expect(error).toBeInstanceOf(APIStatusError);
          expect((error as APIStatusError).statusCode).toBe(3006);
          expect((error as APIStatusError).retryable).toBe(false);
          expect(server.sessions).toHaveLength(1);
        } finally {
          await engine.close();
        }
      },
    );
  });

  it.each([null, 'assemblyai-tts-1-1'])(
    'adds a migration hint to voice-not-paired errors for model %s',
    async (model) => {
      await withServer(
        {
          connectError: errorFrame(
            3014,
            'Voice clone has no ready pairing with model assemblyai-tts-1-1.',
            { error_type: 'voice_not_paired', retryable: false },
          ),
        },
        async (server) => {
          const engine = makeTts(server, { voice: 'clone', model });
          try {
            const error = await caught(() => speak(engine, ['Hello.'], 2));
            expect(error.message.includes("model: 'assemblyai-tts-1'")).toBe(model === null);
            expect(server.sessions).toHaveLength(1);
          } finally {
            await engine.close();
          }
        },
      );
    },
  );

  it('retries transient errors on a new session', async () => {
    await withServer(
      {
        connectError: errorFrame(
          3005,
          'The TTS service is temporarily unavailable; please reconnect and retry',
        ),
      },
      async (server) => {
        const engine = makeTts(server);
        try {
          const error = await caught(() => speak(engine, ['Hello.'], 1));
          expect(error).toBeInstanceOf(APIStatusError);
          expect((error as APIStatusError).retryable).toBe(true);
          expect(server.sessions).toHaveLength(2);
        } finally {
          await engine.close();
        }
      },
    );
  });

  it.each([
    [errorFrame(3006, 'Generate text is 2500 characters, over the limit.'), false],
    [errorFrame(3010, 'Input text rate exceeded'), false],
    [errorFrame(3009, 'Too many sessions opened for this account'), true],
    [errorFrame(3012, 'The requested voice was not found.'), false],
    [errorFrame(3014, 'Voice v has no ready pairing with model m'), false],
    [errorFrame(3006, 'reworded', { error_type: 'inactivity_timeout', retryable: true }), true],
    [
      errorFrame(3005, 'The server is out of room', { error_type: 'at_capacity', retryable: true }),
      true,
    ],
    [
      errorFrame(3011, 'Audio consumption too slow', {
        error_type: 'audio_backlog',
        retryable: false,
      }),
      false,
    ],
    [
      errorFrame(4321, 'A code added later', { error_type: 'something_new', retryable: false }),
      false,
    ],
  ] as const)('classifies error retryability %#', (frame, retryable) => {
    const error = _errorFromFrame(frame, 's');
    expect(error.retryable).toBe(retryable);
    expect(error.requestId).toBe('s');
    if (frame.error_type) expect(error.message).toContain(String(frame.error_type));
  });

  it('honors retry_after before opening the next session', async () => {
    await withServer(
      {
        connectError: errorFrame(3009, 'Too many sessions; retry in 1 s.', {
          error_type: 'rate_limited',
          retryable: true,
          retry_after_seconds: 0.5,
        }),
      },
      async (server) => {
        const engine = makeTts(server);
        try {
          const started = performance.now();
          const error = await caught(() => speak(engine, ['Hello.'], 1));
          expect(error).toBeInstanceOf(APIStatusError);
          expect(server.sessions).toHaveLength(2);
          expect(performance.now() - started).toBeGreaterThanOrEqual(500);
        } finally {
          await engine.close();
        }
      },
    );
  });

  it('stops retries when retry_after exceeds the timeout', async () => {
    await withServer(
      {
        connectError: errorFrame(3009, 'Too many sessions; retry in 30 s.', {
          error_type: 'rate_limited',
          retryable: true,
          retry_after_seconds: 30,
        }),
      },
      async (server) => {
        const engine = makeTts(server);
        try {
          const error = await caught(() => speak(engine, ['Hello.'], 2));
          expect(error).toBeInstanceOf(APIConnectionError);
          expect((error as APIConnectionError).retryable).toBe(false);
          expect(server.sessions).toHaveLength(1);
        } finally {
          await engine.close();
        }
      },
    );
  });

  it('does not replace an unusable new session in a loop', async () => {
    await withServer({ sessionSeconds: -1 }, async (server) => {
      const engine = makeTts(server);
      try {
        const error = await caught(() => speak(engine, ['Hello.'], 1));
        expect(error).toBeInstanceOf(APIConnectionError);
        expect(error.message).toMatch(/unusable as soon as it opened/i);
        expect(server.sessions).toHaveLength(2);
      } finally {
        await engine.close();
      }
    });
  });

  it('uses a short session', async () => {
    await withServer({ sessionSeconds: 60 }, async (server) => {
      const engine = makeTts(server);
      try {
        const { audio } = await speak(engine, ['Hello.']);
        expect(server.sessions).toHaveLength(1);
        expect(audio.length).toBeGreaterThan(0);
      } finally {
        await engine.close();
      }
    });
  });

  it('sends a long unbroken run whole', async () => {
    const digest = 'f'.repeat(1900);
    await withServer({ framesPerRequest: 1 }, async (server) => {
      const engine = makeTts(server);
      try {
        await speak(engine, [`The digest is ${digest}.`]);
        expect(server.frames('Generate').map((frame) => frame.text)).toEqual([
          `The digest is ${digest}.`,
        ]);
      } finally {
        await engine.close();
      }
    });
  });

  it('raises a mid-stream error after partial audio without retrying', async () => {
    const providerError = errorFrame(
      3005,
      'The TTS service is temporarily unavailable; please reconnect and retry',
    );
    await withServer({ errorAfterFlushDones: [1, providerError] }, async (server) => {
      const engine = makeTts(server);
      try {
        const error = await caught(() =>
          speak(engine, ['The first sentence is right here. The second one is over there.'], 2),
        );
        expect(error).toBeInstanceOf(APIStatusError);
        expect((error as APIStatusError).statusCode).toBe(3005);
        expect((error as APIStatusError).retryable).toBe(true);
        expect(server.sessions).toHaveLength(1);
      } finally {
        await engine.close();
      }
    });
  });
});

async function caught(run: () => Promise<unknown>): Promise<Error> {
  try {
    await run();
  } catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }
  throw new Error('expected operation to fail');
}
