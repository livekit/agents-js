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
import { Agent } from '../voice/agent.js';
import { AgentSession } from '../voice/agent_session.js';
import { AgentSessionEventTypes, type UserInputTranscribedEvent } from '../voice/events.js';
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
      handleConversationItemInputAudioTranscriptionFailed: (
        event: apiProto.ConversationItemInputAudioTranscriptionFailedEvent,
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

  describe('hosted xAI discarded response flushing', () => {
    type Internals = {
      currentGeneration?: ResponseGeneration | DiscardedGeneration;
      discardedEventIds: Set<string>;
      itemDeleteFutures: Record<string, Future>;
      handleConversationItemCreated: (event: apiProto.ConversationItemCreatedEvent) => void;
      handleConversationItemInputAudioTranscriptionCompleted: (
        event: apiProto.ConversationItemInputAudioTranscriptionCompletedEvent,
      ) => void;
      handleConversationItemInputAudioTranscriptionFailed: (
        event: apiProto.ConversationItemInputAudioTranscriptionFailedEvent,
      ) => void;
      handleInputAudioBufferSpeechStarted: (
        event: apiProto.InputAudioBufferSpeechStartedEvent,
      ) => void;
      handleResponseAudioDelta: (event: apiProto.ResponseAudioDeltaEvent) => void;
      handleResponseCreated: (event: apiProto.ResponseCreatedEvent) => void;
      handleResponseOutputItemAdded: (event: apiProto.ResponseOutputItemAddedEvent) => void;
      handleResponseTextDelta: (event: apiProto.ResponseTextDeltaEvent) => void;
      interrupt: () => Promise<void>;
      remoteChatCtx: llm.RemoteChatContext;
      resetInputTurnState: () => void;
    };

    function makeSession(model: string) {
      stubTaskRuntime();
      const realtimeSession = new RealtimeModel({
        model,
        apiKey: 'key',
        apiSecret: 'secret',
      }).session();
      const session = realtimeSession as unknown as Internals;
      const finals: [string, string][] = [];
      realtimeSession.on('input_audio_transcription_completed', (event) => {
        if (event.isFinal) finals.push([event.itemId, event.transcript]);
      });

      const transcript = (
        text: string,
        itemId = 'item_1',
        status: 'completed' | 'in_progress' = 'completed',
      ) =>
        session.handleConversationItemInputAudioTranscriptionCompleted({
          type: 'conversation.item.input_audio_transcription.completed',
          event_id: 'evt',
          item_id: itemId,
          content_index: 0,
          transcript: text,
          status,
        });
      const commit = (text: string, itemId = 'item_1') => transcript(text, itemId, 'completed');
      const clientEvent = (event: Record<string, unknown>) => {
        realtimeSession.emit('openai_client_event_queued', event);
      };
      const commitAudio = (eventId?: string) =>
        clientEvent({
          type: 'input_audio_buffer.commit',
          ...(eventId ? { event_id: eventId } : {}),
        });
      const serverEvent = (event: Record<string, unknown>) => {
        realtimeSession.emit('openai_server_event_received', event);
      };
      const userAudioItemCreated = (itemId: string) =>
        session.handleConversationItemCreated({
          type: 'conversation.item.created',
          event_id: 'evt',
          previous_item_id: '',
          item: {
            id: itemId,
            object: 'realtime.item',
            type: 'message',
            role: 'user',
            content: [{ type: 'input_audio', audio: '' }],
          },
        } as unknown as apiProto.ConversationItemCreatedEvent);
      const requestResponse = (clientEventId: string) =>
        clientEvent({
          type: 'response.create',
          event_id: clientEventId,
          response: { metadata: { client_event_id: clientEventId } },
        });
      const responseCreated = (clientEventId?: string, responseId = 'resp', discard = true) => {
        if (clientEventId && discard) session.discardedEventIds.add(clientEventId);
        session.handleResponseCreated({
          type: 'response.created',
          event_id: 'evt',
          response: {
            id: responseId,
            object: 'realtime.response',
            status: 'in_progress',
            status_details: 'in_progress',
            output: [],
            ...(clientEventId ? { metadata: { client_event_id: clientEventId } } : {}),
          },
        });
        if (!discard) {
          session.handleResponseOutputItemAdded({
            type: 'response.output_item.added',
            event_id: 'evt',
            response_id: responseId,
            output_index: 0,
            item: {
              id: 'reply',
              object: 'realtime.item',
              type: 'message',
              status: 'in_progress',
              role: 'assistant',
              content: [],
            },
          } as unknown as apiProto.ResponseOutputItemAddedEvent);
        }
      };
      const speechStarted = (itemId = 'item_1') =>
        session.handleInputAudioBufferSpeechStarted({
          type: 'input_audio_buffer.speech_started',
          event_id: 'evt',
          item_id: itemId,
          audio_start_ms: 0,
        });
      const agentSpeaks = (responseId = 'resp') =>
        session.handleResponseAudioDelta({
          type: 'response.audio.delta',
          event_id: 'evt',
          item_id: 'reply',
          response_id: responseId,
          output_index: 0,
          content_index: 0,
          delta: '',
        });

      return {
        realtimeSession,
        session,
        finals,
        transcript,
        commit,
        clientEvent,
        commitAudio,
        serverEvent,
        userAudioItemCreated,
        requestResponse,
        responseCreated,
        speechStarted,
        agentSpeaks,
      };
    }

    it('flushes a pending hosted xAI transcript when a response is discarded and ignores stale deltas', () => {
      const {
        session,
        finals,
        userAudioItemCreated,
        commit,
        responseCreated,
        speechStarted,
        agentSpeaks,
      } = makeSession('xai/grok-voice-3.0');

      userAudioItemCreated('item_1');
      commit('hello there', 'item_1');
      expect(finals).toEqual([]);

      responseCreated('discarded_reply', 'resp_1');
      expect(finals).toEqual([['item_1', 'hello there']]);
      expect((session.remoteChatCtx.get('item_1')?.item as llm.ChatMessage).content).toEqual([
        'hello there',
      ]);

      // A stale delta from the discarded response must not flush a newer held turn.
      speechStarted('item_2');
      commit('second turn', 'item_2');
      agentSpeaks('resp_1');
      expect(finals).toEqual([['item_1', 'hello there']]);

      // A delta for a newly created active response does flush the newer held turn.
      responseCreated(undefined, 'resp_2', false);
      agentSpeaks('resp_2');
      expect(finals).toEqual([
        ['item_1', 'hello there'],
        ['item_2', 'second turn'],
      ]);
    });

    it('flushes a stable held turn when interrupting an already-created silent response', async () => {
      const autoReply = makeSession('xai/grok-voice-3.0');
      autoReply.speechStarted('item_1');
      autoReply.commit('hang on', 'item_1');
      autoReply.responseCreated(undefined, 'resp_1', false);
      await autoReply.session.interrupt();
      expect(autoReply.finals).toEqual([['item_1', 'hang on']]);

      // Late delta from the interrupted response must not flush a newer held turn.
      autoReply.speechStarted('item_2');
      autoReply.commit('next turn', 'item_2');
      autoReply.agentSpeaks('resp_1');
      expect(autoReply.finals).toEqual([['item_1', 'hang on']]);

      // Interrupting a manual reply created before transcription finishes flushes on completion.
      const lateCompletion = makeSession('xai/grok-voice-3.0');
      lateCompletion.commitAudio();
      lateCompletion.serverEvent({ type: 'input_audio_buffer.committed', item_id: 'item_1' });
      lateCompletion.requestResponse('req_1');
      lateCompletion.responseCreated('req_1', 'resp_1', false);
      await lateCompletion.session.interrupt();
      expect(lateCompletion.finals).toEqual([]);
      lateCompletion.commit('finished after interrupt', 'item_1');
      expect(lateCompletion.finals).toEqual([['item_1', 'finished after interrupt']]);

      // Interrupting after same-item speech resumes does not flush prematurely.
      const resumed = makeSession('xai/grok-voice-3.0');
      resumed.speechStarted('item_1');
      resumed.commit('hang on', 'item_1');
      resumed.responseCreated(undefined, 'resp_1', false);
      resumed.speechStarted('item_1');
      await resumed.session.interrupt();
      expect(resumed.finals).toEqual([]);

      // A throwing final-transcript listener during interrupt() still cleans up the generation.
      const throwing = makeSession('xai/grok-voice-3.0');
      throwing.speechStarted('item_1');
      throwing.commit('hang on', 'item_1');
      throwing.responseCreated(undefined, 'resp_1', false);
      const genBefore = throwing.session.currentGeneration as ResponseGeneration;
      throwing.realtimeSession.on('input_audio_transcription_completed', (ev) => {
        if (ev.isFinal) throw new Error('listener boom');
      });
      await expect(throwing.session.interrupt()).resolves.toBeUndefined();
      expect(genBefore._doneFut.done).toBe(true);
      expect(throwing.session.currentGeneration).toBeInstanceOf(DiscardedGeneration);
      expect(throwing.finals).toEqual([['item_1', 'hang on']]);
    });

    it('flushes a fallback completion when a resumed revision fails without a newer delta in either event order', () => {
      // Order 1: discarded response.created first, then transcription.failed.
      const discardFirst = makeSession('xai/grok-voice-3.0');
      discardFirst.commit('hello', 'item_1');
      discardFirst.speechStarted('item_1');
      discardFirst.serverEvent({
        type: 'conversation.item.input_audio_transcription.updated',
        item_id: 'item_1',
        transcript: 'hello more',
      });
      discardFirst.requestResponse('req_1');
      discardFirst.responseCreated('req_1', 'resp_1');
      expect(discardFirst.finals).toEqual([]);
      discardFirst.session.handleConversationItemInputAudioTranscriptionFailed({
        type: 'conversation.item.input_audio_transcription.failed',
        event_id: 'evt',
        item_id: 'item_1',
        content_index: 0,
        error: { type: 'server_error', code: 'failed', message: 'boom', param: null },
      });
      expect(discardFirst.finals).toEqual([['item_1', 'hello']]);

      // Order 2: transcription.failed first, then discarded response.created.
      const failFirst = makeSession('xai/grok-voice-3.0');
      failFirst.commit('hello', 'item_1');
      failFirst.speechStarted('item_1');
      failFirst.serverEvent({
        type: 'conversation.item.input_audio_transcription.updated',
        item_id: 'item_1',
        transcript: 'hello more',
      });
      failFirst.requestResponse('req_1');
      failFirst.session.handleConversationItemInputAudioTranscriptionFailed({
        type: 'conversation.item.input_audio_transcription.failed',
        event_id: 'evt',
        item_id: 'item_1',
        content_index: 0,
        error: { type: 'server_error', code: 'failed', message: 'boom', param: null },
      });
      expect(failFirst.finals).toEqual([]);
      failFirst.responseCreated('req_1', 'resp_1');
      expect(failFirst.finals).toEqual([['item_1', 'hello']]);
    });

    it('reconciles interim transcription before manual commit without corrupting the next turn', () => {
      const {
        finals,
        commitAudio,
        serverEvent,
        commit,
        requestResponse,
        responseCreated,
        agentSpeaks,
      } = makeSession('xai/grok-voice-3.0');

      serverEvent({
        type: 'conversation.item.input_audio_transcription.updated',
        item_id: 'item_1',
        transcript: 'hel',
      });
      commitAudio();
      serverEvent({ type: 'input_audio_buffer.committed', item_id: 'item_1' });
      commit('hello', 'item_1');
      requestResponse('req_1');
      responseCreated('req_1', 'resp_1');
      expect(finals).toEqual([['item_1', 'hello']]);

      // Next manually committed turn must NOT inherit a stale discarded epoch.
      commitAudio();
      serverEvent({ type: 'input_audio_buffer.committed', item_id: 'item_2' });
      commit('second turn', 'item_2');
      expect(finals).toEqual([['item_1', 'hello']]);

      responseCreated(undefined, 'resp_2', false);
      agentSpeaks('resp_2');
      expect(finals).toEqual([
        ['item_1', 'hello'],
        ['item_2', 'second turn'],
      ]);

      // Also works if completed(A) arrives before committed(A) and item.created(A),
      // and a delayed committed(A) arriving after commitAudio(B) does not steal B's commit.
      const earlyCompleted = makeSession('xai/grok-voice-3.0');
      earlyCompleted.serverEvent({
        type: 'conversation.item.input_audio_transcription.updated',
        item_id: 'item_a',
        transcript: 'hel',
      });
      earlyCompleted.commitAudio();
      earlyCompleted.commit('hello', 'item_a');
      earlyCompleted.requestResponse('req_a');
      earlyCompleted.responseCreated('req_a', 'resp_a');
      expect(earlyCompleted.finals).toEqual([['item_a', 'hello']]);

      earlyCompleted.commitAudio();
      // Delayed committed(A) must NOT consume B's manual commit.
      earlyCompleted.serverEvent({ type: 'input_audio_buffer.committed', item_id: 'item_a' });
      earlyCompleted.serverEvent({ type: 'input_audio_buffer.committed', item_id: 'item_b' });
      earlyCompleted.commit('next turn', 'item_b');
      expect(earlyCompleted.finals).toEqual([['item_a', 'hello']]);
      earlyCompleted.requestResponse('req_b');
      earlyCompleted.responseCreated('req_b', 'resp_b');
      expect(earlyCompleted.finals).toEqual([
        ['item_a', 'hello'],
        ['item_b', 'next turn'],
      ]);

      // Resumed revision failing before committed(A) reconciles the manual commit in both orders.
      const failedBeforeAck = makeSession('xai/grok-voice-3.0');
      failedBeforeAck.commit('hello', 'item_a');
      failedBeforeAck.speechStarted('item_a');
      failedBeforeAck.serverEvent({
        type: 'conversation.item.input_audio_transcription.updated',
        item_id: 'item_a',
        transcript: 'hello more',
      });
      failedBeforeAck.commitAudio();
      failedBeforeAck.requestResponse('req_a');
      failedBeforeAck.responseCreated('req_a', 'resp_a');
      failedBeforeAck.session.handleConversationItemInputAudioTranscriptionFailed({
        type: 'conversation.item.input_audio_transcription.failed',
        event_id: 'evt',
        item_id: 'item_a',
        content_index: 0,
        error: { type: 'server_error', code: 'failed', message: 'boom', param: null },
      });
      expect(failedBeforeAck.finals).toEqual([['item_a', 'hello']]);

      failedBeforeAck.commitAudio();
      failedBeforeAck.serverEvent({ type: 'input_audio_buffer.committed', item_id: 'item_a' });
      failedBeforeAck.serverEvent({ type: 'input_audio_buffer.committed', item_id: 'item_b' });
      failedBeforeAck.commit('clean B', 'item_b');
      expect(failedBeforeAck.finals).toEqual([['item_a', 'hello']]);
    });

    it('clears active response on response.done so late deltas cannot flush a newer turn', () => {
      const { finals, commit, responseCreated, serverEvent, speechStarted, agentSpeaks } =
        makeSession('xai/grok-voice-3.0');

      commit('first', 'item_1');
      responseCreated(undefined, 'resp_1', false);
      agentSpeaks('resp_1');
      serverEvent({ type: 'response.done', response: { id: 'resp_1' } });
      expect(finals).toEqual([['item_1', 'first']]);

      speechStarted('item_2');
      commit('second', 'item_2');
      agentSpeaks('resp_1');
      expect(finals).toEqual([['item_1', 'first']]);
    });

    it('keeps a hosted xAI turn open when speech or an interim revision resumes before a discard', () => {
      const resumed = makeSession('xai/grok-voice-3.0');
      resumed.commit('hello', 'item_1');
      resumed.requestResponse('reply_1');
      resumed.speechStarted('item_1');
      resumed.responseCreated('reply_1');
      expect(resumed.finals).toEqual([]);
      resumed.commit('hello and more', 'item_1');
      resumed.requestResponse('reply_2');
      resumed.responseCreated('reply_2');
      expect(resumed.finals).toEqual([['item_1', 'hello and more']]);

      const viaInterim = makeSession('xai/grok-voice-3.0');
      viaInterim.commit('hello', 'item_1');
      viaInterim.requestResponse('reply_1');
      viaInterim.transcript('hello and', 'item_1', 'in_progress');
      viaInterim.responseCreated('reply_1');
      expect(viaInterim.finals).toEqual([]);
      viaInterim.commit('hello and more', 'item_1');
      viaInterim.session.resetInputTurnState();
      expect(viaInterim.finals).toEqual([['item_1', 'hello and more']]);

      const viaDelta = makeSession('xai/grok-voice-3.0');
      viaDelta.commit('hello', 'item_1');
      viaDelta.requestResponse('reply_1');
      viaDelta.serverEvent({
        type: 'conversation.item.input_audio_transcription.delta',
        item_id: 'item_1',
        content_index: 0,
        delta: ' and',
      });
      viaDelta.responseCreated('reply_1');
      expect(viaDelta.finals).toEqual([]);
    });

    it('ignores delayed discarded replies from greetings, earlier turns, or older revisions', () => {
      const greeting = makeSession('xai/grok-voice-3.0');
      greeting.requestResponse('greeting_reply');
      greeting.commit('hello', 'item_1');
      greeting.responseCreated('greeting_reply');
      expect(greeting.finals).toEqual([]);

      const earlierTurn = makeSession('xai/grok-voice-3.0');
      earlierTurn.commit('first', 'item_1');
      earlierTurn.requestResponse('turn_1_reply');
      earlierTurn.speechStarted('item_2');
      earlierTurn.commit('second', 'item_2');
      earlierTurn.responseCreated('turn_1_reply');
      expect(earlierTurn.finals).toEqual([['item_1', 'first']]);

      const olderRev = makeSession('xai/grok-voice-3.0');
      olderRev.commit('hello', 'item_1');
      olderRev.requestResponse('rev_1_reply');
      olderRev.speechStarted('item_1');
      olderRev.commit('hello and', 'item_1');
      olderRev.responseCreated('rev_1_reply');
      expect(olderRev.finals).toEqual([]);
    });

    it('flushes a manually committed turn whether its discarded reply arrives before or after transcription', () => {
      const after = makeSession('xai/grok-voice-3.0');
      after.commitAudio('c1');
      after.requestResponse('manual_reply');
      after.userAudioItemCreated('item_1');
      after.commit('manual turn', 'item_1');
      after.responseCreated('manual_reply');
      expect(after.finals).toEqual([['item_1', 'manual turn']]);

      const before = makeSession('xai/grok-voice-3.0');
      before.commitAudio('c1');
      before.userAudioItemCreated('item_1');
      before.requestResponse('early_discard');
      before.responseCreated('early_discard');
      expect(before.finals).toEqual([]);
      before.commit('late transcript', 'item_1');
      expect(before.finals).toEqual([['item_1', 'late transcript']]);
    });

    it('drops a rejected empty commit so a subsequent real turn is not prematurely flushed', () => {
      const { finals, commitAudio, serverEvent, requestResponse, responseCreated, commit } =
        makeSession('xai/grok-voice-3.0');

      commitAudio();
      requestResponse('reply_for_empty');
      serverEvent({
        type: 'error',
        error: { code: 'input_audio_buffer_commit_empty' },
      });
      responseCreated('reply_for_empty');

      // A real turn arriving afterward must not inherit the dropped commit's discarded epoch.
      commitAudio();
      serverEvent({ type: 'input_audio_buffer.committed', item_id: 'item_1' });
      commit('real turn', 'item_1');
      expect(finals).toEqual([]);
    });

    it('clears a deleted pending item including empty-ID delete acknowledgements', () => {
      const explicit = makeSession('xai/grok-voice-3.0');
      explicit.userAudioItemCreated('item_1');
      explicit.commit('deleted turn', 'item_1');
      explicit.serverEvent({ type: 'conversation.item.deleted', item_id: 'item_1' });
      explicit.session.remoteChatCtx.delete('item_1');
      explicit.requestResponse('reply_1');
      explicit.responseCreated('reply_1');
      expect(explicit.finals).toEqual([]);

      const emptyAck = makeSession('xai/grok-voice-3.0');
      emptyAck.userAudioItemCreated('item_2');
      emptyAck.commit('deleted via empty ack', 'item_2');
      emptyAck.session.itemDeleteFutures['item_2'] = new Future();
      emptyAck.serverEvent({ type: 'conversation.item.deleted', item_id: '' });
      emptyAck.session.remoteChatCtx.delete('item_2');
      emptyAck.session.resetInputTurnState();
      expect(emptyAck.finals).toEqual([]);
    });

    it('retains an early finalized transcript until the realtime item arrives without re-emitting', () => {
      const early = makeSession('xai/grok-voice-3.0');
      early.commit('I need help', 'item_a');
      early.requestResponse('req_a');
      early.responseCreated('req_a', 'resp_a');
      expect(early.finals).toEqual([['item_a', 'I need help']]);
      expect(early.session.remoteChatCtx.get('item_a')).toBeNull();

      // A later manual commit for B must not be stolen when item_a is announced.
      early.commitAudio();
      early.userAudioItemCreated('item_a');
      expect(early.finals).toEqual([['item_a', 'I need help']]);
      expect((early.session.remoteChatCtx.get('item_a')?.item as llm.ChatMessage).content).toEqual([
        'I need help',
      ]);

      // Clearing on delete/reset drops retained transcripts so a later announcement stays empty.
      const cleared = makeSession('xai/grok-voice-3.0');
      cleared.commit('stale', 'item_del');
      cleared.requestResponse('req_del');
      cleared.responseCreated('req_del', 'resp_del');
      cleared.serverEvent({ type: 'conversation.item.deleted', item_id: 'item_del' });
      cleared.userAudioItemCreated('item_del');
      expect(
        (cleared.session.remoteChatCtx.get('item_del')?.item as llm.ChatMessage).content,
      ).toEqual([]);
    });

    it('does not discard newer partial deltas on transcription failure, updates realtime history, and stays inside dispatcher try/catch', async () => {
      const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
      await once(server, 'listening');
      const address = server.address();
      if (typeof address === 'string' || address === null) throw new Error('expected TCP address');
      let socket: WebSocket | undefined;
      server.on('connection', (connection) => {
        socket = connection;
      });

      const model = new RealtimeModel({
        model: 'xai/grok-voice-3.0',
        baseURL: `ws://127.0.0.1:${address.port}/realtime`,
        apiKey: 'key',
        apiSecret: 'secret',
      });
      const rtSession = model.session();
      const finals: [string, string][] = [];
      let shouldThrow = false;
      rtSession.on('input_audio_transcription_completed', (ev) => {
        if (ev.isFinal) {
          finals.push([ev.itemId, ev.transcript]);
          if (shouldThrow) throw new Error('listener boom');
        }
      });

      const send = (payload: Record<string, unknown>) => socket!.send(JSON.stringify(payload));
      try {
        await vi.waitFor(() => expect(socket).toBeDefined());

        // Announce the audio item, then completed A -> resumed speech -> newer delta -> failure.
        // Failure must publish the newer delta AND store it on the realtime item for reconnect replay.
        send({
          type: 'conversation.item.created',
          previous_item_id: '',
          item: {
            id: 'item_1',
            object: 'realtime.item',
            type: 'message',
            role: 'user',
            content: [{ type: 'input_audio', audio: '' }],
          },
        });
        send({
          type: 'conversation.item.input_audio_transcription.completed',
          item_id: 'item_1',
          content_index: 0,
          transcript: 'hello',
          status: 'completed',
        });
        send({
          type: 'input_audio_buffer.speech_started',
          item_id: 'item_1',
          audio_start_ms: 0,
        });
        send({
          type: 'conversation.item.input_audio_transcription.delta',
          item_id: 'item_1',
          content_index: 0,
          delta: 'hello world',
        });
        shouldThrow = true;
        send({
          type: 'conversation.item.input_audio_transcription.failed',
          item_id: 'item_1',
          content_index: 0,
          error: { type: 'server_error', code: 'failed', message: 'boom', param: null },
        });

        await vi.waitFor(() => expect(finals).toEqual([['item_1', 'hello world']]));
        expect(
          (rtSession.chatCtx.getById('item_1') as llm.ChatMessage | undefined)?.content,
        ).toEqual(['hello world']);
      } finally {
        await rtSession.close();
        for (const client of server.clients) client.terminate();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('does not track input turns when user transcription is disabled', () => {
      stubTaskRuntime();
      const realtimeSession = new RealtimeModel({
        model: 'xai/grok-voice-3.0',
        apiKey: 'key',
        apiSecret: 'secret',
        inputAudioTranscription: null,
      }).session();
      const disabledSession = realtimeSession as unknown as Internals & {
        inputTurns: {
          itemActiveEpochs: Map<string, unknown>;
          unclaimedCommitEpochs: unknown[];
          responseInputEpochs: Map<string, number>;
        };
      };
      realtimeSession.emit('openai_client_event_queued', { type: 'input_audio_buffer.commit' });
      realtimeSession.emit('openai_client_event_queued', {
        type: 'response.create',
        event_id: 'req_1',
        response: { metadata: { client_event_id: 'req_1' } },
      });
      expect(disabledSession.inputTurns.itemActiveEpochs.size).toBe(0);
      expect(disabledSession.inputTurns.unclaimedCommitEpochs.length).toBe(0);
      expect(disabledSession.inputTurns.responseInputEpochs.size).toBe(0);
    });
  });

  it('ends a hosted xAI turn in AgentSession when its reply is discarded and keeps unique history IDs across resumption and edits', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const address = server.address();
    if (typeof address === 'string' || address === null) throw new Error('expected TCP address');
    const wire: Record<string, unknown>[] = [];
    let socket: WebSocket | undefined;
    server.on('connection', (connection) => {
      socket = connection;
      connection.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as {
          type?: string;
          item_id?: string;
          item?: Record<string, unknown>;
          previous_item_id?: string;
        };
        wire.push(msg);
        if (msg.type === 'conversation.item.delete' && msg.item_id) {
          connection.send(
            JSON.stringify({
              type: 'conversation.item.deleted',
              event_id: `del_${msg.item_id}`,
              item_id: msg.item_id,
            }),
          );
        } else if (msg.type === 'conversation.item.create' && msg.item) {
          connection.send(
            JSON.stringify({
              type: 'conversation.item.created',
              event_id: `crt_${String(msg.item.id ?? '')}`,
              previous_item_id: msg.previous_item_id ?? '',
              item: msg.item,
            }),
          );
        }
      });
    });

    const model = new RealtimeModel({
      model: 'xai/grok-voice-3.0',
      baseURL: `http://127.0.0.1:${address.port}/v1`,
      apiKey: 'key',
      apiSecret: 'secret',
      connOptions: { timeoutMs: 1_000, maxRetry: 0, retryIntervalMs: 0 },
    });
    const agent = new Agent({ instructions: 'be helpful' });
    const agentSession = new AgentSession({ llm: model });
    const finalTranscripts: UserInputTranscribedEvent[] = [];
    agentSession.on(AgentSessionEventTypes.UserInputTranscribed, (ev) => {
      if (ev.isFinal) finalTranscripts.push(ev);
    });
    const serverSend = (event: Record<string, unknown>) => socket!.send(JSON.stringify(event));

    try {
      await agentSession.start({ agent });
      await vi.waitFor(() => expect(wire.some(({ type }) => type === 'session.update')).toBe(true));

      const rtSession = (
        agentSession as unknown as { activity: { realtimeSession: RealtimeSession } }
      ).activity.realtimeSession;
      const received: string[] = [];
      rtSession.on('openai_server_event_received', (ev: { type: string }) =>
        received.push(ev.type),
      );

      // 1. User completes a turn, requested reply is aborted and discarded -> turn reaches history.
      serverSend({
        type: 'conversation.item.added',
        item: { id: 'user_1', type: 'message', role: 'user', content: [{ type: 'input_audio' }] },
      });
      serverSend({
        type: 'conversation.item.input_audio_transcription.completed',
        item_id: 'user_1',
        content_index: 0,
        transcript: 'I need',
        status: 'completed',
      });
      await vi.waitFor(() =>
        expect(received).toContain('conversation.item.input_audio_transcription.completed'),
      );

      const abort1 = new AbortController();
      const reply1 = rtSession.generateReply(undefined, { signal: abort1.signal });
      await vi.waitFor(() =>
        expect(wire.filter(({ type }) => type === 'response.create')).toHaveLength(1),
      );
      const clientEventId1 = (
        wire.find(({ type }) => type === 'response.create') as {
          response?: { metadata?: { client_event_id?: string } };
        }
      ).response?.metadata?.client_event_id;
      abort1.abort();
      await expect(reply1).rejects.toThrow('generateReply aborted');

      serverSend({
        type: 'response.created',
        response: {
          id: 'resp_1',
          status: 'in_progress',
          output: [],
          metadata: { client_event_id: clientEventId1 },
        },
      });
      await vi.waitFor(() =>
        expect(
          (agentSession.history.getById('user_1') as llm.ChatMessage | undefined)?.textContent,
        ).toBe('I need'),
      );
      expect(finalTranscripts.map((ev) => [ev.itemId, ev.transcript])).toEqual([
        ['user_1', 'I need'],
      ]);

      // 2. Caller resumes speaking on the same item, second reply is discarded -> replaces in place.
      serverSend({
        type: 'input_audio_buffer.speech_started',
        item_id: 'user_1',
        audio_start_ms: 0,
      });
      await vi.waitFor(() => expect(agentSession.userState).toBe('speaking'));
      serverSend({
        type: 'conversation.item.input_audio_transcription.completed',
        item_id: 'user_1',
        content_index: 0,
        transcript: 'I need help',
        status: 'completed',
      });
      await vi.waitFor(() =>
        expect(
          received.filter((t) => t === 'conversation.item.input_audio_transcription.completed'),
        ).toHaveLength(2),
      );

      const abort2 = new AbortController();
      const reply2 = rtSession.generateReply(undefined, { signal: abort2.signal });
      await vi.waitFor(() =>
        expect(wire.filter(({ type }) => type === 'response.create')).toHaveLength(2),
      );
      const clientEventId2 = (
        wire.filter(({ type }) => type === 'response.create')[1] as {
          response?: { metadata?: { client_event_id?: string } };
        }
      ).response?.metadata?.client_event_id;
      abort2.abort();
      await expect(reply2).rejects.toThrow('generateReply aborted');

      serverSend({
        type: 'response.created',
        response: {
          id: 'resp_2',
          status: 'in_progress',
          output: [],
          metadata: { client_event_id: clientEventId2 },
        },
      });
      await vi.waitFor(() =>
        expect(
          (agentSession.history.getById('user_1') as llm.ChatMessage | undefined)?.textContent,
        ).toBe('I need help'),
      );

      expect(agentSession.history.items.filter((i) => i.id === 'user_1')).toHaveLength(1);
      expect(llm.validateChatContextStructure(agentSession.history)).toMatchObject({
        valid: true,
        errors: 0,
      });
      expect(llm.validateChatContextStructure(agent.chatCtx)).toMatchObject({
        valid: true,
        errors: 0,
      });

      // 3. Editing the message via updateChatCtx (delete + recreate) succeeds without timing out.
      const edited = agent.chatCtx.copy();
      (edited.getById('user_1') as llm.ChatMessage).content = ['I need urgent help'];
      await expect(agent.updateChatCtx(edited)).resolves.toBeUndefined();
      expect(
        (rtSession.chatCtx.getById('user_1') as llm.ChatMessage | undefined)?.textContent,
      ).toBe('I need urgent help');
    } finally {
      await agentSession.close();
      for (const client of server.clients) client.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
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
      handleConversationItemInputAudioTranscriptionFailed: (
        event: apiProto.ConversationItemInputAudioTranscriptionFailedEvent,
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
      handleConversationItemInputAudioTranscriptionFailed: (
        event: apiProto.ConversationItemInputAudioTranscriptionFailedEvent,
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
