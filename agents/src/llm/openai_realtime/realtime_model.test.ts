// SPDX-FileCopyrightText: 2025 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { AudioFrame } from '@livekit/rtc-node';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { type WebSocket, WebSocketServer } from 'ws';
import { APIError, Future, Task, llm, stream } from '../../index.js';
import type * as api_proto from './api_proto.js';
import {
  RealtimeModel,
  RealtimeSession,
  isFatalError,
  livekitItemToOpenAIItem,
  processBaseURL,
} from './realtime_model.js';

type RealtimeSessionInternals = {
  generateReply: RealtimeSession['generateReply'];
  updateInstructions: RealtimeSession['updateInstructions'];
  responseCreatedFutures: Record<string, unknown>;
  sendEvent: ReturnType<typeof vi.fn>;
  textModeRecoveryRetries: number;
  instructions?: string;
  _options: {
    isAzure?: boolean;
    apiVersion?: string;
  };
};

type ChatCtxUpdateInternals = {
  chatCtxEventFutures: Record<string, Future<void>>;
  handleConversationItemDeleted: (event: api_proto.ConversationItemDeletedEvent) => void;
  handleError: (event: api_proto.ErrorEvent) => void;
  itemCreateFutures: Record<string, Future<void>>;
  itemDeleteFutures: Record<string, Future<void>>;
  remoteChatCtx: llm.RemoteChatContext;
  sendEvent: (event: api_proto.ClientEvent) => void;
  updateChatCtx: RealtimeSession['updateChatCtx'];
};

type ResponseDoneSessionInternals = {
  handleResponseDone: (event: api_proto.ResponseDoneEvent) => void;
  handleResponseDoneButNotComplete: (event: api_proto.ResponseDoneEvent) => void;
  handleError: (event: api_proto.ErrorEvent) => void;
  on: (event: 'error', listener: (error: llm.RealtimeModelError) => void) => void;
  currentGeneration: {
    messageChannel: stream.StreamChannel<llm.MessageGeneration>;
    functionChannel: stream.StreamChannel<llm.FunctionCall>;
    messages: Map<string, never>;
    _doneFut: Future;
    _createdTimestamp: number;
    _firstTokenTimestamp?: number;
  };
};

type ErrorSessionInternals = {
  handleError: (event: api_proto.ErrorEvent) => void;
  on: (event: 'error', listener: (error: llm.RealtimeModelError) => void) => void;
};

function createSessionForTest(): RealtimeSessionInternals {
  const session = Object.create(RealtimeSession.prototype) as RealtimeSessionInternals;
  session.responseCreatedFutures = {};
  session.sendEvent = vi.fn();
  session.textModeRecoveryRetries = 0;
  session._options = {};
  return session;
}

function stubTaskRuntime(): void {
  // Prevent background realtime tasks from opening network connections in unit tests.
  vi.spyOn(Task, 'from').mockReturnValue({
    cancel: vi.fn(),
    done: true,
    result: Promise.resolve(undefined),
  } as unknown as Task<void>);
}

describe('RealtimeSession.updateTools', () => {
  afterEach(() => vi.restoreAllMocks());

  it('keeps application metadata locally and omits it from session updates', async () => {
    stubTaskRuntime();
    const session = new RealtimeModel({ apiKey: 'test-key' }).session();
    const sendEvent = vi.fn();
    Object.assign(session, { sendEvent });
    const fn = llm.tool({
      name: 'lookup',
      description: 'Look up an order',
      parameters: { type: 'object', properties: {} },
      meta: { guardrails: ['check_order_access'] },
      execute: async () => 'found',
    });

    await session.updateTools(new llm.ToolContext([fn]));

    expect(session.tools.getFunctionTool('lookup')?.meta).toEqual(fn.meta);
    expect(sendEvent.mock.lastCall?.[0].session.tools).toEqual([
      {
        type: 'function',
        name: 'lookup',
        description: 'Look up an order',
        parameters: { type: 'object', properties: {} },
      },
    ]);
    await session.close();
  });
});

describe('RealtimeSession.generateReply', () => {
  it('preserves session instructions when generating with per-response instructions', async () => {
    const session = createSessionForTest();
    await session.updateInstructions('Your name is Kelly. Always respond in English.');

    const abortController = new AbortController();
    const promise = session.generateReply('Tell the user what your name is.', {
      signal: abortController.signal,
    });
    abortController.abort();

    await expect(promise).rejects.toThrow('generateReply aborted');
    expect(session.instructions).toBe('Your name is Kelly. Always respond in English.');
    expect(session.sendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'session.update',
        session: expect.objectContaining({
          instructions: 'Your name is Kelly. Always respond in English.',
        }),
      }),
    );
    expect(session.sendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'response.create',
        response: expect.objectContaining({
          instructions:
            'Your name is Kelly. Always respond in English.\nTell the user what your name is.',
        }),
      }),
    );
  });

  it('sends per-response tool choice and tools on response.create', async () => {
    const session = createSessionForTest();
    const lookup = llm.tool({
      name: 'lookup',
      description: 'Look up an order',
      parameters: { type: 'object', properties: {} },
      execute: async () => 'found',
    });
    const abortController = new AbortController();

    const promise = session.generateReply(undefined, {
      signal: abortController.signal,
      toolChoice: 'required',
      tools: new llm.ToolContext([lookup]),
    });
    abortController.abort();

    await expect(promise).rejects.toThrow('generateReply aborted');
    expect(session.sendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'response.create',
        response: expect.objectContaining({
          tool_choice: 'required',
          tools: [
            {
              type: 'function',
              name: 'lookup',
              description: 'Look up an order',
              parameters: { type: 'object', properties: {} },
            },
          ],
        }),
      }),
    );
  });

  it('omits tool choice and tools from response.create when not given', async () => {
    const session = createSessionForTest();
    const abortController = new AbortController();

    const promise = session.generateReply('say hi', { signal: abortController.signal });
    abortController.abort();

    await expect(promise).rejects.toThrow('generateReply aborted');
    const responseCreate = session.sendEvent.mock.calls
      .map(([event]) => event as api_proto.ClientEvent)
      .find((event) => event.type === 'response.create') as api_proto.ResponseCreateEvent;
    expect(responseCreate.response).not.toHaveProperty('tool_choice');
    expect(responseCreate.response).not.toHaveProperty('tools');
  });

  it('cancels an in-flight response when aborted before response.created', async () => {
    const session = createSessionForTest();
    const abortController = new AbortController();

    const promise = session.generateReply('say pineapple', { signal: abortController.signal });
    abortController.abort();

    await expect(promise).rejects.toThrow('generateReply aborted');
    expect(Object.keys(session.responseCreatedFutures)).toHaveLength(0);
    expect(session.sendEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'response.create' }),
    );
    expect(session.sendEvent).toHaveBeenCalledWith({ type: 'response.cancel' });
  });
});

describe('RealtimeSession.truncate', () => {
  type TruncateInternals = {
    audioCapableItemIds: Set<string>;
    sendEvent: (event: api_proto.ClientEvent) => void;
    truncate: RealtimeSession['truncate'];
  };

  function createTruncateSession(sent: api_proto.ClientEvent[]): TruncateInternals {
    const session = Object.create(RealtimeSession.prototype) as TruncateInternals;
    session.audioCapableItemIds = new Set(['item_1']);
    session.sendEvent = (event) => {
      sent.push(event);
    };
    return session;
  }

  it('deletes the item when no audio played', async () => {
    const sent: api_proto.ClientEvent[] = [];
    const session = createTruncateSession(sent);

    await session.truncate({ messageId: 'item_1', audioEndMs: 0, modalities: ['audio', 'text'] });

    expect(sent.map((event) => event.type)).toEqual(['conversation.item.delete']);
    expect((sent[0] as api_proto.ConversationItemDeleteEvent).item_id).toBe('item_1');
  });

  it('truncates the item when audio played', async () => {
    const sent: api_proto.ClientEvent[] = [];
    const session = createTruncateSession(sent);

    await session.truncate({ messageId: 'item_1', audioEndMs: 500, modalities: ['audio', 'text'] });

    expect(sent.map((event) => event.type)).toEqual(['conversation.item.truncate']);
    const event = sent[0] as api_proto.ConversationItemTruncateEvent;
    expect(event.item_id).toBe('item_1');
    expect(event.audio_end_ms).toBe(500);
  });
});

