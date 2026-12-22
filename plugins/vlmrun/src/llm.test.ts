// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  APIError,
  APIStatusError,
  APITimeoutError,
  DEFAULT_API_CONNECT_OPTIONS,
  llm,
  log,
  stt,
  voice,
} from '@livekit/agents';
import type { VLMRunChatModels } from '@livekit/agents-plugin-openai';
import { AudioFrame, VideoBufferType, VideoFrame } from '@livekit/rtc-node';
import { EventEmitter } from 'node:events';
import { ReadableStream, type ReadableStreamDefaultController } from 'node:stream/web';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import WebSocket, { type ClientOptions, type RawData } from 'ws';
import { LLM } from './llm.js';
import type { ChatModels } from './models.js';

const PIXEL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const CREATED = {
  type: 'session.created',
  session_id: 's1',
  model: 'google/gemma4-e2b-it',
  max_frame_bytes: 2 * 1024 * 1024,
  audio: { sample_rate: 16_000, format: 'pcm16' },
};

type Event = Record<string, unknown>;
type FactoryItem = FakeWS | ((url: string, options: ClientOptions) => FakeWS);

class FakeWS extends EventEmitter {
  readyState: number = WebSocket.CONNECTING;
  readonly sent: Array<string | Buffer> = [];
  readonly openingEvents: Array<Event | string>;
  readonly autoOpen: boolean;
  closed = false;
  closeDelay = 0;
  openingClose?: { code: number; reason: string };
  onBinary?: (data: Buffer) => void;

  constructor(events: Array<Event | string> = [], autoOpen = true) {
    super();
    this.openingEvents = [...events];
    this.autoOpen = autoOpen;
  }

  send(data: RawData, callback?: (error?: Error) => void): void {
    if (this.readyState !== WebSocket.OPEN) {
      callback?.(new Error('socket is not open'));
      return;
    }
    const value = typeof data === 'string' ? data : Buffer.from(data as Buffer);
    this.sent.push(value);
    callback?.();
    if (typeof value === 'string') {
      const event = JSON.parse(value) as Event;
      if (event.type === 'session.create') {
        queueMicrotask(() => {
          for (const opening of this.openingEvents.splice(0)) {
            if (typeof opening === 'string') this.pushRaw(opening);
            else this.push(opening);
          }
          if (this.openingClose) this.pushClose(this.openingClose.code, this.openingClose.reason);
        });
      }
    } else {
      queueMicrotask(() => this.onBinary?.(value));
    }
  }

  push(event: Event): void {
    this.emit('message', Buffer.from(JSON.stringify(event)), false);
  }

  pushRaw(data: string): void {
    this.emit('message', Buffer.from(data), false);
  }

  pushClose(code: number, reason = ''): void {
    this.readyState = WebSocket.CLOSED;
    this.closed = true;
    this.emit('close', code, Buffer.from(reason));
  }

  pushError(event: Event, close?: number): void {
    this.push({ type: 'error', ...event });
    if (close !== undefined) this.pushClose(close, String(event.message ?? ''));
  }

  close(): void {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSING;
    if (this.closeDelay === Infinity) return;
    setTimeout(() => this.pushClose(1000), this.closeDelay);
  }

  terminate(): void {
    if (this.readyState !== WebSocket.CLOSED) this.pushClose(1006);
  }

  ping(): void {}
}

class FakeFactory {
  readonly calls: Array<{ url: string; options: ClientOptions }> = [];
  readonly sockets: FakeWS[] = [];

  constructor(readonly items: FactoryItem[]) {}

  create = (url: string, options: ClientOptions): WebSocket => {
    this.calls.push({ url, options });
    const item = this.items.shift();
    if (!item) throw new Error('no fake socket');
    const socket = typeof item === 'function' ? item(url, options) : item;
    this.sockets.push(socket);
    if (socket.autoOpen) {
      queueMicrotask(() => {
        if (socket.readyState !== WebSocket.CONNECTING) return;
        socket.readyState = WebSocket.OPEN;
        socket.emit('open');
      });
    }
    return socket as unknown as WebSocket;
  };
}

class FakeAudioInput extends voice.AudioInput {
  readonly #controller: ReadableStreamDefaultController<AudioFrame>;

  constructor() {
    super();
    let controller!: ReadableStreamDefaultController<AudioFrame>;
    this.multiStream.addInputStream(
      new ReadableStream<AudioFrame>({
        start(streamController) {
          controller = streamController;
        },
      }),
    );
    this.#controller = controller;
  }

  push(): void {
    this.#controller.enqueue(new AudioFrame(new Int16Array(160), 16_000, 1, 160));
  }
}

function answering(answers: string[] = ['a cup'], created: Event = CREATED): FakeWS {
  const socket = new FakeWS([created]);
  let frame = 0;
  socket.onBinary = () => {
    const text = answers.shift();
    if (text !== undefined) socket.push(reply(frame++, text));
  };
  return socket;
}

function redirect({
  edge = 'wss://edge.example/v1/ws',
  fallback = 'wss://gateway.vlm.run/v1/ws?edge=none',
}: { edge?: string; fallback?: string | false } = {}): FakeWS {
  return new FakeWS([
    {
      type: 'session.redirect',
      url: edge,
      client_secret: 'edge-secret',
      ...(fallback ? { fallback } : {}),
    },
  ]);
}

function upgrade(status: number, retryAfter?: number): FactoryItem {
  return () => {
    const socket = new FakeWS([], false);
    queueMicrotask(() =>
      socket.emit(
        'unexpected-response',
        {},
        {
          statusCode: status,
          headers: retryAfter === undefined ? {} : { 'retry-after': String(retryAfter) },
          resume() {},
        },
      ),
    );
    return socket;
  };
}

function modelFor(factory: FakeFactory, options: ConstructorParameters<typeof LLM>[0] = {}): LLM {
  const model = new LLM({ apiKey: 'vlm-test', webSocketFactory: factory.create, ...options });
  model.on('error', () => {});
  return model;
}

