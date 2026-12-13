// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { Future, Task, type TimedString, llm, stream } from '@livekit/agents';
import { realtime } from '@livekit/agents-plugin-openai';
import type { AudioFrame } from '@livekit/rtc-node';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type WebSocket, WebSocketServer } from 'ws';
import { RealtimeModel } from './realtime_model.js';

type SessionInternals = {
  close: () => Promise<void>;
  createChatCtxUpdateEvents: (
    chatCtx: llm.ChatContext,
  ) => Promise<(realtime.ConversationItemCreateEvent | realtime.ConversationItemDeleteEvent)[]>;
  currentGeneration?: realtime.ResponseGeneration | realtime.DiscardedGeneration;
  generateReply: (
    instructions?: string,
    options?: { signal?: AbortSignal; toolChoice?: llm.ToolChoice; tools?: llm.ToolContext },
  ) => Promise<llm.GenerationCreatedEvent>;
  handleConversationItemCreated: (event: realtime.ConversationItemCreatedEvent) => void;
  handleConversationItemInputAudioTranscriptionCompleted: (
    event: realtime.ConversationItemInputAudioTranscriptionCompletedEvent,
  ) => void;
  handleError: (event: realtime.ErrorEvent) => void;
  handleInputAudioBufferSpeechStarted: (event: realtime.InputAudioBufferSpeechStartedEvent) => void;
  handleResponseAudioDelta: (event: realtime.ResponseAudioDeltaEvent) => void;
  handleResponseCreated: (event: realtime.ResponseCreatedEvent) => void;
  handleResponseTextDelta: (event: realtime.ResponseTextDeltaEvent) => void;
  interrupt: () => Promise<void>;
  pendingTranscription?: realtime.ConversationItemInputAudioTranscriptionCompletedEvent;
  remoteChatCtx: llm.RemoteChatContext;
  resetInputTurnState: () => void;
  responseSpoke: boolean;
  sendEvent: (event: realtime.ClientEvent) => void;
};

type EmittedTranscript = llm.InputTranscriptionCompleted;

describe('xAI realtime capabilities', () => {
  it('does not support per-response tool choice', () => {
    expect(new RealtimeModel({ apiKey: 'test-key' }).capabilities.perResponseToolChoice).toBe(
      false,
    );
  });
});