describe('RealtimeSession response.done status handling', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function createResponseDoneSession(): ResponseDoneSessionInternals {
    stubTaskRuntime();

    const model = new RealtimeModel({ apiKey: 'test-key' });
    const session = model.session() as unknown as ResponseDoneSessionInternals;
    session.currentGeneration = {
      messageChannel: stream.createStreamChannel<llm.MessageGeneration>(),
      functionChannel: stream.createStreamChannel<llm.FunctionCall>(),
      messages: new Map<string, never>(),
      _doneFut: new Future(),
      _createdTimestamp: Date.now(),
    };
    return session;
  }

  it('emits a recoverable APIError when response.done reports failed', () => {
    const session = createResponseDoneSession();
    const errors: llm.RealtimeModelError[] = [];
    session.on('error', (error) => errors.push(error));

    session.handleResponseDone({
      type: 'response.done',
      event_id: 'evt_response_failed',
      response: {
        id: 'resp_failed',
        object: 'realtime.response',
        status: 'failed',
        status_details: {
          type: 'failed',
          error: {
            code: 'rate_limit_exceeded',
            message: 'rate limited',
          },
        },
        output: [],
      },
    });

    expect(errors).toHaveLength(1);
    expect(errors[0]!.recoverable).toBe(true);
    expect(errors[0]!.error).toBeInstanceOf(APIError);
    expect(errors[0]!.error.message).toBe(
      'OpenAI Realtime API response failed with error type: unknown',
    );
    expect((errors[0]!.error as APIError).body).toEqual({
      code: 'rate_limit_exceeded',
      message: 'rate limited',
    });
  });

  it('handles string response.done status details', () => {
    const session = createResponseDoneSession();

    expect(() =>
      session.handleResponseDone({
        type: 'response.done',
        event_id: 'evt_response_incomplete',
        response: {
          id: 'resp_incomplete',
          object: 'realtime.response',
          status: 'incomplete',
          status_details: 'incomplete',
          output: [],
        },
      }),
    ).not.toThrow();
  });
});

describe('RealtimeSession fatal error handling', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function createErrorSession(): ErrorSessionInternals {
    stubTaskRuntime();

    const model = new RealtimeModel({ apiKey: 'test-key' });
    return model.session() as unknown as ErrorSessionInternals;
  }

  function createResponseDoneSession(): ResponseDoneSessionInternals {
    stubTaskRuntime();

    const model = new RealtimeModel({ apiKey: 'test-key' });
    return model.session() as unknown as ResponseDoneSessionInternals;
  }

  it('matches known fatal error codes', () => {
    expect(isFatalError({ code: 'insufficient_quota' })).toBe(true);
    expect(isFatalError({ code: undefined, type: 'invalid_api_key' })).toBe(true);
    expect(isFatalError({ code: '', type: 'invalid_api_key' })).toBe(true);
    expect(isFatalError({ code: 'server_error' })).toBe(false);
    expect(isFatalError({})).toBe(false);
    expect(isFatalError(null)).toBe(false);
  });

  it('stops the websocket session after a fatal server error', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');

    const address = server.address();
    if (typeof address === 'string' || address === null) {
      throw new Error('expected websocket server to listen on a TCP port');
    }

    let connectionCount = 0;
    server.on('connection', (socket) => {
      connectionCount++;
      socket.on('message', (data) => {
        const event = JSON.parse(data.toString()) as { type?: string };
        if (event.type !== 'response.create') return;

        socket.send(
          JSON.stringify({
            type: 'error',
            event_id: 'evt_quota',
            error: {
              type: 'invalid_request_error',
              code: 'insufficient_quota',
              message: 'quota exceeded',
              param: '',
            },
          }),
        );
      });
    });

    const model = new RealtimeModel({
      apiKey: 'test-key',
      baseURL: `http://127.0.0.1:${address.port}/v1`,
    });
    const session = model.session();
    const errors: llm.RealtimeModelError[] = [];
    session.on('error', (error) => errors.push(error));

    try {
      await expect(session.generateReply()).rejects.toThrow('Realtime session closed');
      expect(errors).toHaveLength(1);
      expect(errors[0]!.recoverable).toBe(false);
      expect(errors[0]!.error).toBeInstanceOf(APIError);
      expect((errors[0]!.error as APIError).retryable).toBe(false);

      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(connectionCount).toBe(1);
    } finally {
      await session.close().catch(() => undefined);
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it('raises non-retryable APIError on fatal server error events', () => {
    const session = createErrorSession();
    const errors: llm.RealtimeModelError[] = [];
    session.on('error', (error) => errors.push(error));

    expect(() =>
      session.handleError({
        type: 'error',
        event_id: 'evt_quota',
        error: {
          type: 'invalid_request_error',
          code: 'insufficient_quota',
          message: 'quota exceeded',
          param: '',
          event_id: 'evt_quota',
        },
      }),
    ).toThrow(APIError);
    expect(errors).toHaveLength(0);
  });

  it('emits transient server error events as recoverable', () => {
    const session = createErrorSession();
    const errors: llm.RealtimeModelError[] = [];
    session.on('error', (error) => errors.push(error));

    session.handleError({
      type: 'error',
      event_id: 'evt_server_error',
      error: {
        type: 'server_error',
        code: 'server_error',
        message: 'server hiccup',
        param: '',
        event_id: 'evt_server_error',
      },
    });

    expect(errors).toHaveLength(1);
    expect(errors[0]!.recoverable).toBe(true);
  });

  it('ignores cancellation failed server error events', () => {
    const session = createErrorSession();
    const errors: llm.RealtimeModelError[] = [];
    session.on('error', (error) => errors.push(error));

    session.handleError({
      type: 'error',
      event_id: 'evt_cancel_failed',
      error: {
        type: 'invalid_request_error',
        message: 'Cancellation failed: no response',
        param: '',
        event_id: 'evt_cancel_failed',
      },
    });

    expect(errors).toHaveLength(0);
  });

  it('raises non-retryable APIError on fatal response.done failures', () => {
    const session = createResponseDoneSession();
    const errors: llm.RealtimeModelError[] = [];
    session.on('error', (error) => errors.push(error));

    expect(() =>
      session.handleResponseDoneButNotComplete({
        type: 'response.done',
        event_id: 'evt_response_failed',
        response: {
          id: 'resp_failed',
          object: 'realtime.response',
          status: 'failed',
          status_details: {
            type: 'failed',
            error: {
              code: 'insufficient_quota',
              message: 'quota exceeded',
            },
          },
          output: [],
        },
      }),
    ).toThrow(APIError);
    expect(errors).toHaveLength(0);
  });

  it('emits transient response.done failures as recoverable', () => {
    const session = createResponseDoneSession();
    const errors: llm.RealtimeModelError[] = [];
    session.on('error', (error) => errors.push(error));

    session.handleResponseDoneButNotComplete({
      type: 'response.done',
      event_id: 'evt_response_failed',
      response: {
        id: 'resp_failed',
        object: 'realtime.response',
        status: 'failed',
        status_details: {
          type: 'failed',
          error: {
            code: 'rate_limit_exceeded',
            message: 'rate limited',
          },
        },
        output: [],
      },
    });

    expect(errors).toHaveLength(1);
    expect(errors[0]!.recoverable).toBe(true);
  });
});

describe('RealtimeSession chat context event rejection handling', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function createChatCtxUpdateSession(): ChatCtxUpdateInternals {
    stubTaskRuntime();
    return new RealtimeModel({
      apiKey: 'test-key',
    }).session() as unknown as ChatCtxUpdateInternals;
  }

  function createInFlightUpdate(): ChatCtxUpdateInternals {
    const session = createChatCtxUpdateSession();
    session.itemDeleteFutures = { item_1: new Future<void>() };
    session.itemCreateFutures = { item_1: new Future<void>() };
    session.chatCtxEventFutures = {
      chat_ctx_delete_abc: session.itemDeleteFutures.item_1!,
      chat_ctx_create_abc: session.itemCreateFutures.item_1!,
    };
    return session;
  }

  function rejection(eventId: string, code = 'invalid_request_error'): api_proto.ErrorEvent {
    return {
      type: 'error',
      event_id: eventId,
      error: {
        message: 'Item not found: item_1',
        type: 'invalid_request_error',
        code,
        event_id: eventId,
        param: 'item_1',
      },
    };
  }

  it('releases the waiter for a rejected chat context event', () => {
    const session = createInFlightUpdate();
    const waiter = session.itemDeleteFutures.item_1!;

    session.handleError(rejection('chat_ctx_delete_abc'));

    expect(waiter.done).toBe(true);
    expect(waiter.rejected).toBe(true);
  });

  it('does not settle a rejected waiter twice', () => {
    const session = createInFlightUpdate();
    const waiter = session.itemDeleteFutures.item_1!;
    session.remoteChatCtx.insert(
      undefined,
      new llm.ChatMessage({ id: 'item_1', role: 'user', content: 'hello' }),
    );
    session.handleError(rejection('chat_ctx_delete_abc'));

    expect(() =>
      session.handleConversationItemDeleted({
        type: 'conversation.item.deleted',
        event_id: 'evt',
        item_id: 'item_1',
      }),
    ).not.toThrow();
    expect(waiter.rejected).toBe(true);
  });

  it('reports an error that outlives its chat context update', async () => {
    const session = createChatCtxUpdateSession();
    const sent: api_proto.ClientEvent[] = [];
    session.sendEvent = (event) => sent.push(event);
    const errors: llm.RealtimeModelError[] = [];
    (session as unknown as RealtimeSession).on('error', (error) => errors.push(error));
    const chatCtx = llm.ChatContext.empty();
    chatCtx.addMessage({ role: 'user', content: 'hello', id: 'item_1' });

    const update = session.updateChatCtx(chatCtx);
    await vi.waitFor(() => expect(session.itemCreateFutures.item_1).toBeDefined());
    session.itemCreateFutures.item_1!.resolve();
    await update;

    const createEvent = sent.find(
      (event): event is api_proto.ConversationItemCreateEvent =>
        event.type === 'conversation.item.create',
    );
    expect(createEvent?.event_id).toBeDefined();
    session.handleError(rejection(createEvent!.event_id!));

    expect(errors.map((error) => error.recoverable)).toEqual([true]);
  });

  it('leaves the sibling event pending when one event is rejected', () => {
    const session = createInFlightUpdate();
    const sibling = session.itemCreateFutures.item_1!;

    session.handleError(rejection('chat_ctx_delete_abc'));

    expect(sibling.done).toBe(false);
    expect(session.itemCreateFutures.item_1).toBe(sibling);
  });

  it('still throws a fatal error tied to a chat context event', () => {
    const session = createInFlightUpdate();
    const waiter = session.itemCreateFutures.item_1!;

    expect(() =>
      session.handleError(rejection('chat_ctx_create_abc', 'insufficient_quota')),
    ).toThrow(APIError);
    expect(waiter.rejected).toBe(true);
  });
});

