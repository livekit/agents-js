// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { APIConnectionError, APIError, initializeLogger, llm, log } from '@livekit/agents';
import { AudioFrame, VideoBufferType, VideoFrame } from '@livekit/rtc-node';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
import { GoogleSearch } from '../tools.js';
import {
  type GeminiLiveDuplexClientEvent,
  GeminiLiveDuplexModel,
  type GeminiLiveDuplexModelOptions,
  type GeminiLiveDuplexServerEvent,
  type GeminiLiveDuplexSession,
  type InteractionCreateEvent,
} from './live_duplex.js';

initializeLogger({ pretty: false, level: 'silent' });

const weather = llm.tool({
  name: 'get_weather',
  description: 'Get the current weather for a city.',
  parameters: z.object({ location: z.string() }),
  execute: async () => 'sunny',
});
const weatherTools = new llm.ToolContext([weather]);

type Internals = {
  createWsConnection(): Promise<WebSocket>;
  handleEvent(event: GeminiLiveDuplexServerEvent): void;
  dropInteraction(lost: boolean): void;
  createEvent(): InteractionCreateEvent;
  queue: GeminiLiveDuplexClientEvent[];
  calls: Map<string, { serverCallId: string; epoch: number }>;
  reconnecting: boolean;
  ended: boolean;
  mainTask: Promise<void>;
  unsentResult?: GeminiLiveDuplexClientEvent;
  activeWs?: WebSocket;
};

const internal = (session: GeminiLiveDuplexSession) => session as unknown as Internals;

class Server {
  readonly server = new WebSocketServer({ port: 0, host: '127.0.0.1', autoPong: false });
  readonly sockets: WebSocket[] = [];
  readonly sent: GeminiLiveDuplexClientEvent[][] = [];
  autoCreate = true;
  pongs = true;

  constructor() {
    this.server.on('connection', (socket) => {
      const events: GeminiLiveDuplexClientEvent[] = [];
      const index = this.sockets.length;
      this.sockets.push(socket);
      this.sent.push(events);
      socket.on('ping', (data) => {
        if (this.pongs) socket.pong(data);
      });
      socket.on('message', (data) => {
        const event = JSON.parse(data.toString()) as GeminiLiveDuplexClientEvent;
        events.push(event);
        if (event.event_type === 'interaction.create' && this.autoCreate) {
          socket.send(
            JSON.stringify({
              event_type: 'interaction.created',
              interaction_id: `int_${index}`,
            }),
          );
        }
      });
    });
  }