describe('xAI realtime turn state', () => {
  beforeEach(() => {
    vi.spyOn(Task, 'from').mockReturnValue({
      cancel: vi.fn(),
      done: true,
      result: Promise.resolve(undefined),
    } as unknown as Task<void>);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function makeSession(): { session: SessionInternals; emitted: EmittedTranscript[] } {
    const realtimeSession = new RealtimeModel({ apiKey: 'test-key' }).session();
    const session = realtimeSession as unknown as SessionInternals;
    session.currentGeneration = new realtime.DiscardedGeneration();
    const emitted: EmittedTranscript[] = [];
    realtimeSession.on('input_audio_transcription_completed', (event) => emitted.push(event));
    return { session, emitted };
  }

  function finals(emitted: EmittedTranscript[]): [string, string][] {
    return emitted
      .filter((event) => event.isFinal)
      .map((event) => [event.itemId, event.transcript]);
  }

  function transcript(
    session: SessionInternals,
    itemId: string,
    text: string,
    status?: string,
  ): void {
    session.handleConversationItemInputAudioTranscriptionCompleted({
      type: 'conversation.item.input_audio_transcription.completed',
      event_id: 'evt',
      item_id: itemId,
      content_index: 0,
      transcript: text,
      ...(status === undefined ? {} : { status }),
    });
  }

  function commit(session: SessionInternals, itemId: string, text: string): void {
    transcript(session, itemId, text, 'completed');
  }

  function speechStarted(session: SessionInternals, itemId: string): void {
    session.handleInputAudioBufferSpeechStarted({
      type: 'input_audio_buffer.speech_started',
      event_id: 'evt',
      item_id: itemId,
      audio_start_ms: 0,
    });
  }

  function agentSpeaks(session: SessionInternals): void {
    session.handleResponseAudioDelta({
      type: 'response.audio.delta',
      event_id: 'evt',
      item_id: 'reply',
      response_id: 'resp',
      output_index: 0,
      content_index: 0,
      delta: '',
    });
  }

  function mirror(
    session: SessionInternals,
    ...items: [string, 'user' | 'assistant' | 'system', string][]
  ): void {
    let previous: string | undefined;
    for (const [itemId, role, text] of items) {
      session.remoteChatCtx.insert(
        previous,
        new llm.ChatMessage({ id: itemId, role, content: [text] }),
      );
      previous = itemId;
    }
  }

  function remoteMessage(session: SessionInternals, itemId: string): llm.ChatMessage {
    const item = session.remoteChatCtx.get(itemId)?.item;
    if (!(item instanceof llm.ChatMessage)) {
      throw new Error(`Remote item ${itemId} is not a chat message`);
    }
    return item;
  }

  function itemAdded(session: SessionInternals, itemId: string, after?: string): void {
    session.handleConversationItemCreated({
      type: 'conversation.item.added',
      event_id: 'evt',
      previous_item_id: after ?? '',
      item: {
        id: itemId,
        object: 'realtime.item',
        type: 'message',
        status: 'in_progress',
        role: 'assistant',
        content: [],
      },
    } as unknown as realtime.ConversationItemCreatedEvent);
  }

  function responseCreated(session: SessionInternals): void {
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
  }

  function replyItemAnnounced(session: SessionInternals, itemId: string, after: string): void {
    session.remoteChatCtx.insert(
      after,
      new llm.ChatMessage({ id: itemId, role: 'assistant', content: [] }),
    );
    const generation = session.currentGeneration as realtime.ResponseGeneration;
    generation.messages.set(itemId, {
      messageId: itemId,
      textChannel: stream.createStreamChannel<string | TimedString>(),
      audioChannel: stream.createStreamChannel<AudioFrame>(),
      audioTranscript: '',
      modalities: new Future<('text' | 'audio')[]>(),
    });
  }

  it('never marks in-progress transcripts final', () => {
    const { session, emitted } = makeSession();

    for (const partial of ['what is', 'what is my', 'what is my name']) {
      transcript(session, 'item_1', partial, 'in_progress');
    }

    expect(finals(emitted)).toEqual([]);
    expect(emitted.map((event) => event.transcript)).toEqual([
      'what is',
      'what is my',
      'what is my name',
    ]);
  });

  it('marks a committed transcript final once the agent answers', () => {
    const { session, emitted } = makeSession();

    commit(session, 'item_1', 'what is my name');
    expect(finals(emitted)).toEqual([]);
    agentSpeaks(session);

    expect(finals(emitted)).toEqual([['item_1', 'what is my name']]);
  });

  it('treats a missing status as committed', () => {
    const { session, emitted } = makeSession();

    transcript(session, 'item_1', 'what is my name');
    agentSpeaks(session);

    expect(finals(emitted)).toEqual([['item_1', 'what is my name']]);
  });

  it('ends the turn on a text-only response', () => {
    const { session, emitted } = makeSession();

    commit(session, 'item_1', 'what is my name');
    session.handleResponseTextDelta({
      type: 'response.text.delta',
      event_id: 'evt',
      item_id: 'reply',
      response_id: 'resp',
      output_index: 0,
      content_index: 0,
      delta: 'your',
    });

    expect(finals(emitted)).toEqual([['item_1', 'what is my name']]);
  });

  it('yields one final transcript across a pause within a turn', () => {
    const { session, emitted } = makeSession();

    commit(session, 'item_1', 'Hello, how are you? Last ones.');
    commit(session, 'item_1', 'Hello, how are you? Last once. I paid twice.');
    agentSpeaks(session);

    expect(finals(emitted)).toEqual([['item_1', 'Hello, how are you? Last once. I paid twice.']]);
  });

  it('does not end the turn for an abandoned response', () => {
    const { session, emitted } = makeSession();

    commit(session, 'item_1', 'hello');
    commit(session, 'item_1', 'hello and one more thing');
    expect(finals(emitted)).toEqual([]);
    agentSpeaks(session);

    expect(finals(emitted)).toEqual([['item_1', 'hello and one more thing']]);
  });

  it('finalizes an unanswered turn when the next turn starts', () => {
    const { session, emitted } = makeSession();

    commit(session, 'item_1', 'are you there');
    speechStarted(session, 'item_1');
    expect(finals(emitted)).toEqual([]);
    speechStarted(session, 'item_2');

    expect(finals(emitted)).toEqual([['item_1', 'are you there']]);
  });

  it('finalizes the previous turn when a new item transcript arrives', () => {
    const { session, emitted } = makeSession();

    commit(session, 'item_1', 'hello');
    commit(session, 'item_2', 'are you there');

    expect(finals(emitted)).toEqual([['item_1', 'hello']]);
  });

  it('delivers the held transcript when input state resets for reconnect', () => {
    const { session, emitted } = makeSession();
    mirror(session, ['item_1', 'user', '']);

    commit(session, 'item_1', 'are you still there');
    session.resetInputTurnState();

    expect(finals(emitted)).toEqual([['item_1', 'are you still there']]);
    expect(session.pendingTranscription).toBeUndefined();
    expect(remoteMessage(session, 'item_1').content).toEqual(['are you still there']);
  });

  it('keeps a resumed turn pending across repeated speech starts', () => {
    const { session, emitted } = makeSession();
    commit(session, 'item_1', 'still speaking');

    speechStarted(session, 'item_1');
    speechStarted(session, 'item_1');

    expect(finals(emitted)).toEqual([]);
    expect(session.pendingTranscription?.item_id).toBe('item_1');
  });

  it('stores the final transcript on the remote item once', () => {
    const { session } = makeSession();
    mirror(session, ['item_1', 'user', '']);

    commit(session, 'item_1', 'Hello, how are you? Last ones.');
    commit(session, 'item_1', 'Hello, how are you? Last once. I paid twice.');
    agentSpeaks(session);

    expect(remoteMessage(session, 'item_1').content).toEqual([
      'Hello, how are you? Last once. I paid twice.',
    ]);
  });

  it('does not delete a held turn from the server', async () => {
    const { session } = makeSession();
    mirror(session, ['item_1', 'user', ''], ['stale', 'assistant', 'dropped']);
    commit(session, 'item_1', 'are you there');

    const events = await session.createChatCtxUpdateEvents(llm.ChatContext.empty());
    const deleted = events
      .filter(
        (event): event is realtime.ConversationItemDeleteEvent =>
          event.type === 'conversation.item.delete',
      )
      .map((event) => event.item_id);

    expect(deleted).not.toContain('item_1');
    expect(deleted).toContain('stale');
  });

  it('keeps a reply anchored behind the held turn', async () => {
    const { session } = makeSession();
    mirror(
      session,
      ['earlier', 'assistant', 'hi'],
      ['item_1', 'user', ''],
      ['reply', 'assistant', 'the full reply'],
    );
    commit(session, 'item_1', 'are you there');
    const agentCtx = new llm.ChatContext([
      new llm.ChatMessage({ id: 'earlier', role: 'assistant', content: ['hi'] }),
      new llm.ChatMessage({ id: 'reply', role: 'assistant', content: ['the trunc'] }),
    ]);

    const events = await session.createChatCtxUpdateEvents(agentCtx);
    const created = Object.fromEntries(
      events
        .filter(
          (event): event is realtime.ConversationItemCreateEvent =>
            event.type === 'conversation.item.create',
        )
        .map((event) => [event.item.id, event.previous_item_id]),
    );

    expect(created).toEqual({ reply: 'item_1' });
  });

  it('appends an item anchored to an unannounced item', () => {
    const { session } = makeSession();
    mirror(session, ['item_1', 'user', 'hello']);

    itemAdded(session, 'item_2', 'never_announced');
    itemAdded(session, 'reply', 'item_2');

    expect(session.remoteChatCtx.toChatCtx().items.map((item) => item.id)).toEqual([
      'item_1',
      'item_2',
      'reply',
    ]);
  });

  it('discards an interrupted response that never spoke', async () => {
    const { session } = makeSession();
    mirror(session, ['item_1', 'user', 'hello']);
    responseCreated(session);
    replyItemAnnounced(session, 'phantom', 'item_1');
    const generation = session.currentGeneration as realtime.ResponseGeneration;

    await session.interrupt();

    expect(generation._doneFut.done).toBe(true);
    expect(session.remoteChatCtx.get('phantom')).not.toBeNull();
  });

  it('leaves a speaking response alone when interrupted', async () => {
    const { session } = makeSession();
    mirror(session, ['item_1', 'user', 'hello']);
    responseCreated(session);
    replyItemAnnounced(session, 'real', 'item_1');
    session.responseSpoke = true;
    const generation = session.currentGeneration as realtime.ResponseGeneration;

    await session.interrupt();

    expect(generation._doneFut.done).toBe(false);
  });

  it('keeps a silent response alive when the user speaks over it', () => {
    const { session } = makeSession();
    mirror(session, ['item_1', 'user', 'hello']);
    responseCreated(session);
    replyItemAnnounced(session, 'thinking', 'item_1');
    const generation = session.currentGeneration as realtime.ResponseGeneration;

    speechStarted(session, 'item_1');

    expect(generation._doneFut.done).toBe(false);
  });
});

describe('xAI realtime generateReply correlation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Task, 'from').mockReturnValue({
      cancel: vi.fn(),
      done: true,
      result: Promise.resolve(undefined),
    } as unknown as Task<void>);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function makeReplySession(options: { autoFlushWire?: boolean } = {}) {
    const { autoFlushWire = true } = options;
    const realtimeSession = new RealtimeModel({ apiKey: 'test-key' }).session();
    const session = realtimeSession as unknown as SessionInternals;
    const sentEvents: realtime.ClientEvent[] = [];
    const queuedWireEvents: realtime.ClientEvent[] = [];
    const generations: llm.GenerationCreatedEvent[] = [];
    const origSendEvent = session.sendEvent.bind(session);
    vi.spyOn(session, 'sendEvent').mockImplementation((event) => {
      sentEvents.push(event);
      origSendEvent(event);
      if (autoFlushWire) {
        realtimeSession.emit('openai_client_event_queued', event);
      } else {
        queuedWireEvents.push(event);
      }
    });
    const flushWire = () => {
      for (const event of queuedWireEvents.splice(0)) {
        realtimeSession.emit('openai_client_event_queued', event);
      }
    };
    realtimeSession.on('generation_created', (event) => generations.push(event));
    realtimeSession.on('error', () => {});
    return { session, sentEvents, generations, flushWire };
  }

  function sentResponseCreates(sentEvents: realtime.ClientEvent[]): realtime.ResponseCreateEvent[] {
    return sentEvents.filter(
      (event): event is realtime.ResponseCreateEvent => event.type === 'response.create',
    );
  }

  function emitResponseCreated(
    session: SessionInternals,
    id: string,
    metadata?: Record<string, string>,
  ): void {
    session.handleResponseCreated({
      type: 'response.created',
      event_id: `evt_${id}`,
      response: {
        id,
        object: 'realtime.response',
        status: 'in_progress',
        status_details: 'in_progress',
        output: [],
        ...(metadata === undefined ? {} : { metadata }),
      },
    });
  }

  it('resolves generateReply immediately when response.created omits metadata.client_event_id', async () => {
    const { session, generations } = makeReplySession();

    const replyPromise = session.generateReply('Say hello');
    emitResponseCreated(session, 'resp_1');

    const generation = await replyPromise;
    expect(generation.responseId).toBe('resp_1');
    expect(generation.userInitiated).toBe(true);
    expect(generations).toHaveLength(1);
    expect(generations[0]?.userInitiated).toBe(true);
  });

  it('preserves echoed metadata.client_event_id without stealing a later un-tagged response', async () => {
    const { session, sentEvents, generations } = makeReplySession();

    const replyPromise = session.generateReply('Say hello');
    const createEvent = sentResponseCreates(sentEvents)[0];
    const clientEventId = createEvent?.response?.metadata?.client_event_id;
    expect(clientEventId).toBeDefined();

    emitResponseCreated(session, 'resp_1', { client_event_id: clientEventId! });
    const generation = await replyPromise;
    expect(generation.userInitiated).toBe(true);

    emitResponseCreated(session, 'resp_vad');
    expect(generations).toHaveLength(2);
    expect(generations[1]?.responseId).toBe('resp_vad');
    expect(generations[1]?.userInitiated).toBe(false);
  });

  it('keeps userInitiated false for an un-tagged response when no generateReply is pending', () => {
    const { session, generations } = makeReplySession();

    emitResponseCreated(session, 'resp_vad');

    expect(generations).toHaveLength(1);
    expect(generations[0]?.responseId).toBe('resp_vad');
    expect(generations[0]?.userInitiated).toBe(false);
  });

  it('serializes concurrent generateReply calls so un-tagged responses correlate in order', async () => {
    const { session, sentEvents } = makeReplySession();

    const firstPromise = session.generateReply('First');
    const secondPromise = session.generateReply('Second');

    expect(sentResponseCreates(sentEvents)).toHaveLength(1);

    emitResponseCreated(session, 'resp_1');
    const first = await firstPromise;
    expect(first.responseId).toBe('resp_1');
    expect(first.userInitiated).toBe(true);

    // Wait one microtask for the queued generateReply to issue its response.create
    await Promise.resolve();
    expect(sentResponseCreates(sentEvents)).toHaveLength(2);

    emitResponseCreated(session, 'resp_2');
    const second = await secondPromise;
    expect(second.responseId).toBe('resp_2');
    expect(second.userInitiated).toBe(true);
  });

  it('releases the pending slot synchronously on a matching server error event', async () => {
    const { session, sentEvents, generations } = makeReplySession();

    const replyPromise = session.generateReply('First');
    const eventId = sentResponseCreates(sentEvents)[0]?.event_id;
    expect(eventId).toBeDefined();

    session.handleError({
      type: 'error',
      event_id: 'err_1',
      error: {
        type: 'invalid_request_error',
        message: 'bad response',
        param: '',
        event_id: eventId!,
      },
    });
    // A spontaneous server response arriving immediately after the error must not be tagged
    emitResponseCreated(session, 'resp_vad');

    await expect(replyPromise).rejects.toThrow('bad response');
    expect(generations).toHaveLength(1);
    expect(generations[0]?.responseId).toBe('resp_vad');
    expect(generations[0]?.userInitiated).toBe(false);
  });

  it('releases a stale timed-out slot after the discard TTL so later responses and replies still work', async () => {
    const { session, generations } = makeReplySession();

    const timedOut = session.generateReply('First');
    const rejection = expect(timedOut).rejects.toThrow('generateReply timed out.');
    await vi.advanceTimersByTimeAsync(10_000);
    await rejection;

    // Wait for the stale discarded tag TTL to expire when the server never replies
    await vi.advanceTimersByTimeAsync(10_000);

    emitResponseCreated(session, 'resp_vad');
    expect(generations).toHaveLength(1);
    expect(generations[0]?.userInitiated).toBe(false);

    const nextReply = session.generateReply('Second');
    emitResponseCreated(session, 'resp_2');
    const generation = await nextReply;
    expect(generation.responseId).toBe('resp_2');
    expect(generation.userInitiated).toBe(true);
  });

  it('discards a late response from a timed-out generateReply instead of resolving its replacement', async () => {
    const { session, sentEvents, generations } = makeReplySession();

    const timedOut = session.generateReply('First');
    const rejection = expect(timedOut).rejects.toThrow('generateReply timed out.');
    await vi.advanceTimersByTimeAsync(10_000);
    await rejection;

    const replacement = session.generateReply('Second');

    // Late untagged response.created for the timed-out first call must be discarded, not resolve Second
    emitResponseCreated(session, 'resp_1_late');
    expect(generations).toHaveLength(0);
    expect(
      sentEvents.some(
        (event) =>
          event.type === 'response.cancel' &&
          'response_id' in event &&
          event.response_id === 'resp_1_late',
      ),
    ).toBe(true);

    emitResponseCreated(session, 'resp_2');
    const generation = await replacement;
    expect(generation.responseId).toBe('resp_2');
    expect(generation.userInitiated).toBe(true);
    expect(generations).toHaveLength(1);
    expect(generations[0]?.responseId).toBe('resp_2');
  });

  it('does not tag a spontaneous response arriving before response.create reaches the wire', async () => {
    const { session, generations, flushWire } = makeReplySession({ autoFlushWire: false });

    const replyPromise = session.generateReply('Say hello');

    // Server-VAD response arrives while response.create is still queued locally
    emitResponseCreated(session, 'resp_vad');
    expect(generations).toHaveLength(1);
    expect(generations[0]?.responseId).toBe('resp_vad');
    expect(generations[0]?.userInitiated).toBe(false);

    // Once response.create is written to the socket, the next untagged response resolves generateReply
    flushWire();
    emitResponseCreated(session, 'resp_1');
    const generation = await replyPromise;
    expect(generation.responseId).toBe('resp_1');
    expect(generation.userInitiated).toBe(true);
    expect(generations).toHaveLength(2);
    expect(generations[1]?.responseId).toBe('resp_1');
    expect(generations[1]?.userInitiated).toBe(true);
  });

  it('rejects a queued generateReply when aborted before sending without blocking the active one', async () => {
    const { session, sentEvents } = makeReplySession();
    const ac = new AbortController();

    const firstPromise = session.generateReply('First');
    const secondPromise = session.generateReply('Second', { signal: ac.signal });

    ac.abort();
    await expect(secondPromise).rejects.toThrow('generateReply aborted');
    expect(sentResponseCreates(sentEvents)).toHaveLength(1);

    emitResponseCreated(session, 'resp_1');
    const first = await firstPromise;
    expect(first.responseId).toBe('resp_1');
    expect(first.userInitiated).toBe(true);
    expect(sentResponseCreates(sentEvents)).toHaveLength(1);
  });

  it('rejects queued generateReply calls cleanly when the session closes', async () => {
    const { session } = makeReplySession();

    const firstPromise = session.generateReply('First');
    const secondPromise = session.generateReply('Second');
    const firstCheck = expect(firstPromise).rejects.toThrow('Session closed');
    const secondCheck = expect(secondPromise).rejects.toThrow('Session closed');

    await session.close();
    await firstCheck;
    await secondCheck;
  });

  it('discards a late response from an aborted generateReply instead of satisfying its replacement', async () => {
    const { session, sentEvents, generations } = makeReplySession();
    const ac = new AbortController();

    const firstPromise = session.generateReply('First', { signal: ac.signal });
    const secondPromise = session.generateReply('Second');

    ac.abort();
    await expect(firstPromise).rejects.toThrow('generateReply aborted');

    // Wait one microtask for the queued second generateReply to send its response.create
    await Promise.resolve();
    expect(sentResponseCreates(sentEvents)).toHaveLength(2);

    // Late untagged response.created for the aborted first request must be discarded and cancelled
    emitResponseCreated(session, 'resp_1_aborted');
    expect(generations).toHaveLength(0);
    expect(
      sentEvents.some(
        (event) =>
          event.type === 'response.cancel' &&
          'response_id' in event &&
          event.response_id === 'resp_1_aborted',
      ),
    ).toBe(true);

    emitResponseCreated(session, 'resp_2');
    const second = await secondPromise;
    expect(second.responseId).toBe('resp_2');
    expect(second.userInitiated).toBe(true);
    expect(generations).toHaveLength(1);
    expect(generations[0]?.responseId).toBe('resp_2');
  });

  it('cleans up an aborted response.create tag if the server returns an error for it', async () => {
    const { session, sentEvents, generations } = makeReplySession();
    const ac = new AbortController();

    const firstPromise = session.generateReply('First', { signal: ac.signal });
    const firstEventId = sentResponseCreates(sentEvents)[0]?.event_id;
    expect(firstEventId).toBeDefined();

    ac.abort();
    await expect(firstPromise).rejects.toThrow('generateReply aborted');

    const secondPromise = session.generateReply('Second');
    expect(sentResponseCreates(sentEvents)).toHaveLength(2);

    session.handleError({
      type: 'error',
      event_id: 'err_1',
      error: {
        type: 'invalid_request_error',
        message: 'rejected',
        param: '',
        event_id: firstEventId!,
      },
    });

    emitResponseCreated(session, 'resp_2');
    const second = await secondPromise;
    expect(second.responseId).toBe('resp_2');
    expect(second.userInitiated).toBe(true);
    expect(generations).toHaveLength(1);
    expect(generations[0]?.responseId).toBe('resp_2');
  });

  it('closes an active automatic generation before discarding a late response from an aborted generateReply', async () => {
    const { session, sentEvents, generations, flushWire } = makeReplySession({
      autoFlushWire: false,
    });
    const ac = new AbortController();

    const abortedReply = session.generateReply('First', { signal: ac.signal });

    // Server-VAD starts an automatic generation before response.create reaches the wire
    emitResponseCreated(session, 'resp_vad');
    expect(generations).toHaveLength(1);
    const vadEvent = generations[0]!;
    const vadGeneration = session.currentGeneration as realtime.ResponseGeneration;
    expect(vadEvent.responseId).toBe('resp_vad');
    expect(vadEvent.userInitiated).toBe(false);
    expect(vadGeneration._doneFut.done).toBe(false);

    flushWire();
    ac.abort();
    await expect(abortedReply).rejects.toThrow('generateReply aborted');

    // Late untagged response.created for the aborted request must close the active generation before overwriting it
    emitResponseCreated(session, 'resp_1_late');
    expect(vadGeneration._doneFut.done).toBe(true);
    await expect(vadEvent.messageStream.getReader().read()).resolves.toEqual({
      done: true,
      value: undefined,
    });
    await expect(vadEvent.functionStream.getReader().read()).resolves.toEqual({
      done: true,
      value: undefined,
    });
    expect(session.currentGeneration).toBeInstanceOf(realtime.DiscardedGeneration);
    expect(generations).toHaveLength(1);
    expect(
      sentEvents.some(
        (event) =>
          event.type === 'response.cancel' &&
          'response_id' in event &&
          event.response_id === 'resp_1_late',
      ),
    ).toBe(true);
  });
});

