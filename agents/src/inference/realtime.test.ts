// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { once } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import * as llm from '../llm/index.js';
import type * as apiProto from '../llm/openai_realtime/api_proto.js';
import {
  DiscardedGeneration,
  type ResponseGeneration,
} from '../llm/openai_realtime/realtime_model.js';
import { log } from '../log.js';
import * as stream from '../stream/index.js';
import { Future, Task, type TimedString } from '../utils.js';
import { llmFromModelString } from './llm.js';
import {
  RealtimeModel,
  type RealtimeModelOptions,
  RealtimeSession,
  isRealtimeModel,
} from './realtime.js';
import * as inferenceUtils from './utils.js';

class TestRealtimeSession extends RealtimeSession {
  sessionUpdate(): apiProto.SessionUpdateEvent {
    return this.createSessionUpdateEvent();
  }

  fatal(error: unknown): boolean {
    return this.isFatalError(error);
  }

  connect(): Promise<WebSocket> {
    return this.createWsConn();
  }
}

function stubTaskRuntime(): void {
  vi.spyOn(Task, 'from').mockReturnValue({
    cancel: vi.fn(),
    done: true,
    result: Promise.resolve(undefined),
  } as unknown as Task<void>);
}

describe('inference RealtimeModel', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('is publicly exported with its canonical label', async () => {
    vi.stubEnv('LIVEKIT_API_KEY', 'key');
    vi.stubEnv('LIVEKIT_API_SECRET', 'secret');
    const inference = await import('./index.js');
    expect(inference.RealtimeModel).toBe(RealtimeModel);
    expect(inference.RealtimeSession).toBe(RealtimeSession);
    expect(
      new RealtimeModel({
        model: 'openai/gpt-realtime',
        apiKey: 'key',
        apiSecret: 'secret',
      }).label(),
    ).toBe('inference.RealtimeModel');
    expect(isRealtimeModel('fishaudio/realtime-1-mini')).toBe(true);
    expect(llmFromModelString('fishaudio/realtime-1-mini')).toBeInstanceOf(RealtimeModel);
  });

  it('requires a provider-prefixed model', () => {
    expect(
      () => new RealtimeModel({ model: 'gpt-realtime', apiKey: 'key', apiSecret: 'secret' }),
    ).toThrow('provider-prefixed');
  });

  it('points duplex models at inference.DuplexModel', () => {
    expect(
      () => new RealtimeModel({ model: 'openai/gpt-live-1', apiKey: 'key', apiSecret: 'secret' }),
    ).toThrow(/inference.DuplexModel/);
  });

  it.each([
    ['openai/gpt-realtime-2', 'openai/gpt-realtime-2.1'],
    ['openai/gpt-realtime-1.5', 'openai/gpt-realtime-2.1'],
    ['xai/grok-voice-think-fast-2.0', 'xai/grok-voice-3.0'],
  ])('keeps retired %s realtime and names %s', (model, replacement) => {
    vi.stubEnv('LIVEKIT_API_KEY', 'key');
    vi.stubEnv('LIVEKIT_API_SECRET', 'secret');
    const warn = vi.spyOn(log(), 'warn');

    expect(isRealtimeModel(model)).toBe(true);
    expect(llmFromModelString(model)).toBeInstanceOf(RealtimeModel);
    expect(warn).toHaveBeenCalledWith(
      { model, replacementModel: replacement, hint: 'use the replacement model' },
      'realtime model is deprecated',
    );
  });

  it.each([
    ['apiKey', 'apiKey is required'],
    ['apiSecret', 'apiSecret is required'],
  ] as const)('requires LiveKit %s', (missing, message) => {
    vi.stubEnv('LIVEKIT_INFERENCE_API_KEY', '');
    vi.stubEnv('LIVEKIT_API_KEY', '');
    vi.stubEnv('LIVEKIT_INFERENCE_API_SECRET', '');
    vi.stubEnv('LIVEKIT_API_SECRET', '');
    const options = {
      model: 'openai/gpt-realtime',
      apiKey: 'key',
      apiSecret: 'secret',
      [missing]: undefined,
    };
    expect(() => new RealtimeModel(options)).toThrow(message);
  });

  it('resolves credentials and URL from the inference environment', () => {
    vi.stubEnv('LIVEKIT_INFERENCE_API_KEY', 'inference-key');
    vi.stubEnv('LIVEKIT_INFERENCE_API_SECRET', 'inference-secret');
    vi.stubEnv('LIVEKIT_INFERENCE_URL', 'https://inference.example/v1');

    const model = new RealtimeModel({ model: 'openai/gpt-realtime' });

    expect(model._inferenceOptions).toMatchObject({
      apiKey: 'inference-key',
      apiSecret: 'inference-secret',
    });
    expect(model._options.baseURL).toBe('https://inference.example/v1');
  });

  it('uses OpenAI wire format and omits the gateway model field', () => {
    stubTaskRuntime();
    vi.stubEnv('OPENAI_API_VERSION', '2025-04-01-preview');
    vi.stubEnv('AZURE_OPENAI_ENDPOINT', 'https://azure.example');
    const model = new RealtimeModel({
      model: 'openai/gpt-realtime',
      baseURL: 'https://inference.example/v1',
      apiKey: 'key',
      apiSecret: 'secret',
    });
    const session = new TestRealtimeSession(model);
    const event = session.sessionUpdate();

    expect(event.session.type).toBe('realtime');
    expect(event.session.model).toBeUndefined();
  });

  it('refreshes LiveKit auth and sends inference routing headers for each connection', async () => {
    stubTaskRuntime();
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const address = server.address();
    if (typeof address === 'string' || address === null) throw new Error('expected TCP address');

    const authorizations: Array<string | undefined> = [];
    const priorities: Array<string | undefined> = [];
    const providers: Array<string | undefined> = [];
    server.on('connection', (socket, request) => {
      authorizations.push(request.headers.authorization);
      priorities.push(request.headers['x-livekit-inference-priority'] as string | undefined);
      providers.push(request.headers['x-livekit-inference-provider'] as string | undefined);
      socket.close();
    });
    vi.spyOn(inferenceUtils, 'createAccessToken')
      .mockResolvedValueOnce('token-one')
      .mockResolvedValueOnce('token-two');

    const model = new RealtimeModel({
      model: 'openai/gpt-realtime',
      provider: 'openai',
      baseURL: `http://127.0.0.1:${address.port}/v1`,
      apiKey: 'key',
      apiSecret: 'secret',
    });
    const session = new TestRealtimeSession(model);
    const first = await session.connect();
    const second = await session.connect();
    first.close();
    second.close();
    await vi.waitFor(() => expect(authorizations).toHaveLength(2));

    expect(authorizations).toEqual(['Bearer token-one', 'Bearer token-two']);
    expect(priorities).toEqual([undefined, undefined]);
    expect(providers).toEqual(['openai', 'openai']);
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });

  it.each([
    'unsupported_transcription_model',
    'unsupported_audio_transport',
    'unsupported_audio_format',
    'insufficient_quota',
  ])('treats gateway configuration error %s as fatal', (code) => {
    stubTaskRuntime();
    const model = new RealtimeModel({
      model: 'openai/gpt-realtime',
      apiKey: 'key',
      apiSecret: 'secret',
    });
    expect(new TestRealtimeSession(model).fatal({ code })).toBe(true);
  });

  it('treats malformed and invalid-audio gateway errors as recoverable', () => {
    stubTaskRuntime();
    const model = new RealtimeModel({
      model: 'openai/gpt-realtime',
      apiKey: 'key',
      apiSecret: 'secret',
    });
    const session = new TestRealtimeSession(model);

    expect(session.fatal({ code: 'invalid_audio_payload' })).toBe(false);
    expect(session.fatal({ code: ['unsupported_audio_transport'] })).toBe(false);
  });

  it('uses gateway-compatible xAI defaults', () => {
    stubTaskRuntime();
    const model = new RealtimeModel({
      model: 'xai/grok-voice-latest',
      apiKey: 'key',
      apiSecret: 'secret',
    });
    const event = new TestRealtimeSession(model).sessionUpdate();

    expect(model._options.voice).toBe('eve');
    expect(model.capabilities.turnDetection).toBe(true);
    expect(model.capabilities.canDisableTurnDetection).toBe(true);
    expect(event.session.audio?.input?.transcription?.model).toBe('grok-transcribe');
    expect(event.session.audio?.input?.turn_detection?.type).toBe('server_vad');
  });

  it('allows xAI defaults to be overridden', () => {
    stubTaskRuntime();
    const model = new RealtimeModel({
      model: 'xai/grok-voice-latest',
      apiKey: 'key',
      apiSecret: 'secret',
      voice: 'Ara',
      inputAudioTranscription: null,
      turnDetection: null,
    });
    const event = new TestRealtimeSession(model).sessionUpdate();

    expect(model._options.voice).toBe('Ara');
    expect(model.capabilities.turnDetection).toBe(false);
    expect(model.capabilities.canDisableTurnDetection).toBe(false);
    expect(event.session.audio?.input?.transcription).toBeNull();
    expect(event.session.audio?.input?.turn_detection).toBeNull();
  });

  it('preserves explicit xAI turn detection', () => {
    const turnDetection: apiProto.TurnDetectionType = {
      type: 'server_vad',
      threshold: 0.8,
      create_response: false,
      interrupt_response: false,
    };
    const model = new RealtimeModel({
      model: 'xai/grok-voice-latest',
      apiKey: 'key',
      apiSecret: 'secret',
      turnDetection,
    });

    expect(model._options.turnDetection).toBe(turnDetection);
    expect(model.capabilities.turnDetection).toBe(true);
    expect(model.capabilities.canDisableTurnDetection).toBe(false);
  });

  it('keeps server turn detection for Google models', () => {
    const model = new RealtimeModel({
      model: 'google/gemini-3.8-live',
      apiKey: 'key',
      apiSecret: 'secret',
    });

    expect(model.capabilities.turnDetection).toBe(true);
    expect(model.capabilities.canDisableTurnDetection).toBe(false);
  });

  it('uses Fish Audio capabilities and defaults', () => {
    const model = new RealtimeModel({
      model: 'fishaudio/realtime-1-mini',
      apiKey: 'key',
      apiSecret: 'secret',
    });

    expect(model.capabilities.autoToolReplyGeneration).toBe(true);
    expect(model.capabilities.perResponseToolChoice).toBe(false);
    expect(model.capabilities.canDisableTurnDetection).toBe(true);
    expect(model._options.maxSessionDuration).toBeNull();
  });

  it('sends text-only Fish Audio output to the wire', () => {
    stubTaskRuntime();
    const session = new RealtimeModel({
      model: 'fishaudio/realtime-1-mini',
      apiKey: 'key',
      apiSecret: 'secret',
      modalities: ['text'],
    }).session();
    const events = (session as unknown as { messageChannel: { items: apiProto.ClientEvent[] } })
      .messageChannel.items;

    expect((events[0] as apiProto.SessionUpdateEvent).session.output_modalities).toEqual(['text']);
  });

  it('uses the Fish Audio protocol through the inference gateway', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const address = server.address();
    if (typeof address === 'string' || address === null) throw new Error('expected TCP address');
    const requests: Array<{
      url?: string;
      authorization?: string;
      event: Record<string, unknown>;
    }> = [];
    server.on('connection', (socket, request) => {
      socket.on('message', (raw) => {
        requests.push({
          url: request.url,
          authorization: request.headers.authorization,
          event: JSON.parse(raw.toString()) as Record<string, unknown>,
        });
      });
    });
    vi.spyOn(inferenceUtils, 'createAccessToken').mockResolvedValue('token:key:secret');
    const session = new RealtimeModel({
      model: 'fishaudio/realtime-1-mini',
      baseURL: `http://127.0.0.1:${address.port}/v1`,
      apiKey: 'key',
      apiSecret: 'secret',
    }).session();

    try {
      await vi.waitFor(() => expect(requests).toHaveLength(1));
      expect(requests[0]).toEqual({
        url: '/v1/realtime?model=fishaudio%2Frealtime-1-mini',
        authorization: 'Bearer token:key:secret',
        event: {
          type: 'session.update',
          event_id: expect.any(String),
          session: {
            type: 'realtime',
            output_modalities: ['audio'],
            audio: {
              input: {
                format: { type: 'audio/pcm', rate: 24000 },
                turn_detection: { type: 'semantic_vad' },
                transcription: {},
              },
              output: { format: { type: 'audio/pcm', rate: 24000 } },
            },
            fish: { clock: 'wall' },
          },
        },
      });
    } finally {
      await session.close();
      for (const client of server.clients) client.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('does not drain a Fish Audio session while a tool continuation is pending', async () => {
    stubTaskRuntime();
    const session = new RealtimeModel({
      model: 'fishaudio/realtime-1-mini',
      apiKey: 'key',
      apiSecret: 'secret',
    }).session() as unknown as {
      awaitingToolContinuation: boolean;
      createChatCtxUpdateEvents: (
        chatCtx: llm.ChatContext,
      ) => Promise<(apiProto.ConversationItemCreateEvent | apiProto.ConversationItemDeleteEvent)[]>;
      handleResponseCreated: (event: apiProto.ResponseCreatedEvent) => void;
      handoffQuiet: () => boolean;
      pendingCallIds: Set<string>;
    };

    expect(session.handoffQuiet()).toBe(true);
    session.pendingCallIds.add('call_1');
    expect(session.handoffQuiet()).toBe(false);

    await session.createChatCtxUpdateEvents(
      new llm.ChatContext([
        new llm.FunctionCall({
          id: 'item_call',
          callId: 'call_1',
          name: 'get_weather',
          args: '{}',
        }),
        new llm.FunctionCallOutput({
          id: 'item_out',
          callId: 'call_1',
          output: 'sunny',
          isError: false,
        }),
      ]),
    );
    expect(session.handoffQuiet()).toBe(false);

    session.handleResponseCreated({
      type: 'response.created',
      event_id: 'evt',
      response: { id: 'resp_continuation', object: 'realtime.response', output: [] },
    } as apiProto.ResponseCreatedEvent);
    expect(session.awaitingToolContinuation).toBe(false);
  });

  it('allows OpenAI models to hand turn detection to the client', () => {
    const model = new RealtimeModel({
      model: 'openai/gpt-realtime',
      apiKey: 'key',
      apiSecret: 'secret',
    });

    expect(model.capabilities.canDisableTurnDetection).toBe(true);
  });

  it('does not expose the deprecated temperature option', () => {
    const options: RealtimeModelOptions = {
      model: 'openai/gpt-realtime',
      // @ts-expect-error temperature is intentionally absent from the hosted API.
      temperature: 0.8,
    };
    expect(options).toHaveProperty('temperature', 0.8);
  });

  it('emits one final transcript per turn on hosted xAI sessions', () => {
    stubTaskRuntime();
    const model = new RealtimeModel({
      model: 'xai/grok-voice-3.0',
      apiKey: 'key',
      apiSecret: 'secret',
    });
    const realtimeSession = model.session();
    const session = realtimeSession as unknown as {
      currentGeneration?: ResponseGeneration | DiscardedGeneration;
      handleConversationItemInputAudioTranscriptionCompleted: (
        event: apiProto.ConversationItemInputAudioTranscriptionCompletedEvent,
      ) => void;
      handleResponseAudioDelta: (event: apiProto.ResponseAudioDeltaEvent) => void;
      remoteChatCtx: llm.RemoteChatContext;
    };
    session.currentGeneration = new DiscardedGeneration();
    session.remoteChatCtx.insert(
      undefined,
      new llm.ChatMessage({ id: 'item_1', role: 'user', content: [''] }),
    );
    const emitted: llm.InputTranscriptionCompleted[] = [];
    realtimeSession.on('input_audio_transcription_completed', (event) => emitted.push(event));

    session.handleConversationItemInputAudioTranscriptionCompleted({
      type: 'conversation.item.input_audio_transcription.completed',
      event_id: 'evt',
      item_id: 'item_1',
      content_index: 0,
      transcript: 'Hello, how',
      status: 'in_progress',
    });
    session.handleConversationItemInputAudioTranscriptionCompleted({
      type: 'conversation.item.input_audio_transcription.completed',
      event_id: 'evt',
      item_id: 'item_1',
      content_index: 0,
      transcript: 'Hello, how are you? Last ones.',
      status: 'completed',
    });
    session.handleConversationItemInputAudioTranscriptionCompleted({
      type: 'conversation.item.input_audio_transcription.completed',
      event_id: 'evt',
      item_id: 'item_1',
      content_index: 0,
      transcript: 'Hello, how are you? Last once. I paid twice.',
      status: 'completed',
    });
    expect(emitted.filter((event) => event.isFinal)).toEqual([]);

    session.handleResponseAudioDelta({
      type: 'response.audio.delta',
      event_id: 'evt',
      item_id: 'reply',
      response_id: 'resp',
      output_index: 0,
      content_index: 0,
      delta: '',
    });

    expect(
      emitted.filter((event) => event.isFinal).map((event) => [event.itemId, event.transcript]),
    ).toEqual([['item_1', 'Hello, how are you? Last once. I paid twice.']]);
    const item = session.remoteChatCtx.get('item_1')?.item as llm.ChatMessage;
    expect(item.content).toEqual(['Hello, how are you? Last once. I paid twice.']);
  });

  it('finalizes transcripts immediately on hosted OpenAI sessions', () => {
    stubTaskRuntime();
    const model = new RealtimeModel({
      model: 'openai/gpt-realtime',
      apiKey: 'key',
      apiSecret: 'secret',
    });
    const realtimeSession = model.session();
    const session = realtimeSession as unknown as {
      handleConversationItemInputAudioTranscriptionCompleted: (
        event: apiProto.ConversationItemInputAudioTranscriptionCompletedEvent,
      ) => void;
    };
    const emitted: llm.InputTranscriptionCompleted[] = [];
    realtimeSession.on('input_audio_transcription_completed', (event) => emitted.push(event));

    session.handleConversationItemInputAudioTranscriptionCompleted({
      type: 'conversation.item.input_audio_transcription.completed',
      event_id: 'evt',
      item_id: 'item_1',
      content_index: 0,
      transcript: 'what is the weather',
    });

    expect(emitted).toEqual([
      {
        itemId: 'item_1',
        transcript: 'what is the weather',
        isFinal: true,
      },
    ]);
  });

  it('preserves held turns in chat context updates and appends unanchored items on hosted xAI', async () => {
    stubTaskRuntime();
    const model = new RealtimeModel({
      model: 'xai/grok-voice-3.0',
      apiKey: 'key',
      apiSecret: 'secret',
    });
    const realtimeSession = model.session();
    const session = realtimeSession as unknown as {
      createChatCtxUpdateEvents: (
        chatCtx: llm.ChatContext,
      ) => Promise<(apiProto.ConversationItemCreateEvent | apiProto.ConversationItemDeleteEvent)[]>;
      handleConversationItemCreated: (event: apiProto.ConversationItemCreatedEvent) => void;
      handleConversationItemInputAudioTranscriptionCompleted: (
        event: apiProto.ConversationItemInputAudioTranscriptionCompletedEvent,
      ) => void;
      remoteChatCtx: llm.RemoteChatContext;
    };
    session.remoteChatCtx.insert(
      undefined,
      new llm.ChatMessage({ id: 'earlier', role: 'assistant', content: ['hi'] }),
    );
    session.remoteChatCtx.insert(
      'earlier',
      new llm.ChatMessage({ id: 'item_1', role: 'user', content: [''] }),
    );
    session.remoteChatCtx.insert(
      'item_1',
      new llm.ChatMessage({ id: 'reply', role: 'assistant', content: ['the full reply'] }),
    );
    session.handleConversationItemInputAudioTranscriptionCompleted({
      type: 'conversation.item.input_audio_transcription.completed',
      event_id: 'evt',
      item_id: 'item_1',
      content_index: 0,
      transcript: 'are you there',
      status: 'completed',
    });

    const agentCtx = new llm.ChatContext([
      new llm.ChatMessage({ id: 'earlier', role: 'assistant', content: ['hi'] }),
      new llm.ChatMessage({ id: 'reply', role: 'assistant', content: ['the trunc'] }),
    ]);
    const events = await session.createChatCtxUpdateEvents(agentCtx);
    const deleted = events
      .filter(
        (event): event is apiProto.ConversationItemDeleteEvent =>
          event.type === 'conversation.item.delete',
      )
      .map((event) => event.item_id);
    const created = Object.fromEntries(
      events
        .filter(
          (event): event is apiProto.ConversationItemCreateEvent =>
            event.type === 'conversation.item.create',
        )
        .map((event) => [event.item.id, event.previous_item_id]),
    );
    expect(deleted).not.toContain('item_1');
    expect(created).toEqual({ reply: 'item_1' });

    session.handleConversationItemCreated({
      type: 'conversation.item.added',
      event_id: 'evt',
      previous_item_id: '',
      item: {
        id: 'tail_item',
        object: 'realtime.item',
        type: 'message',
        status: 'in_progress',
        role: 'assistant',
        content: [],
      },
    } as unknown as apiProto.ConversationItemCreatedEvent);
    expect(session.remoteChatCtx.toChatCtx().items.map((item) => item.id)).toEqual([
      'earlier',
      'item_1',
      'reply',
      'tail_item',
    ]);
  });

  it('discards an interrupted response that never spoke on hosted xAI', async () => {
    stubTaskRuntime();
    const model = new RealtimeModel({
      model: 'xai/grok-voice-3.0',
      apiKey: 'key',
      apiSecret: 'secret',
    });
    const realtimeSession = model.session();
    const session = realtimeSession as unknown as {
      currentGeneration?: ResponseGeneration | DiscardedGeneration;
      handleResponseCreated: (event: apiProto.ResponseCreatedEvent) => void;
      remoteChatCtx: llm.RemoteChatContext;
    };
    session.handleResponseCreated({
      type: 'response.created',
      event_id: 'evt',
      response: {
        id: 'resp',
        object: 'realtime.response',
        status: 'in_progress',
        status_details: 'in_progress',
        output: [],
      },
    });
    session.remoteChatCtx.insert(
      undefined,
      new llm.ChatMessage({ id: 'phantom', role: 'assistant', content: [] }),
    );
    const generation = session.currentGeneration as ResponseGeneration;
    generation.messages.set('phantom', {
      messageId: 'phantom',
      textChannel: stream.createStreamChannel<string | TimedString>(),
      audioChannel: stream.createStreamChannel(),
      audioTranscript: '',
      modalities: new Future<('text' | 'audio')[]>(),
    });

    await realtimeSession.interrupt();

    expect(generation._doneFut.done).toBe(true);
    expect(session.currentGeneration).toBeInstanceOf(DiscardedGeneration);
  });

  it('appends items anchored to an unknown previous_item_id on non-xAI providers', () => {
    stubTaskRuntime();
    const model = new RealtimeModel({
      model: 'google/gemini-3.8-live',
      apiKey: 'key',
      apiSecret: 'secret',
    });
    const realtimeSession = model.session();
    const session = realtimeSession as unknown as {
      handleConversationItemCreated: (event: apiProto.ConversationItemCreatedEvent) => void;
      remoteChatCtx: llm.RemoteChatContext;
    };
    session.handleConversationItemCreated({
      type: 'conversation.item.added',
      event_id: 'evt1',
      previous_item_id: 'root',
      item: {
        id: 'item_1',
        object: 'realtime.item',
        type: 'message',
        status: 'completed',
        role: 'user',
        content: [{ type: 'input_text', text: 'hello' }],
      },
    } as unknown as apiProto.ConversationItemCreatedEvent);
    session.handleConversationItemCreated({
      type: 'conversation.item.added',
      event_id: 'evt2',
      previous_item_id: 'deleted_item',
      item: {
        id: 'item_2',
        object: 'realtime.item',
        type: 'message',
        status: 'completed',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'hi' }],
      },
    } as unknown as apiProto.ConversationItemCreatedEvent);

    expect(session.remoteChatCtx.toChatCtx().items.map((item) => item.id)).toEqual([
      'item_1',
      'item_2',
    ]);
  });
});