describe('RealtimeSession input_audio_transcription delta handling', () => {
  type TranscriptionInternals = {
    handleConversationItemInputAudioTranscriptionDelta: (
      ev: api_proto.ConversationItemInputAudioTranscriptionDeltaEvent,
    ) => void;
    handleConversationItemInputAudioTranscriptionCompleted: (
      ev: api_proto.ConversationItemInputAudioTranscriptionCompletedEvent,
    ) => void;
    finalizePartialOnTranscriptionFailure: (itemId: string, contentIndex: number) => void;
    handleConversationItemDeleted: (ev: api_proto.ConversationItemDeletedEvent) => void;
    inputTranscriptAccumulators: Map<string, Map<number, string>>;
    audioCapableItemIds: Set<string>;
    itemDeleteFutures: Record<string, never>;
    remoteChatCtx: {
      get: (id: string) => { item: llm.ChatMessage } | undefined;
      delete: (id: string) => void;
    };
    on: (event: string, listener: (payload: llm.InputTranscriptionCompleted) => void) => void;
  };

  function createTranscriptSession(opts?: {
    chatItems?: Record<string, llm.ChatMessage>;
  }): TranscriptionInternals {
    const session = Object.create(RealtimeSession.prototype) as TranscriptionInternals;
    session.inputTranscriptAccumulators = new Map<string, Map<number, string>>();
    session.audioCapableItemIds = new Set<string>();
    session.itemDeleteFutures = {};
    const chatItems = new Map<string, llm.ChatMessage>(Object.entries(opts?.chatItems ?? {}));
    session.remoteChatCtx = {
      get: (id) => {
        const item = chatItems.get(id);
        return item ? { item } : undefined;
      },
      delete: (id) => {
        chatItems.delete(id);
      },
    };
    return session;
  }

  function delta(
    item_id: string,
    delta: string,
    content_index = 0,
  ): api_proto.ConversationItemInputAudioTranscriptionDeltaEvent {
    return {
      type: 'conversation.item.input_audio_transcription.delta',
      event_id: `evt_${item_id}_${delta}_${content_index}`,
      item_id,
      content_index,
      delta,
    };
  }

  function completed(
    item_id: string,
    transcript: string,
    content_index = 0,
    status?: string,
  ): api_proto.ConversationItemInputAudioTranscriptionCompletedEvent {
    return {
      type: 'conversation.item.input_audio_transcription.completed',
      event_id: `evt_${item_id}_done`,
      item_id,
      content_index,
      transcript,
      status,
    };
  }

  it('emits in-progress completed events as interim transcripts', () => {
    const chatMessage = new llm.ChatMessage({ role: 'user', content: '', id: 'item_a' });
    const session = createTranscriptSession({ chatItems: { item_a: chatMessage } });
    const emissions: llm.InputTranscriptionCompleted[] = [];
    session.on('input_audio_transcription_completed', (ev) => emissions.push(ev));

    session.handleConversationItemInputAudioTranscriptionCompleted(
      completed('item_a', 'partial', 0, 'in_progress'),
    );

    expect(emissions).toEqual([{ itemId: 'item_a', transcript: 'partial', isFinal: false }]);
    expect(chatMessage.content).toEqual(['']);
  });

  it('accumulates partial transcripts across delta events for the same item_id', () => {
    const session = createTranscriptSession();
    const emissions: llm.InputTranscriptionCompleted[] = [];
    session.on('input_audio_transcription_completed', (ev) => emissions.push(ev));

    session.handleConversationItemInputAudioTranscriptionDelta(delta('item_a', 'Hello'));
    session.handleConversationItemInputAudioTranscriptionDelta(delta('item_a', ', world'));
    session.handleConversationItemInputAudioTranscriptionDelta(delta('item_a', '!'));

    expect(emissions).toEqual([
      { itemId: 'item_a', transcript: 'Hello', isFinal: false },
      { itemId: 'item_a', transcript: 'Hello, world', isFinal: false },
      { itemId: 'item_a', transcript: 'Hello, world!', isFinal: false },
    ]);
  });

  it('keeps accumulators isolated across concurrent item_ids', () => {
    const session = createTranscriptSession();
    const emissions: llm.InputTranscriptionCompleted[] = [];
    session.on('input_audio_transcription_completed', (ev) => emissions.push(ev));

    session.handleConversationItemInputAudioTranscriptionDelta(delta('item_a', 'Aaa'));
    session.handleConversationItemInputAudioTranscriptionDelta(delta('item_b', 'Bbb'));
    session.handleConversationItemInputAudioTranscriptionDelta(delta('item_a', 'Aaa'));

    expect(emissions).toEqual([
      { itemId: 'item_a', transcript: 'Aaa', isFinal: false },
      { itemId: 'item_b', transcript: 'Bbb', isFinal: false },
      { itemId: 'item_a', transcript: 'AaaAaa', isFinal: false },
    ]);
  });

  it('keeps accumulators isolated across content_index within the same item_id', () => {
    const session = createTranscriptSession();
    const emissions: llm.InputTranscriptionCompleted[] = [];
    session.on('input_audio_transcription_completed', (ev) => emissions.push(ev));

    session.handleConversationItemInputAudioTranscriptionDelta(delta('item_a', 'idx0-', 0));
    session.handleConversationItemInputAudioTranscriptionDelta(delta('item_a', 'idx1-', 1));
    session.handleConversationItemInputAudioTranscriptionDelta(delta('item_a', 'more0', 0));

    expect(emissions).toEqual([
      { itemId: 'item_a', transcript: 'idx0-', isFinal: false },
      { itemId: 'item_a', transcript: 'idx1-', isFinal: false },
      { itemId: 'item_a', transcript: 'idx0-more0', isFinal: false },
    ]);
  });

  it('clears the accumulator on .completed so a subsequent delta does not inherit prior state', () => {
    const session = createTranscriptSession({
      chatItems: { item_a: new llm.ChatMessage({ role: 'user', content: '', id: 'item_a' }) },
    });
    const emissions: llm.InputTranscriptionCompleted[] = [];
    session.on('input_audio_transcription_completed', (ev) => emissions.push(ev));

    session.handleConversationItemInputAudioTranscriptionDelta(delta('item_a', 'first turn '));
    session.handleConversationItemInputAudioTranscriptionCompleted(
      completed('item_a', 'first turn complete.'),
    );
    session.handleConversationItemInputAudioTranscriptionDelta(delta('item_a', 'second'));

    expect(session.inputTranscriptAccumulators.get('item_a')?.get(0)).toBe('second');
    expect(emissions).toEqual([
      { itemId: 'item_a', transcript: 'first turn ', isFinal: false },
      { itemId: 'item_a', transcript: 'first turn complete.', isFinal: true },
      { itemId: 'item_a', transcript: 'second', isFinal: false },
    ]);
  });

  it('pushes the final transcript onto the matching ChatMessage exactly once on .completed', () => {
    const chatMessage = new llm.ChatMessage({ role: 'user', content: '', id: 'item_a' });
    const session = createTranscriptSession({ chatItems: { item_a: chatMessage } });

    session.handleConversationItemInputAudioTranscriptionDelta(delta('item_a', 'partial-only'));
    expect(chatMessage.content).toEqual(['']);

    session.handleConversationItemInputAudioTranscriptionCompleted(completed('item_a', 'final.'));
    expect(chatMessage.content).toEqual(['', 'final.']);
  });

  it('emits isFinal:true on .completed even when remoteChatCtx has no matching item', () => {
    const session = createTranscriptSession();
    const emissions: llm.InputTranscriptionCompleted[] = [];
    session.on('input_audio_transcription_completed', (ev) => emissions.push(ev));

    session.handleConversationItemInputAudioTranscriptionDelta(delta('item_a', 'partial'));
    session.handleConversationItemInputAudioTranscriptionCompleted(completed('item_a', 'final.'));

    expect(emissions).toEqual([
      { itemId: 'item_a', transcript: 'partial', isFinal: false },
      { itemId: 'item_a', transcript: 'final.', isFinal: true },
    ]);
    expect(session.inputTranscriptAccumulators.size).toBe(0);
  });

  it('treats .completed as a no-op cleanup when no deltas preceded it (non-streaming STT model)', () => {
    const session = createTranscriptSession({
      chatItems: { item_a: new llm.ChatMessage({ role: 'user', content: '', id: 'item_a' }) },
    });
    const emissions: llm.InputTranscriptionCompleted[] = [];
    session.on('input_audio_transcription_completed', (ev) => emissions.push(ev));

    session.handleConversationItemInputAudioTranscriptionCompleted(
      completed('item_a', 'one-shot whisper-1 transcript'),
    );

    expect(session.inputTranscriptAccumulators.size).toBe(0);
    expect(emissions).toEqual([
      { itemId: 'item_a', transcript: 'one-shot whisper-1 transcript', isFinal: true },
    ]);
  });

  it('skips emission for empty or missing deltas and does not create an accumulator', () => {
    const session = createTranscriptSession();
    const emissions: llm.InputTranscriptionCompleted[] = [];
    session.on('input_audio_transcription_completed', (ev) => emissions.push(ev));

    session.handleConversationItemInputAudioTranscriptionDelta(delta('item_a', ''));
    session.handleConversationItemInputAudioTranscriptionDelta({
      type: 'conversation.item.input_audio_transcription.delta',
      event_id: 'evt_no_delta',
      item_id: 'item_a',
    });
    session.handleConversationItemInputAudioTranscriptionDelta(delta('item_a', 'real'));

    expect(session.inputTranscriptAccumulators.get('item_a')?.get(0)).toBe('real');
    expect(emissions).toEqual([{ itemId: 'item_a', transcript: 'real', isFinal: false }]);
  });

  it('clears the accumulator and emits a closing isFinal:true on transcription failure when partials had streamed', () => {
    const session = createTranscriptSession();
    const emissions: llm.InputTranscriptionCompleted[] = [];
    session.on('input_audio_transcription_completed', (ev) => emissions.push(ev));

    session.handleConversationItemInputAudioTranscriptionDelta(delta('item_a', 'partial '));
    session.handleConversationItemInputAudioTranscriptionDelta(delta('item_a', 'text'));
    session.finalizePartialOnTranscriptionFailure('item_a', 0);

    expect(session.inputTranscriptAccumulators.size).toBe(0);
    expect(emissions).toEqual([
      { itemId: 'item_a', transcript: 'partial ', isFinal: false },
      { itemId: 'item_a', transcript: 'partial text', isFinal: false },
      { itemId: 'item_a', transcript: 'partial text', isFinal: true },
    ]);
  });

  it('emits nothing on transcription failure when no partials had streamed for that item', () => {
    const session = createTranscriptSession();
    const emissions: llm.InputTranscriptionCompleted[] = [];
    session.on('input_audio_transcription_completed', (ev) => emissions.push(ev));

    session.finalizePartialOnTranscriptionFailure('item_a', 0);

    expect(emissions).toEqual([]);
    expect(session.inputTranscriptAccumulators.size).toBe(0);
  });

  it('clears the accumulator when the conversation item is deleted', () => {
    const session = createTranscriptSession();

    session.handleConversationItemInputAudioTranscriptionDelta(delta('item_a', 'partial '));
    session.handleConversationItemInputAudioTranscriptionDelta(delta('item_a', 'more', 1));
    expect(session.inputTranscriptAccumulators.get('item_a')?.size).toBe(2);

    session.handleConversationItemDeleted({
      type: 'conversation.item.deleted',
      event_id: 'evt_del',
      item_id: 'item_a',
    });

    expect(session.inputTranscriptAccumulators.has('item_a')).toBe(false);
  });
});

