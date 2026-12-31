// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  type APIConnectOptions,
  APIConnectionError,
  APIStatusError,
  ChatMessage,
  DEFAULT_API_CONNECT_OPTIONS,
  createConversationItemAddedEvent,
  stt,
} from '@livekit/agents';
import { stt as testStt } from '@livekit/agents-plugins-test';
import { AudioFrame } from '@livekit/rtc-node';
import { decode, encode } from '@msgpack/msgpack';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type WebSocket, WebSocketServer } from 'ws';
import { STT, type SpeechStream, _closeCodeToStatus } from './stt.js';

type WireMessage = Record<string, unknown>;
type HistoryItem = { role: string; text: string };
type Cleanup = () => void | Promise<void>;

const cleanups: Cleanup[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function createServer() {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(wss, 'listening');
  const address = wss.address() as AddressInfo;
  const sockets: WebSocket[] = [];
  const messages: WireMessage[][] = [];
  wss.on('connection', (socket) => {
    sockets.push(socket);
    const socketMessages: WireMessage[] = [];
    messages.push(socketMessages);
    socket.on('message', (raw) =>
      socketMessages.push(decode(Buffer.from(raw as ArrayBuffer)) as WireMessage),
    );
  });
  cleanups.push(async () => {
    for (const socket of wss.clients) socket.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  });
  return { wss, sockets, messages, baseURL: `http://127.0.0.1:${address.port}` };
}

class EventCollector {
  readonly events: stt.SpeechEvent[] = [];
  readonly done: Promise<void>;

  constructor(stream: SpeechStream) {
    this.done = (async () => {
      for await (const event of stream) this.events.push(event);
    })();
  }

  async waitFor(count: number): Promise<stt.SpeechEvent[]> {
    await waitUntil(() => this.events.length >= count);
    return this.events;
  }
}

async function makeStream(
  opts: ConstructorParameters<typeof STT>[0] = {},
  connOptions: APIConnectOptions = DEFAULT_API_CONNECT_OPTIONS,
) {
  const server = await createServer();
  const fish = new STT({ apiKey: 'test-key', baseURL: server.baseURL, ...opts });
  const stream = fish.stream({ connOptions });
  const collector = new EventCollector(stream);
  cleanups.push(async () => {
    await fish.close();
    await collector.done;
  });
  await waitUntil(() => server.sockets.length === 1 && (server.messages[0]?.length ?? 0) >= 1);
  return { fish, stream, collector, socket: server.sockets[0]!, ...server };
}

function send(socket: WebSocket, message: WireMessage): void {
  socket.send(encode(message));
}

function committed(overrides: WireMessage = {}): WireMessage {
  return {
    type: 'committed',
    turn_index: 0,
    text: "Hi, I'd like to book a table.",
    words: [
      { text: 'Hi', start_ms: 500, end_ms: 900 },
      { text: 'table', start_ms: 2100, end_ms: 2500 },
    ],
    language_code: 'en',
    audio_start_ms: 256,
    audio_end_ms: 3600,
    reason: 'eot',
    degraded: false,
    user_turn: true,
    turn_kind: 'user',
    ...overrides,
  };
}

function sendUserTurn(socket: WebSocket, turnIndex = 0): void {
  send(socket, { type: 'speech_start', turn_index: turnIndex, audio_ms: 256 });
  send(socket, { type: 'user_turn_taken', turn_index: turnIndex, audio_ms: 900 });
}

function silence(durationMs: number, sampleRate = 16000): AudioFrame {
  const samples = Math.floor((sampleRate * durationMs) / 1000);
  return new AudioFrame(new Int16Array(samples), sampleRate, 1, samples);
}

function noRetry(timeoutMs = 1000): APIConnectOptions {
  return { ...DEFAULT_API_CONNECT_OPTIONS, maxRetry: 0, retryIntervalMs: 0, timeoutMs };
}

function assistant(text: string) {
  return createConversationItemAddedEvent(new ChatMessage({ role: 'assistant', content: text }));
}

function user(text: string) {
  return createConversationItemAddedEvent(new ChatMessage({ role: 'user', content: text }));
}

async function waitUntil(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('Fish Audio STT turn events', () => {
  it('test_auto_mode_waits_for_user_turn_taken', async () => {
    const { socket, collector } = await makeStream();
    send(socket, { type: 'speech_start', turn_index: 0, audio_ms: 256 });
    send(socket, { type: 'draft', turn_index: 0, text: 'Hi,', audio_ms: 880 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(collector.events).toEqual([]);

    send(socket, { type: 'user_turn_taken', turn_index: 0, audio_ms: 1280 });
    const events = await collector.waitFor(2);
    expect(events.map((event) => event.type)).toEqual([
      stt.SpeechEventType.START_OF_SPEECH,
      stt.SpeechEventType.INTERIM_TRANSCRIPT,
    ]);
    expect(events[1]?.alternatives?.[0].text).toBe('Hi,');
  });

  it('test_auto_mode_turn_events', async () => {
    const { socket, collector } = await makeStream();
    sendUserTurn(socket);
    send(socket, { type: 'draft', turn_index: 0, text: "Hi, I'd like", audio_ms: 1600 });
    send(socket, {
      type: 'eager_end_of_turn',
      turn_index: 0,
      text: "Hi, I'd like to book a table.",
      language_code: 'en',
      audio_ms: 3000,
    });
    send(socket, committed());

    const events = await collector.waitFor(5);
    expect(events.map((event) => event.type)).toEqual([
      stt.SpeechEventType.START_OF_SPEECH,
      stt.SpeechEventType.INTERIM_TRANSCRIPT,
      stt.SpeechEventType.PREFLIGHT_TRANSCRIPT,
      stt.SpeechEventType.FINAL_TRANSCRIPT,
      stt.SpeechEventType.END_OF_SPEECH,
    ]);
    expect(events[2]?.alternatives?.[0].text).toBe("Hi, I'd like to book a table.");
    const final = events[3]!.alternatives![0];
    expect(final).toMatchObject({
      text: "Hi, I'd like to book a table.",
      language: 'en',
      startTime: 0.5,
      endTime: 2.5,
    });
    expect(final.words?.map((word) => word.text)).toEqual(['Hi', 'table']);
    expect(events[4]?.alternatives?.[0].endTime).toBe(2.5);
  });

  it('test_timestamps_follow_the_stream_offset', async () => {
    const { stream, socket, collector, messages } = await makeStream();
    stream.startTimeOffset = 2;
    stream.pushFrame(silence(20));
    await waitUntil(() => messages[0]!.some((message) => message.type === 'audio'));
    const audioStartedAt = Date.now();
    sendUserTurn(socket);
    send(socket, committed());

    const events = await collector.waitFor(3);
    expect(events[0]!.createdAt).toBeGreaterThanOrEqual(audioStartedAt - 50 + 256);
    expect(events[0]!.createdAt).toBeLessThanOrEqual(audioStartedAt + 50 + 256);
    const final = events[1]!.alternatives![0];
    expect(final.startTime).toBeCloseTo(2.5, 1);
    expect(final.endTime).toBeCloseTo(4.5, 1);
    expect(final.words?.[0]?.startTime).toBeCloseTo(2.5, 1);
    expect(events[2]!.speechEndTime).toBeGreaterThanOrEqual(audioStartedAt - 50 + 2500);
    expect(events[2]!.speechEndTime).toBeLessThanOrEqual(audioStartedAt + 50 + 2500);
  });

  it.each([
    ['the connection is slow', 300, 0, 0],
    ['the audio pauses while connecting', 300, 200, 0],
    ['the first connection fails', 0, 0, 1],
  ])('times speech from when it was pushed: %s', async (_name, delayMs, pauseMs, refusals) => {
    const server = createHttpServer();
    const wss = new WebSocketServer({ noServer: true });
    let attempts = 0;
    server.on('upgrade', (request, socket, head) => {
      if (attempts++ < refusals) {
        socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n');
        return;
      }
      setTimeout(() => wss.handleUpgrade(request, socket, head, onOpen), delayMs);
    });
    const onOpen = (socket: WebSocket) => {
      socket.on('message', (raw) => {
        if ((decode(raw as Buffer) as WireMessage).type !== 'finalize') return;
        send(socket, { type: 'speech_start', turn_index: 0, audio_ms: 0 });
        send(socket, committed());
      });
    };
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const fish = new STT({ apiKey: 'test-key', baseURL: `http://127.0.0.1:${port}` });
    const stream = fish.stream({
      connOptions: { ...DEFAULT_API_CONNECT_OPTIONS, retryIntervalMs: 300 },
    });
    const collector = new EventCollector(stream);
    cleanups.push(async () => {
      await fish.close();
      await collector.done;
      for (const socket of wss.clients) socket.terminate();
      server.close();
    });

    // 20 ms of audio is captured before each push
    const inputStartedAt = Date.now() - 20;
    stream.startTimeOffset = 0.02;
    stream.pushFrame(silence(20));
    if (pauseMs) await new Promise((resolve) => setTimeout(resolve, pauseMs));
    stream.pushFrame(silence(20));
    stream.flush();

    const events = await collector.waitFor(3);
    const final = events[1]!.alternatives![0];
    const toleranceMs = 60;
    expect(Math.abs(events[0]!.createdAt! - inputStartedAt - 256)).toBeLessThan(toleranceMs);
    expect(Math.abs(final.startTime * 1000 - 500)).toBeLessThan(toleranceMs);
    expect(Math.abs(events[2]!.speechEndTime! - inputStartedAt - 2500)).toBeLessThan(toleranceMs);
  });

  it('test_auto_mode_ignores_turns_that_are_not_the_users', async () => {
    const { socket, collector } = await makeStream();
    send(socket, { type: 'speech_start', turn_index: 0, audio_ms: 256 });
    send(socket, { type: 'draft', turn_index: 0, text: '[noise]', audio_ms: 500 });
    send(socket, committed({ user_turn: false, turn_kind: 'other', text: 'mm' }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(collector.events).toEqual([]);
  });

  it('test_non_user_commit_after_start_closes_the_turn', async () => {
    const { socket, collector } = await makeStream();
    sendUserTurn(socket);
    send(socket, committed({ user_turn: false, turn_kind: 'other' }));
    expect((await collector.waitFor(2)).map((event) => event.type)).toEqual([
      stt.SpeechEventType.START_OF_SPEECH,
      stt.SpeechEventType.END_OF_SPEECH,
    ]);
  });

  it('test_user_commit_without_user_turn_taken_still_starts_the_turn', async () => {
    const { socket, collector } = await makeStream();
    send(socket, { type: 'speech_start', turn_index: 0, audio_ms: 256 });
    send(socket, committed());
    expect((await collector.waitFor(3)).map((event) => event.type)).toEqual([
      stt.SpeechEventType.START_OF_SPEECH,
      stt.SpeechEventType.FINAL_TRANSCRIPT,
      stt.SpeechEventType.END_OF_SPEECH,
    ]);
  });

  it('test_empty_user_turn_still_sends_a_final_transcript', async () => {
    const { socket, collector } = await makeStream({ turnDetectionMode: 'manual' });
    send(socket, { type: 'speech_start', turn_index: 0, audio_ms: 256 });
    send(socket, committed({ text: '', words: [], reason: 'finalize' }));
    const events = await collector.waitFor(3);
    expect(events.map((event) => event.type)).toEqual([
      stt.SpeechEventType.START_OF_SPEECH,
      stt.SpeechEventType.FINAL_TRANSCRIPT,
      stt.SpeechEventType.END_OF_SPEECH,
    ]);
    expect(events[1]?.alternatives?.[0].text).toBe('');
  });

  it('test_vad_mode_starts_turn_on_speech_start', async () => {
    const { socket, collector } = await makeStream({ turnDetectionMode: 'vad' });
    send(socket, { type: 'speech_start', turn_index: 0, audio_ms: 384 });
    send(socket, { type: 'draft', turn_index: 0, text: 'Hi', audio_ms: 900 });
    expect((await collector.waitFor(2)).map((event) => event.type)).toEqual([
      stt.SpeechEventType.START_OF_SPEECH,
      stt.SpeechEventType.INTERIM_TRANSCRIPT,
    ]);
  });

  it('test_messages_for_other_turns_are_ignored', async () => {
    const { socket, collector } = await makeStream();
    sendUserTurn(socket, 1);
    await collector.waitFor(1);
    send(socket, { type: 'draft', turn_index: 0, text: 'stale', audio_ms: 10 });
    send(socket, { type: 'eager_end_of_turn', turn_index: 0, text: 'stale' });
    send(socket, committed({ turn_index: 0, user_turn: false, turn_kind: 'other' }));
    send(socket, { type: 'draft', turn_index: 1, text: 'still here' });
    const events = await collector.waitFor(2);
    expect(events.map((event) => [event.type, event.alternatives?.[0].text])).toEqual([
      [stt.SpeechEventType.START_OF_SPEECH, undefined],
      [stt.SpeechEventType.INTERIM_TRANSCRIPT, 'still here'],
    ]);
  });

  it('keeps the open turn when an earlier user turn is committed late', async () => {
    const { socket, collector } = await makeStream();
    sendUserTurn(socket, 1);
    send(socket, committed({ turn_index: 0, text: 'Earlier.' }));
    send(socket, committed({ turn_index: 1, text: 'Later.' }));
    const events = await collector.waitFor(4);
    expect(events.map((event) => [event.type, event.alternatives?.[0].text])).toEqual([
      [stt.SpeechEventType.START_OF_SPEECH, undefined],
      [stt.SpeechEventType.FINAL_TRANSCRIPT, 'Earlier.'],
      [stt.SpeechEventType.FINAL_TRANSCRIPT, 'Later.'],
      [stt.SpeechEventType.END_OF_SPEECH, 'Later.'],
    ]);
  });

  it('test_degraded_commit_uses_turn_bounds', async () => {
    const { socket, collector } = await makeStream();
    sendUserTurn(socket);
    const msg = committed({ degraded: true });
    delete msg.words;
    send(socket, msg);
    const events = await collector.waitFor(3);
    expect(events[1]?.alternatives?.[0]).toMatchObject({ startTime: 0.256, endTime: 3.6 });
    expect(events[1]?.alternatives?.[0].words).toBeUndefined();
    expect(events[2]?.alternatives).toBeUndefined();
  });

  it('test_committed_user_turn_is_kept_as_context', async () => {
    const { socket, sockets, messages } = await makeStream();
    send(socket, committed());
    await new Promise((resolve) => setTimeout(resolve, 20));
    socket.close(1012);
    await waitUntil(() => sockets.length === 2 && (messages[1]?.length ?? 0) >= 1);
    expect((messages[1]![0]!.context as WireMessage).history).toEqual([
      { role: 'user', text: "Hi, I'd like to book a table." },
    ]);
  });

  it('test_session_started_sets_ids', async () => {
    const { socket, collector } = await makeStream();
    send(socket, { type: 'session_started', session_id: 's_1', request_id: 'r_1' });
    sendUserTurn(socket);
    expect((await collector.waitFor(1))[0]?.requestId).toBe('r_1');
  });

  it('test_errors', async () => {
    const recoverable = await makeStream({}, noRetry());
    send(recoverable.socket, {
      type: 'error',
      code: 503,
      error_type: 'engine_error',
      recoverable: true,
    });
    send(recoverable.socket, {
      type: 'error',
      code: 503,
      error_type: 'server_restarting',
      recoverable: true,
    });
    send(recoverable.socket, {
      type: 'error',
      code: 413,
      error_type: 'max_duration_exceeded',
      recoverable: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(recoverable.stream.terminalError).toBeUndefined();

    const invalid = await makeStream({}, noRetry());
    const invalidError = once(invalid.fish, 'error');
    send(invalid.socket, {
      type: 'error',
      code: 400,
      error_type: 'invalid_config',
      message: 'bad config',
      recoverable: false,
    });
    const [{ error: invalidApiError }] = (await invalidError) as Parameters<
      stt.STTCallbacks['error']
    >;
    expect(invalidApiError).toBeInstanceOf(APIStatusError);
    expect((invalidApiError as APIStatusError).statusCode).toBe(400);
    expect((invalidApiError as APIStatusError).retryable).toBe(false);

    const internal = await makeStream({}, noRetry());
    const internalError = once(internal.fish, 'error');
    send(internal.socket, {
      type: 'error',
      code: 500,
      error_type: 'internal',
      recoverable: false,
    });
    const [{ error: internalApiError }] = (await internalError) as Parameters<
      stt.STTCallbacks['error']
    >;
    expect(internalApiError).toBeInstanceOf(APIStatusError);
    expect((internalApiError as APIStatusError).retryable).toBe(true);
  });

  it('test_close_code_to_status', () => {
    expect(_closeCodeToStatus(4400)).toBe(400);
    expect(_closeCodeToStatus(4408)).toBe(408);
    expect(_closeCodeToStatus(1006)).toBe(-1);
  });
});

describe('Fish Audio STT options', () => {
  it('test_default_model', async () => {
    const { fish, wss } = await makeStream();
    expect(fish.model).toBe('transcribe-stream-2');
    const headers: unknown[] = [];
    wss.on('connection', (_socket, request) => headers.push(request.headers.model));
    fish.stream();
    await waitUntil(() => headers.length === 1);
    expect(headers).toEqual(['transcribe-stream-2']);
  });

  it('test_default_config', async () => {
    const { messages } = await makeStream();
    expect(messages[0]![0]).toEqual({
      type: 'config',
      protocol_version: 1,
      audio: { format: 'pcm_s16le', sample_rate: 16000, channels: 1 },
      turn_detection: { mode: 'auto', eager: true },
      results: {
        drafts: true,
        ignore_timestamps: false,
        diarize: false,
        tag_audio_events: false,
      },
    });
  });

  it('test_vad_config', async () => {
    const { messages } = await makeStream({
      turnDetectionMode: 'vad',
      silenceTimeoutMs: 500,
      interimResults: false,
    });
    const config = messages[0]![0]!;
    expect(config.turn_detection).toEqual({ mode: 'vad', silence_timeout_ms: 500 });
    expect((config.results as WireMessage).drafts).toBe(false);
  });

  it('test_sample_rate_validated', () => {
    expect(() => new STT({ apiKey: 'test-key', sampleRate: 11025 })).toThrow();
    expect(() => new STT({ apiKey: 'test-key', sampleRate: 8000 })).not.toThrow();
  });

  it('test_silence_timeout_validated_per_mode', () => {
    expect(() => new STT({ apiKey: 'test-key', silenceTimeoutMs: 700 })).toThrow();
    expect(
      () => new STT({ apiKey: 'test-key', turnDetectionMode: 'vad', silenceTimeoutMs: 700 }),
    ).not.toThrow();
    const fish = new STT({ apiKey: 'test-key' });
    expect(() => fish.updateOptions({ silenceTimeoutMs: 100 })).toThrow();
  });

  it('test_keyterms_are_sanitized', async () => {
    const { messages } = await makeStream({
      keyterms: ['LiveKit', ' LiveKit ', '', 'x'.repeat(33), 'Fish Audio'],
    });
    expect((messages[0]![0]!.context as WireMessage).terms).toEqual(['LiveKit', 'Fish Audio']);
  });

  it('test_keyterms_are_capped', async () => {
    const terms = Array.from({ length: 120 }, (_, index) => `term ${index}`);
    const { messages } = await makeStream({ keyterms: terms });
    expect((messages[0]![0]!.context as WireMessage).terms).toEqual(terms.slice(0, 100));
  });

  it('test_keyterm_updates_are_sent_to_active_streams', async () => {
    const { fish, messages } = await makeStream({ keyterms: ['LiveKit'] });
    fish._updateSessionKeyterms(['Fish Audio']);
    await waitUntil(() => messages[0]!.length >= 2);
    expect(messages[0]![1]).toEqual({
      type: 'configure',
      context: { terms: ['LiveKit', 'Fish Audio'] },
    });

    fish.updateOptions({ keyterms: ['Agents'], silenceTimeoutMs: 4000 });
    await waitUntil(() => messages[0]!.length >= 3);
    expect(messages[0]![2]).toEqual({
      type: 'configure',
      turn_detection: { silence_timeout_ms: 4000 },
      context: { terms: ['Agents', 'Fish Audio'] },
    });
  });

  it('test_eager_update_is_dropped_outside_auto_mode', async () => {
    const { fish, messages } = await makeStream({ turnDetectionMode: 'vad' });
    fish.updateOptions({ eagerEot: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(messages[0]).toHaveLength(1);
  });

  it('test_agent_replies_are_sent_as_context', async () => {
    const { fish, messages } = await makeStream();
    fish._pushConversationItem(user('hello'));
    fish._pushConversationItem(assistant('What time?'));
    await waitUntil(() => messages[0]!.length >= 2);
    expect(messages[0]![1]).toEqual({
      type: 'context_add',
      items: [{ role: 'assistant', text: 'What time?' }],
    });

    const second = fish.stream();
    const secondCollector = new EventCollector(second);
    cleanups.push(async () => {
      second.close();
      await secondCollector.done;
    });
    await waitUntil(() => messages.length === 2 && (messages[1]?.length ?? 0) >= 1);
    expect((messages[1]![0]!.context as WireMessage).history).toEqual([
      { role: 'assistant', text: 'What time?' },
    ]);
  });

  it('test_user_turns_stay_with_their_stream', async () => {
    const { fish, socket, messages } = await makeStream();
    send(socket, committed());
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = fish.stream();
    const secondCollector = new EventCollector(second);
    cleanups.push(async () => {
      second.close();
      await secondCollector.done;
    });
    await waitUntil(() => messages.length === 2 && (messages[1]?.length ?? 0) >= 1);
    expect(messages[1]![0]).not.toHaveProperty('context');
  });

  it('test_context_is_kept_while_disconnected', async () => {
    const server = await createServer();
    const fish = new STT({ apiKey: 'test-key', baseURL: server.baseURL });
    const stream = fish.stream();
    const collector = new EventCollector(stream);
    cleanups.push(async () => {
      await fish.close();
      await collector.done;
    });
    fish._pushConversationItem(assistant('What time?'));
    await waitUntil(() => (server.messages[0]?.length ?? 0) >= 1);
    expect((server.messages[0]![0]!.context as WireMessage).history).toEqual([
      { role: 'assistant', text: 'What time?' },
    ]);
    expect(server.messages[0]).toHaveLength(1);
  });

  it('test_history_is_capped', async () => {
    const server = await createServer();
    const fish = new STT({ apiKey: 'test-key', baseURL: server.baseURL });
    for (let index = 0; index < 40; index++) {
      fish._pushConversationItem(assistant(`${index} ${'x'.repeat(2500)}`));
    }
    const stream = fish.stream();
    const collector = new EventCollector(stream);
    cleanups.push(async () => {
      await fish.close();
      await collector.done;
    });
    await waitUntil(() => (server.messages[0]?.length ?? 0) >= 1);
    const history = (server.messages[0]![0]!.context as WireMessage).history as HistoryItem[];
    expect(history).toHaveLength(32);
    expect(history.every((item) => item.text.length === 2000)).toBe(true);
  });
});

describe('Fish Audio STT wire protocol', () => {
  it('test_wire_protocol_in_manual_mode', async () => {
    const { stream, socket, collector, messages } = await makeStream({
      turnDetectionMode: 'manual',
    });
    stream.pushFrame(silence(30));
    stream.flush();
    await waitUntil(() => messages[0]!.some((message) => message.type === 'finalize'));
    expect(messages[0]![0]!.turn_detection).toEqual({ mode: 'manual' });
    expect(messages[0]!.slice(1).map((message) => message.type)).toEqual([
      'audio',
      'audio',
      'finalize',
    ]);
    expect((messages[0]![1]!.data as Uint8Array).byteLength).toBe(640);
    expect((messages[0]![2]!.data as Uint8Array).byteLength).toBe(320);

    stream.endInput();
    await waitUntil(() => messages[0]!.some((message) => message.type === 'audio_done'));
    send(socket, { type: 'session_done', stats: { audio_ms: 30, turns: 0 } });
    socket.close(1000);
    await collector.done;
    const usage = collector.events.filter(
      (event) => event.type === stt.SpeechEventType.RECOGNITION_USAGE,
    );
    expect(
      usage.reduce((sum, event) => sum + event.recognitionUsage!.audioDuration, 0),
    ).toBeCloseTo(0.03);
  });

  it('test_flush_finalizes_the_turn_in_auto_mode', async () => {
    const { stream, messages } = await makeStream();
    stream.pushFrame(silence(20));
    stream.flush();
    await waitUntil(() => messages[0]!.some((message) => message.type === 'finalize'));
    expect(messages[0]![0]!.turn_detection).toMatchObject({ mode: 'auto' });
  });

  it('test_flush_with_an_open_turn_waits_for_the_commit', async () => {
    const { stream, socket, collector, messages } = await makeStream();
    send(socket, { type: 'speech_start', turn_index: 0, audio_ms: 100 });
    stream.pushFrame(silence(20));
    stream.flush();
    await waitUntil(() => messages[0]!.some((message) => message.type === 'finalize'));
    send(socket, committed({ reason: 'finalize' }));
    stream.endInput();
    await waitUntil(() => messages[0]!.some((message) => message.type === 'audio_done'));
    socket.close(1000);
    await collector.done;
    const transcripts = collector.events.filter(
      (event) => event.type !== stt.SpeechEventType.RECOGNITION_USAGE,
    );
    expect(transcripts.map((event) => event.type)).toEqual([
      stt.SpeechEventType.START_OF_SPEECH,
      stt.SpeechEventType.FINAL_TRANSCRIPT,
      stt.SpeechEventType.END_OF_SPEECH,
    ]);
    expect(transcripts[1]?.alternatives?.[0].text).toBe("Hi, I'd like to book a table.");
  });

  it('sends the audio left below the chunk size when the input ends', async () => {
    const { stream, socket, collector, messages } = await makeStream();
    stream.pushFrame(silence(10));
    stream.pushFrame(silence(10));
    stream.pushFrame(silence(10));
    stream.endInput();
    await waitUntil(() => messages[0]!.some((message) => message.type === 'audio_done'));
    expect(messages[0]!.slice(1).map((message) => message.type)).toEqual([
      'audio',
      'audio',
      'finalize',
      'audio_done',
    ]);
    expect((messages[0]![1]!.data as Uint8Array).byteLength).toBe(640);
    expect((messages[0]![2]!.data as Uint8Array).byteLength).toBe(320);
    socket.close(1000);
    await collector.done;
    expect(collector.events).toMatchObject([
      { type: stt.SpeechEventType.RECOGNITION_USAGE, recognitionUsage: { audioDuration: 0.03 } },
    ]);
  });

  it.each([
    [24000, 10],
    [48000, 30],
    [48000, 1000],
  ])('sends all audio resampled from %i Hz, %i ms before each flush', async (rate, durationMs) => {
    const { stream, messages } = await makeStream();
    const sentSamples = () =>
      messages[0]!
        .filter((message) => message.type === 'audio')
        .reduce((sum, message) => sum + (message.data as Uint8Array).byteLength / 2, 0);
    stream.pushFrame(silence(durationMs, rate));
    stream.flush();
    await waitUntil(() => messages[0]!.some((message) => message.type === 'finalize'));
    expect(sentSamples()).toBe(durationMs * 16);
    stream.pushFrame(silence(durationMs, rate));
    stream.endInput();
    await waitUntil(() => messages[0]!.some((message) => message.type === 'audio_done'));
    expect(sentSamples()).toBe(2 * durationMs * 16);
  });

  it.each([
    ['session_done', 0],
    ['close code 1000', 1000],
    ['close code 1012', 1012],
    ['close code 4413', 4413],
  ])('reports an open turn that is not committed before %s', async (last, code) => {
    const { fish, stream, sockets, socket, collector, messages } = await makeStream();
    const errors: Error[] = [];
    fish.on('error', ({ error }) => errors.push(error));
    sendUserTurn(socket);
    send(socket, { type: 'draft', turn_index: 0, text: 'Book a table for' });
    stream.pushFrame(silence(20));
    stream.endInput();
    await waitUntil(() => messages[0]!.some((message) => message.type === 'audio_done'));
    // session_done is enough, without a close
    if (last === 'session_done') send(socket, { type: 'session_done' });
    else socket.close(code);
    await collector.done;
    expect(errors).toMatchObject([{ retryable: false }]);
    expect(sockets).toHaveLength(1);
    expect(
      collector.events
        .filter((event) => event.type !== stt.SpeechEventType.RECOGNITION_USAGE)
        .map((event) => [event.type, event.alternatives?.[0].text]),
    ).toEqual([
      [stt.SpeechEventType.START_OF_SPEECH, undefined],
      [stt.SpeechEventType.INTERIM_TRANSCRIPT, 'Book a table for'],
      [stt.SpeechEventType.FINAL_TRANSCRIPT, 'Book a table for'],
      [stt.SpeechEventType.END_OF_SPEECH, undefined],
    ]);
  });

  it.each([
    ['close code 1011', (socket: WebSocket) => socket.close(1011), [{ statusCode: -1 }]],
    ['close code 4500', (socket: WebSocket) => socket.close(4500), [{ statusCode: 500 }]],
    ['a lost connection', (socket: WebSocket) => socket.terminate(), [{ retryable: false }]],
    ['close code 1000', (socket: WebSocket) => socket.close(1000), []],
    ['close code 1012', (socket: WebSocket) => socket.close(1012), []],
    [
      'a connection lost after session_done',
      (socket: WebSocket) => {
        send(socket, { type: 'session_done', stats: { audio_ms: 20, turns: 0 } });
        socket.terminate();
      },
      [],
    ],
  ])('reports whether the input was transcribed on %s', async (_name, end, expected) => {
    const { fish, stream, wss, sockets, socket, collector, messages } = await makeStream(
      {},
      { ...DEFAULT_API_CONNECT_OPTIONS, retryIntervalMs: 0 },
    );
    const errors: Error[] = [];
    fish.on('error', ({ error }) => errors.push(error));
    stream.pushFrame(silence(20));
    stream.endInput();
    await waitUntil(() => messages[0]!.some((message) => message.type === 'audio_done'));
    // a retry has no audio left to send, so it would end like a complete transcript
    wss.on('connection', (retry) => retry.on('message', () => retry.close(1000)));
    end(socket);
    await collector.done;
    expect(errors).toMatchObject(expected);
    expect(sockets).toHaveLength(1);
  });

  it('test_server_restart_starts_a_new_session_with_the_conversation', async () => {
    const { fish, socket, sockets, messages } = await makeStream();
    fish._pushConversationItem(assistant('What time?'));
    send(socket, { type: 'session_started', session_id: 's_1', request_id: 'r_1' });
    send(socket, { type: 'speech_start', turn_index: 0, audio_ms: 100 });
    send(socket, { type: 'user_turn_taken', turn_index: 0, audio_ms: 300 });
    send(socket, committed({ text: 'Seven thirty.' }));
    send(socket, { type: 'error', code: 503, error_type: 'server_restarting' });
    socket.close(1012);
    await waitUntil(() => sockets.length === 2 && (messages[1]?.length ?? 0) >= 1);
    expect((messages[1]![0]!.context as WireMessage).history).toEqual([
      { role: 'assistant', text: 'What time?' },
      { role: 'user', text: 'Seven thirty.' },
    ]);
  });

  it('test_session_ending_before_any_speech_raises_a_retryable_error', async () => {
    const { fish, socket } = await makeStream({}, noRetry());
    const errorEvent = once(fish, 'error');
    socket.close(1012);
    const [{ error }] = (await errorEvent) as Parameters<stt.STTCallbacks['error']>;
    expect(error).toBeInstanceOf(APIConnectionError);
    expect((error as APIConnectionError).retryable).toBe(true);
  });

  it('test_failed_config_send_raises_a_connection_error', async () => {
    const server = await createServer();
    server.wss.prependListener('connection', (socket) => socket.terminate());
    const fish = new STT({ apiKey: 'test-key', baseURL: server.baseURL });
    const errorEvent = once(fish, 'error');
    const stream = fish.stream({ connOptions: noRetry() });
    const collector = new EventCollector(stream);
    cleanups.push(async () => {
      await fish.close();
      await collector.done;
    });
    const [{ error }] = (await errorEvent) as Parameters<stt.STTCallbacks['error']>;
    expect(error).toBeInstanceOf(APIConnectionError);
  });

  it('test_idle_session_at_maximum_duration_starts_a_new_one', async () => {
    const { socket, sockets, messages } = await makeStream({}, noRetry());
    socket.close(4413);
    await waitUntil(() => sockets.length === 2 && (messages[1]?.length ?? 0) >= 1);
    expect(messages[1]![0]!.type).toBe('config');
  });

  it('reports why Fish Audio refused the connection', async () => {
    const server = createHttpServer();
    server.on('upgrade', (_request, socket) => {
      socket.end('HTTP/1.1 402 Payment Required\r\nx-request-id: req-1\r\n\r\n');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    cleanups.push(() => void server.close());
    const { port } = server.address() as AddressInfo;
    const uncaught = vi.fn();
    process.on('uncaughtException', uncaught);
    cleanups.push(() => void process.off('uncaughtException', uncaught));

    const fish = new STT({ apiKey: 'test-key', baseURL: `http://127.0.0.1:${port}` });
    const errors: Error[] = [];
    fish.on('error', ({ error }) => errors.push(error));
    const collector = new EventCollector(fish.stream({ connOptions: noRetry() }));
    await collector.done;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(errors).toMatchObject([{ statusCode: 402, requestId: 'req-1' }]);
    expect(uncaught).not.toHaveBeenCalled();
  });

  it('reports a handshake that times out', async () => {
    const server = createHttpServer();
    server.on('upgrade', () => {});
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    cleanups.push(() => void server.close());
    const { port } = server.address() as AddressInfo;
    const uncaught = vi.fn();
    process.on('uncaughtException', uncaught);
    cleanups.push(() => void process.off('uncaughtException', uncaught));

    const fish = new STT({ apiKey: 'test-key', baseURL: `http://127.0.0.1:${port}` });
    const errors: Error[] = [];
    fish.on('error', ({ error }) => errors.push(error));
    const collector = new EventCollector(fish.stream({ connOptions: noRetry(50) }));
    await collector.done;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(errors).toHaveLength(1);
    expect(uncaught).not.toHaveBeenCalled();
  });

  it.each([
    [1012, 'ends late', 2, []],
    [1012, 'stays open', 2, []],
    [4402, 'ends late', 1, [{ statusCode: 402 }]],
    [4402, 'stays open', 1, [{ statusCode: 402 }]],
  ])('follows close code %i while audio is being sent and the connection %s', async (...args) => {
    const [code, connection, sessions, expected] = args;
    const { fish, stream, socket, sockets, collector } = await makeStream({}, noRetry());
    const errors: Error[] = [];
    fish.on('error', ({ error }) => errors.push(error));
    sendUserTurn(socket);
    send(socket, committed());
    await collector.waitFor(3);
    // the server's close frame arrives, but the connection stays half open
    const raw = (socket as unknown as { _socket: { end: () => void } })._socket;
    raw.end = () => {};
    socket.close(code);
    const timer = setInterval(() => {
      try {
        stream.pushFrame(silence(20));
      } catch {
        clearInterval(timer);
      }
    }, 5);
    cleanups.push(() => clearInterval(timer));
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (connection === 'ends late') socket.terminate();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(errors).toMatchObject(expected);
    expect(sockets).toHaveLength(sessions);
  });

  it.each([
    ['at once', false],
    ['after an unanswered ping', true],
  ])('reports a close %s while no audio is sent and the connection stays open', async (...args) => {
    const [, afterPing] = args;
    const { fish, socket, sockets, collector } = await makeStream(
      {},
      { ...noRetry(), livenessTimeoutMs: 90 },
    );
    const errors: Error[] = [];
    fish.on('error', ({ error }) => errors.push(error));
    const raw = (socket as unknown as { _socket: { end: () => void } })._socket;
    raw.end = () => {};
    if (afterPing) {
      socket.pong = () => {};
      await once(socket, 'ping');
    }
    socket.close(4402);
    await collector.done;
    expect(errors).toMatchObject([{ statusCode: 402 }]);
    expect(sockets).toHaveLength(1);
  });

  it('reports why Fish Audio closed a session at once', async () => {
    const server = await createServer();
    server.wss.on('connection', (socket) => socket.close(4402));
    const fish = new STT({ apiKey: 'test-key', baseURL: server.baseURL });
    const errors: Error[] = [];
    fish.on('error', ({ error }) => errors.push(error));
    const collector = new EventCollector(
      fish.stream({ connOptions: { ...noRetry(), maxRetry: 2 } }),
    );
    await collector.done;
    expect(errors).toMatchObject([{ statusCode: 402 }]);
    expect(server.sockets).toHaveLength(1);
  });

  it('reports the usage of a stream closed early', async () => {
    const { fish, stream, messages } = await makeStream();
    const durations: number[] = [];
    fish.on('metrics_collected', (metrics) => durations.push(metrics.audioDurationMs));
    stream.pushFrame(silence(100));
    await waitUntil(() => messages[0]!.filter((message) => message.type === 'audio').length === 5);
    await fish.close();
    await waitUntil(() => durations.length > 0);
    expect(durations).toEqual([100]);
  });

  it('test_closing_the_stt_closes_its_streams', async () => {
    const { fish, stream, socket, collector } = await makeStream();
    const closed = once(socket, 'close');
    await fish.close();
    await closed;
    await collector.done;
    expect(socket.readyState).toBe(socket.CLOSED);
    expect(stream.terminalError).toBeUndefined();
  });

  it('test_invalid_config_close_is_not_retried', async () => {
    const { fish, socket, sockets, collector } = await makeStream(
      {},
      { ...DEFAULT_API_CONNECT_OPTIONS, retryIntervalMs: 0 },
    );
    const errorEvent = once(fish, 'error');
    socket.close(4400);
    const [{ error }] = (await errorEvent) as Parameters<stt.STTCallbacks['error']>;
    expect(error).toBeInstanceOf(APIStatusError);
    expect((error as APIStatusError).statusCode).toBe(400);
    await collector.done;
    expect(sockets).toHaveLength(1);
  });

  it('test_dropped_connection_ends_the_open_turn', async () => {
    const { fish, socket, collector } = await makeStream({ turnDetectionMode: 'vad' }, noRetry());
    send(socket, { type: 'speech_start', turn_index: 0, audio_ms: 100 });
    send(socket, { type: 'draft', turn_index: 0, text: 'Book a table for' });
    await collector.waitFor(2);
    const errorEvent = once(fish, 'error');
    socket.terminate();
    await errorEvent;
    const events = await collector.waitFor(4);
    expect(events.map((event) => event.type)).toEqual([
      stt.SpeechEventType.START_OF_SPEECH,
      stt.SpeechEventType.INTERIM_TRANSCRIPT,
      stt.SpeechEventType.FINAL_TRANSCRIPT,
      stt.SpeechEventType.END_OF_SPEECH,
    ]);
    expect(events[2]?.alternatives?.[0].text).toBe('Book a table for');
  });
});

if (process.env.FISH_API_KEY) {
  describe('Fish Audio STT generic integration', async () => {
    await testStt(new STT(), undefined as never, { nonStreaming: false });
  });
} else {
  describe('Fish Audio STT generic integration', () => {
    it.skip('test_stream requires FISH_API_KEY', () => {});
  });
}