describe('inference realtime gateway drain', () => {
  it.each([false, true])(
    'advertises support when server turn detection is enabled (disabled=%s)',
    async (turnDetectionDisabled) => {
      const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
      await once(server, 'listening');
      const address = server.address();
      if (typeof address === 'string' || address === null) throw new Error('expected TCP address');
      const model = new RealtimeModel({
        model: 'openai/gpt-realtime',
        baseURL: `http://127.0.0.1:${address.port}/v1`,
        apiKey: 'key',
        apiSecret: 'secret',
      });
      const headers: Array<string | string[] | undefined> = [];
      server.on('connection', (_socket, request) => {
        headers.push(request.headers['x-livekit-handoff-protocol']);
      });
      const session = model.session({ turnDetectionDisabled });
      try {
        await vi.waitFor(() => expect(headers).toEqual([turnDetectionDisabled ? undefined : '1']));
      } finally {
        await session.close();
        for (const client of server.clients) client.terminate();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  it('recycles after xAI confirms deletion of a pending transcript with an empty item ID', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const address = server.address();
    if (typeof address === 'string' || address === null) throw new Error('expected TCP address');
    const wire: { socket: WebSocket; event: Record<string, unknown> }[] = [];
    server.on('connection', (socket) => {
      socket.on('message', (raw) => wire.push({ socket, event: JSON.parse(raw.toString()) }));
    });
    const session = new RealtimeModel({
      model: 'xai/grok-voice-3.0',
      baseURL: `http://127.0.0.1:${address.port}/v1`,
      apiKey: 'key',
      apiSecret: 'secret',
      connOptions: { timeoutMs: 1_000, maxRetry: 0, retryIntervalMs: 0 },
    }).session();

    try {
      await vi.waitFor(() => expect(wire[0]?.event.type).toBe('session.update'));
      const old = wire[0]!.socket;
      for (const event of [
        { type: 'input_audio_buffer.committed', item_id: 'user_1' },
        {
          type: 'conversation.item.added',
          item: { id: 'user_1', type: 'message', role: 'user', content: [{ type: 'input_audio' }] },
        },
        { type: 'session.handoff.request', handoff_id: 'xai-drain' },
      ]) {
        old.send(JSON.stringify(event));
      }

      await vi.waitFor(() => expect(session.chatCtx.getById('user_1')).toBeDefined());
      const deletion = session.updateChatCtx(new llm.ChatContext());
      void deletion.catch(() => {});
      await vi.waitFor(() =>
        expect(wire.some(({ event }) => event.type === 'conversation.item.delete')).toBe(true),
      );
      old.send(JSON.stringify({ type: 'conversation.item.deleted', item_id: '' }));
      await vi.waitFor(() =>
        expect(wire.find(({ socket }) => socket !== old)?.event.type).toBe('session.update'),
      );
      await deletion;
      expect(session.chatCtx.getById('user_1')).toBeUndefined();
      expect(wire).toContainEqual({
        socket: old,
        event: { type: 'session.handoff.complete', handoff_id: 'xai-drain' },
      });
    } finally {
      await session.close();
      for (const client of server.clients) client.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it.each([
    'pending transcription',
    'in-flight reply',
    'speech during acknowledgement',
    'failed acknowledgement',
  ])('recycles safely with %s', async (blocker) => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const address = server.address();
    if (typeof address === 'string' || address === null) throw new Error('expected TCP address');
    const requests: Array<{ socket: WebSocket; event: Record<string, unknown> }> = [];
    server.on('connection', (socket) => {
      socket.on('message', (raw) => {
        requests.push({ socket, event: JSON.parse(raw.toString()) as Record<string, unknown> });
      });
    });
    const model = new RealtimeModel({
      model: 'openai/gpt-realtime',
      baseURL: `http://127.0.0.1:${address.port}/v1`,
      apiKey: 'key',
      apiSecret: 'secret',
      inputAudioTranscription: blocker === 'pending transcription' ? { model: 'whisper-1' } : null,
      connOptions: { timeoutMs: 2_000, maxRetry: 0, retryIntervalMs: 0 },
    });
    const send = WebSocket.prototype.send;
    let finishAcknowledgement: (() => void) | undefined;
    const sendSpy = vi.spyOn(WebSocket.prototype, 'send').mockImplementation(function (
      this: WebSocket,
      data,
      options,
      callback?,
    ) {
      if (typeof data === 'string' && JSON.parse(data).type === 'session.handoff.complete') {
        const onSent = typeof options === 'function' ? options : callback;
        return send.call(this, data, {}, (error) => {
          finishAcknowledgement = () =>
            onSent?.(blocker === 'failed acknowledgement' ? new Error('write failed') : error);
        });
      }
      return send.call(this, data, options, callback);
    });
    const session = model.session({ instructions: 'Keep the instructions on the new socket.' });
    const received = vi.fn();
    session.on('openai_server_event_received', received);
    const acknowledgements = () =>
      requests.filter(({ event }) => event.type === 'session.handoff.complete');
    try {
      await vi.waitFor(() => expect(requests[0]?.event.type).toBe('session.update'));
      const first = requests[0]!.socket;
      const sendEvent = (event: Record<string, unknown>) => first.send(JSON.stringify(event));
      if (blocker === 'pending transcription') {
        sendEvent({ type: 'input_audio_buffer.committed', item_id: 'turn' });
      }
      if (blocker === 'in-flight reply') {
        sendEvent({
          type: 'response.created',
          response: { id: 'reply', status: 'in_progress', output: [] },
        });
      }
      sendEvent({ type: 'session.handoff.request', handoff_id: 'realtime-drain' });

      const speechStart = {
        type: 'input_audio_buffer.speech_started',
        item_id: 'turn',
        audio_start_ms: 0,
      };
      if (blocker === 'speech during acknowledgement') {
        await vi.waitFor(() => expect(finishAcknowledgement).toBeDefined());
        sendEvent(speechStart);
        await vi.waitFor(() => expect(received).toHaveBeenCalledWith(speechStart));
        finishAcknowledgement!();
      }
      await vi.waitFor(() =>
        expect(received).toHaveBeenCalledWith({
          type: 'session.handoff.request',
          handoff_id: 'realtime-drain',
        }),
      );
      if (blocker === 'pending transcription') {
        // Allow the client to act on the drain request while transcription is still pending.
        await new Promise((resolve) => setTimeout(resolve, 75));
        expect(acknowledgements()).toHaveLength(0);
        sendEvent({
          type: 'conversation.item.input_audio_transcription.completed',
          item_id: 'turn',
          content_index: 0,
          transcript: 'hello',
        });
        await vi.waitFor(() => expect(finishAcknowledgement).toBeDefined());
        finishAcknowledgement!();
      } else if (blocker === 'in-flight reply') {
        await new Promise((resolve) => setTimeout(resolve, 75));
        expect(acknowledgements()).toHaveLength(0);
        sendEvent({
          type: 'response.done',
          response: { id: 'reply', status: 'completed', output: [] },
        });
        await vi.waitFor(() => expect(finishAcknowledgement).toBeDefined());
        finishAcknowledgement!();
      } else if (blocker === 'speech during acknowledgement') {
        sendEvent({
          type: 'input_audio_buffer.speech_stopped',
          item_id: 'turn',
          audio_end_ms: 100,
        });
        await vi.waitFor(() =>
          expect(received).toHaveBeenCalledWith({
            type: 'input_audio_buffer.speech_stopped',
            item_id: 'turn',
            audio_end_ms: 100,
          }),
        );
        expect(requests.every(({ socket }) => socket === first)).toBe(true);
      } else {
        await vi.waitFor(() => expect(finishAcknowledgement).toBeDefined());
        finishAcknowledgement!();
      }

      await vi.waitFor(
        () =>
          expect(requests.find(({ socket }) => socket !== first)?.event).toMatchObject({
            type: 'session.update',
            session: { instructions: 'Keep the instructions on the new socket.' },
          }),
        { timeout: 2_500 },
      );
      expect(acknowledgements()).toEqual([
        {
          socket: first,
          event: { type: 'session.handoff.complete', handoff_id: 'realtime-drain' },
        },
      ]);
    } finally {
      sendSpy.mockRestore();
      await session.close();
      for (const client of server.clients) client.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