describe('livekitItemToOpenAIItem', () => {
  describe('message items', () => {
    it('should use output_text type for assistant messages', async () => {
      const assistantMessage = new llm.ChatMessage({
        role: 'assistant',
        content: 'Hello, how can I help you?',
        id: 'test-assistant-msg',
      });

      const result = (await livekitItemToOpenAIItem(assistantMessage)) as api_proto.AssistantItem;

      expect(result.type).toBe('message');
      expect(result.role).toBe('assistant');
      expect(result.content).toHaveLength(1);
      const content = result.content[0]!;
      expect(content.type).toBe('output_text');
      expect((content as api_proto.OutputTextContent).text).toBe('Hello, how can I help you?');
    });

    it('should use input_text type for user messages', async () => {
      const userMessage = new llm.ChatMessage({
        role: 'user',
        content: 'What is the weather like?',
        id: 'test-user-msg',
      });

      const result = (await livekitItemToOpenAIItem(userMessage)) as api_proto.UserItem;

      expect(result.type).toBe('message');
      expect(result.role).toBe('user');
      expect(result.content).toHaveLength(1);
      const content = result.content[0]!;
      expect(content.type).toBe('input_text');
      expect((content as api_proto.InputTextContent).text).toBe('What is the weather like?');
    });

    it('should use input_text type for system messages', async () => {
      const systemMessage = new llm.ChatMessage({
        role: 'system',
        content: 'You are a helpful assistant.',
        id: 'test-system-msg',
      });

      const result = (await livekitItemToOpenAIItem(systemMessage)) as api_proto.UserItem;

      expect(result.type).toBe('message');
      expect(result.role).toBe('system');
      expect(result.content).toHaveLength(1);
      const content = result.content[0]!;
      expect(content.type).toBe('input_text');
    });

    it('should convert developer role to system role', async () => {
      const developerMessage = new llm.ChatMessage({
        role: 'developer',
        content: 'System instructions.',
        id: 'test-developer-msg',
      });

      const result = (await livekitItemToOpenAIItem(developerMessage)) as api_proto.UserItem;

      expect(result.type).toBe('message');
      expect(result.role).toBe('system');
      const content = result.content[0]!;
      expect(content.type).toBe('input_text');
    });

    it('should handle multiple content items for assistant', async () => {
      const multiContentMessage = new llm.ChatMessage({
        role: 'assistant',
        content: ['First part.', 'Second part.'],
        id: 'test-multi-msg',
      });

      const result = (await livekitItemToOpenAIItem(
        multiContentMessage,
      )) as api_proto.AssistantItem;

      expect(result.content).toHaveLength(2);
      const content0 = result.content[0]!;
      const content1 = result.content[1]!;
      expect(content0.type).toBe('output_text');
      expect(content1.type).toBe('output_text');
    });

    it('should convert image content to input_image for user messages', async () => {
      const base64Data =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';
      const imageContent = llm.createImageContent({
        image: `data:image/png;base64,${base64Data}`,
        mimeType: 'image/png',
      });

      const userMessage = new llm.ChatMessage({
        role: 'user',
        content: [imageContent],
        id: 'test-image-msg',
      });

      const result = (await livekitItemToOpenAIItem(userMessage)) as api_proto.UserItem;

      expect(result.type).toBe('message');
      expect(result.role).toBe('user');
      expect(result.content).toHaveLength(1);
      const content = result.content[0]!;
      expect(content.type).toBe('input_image');
      expect((content as api_proto.InputImageContent).image_url).toBe(
        `data:image/png;base64,${base64Data}`,
      );
    });

    it('should ignore image content for assistant messages', async () => {
      const base64Data =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';
      const imageContent = llm.createImageContent({
        image: `data:image/png;base64,${base64Data}`,
        mimeType: 'image/png',
      });

      const assistantMessage = new llm.ChatMessage({
        role: 'assistant',
        content: [imageContent],
        id: 'test-assistant-image-msg',
      });

      const result = (await livekitItemToOpenAIItem(assistantMessage)) as api_proto.AssistantItem;

      expect(result.type).toBe('message');
      expect(result.role).toBe('assistant');
      expect(result.content).toHaveLength(0);
    });

    it('should ignore image content for system messages', async () => {
      const base64Data =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';
      const imageContent = llm.createImageContent({
        image: `data:image/png;base64,${base64Data}`,
        mimeType: 'image/png',
      });

      const systemMessage = new llm.ChatMessage({
        role: 'system',
        content: [imageContent],
        id: 'test-system-image-msg',
      });

      const result = (await livekitItemToOpenAIItem(systemMessage)) as api_proto.SystemItem;

      expect(result.type).toBe('message');
      expect(result.role).toBe('system');
      expect(result.content).toHaveLength(0);
    });

    it('should ignore image content for developer messages mapped to system', async () => {
      const base64Data =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';
      const imageContent = llm.createImageContent({
        image: `data:image/png;base64,${base64Data}`,
        mimeType: 'image/png',
      });

      const developerMessage = new llm.ChatMessage({
        role: 'developer',
        content: [imageContent],
        id: 'test-developer-image-msg',
      });

      const result = (await livekitItemToOpenAIItem(developerMessage)) as api_proto.SystemItem;

      expect(result.type).toBe('message');
      expect(result.role).toBe('system');
      expect(result.content).toHaveLength(0);
    });

    it('should handle mixed text and image content', async () => {
      const base64Data =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';
      const imageContent = llm.createImageContent({
        image: `data:image/png;base64,${base64Data}`,
        mimeType: 'image/png',
      });

      const userMessage = new llm.ChatMessage({
        role: 'user',
        content: ['Describe this image:', imageContent],
        id: 'test-mixed-msg',
      });

      const result = (await livekitItemToOpenAIItem(userMessage)) as api_proto.UserItem;

      expect(result.type).toBe('message');
      expect(result.content).toHaveLength(2);
      expect(result.content[0]!.type).toBe('input_text');
      expect(result.content[1]!.type).toBe('input_image');
    });
  });

  describe('function_call items', () => {
    it('should convert function call items correctly', async () => {
      const functionCall = new llm.FunctionCall({
        callId: 'call-123',
        name: 'get_weather',
        args: '{"location": "San Francisco"}',
        id: 'test-func-call',
      });

      const result = (await livekitItemToOpenAIItem(functionCall)) as api_proto.FunctionCallItem;

      expect(result.type).toBe('function_call');
      expect(result.id).toBe('test-func-call');
      expect(result.call_id).toBe('call-123');
      expect(result.name).toBe('get_weather');
      expect(result.arguments).toBe('{"location": "San Francisco"}');
    });
  });

  describe('function_call_output items', () => {
    it('should convert function call output items correctly', async () => {
      const functionOutput = new llm.FunctionCallOutput({
        callId: 'call-123',
        output: 'The weather in San Francisco is sunny.',
        isError: false,
        id: 'test-func-output',
      });

      const result = (await livekitItemToOpenAIItem(
        functionOutput,
      )) as api_proto.FunctionCallOutputItem;

      expect(result.type).toBe('function_call_output');
      expect(result.id).toBe('test-func-output');
      expect(result.call_id).toBe('call-123');
      expect(result.output).toBe('The weather in San Francisco is sunny.');
    });
  });
});