describe('xAI realtime generateReply over WebSocket', () => {
  const servers: WebSocketServer[] = [];

  afterEach(async () => {
    for (const server of servers.splice(0)) {
      for (const client of server.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  async function startMockXaiServer(
    onClientEvent: (event: Record<string, unknown>, socket: WebSocket) => void,
  ): Promise<{ url: string; connected: Promise<WebSocket> }> {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    servers.push(server);
    await once(server, 'listening');
    const address = server.address() as AddressInfo;

    let resolveSocket!: (socket: WebSocket) => void;
    const connected = new Promise<WebSocket>((resolve) => {
      resolveSocket = resolve;
    });

    server.on('connection', (socket) => {
      resolveSocket(socket);
      socket.send(JSON.stringify({ type: 'session.created', event_id: 'ev_session', session: {} }));
      socket.on('message', (data) => {
        const event = JSON.parse(data.toString()) as Record<string, unknown>;
        onClientEvent(event, socket);
      });
    });

    return { url: `ws://127.0.0.1:${address.port}/v1`, connected };
  }

  function sendUntaggedResponseCreated(socket: WebSocket, id: string): void {
    socket.send(
      JSON.stringify({
        type: 'response.created',
        event_id: `evt_${id}`,
        response: {
          id,
          object: 'realtime.response',
          status: 'in_progress',
          status_details: 'in_progress',
          output: [],
        },
      }),
    );
  }

  it('correlates untagged response.created for generateReply and keeps idle server VAD responses automatic', async () => {
    let createCount = 0;
    const { url, connected } = await startMockXaiServer((event, socket) => {
      if (event.type === 'response.create') {
        createCount++;
        sendUntaggedResponseCreated(socket, `resp_${createCount}`);
      }
    });

    const session = new RealtimeModel({
      apiKey: 'test-key',
      baseURL: url,
    } as Record<string, unknown>).session();
    const generations: llm.GenerationCreatedEvent[] = [];
    session.on('generation_created', (event) => generations.push(event));
    session.on('error', () => {});

    try {
      const socket = await connected;

      const reply = await session.generateReply('Greet the caller');
      expect(reply.responseId).toBe('resp_1');
      expect(reply.userInitiated).toBe(true);

      const vadReceived = new Promise<llm.GenerationCreatedEvent>((resolve) => {
        session.once('generation_created', resolve);
      });
      sendUntaggedResponseCreated(socket, 'resp_vad');
      const vadGen = await vadReceived;
      expect(vadGen.responseId).toBe('resp_vad');
      expect(vadGen.userInitiated).toBe(false);
    } finally {
      await session.close();
    }
  });

  it('cancels a late response from an aborted generateReply and resolves the replacement over WebSocket', async () => {
    const receivedCancels: Array<{ response_id?: string }> = [];
    let createCount = 0;
    let firstCreateSeen!: () => void;
    const firstCreateArrived = new Promise<void>((resolve) => {
      firstCreateSeen = resolve;
    });
    let secondCreateSeen!: () => void;
    const secondCreateArrived = new Promise<void>((resolve) => {
      secondCreateSeen = resolve;
    });
    let cancelWithIdSeen!: () => void;
    const cancelWithIdArrived = new Promise<void>((resolve) => {
      cancelWithIdSeen = resolve;
    });

    const { url, connected } = await startMockXaiServer((event) => {
      if (event.type === 'response.create') {
        createCount++;
        if (createCount === 1) firstCreateSeen();
        if (createCount === 2) secondCreateSeen();
      } else if (event.type === 'response.cancel') {
        const cancelEvent = event as { response_id?: string };
        receivedCancels.push(cancelEvent);
        if (cancelEvent.response_id === 'resp_1_aborted') {
          cancelWithIdSeen();
        }
      }
    });

    const session = new RealtimeModel({
      apiKey: 'test-key',
      baseURL: url,
    } as Record<string, unknown>).session();
    const generations: llm.GenerationCreatedEvent[] = [];
    session.on('generation_created', (event) => generations.push(event));
    session.on('error', () => {});

    try {
      const socket = await connected;
      const ac = new AbortController();

      const firstPromise = session.generateReply('First', { signal: ac.signal });
      await firstCreateArrived;

      ac.abort();
      await expect(firstPromise).rejects.toThrow('generateReply aborted');

      const secondPromise = session.generateReply('Second');
      await secondCreateArrived;

      // Server emits late untagged response.created for the aborted first request, then for the second
      sendUntaggedResponseCreated(socket, 'resp_1_aborted');
      sendUntaggedResponseCreated(socket, 'resp_2');

      const second = await secondPromise;
      await cancelWithIdArrived;

      expect(second.responseId).toBe('resp_2');
      expect(second.userInitiated).toBe(true);
      expect(generations.map((g) => g.responseId)).toEqual(['resp_2']);
      expect(receivedCancels.some((c) => c.response_id === 'resp_1_aborted')).toBe(true);
    } finally {
      await session.close();
    }
  });
});
