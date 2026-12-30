// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { AudioFrame } from '@livekit/rtc-node';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { z } from 'zod';
import { Agent, AgentSession } from '../../voice/index.js';
import {
  ChatContext,
  FunctionCallOutput,
  type GenerationCreatedEvent,
  type RealtimeSessionOptions,
  ToolContext,
  tool,
} from '../index.js';
import * as proto from './api_proto.js';
import { RealtimeModel, RealtimeSession } from './realtime_model.js';
import { WebSearch } from './tools.js';

class FakeSocket extends EventEmitter {
  readyState = 0;
  handshake?: Record<string, unknown>;
  events: proto.ClientEvent[] = [];
  closed = false;
  autoPong = true;
  sendError?: Error;
  readonly url: string;
  readonly headers: Record<string, string>;

  constructor(
    private readonly handshakeType = 'session.created',
    private readonly autoHandshake = true,
    url = '',
    headers: Record<string, string> = {},
  ) {
    super();
    this.url = url;
    this.headers = headers;
    queueMicrotask(() => {
      this.readyState = 1;
      this.emit('open');
    });
  }

  send(raw: string, callback?: (error?: Error) => void): void {
    const payload = JSON.parse(raw) as Record<string, unknown>;
    if (!this.handshake) {
      this.handshake = payload;
      if (this.autoHandshake) this.accept();
    } else this.events.push(payload as unknown as proto.ClientEvent);
    callback?.(this.sendError);
  }

  ping(callback?: (error?: Error) => void): void {
    callback?.();
    if (this.autoPong) queueMicrotask(() => this.emit('pong'));
  }

  server(type: string, message: Record<string, unknown> = {}): void {
    this.emit(
      'message',
      Buffer.from(JSON.stringify({ event_id: 'e', type, message: { type, ...message } })),
    );
  }

  accept(session: Record<string, unknown> = { id: 'sess_1' }): void {
    queueMicrotask(() => this.server(this.handshakeType, { session }));
  }

  serverClose(code: number): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.emit('close', code);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.emit('close', 1000);
  }

  terminate(): void {
    this.close();
  }
}

class TestSession extends RealtimeSession {
  readonly sockets: FakeSocket[] = [];
  handshakeType = 'session.created';
  holdHandshake = false;

  protected override createWebSocket(url: string, headers: Record<string, string>): WebSocket {
    const socket = new FakeSocket(this.handshakeType, !this.holdHandshake, url, headers);
    this.sockets.push(socket);
    return socket as unknown as WebSocket;
  }
}

class TestModel extends RealtimeModel {
  lastSession?: TestSession;

  override session(options?: RealtimeSessionOptions): TestSession {
    return (this.lastSession = new TestSession(this, options));
  }
}