describe('RealtimeSession chat context update events', () => {
  type ChatCtxUpdateInternals = {
    remoteChatCtx: llm.RemoteChatContext;
    chatCtx: llm.ChatContext;
    createChatCtxUpdateEvents: (
      chatCtx: llm.ChatContext,
    ) => Promise<(api_proto.ConversationItemCreateEvent | api_proto.ConversationItemDeleteEvent)[]>;
  };

  function createChatCtxUpdateSession(remoteItem: llm.ChatMessage): ChatCtxUpdateInternals {
    const session = Object.create(RealtimeSession.prototype) as ChatCtxUpdateInternals;
    session.remoteChatCtx = new llm.RemoteChatContext();
    session.remoteChatCtx.insert(undefined, remoteItem);
    Object.defineProperty(session, 'chatCtx', {
      get() {
        return session.remoteChatCtx.toChatCtx();
      },
    });
    return session;
  }

  it('does not replace updated remote items with empty content', async () => {
    const session = createChatCtxUpdateSession(
      llm.ChatMessage.create({ id: 'item_1', role: 'assistant', content: [] }),
    );

    const events = await session.createChatCtxUpdateEvents(
      new llm.ChatContext([
        llm.ChatMessage.create({ id: 'item_1', role: 'assistant', content: ['hello'] }),
      ]),
    );

    expect(events).toEqual([]);
  });

  it('replaces updated remote text items', async () => {
    const session = createChatCtxUpdateSession(
      llm.ChatMessage.create({ id: 'item_1', role: 'assistant', content: ['old'] }),
    );

    const events = await session.createChatCtxUpdateEvents(
      new llm.ChatContext([
        llm.ChatMessage.create({ id: 'item_1', role: 'assistant', content: ['new'] }),
      ]),
    );

    expect(events.map((event) => event.type)).toEqual([
      'conversation.item.delete',
      'conversation.item.create',
    ]);
    expect((events[0] as api_proto.ConversationItemDeleteEvent).item_id).toBe('item_1');
    expect((events[1] as api_proto.ConversationItemCreateEvent).item.id).toBe('item_1');
  });

  it('ignores session metadata when creating provider events', async () => {
    const existingMessage = llm.ChatMessage.create({
      id: 'item_1',
      role: 'assistant',
      content: ['What is two plus two?'],
    });
    const session = createChatCtxUpdateSession(existingMessage);

    const events = await session.createChatCtxUpdateEvents(
      new llm.ChatContext([
        existingMessage,
        new llm.AgentConfigUpdate({
          id: 'item_config',
          instructions: 'Ask the next math question.',
        }),
        new llm.AgentHandoffItem({
          id: 'item_handoff',
          oldAgentId: 'agent_1',
          newAgentId: 'agent_2',
        }),
        llm.ChatMessage.create({ id: 'item_2', role: 'user', content: ['four'] }),
      ]),
    );

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'conversation.item.create',
      previous_item_id: 'item_1',
      item: { id: 'item_2' },
    });
  });
});

describe('RealtimeSession initial session options', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function queuedEvents(session: llm.RealtimeSession): api_proto.ClientEvent[] {
    return (session as unknown as { messageChannel: { items: api_proto.ClientEvent[] } })
      .messageChannel.items;
  }

  async function sessionUpdateModel(model: RealtimeModel): Promise<string | undefined> {
    const session = model.session();
    const update = queuedEvents(session)[0] as api_proto.SessionUpdateEvent;
    await session.close();
    return update.session.model;
  }

  it('uses the current realtime model by default', async () => {
    stubTaskRuntime();
    const model = new RealtimeModel({ apiKey: 'test-key' });

    expect(model.model).toBe('gpt-realtime-2.1');
    await expect(sessionUpdateModel(model)).resolves.toBe('gpt-realtime-2.1');
  });

  it('preserves the existing Azure session label by default', async () => {
    stubTaskRuntime();
    const azureOptions = {
      azureDeployment: 'my-deployment',
      apiKey: 'test-key',
      baseURL: 'https://example.openai.azure.com/openai',
    };
    const models = [
      RealtimeModel.withAzure(azureOptions),
      new RealtimeModel(azureOptions),
      RealtimeModel.withAzure({ ...azureOptions, apiVersion: '2024-10-01-preview' }),
    ];

    for (const model of models) {
      expect(model.model).toBe('gpt-realtime');
      await expect(sessionUpdateModel(model)).resolves.toBe('gpt-realtime');
    }
  });

  it('preserves an explicit model ID', () => {
    expect(new RealtimeModel({ model: 'gpt-realtime', apiKey: 'test-key' }).model).toBe(
      'gpt-realtime',
    );
  });

  it('includes the current realtime model variants', () => {
    expectTypeOf<'gpt-realtime-2.1'>().toMatchTypeOf<api_proto.RealtimeModels>();
    expectTypeOf<'gpt-realtime-2.1-mini'>().toMatchTypeOf<api_proto.RealtimeModels>();
  });

  it('queues the seeded instructions and tools before the socket connects', () => {
    stubTaskRuntime();

    const tools = new llm.ToolContext([
      llm.tool({ name: 'lookup', description: 'look something up', execute: async () => 'ok' }),
    ]);
    const session = new RealtimeModel({ apiKey: 'test-key' }).session({
      instructions: 'be brief',
      tools,
    });

    const sessionUpdates = queuedEvents(session).filter(
      (ev): ev is api_proto.SessionUpdateEvent => ev.type === 'session.update',
    );
    expect(sessionUpdates).toHaveLength(2);
    expect((sessionUpdates[0]!.session as { instructions?: string }).instructions).toBe('be brief');
    expect(sessionUpdates[1]!.session.tools?.map((tool) => tool.name)).toEqual(['lookup']);
    expect(session.tools.equals(tools)).toBe(true);
  });

  it('queues the seeded chat context through the standard update path', async () => {
    stubTaskRuntime();

    const chatCtx = llm.ChatContext.empty();
    chatCtx.addMessage({ role: 'user', content: 'hi there' });
    const session = new RealtimeModel({ apiKey: 'test-key' }).session({ chatCtx });

    await vi.waitFor(() =>
      expect(queuedEvents(session).some((ev) => ev.type === 'conversation.item.create')).toBe(true),
    );
  });

  it('keeps disabling turn detection alongside the seeded config', () => {
    stubTaskRuntime();

    const session = new RealtimeModel({ apiKey: 'test-key' }).session({
      turnDetectionDisabled: true,
      instructions: 'be brief',
    });

    const update = queuedEvents(session)[0] as api_proto.SessionUpdateEvent;
    expect(JSON.stringify(update.session)).toContain('"turn_detection":null');
    expect((update.session as { instructions?: string }).instructions).toBe('be brief');
  });
});