function frame(size = 4): VideoFrame {
  return new VideoFrame(Buffer.alloc(4 * size * size, 0x80), size, size, VideoBufferType.RGBA);
}

function context(...questions: string[]): llm.ChatContext {
  const chatCtx = new llm.ChatContext();
  chatCtx.addMessage({ role: 'system', content: 'Describe the camera.' });
  for (const question of questions) {
    chatCtx.addMessage({
      role: 'user',
      content: [question, llm.createImageContent({ image: frame() })],
    });
  }
  return chatCtx;
}

function contextWithImage(question: string, image: string | VideoFrame): llm.ChatContext {
  const chatCtx = new llm.ChatContext();
  chatCtx.addMessage({ role: 'system', content: 'Describe the camera.' });
  chatCtx.addMessage({ role: 'user', content: [question, llm.createImageContent({ image })] });
  return chatCtx;
}

async function ask(
  model: LLM,
  chatCtx: llm.ChatContext,
  options: Partial<typeof DEFAULT_API_CONNECT_OPTIONS> = {},
  toolCtx?: llm.ToolContextLike,
): Promise<{ chunks: string[]; error?: Error }> {
  const stream = model.chat({
    chatCtx,
    toolCtx,
    connOptions: {
      ...DEFAULT_API_CONNECT_OPTIONS,
      maxRetry: 0,
      retryIntervalMs: 0,
      timeoutMs: 100,
      ...options,
    },
  });
  const chunks: string[] = [];
  for await (const chunk of stream) if (chunk.delta?.content) chunks.push(chunk.delta.content);
  return { chunks, error: stream.error };
}

function controls(socket: FakeWS, type: string): Event[] {
  return socket.sent
    .filter((value): value is string => typeof value === 'string')
    .map((value) => JSON.parse(value) as Event)
    .filter((event) => event.type === type);
}

function frames(socket: FakeWS): Buffer[] {
  return socket.sent.filter((value): value is Buffer => Buffer.isBuffer(value));
}

function reply(frameId: number, text: string): Event {
  return {
    type: 'realtime.delta.v1alpha',
    frame_id: frameId,
    content: { object: 'img.transcribe.text', text },
  };
}

function bearer(call: FakeFactory['calls'][number]): string | undefined {
  return (call.options.headers as Record<string, string> | undefined)?.Authorization;
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 1_000; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error('condition not reached');
}