const sessions: RealtimeSession[] = [];
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((session) => session.close()));
  delete process.env.MODEL_API_KEY;
  delete process.env.META_API_KEY;
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe('Meta Muse Realtime Voice model', () => {
  it('exports defaults and capabilities', () => {
    const model = new RealtimeModel({ apiKey: 'test-key' });
    expect(model.model).toBe('muse-realtime-voice-1.0');
    expect(model.provider).toBe('Meta');
    expect(model.capabilities).toMatchObject({
      turnDetection: true,
      canDisableTurnDetection: true,
      userTranscription: true,
      autoToolReplyGeneration: true,
      audioOutput: true,
      messageTruncation: true,
      manualFunctionCalls: false,
      perResponseToolChoice: false,
    });
    expect(
      new RealtimeModel({ apiKey: 'k', turnDetection: 'manual_endpointing' }).capabilities
        .turnDetection,
    ).toBe(false);
  });

  it('resolves direct Meta auth and validates URLs and options', () => {
    process.env.MODEL_API_KEY = ' model-key ';
    process.env.META_API_KEY = 'meta-key';
    expect(new RealtimeModel()._options.accessToken).toBe('model-key');
    expect(new RealtimeModel({ apiKey: 'bearer   k ' })._options.accessToken).toBe('k');
    expect(new RealtimeModel({ accessToken: 'token  as-is' })._options.accessToken).toBe(
      'token  as-is',
    );
    expect(() => new RealtimeModel({ apiKey: 'Bearer' })).toThrow(/token after Bearer/);
    expect(() => new RealtimeModel({ apiKey: ' ', accessToken: ' ' })).toThrow(/accessToken/);
    expect(() => new RealtimeModel({ apiKey: 'k', url: 'http://api.meta.ai/realtime' })).toThrow(
      /wss:\/\//,
    );
    expect(() => new RealtimeModel({ apiKey: 'k', url: 'ws://example.com/realtime' })).toThrow(
      /localhost only/,
    );
    expect(
      new RealtimeModel({ apiKey: 'k', url: 'ws://localhost:8765/realtime' })._options.url,
    ).toBe('ws://localhost:8765/realtime');
    expect(() => new RealtimeModel({ apiKey: 'k', endpointingDelayMs: 300 })).toThrow();
    expect(() => new RealtimeModel({ apiKey: 'k', reasoningEffort: 'minimal' })).toThrow();
    delete process.env.MODEL_API_KEY;
    delete process.env.META_API_KEY;
  });

  it('normalizes broad language names and leaves configuration unchanged on invalid updates', () => {
    const model = new RealtimeModel({ apiKey: 'test-key', language: 'fin' });
    expect(model._options.session.language).toBe('Finnish');
    expect(() => model.updateOptions({ language: '' })).toThrow(/non-empty/);
    expect(model._options.session.language).toBe('Finnish');
  });

  it('connects only after framework configuration and sends the handshake', async () => {
    const model = new RealtimeModel({ apiKey: 'test-key', voice: 'rain', endpointingDelayMs: 600 });
    const session = new TestSession(model);
    sessions.push(session);
    await session.updateInstructions('You are a storyteller.');
    await settle();
    expect(session.sockets).toHaveLength(0);

    const context = ChatContext.empty();
    context.addMessage({ role: 'user', content: 'Tell me about dragons.' });
    context.addMessage({ role: 'assistant', content: 'Dragons hoard gold.' });
    await session._updateSession('You are a storyteller.', context, ToolContext.empty());
    await settle();
    expect(session.sockets).toHaveLength(1);
    expect(session.sockets[0]!.handshake).toMatchObject({
      model: 'muse-realtime-voice-1.0',
      authorization: { access_token: 'test-key' },
      session: {
        instructions: 'You are a storyteller.',
        preseeded_history: [
          { role: 'user', text: 'Tell me about dragons.' },
          { role: 'assistant', text: 'Dragons hoard gold.' },
        ],
        audio: {
          input: {
            turn_detection: {
              create_response: true,
              vad_settings: { type: 'native_vad', endpointing_delay_ms: 600 },
            },
          },
          output: { voice: 'rain' },
        },
      },
    });
  });

  it('streams a server-detected turn and spoken generation', async () => {
    const model = new RealtimeModel({ apiKey: 'test-key' });
    const session = new TestSession(model);
    sessions.push(session);
    const transcripts: unknown[] = [];
    const generations: GenerationCreatedEvent[] = [];
    session.on('input_audio_transcription_completed', (event) => transcripts.push(event));
    session.on('generation_created', (event) => generations.push(event));
    await session._updateSession('help', ChatContext.empty(), ToolContext.empty());
    await settle();
    const socket = session.sockets[0]!;
    socket.server('input_audio_buffer.speech_started', { item_id: 'item_u1' });
    socket.server('conversation.item.input_audio_transcription.delta', {
      item_id: 'item_u1',
      delta: ' what ',
    });
    socket.server('conversation.item.input_audio_transcription.completed', {
      item_id: 'item_u1',
      transcript: ' what is the weather ',
    });
    socket.server('response.created', { response: { id: 'resp_1' } });
    socket.server('response.output_audio.delta', {
      response_id: 'resp_1',
      delta: Buffer.from(new Int16Array(480).buffer).toString('base64'),
    });
    socket.server('response.output_audio_transcript.delta', {
      response_id: 'resp_1',
      delta: 'It is sunny.',
    });
    socket.server('response.done', {
      response: {
        id: 'resp_1',
        status: 'completed',
        usage: { input_tokens: 40, output_tokens: 20, total_tokens: 60 },
      },
    });
    await settle();
    expect(transcripts).toMatchObject([
      { transcript: 'what ', isFinal: false },
      { transcript: 'what is the weather', isFinal: true },
    ]);
    expect(generations).toHaveLength(1);
    const generation = generations[0]!;
    const message = await generation.messageStream.getReader().read();
    expect(message.done).toBe(false);
    expect(await message.value!.textStream.getReader().read()).toMatchObject({
      value: 'It is sunny.',
    });
    expect(await message.value!.audioStream.getReader().read()).toMatchObject({
      value: { sampleRate: 24000, samplesPerChannel: 480 },
    });
    expect(
      session.chatCtx.items.map((item) => item.type === 'message' && item.textContent),
    ).toEqual(['what is the weather', 'It is sunny.']);
  });

  it('sends web search through RESPONSES delegation', async () => {
    const model = new RealtimeModel({ apiKey: 'test-key' });
    const session = new TestSession(model);
    sessions.push(session);
    await session._updateSession('help', ChatContext.empty(), new ToolContext([new WebSearch()]));
    await settle();
    expect(session.sockets[0]!.handshake).toMatchObject({
      session: {
        delegation: {
          type: 'RESPONSES',
          responses: { tools: [{ type: 'web_search' }] },
        },
      },
    });
  });

  it('holds RESPONSES tool outputs until the backend step ends', async () => {
    const weather = tool({
      name: 'get_weather',
      description: 'Get the weather for a city.',
      parameters: {
        type: 'object',
        properties: { city: { type: 'string' } },
        required: ['city'],
      },
      execute: async () => 'sunny',
    });
    const model = new RealtimeModel({ apiKey: 'test-key' });
    const session = new TestSession(model);
    sessions.push(session);
    const generations: GenerationCreatedEvent[] = [];
    session.on('generation_created', (event) => generations.push(event));
    await session._updateSession('help', ChatContext.empty(), new ToolContext([weather]));
    await settle();
    const socket = session.sockets[0]!;
    socket.server('delegation.tool_call', {
      delegation_id: 'dlg_1',
      call_id: 'call_1',
      name: 'get_weather',
      arguments: { city: 'Paris' },
    });
    socket.server('delegation.response.done', {
      delegation_id: 'dlg_1',
      status: 'completed',
    });
    await settle();
    const functionResult = await generations[0]!.functionStream.getReader().read();
    expect(functionResult.value).toMatchObject({
      callId: 'call_1',
      name: 'get_weather',
      args: '{"city":"Paris"}',
    });

    const context = session.chatCtx;
    context.insert(
      new FunctionCallOutput({
        callId: 'call_1',
        name: 'get_weather',
        output: 'sunny in Paris',
        isError: false,
      }),
    );
    await session.updateChatCtx(context);
    await settle();
    expect(socket.events.map((event) => event.message)).toEqual([
      {
        type: 'delegation.item.create',
        item: {
          type: 'function_call_output',
          call_id: 'call_1',
          output: { type: 'text', value: 'sunny in Paris' },
        },
      },
      { type: 'delegation.response.create' },
    ]);
  });

  it('queues generateReply behind an active response and nudges empty conversations', async () => {
    const model = new RealtimeModel({ apiKey: 'test-key' });
    const session = new TestSession(model);
    sessions.push(session);
    await session._updateSession('help', ChatContext.empty(), ToolContext.empty());
    await settle();
    const socket = session.sockets[0]!;
    const reply = session.generateReply();
    await settle();
    expect(socket.events.map((event) => event.message)).toEqual([
      {
        type: 'conversation.item.create',
        item: {
          type: 'instruction',
          role: 'developer',
          content: [{ type: 'input_text', text: proto.START_INSTRUCTION }],
        },
      },
      { type: 'response.create' },
    ]);
    socket.server('response.created', { response: { id: 'resp_1' } });
    expect((await reply).responseId).toBe('resp_1');
  });

  it('preserves server error codes and cleans completed turn timestamps', async () => {
    const model = new RealtimeModel({ apiKey: 'test-key' });
    const session = new TestSession(model);
    sessions.push(session);
    const errors: unknown[] = [];
    session.on('error', (event) => errors.push(event));
    await session._updateSession('help', ChatContext.empty(), ToolContext.empty());
    await settle();
    const socket = session.sockets[0]!;
    socket.server('input_audio_buffer.speech_started', { item_id: 'turn_1' });
    socket.server('conversation.item.input_audio_transcription.completed', {
      item_id: 'turn_1',
      transcript: 'hello',
    });
    socket.server('error', {
      error: { type: 'invalid_request_error', code: 'bad_audio', message: 'bad audio' },
    });
    await settle();
    expect(errors).toMatchObject([{ error: { code: 'bad_audio' } }]);
    expect(session['turnStartedAt'].has('turn_1')).toBe(false);
  });

  it('does not retry an unexpected handshake and rejects replies after the task terminates', async () => {
    const model = new RealtimeModel({ apiKey: 'test-key' });
    const session = new TestSession(model);
    session.handshakeType = 'unexpected.handshake';
    sessions.push(session);
    await session._updateSession('help', ChatContext.empty(), ToolContext.empty());
    await settle();
    expect(session.sockets).toHaveLength(1);
    await expect(session.generateReply()).rejects.toThrow(/closed/);
  });

  it('awaits send callback errors and terminates a peer that misses a pong', async () => {
    const model = new RealtimeModel({ apiKey: 'test-key' });
    const session = new TestSession(model);
    sessions.push(session);
    const sendSocket = new FakeSocket();
    sendSocket.readyState = 1;
    sendSocket.handshake = {};
    sendSocket.sendError = new Error('send failed');
    session['outbound'].push(proto.buildResponseCreate());
    await expect(
      session['sendLoop'](sendSocket as unknown as WebSocket, new AbortController().signal),
    ).rejects.toThrow('send failed');

    vi.useFakeTimers();
    try {
      const deadSocket = new FakeSocket();
      deadSocket.readyState = 1;
      deadSocket.autoPong = false;
      const heartbeat = session['heartbeatLoop'](
        deadSocket as unknown as WebSocket,
        new AbortController().signal,
      );
      await vi.advanceTimersByTimeAsync(30_000);
      await heartbeat;
      expect(deadSocket.closed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('removes the abort listener when a silent commit resolves a reply', async () => {
    const model = new RealtimeModel({ apiKey: 'test-key' });
    const session = new TestSession(model);
    sessions.push(session);
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const reply = session.generateReply(undefined, { signal: controller.signal });
    session['onSpeechWaitExpired']();
    await expect(reply).resolves.toMatchObject({ userInitiated: true });
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  it('matches constructor URL, auth, voice, and language behavior', async () => {
    process.env.MODEL_API_KEY = '   ';
    process.env.META_API_KEY = ' meta-key ';
    expect(new RealtimeModel()._options.accessToken).toBe('meta-key');
    expect(() => new RealtimeModel({ apiKey: ' ' })).toThrow(/API key/);
    for (const url of [
      'ws://api.meta.ai/v1/voice/realtime',
      'https://api.meta.ai/v1/voice/realtime',
      '/v1/voice/realtime',
      'wss://user:secret@api.meta.ai/v1/voice/realtime',
      'wss://api.meta.ai/v1/voice/realtime#fragment',
    ]) {
      expect(() => new RealtimeModel({ apiKey: 'k', url })).toThrow(/wss:\/\//);
    }
    for (const url of [
      'ws://127.0.0.1:8765/realtime',
      'ws://[::1]:8765/realtime',
      'wss://muse.example.com/realtime',
    ]) {
      expect(new RealtimeModel({ apiKey: 'k', url })._options.url).toBe(url);
    }

    const model = new RealtimeModel({
      accessToken: 'token  as-is',
      voice: 'made-up',
      language: 'es',
    });
    const session = new TestSession(model);
    sessions.push(session);
    await session._updateSession('Be a pirate.', ChatContext.empty(), ToolContext.empty());
    await settle();
    expect(session.sockets[0]!.handshake).toMatchObject({
      authorization: { access_token: 'token  as-is' },
      session: {
        instructions:
          'Be a pirate.\n\nSpeak Spanish: respond only in Spanish, whatever language the user speaks.',
        audio: { output: { voice: 'made-up' } },
      },
    });
    expect(session.sockets[0]!.handshake).not.toHaveProperty('session.language');
  });

  it('uses a unique session id and reconnects for changed settings with current history', async () => {
    const model = new RealtimeModel({
      apiKey: 'test-key',
      url: 'wss://api.meta.ai/v1/voice/realtime?a=1&session_id=old',
    });
    const session = new TestSession(model);
    sessions.push(session);
    const reconnected: unknown[] = [];
    session.on('session_reconnected', (event) => reconnected.push(event));
    await session._updateSession('Be a pirate.', ChatContext.empty(), ToolContext.empty());
    await settle();
    const first = session.sockets[0]!;
    first.server('conversation.item.input_audio_transcription.completed', {
      item_id: 'user-1',
      transcript: ' hello ',
    });
    first.server('response.created', { response: { id: 'resp-1' } });
    first.server('response.output_audio_transcript.delta', {
      response_id: 'resp-1',
      delta: 'Ahoy!',
    });
    first.server('response.done', { response: { id: 'resp-1', status: 'completed' } });
    await settle();

    await session.updateInstructions('Be a pirate.');
    await session.updateTools(ToolContext.empty());
    await settle();
    expect(session.sockets).toHaveLength(1);
    await session.updateInstructions('Be a robot.');
    await settle();
    expect(session.sockets).toHaveLength(2);
    const second = session.sockets[1]!;
    expect(first.closed).toBe(true);
    expect(second.handshake).toMatchObject({
      session: {
        instructions: 'Be a robot.',
        preseeded_history: [
          { role: 'user', text: 'hello' },
          { role: 'assistant', text: 'Ahoy!' },
        ],
      },
    });
    const firstUrl = new URL(first.url);
    const secondUrl = new URL(second.url);
    expect(firstUrl.searchParams.get('a')).toBe('1');
    expect(firstUrl.searchParams.get('session_id')).toMatch(/^lk_/);
    expect(secondUrl.searchParams.get('session_id')).not.toBe(
      firstUrl.searchParams.get('session_id'),
    );
    expect(first.headers).toEqual({ 'User-Agent': 'Meta/1.0 (integration=LiveKit)' });
    expect(reconnected).toHaveLength(1);
  });

  it('defers a settings reconnect and queued reply until an active response ends', async () => {
    const session = new TestSession(new RealtimeModel({ apiKey: 'test-key' }));
    sessions.push(session);
    await session._updateSession('old', ChatContext.empty(), ToolContext.empty());
    await settle();
    const first = session.sockets[0]!;
    first.server('response.created', { response: { id: 'resp-1' } });
    first.server('response.output_audio_transcript.delta', {
      response_id: 'resp-1',
      delta: 'Still speaking.',
    });
    await settle();
    await session.updateInstructions('new');
    const pending = session.generateReply();
    await settle();
    expect(session.sockets).toHaveLength(1);
    expect(first.events).toHaveLength(0);
    first.server('response.done', { response: { id: 'resp-1', status: 'completed' } });
    await settle();
    expect(session.sockets).toHaveLength(2);
    const second = session.sockets[1]!;
    expect(second.handshake).toMatchObject({ session: { instructions: 'new' } });
    expect(second.events.filter((event) => event.type === 'response.create')).toHaveLength(1);
    second.server('response.created', { response: { id: 'resp-2' } });
    await expect(pending).resolves.toMatchObject({ responseId: 'resp-2', userInitiated: true });
  });

  it('commits manual endpointing, handles late speech, and resamples stereo input', async () => {
    const session = new TestSession(new RealtimeModel({ apiKey: 'test-key' }), {
      turnDetectionDisabled: true,
    });
    sessions.push(session);
    await session._updateSession('help', ChatContext.empty(), ToolContext.empty());
    await settle();
    const socket = session.sockets[0]!;
    expect(socket.handshake).toMatchObject({
      session: {
        audio: {
          input: {
            turn_detection: {
              create_response: false,
              vad_settings: { type: 'manual_endpointing' },
            },
          },
        },
      },
    });

    const stereo = new Int16Array(2_400 * 2);
    for (let i = 0; i < stereo.length; i += 2) {
      stereo[i] = 1_000;
      stereo[i + 1] = 3_000;
    }
    session.pushAudio(new AudioFrame(stereo, 24_000, 2, 2_400));
    await session.commitAudio();
    expect(socket.events.some((event) => event.type === 'input_audio_buffer.commit')).toBe(false);
    socket.server('input_audio_buffer.speech_started', { item_id: 'user-1' });
    await settle();
    expect(
      socket.events.filter((event) => event.type === 'input_audio_buffer.commit'),
    ).toHaveLength(1);
    const pcm = Buffer.concat(
      socket.events
        .filter((event) => event.type === 'input_audio_buffer.append')
        .map((event) => Buffer.from(event.message.audio as string, 'base64')),
    );
    expect(new Set(new Int16Array(pcm.buffer, pcm.byteOffset, pcm.byteLength / 2))).toEqual(
      new Set([2_000]),
    );

    const pending = session.generateReply();
    socket.server('conversation.item.input_audio_transcription.completed', {
      item_id: 'user-1',
      transcript: ' yes ',
    });
    await settle();
    expect(socket.events.filter((event) => event.type === 'response.create')).toHaveLength(1);
    pending.catch(() => undefined);
  });

  it('sends deterministic idle silence and stops it when audio resumes', async () => {
    vi.useFakeTimers();
    try {
      const session = new TestSession(new RealtimeModel({ apiKey: 'test-key' }));
      sessions.push(session);
      await session._updateSession('help', ChatContext.empty(), ToolContext.empty());
      await vi.advanceTimersByTimeAsync(0);
      const socket = session.sockets[0]!;
      expect(socket.events).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(30_100);
      const silence = socket.events.filter((event) => event.type === 'input_audio_buffer.append');
      expect(silence.length).toBeGreaterThanOrEqual(1);
      expect(Buffer.from(silence[0]!.message.audio as string, 'base64')).toEqual(
        Buffer.alloc(2_400 * 2),
      );
      session.pushAudio(new AudioFrame(new Int16Array(2_400).fill(1), 24_000, 1, 2_400));
      await vi.advanceTimersByTimeAsync(0);
      const resumedCount = socket.events.filter(
        (event) => event.type === 'input_audio_buffer.append',
      ).length;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(
        socket.events.filter((event) => event.type === 'input_audio_buffer.append').length,
      ).toBe(resumedCount);
    } finally {
      vi.useRealTimers();
    }
  });

  it('handles queued aborts, response cancellation, reply timeout, and close', async () => {
    const session = new TestSession(new RealtimeModel({ apiKey: 'test-key' }));
    sessions.push(session);
    await session._updateSession('help', ChatContext.empty(), ToolContext.empty());
    await settle();
    const socket = session.sockets[0]!;
    socket.server('response.created', { response: { id: 'active' } });
    await settle();
    const controller = new AbortController();
    const queued = session.generateReply(undefined, { signal: controller.signal });
    controller.abort();
    await expect(queued).rejects.toThrow(/interrupted/);
    await session.interrupt();
    await session.interrupt();
    await settle();
    expect(socket.events.filter((event) => event.type === 'response.cancel')).toMatchObject([
      { message: { response_id: 'active' } },
    ]);
    socket.server('response.done', {
      response: {
        id: 'active',
        status: 'cancelled',
        status_details: { reason: 'client_cancelled' },
      },
    });
    await settle();

    vi.useFakeTimers();
    try {
      const timed = session.generateReply('Try again.');
      const timedResult = expect(timed).rejects.toThrow(/timed out/);
      await vi.advanceTimersByTimeAsync(10_001);
      await timedResult;
    } finally {
      vi.useRealTimers();
    }
    const activeAgain = session.generateReply('One more.');
    await settle();
    socket.server('response.created', { response: { id: 'closing' } });
    await activeAgain;
    socket.server('response.output_audio_transcript.delta', {
      response_id: 'closing',
      delta: 'partial',
    });
    const queuedAtClose = session.generateReply();
    await session.close();
    await expect(queuedAtClose).rejects.toThrow(/closed/);
    await expect(session.generateReply()).rejects.toThrow(/closed/);
  });

  it('waits for the current CLIENT transcript and refuses unheard delegation turns', async () => {
    const delegate = tool({
      name: 'delegate',
      description: "Hand the user's request to the order system.",
      parameters: {
        type: 'object',
        properties: { request: { type: 'string' } },
        required: ['request'],
      },
      execute: async () => 'done',
    });
    const session = new TestSession(new RealtimeModel({ apiKey: 'test-key' }));
    sessions.push(session);
    const generations: GenerationCreatedEvent[] = [];
    session.on('generation_created', (event) => generations.push(event));
    await session._updateSession('help', ChatContext.empty(), new ToolContext([delegate]));
    await settle();
    const socket = session.sockets[0]!;
    expect(socket.handshake).toMatchObject({ session: { delegation: { type: 'CLIENT' } } });
    socket.server('input_audio_buffer.speech_started', { item_id: 'turn-1' });
    socket.server('conversation.delegation.created', { delegation_id: 'dlg-1' });
    await settle();
    expect(generations).toHaveLength(0);
    socket.server('conversation.item.input_audio_transcription.completed', {
      item_id: 'turn-1',
      transcript: ' cancel order 24 ',
    });
    await settle();
    expect(generations).toHaveLength(1);
    expect((await generations[0]!.functionStream.getReader().read()).value).toMatchObject({
      callId: 'dlg-1',
      args: '{"request":"cancel order 24"}',
    });

    socket.server('input_audio_buffer.speech_started', { item_id: 'turn-2' });
    socket.server('conversation.delegation.created', { delegation_id: 'dlg-2' });
    socket.server('conversation.item.input_audio_transcription.failed', { item_id: 'turn-2' });
    await settle();
    const refusal = socket.events.find(
      (event) =>
        event.type === 'conversation.item.create' &&
        event.message.item !== undefined &&
        (event.message.item as Record<string, unknown>).delegation_id === 'dlg-2',
    );
    expect(refusal).toBeDefined();
    expect(JSON.stringify(refusal)).toContain("wasn't heard clearly");
  });

  it('refuses a delegation after a blank transcript instead of replaying the last request', async () => {
    const delegate = tool({
      name: 'delegate',
      description: 'Hand over the request.',
      parameters: { type: 'object', properties: { request: { type: 'string' } } },
      execute: async () => 'done',
    });
    const session = new TestSession(new RealtimeModel({ apiKey: 'test-key' }));
    sessions.push(session);
    const generations: GenerationCreatedEvent[] = [];
    session.on('generation_created', (event) => generations.push(event));
    await session._updateSession('help', ChatContext.empty(), new ToolContext([delegate]));
    await settle();
    const socket = session.sockets[0]!;
    for (const [itemId, transcript] of [
      ['turn-1', 'cancel order 24'],
      ['turn-2', '  '],
    ]) {
      socket.server('input_audio_buffer.speech_started', { item_id: itemId });
      socket.server('conversation.item.input_audio_transcription.completed', {
        item_id: itemId,
        transcript,
      });
    }
    socket.server('conversation.delegation.created', { delegation_id: 'dlg-1' });
    await settle();
    expect(generations).toHaveLength(0);
    expect(JSON.stringify(socket.events)).toContain("wasn't heard clearly");
  });

  it('answers an interrupted backend call so its delegation goes on', async () => {
    const lookup = tool({ name: 'lookup', description: 'x', execute: async () => 'done' });
    const session = new TestSession(new RealtimeModel({ apiKey: 'test-key' }));
    sessions.push(session);
    await session._updateSession('help', ChatContext.empty(), new ToolContext([lookup]));
    await settle();
    const socket = session.sockets[0]!;
    session['handle']({
      kind: 'delegationToolCall',
      callId: 'call-1',
      delegationId: 'dlg-1',
      name: 'lookup',
      arguments: '{}',
    } as proto.ServerEvent);
    session['handle']({
      kind: 'delegationDone',
      delegationId: 'dlg-1',
      status: 'completed',
    } as proto.ServerEvent);
    await session._answerAbandonedCalls([
      FunctionCallOutput.create({
        callId: 'call-1',
        name: 'lookup',
        output: 'the tool call was interrupted',
        isError: true,
        replyRequired: false,
      }),
    ]);
    await settle();
    expect(JSON.stringify(socket.events)).toContain('the tool call was interrupted');
    expect(session['delegations'].get('dlg-1')?.calls).toEqual([]);
  });

  it('answers a backend call that arrives after its reply was interrupted', async () => {
    const lookup = tool({ name: 'lookup', description: 'x', execute: async () => 'done' });
    const session = new TestSession(new RealtimeModel({ apiKey: 'test-key' }));
    sessions.push(session);
    const generations: GenerationCreatedEvent[] = [];
    session.on('generation_created', (event) => generations.push(event));
    await session._updateSession('help', ChatContext.empty(), new ToolContext([lookup]));
    await settle();
    session['startGeneration']('resp-1', true);
    await generations[0]!.functionStream.cancel();
    for (const event of [
      {
        kind: 'delegationToolCall',
        callId: 'call-1',
        delegationId: 'dlg-1',
        name: 'lookup',
        arguments: '{}',
      },
      { kind: 'delegationDone', delegationId: 'dlg-1', status: 'completed' },
    ]) {
      session['handle'](event as proto.ServerEvent);
    }
    await settle();
    expect(JSON.stringify(session.sockets[0]!.events)).toContain('the tool call was interrupted');
  });

  describe('a reply with tools turned off', () => {
    async function start() {
      const lookup = tool({ name: 'lookup', description: 'x', execute: async () => 'done' });
      const session = new TestSession(new RealtimeModel({ apiKey: 'test-key' }));
      sessions.push(session);
      const generations: GenerationCreatedEvent[] = [];
      session.on('generation_created', (event) => generations.push(event));
      await session._updateSession('help', ChatContext.empty(), new ToolContext([lookup]));
      await settle();
      const socket = session.sockets[0]!;
      const handle = (event: Record<string, unknown>) =>
        session['handle'](event as unknown as proto.ServerEvent);
      return {
        session,
        generations,
        create: (delegationId: string) => handle({ kind: 'delegationCreated', delegationId }),
        step: (delegationId: string, callId: string) => {
          handle({
            kind: 'delegationToolCall',
            callId,
            delegationId,
            name: 'lookup',
            arguments: '{}',
          });
          handle({ kind: 'delegationDone', delegationId, status: 'completed' });
        },
        replyWithoutTools: async () => {
          session.updateOptions({ toolChoice: 'none' });
          const reply = session.generateReply('hold on');
          session.updateOptions({ toolChoice: 'auto' });
          session['onResponseStarted']('resp-none');
          return reply;
        },
        refusals: () =>
          socket.events.filter((event) => JSON.stringify(event).includes('tools are turned off'))
            .length,
      };
    }

    it('refuses every call of the delegation it starts', async () => {
      const { session, generations, create, step, replyWithoutTools, refusals } = await start();
      const reply = await replyWithoutTools();
      create('dlg-1');
      // an interrupt stops the framework from reading the reply's calls
      await reply.functionStream.cancel();
      step('dlg-1', 'call-1');
      session['finishGeneration']('completed');
      session['responseActive'] = false;
      step('dlg-1', 'call-2');
      await settle();
      expect(generations).toHaveLength(1);
      expect(refusals()).toBe(2);

      step('dlg-2', 'call-3');
      expect(generations).toHaveLength(2);
    });

    it("doesn't refuse calls of a delegation that was already running", async () => {
      const { session, generations, create, step, replyWithoutTools, refusals } = await start();
      create('dlg-1');
      await replyWithoutTools();
      step('dlg-1', 'call-1');
      await session._answerAbandonedCalls([
        FunctionCallOutput.create({
          callId: 'call-1',
          name: 'lookup',
          output: 'skipped',
          isError: true,
          replyRequired: false,
        }),
      ]);
      session['finishGeneration']('completed');
      session['responseActive'] = false;
      step('dlg-1', 'call-2');
      await settle();
      expect(generations).toHaveLength(2);
      expect(refusals()).toBe(0);
    });
  });

  it('replies to a turn that follows a silent one cleared before its reply', async () => {
    const session = new TestSession(new RealtimeModel({ apiKey: 'test-key' }), {
      turnDetectionDisabled: true,
    });
    sessions.push(session);
    await session._updateSession('help', ChatContext.empty(), ToolContext.empty());
    await settle();
    const socket = session.sockets[0]!;
    await session.commitAudio();
    await session.clearAudio();
    await session.commitAudio();
    const reply = session.generateReply();
    reply.catch(() => undefined);
    socket.server('input_audio_buffer.speech_started', { item_id: 'turn' });
    socket.server('conversation.item.input_audio_transcription.completed', {
      item_id: 'turn',
      transcript: 'hello',
    });
    await settle();
    expect(socket.events.filter((event) => event.type === 'response.create')).toHaveLength(1);
  });

  it('advertises only required parameters as required and omits empty parameters', async () => {
    const session = new TestSession(new RealtimeModel({ apiKey: 'test-key' }));
    sessions.push(session);
    const weather = tool({
      name: 'weather',
      description: 'x',
      parameters: z.object({
        city: z.string(),
        unit: z.string().optional(),
        n: z.number().default(5),
      }),
      execute: async () => 'sunny',
    });
    const ping = tool({ name: 'ping', description: 'x', execute: async () => 'pong' });
    await session._updateSession('help', ChatContext.empty(), new ToolContext([weather, ping]));
    await settle();
    const { tools } = (
      session.sockets[0]!.handshake as {
        session: { delegation: { responses: { tools: Record<string, unknown>[] } } };
      }
    ).session.delegation.responses;
    expect(tools[0]).toMatchObject({ name: 'weather', parameters: { required: ['city'] } });
    expect(tools[1]).not.toHaveProperty('parameters');
  });

  it('frees the reply slot when an interrupted request is never answered', async () => {
    const session = new TestSession(new RealtimeModel({ apiKey: 'test-key' }));
    sessions.push(session);
    await session._updateSession('help', ChatContext.empty(), ToolContext.empty());
    await settle();
    const socket = session.sockets[0]!;
    vi.useFakeTimers();
    try {
      const first = session.generateReply();
      const rejected = expect(first).rejects.toThrow(/interrupted/);
      await session.interrupt();
      await rejected;
      const second = session.generateReply();
      second.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(socket.events.filter((event) => event.type === 'response.create')).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('terminates a peer that stopped reading, whose ping never flushes', async () => {
    const session = new TestSession(new RealtimeModel({ apiKey: 'test-key' }));
    sessions.push(session);
    vi.useFakeTimers();
    try {
      const socket = new FakeSocket();
      socket.readyState = 1;
      socket.ping = () => {};
      const heartbeat = session['heartbeatLoop'](
        socket as unknown as WebSocket,
        new AbortController().signal,
      );
      await vi.advanceTimersByTimeAsync(30_000);
      await heartbeat;
      expect(socket.closed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens no socket and reports no error when closed while signing its headers', async () => {
    let sign!: (headers: Record<string, string>) => void;
    class SigningSession extends TestSession {
      protected override webSocketHeaders(): Promise<Record<string, string>> {
        return new Promise((resolve) => (sign = resolve));
      }
    }
    const session = new SigningSession(new RealtimeModel({ apiKey: 'test-key' }));
    const errors: unknown[] = [];
    session.on('error', (error) => errors.push(error));
    await session._updateSession('help', ChatContext.empty(), ToolContext.empty());
    await settle();
    const closed = session.close();
    sign({});
    await closed;
    expect(session.sockets).toHaveLength(0);
    expect(errors).toEqual([]);
  });

  it('rejects queued replies when the handshake fails and no one listens for errors', async () => {
    const session = new TestSession(new RealtimeModel({ apiKey: 'test-key' }));
    session.handshakeType = 'unexpected.handshake';
    sessions.push(session);
    await expect(session.generateReply()).rejects.toThrow(/failed/);
  });

  it('drops a pending commit when the turn is cleared', async () => {
    const session = new TestSession(new RealtimeModel({ apiKey: 'test-key' }), {
      turnDetectionDisabled: true,
    });
    sessions.push(session);
    await session._updateSession('help', ChatContext.empty(), ToolContext.empty());
    await settle();
    const socket = session.sockets[0]!;
    const commits = () =>
      socket.events.filter((event) => event.type === 'input_audio_buffer.commit').length;
    await session.commitAudio();
    const reply = session.generateReply();
    await session.clearAudio();
    await expect(reply).resolves.toBeDefined();
    socket.server('input_audio_buffer.speech_started', { item_id: 'late' });
    socket.server('input_audio_buffer.speech_stopped', { item_id: 'late' });
    await settle();
    expect(commits()).toBe(0);

    await session.clearAudio();
    await session.commitAudio();
    await settle();
    expect(commits()).toBe(0);
  });

  it('coordinates multiple RESPONSES calls, steps, late outputs, and orphaned calls', async () => {
    const weather = tool({
      name: 'weather',
      description: 'Weather',
      parameters: { type: 'object', properties: {} },
      execute: async () => 'sunny',
    });
    const time = tool({
      name: 'time',
      description: 'Time',
      parameters: { type: 'object', properties: {} },
      execute: async () => 'noon',
    });
    const session = new TestSession(new RealtimeModel({ apiKey: 'test-key' }));
    sessions.push(session);
    await session._updateSession('help', ChatContext.empty(), new ToolContext([weather, time]));
    await settle();
    const socket = session.sockets[0]!;
    socket.server('response.created', { response: { id: 'resp-1' } });
    for (const [callId, name] of [
      ['call-1', 'weather'],
      ['call-2', 'time'],
    ]) {
      socket.server('delegation.tool_call', {
        delegation_id: 'dlg-1',
        call_id: callId,
        name,
        arguments: {},
      });
    }
    socket.server('delegation.response.done', { delegation_id: 'dlg-1', status: 'completed' });
    await settle();
    let context = session.chatCtx;
    context.insert(
      new FunctionCallOutput({ callId: 'call-2', name: 'time', output: 'noon', isError: false }),
    );
    await session.updateChatCtx(context);
    await settle();
    expect(
      socket.events.filter((event) => event.type === 'delegation.response.create'),
    ).toHaveLength(0);
    context = session.chatCtx;
    context.insert(
      new FunctionCallOutput({
        callId: 'call-1',
        name: 'weather',
        output: 'sunny',
        isError: false,
      }),
    );
    await session.updateChatCtx(context);
    await settle();
    expect(socket.events.filter((event) => event.type === 'delegation.item.create')).toMatchObject([
      { message: { item: { call_id: 'call-1' } } },
      { message: { item: { call_id: 'call-2' } } },
    ]);
    expect(
      socket.events.filter((event) => event.type === 'delegation.response.create'),
    ).toHaveLength(1);

    socket.server('delegation.tool_call', {
      delegation_id: 'dlg-2',
      call_id: 'orphan',
      name: 'weather',
      arguments: {},
    });
    socket.server('delegation.response.done', { delegation_id: 'dlg-2', status: 'completed' });
    socket.server('delegation.response.done', { delegation_id: 'dlg-2', status: 'superseded' });
    await settle();
    context = session.chatCtx;
    context.insert(
      new FunctionCallOutput({ callId: 'orphan', name: 'weather', output: 'late', isError: false }),
    );
    await session.updateChatCtx(context);
    await settle();
    expect(
      socket.events.filter(
        (event) =>
          event.type === 'delegation.item.create' &&
          (event.message.item as Record<string, unknown>).call_id === 'orphan',
      ),
    ).toHaveLength(0);
  });

  it('absorbs progress/final reply races without sending duplicate backend replies', async () => {
    const session = new TestSession(new RealtimeModel({ apiKey: 'test-key' }));
    sessions.push(session);
    await session._updateSession('help', ChatContext.empty(), ToolContext.empty());
    await settle();
    const socket = session.sockets[0]!;
    socket.server('delegation.tool_call', {
      delegation_id: 'dlg-1',
      call_id: 'call-1',
      name: 'slow',
      arguments: {},
    });
    socket.server('delegation.response.done', { delegation_id: 'dlg-1', status: 'completed' });
    await settle();
    const call = session.chatCtx.items.find(
      (item) => item.type === 'function_call' && item.callId === 'call-1',
    );
    expect(call?.type).toBe('function_call');
    if (call?.type === 'function_call') call.extra.__livekit_agents_tool_non_blocking = true;
    const context = session.chatCtx;
    context.insert(
      new FunctionCallOutput({
        callId: 'call-1_update_1',
        name: 'slow',
        output: 'checking',
        isError: false,
      }),
    );
    await session.updateChatCtx(context);
    expect(socket.events.filter((event) => event.type === 'delegation.item.create')).toHaveLength(
      0,
    );
    const final = session.chatCtx;
    final.insert(
      new FunctionCallOutput({
        callId: 'call-1_final',
        name: 'slow',
        output: 'done',
        isError: false,
      }),
    );
    await session.updateChatCtx(final);
    await settle();
    expect(socket.events.filter((event) => event.type === 'delegation.item.create')).toMatchObject([
      { message: { item: { call_id: 'call-1', output: { value: 'done' } } } },
    ]);
    const absorbed = await session.generateReply('tool call-1_final completed');
    expect(await absorbed.messageStream.getReader().read()).toMatchObject({ done: true });
    expect(socket.events.filter((event) => event.type === 'response.create')).toHaveLength(0);
  });

  it('reports response and delegation metrics with provider models and cancellation', async () => {
    vi.useFakeTimers();
    try {
      const session = new TestSession(
        new RealtimeModel({ apiKey: 'test-key', responsesModel: 'backend' }),
      );
      sessions.push(session);
      const metrics: Array<Record<string, unknown>> = [];
      session.on('metrics_collected', (event) => metrics.push(event as Record<string, unknown>));
      await session._updateSession('help', ChatContext.empty(), ToolContext.empty());
      await vi.advanceTimersByTimeAsync(0);
      const socket = session.sockets[0]!;
      socket.server('response.created', { response: { id: 'resp-1' } });
      await vi.advanceTimersByTimeAsync(250);
      socket.server('response.output_audio.delta', {
        response_id: 'resp-1',
        delta: Buffer.alloc(960).toString('base64'),
      });
      socket.server('response.done', {
        response: {
          id: 'resp-1',
          status: 'cancelled',
          usage: { input_tokens: 40, output_tokens: 20, total_tokens: 60 },
        },
      });
      socket.server('conversation.delegation.created', { delegation_id: 'dlg-1' });
      await vi.advanceTimersByTimeAsync(500);
      socket.server('delegation.response.done', {
        delegation_id: 'dlg-1',
        status: 'completed',
        usage: {
          input_tokens: 100,
          input_tokens_details: { cached_tokens: 25 },
          output_tokens: 10,
          output_tokens_details: { reasoning_tokens: 4 },
          total_tokens: 110,
        },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(metrics).toContainEqual(
        expect.objectContaining({
          type: 'realtime_model_metrics',
          requestId: 'resp-1',
          cancelled: true,
          inputTokens: 40,
          outputTokens: 20,
          totalTokens: 60,
          ttftMs: 250,
          metadata: { modelName: 'muse-realtime-voice-1.0', modelProvider: 'Meta' },
        }),
      );
      expect(metrics).toContainEqual(
        expect.objectContaining({
          type: 'llm_metrics',
          requestId: 'dlg-1',
          promptTokens: 100,
          promptCachedTokens: 25,
          completionTokens: 10,
          reasoningTokens: 4,
          durationMs: 500,
          metadata: { modelName: 'backend', modelProvider: 'Meta' },
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves error fields, tolerates malformed frames, and keeps unheard results across reconnects', async () => {
    const model = new RealtimeModel({ apiKey: 'test-key', voice: 'unknown-voice' });
    const session = new TestSession(model);
    sessions.push(session);
    const errors: Array<{ error: Error }> = [];
    session.on('error', (event) => errors.push(event));
    await session._updateSession('', ChatContext.empty(), ToolContext.empty());
    await settle();
    let socket = session.sockets[0]!;
    socket.emit('message', Buffer.from('{bad json'));
    socket.server('error', {
      error: {
        type: 'invalid_request_error',
        code: 'bad_audio',
        param: 'session.audio.input',
        message: 'invalid frame',
      },
    });
    await settle();
    expect(errors[0]!.error).toMatchObject({ code: 'bad_audio' });
    expect(errors[0]!.error.message).toContain('session.audio.input: invalid frame');

    const debug = vi.spyOn(session['logger'], 'debug');
    const warn = vi.spyOn(session['logger'], 'warn');
    const secret = 'account 9876';
    socket.server('conversation.item.input_audio_transcription.completed', {
      item_id: 'private-turn',
      transcript: secret,
    });
    socket.server('response.output_item.added', { item: { text: secret } });
    socket.server('safety_violation', { violation_type: 'PROMPT', text: secret });
    await settle();
    expect(JSON.stringify([...debug.mock.calls, ...warn.mock.calls, ...errors])).not.toContain(
      secret,
    );

    const agentContext = ChatContext.empty();
    await session._sendUnheardResultsNote(agentContext, "the user didn't hear booking ABC123");
    await settle();
    expect(agentContext.items).toMatchObject([
      { type: 'message', role: 'system', content: ["the user didn't hear booking ABC123"] },
    ]);
    expect(JSON.stringify(socket.events)).toContain("the user didn't hear booking ABC123");
    session.updateLanguage('French');
    await settle();
    socket = session.sockets[1]!;
    expect(JSON.stringify(socket.events)).toContain("the user didn't hear booking ABC123");
    socket.server('response.created', { response: { id: 'resp-heard' } });
    socket.server('response.output_audio_transcript.delta', {
      response_id: 'resp-heard',
      delta: 'Your booking is ABC123.',
    });
    socket.server('response.done', { response: { id: 'resp-heard', status: 'completed' } });
    await settle();
    expect(JSON.stringify(socket.events)).toContain(proto.UNHEARD_RESULTS_HEARD_INSTRUCTION);
    session.updateLanguage('German');
    await settle();
    expect(JSON.stringify(session.sockets[2]!.events)).not.toContain('ABC123');
  });

  it('orders a late final transcript before the answer and truncates history to heard text', async () => {
    vi.useFakeTimers();
    try {
      const session = new TestSession(new RealtimeModel({ apiKey: 'test-key' }));
      sessions.push(session);
      await session._updateSession('help', ChatContext.empty(), ToolContext.empty());
      await vi.advanceTimersByTimeAsync(0);
      const socket = session.sockets[0]!;
      socket.server('input_audio_buffer.speech_started', { item_id: 'user-1' });
      await vi.advanceTimersByTimeAsync(500);
      socket.server('response.created', { response: { id: 'resp-1' } });
      socket.server('response.output_audio_transcript.delta', {
        response_id: 'resp-1',
        delta: 'The entrance is on Main Street.',
      });
      socket.server('response.done', { response: { id: 'resp-1', status: 'completed' } });
      await vi.advanceTimersByTimeAsync(500);
      socket.server('conversation.item.input_audio_transcription.completed', {
        item_id: 'user-1',
        transcript: ' where is it? ',
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(
        session.chatCtx.items.map(
          (item) => item.type === 'message' && [item.role, item.textContent],
        ),
      ).toEqual([
        ['user', 'where is it?'],
        ['assistant', 'The entrance is on Main Street.'],
      ]);
      await session.truncate({
        messageId: 'resp-1',
        audioEndMs: 500,
        audioTranscript: 'The entrance',
      });
      expect(session.chatCtx.items.at(-1)).toMatchObject({ content: ['The entrance'] });
    } finally {
      vi.useRealTimers();
    }
  });

  it('connects when AgentSession applies the agent configuration', async () => {
    const model = new TestModel({ apiKey: 'test-key' });
    const agentSession = new AgentSession({ llm: model });
    try {
      await agentSession.start({
        agent: new Agent({ instructions: 'You are a weather assistant.' }),
      });
      await settle();
      expect(model.lastSession?.sockets).toHaveLength(1);
      expect(model.lastSession?.sockets[0]?.handshake).toMatchObject({
        session: { instructions: 'You are a weather assistant.' },
      });
    } finally {
      await agentSession.close();
      await model.lastSession?.close();
    }
  });
});