describe('RealtimeSession.updateOptions', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('emits session.update when toolChoice changes', () => {
    stubTaskRuntime();

    const model = new RealtimeModel({ apiKey: 'test-key' });
    const session = model.session() as unknown as {
      updateOptions: (opts: { toolChoice?: llm.ToolChoice }) => void;
      sendEvent: (event: api_proto.ClientEvent) => void;
    };
    const sendEventSpy = vi.spyOn(session, 'sendEvent');
    sendEventSpy.mockClear();

    session.updateOptions({ toolChoice: 'required' });

    expect(sendEventSpy).toHaveBeenCalledTimes(1);
    expect(sendEventSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'session.update',
        session: expect.objectContaining({
          type: 'realtime',
          tool_choice: 'required',
        }),
      }),
    );
  });

  it('does not emit session.update when toolChoice is unchanged', () => {
    stubTaskRuntime();

    const model = new RealtimeModel({ apiKey: 'test-key' });
    const session = model.session() as unknown as {
      updateOptions: (opts: { toolChoice?: llm.ToolChoice }) => void;
      sendEvent: (event: api_proto.ClientEvent) => void;
    };
    const sendEventSpy = vi.spyOn(session, 'sendEvent');
    sendEventSpy.mockClear();

    session.updateOptions({ toolChoice: 'auto' });

    expect(sendEventSpy).not.toHaveBeenCalled();
  });

  it('keeps toolChoice state isolated across sessions from same model', () => {
    stubTaskRuntime();

    const model = new RealtimeModel({ apiKey: 'test-key' });
    const sessionA = model.session() as unknown as {
      updateOptions: (opts: { toolChoice?: llm.ToolChoice }) => void;
      sendEvent: (event: api_proto.ClientEvent) => void;
      _options: { toolChoice?: llm.ToolChoice };
    };
    const sessionB = model.session() as unknown as {
      updateOptions: (opts: { toolChoice?: llm.ToolChoice }) => void;
      sendEvent: (event: api_proto.ClientEvent) => void;
      _options: { toolChoice?: llm.ToolChoice };
    };

    const sendEventSpyA = vi.spyOn(sessionA, 'sendEvent');
    const sendEventSpyB = vi.spyOn(sessionB, 'sendEvent');
    sendEventSpyA.mockClear();
    sendEventSpyB.mockClear();

    sessionA.updateOptions({ toolChoice: 'required' });

    expect(sessionA._options.toolChoice).toBe('required');
    expect(sessionB._options.toolChoice).toBe('auto');
    expect(sendEventSpyA).toHaveBeenCalledTimes(1);
    expect(sendEventSpyB).toHaveBeenCalledTimes(0);

    sessionB.updateOptions({ toolChoice: 'required' });
    expect(sendEventSpyB).toHaveBeenCalledTimes(1);
  });

  it('still resets toolChoice to auto when undefined is explicitly provided', () => {
    stubTaskRuntime();
    const session = new RealtimeModel({ apiKey: 'fake', toolChoice: 'required' }).session();
    const sent = vi.spyOn(session, 'sendEvent');

    session.updateOptions({ toolChoice: undefined });

    expect(sent).toHaveBeenCalledWith(
      expect.objectContaining({ session: { type: 'realtime', tool_choice: 'auto' } }),
    );
  });

  it('snapshots initial and updated VAD settings, including queued events', () => {
    stubTaskRuntime();
    const initial: api_proto.TurnDetectionType = { type: 'server_vad', threshold: 0.5 };
    const sent = vi.spyOn(RealtimeSession.prototype, 'sendEvent');
    const session = new RealtimeModel({ apiKey: 'fake', turnDetection: initial }).session();
    initial.threshold = 0.9;
    expect(sent.mock.calls[0]![0]).toMatchObject({
      session: { audio: { input: { turn_detection: { threshold: 0.5 } } } },
    });

    const config: api_proto.TurnDetectionType = { type: 'server_vad', create_response: true };
    session.updateOptions({ turnDetection: config });
    const queued = sent.mock.calls.at(-1)![0];
    config.create_response = false;
    expect(queued).toMatchObject({
      session: { audio: { input: { turn_detection: { create_response: true } } } },
    });
    session.updateOptions({ turnDetection: config });
    expect(sent).toHaveBeenCalledTimes(3);
    expect(sent.mock.calls.at(-1)![0]).toMatchObject({
      session: { audio: { input: { turn_detection: { create_response: false } } } },
    });
    config.create_response = true;
    const reconnect = Reflect.apply(Reflect.get(session, 'createSessionUpdateEvent'), session, []);
    expect(reconnect).toMatchObject({
      session: { audio: { input: { turn_detection: { create_response: false } } } },
    });
  });

  it.each([
    { speed: 0.8 },
    { turnDetection: { type: 'server_vad', create_response: false } },
    { turnDetection: { type: 'server_vad', interrupt_response: false } },
    { turnDetection: { type: 'semantic_vad' } },
  ] as const)('rejects unsupported Azure 2024 preview options atomically (%j)', (options) => {
    stubTaskRuntime();
    const session = new RealtimeModel({
      apiKey: 'fake',
      baseURL: 'ws://127.0.0.1',
      azureDeployment: 'test',
      apiVersion: '2024-10-01-preview',
      speed: 1,
      toolChoice: 'required',
      turnDetection: { type: 'server_vad', threshold: 0.5 },
    }).session();
    const sent = vi.spyOn(session, 'sendEvent');
    expect(() => session.updateOptions({ toolChoice: 'none', ...options })).toThrow(
      '2024-10-01-preview',
    );
    expect(sent).not.toHaveBeenCalled();
    const reconnect = Reflect.apply(Reflect.get(session, 'createSessionUpdateEvent'), session, []);
    expect(reconnect).toMatchObject({
      session: { speed: 1, tool_choice: 'required', turn_detection: { threshold: 0.5 } },
    });
  });

  it.each(['model', 'session', 'update'] as const)(
    'rejects turn-detection enable/disable transitions before changing other options (%s)',
    (disabledAt) => {
      stubTaskRuntime();
      const model = new RealtimeModel({
        apiKey: 'fake',
        speed: 1,
        toolChoice: 'required',
        ...(disabledAt === 'model' ? { turnDetection: null } : {}),
      });
      const session = model.session({ turnDetectionDisabled: disabledAt === 'session' });
      const sent = vi.spyOn(session, 'sendEvent');
      expect(() =>
        Reflect.apply(session.updateOptions, session, [
          {
            speed: 0.8,
            turnDetection: disabledAt === 'update' ? null : { type: 'server_vad' },
          },
        ]),
      ).toThrow('create a new session');
      expect(sent).not.toHaveBeenCalled();
      session.updateOptions({ speed: 0.8 });
      expect(sent).toHaveBeenCalledWith(
        expect.objectContaining({
          session: { type: 'realtime', audio: { output: { speed: 0.8 } } },
        }),
      );
    },
  );
});