beforeEach(() => {
  vi.stubEnv('VLMRUN_API_KEY', 'vlm-test');
  vi.stubEnv('VLMRUN_GATEWAY_BASE_URL', '');
  vi.stubEnv('VLMRUN_GATEWAY_URL', '');
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('VLM Run realtime LLM authoritative parity', () => {
  it('test_chat_models_are_the_openai_plugin_list', () => {
    expectTypeOf<ChatModels>().toEqualTypeOf<VLMRunChatModels>();
  });

  it('test_llm_sends_the_turn_s_frame_with_the_prompt_and_returns_one_chunk', async () => {
    const socket = answering();
    const factory = new FakeFactory([socket]);
    const model = modelFor(factory);
    try {
      const result = await ask(model, context('what is this?'));
      expect(socket.sent).not.toEqual([]);
      expect(result.error).toBeUndefined();
      expect(result.chunks).toEqual(['a cup']);
      expect(factory.calls[0]?.url).toBe('wss://gateway.vlm.run/v1/ws');
      expect(bearer(factory.calls[0]!)).toBe('Bearer vlm-test');
      expect(controls(socket, 'session.create')).toEqual([
        {
          type: 'session.create',
          version: 'v1alpha',
          model: 'google/gemma4-e2b-it:realtime',
          prompt: 'Describe the camera.\nUser: what is this?',
        },
      ]);
      expect(frames(socket)).toHaveLength(1);
      expect(frames(socket)[0]?.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    } finally {
      await model.aclose();
    }
  });

  it('test_llm_reuses_its_socket_and_changes_the_prompt_with_session_update', async () => {
    const socket = answering(['a cup', 'red', 'still red']);
    const factory = new FakeFactory([socket]);
    const model = modelFor(factory);
    try {
      await ask(model, context('what is this?'));
      const second = context('what is this?');
      second.addMessage({ role: 'assistant', content: 'a cup' });
      second.addMessage({
        role: 'user',
        content: ['what color?', llm.createImageContent({ image: PIXEL })],
      });
      expect((await ask(model, second)).chunks).toEqual(['red']);
      second.addMessage({ role: 'assistant', content: 'red' });
      second.addMessage({ role: 'user', content: [llm.createImageContent({ image: PIXEL })] });
      expect((await ask(model, second)).chunks).toEqual(['still red']);
      expect(factory.calls).toHaveLength(1);
      expect(controls(socket, 'session.update').map((event) => event.prompt)).toEqual([
        'Describe the camera.\nUser: what color?',
        'Describe the camera.',
      ]);
    } finally {
      await model.aclose();
    }
  });

  it.each(['idle', 'expired'])(
    'test_llm_reopens_after_the_gateway_ends_the_session[%s]',
    async (reason) => {
      const first = answering();
      const second = answering(['a mug']);
      const factory = new FakeFactory([first, second]);
      const model = modelFor(factory);
      try {
        await ask(model, context('what is this?'));
        first.pushClose(1000, reason);
        expect((await ask(model, context('and now?'))).chunks).toEqual(['a mug']);
        expect(factory.calls).toHaveLength(2);
      } finally {
        await model.aclose();
      }
    },
  );

  it('test_llm_session_ended_before_the_reply_is_retried_on_a_new_session', async () => {
    const first = answering([]);
    first.onBinary = () => first.pushClose(1000, 'expired');
    const factory = new FakeFactory([first, answering()]);
    const model = modelFor(factory);
    const errors: Array<{ error: Error; recoverable: boolean }> = [];
    model.on('error', (event) => errors.push(event));
    try {
      const result = await ask(model, context('what is this?'), { maxRetry: 1 });
      expect(errors).not.toEqual([]);
      expect(result.error).toBeUndefined();
      expect(factory.calls).toHaveLength(2);
      expect(frames(factory.sockets[1]!)).toHaveLength(1);
      expect(result.chunks).toEqual(['a cup']);
    } finally {
      await model.aclose();
    }
  });

  it('test_llm_without_any_image_ends_the_turn_with_no_reply_and_one_warning', async () => {
    const warn = vi.spyOn(log(), 'warn');
    const factory = new FakeFactory([]);
    const model = modelFor(factory);
    const chatCtx = new llm.ChatContext();
    chatCtx.addMessage({ role: 'system', content: 'Greet the user.' });
    try {
      expect((await ask(model, chatCtx, { maxRetry: 3 })).chunks).toEqual([]);
      for (const question of ['what is this?', 'hello?', 'are you there?']) {
        chatCtx.addMessage({ role: 'user', content: question });
        expect((await ask(model, chatCtx, { maxRetry: 3 })).error).toBeUndefined();
      }
      expect(factory.calls).toHaveLength(0);
      expect(
        warn.mock.calls.filter((call) =>
          String(call.at(-1)).includes('until the conversation has an image'),
        ),
      ).toHaveLength(1);
    } finally {
      await model.aclose();
    }
  });

  it.each([
    { answered: true, role: 'user' as const, text: 'what color?', prompt: 'User: what color?' },
    { answered: false, role: 'user' as const, text: 'what color?', prompt: 'User: what color?' },
    { answered: true, role: 'system' as const, text: 'Greet the user.', prompt: 'Greet the user.' },
  ])(
    'test_llm_reply_without_a_new_image_reads_the_conversation_s_latest[$role-$answered]',
    async ({ answered, role, text, prompt }) => {
      const old = await sharp({ create: { width: 1, height: 1, channels: 3, background: 'red' } })
        .jpeg()
        .toBuffer();
      const latest = await sharp({
        create: { width: 2, height: 2, channels: 3, background: 'blue' },
      })
        .jpeg()
        .toBuffer();
      const socket = answering();
      const model = modelFor(new FakeFactory([socket]));
      const chatCtx = contextWithImage(
        'what is this?',
        `data:image/jpeg;base64,${old.toString('base64')}`,
      );
      chatCtx.addMessage({ role: 'assistant', content: 'a cup' });
      chatCtx.addMessage({
        role: 'user',
        content: [
          'and this?',
          llm.createImageContent({ image: `data:image/jpeg;base64,${latest.toString('base64')}` }),
        ],
      });
      if (answered) chatCtx.addMessage({ role: 'assistant', content: 'a mug' });
      chatCtx.addMessage({ role, content: text });
      try {
        expect((await ask(model, chatCtx)).chunks).toEqual(['a cup']);
        expect(frames(socket)).toEqual([latest]);
        expect(controls(socket, 'session.create')[0]?.prompt).toBe(
          `Describe the camera.\n${prompt}`,
        );
      } finally {
        await model.aclose();
      }
    },
  );

  it('test_llm_takes_the_1_9_params_with_a_warning', async () => {
    const warn = vi.spyOn(log(), 'warn');
    const socket = answering();
    const model = modelFor(new FakeFactory([socket]), {
      maxCompletionTokens: 64,
      client: {},
      temperature: 0.2,
      topP: 0.9,
      parallelToolCalls: true,
      toolChoice: 'auto',
      extraBody: { method: 'x' },
      maxRetries: 2,
    });
    try {
      expect((await ask(model, context('what is this?'))).chunks).toEqual(['a cup']);
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          options: expect.arrayContaining([
            'maxCompletionTokens',
            'client',
            'temperature',
            'topP',
            'parallelToolCalls',
            'toolChoice',
            'extraBody',
            'maxRetries',
          ]),
        }),
        expect.any(String),
      );
      expect(controls(socket, 'session.create')[0]).toMatchObject({ max_tokens: 64 });
      expect(controls(socket, 'session.create')[0]).not.toHaveProperty('temperature');
    } finally {
      await model.aclose();
    }
  });

  it('test_llm_warns_only_for_1_9_arguments', () => {
    const warn = vi.spyOn(log(), 'warn');
    new LLM({ apiKey: 'vlm-test', maxTokens: 64 });
    expect(warn).not.toHaveBeenCalled();
    new LLM({ apiKey: 'vlm-test', model: 'qwen/qwen3.8-27b' });
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0]?.at(-1))).toContain('chat completions model');
  });

  it('test_llm_sends_a_data_url_image_as_jpeg', async () => {
    const jpeg = await sharp({ create: { width: 1, height: 1, channels: 3, background: 'red' } })
      .jpeg()
      .toBuffer();
    const wrapped = `data:image/png;base64,${PIXEL.split(',')[1]!
      .match(/.{1,20}/g)!
      .join('\n')}`;
    const socket = answering(['a', 'b', 'c']);
    const model = modelFor(new FakeFactory([socket]));
    try {
      await ask(model, contextWithImage('one', PIXEL));
      await ask(
        model,
        contextWithImage('two', `data:image/jpeg;base64,${jpeg.toString('base64')}`),
      );
      await ask(model, contextWithImage('three', wrapped));
      const [pngFrame, jpegFrame, wrappedFrame] = frames(socket);
      expect(pngFrame?.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
      expect(jpegFrame).toEqual(jpeg);
      expect(wrappedFrame).toEqual(pngFrame);
    } finally {
      await model.aclose();
    }
  });

  it('test_llm_tools_are_ignored_with_one_warning', async () => {
    const warn = vi.spyOn(log(), 'warn');
    const socket = answering(['a cup', 'a cup']);
    const model = modelFor(new FakeFactory([socket]));
    const tool = llm.tool({ description: 'Look something up', execute: async () => '' });
    try {
      for (let i = 0; i < 2; i++) {
        expect((await ask(model, context('what is this?'), {}, { lookup: tool })).chunks).toEqual([
          'a cup',
        ]);
      }
      expect(
        warn.mock.calls.filter((call) => String(call.at(-1)).includes('do not take tools')),
      ).toHaveLength(1);
    } finally {
      await model.aclose();
    }
  });

  it.each([
    {
      id: 'auth-error',
      item: () => {
        const ws = new FakeWS([
          { type: 'error', error_type: 'authentication_error', message: 'needs a key' },
        ]);
        ws.openingClose = { code: 1008, reason: 'needs a key' };
        return ws;
      },
      status: undefined,
    },
    {
      id: 'daily-cap-1008',
      item: () => {
        const ws = new FakeWS([
          {
            type: 'error',
            error_type: 'rate_limit_error',
            message: 'daily sessions spent',
            retry_after: 36_000,
          },
        ]);
        ws.openingClose = { code: 1008, reason: 'daily sessions spent' };
        return ws;
      },
      status: undefined,
    },
    { id: 'upgrade-401', item: upgrade(401), status: 401 },
    { id: 'bad-gateway-url-404', item: upgrade(404), status: 404 },
  ])('test_llm_refusal_at_open_is_not_retried[$id]', async ({ item, status }) => {
    const factory = new FakeFactory([item as FactoryItem]);
    const model = modelFor(factory);
    const result = await ask(model, context('what is this?'), { maxRetry: 3 });
    expect(result.error).toBeInstanceOf(APIError);
    expect((result.error as APIError).retryable).toBe(false);
    if (status !== undefined) expect((result.error as APIStatusError).statusCode).toBe(status);
    expect(factory.calls).toHaveLength(1);
    await model.aclose();
  });

  it.each([undefined, 6])(
    'test_llm_try_later_waits_out_the_gateway_s_retry_after[%s]',
    async (retryAfter) => {
      const full = new FakeWS([
        {
          type: 'error',
          error_type: 'rate_limit_error',
          message: 'busy',
          ...(retryAfter ? { retry_after: retryAfter } : {}),
        },
      ]);
      full.openingClose = { code: 1013, reason: 'busy' };
      const factory = new FakeFactory([full, answering()]);
      const model = modelFor(factory);
      const started = Date.now();
      try {
        expect(
          (await ask(model, context('what is this?'), { maxRetry: 1, timeoutMs: 10_000 })).chunks,
        ).toEqual(['a cup']);
        expect(Date.now() - started).toBeGreaterThanOrEqual(retryAfter ? 6_000 : 0);
      } finally {
        await model.aclose();
      }
    },
    10_000,
  );

  it('test_llm_retry_after_longer_than_the_timeout_stops_the_retries', async () => {
    const full = new FakeWS([
      { type: 'error', error_type: 'rate_limit_error', message: 'busy', retry_after: 60 },
    ]);
    full.openingClose = { code: 1013, reason: 'busy' };
    const factory = new FakeFactory([full, answering()]);
    const model = modelFor(factory);
    try {
      const result = await ask(model, context('what is this?'), {
        maxRetry: 3,
        timeoutMs: 10_000,
      });
      expect(result.error?.message).toContain('asked to wait');
      expect((result.error as APIError).retryable).toBe(false);
      expect(factory.calls).toHaveLength(1);
    } finally {
      await model.aclose();
    }
  });

  it('test_llm_session_error_without_a_frame_keeps_the_session_reading', async () => {
    const socket = answering();
    socket.openingEvents.push({ type: 'error', message: 'transient session warning' });
    const model = modelFor(new FakeFactory([socket]));
    try {
      expect((await ask(model, context('what is this?'))).chunks).toEqual(['a cup']);
      expect(socket.readyState).toBe(WebSocket.OPEN);
    } finally {
      await model.aclose();
    }
  });

  it.each([
    [{ type: 'frame.dropped', frame: 1, reason: 'rate' }, 'frame dropped: rate'],
    [{ type: 'error', frame: 1, message: 'model failed' }, 'model failed'],
  ] as const)('test_llm_frame_errors_fail_the_reply[%s]', async (event, match) => {
    const socket = answering([]);
    socket.onBinary = () => socket.push(event);
    const model = modelFor(new FakeFactory([socket]));
    try {
      const result = await ask(model, context('what is this?'));
      expect(result.error?.message).toContain(match);
      expect(socket.readyState).toBe(WebSocket.OPEN);
    } finally {
      await model.aclose();
    }
  });

  it('test_llm_refused_close_mid_reply_is_not_retried', async () => {
    const socket = answering([]);
    socket.onBinary = () => socket.pushClose(1000, 'spent');
    const factory = new FakeFactory([socket, answering()]);
    const model = modelFor(factory);
    const result = await ask(model, context('what is this?'), { maxRetry: 3 });
    expect(result.error?.message).toContain('spent');
    expect((result.error as APIError).retryable).toBe(false);
    expect(factory.calls).toHaveLength(1);
    await model.aclose();
  });

  it('test_llm_reply_times_out_and_the_next_turn_waits_for_the_read_slot', async () => {
    const socket = answering([]);
    const model = modelFor(new FakeFactory([socket]));
    try {
      const first = await ask(model, context('what is this?'), { timeoutMs: 20 });
      expect(first.error).toBeInstanceOf(APITimeoutError);
      const second = ask(model, context('and now?'), { timeoutMs: 100 });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(frames(socket)).toHaveLength(1);
      socket.push(reply(0, 'late'));
      await until(() => frames(socket).length === 2);
      socket.push(reply(1, 'now'));
      expect((await second).chunks).toEqual(['now']);
    } finally {
      await model.aclose();
    }
  });

  it('test_llm_frames_only_model_keeps_its_first_prompt_and_warns_once', async () => {
    const warn = vi.spyOn(log(), 'warn');
    const socket = answering(['a', 'b', 'c'], { ...CREATED, audio: null });
    const model = modelFor(new FakeFactory([socket]), { model: 'geopavlakos/hamer' });
    try {
      for (const question of ['one', 'two', 'three']) await ask(model, context(question));
      expect(controls(socket, 'session.update')).toEqual([]);
      expect(
        warn.mock.calls.filter((call) => String(call.at(-1)).includes('prompt only when')),
      ).toHaveLength(1);
    } finally {
      await model.aclose();
    }
  });

  it.each([
    [
      { VLMRUN_GATEWAY_BASE_URL: 'https://gw.example.com/' },
      undefined,
      'wss://gw.example.com/v1/ws',
    ],
    [
      { VLMRUN_GATEWAY_URL: 'https://sdk.example.com/v1' },
      undefined,
      'wss://sdk.example.com/v1/ws',
    ],
    [{}, 'http://localhost:8080/openai', 'ws://localhost:8080/v1/ws'],
  ] as const)('test_llm_gateway_url[%s]', async (env, baseURL, expected) => {
    vi.stubEnv('VLMRUN_GATEWAY_BASE_URL', '');
    vi.stubEnv('VLMRUN_GATEWAY_URL', '');
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const factory = new FakeFactory([answering()]);
    const model = modelFor(factory, { baseURL });
    try {
      await ask(model, context('what is this?'));
      expect(factory.calls[0]?.url).toBe(expected);
    } finally {
      await model.aclose();
    }
  });

  it('test_llm_missing_api_key_raises', () => {
    vi.stubEnv('VLMRUN_API_KEY', '');
    expect(() => new LLM()).toThrow('VLMRUN_API_KEY');
  });

  it('test_llm_redirect_opens_the_edge_with_its_secret', async () => {
    const first = redirect();
    const edge = answering();
    const factory = new FakeFactory([first, edge]);
    const model = modelFor(factory);
    try {
      expect((await ask(model, context('what is this?'))).chunks).toEqual(['a cup']);
      expect(factory.calls.map((call) => [call.url, bearer(call)])).toEqual([
        ['wss://gateway.vlm.run/v1/ws', 'Bearer vlm-test'],
        ['wss://edge.example/v1/ws', 'Bearer edge-secret'],
      ]);
      expect(controls(edge, 'session.create')).toEqual(controls(first, 'session.create'));
    } finally {
      await model.aclose();
    }
  });

  it.each([true, false])(
    'test_llm_failed_edge_is_retried_on_the_fallback_with_the_api_key[%s]',
    async (closes) => {
      const edge = new FakeWS(closes ? [] : [], closes);
      if (closes) edge.openingClose = { code: 1013, reason: '' };
      const items: FactoryItem[] = [redirect(), edge, answering()];
      const factory = new FakeFactory(items);
      const model = modelFor(factory);
      try {
        const pending = ask(model, context('what is this?'), { maxRetry: 1, timeoutMs: 30 });
        expect((await pending).chunks).toEqual(['a cup']);
        expect(factory.calls[2]).toBeDefined();
        expect([factory.calls[2]!.url, bearer(factory.calls[2]!)]).toEqual([
          'wss://gateway.vlm.run/v1/ws?edge=none',
          'Bearer vlm-test',
        ]);
      } finally {
        await model.aclose();
      }
    },
  );

  it.each([true, false])(
    'test_llm_upgrade_499_is_retried_not_taken_as_a_cancel[%s]',
    async (onEdge) => {
      const items: FactoryItem[] = onEdge
        ? [redirect(), upgrade(499), answering()]
        : [upgrade(499), answering()];
      const factory = new FakeFactory(items);
      const model = modelFor(factory);
      try {
        expect((await ask(model, context('what is this?'), { maxRetry: 1 })).chunks).toEqual([
          'a cup',
        ]);
        if (onEdge) expect(factory.calls[2]?.url).toContain('edge=none');
      } finally {
        await model.aclose();
      }
    },
  );

  it('test_llm_fallback_named_by_an_edge_is_not_given_the_api_key', async () => {
    const edge = redirect({
      edge: 'wss://edge2.example/v1/ws',
      fallback: 'wss://elsewhere.example/v1/ws',
    });
    const edge2 = new FakeWS([]);
    edge2.openingClose = { code: 1013, reason: '' };
    const factory = new FakeFactory([redirect(), edge, edge2, answering()]);
    const model = modelFor(factory);
    try {
      expect((await ask(model, context('what is this?'), { maxRetry: 1 })).chunks).toEqual([
        'a cup',
      ]);
      expect([factory.calls[3]!.url, bearer(factory.calls[3]!)]).toEqual([
        'wss://gateway.vlm.run/v1/ws?edge=none',
        'Bearer vlm-test',
      ]);
    } finally {
      await model.aclose();
    }
  });

  it.each([
    [
      'close-1013',
      () => {
        const ws = new FakeWS([{ type: 'error', message: 'busy', retry_after: 60 }]);
        ws.openingClose = { code: 1013, reason: '' };
        return ws;
      },
      true,
    ],
    ['upgrade-503', upgrade(503, 60), true],
    ['upgrade-499', upgrade(499, 60), true],
    [
      'no-fallback',
      () => {
        const ws = new FakeWS([{ type: 'error', message: 'busy', retry_after: 60 }]);
        ws.openingClose = { code: 1013, reason: '' };
        return ws;
      },
      false,
    ],
  ] as const)(
    'test_llm_edge_s_retry_after_does_not_hold_back_the_retry[%s]',
    async (_id, edgeItem, hasFallback) => {
      const factory = new FakeFactory([
        redirect({ fallback: hasFallback ? 'wss://gateway.vlm.run/v1/ws?edge=none' : false }),
        edgeItem as FactoryItem,
        answering(),
      ]);
      const model = modelFor(factory);
      try {
        expect(
          (await ask(model, context('what is this?'), { maxRetry: 1, timeoutMs: 100 })).chunks,
        ).toEqual(['a cup']);
        expect(factory.calls[2]?.url).toBe(
          hasFallback ? 'wss://gateway.vlm.run/v1/ws?edge=none' : 'wss://gateway.vlm.run/v1/ws',
        );
      } finally {
        await model.aclose();
      }
    },
  );

  it('test_llm_fallback_s_own_retry_after_is_still_honored', async () => {
    const edge = new FakeWS([{ type: 'error', message: 'edge busy', retry_after: 60 }]);
    edge.openingClose = { code: 1013, reason: '' };
    const fallback = new FakeWS([{ type: 'error', message: 'busy', retry_after: 6 }]);
    fallback.openingClose = { code: 1013, reason: '' };
    const factory = new FakeFactory([redirect(), edge, fallback, answering()]);
    const model = modelFor(factory);
    const started = Date.now();
    try {
      expect(
        (await ask(model, context('what is this?'), { maxRetry: 2, timeoutMs: 10_000 })).chunks,
      ).toEqual(['a cup']);
      expect(Date.now() - started).toBeGreaterThanOrEqual(6_000);
      expect(factory.calls[3]?.url).toBe('wss://gateway.vlm.run/v1/ws');
    } finally {
      await model.aclose();
    }
  }, 10_000);

  it.each([
    [429, false],
    [502, false],
    [503, false],
    [401, true],
  ])(
    'test_llm_failed_upgrade_keeps_the_key_out_of_logs_and_errors[%i-%s]',
    async (status, onEdge) => {
      const secret = 'vlm-SENTINEL-key-0000';
      const warn = vi.spyOn(log(), 'warn');
      const factory = new FakeFactory(
        onEdge
          ? [redirect(), upgrade(status), upgrade(status)]
          : [upgrade(status), upgrade(status)],
      );
      const model = new LLM({ apiKey: secret, webSocketFactory: factory.create });
      const errors: Array<{ error: Error; recoverable: boolean }> = [];
      model.on('error', (event) => errors.push(event));
      const result = await ask(model, context('what is this?'), { maxRetry: 1 });
      const shown = JSON.stringify(
        [warn.mock.calls, errors, result.error],
        Object.getOwnPropertyNames(result.error ?? {}),
      );
      expect(shown).not.toContain(secret);
      expect(shown).not.toContain('edge-secret');
      expect(errors.map((event) => event.recoverable)).toEqual([true, false]);
      expect(errors[0]?.error).toBeInstanceOf(APIStatusError);
      expect((errors[0]?.error as APIStatusError).statusCode).toBe(status);
      await model.aclose();
    },
  );

  it('test_llm_waits_in_the_gateway_s_queue_for_its_session', async () => {
    const socket = answering();
    socket.openingEvents.unshift({ type: 'session.queued', position: 2 });
    const factory = new FakeFactory([socket]);
    const model = modelFor(factory);
    try {
      expect((await ask(model, context('what is this?'))).chunks).toEqual(['a cup']);
      expect(factory.calls).toHaveLength(1);
    } finally {
      await model.aclose();
    }
  });

  it('test_llm_redirected_too_often_gives_up_for_this_attempt', async () => {
    const factory = new FakeFactory(
      Array.from({ length: 4 }, (_, i) => redirect({ edge: `wss://edge${i}.example/v1/ws` })),
    );
    const model = modelFor(factory);
    const result = await ask(model, context('what is this?'));
    expect(result.error?.message).toContain('redirected the realtime session too often');
    expect(factory.calls).toHaveLength(4);
    await model.aclose();
  });

  it('test_llm_handshake_that_hangs_times_out_after_conn_options_timeout', async () => {
    const hanging = new FakeWS([], false);
    const model = modelFor(new FakeFactory([hanging]));
    const started = Date.now();
    const result = await ask(model, context('what is this?'), { timeoutMs: 20 });
    expect(result.error).toBeInstanceOf(APITimeoutError);
    expect(Date.now() - started).toBeGreaterThanOrEqual(20);
    expect(hanging.closed).toBe(true);
    await model.aclose();
  });

  it.each(['queued', 'silent', 'edge', 'retry-after', 'slow-close'])(
    'test_llm_timeout_bounds_the_whole_open[%s]',
    async (opening) => {
      const last =
        opening === 'edge'
          ? redirect()
          : new FakeWS(opening === 'queued' ? [{ type: 'session.queued', position: 2 }] : []);
      if (opening === 'slow-close') last.closeDelay = Infinity;
      const items: FactoryItem[] =
        opening === 'edge' ? [last, new FakeWS([], false), answering()] : [last, answering()];
      const factory = new FakeFactory(items);
      const model = modelFor(factory);
      if (opening === 'retry-after') {
        const busy = last;
        busy.openingEvents.splice(0, busy.openingEvents.length, {
          type: 'error',
          message: 'busy',
          retry_after: 0.01,
        });
        busy.openingClose = { code: 1013, reason: '' };
      }
      try {
        const result = await ask(model, context('what is this?'), { timeoutMs: 20 });
        expect(result.error).toBeInstanceOf(APIError);
        await until(() => last.closed);
        expect((await ask(model, context('and now?'), { timeoutMs: 100 })).chunks).toEqual([
          'a cup',
        ]);
      } finally {
        await model.aclose();
      }
    },
  );

  it.each(['redirect', 'refusal'])(
    'test_llm_slow_close_does_not_delay_the_open_or_outlive_aclose[%s]',
    async (opening) => {
      const first =
        opening === 'redirect' ? redirect() : new FakeWS([{ type: 'error', message: 'no' }]);
      first.closeDelay = Infinity;
      if (opening === 'refusal') first.openingClose = { code: 1008, reason: 'no' };
      const factory = new FakeFactory([first, answering()]);
      const model = modelFor(factory);
      const started = Date.now();
      const result = await ask(model, context('what is this?'));
      if (opening === 'redirect') expect(result.chunks).toEqual(['a cup']);
      else expect(result.error?.message).toContain('refused');
      await model.aclose();
      expect(Date.now() - started).toBeLessThan(1_500);
      expect(first.closed).toBe(true);
    },
  );

  it.each(
    ['queue', 'read slot'].flatMap((waitingFor) =>
      [null, 0, 1, 2, 3, 4, 5].map((steps) => ({ waitingFor, steps })),
    ),
  )(
    'test_llm_cancel_of_a_waiting_turn_frees_the_lock[$waitingFor-$steps]',
    async ({ waitingFor, steps }) => {
      const first =
        waitingFor === 'queue'
          ? new FakeWS([{ type: 'session.queued', position: 2 }])
          : answering([]);
      const factory = new FakeFactory([first, answering()]);
      const model = modelFor(factory);
      try {
        if (waitingFor === 'read slot')
          await ask(model, context('what is this?'), { timeoutMs: 20 });
        const stream = model.chat({
          chatCtx: context('and now?'),
          connOptions: { ...DEFAULT_API_CONNECT_OPTIONS, timeoutMs: 100 },
        });
        await new Promise((resolve) => setTimeout(resolve, 10));
        if (steps !== null) {
          if (waitingFor === 'queue') first.push({ type: 'session.queued', position: 1 });
          else first.push(reply(0, 'late'));
          for (let i = 0; i < steps; i++) await Promise.resolve();
        }
        stream.close();
        await stream.collect();
        if (waitingFor === 'queue') {
          expect((await ask(model, context('and then?'))).chunks).toEqual(['a cup']);
        } else {
          if (steps === null) first.push(reply(0, 'late'));
          if (frames(first).length === 2) first.push(reply(1, 'cancelled'));
          first.onBinary = () => first.push(reply(frames(first).length - 1, 'a cup'));
          expect((await ask(model, context('and then?'))).chunks).toEqual(['a cup']);
        }
      } finally {
        await model.aclose();
      }
    },
  );

  it('test_llm_error_without_a_close_is_reported_when_the_open_times_out', async () => {
    const socket = new FakeWS([{ type: 'error', error_type: 'rate_limit_error', message: 'busy' }]);
    const model = modelFor(new FakeFactory([socket]));
    const result = await ask(model, context('what is this?'), { timeoutMs: 20 });
    expect(result.error?.message).toContain('busy');
    await model.aclose();
  });

  it.each([false, true])(
    'test_llm_aclose_during_a_turn_opens_no_new_session[%s]',
    async (readerStarted) => {
      const first = answering([]);
      const factory = new FakeFactory([first, answering()]);
      const model = modelFor(factory);
      const pending = ask(model, context('what is this?'), { maxRetry: 1, timeoutMs: 500 });
      await until(() => frames(first).length > 0);
      if (readerStarted) await new Promise((resolve) => setImmediate(resolve));
      await model.aclose();
      expect((await pending).error?.message).toContain('vlmrun.LLM is closed');
      expect(factory.calls).toHaveLength(1);
    },
  );

  it('test_llm_failed_send_leaves_no_unretrieved_error', async () => {
    const socket = answering([]);
    socket.send = ((data: RawData, callback?: (error?: Error) => void) => {
      if (typeof data === 'string') FakeWS.prototype.send.call(socket, data, callback);
      else callback?.(new Error('closing transport'));
    }) as FakeWS['send'];
    const model = modelFor(new FakeFactory([socket]));
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const result = await ask(model, context('what is this?'));
      expect(result.error?.message).toContain('failed to send');
      socket.pushClose(1006);
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
      await model.aclose();
    }
  });

  it('test_llm_session_that_ends_while_a_turn_keeps_to_max_fps_is_reopened', async () => {
    const first = answering(['a cup'], { ...CREATED, max_fps: 50 });
    const factory = new FakeFactory([first, answering(['a mug'])]);
    const model = modelFor(factory);
    try {
      await ask(model, context('what is this?'));
      const second = ask(model, context('and now?'), { maxRetry: 1, timeoutMs: 100 });
      first.pushClose(1000, 'idle');
      expect((await second).chunks).toEqual(['a mug']);
      expect(frames(first)).toHaveLength(1);
    } finally {
      await model.aclose();
    }
  });

  it.each([
    ['data:image/png;base64,not-base64!', 'could not read the image'],
    [`data:image/png;base64,${Buffer.from('not an image').toString('base64')}`, 'could not'],
    ['data:image/jpeg;base64,', 'could not read the image'],
    [
      `data:image/jpeg;base64,${Buffer.from('not an image').toString('base64')}`,
      'could not read the image',
    ],
    [
      `data:image/jpeg;base64,${Buffer.from('truncated jpeg').toString('base64')}`,
      'could not read the image',
    ],
    ['https://example.com/a.jpg', 'cannot fetch a URL'],
  ])('test_llm_unusable_image_fails_without_a_retry[%s]', async (image, match) => {
    const factory = new FakeFactory([]);
    const model = modelFor(factory);
    const result = await ask(model, contextWithImage('what is this?', image), { maxRetry: 3 });
    expect(result.error?.message).toContain(match);
    expect((result.error as APIError).retryable).toBe(false);
    expect(factory.calls).toHaveLength(0);
    await model.aclose();
  });

  it('test_llm_malformed_gateway_message_is_an_api_error', async () => {
    const model = modelFor(
      new FakeFactory([new FakeWS([{ type: 'session.redirect', fallback: 'wss://x' }])]),
    );
    const result = await ask(model, context('what is this?'));
    expect(result.error).toBeInstanceOf(APIError);
    expect(result.error?.message).toContain('session failed');
    await model.aclose();
  });

  it('test_llm_session_opened_after_aclose_is_closed', async () => {
    let release!: () => void;
    const socket = new FakeWS([CREATED], false);
    const factory = new FakeFactory([
      () => {
        socket.readyState = WebSocket.CONNECTING;
        release = () => {
          socket.readyState = WebSocket.OPEN;
          socket.emit('open');
        };
        return socket;
      },
    ]);
    const model = modelFor(factory);
    const pending = ask(model, context('what is this?'), { maxRetry: 1, timeoutMs: 500 });
    await until(() => factory.calls.length === 1);
    await model.aclose();
    release();
    expect((await pending).error?.message).toContain('vlmrun.LLM is closed');
    await until(() => socket.closed);
    expect(factory.calls).toHaveLength(1);
  });

  it('test_llm_in_an_agent_session_reads_the_stt_transcript_with_the_frame', async () => {
    const socket = answering(['A red cup.']);
    const model = modelFor(new FakeFactory([socket]));
    const fakeStt = new stt.testing.FakeSTT({
      fakeUserSpeeches: [
        { startTime: 0, endTime: 10, transcript: 'what am I holding?', sttDelay: 1 },
      ],
    });
    class Vision extends voice.Agent {
      override async onUserTurnCompleted(
        _turnCtx: llm.ChatContext,
        newMessage: llm.ChatMessage,
      ): Promise<void> {
        newMessage.content.push(llm.createImageContent({ image: frame() }));
      }
    }
    const agent = new Vision({ instructions: 'Answer about the camera.', llm: model });
    const session = new voice.AgentSession({
      llm: model,
      stt: fakeStt,
      turnHandling: {
        turnDetection: 'manual',
        preemptiveGeneration: { enabled: false },
      },
    });
    const audioInput = new FakeAudioInput();
    session.input.audio = audioInput;
    session.output.setAudioEnabled(false);
    session.output.setTranscriptionEnabled(false);
    try {
      await session.start({ agent });
      audioInput.push();
      await fakeStt.fakeUserSpeechesDone;
      session.commitUserTurn();
      await until(() => controls(socket, 'session.create').length === 1);
      expect(controls(socket, 'session.create')[0]?.prompt).toBe(
        'Answer about the camera.\nUser: what am I holding?',
      );
      expect(frames(socket)).toHaveLength(1);
      expect(
        agent.chatCtx.items.some(
          (item) =>
            item.type === 'message' &&
            item.role === 'assistant' &&
            item.textContent === 'A red cup.',
        ),
      ).toBe(true);
    } finally {
      await session.close();
    }
  });

  it.each([
    [undefined, undefined],
    ['https://example.com/a.jpg', 'cannot fetch a URL'],
    ['data:image/png;base64,not-base64!', 'could not read the image'],
    [
      `data:image/jpeg;base64,${Buffer.from('not an image').toString('base64')}`,
      'could not read the image',
    ],
    [frame(), 'larger than VLM Run accepts'],
  ])('test_llm_agent_session_outlives_turns_without_a_usable_image[%s]', async (image, error) => {
    const socket = answering([], { ...CREATED, max_frame_bytes: 1 });
    const factory = new FakeFactory([socket]);
    const model = modelFor(factory);
    const fakeStt = new stt.testing.FakeSTT({
      fakeUserSpeeches: [{ startTime: 0, endTime: 10, transcript: 'question 0', sttDelay: 1 }],
    });
    const errors: Error[] = [];
    model.on('error', (event) => errors.push(event.error));
    class Camera extends voice.Agent {
      override async onUserTurnCompleted(
        _turnCtx: llm.ChatContext,
        newMessage: llm.ChatMessage,
      ): Promise<void> {
        if (image && newMessage.textContent === 'question 0') {
          newMessage.content.push(llm.createImageContent({ image }));
        }
      }
    }
    const agent = new Camera({ instructions: 'Answer about the camera.', llm: model });
    const session = new voice.AgentSession({
      llm: model,
      stt: fakeStt,
      turnHandling: {
        turnDetection: 'manual',
        preemptiveGeneration: { enabled: false },
      },
    });
    const audioInput = new FakeAudioInput();
    session.input.audio = audioInput;
    session.output.setAudioEnabled(false);
    session.output.setTranscriptionEnabled(false);
    const closed = vi.fn();
    session.on(voice.AgentSessionEventTypes.Close, closed);
    try {
      await session.start({ agent });
      audioInput.push();
      await fakeStt.fakeUserSpeechesDone;
      session.commitUserTurn();
      await until(
        () =>
          agent.chatCtx.items.some(
            (item) =>
              item.type === 'message' && item.role === 'user' && item.textContent === 'question 0',
          ) && session.agentState === 'listening',
      );
      for (let i = 0; i < 5; i++) {
        await session
          .generateReply({ instructions: 'Ask if the user is still there.' })
          .waitForPlayout();
      }
      expect(closed).not.toHaveBeenCalled();
      if (error) {
        expect(errors).toHaveLength(1);
        expect(errors[0]?.message).toContain(error);
      } else expect(errors).toHaveLength(0);
    } finally {
      await session.close();
    }
  });

  it('test_llm_unusable_earlier_image_hides_no_other_error_and_opens_no_more_sessions', async () => {
    const refused = new FakeWS([{ type: 'error', message: 'no' }]);
    refused.openingClose = { code: 1008, reason: 'no' };
    const small = answering([], { ...CREATED, max_frame_bytes: 1 });
    const factory = new FakeFactory([refused, small, answering()]);
    const model = modelFor(factory);
    const chatCtx = context('what is this?');
    chatCtx.addMessage({ role: 'user', content: 'and now?' });
    try {
      expect((await ask(model, chatCtx)).error?.message).toContain('refused');
      expect((await ask(model, chatCtx)).chunks).toEqual([]);
      small.pushClose(1000, 'idle');
      expect((await ask(model, chatCtx)).chunks).toEqual([]);
      expect(factory.calls).toHaveLength(2);
      chatCtx.addMessage({
        role: 'user',
        content: ['and this?', llm.createImageContent({ image: frame() })],
      });
      expect((await ask(model, chatCtx)).chunks).toEqual(['a cup']);
    } finally {
      await model.aclose();
    }
  });
});