  get url(): string {
    return `ws://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  events(index = 0): GeminiLiveDuplexClientEvent[] {
    return this.sent[index] ?? [];
  }

  ofType(type: string, index = 0): GeminiLiveDuplexClientEvent[] {
    return this.events(index).filter((event) => event.event_type === type);
  }

  send(event: GeminiLiveDuplexServerEvent, index = this.sockets.length - 1): void {
    this.sockets[index]!.send(JSON.stringify(event));
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.terminate();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

let server: Server;
let sessions: GeminiLiveDuplexSession[];

beforeEach(async () => {
  server = new Server();
  sessions = [];
  await once(server.server, 'listening');
});

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(sessions.map((session) => session.close()));
  await server.stop();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function model(options: GeminiLiveDuplexModelOptions = {}): GeminiLiveDuplexModel {
  return new GeminiLiveDuplexModel({
    apiKey: 'key',
    baseURL: server.url,
    connOptions: { maxRetry: 2, retryIntervalMs: 10, timeoutMs: 1000 },
    ...options,
  });
}

async function start(
  options: GeminiLiveDuplexModelOptions = {},
  instructions = 'Be brief.',
  tools = llm.ToolContext.empty(),
): Promise<GeminiLiveDuplexSession> {
  const session = model(options).session();
  session.on('error', () => {});
  sessions.push(session);
  await session._updateSession(instructions, undefined, tools);
  await vi.waitFor(() => expect(session.interactionId).toBeDefined());
  return session;
}

const create = (index = 0): InteractionCreateEvent => {
  const event = server.ofType('interaction.create', index)[0];
  if (!event || event.event_type !== 'interaction.create') throw new Error('missing create event');
  return event as InteractionCreateEvent;
};

const pcm = (durationMs: number, level: number, rate = 16_000, channels = 1): AudioFrame => {
  const samples = (rate * durationMs) / 1000;
  const data = new Int16Array(samples * channels);
  data.fill(level);
  return new AudioFrame(data, rate, channels, samples);
};

function rawTool(name: string, parameters: Record<string, unknown>): llm.FunctionTool {
  return llm.tool({
    name,
    description: '',
    parameters,
    execute: async () => 'ok',
  }) as llm.FunctionTool;
}

async function parametersFor(schema: Record<string, unknown>): Promise<Record<string, unknown>> {
  const session = model().session();
  sessions.push(session);
  await session._updateTools(new llm.ToolContext([rawTool('schema_test', schema)]));
  const tool = internal(session).createEvent().tools?.[0];
  expect(tool?.type).toBe('function');
  return (
    tool as Extract<NonNullable<InteractionCreateEvent['tools']>[number], { type: 'function' }>
  ).parameters;
}

const functionOutput = (
  call: llm.FunctionCall,
  output = 'x',
  replyRequired = true,
): llm.FunctionCallOutput =>
  new llm.FunctionCallOutput({
    callId: call.callId,
    name: call.name,
    output,
    isError: false,
    replyRequired,
  });

function receiveCall(session: GeminiLiveDuplexSession, serverCallId = 'c1'): llm.FunctionCall {
  let call: llm.FunctionCall | undefined;
  session.once('function_call', (value) => (call = value));
  internal(session).handleEvent({
    event_type: 'function_call',
    call_id: serverCallId,
    name: 'get_weather',
  });
  return call!;
}

describe('GeminiLiveDuplexModel configuration', () => {
  it('sends the complete creation configuration and normalizes the model name', async () => {
    const tools = new llm.ToolContext([weather, new GoogleSearch()]);
    const session = await start(
      { voice: 'Kore', language: 'en-US', thinkingLevel: 'high' },
      'Be brief.',
      tools,
    );
    expect(create()).toEqual({
      event_type: 'interaction.create',
      model: 'models/gemini-live-duplex-1',
      store: false,
      system_instruction: 'Be brief.',
      tools: [
        expect.objectContaining({ type: 'function', name: 'get_weather' }),
        { type: 'google_search' },
      ],
      generation_config: {
        speech_config: [{ voice: 'Kore', language: 'en-US' }],
        thinking_level: 'high',
      },
    });
    expect(session.interactionId).toBe('int_0');
  });

  it('uses sparse defaults and does not double-prefix a model name', async () => {
    await start({ model: 'models/gemini-live-duplex-1' }, '', llm.ToolContext.empty());
    expect(create()).toEqual({
      event_type: 'interaction.create',
      model: 'models/gemini-live-duplex-1',
      store: false,
    });
  });

  it('normalizes underscore language tags', async () => {
    await start({ language: 'en_us' });
    expect(create().generation_config?.speech_config).toEqual([{ language: 'en-US' }]);
  });

  it('requires an API key and falls back to GEMINI_API_KEY', () => {
    vi.stubEnv('GOOGLE_API_KEY', '');
    vi.stubEnv('GEMINI_API_KEY', '');
    expect(() => new GeminiLiveDuplexModel()).toThrow('API key is required');
    vi.stubEnv('GEMINI_API_KEY', 'from-env');
    expect(new GeminiLiveDuplexModel()._opts.apiKey).toBe('from-env');
  });

  it('warns only for unsupported language, search options, and tool choice', async () => {
    const warn = vi.spyOn(log(), 'warn');
    new GeminiLiveDuplexModel({ apiKey: 'key', language: 'en-US' });
    expect(warn).not.toHaveBeenCalled();
    new GeminiLiveDuplexModel({ apiKey: 'key', language: 'fr' });
    expect(warn).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('supports en-US only'),
    );
    warn.mockClear();
    const session = await start(
      {},
      '',
      new llm.ToolContext([new GoogleSearch({ excludeDomains: ['example.com'] })]),
    );
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('without its options'));
    warn.mockClear();
    internal(session).createEvent();
    expect(warn).not.toHaveBeenCalled();
    session._updateOptions({ toolChoice: null });
    session._updateOptions({ toolChoice: 'auto' });
    expect(warn).not.toHaveBeenCalled();
    session._updateOptions({ toolChoice: 'required' });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('toolChoice'));
  });

  it('treats unchanged and reordered configuration as immutable-equivalent', async () => {
    const search = new GoogleSearch();
    const session = await start({}, 'Be brief.', new llm.ToolContext([weather, search]));
    await session._updateInstructions('Be brief.');
    await session._updateTools(new llm.ToolContext([search, weather]));
    await expect(session._updateInstructions('new instructions')).rejects.toThrow('immutable');
    await expect(session._updateTools(llm.ToolContext.empty())).rejects.toThrow('immutable');
    await expect(
      session._updateTools(new llm.ToolContext([weather, new GoogleSearch({})])),
    ).resolves.toBeUndefined();
  });

  it('accepts reordered tools as unchanged', async () => {
    const search = new GoogleSearch();
    const session = await start({}, '', new llm.ToolContext([weather, search]));
    await expect(
      session._updateTools(new llm.ToolContext([search, weather])),
    ).resolves.toBeUndefined();
  });

  it('compares tools against the exact payload sent by create', async () => {
    const session = await start({}, '', weatherTools);
    expect(internal(session).createEvent().tools).toEqual(create().tools);
    await session._updateTools(weatherTools);
    await expect(session._updateTools(llm.ToolContext.empty())).rejects.toThrow('immutable');
  });

  it('treats earlier tool history as ordinary unsupported context', async () => {
    const session = model().session();
    sessions.push(session);
    const context = llm.ChatContext.empty();
    context.insert(new llm.FunctionCall({ callId: 'h1', name: 'get_weather', args: '{}' }));
    context.insert(
      new llm.FunctionCallOutput({
        callId: 'h1',
        name: 'get_weather',
        output: 'rain',
        isError: false,
      }),
    );
    const warn = vi.spyOn(log(), 'warn');
    await session._updateSession('hi', context, weatherTools);
    await vi.waitFor(() => expect(session.interactionId).toBeDefined());
    await session._appendItems([
      new llm.FunctionCallOutput({
        callId: 'h2',
        name: 'get_weather',
        output: 'x',
        isError: false,
      }),
    ]);
    expect(warn).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('accepts no context'),
    );
    expect(
      warn.mock.calls.some((call) => String(call.at(-1)).includes('lost to a reconnect')),
    ).toBe(false);
  });

  it('creates a fresh WebSocket session after an earlier session is closed', async () => {
    const duplex = model();
    const first = duplex.session();
    sessions.push(first);
    await first._updateSession();
    await vi.waitFor(() => expect(first.interactionId).toBeDefined());
    await first.close();
    const second = duplex.session();
    sessions.push(second);
    await second._updateSession();
    await vi.waitFor(() => expect(second.interactionId).toBe('int_1'));
    expect(server.sockets[0]).not.toBe(server.sockets[1]);
  });

  it('does not warn for default tool choice but warns for required', async () => {
    const session = await start();
    const warn = vi.spyOn(log(), 'warn');
    session._updateOptions({ toolChoice: null });
    session._updateOptions({ toolChoice: 'auto' });
    expect(warn).not.toHaveBeenCalled();
    session._updateOptions({ toolChoice: 'required' });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('toolChoice'));
  });

  it('logs provider-tool option warnings only once', async () => {
    const warn = vi.spyOn(log(), 'warn');
    const session = await start(
      {},
      '',
      new llm.ToolContext([new GoogleSearch({ excludeDomains: ['example.com'] })]),
    );
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('without its options'));
    warn.mockClear();
    internal(session).createEvent();
    expect(warn).not.toHaveBeenCalled();
  });

  it('keeps a fixed output-silence gate closed for zeros and faint inter-turn noise', () => {
    const gate = model().audioGate();
    for (let i = 0; i < 10; i++) expect(gate.update(pcm(100, 0, 24_000))).toBe(false);
    for (let i = 0; i < 10; i++) expect(gate.update(pcm(100, 22, 24_000))).toBe(false);
    for (let i = 0; i < 5; i++) expect(gate.update(pcm(100, 1638, 24_000))).toBe(true);
    for (let i = 0; i < 10; i++) gate.update(pcm(100, 22, 24_000));
    expect(gate.update(pcm(100, 22, 24_000))).toBe(false);
  });
});

describe('audio, video, and transcripts', () => {
  it('keeps a silent stream alive and disconnects on close', async () => {
    const session = await start();
    await delay(1050);
    const appends = server.ofType('input.audio.append');
    expect(appends.length).toBeGreaterThanOrEqual(9);
    expect(appends.length).toBeLessThanOrEqual(12);
    expect(new Set(Buffer.from((appends[0] as { data: string }).data, 'base64'))).toEqual(
      new Set([0]),
    );
    await session.close();
    expect(server.events().at(-1)?.event_type).toBe('interaction.disconnect');
  });

  it('closes an active input resampler with the session', async () => {
    const session = await start();
    const state = session as unknown as { inputResampler?: { close(): void } };
    session.pushAudio(pcm(100, 1, 48_000));
    const close = vi.spyOn(state.inputResampler!, 'close');
    await session.close();
    expect(close).toHaveBeenCalledTimes(1);
    expect(state.inputResampler).toBeUndefined();
  });

  it('leaves nothing on the connection for each event it sends', async () => {
    const session = await start();
    const { activeDone } = session as unknown as { activeDone: { await: Promise<unknown> } };
    const then = vi.spyOn(activeDone.await, 'then');
    const before = server.ofType('custom').length;
    for (let i = 0; i < 50; i++) {
      session.sendEvent({ event_type: 'custom' } as unknown as GeminiLiveDuplexClientEvent);
      await delay(1);
    }
    await vi.waitFor(() => expect(server.ofType('custom')).toHaveLength(before + 50));
    expect(then).not.toHaveBeenCalled();
  });

  it('resamples 48 kHz input to 16 kHz and flushes buffered speech before silence', async () => {
    const session = await start();
    const first = server.ofType('input.audio.append').length;
    session.pushAudio(pcm(100, 1, 48_000));
    session.pushAudio(pcm(100, 1, 48_000));
    session.pushAudio(pcm(100, 1, 48_000));
    await vi.waitFor(() => {
      const audio = server
        .ofType('input.audio.append')
        .slice(first)
        .map((event) => Buffer.from((event as { data: string }).data, 'base64'));
      expect(audio.some((chunk) => chunk.length === 3200 && chunk.some(Boolean))).toBe(true);
    });

    await delay(300);
    const beforeHalf = server.ofType('input.audio.append').length;
    session.pushAudio(pcm(50, 1));
    await delay(300);
    const flushed = Buffer.from(
      (server.ofType('input.audio.append').slice(beforeHalf)[0] as { data: string }).data,
      'base64',
    );
    expect(flushed).toHaveLength(1600);
    expect(flushed.some(Boolean)).toBe(true);
  });

  it('flushes half a chunk of buffered speech before emitting silence', async () => {
    const session = await start();
    await delay(50);
    const first = server.ofType('input.audio.append').length;
    session.pushAudio(pcm(50, 1));
    await delay(300);
    const event = server.ofType('input.audio.append').slice(first)[0] as { data: string };
    const audio = Buffer.from(event.data, 'base64');
    expect(audio).toHaveLength(1600);
    expect(audio.some(Boolean)).toBe(true);
  });

  it('mixes stereo input down without doubling its duration', async () => {
    const session = await start();
    const data = new Int16Array(2400 * 2);
    for (let i = 0; i < 2400; i++) {
      data[i * 2] = 1000;
      data[i * 2 + 1] = 3000;
    }
    const first = server.ofType('input.audio.append').length;
    for (let i = 0; i < 3; i++) session.pushAudio(new AudioFrame(data, 24_000, 2, 2400));
    await vi.waitFor(() =>
      expect(server.ofType('input.audio.append').length).toBeGreaterThan(first + 1),
    );
    const speech = server.ofType('input.audio.append').slice(first) as Array<{ data: string }>;
    const bytes = Buffer.concat(speech.map((event) => Buffer.from(event.data, 'base64')));
    expect(bytes.length / 2).toBeGreaterThanOrEqual(3200);
    expect(bytes.length / 2).toBeLessThanOrEqual(4800);
    expect(Buffer.from(speech[1]!.data, 'base64').readInt16LE(1600)).toBeCloseTo(2000, -2);
  });

  it('never splices keepalive silence into jittery caller speech', async () => {
    const session = await start();
    const first = server.ofType('input.audio.append').length;
    const frame = pcm(100, 1);
    session.pushAudio(frame);
    for (let i = 0; i < 5; i++) {
      await delay(180);
      session.pushAudio(frame);
    }
    await vi.waitFor(() =>
      expect(server.ofType('input.audio.append').length).toBeGreaterThan(first + 4),
    );
    const speech = server.ofType('input.audio.append').slice(first) as Array<{ data: string }>;
    expect(speech.every((event) => Buffer.from(event.data, 'base64').some(Boolean))).toBe(true);
  });

  it('maps transcript lifecycle and output audio to adapter events', async () => {
    const session = await start();
    const events: Array<[string, unknown]> = [];
    for (const name of [
      'input_speech_started',
      'input_speech_stopped',
      'input_audio_transcription_completed',
      'transcript_delta',
    ] as const) {
      session.on(name, (event: unknown) => events.push([name, event]));
    }
    const handle = internal(session).handleEvent.bind(internal(session));
    handle({ event_type: 'output.transcript.start', transcript_id: 'u1', source: 'USER' });
    handle({
      event_type: 'output.transcript.delta',
      transcript_id: 'u1',
      text: 'ignored',
      transcription_type: 'INTERIM',
    });
    handle({ event_type: 'output.transcript.delta', transcript_id: 'u1', text: 'hello' });
    handle({ event_type: 'output.transcript.stop', transcript_id: 'u1' });
    handle({ event_type: 'output.transcript.start', transcript_id: 'm1', source: 'model' });
    handle({ event_type: 'output.transcript.delta', transcript_id: 'm1', text: 'hi there' });
    expect(events.map(([name]) => name)).toEqual([
      'input_speech_started',
      'input_audio_transcription_completed',
      'input_audio_transcription_completed',
      'input_speech_stopped',
      'transcript_delta',
    ]);
    expect(events[2]![1]).toMatchObject({ transcript: 'hello', isFinal: true });
    expect(events[4]![1]).toMatchObject({ text: 'hi there' });

    handle({
      event_type: 'output.audio.append',
      mime_type: 'audio/pcm;rate=16000',
      data: Buffer.alloc(4800).toString('base64'),
    });
    const frame = (await session.audioStream.getReader().read()).value!.frame;
    expect(frame.sampleRate).toBe(16_000);
    expect(frame.samplesPerChannel).toBe(2400);
  });

  it('falls back to 24 kHz for absent and invalid output rates', async () => {
    const session = await start();
    for (const mime_type of ['audio/pcm;rate=16000', 'audio/pcm', 'audio/pcm;rate=0']) {
      internal(session).handleEvent({
        event_type: 'output.audio.append',
        mime_type,
        data: Buffer.alloc(320).toString('base64'),
      });
    }
    const reader = session.audioStream.getReader();
    expect((await reader.read()).value!.frame.sampleRate).toBe(16_000);
    expect((await reader.read()).value!.frame.sampleRate).toBe(24_000);
    expect((await reader.read()).value!.frame.sampleRate).toBe(24_000);
  });

  it('ends an open user turn on a new start and emits no final for unsettled text', async () => {
    const session = await start();
    const started = vi.fn();
    const stopped = vi.fn();
    const final = vi.fn();
    session.on('input_speech_started', started);
    session.on('input_speech_stopped', stopped);
    session.on('input_audio_transcription_completed', final);
    for (const transcript_id of ['u1', 'u1', 'u2'])
      internal(session).handleEvent({
        event_type: 'output.transcript.start',
        transcript_id,
        source: 'user',
      });
    internal(session).handleEvent({
      event_type: 'output.transcript.delta',
      transcript_id: 'u2',
      text: 'uh',
      transcription_type: 'INTERIM',
    });
    internal(session).handleEvent({ event_type: 'output.transcript.stop', transcript_id: 'u2' });
    expect(started).toHaveBeenCalledTimes(3);
    expect(stopped).toHaveBeenCalledTimes(3);
    expect(final).not.toHaveBeenCalled();
  });

  it('matches a USER transcript source without emitting model transcript deltas', async () => {
    const session = await start();
    const started = vi.fn();
    const deltas = vi.fn();
    session.on('input_speech_started', started);
    session.on('transcript_delta', deltas);
    internal(session).handleEvent({
      event_type: 'output.transcript.start',
      transcript_id: 'u1',
      source: 'USER',
    });
    internal(session).handleEvent({
      event_type: 'output.transcript.delta',
      transcript_id: 'u1',
      text: 'hi',
    });
    expect(started).toHaveBeenCalledOnce();
    expect(deltas).not.toHaveBeenCalled();
  });

  it('ends each open user turn when another start arrives', async () => {
    const session = await start();
    const started = vi.fn();
    const stopped = vi.fn();
    session.on('input_speech_started', started);
    session.on('input_speech_stopped', stopped);
    for (const transcript_id of ['u1', 'u1', 'u2'])
      internal(session).handleEvent({
        event_type: 'output.transcript.start',
        transcript_id,
        source: 'user',
      });
    expect(started).toHaveBeenCalledTimes(3);
    expect(stopped).toHaveBeenCalledTimes(2);
  });

  it('sends video as JPEG regardless of requested encoding format', async () => {
    const session = await start({
      imageEncodeOptions: {
        format: 'PNG',
      } as unknown as GeminiLiveDuplexModelOptions['imageEncodeOptions'],
    });
    session.pushVideo(new VideoFrame(Buffer.alloc(16 * 16 * 4), 16, 16, VideoBufferType.RGBA));
    await vi.waitFor(() => expect(server.ofType('input.video.append')).toHaveLength(1));
    const event = server.ofType('input.video.append')[0] as { mime_type: string; data: string };
    expect(event.mime_type).toBe('image/jpeg');
    expect(Buffer.from(event.data, 'base64').subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
  });

  it('accepts no caller input after close', async () => {
    const session = await start();
    const before = server.ofType('input.audio.append').length;
    session.pushAudio(pcm(100, 1));
    await session.close();
    session.pushAudio(pcm(100, 1));
    expect(internal(session).queue).toEqual([]);
    expect(server.ofType('input.audio.append')).toHaveLength(before);
  });
});

describe('function calls and interaction state', () => {
  it('round-trips function calls using distinct framework ids and preserves output text', async () => {
    const session = await start({}, '', weatherTools);
    const calls: llm.FunctionCall[] = [];
    session.on('function_call', (call) => calls.push(call));
    internal(session).handleEvent({
      event_type: 'function_call',
      call_id: 'c1',
      name: 'get_weather',
      arguments: { location: 'Paris' },
    });
    expect(calls[0]).toMatchObject({ name: 'get_weather', args: '{"location":"Paris"}' });
    expect(calls[0]!.callId).not.toBe('c1');
    expect(session.backgroundWorkRunning).toBe(true);
    await session._appendItems([
      new llm.FunctionCallOutput({
        callId: calls[0]!.callId,
        name: 'get_weather',
        output: 'sunny',
        isError: false,
      }),
      llm.ChatMessage.create({ role: 'user', content: ['typed text'] }),
    ]);
    await vi.waitFor(() => expect(server.ofType('function_result')).toHaveLength(1));
    expect(server.ofType('function_result')[0]).toEqual({
      event_type: 'function_result',
      call_id: 'c1',
      name: 'get_weather',
      is_error: false,
      result: { result: 'sunny' },
    });
    expect(session.backgroundWorkRunning).toBe(false);
  });

  it.each([
    ['{"temp":20}', { temp: 20 }],
    ['1.10', { result: '1.10' }],
    ['true', { result: 'true' }],
    ['NaN', { result: 'NaN' }],
    ['{"temp":NaN}', { result: '{"temp":NaN}' }],
    ['sunny', { result: 'sunny' }],
  ])('keeps tool output text for %s', async (output, expected) => {
    const session = await start({}, '', weatherTools);
    let call: llm.FunctionCall | undefined;
    session.on('function_call', (value) => (call = value));
    internal(session).handleEvent({
      event_type: 'function_call',
      call_id: 'c1',
      name: 'get_weather',
    });
    await session._appendItems([
      new llm.FunctionCallOutput({
        callId: call!.callId,
        name: 'get_weather',
        output,
        isError: false,
      }),
    ]);
    await vi.waitFor(() => expect(server.ofType('function_result')).toHaveLength(1));
    expect(server.ofType('function_result')[0]).toMatchObject({ result: expected });
  });

  it('drops stale audio/results but preserves custom queued events on interaction loss', async () => {
    const session = await start();
    internal(session).queue.push(
      { event_type: 'input.audio.append', data: 'AAAA' },
      { event_type: 'function_result', call_id: 'c1', name: 'f', is_error: false, result: {} },
      { event_type: 'custom.event' },
    );
    internal(session).dropInteraction(true);
    expect(internal(session).queue.map((event) => event.event_type)).toEqual(['custom.event']);
  });

  it.each([
    [JSON.stringify(['Monday', 'Tuesday']), { result: ['Monday', 'Tuesday'] }],
    [JSON.stringify('sunny'), { result: 'sunny' }],
    [JSON.stringify(21), { result: '21' }],
    [JSON.stringify({ temp: 21 }), { temp: 21 }],
  ])('sends the serialized tool output %s decoded', async (output, result) => {
    const session = await start({}, '', weatherTools);
    await session._appendItems([functionOutput(receiveCall(session), output)]);
    await vi.waitFor(() => expect(server.ofType('function_result')).toHaveLength(1));
    expect(server.ofType('function_result')[0]).toMatchObject({ result });
  });

  it('ignores calls that arrive after a fatal error ended the interaction', async () => {
    const session = await start({}, '', weatherTools);
    const calls: llm.FunctionCall[] = [];
    session.on('function_call', (call) => calls.push(call));
    server.send({
      event_type: 'error',
      error: { code: 401, status: 'UNAUTHENTICATED', message: 'expired' },
    } as unknown as GeminiLiveDuplexServerEvent);
    server.send({ event_type: 'function_call', call_id: 'late', name: 'get_weather' });
    await internal(session).mainTask;
    expect(calls).toEqual([]);
  });

  it('settles turns and calls immediately when an interaction is lost', async () => {
    const session = await start({}, '', weatherTools);
    const stopped = vi.fn();
    const calls: llm.FunctionCall[] = [];
    session.on('input_speech_stopped', stopped);
    session.on('function_call', (call) => calls.push(call));
    internal(session).handleEvent({
      event_type: 'output.transcript.start',
      transcript_id: 'u1',
      source: 'user',
    });
    internal(session).handleEvent({
      event_type: 'function_call',
      call_id: 'c1',
      name: 'get_weather',
    });
    internal(session).dropInteraction(true);
    expect(stopped).toHaveBeenCalledOnce();
    expect(session.backgroundWorkRunning).toBe(false);
    const warn = vi.spyOn(log(), 'warn');
    await session._appendItems([
      new llm.FunctionCallOutput({
        callId: calls[0]!.callId,
        name: 'get_weather',
        output: 'x',
        isError: false,
      }),
    ]);
    expect(warn).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('lost to a reconnect'),
    );
  });

  it('never answers a reused server call id with a result from an older interaction', async () => {
    const session = await start({}, '', weatherTools);
    const calls: llm.FunctionCall[] = [];
    session.on('function_call', (call) => calls.push(call));
    const event = { event_type: 'function_call', call_id: 'c1', name: 'get_weather' };
    for (let i = 0; i < 3; i++) {
      internal(session).handleEvent(event);
      if (i < 2) internal(session).dropInteraction(true);
    }
    expect(new Set(calls.map((call) => call.callId))).toHaveLength(3);
    await session._appendItems(
      calls.map(
        (call, index) =>
          new llm.FunctionCallOutput({
            callId: call.callId,
            name: 'get_weather',
            output: ['first', 'second', 'third'][index]!,
            isError: false,
          }),
      ),
    );
    await vi.waitFor(() => expect(server.ofType('function_result')).toHaveLength(1));
    expect(server.ofType('function_result')[0]).toMatchObject({
      call_id: 'c1',
      result: { result: 'third' },
    });
  });

  it('does not answer a once-reused call id with the lost interaction result', async () => {
    const session = await start({}, '', weatherTools);
    const old = receiveCall(session);
    internal(session).dropInteraction(true);
    const current = receiveCall(session);
    expect(old.callId).not.toBe(current.callId);
    await session._appendItems([functionOutput(old, 'old'), functionOutput(current, 'new')]);
    await vi.waitFor(() => expect(server.ofType('function_result')).toHaveLength(1));
    expect(server.ofType('function_result')[0]).toMatchObject({
      call_id: 'c1',
      result: { result: 'new' },
    });
  });

  it('bounds lost calls oldest-first', async () => {
    const session = await start({}, '', weatherTools);
    const calls: llm.FunctionCall[] = [];
    session.on('function_call', (call) => calls.push(call));
    for (let i = 0; i < 260; i++) {
      internal(session).handleEvent({
        event_type: 'function_call',
        call_id: `c${i}`,
        name: 'get_weather',
      });
      internal(session).dropInteraction(true);
    }
    expect([...internal(session).calls.keys()]).toEqual(calls.slice(4).map((call) => call.callId));
  });

  it('reports a queued result lost when an interaction drops', async () => {
    const session = await start({}, '', weatherTools);
    const call = receiveCall(session);
    await session._appendItems([functionOutput(call)]);
    const warn = vi.spyOn(log(), 'warn');
    internal(session).dropInteraction(true);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ callId: call.callId, serverCallId: 'c1' }),
      expect.stringContaining('lost to a reconnect'),
    );
    expect(internal(session).queue.some((event) => event.event_type === 'function_result')).toBe(
      false,
    );
  });

  it('discards results at close without reconnect or unsupported-context wording', async () => {
    const session = await start({}, '', weatherTools);
    const call = receiveCall(session);
    const result = functionOutput(call);
    const debug = vi.spyOn(log(), 'debug');
    const warn = vi.spyOn(log(), 'warn');
    await session._appendItems([result]);
    await session.close();
    await session._appendItems([result]);
    const messages = [...debug.mock.calls, ...warn.mock.calls].map((args) => String(args.at(-1)));
    expect(messages.some((message) => message.includes('lost to a reconnect'))).toBe(false);
    expect(messages.some((message) => message.includes('accepts no context'))).toBe(false);
    expect(internal(session).calls.size).toBe(0);
  });

  it('reports an in-flight result whose send failed as lost', async () => {
    const session = await start();
    internal(session).unsentResult = {
      event_type: 'function_result',
      call_id: 'c9',
      name: 'f',
      is_error: false,
      result: {},
    };
    const warn = vi.spyOn(log(), 'warn');
    internal(session).dropInteraction(true);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ serverCallId: 'c9' }),
      expect.stringContaining('lost to a reconnect'),
    );
    expect(internal(session).unsentResult).toBeUndefined();
  });

  it('does not warn that a no-reply result wants a reply once close has started', async () => {
    const session = await start({}, '', weatherTools);
    const call = receiveCall(session);
    const ws = internal(session).activeWs!;
    vi.spyOn(ws, 'send').mockImplementation(((_data: unknown, callback?: () => void) => {
      void callback;
    }) as typeof ws.send);
    const closing = session.close();
    await delay(10);
    const warn = vi.spyOn(log(), 'warn');
    await session._appendItems([functionOutput(call, 'x', false)]);
    await closing;
    expect(warn.mock.calls.some((args) => String(args.at(-1)).includes('wants no reply'))).toBe(
      false,
    );
    expect(server.ofType('function_result')).toEqual([]);
  });

  it('preserves interaction id on id-less events and emits reconnect only after creation', async () => {
    const session = await start();
    const reconnected = vi.fn();
    session.on('session_reconnected', reconnected);
    internal(session).handleEvent({ event_type: 'interaction.connected' });
    expect(session.interactionId).toBe('int_0');
    internal(session).reconnecting = true;
    expect(reconnected).not.toHaveBeenCalled();
    internal(session).handleEvent({ event_type: 'interaction.created', interaction_id: 'int_2' });
    internal(session).handleEvent({ event_type: 'interaction.created', interaction_id: 'int_2' });
    expect(reconnected).toHaveBeenCalledOnce();
    expect(session.interactionId).toBe('int_2');
  });

  it('preserves interaction id when a connected event omits one', async () => {
    const session = await start();
    expect(session.interactionId).toBe('int_0');
    internal(session).handleEvent({ event_type: 'interaction.connected' });
    expect(session.interactionId).toBe('int_0');
  });
});

describe('errors, closure, and reconnects', () => {
  it('drops and reconnects a live connection that stops answering liveness pings', async () => {
    server.pongs = false;
    vi.useFakeTimers();
    const session = model().session();
    sessions.push(session);
    session.on('error', () => {});
    const reconnected = vi.fn();
    session.on('session_reconnected', reconnected);
    const received = once(session, 'gemini_server_event_received');
    await session._updateSession();
    await once(server.server, 'connection');
    await received;
    await vi.advanceTimersByTimeAsync(6_100);
    vi.useRealTimers();
    await vi.waitFor(() => expect(server.sockets).toHaveLength(2));
    await vi.waitFor(() => expect(reconnected).toHaveBeenCalledOnce());
  });

  it('times out interaction creation without calling the eventual retry a reconnect', async () => {
    server.autoCreate = false;
    const session = model({
      connOptions: { maxRetry: 2, retryIntervalMs: 10, timeoutMs: 1000 },
    }).session();
    sessions.push(session);
    const errors: llm.RealtimeModelError[] = [];
    const reconnected = vi.fn();
    session.on('error', (error) => errors.push(error));
    session.on('session_reconnected', reconnected);
    await once(server.server, 'connection');
    await session._updateSession();
    await vi.waitFor(() => expect(errors).toHaveLength(1), { timeout: 11_000 });
    server.autoCreate = true;
    await vi.waitFor(() => expect(server.sockets).toHaveLength(2));
    await vi.waitFor(() => expect(session.interactionId).toBe('int_1'));
    expect(errors[0]!.error.message).toContain('interaction was not created');
    expect(reconnected).not.toHaveBeenCalled();
  }, 15_000);

  it('stops accepting input after a terminal initial handshake failure', async () => {
    const session = model().session();
    const state = internal(session);
    state.createWsConnection = () =>
      Promise.reject(
        new APIConnectionError({
          message: 'handshake failed (403)',
          options: { retryable: false },
        }),
      );
    sessions.push(session);
    const errors: llm.RealtimeModelError[] = [];
    session.on('error', (error) => errors.push(error));
    await session._updateSession();
    await vi.waitFor(() => expect(state.ended).toBe(true));
    session.sendEvent({ event_type: 'custom.event' });
    expect(state.queue).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.recoverable).toBe(false);
    await expect(session.close()).resolves.toBeUndefined();
  });

  it('classifies pre-create and live interaction errors', async () => {
    const session = await start();
    const errors: llm.RealtimeModelError[] = [];
    session.on('error', (error) => errors.push(error));
    const state = internal(session);
    state.handleEvent({ event_type: 'error', error: { code: 3, message: 'bad frame' } });
    state.handleEvent({ event_type: 'error', error: { status: 'FAILED_PRECONDITION' } });
    state.handleEvent({ event_type: 'error', error: { code: 503 } });
    expect(errors).toHaveLength(3);
    expect(errors.every((error) => error.recoverable)).toBe(true);
    expect(() => state.handleEvent({ event_type: 'error', error: { code: 16 } })).toThrow(APIError);

    const uncreated = model().session();
    sessions.push(uncreated);
    const before = internal(uncreated);
    for (const error of [
      { code: 403, message: 'permission denied' },
      { code: 3, message: 'invalid argument' },
    ]) {
      try {
        before.handleEvent({ event_type: 'error', error });
        throw new Error('expected APIError');
      } catch (caught) {
        expect(caught).toBeInstanceOf(APIError);
        expect((caught as APIError).retryable).toBe(false);
      }
    }
    expect(() => before.handleEvent({ event_type: 'error', error: { code: 503 } })).toThrowError(
      expect.objectContaining({ retryable: true }),
    );
  });

  it('ends a live interaction only when access is lost', async () => {
    const session = await start();
    const errors: llm.RealtimeModelError[] = [];
    session.on('error', (error) => errors.push(error));
    const nonAuth = [
      { code: 3, message: 'bad frame' },
      { status: 'FAILED_PRECONDITION' },
      { status: 'NOT_FOUND' },
      { code: 14 },
      { code: 503 },
      { code: 429 },
      { message: 'unknown' },
    ];
    for (const error of nonAuth) internal(session).handleEvent({ event_type: 'error', error });
    expect(errors).toHaveLength(nonAuth.length);
    expect(errors.every((error) => error.recoverable)).toBe(true);
    expect(() =>
      internal(session).handleEvent({ event_type: 'error', error: { code: 16 } }),
    ).toThrowError(expect.objectContaining({ retryable: false }));
  });

  it('ignores status updates as terminal signals', async () => {
    const session = await start();
    for (const status of ['in_progress', 'IDLE', 'failed', 'completed'])
      internal(session).handleEvent({ event_type: 'interaction.status_update', status });
    expect(internal(session).ended).toBe(false);
  });

  it('retries a dropped live interaction and emits reconnected after its replacement exists', async () => {
    const session = await start({
      connOptions: { maxRetry: 2, retryIntervalMs: 10, timeoutMs: 1000 },
    });
    const reconnected = vi.fn();
    session.on('session_reconnected', reconnected);
    server.sockets[0]!.terminate();
    await vi.waitFor(() => expect(server.sockets).toHaveLength(2));
    await vi.waitFor(() => expect(session.interactionId).toBe('int_1'));
    expect(server.ofType('interaction.create', 1)).toHaveLength(1);
    expect(reconnected).toHaveBeenCalledOnce();
  });

  it('does not call a retry of the first uncreated connection a reconnect', async () => {
    server.autoCreate = false;
    const session = model({
      connOptions: { maxRetry: 2, retryIntervalMs: 10, timeoutMs: 1000 },
    }).session();
    const reconnected = vi.fn();
    session.on('error', () => {});
    session.on('session_reconnected', reconnected);
    sessions.push(session);
    await session._updateSession();
    await vi.waitFor(() => expect(server.sockets).toHaveLength(1));
    server.sockets[0]!.terminate();
    server.autoCreate = true;
    await vi.waitFor(() => expect(session.interactionId).toBe('int_1'));
    expect(reconnected).not.toHaveBeenCalled();
  });

  it('does not retry invalid-argument refusal before creation', async () => {
    server.autoCreate = false;
    const session = model({
      connOptions: { maxRetry: 2, retryIntervalMs: 10, timeoutMs: 1000 },
    }).session();
    const errors: llm.RealtimeModelError[] = [];
    session.on('error', (error) => errors.push(error));
    sessions.push(session);
    await session._updateSession();
    await vi.waitFor(() => expect(server.ofType('interaction.create')).toHaveLength(1));
    server.sockets[0]!.close(1007, 'Request contains an invalid argument.');
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    await delay(30);
    expect(server.sockets).toHaveLength(1);
    expect(errors[0]!.recoverable).toBe(false);
    expect(errors[0]!.error.message).toContain('invalid argument');
  });

  it.each([
    [1007, 2, true],
    [1009, 1, false],
  ])('handles close code %i after creation', async (code, connections, recoverable) => {
    const session = await start({
      connOptions: { maxRetry: 2, retryIntervalMs: 10, timeoutMs: 1000 },
    });
    const errors: llm.RealtimeModelError[] = [];
    session.on('error', (error) => errors.push(error));
    server.sockets[0]!.close(code, 'closed');
    await vi.waitFor(() => expect(errors.length).toBeGreaterThan(0));
    if (connections === 2) await vi.waitFor(() => expect(server.sockets).toHaveLength(2));
    else await delay(30);
    expect(server.sockets).toHaveLength(connections);
    expect(errors.every((error) => error.recoverable === recoverable)).toBe(true);
  });

  it('exhausts the retry budget and rejects further input after terminal failure', async () => {
    const session = await start({
      connOptions: { maxRetry: 1, retryIntervalMs: 10, timeoutMs: 1000 },
    });
    const errors: llm.RealtimeModelError[] = [];
    session.on('error', (error) => errors.push(error));
    server.sockets[0]!.terminate();
    await vi.waitFor(() => expect(server.sockets).toHaveLength(2));
    server.sockets[1]!.terminate();
    await vi.waitFor(() => expect(errors.some((error) => !error.recoverable)).toBe(true));
    session.sendEvent({ event_type: 'custom.event' });
    expect(internal(session).queue).toEqual([]);
    expect(internal(session).ended).toBe(true);
  });

  it('closes promptly during a retry delay', async () => {
    const session = await start({
      connOptions: { maxRetry: 5, retryIntervalMs: 30_000, timeoutMs: 1000 },
    });
    server.sockets[0]!.terminate();
    await delay(20);
    const started = performance.now();
    await session.close();
    expect(performance.now() - started).toBeLessThan(1100);
  });

  it('bounds shutdown when a WebSocket send callback never arrives', async () => {
    const session = await start();
    const ws = internal(session).activeWs!;
    vi.spyOn(ws, 'send').mockImplementation(((_data: unknown, callback?: () => void) => {
      void callback;
    }) as typeof ws.send);
    const started = performance.now();
    await session.close();
    expect(internal(session).ended).toBe(true);
    expect(performance.now() - started).toBeLessThanOrEqual(2200);
  });

  it('terminates a socket whose connection completes while the session is closing', async () => {
    const session = model().session();
    const state = internal(session);
    let resolveSocket!: (socket: WebSocket) => void;
    const socket = { terminate: vi.fn() } as unknown as WebSocket;
    state.createWsConnection = () =>
      new Promise<WebSocket>((resolve) => {
        resolveSocket = resolve;
      });
    sessions.push(session);
    await Promise.resolve();
    const closing = session.close();
    resolveSocket(socket);
    await closing;
    expect(socket.terminate).toHaveBeenCalledOnce();
  });

  it('does not call a terminal post-creation failure a reconnect', async () => {
    const session = await start({
      connOptions: { maxRetry: 0, retryIntervalMs: 10, timeoutMs: 1000 },
    });
    const call = receiveCall(session, 'c1');
    const second = receiveCall(session, 'c2');
    const ws = internal(session).activeWs!;
    const originalSend = ws.send.bind(ws);
    let releaseResult: ((error?: Error) => void) | undefined;
    vi.spyOn(ws, 'send').mockImplementation(((
      data: Parameters<WebSocket['send']>[0],
      cb?: unknown,
    ) => {
      const parsed = JSON.parse(String(data)) as GeminiLiveDuplexClientEvent;
      if (parsed.event_type === 'function_result') {
        releaseResult = cb as (error?: Error) => void;
        return;
      }
      return originalSend(data, cb as never);
    }) as typeof ws.send);
    const debug = vi.spyOn(log(), 'debug');
    const warn = vi.spyOn(log(), 'warn');
    await session._appendItems([functionOutput(call)]);
    server.sockets[0]!.terminate();
    await delay(1200);
    const endedWhileSendWasStuck = internal(session).ended;
    releaseResult?.(new Error('connection closed'));
    await vi.waitFor(() => expect(internal(session).ended).toBe(true));
    await session._appendItems([functionOutput(second)]);
    expect(internal(session).reconnecting).toBe(false);
    const messages = [...debug.mock.calls, ...warn.mock.calls].map((args) => String(args.at(-1)));
    expect(messages.some((message) => message.includes('lost to a reconnect'))).toBe(false);
    expect(messages.some((message) => message.includes('accepts no context'))).toBe(false);
    expect(messages.filter((message) => message.includes('session is closed'))).toHaveLength(2);
    expect(endedWhileSendWasStuck).toBe(true);
  });
});

describe('portable tool schemas', () => {
  const chain = (length: number, middle?: number): Record<string, unknown> => {
    const definitions: Record<string, unknown> = {};
    for (let i = 0; i < length; i++) {
      definitions[`D${i}`] = {
        type: 'object',
        properties: { next: { $ref: `#/$defs/D${i + 1}` } },
      };
    }
    definitions[`D${length}`] = { type: 'string' };
    const properties: Record<string, unknown> = {};
    if (middle !== undefined) properties.mid = { $ref: `#/$defs/D${middle}` };
    properties.root = { $ref: '#/$defs/D0' };
    return { type: 'object', properties, $defs: definitions };
  };

  it('leaves out the schema dialect', async () => {
    const parameters = await parametersFor({
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      properties: { $schema: { type: 'string' } },
    });
    expect(parameters).toEqual({ type: 'object', properties: { $schema: { type: 'string' } } });
  });

  it('inlines refs, removes schema titles, and keeps property names and literals', async () => {
    const schema = {
      type: 'object',
      title: 'Args',
      properties: {
        title: { type: 'string', title: 'Title', default: { title: 'x' } },
        color: { $ref: '#/$defs/Color' },
        address: { $ref: '#/$defs/Address' },
      },
      $defs: {
        Color: { title: 'Color', type: 'string', enum: ['red', 'blue'] },
        Address: {
          type: 'object',
          properties: { title: { type: 'string' }, city: { type: 'string' } },
        },
      },
    };
    expect(await parametersFor(schema)).toEqual({
      type: 'object',
      properties: {
        title: { type: 'string', default: { title: 'x' } },
        color: { type: 'string', enum: ['red', 'blue'] },
        address: {
          type: 'object',
          properties: { title: { type: 'string' }, city: { type: 'string' } },
        },
      },
    });
  });

  it('resolves draft-07, escaped, percent-encoded, sibling, and missing refs', async () => {
    const schema = {
      type: 'object',
      properties: {
        old: { $ref: '#/definitions/Mode' },
        slash: { $ref: '#/$defs/x~1y' },
        space: { $ref: '#/$defs/a%20b' },
        sibling: { $ref: '#/$defs/N', maximum: 5 },
        external: { $ref: 'https://example.com/schema.json', type: 'string' },
        missing: { $ref: '#/$defs/Missing' },
      },
      definitions: { Mode: { type: 'string', const: 'fast' } },
      $defs: {
        'x/y': { type: 'number' },
        'a b': { type: 'boolean' },
        N: { type: 'integer', maximum: 10 },
      },
    };
    expect((await parametersFor(schema)).properties).toEqual({
      old: { type: 'string', const: 'fast' },
      slash: { type: 'number' },
      space: { type: 'boolean' },
      sibling: { type: 'integer', maximum: 5 },
      external: { type: 'string' },
      missing: {},
    });
  });

  it('passes boolean schemas through and cuts recursive references', async () => {
    const schema = {
      type: 'object',
      properties: {
        strict: { $ref: '#/$defs/Closed' },
        anything: { $ref: '#/$defs/Open' },
        node: { $ref: '#/$defs/Node' },
      },
      $defs: {
        Closed: false,
        Open: true,
        Node: {
          type: 'object',
          properties: {
            value: { type: 'integer' },
            children: { type: 'array', items: { $ref: '#/$defs/Node' } },
          },
        },
      },
    };
    expect(await parametersFor(schema)).toEqual({
      type: 'object',
      properties: {
        strict: false,
        anything: true,
        node: {
          type: 'object',
          properties: { value: { type: 'integer' }, children: { type: 'array', items: {} } },
        },
      },
    });
  });

  it.each(['²', '٠', '０', '00', '01'])(
    'follows only RFC 6901 array indexes, not %s',
    async (part) => {
      const parameters = await parametersFor({
        type: 'object',
        properties: { x: { $ref: `#/$defs/L/${part}` }, y: { $ref: '#/$defs/L/1' } },
        $defs: { L: [{ type: 'string' }, { type: 'integer' }] },
      });
      expect(parameters.properties).toEqual({ x: {}, y: { type: 'integer' } });
    },
  );

  it.each([
    { $ref: '#/$defs/Flag', $defs: { Flag: false } },
    { $ref: '#/$defs/Name', $defs: { Name: { type: 'string' } } },
  ])('forces non-object top-level parameters to an empty object', async (schema) => {
    expect(await parametersFor(schema)).toEqual({ type: 'object', properties: {} });
  });

  it('keeps nullable object roots and independently expands reused definitions', async () => {
    const address = { type: 'object', properties: { city: { type: 'string' } } };
    const parameters = await parametersFor({
      type: ['object', 'null'],
      properties: {
        origin: { $ref: '#/$defs/Address' },
        destination: { $ref: '#/$defs/Address', description: 'where to' },
      },
      $defs: { Address: address },
    });
    expect(parameters).toEqual({
      type: ['object', 'null'],
      properties: { origin: address, destination: { ...address, description: 'where to' } },
    });
  });

  it.each([
    ['too large to inline', 18, false],
    ['nested too deep to inline', 100, true],
  ])('falls back to the defined schema when %s', async (message, length, linear) => {
    const definitions: Record<string, unknown> = {};
    for (let i = 0; i < length; i++) {
      definitions[`D${i}`] = linear
        ? { type: 'object', properties: { next: { $ref: `#/$defs/D${i + 1}` } } }
        : {
            type: 'object',
            properties: {
              a: { $ref: `#/$defs/D${i + 1}` },
              b: { $ref: `#/$defs/D${i + 1}` },
            },
          };
    }
    definitions[`D${length}`] = { type: 'string', enum: ['x'.repeat(100)] };
    const schema = {
      type: 'object',
      properties: { root: { $ref: '#/$defs/D0' } },
      $defs: definitions,
    };
    const warn = vi.spyOn(log(), 'warn');
    const parameters = await parametersFor(schema);
    expect(parameters).toEqual(schema);
    expect(warn).toHaveBeenCalledWith(expect.anything(), expect.stringContaining(message));
  });

  it('inlines a wide list of constants without retaining definitions', async () => {
    const anyOf = Array.from({ length: 10_000 }, (_, constValue) => ({ const: constValue }));
    const parameters = await parametersFor({
      type: 'object',
      properties: { code: { $ref: '#/$defs/Code' } },
      $defs: { Code: { anyOf } },
    });
    expect((parameters.properties as { code: { anyOf: unknown[] } }).code.anyOf).toHaveLength(
      10_000,
    );
    expect(parameters).not.toHaveProperty('$defs');
  });

  it('removes discriminators and leaves no dangling refs in a generated union schema', async () => {
    const adopt = llm.tool({
      name: 'adopt',
      description: 'Adopt a pet.',
      parameters: z.object({
        pet: z.discriminatedUnion('kind', [
          z.object({ kind: z.literal('cat'), lives: z.number().int() }),
          z.object({ kind: z.literal('dog'), good: z.boolean() }),
        ]),
      }),
      execute: async () => 'ok',
    });
    const session = model().session();
    sessions.push(session);
    await session._updateTools(new llm.ToolContext([adopt]));
    const tool = internal(session).createEvent().tools?.[0];
    expect(tool?.type).toBe('function');
    const parameters = (tool as { parameters: Record<string, unknown> }).parameters;
    const dumped = JSON.stringify(parameters);
    expect(dumped).not.toContain('$ref');
    expect(dumped).not.toContain('$defs');
    expect(dumped).not.toContain('discriminator');
    const pet = (
      parameters.properties as {
        pet: {
          oneOf?: Array<{ properties: { kind: { const: string } } }>;
          anyOf?: Array<{ properties: { kind: { const: string } } }>;
        };
      }
    ).pet;
    const variants = pet.oneOf ?? pet.anyOf ?? [];
    expect(new Set(variants.map((variant) => variant.properties.kind.const))).toEqual(
      new Set(['cat', 'dog']),
    );
  });

  it('inlines a top-level ref to an object', async () => {
    expect(
      await parametersFor({
        $ref: '#/$defs/Args',
        $defs: { Args: { properties: { city: { type: 'string' } } } },
      }),
    ).toEqual({ type: 'object', properties: { city: { type: 'string' } } });
  });

  it('keeps every property of a recursive model while cutting the recursive edge', async () => {
    const parameters = await parametersFor({
      $ref: '#/$defs/Node',
      $defs: {
        Node: {
          type: 'object',
          properties: {
            value: { type: 'integer' },
            label: { type: 'string', enum: ['a', 'b'] },
            children: { type: 'array', items: { $ref: '#/$defs/Node' } },
          },
          required: ['value'],
        },
      },
    });
    expect(parameters).toEqual({
      type: 'object',
      properties: {
        value: { type: 'integer' },
        label: { type: 'string', enum: ['a', 'b'] },
        children: { type: 'array', items: {} },
      },
      required: ['value'],
    });
  });

  it('types a definition independently at both places where it is reused', async () => {
    const address = { type: 'object', properties: { city: { type: 'string' } } };
    const parameters = await parametersFor({
      type: 'object',
      properties: {
        origin: { $ref: '#/$defs/Address' },
        destination: { $ref: '#/$defs/Address', description: 'where to' },
      },
      $defs: { Address: address },
    });
    expect(parameters.properties).toEqual({
      origin: address,
      destination: { ...address, description: 'where to' },
    });
  });

  it('sends an oversized top-level ref as an object schema', async () => {
    const definitions: Record<string, unknown> = {};
    for (let i = 0; i < 40; i++) {
      definitions[`D${i}`] = {
        type: 'object',
        properties: {
          a: { $ref: `#/$defs/D${i + 1}` },
          b: { $ref: `#/$defs/D${i + 1}` },
        },
      };
    }
    definitions.D40 = { type: 'string' };
    const schema = { $ref: '#/$defs/D0', $defs: definitions };
    expect(await parametersFor(schema)).toEqual({ ...schema, type: 'object' });
  });

  it('falls back quickly for cyclic uncacheable fan-out', async () => {
    const depth = 10;
    const width = 400;
    const definitions: Record<string, unknown> = {};
    for (let i = 1; i < depth; i++) {
      definitions[`D${i}`] = {
        type: 'object',
        properties: {
          a: { $ref: `#/$defs/D${i + 1}` },
          b: { $ref: `#/$defs/D${i + 1}` },
          up: { $ref: '#/$defs/A' },
        },
      };
    }
    definitions[`D${depth}`] = { type: 'string' };
    definitions.A = {
      type: 'object',
      properties: Object.fromEntries(
        Array.from({ length: width }, (_, index) => [`f${index}`, { $ref: '#/$defs/D1' }]),
      ),
      anyOf: Array.from({ length: width }, () => ({ $ref: '#/$defs/D1' })),
    };
    const schema = {
      type: 'object',
      properties: { root: { $ref: '#/$defs/A' } },
      $defs: definitions,
    };
    const started = performance.now();
    expect(await parametersFor(schema)).toEqual(schema);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it.each([undefined, 30])('counts reused expansion %s toward the depth limit', async (middle) => {
    const schema = chain(60, middle);
    const warn = vi.spyOn(log(), 'warn');
    expect(await parametersFor(schema)).toEqual(schema);
    expect(warn).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('nested too deep to inline'),
    );
  });

  it('produces the same successful outcome regardless of reference order', async () => {
    for (const middle of [undefined, 15]) {
      const schema = chain(30, middle);
      const parameters = await parametersFor(schema);
      expect(parameters).not.toEqual(schema);
      expect(parameters).not.toHaveProperty('$defs');
      const root = (parameters.properties as { root: { properties: { next: { type: string } } } })
        .root;
      expect(root.properties.next.type).toBe('object');
    }
  });

  it('falls back and serializes a very long items chain', async () => {
    const definitions: Record<string, unknown> = {};
    for (let i = 0; i < 1200; i++) {
      definitions[`D${i}`] = { type: 'array', items: { $ref: `#/$defs/D${i + 1}` } };
    }
    definitions.D1200 = { type: 'string' };
    const schema = {
      type: 'object',
      properties: { root: { $ref: '#/$defs/D0' } },
      $defs: definitions,
    };
    const parameters = await parametersFor(schema);
    expect(parameters).toEqual(schema);
    expect(() => JSON.stringify({ type: 'function', parameters })).not.toThrow();
  });

  it('decodes percent-encoded refs before walking the JSON pointer', async () => {
    const parameters = await parametersFor({
      type: 'object',
      properties: {
        space: { $ref: '#/$defs/a%20b' },
        percent: { $ref: '#/$defs/50%25' },
        accent: { $ref: '#/$defs/caf%C3%A9' },
        slash: { $ref: '#/$defs/x~1y' },
      },
      $defs: {
        'a b': { type: 'string' },
        '50%': { type: 'integer' },
        café: { type: 'boolean' },
        'x/y': { type: 'number' },
      },
    });
    expect(parameters.properties).toEqual({
      space: { type: 'string' },
      percent: { type: 'integer' },
      accent: { type: 'boolean' },
      slash: { type: 'number' },
    });
  });

  it('counts long text toward the inline size limit', async () => {
    const definitions: Record<string, unknown> = {};
    for (let i = 0; i < 10; i++) {
      definitions[`D${i}`] = {
        type: 'object',
        properties: {
          a: { $ref: `#/$defs/D${i + 1}` },
          b: { $ref: `#/$defs/D${i + 1}` },
        },
      };
    }
    definitions.D10 = { type: 'string', description: 'x'.repeat(4096) };
    const schema = {
      type: 'object',
      properties: { root: { $ref: '#/$defs/D0' } },
      $defs: definitions,
    };
    const warn = vi.spyOn(log(), 'warn');
    const parameters = await parametersFor(schema);
    expect(parameters).toEqual(schema);
    expect(warn).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('too large to inline'),
    );
    expect(JSON.stringify(parameters).length).toBeLessThan(100_000);
  });
});