describe('processBaseURL', () => {
  it('upgrades https baseURL to wss and appends /realtime with model', () => {
    const url = new URL(
      processBaseURL({
        baseURL: 'https://gateway.example.com/v1',
        model: 'gpt-4o-realtime-preview',
        isAzure: false,
      }),
    );

    expect(url.protocol).toBe('wss:');
    expect(url.host).toBe('gateway.example.com');
    expect(url.pathname).toBe('/v1/realtime');
    expect(url.searchParams.get('model')).toBe('gpt-4o-realtime-preview');
  });

  it('downgrades http baseURL to ws (not wss)', () => {
    const url = new URL(
      processBaseURL({
        baseURL: 'http://gateway.example.com/v1',
        model: 'gpt-4o-realtime-preview',
        isAzure: false,
      }),
    );

    expect(url.protocol).toBe('ws:');
    expect(url.host).toBe('gateway.example.com');
    expect(url.pathname).toBe('/v1/realtime');
    expect(url.searchParams.get('model')).toBe('gpt-4o-realtime-preview');
  });

  it('passes through an already-wss baseURL unchanged', () => {
    const url = new URL(
      processBaseURL({
        baseURL: 'wss://gateway.example.com/v1',
        model: 'gpt-4o-realtime-preview',
        isAzure: false,
      }),
    );

    expect(url.protocol).toBe('wss:');
    expect(url.pathname).toBe('/v1/realtime');
  });

  it('preserves custom wss baseURL paths and query params while adding model', () => {
    expect(
      processBaseURL({
        baseURL: 'wss://livekit.ai/voice/v1/chat/voice?client=oai&enable_noise_suppression=true',
        model: 'gpt-4',
        isAzure: false,
      }),
    ).toBe(
      'wss://livekit.ai/voice/v1/chat/voice?client=oai&enable_noise_suppression=true&model=gpt-4',
    );
  });

  it('passes through an already-ws baseURL unchanged', () => {
    const url = new URL(
      processBaseURL({
        baseURL: 'ws://gateway.example.com/v1',
        model: 'gpt-4o-realtime-preview',
        isAzure: false,
      }),
    );

    expect(url.protocol).toBe('ws:');
    expect(url.pathname).toBe('/v1/realtime');
  });
});

type FunctionCallServerConnection = {
  socket: WebSocket;
  created: api_proto.ItemResource[];
  updates: api_proto.SessionUpdateEvent[];
};

async function startFunctionCallServer(
  args: string,
  options: { dropOnOutput?: boolean } = {},
): Promise<{ server: WebSocketServer; connections: FunctionCallServerConnection[]; url: string }> {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (typeof address === 'string' || address === null) {
    throw new Error('expected websocket server to listen on a TCP port');
  }

  const connections: FunctionCallServerConnection[] = [];
  server.on('connection', (socket) => {
    const connection: FunctionCallServerConnection = { socket, created: [], updates: [] };
    connections.push(connection);
    let previousItemId: string | null = null;

    socket.send(JSON.stringify({ type: 'session.created', event_id: 'ev_session', session: {} }));
    socket.on('message', (data) => {
      const event = JSON.parse(data.toString()) as api_proto.ClientEvent;
      if (event.type === 'session.update') connection.updates.push(event);
      if (event.type === 'conversation.item.create') {
        const item = event.item as api_proto.ItemResource;
        connection.created.push(item);
        if (
          options.dropOnOutput &&
          connections.length === 1 &&
          item.type === 'function_call_output'
        ) {
          socket.close();
          return;
        }
        socket.send(
          JSON.stringify({
            type: 'conversation.item.added',
            event_id: `ev_${item.id}`,
            previous_item_id: previousItemId,
            item,
          }),
        );
        previousItemId = item.id;
      } else if (event.type === 'response.create') {
        const response = {
          id: 'resp_1',
          object: 'realtime.response',
          status: 'in_progress',
          output: [],
          metadata: event.response?.metadata,
        };
        const call: api_proto.FunctionCallItem = {
          id: 'item_call',
          object: 'realtime.item',
          type: 'function_call',
          call_id: 'call_1',
          name: 'weather',
          arguments: '',
        };
        const doneCall = { ...call, status: 'completed', arguments: args };
        const serverEvents = [
          { type: 'response.created', response },
          {
            type: 'response.output_item.added',
            response_id: 'resp_1',
            output_index: 0,
            item: call,
          },
          {
            type: 'conversation.item.added',
            previous_item_id: previousItemId,
            item: call,
          },
          {
            type: 'response.output_item.done',
            response_id: 'resp_1',
            output_index: 0,
            item: doneCall,
          },
          {
            type: 'response.done',
            response: { ...response, status: 'completed', output: [doneCall] },
          },
        ];
        for (const serverEvent of serverEvents) {
          socket.send(JSON.stringify({ event_id: `ev_${serverEvent.type}`, ...serverEvent }));
        }
        previousItemId = call.id;
      }
    });
  });

  return {
    server,
    connections,
    url: `ws://127.0.0.1:${address.port}/v1`,
  };
}

async function callWeather(session: RealtimeSession, args: string): Promise<llm.ChatContext> {
  const chatCtx = llm.ChatContext.empty();
  chatCtx.addMessage({
    role: 'user',
    content: "what's the weather in Tokyo?",
    id: 'item_user',
  });
  await session.updateChatCtx(chatCtx);

  const generation = await session.generateReply();
  const calls: llm.FunctionCall[] = [];
  for await (const call of generation.functionStream) calls.push(call);
  expect(calls.map((call) => call.args)).toEqual([args]);

  const updatedChatCtx = session.chatCtx.copy();
  updatedChatCtx.items.push(
    new llm.FunctionCallOutput({
      id: 'item_output',
      callId: 'call_1',
      name: 'weather',
      output: 'sunny',
      isError: false,
    }),
  );
  return updatedChatCtx;
}

const replayedCall = [
  ['message', undefined],
  ['function_call', 'call_1'],
  ['function_call_output', 'call_1'],
];

it('replays function calls with their outputs on reconnect', async () => {
  const args = '{"city": "Tokyo"}';
  const { server, connections, url } = await startFunctionCallServer(args);
  const model = new RealtimeModel({ apiKey: 'fake', baseURL: url, modalities: ['text'] });
  const session = model.session();
  try {
    const chatCtx = await callWeather(session, args);
    await session.updateChatCtx(chatCtx);

    connections[0]!.socket.close();
    await vi.waitFor(() => expect(connections[1]?.created).toHaveLength(3), { timeout: 5_000 });

    const replayed = connections[1]!.created;
    expect(
      replayed.map((item) => [item.type, 'call_id' in item ? item.call_id : undefined]),
    ).toEqual(replayedCall);
    expect((replayed[1] as api_proto.FunctionCallItem).arguments).toBe(args);
  } finally {
    connections.forEach(({ socket }) => socket.terminate());
    await session.close();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

it('recreates an item the lost connection never confirmed', async () => {
  const args = '{"city": "Tokyo"}';
  const { server, connections, url } = await startFunctionCallServer(args, {
    dropOnOutput: true,
  });
  const model = new RealtimeModel({ apiKey: 'fake', baseURL: url, modalities: ['text'] });
  const session = model.session();
  try {
    const chatCtx = await callWeather(session, args);
    await session.updateChatCtx(chatCtx);

    expect(connections).toHaveLength(2);
    const recreated = connections[1]!.created;
    expect(
      recreated.map((item) => [item.type, 'call_id' in item ? item.call_id : undefined]),
    ).toEqual(replayedCall);
    expect(session.chatCtx.getById('item_output')).toBeDefined();
  } finally {
    connections.forEach(({ socket }) => socket.terminate());
    await session.close();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

describe('RealtimeSession input audio', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function audioSession() {
    stubTaskRuntime();
    const session = new RealtimeModel({ apiKey: 'test-key' }).session();
    const sent: api_proto.ClientEvent[] = [];
    session.sendEvent = (event) => sent.push(event);
    return { session, sent };
  }

  function frames(value: number, ms: number, sampleRate = 24000, channels = 1): AudioFrame[] {
    const samples = sampleRate / 100;
    return Array.from(
      { length: ms / 10 },
      () =>
        new AudioFrame(
          new Int16Array(samples * channels).fill(value),
          sampleRate,
          channels,
          samples,
        ),
    );
  }

  function appended(events: api_proto.ClientEvent[]): Int16Array {
    const bytes = Buffer.concat(
      events
        .filter((event) => event.type === 'input_audio_buffer.append')
        .map((event) => Buffer.from(event.audio, 'base64')),
    );
    return new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2);
  }

  it('commits the partial frame with its turn', async () => {
    const { session, sent } = audioSession();
    frames(1, 250).forEach((frame) => session.pushAudio(frame));
    await session.commitAudio();

    const commit = sent.findIndex((event) => event.type === 'input_audio_buffer.commit');
    expect(commit).toBeGreaterThan(-1);
    expect(appended(sent.slice(0, commit))).toHaveLength(6000);
  });

  it('drops buffered audio on clear', async () => {
    const { session, sent } = audioSession();
    frames(1, 250).forEach((frame) => session.pushAudio(frame));
    await session.clearAudio();
    const cleared = sent.length;
    frames(2, 200).forEach((frame) => session.pushAudio(frame));

    expect(appended(sent.slice(cleared)).every((sample) => sample === 2)).toBe(true);
  });

  it('resamples input to 24 kHz', async () => {
    const { session, sent } = audioSession();
    frames(1000, 500, 48000).forEach((frame) => session.pushAudio(frame));
    await session.commitAudio();

    const samples = appended(sent).length;
    expect(samples).toBeLessThanOrEqual(12000);
    expect(samples).toBeGreaterThan(9600);
  });

  it('mixes stereo input to mono', async () => {
    const { session, sent } = audioSession();
    for (const frame of frames(0, 200, 24000, 2)) {
      for (let i = 0; i < frame.data.length; i += 2) {
        frame.data[i] = 100;
        frame.data[i + 1] = 300;
      }
      session.pushAudio(frame);
    }
    await session.commitAudio();

    const samples = appended(sent);
    expect(samples).toHaveLength(4800);
    expect(samples.every((sample) => sample === 200)).toBe(true);
  });
});

it('retries a failed WebSocket handshake', async () => {
  let handshakes = 0;
  const server = new WebSocketServer({
    host: '127.0.0.1',
    port: 0,
    verifyClient: (_info, done) => done(handshakes++ > 0, 503),
  });
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const connected = once(server, 'connection');

  const session = new RealtimeModel({
    apiKey: 'test-key',
    baseURL: `http://127.0.0.1:${port}/v1`,
    connOptions: { maxRetry: 3, retryIntervalMs: 10, timeoutMs: 5000 },
  }).session();
  const errors: llm.RealtimeModelError[] = [];
  session.on('error', (error) => errors.push(error));
  const reconnected = vi.fn();
  session.on('session_reconnected', reconnected);
  try {
    await connected;
    expect(handshakes).toBe(2);
    expect(errors.map((error) => error.recoverable)).toEqual([true]);
    // nothing reached the server, so there is nothing to replay
    expect(reconnected).not.toHaveBeenCalled();
  } finally {
    await session.close();
    server.clients.forEach((socket) => socket.terminate());
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

it.each([
  { name: 'OpenAI GA', azureDeployment: undefined, apiVersion: undefined },
  { name: 'Azure GA', azureDeployment: 'test', apiVersion: undefined },
  { name: 'Azure preview', azureDeployment: 'test', apiVersion: '2024-10-01-preview' },
])(
  'updates and restores session options across reconnects ($name)',
  async ({ azureDeployment, apiVersion }) => {
    const { server, connections, url } = await startFunctionCallServer('');
    const legacy = apiVersion !== undefined;
    const original: api_proto.TurnDetectionType = legacy
      ? { type: 'server_vad', threshold: 0.5, silence_duration_ms: 200 }
      : { type: 'server_vad', create_response: true, interrupt_response: true };
    const paused: api_proto.TurnDetectionType = legacy
      ? { ...original, threshold: 0.8 }
      : { ...original, create_response: false };
    const model = new RealtimeModel({
      apiKey: 'fake',
      baseURL: url,
      azureDeployment,
      apiVersion,
      toolChoice: 'required',
      speed: legacy ? undefined : 1,
      turnDetection: original,
    });
    const session = model.session({ instructions: 'primary' });
    const sessions = [session];
    const audioOptions = (speed: number, turnDetection: api_proto.TurnDetectionType) =>
      legacy
        ? { turn_detection: turnDetection }
        : { audio: { input: { turn_detection: turnDetection }, output: { speed } } };
    try {
      await vi.waitFor(() => expect(connections[0]?.updates).toHaveLength(1));
      const first = connections[0]!;
      session.updateOptions({ ...(legacy ? {} : { speed: 0.8 }), turnDetection: paused });
      await session.updateInstructions('updated');
      await vi.waitFor(() => expect(first.updates.at(-1)?.session.instructions).toBe('updated'));
      expect(first.updates.slice(1, -1).map((event) => event.session)).toEqual([
        { ...(!legacy && { type: 'realtime' }), ...audioOptions(0.8, paused) },
      ]);

      const before = first.updates.length;
      session.updateOptions({});
      await session.updateInstructions('unchanged');
      await vi.waitFor(() => expect(first.updates.at(-1)?.session.instructions).toBe('unchanged'));
      expect(first.updates).toHaveLength(before + 1);

      const sibling = model.session({ instructions: 'sibling' });
      sessions.push(sibling);
      await vi.waitFor(() => expect(connections[1]?.updates).toHaveLength(1));
      expect(connections[1]!.updates[0]!.session).toMatchObject({
        ...audioOptions(1, original),
        tool_choice: 'required',
      });

      first.socket.close();
      await vi.waitFor(() => expect(connections[2]?.updates).toHaveLength(1));
      const reconnected = connections[2]!;
      expect(reconnected.updates[0]!.session).toMatchObject({
        ...audioOptions(0.8, paused),
        tool_choice: 'required',
        instructions: 'unchanged',
      });

      session.updateOptions({ turnDetection: original });
      await session.updateInstructions('restored');
      await vi.waitFor(() =>
        expect(reconnected.updates.at(-1)?.session.instructions).toBe('restored'),
      );
      expect(reconnected.updates.slice(1, -1).map((event) => event.session)).toEqual([
        legacy
          ? { turn_detection: original }
          : { type: 'realtime', audio: { input: { turn_detection: original } } },
      ]);
      expect(connections[1]!.updates).toHaveLength(1);

      reconnected.socket.close();
      await vi.waitFor(() => expect(connections[3]?.updates).toHaveLength(1));
      expect(connections[3]!.updates[0]!.session).toMatchObject({
        ...audioOptions(0.8, original),
        tool_choice: 'required',
      });
    } finally {
      connections.forEach(({ socket }) => socket.terminate());
      await Promise.all(sessions.map((active) => active.close()));
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  },
);

it.each([undefined, 'required'] as const)(
  'retries speed and accompanying tool choice after a response rejects them (%s)',
  async (toolChoice) => {
    const { server, connections, url } = await startFunctionCallServer('');
    const session = new RealtimeModel({ apiKey: 'fake', baseURL: url, speed: 1 }).session();
    const options = { speed: 0.8, ...(toolChoice === undefined ? {} : { toolChoice }) };
    try {
      await vi.waitFor(() => expect(connections[0]?.updates).toHaveLength(1));
      const connection = connections[0]!;
      const response = { id: 'speed_test', status: 'in_progress', output: [] };
      const started = once(session, 'generation_created');
      connection.socket.send(JSON.stringify({ type: 'response.created', response }));
      await started;
      session.updateOptions(options);
      await vi.waitFor(() => expect(connection.updates).toHaveLength(2));
      const rejected = once(session, 'error');
      connection.socket.send(
        JSON.stringify({
          type: 'error',
          error: {
            type: 'invalid_request_error',
            code: 'invalid_parameter',
            message: 'Cannot change speed during a response',
            event_id: connection.updates[1]!.event_id,
          },
        }),
      );
      await rejected;
      const finished = once(session, 'metrics_collected');
      connection.socket.send(
        JSON.stringify({
          type: 'response.done',
          response: { ...response, status: 'completed' },
        }),
      );
      await finished;
      session.updateOptions(options);
      await session.updateInstructions('retried');
      await vi.waitFor(() =>
        expect(connection.updates.at(-1)?.session.instructions).toBe('retried'),
      );
      expect(connection.updates.slice(1, -1).map((event) => event.session)).toEqual([
        {
          type: 'realtime',
          audio: { output: { speed: 0.8 } },
          ...(toolChoice === undefined ? {} : { tool_choice: toolChoice }),
        },
        {
          type: 'realtime',
          audio: { output: { speed: 0.8 } },
          ...(toolChoice === undefined ? {} : { tool_choice: toolChoice }),
        },
      ]);
    } finally {
      connections.forEach(({ socket }) => socket.terminate());
      await session.close();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  },
);
