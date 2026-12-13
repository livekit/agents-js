// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { Future, Task, type TimedString, llm, stream } from '@livekit/agents';
import { realtime } from '@livekit/agents-plugin-openai';
import type { AudioFrame } from '@livekit/rtc-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RealtimeModel, RealtimeSession } from './realtime_model.js';

type SessionInternals = {
  createChatCtxUpdateEvents: (
    chatCtx: llm.ChatContext,
  ) => Promise<(realtime.ConversationItemCreateEvent | realtime.ConversationItemDeleteEvent)[]>;
  currentGeneration?: realtime.ResponseGeneration | realtime.DiscardedGeneration;
  discardedEventIds: Set<string>;
  handleConversationItemCreated: (event: realtime.ConversationItemCreatedEvent) => void;
  handleConversationItemInputAudioTranscriptionCompleted: (
    event: realtime.ConversationItemInputAudioTranscriptionCompletedEvent,
  ) => void;
  handleConversationItemInputAudioTranscriptionFailed: (
    event: realtime.ConversationItemInputAudioTranscriptionFailedEvent,
  ) => void;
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

  it('constructs RealtimeSession from a base OpenAI RealtimeModel', () => {
    vi.spyOn(Task, 'from').mockReturnValue({
      cancel: vi.fn(),
      done: true,
      result: Promise.resolve(undefined),
    } as unknown as Task<void>);
    try {
      const baseModel = new realtime.RealtimeModel({ apiKey: 'test-key' });
      expect(() => new RealtimeSession(baseModel)).not.toThrow();
    } finally {
      vi.restoreAllMocks();
    }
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

  function makeSession(): {
    realtimeSession: RealtimeSession;
    session: SessionInternals;
    emitted: EmittedTranscript[];
  } {
    const realtimeSession = new RealtimeModel({ apiKey: 'test-key' }).session();
    const session = realtimeSession as unknown as SessionInternals;
    session.currentGeneration = new realtime.DiscardedGeneration();
    const emitted: EmittedTranscript[] = [];
    realtimeSession.on('input_audio_transcription_completed', (event) => emitted.push(event));
    return { realtimeSession, session, emitted };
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

  function agentSpeaks(session: SessionInternals, responseId = 'resp'): void {
    session.handleResponseAudioDelta({
      type: 'response.audio.delta',
      event_id: 'evt',
      item_id: 'reply',
      response_id: responseId,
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

  function responseCreated(
    session: SessionInternals,
    discardedEventId?: string,
    responseId = 'resp',
    discard = true,
  ): void {
    if (discardedEventId && discard) session.discardedEventIds.add(discardedEventId);
    session.handleResponseCreated({
      type: 'response.created',
      event_id: 'evt',
      response: {
        id: responseId,
        object: 'realtime.response',
        status: 'in_progress',
        status_details: 'in_progress',
        output: [],
        ...(discardedEventId ? { metadata: { client_event_id: discardedEventId } } : {}),
      },
    });
  }

  function requestResponse(realtimeSession: RealtimeSession, clientEventId: string): void {
    realtimeSession.emit('openai_client_event_queued', {
      type: 'response.create',
      event_id: clientEventId,
      response: { metadata: { client_event_id: clientEventId } },
    });
  }

  function commitAudio(realtimeSession: RealtimeSession, eventId?: string): void {
    realtimeSession.emit('openai_client_event_queued', {
      type: 'input_audio_buffer.commit',
      ...(eventId ? { event_id: eventId } : {}),
    });
  }

  function userAudioItemCreated(session: SessionInternals, itemId: string): void {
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
    } as unknown as realtime.ConversationItemCreatedEvent);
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

  it('finalizes a held transcript when its response is discarded and ignores stale deltas', () => {
    const { session, emitted } = makeSession();
    mirror(session, ['item_1', 'user', '']);

    commit(session, 'item_1', 'hello there');
    expect(finals(emitted)).toEqual([]);

    responseCreated(session, 'discarded_reply', 'resp_1');
    expect(finals(emitted)).toEqual([['item_1', 'hello there']]);
    expect(remoteMessage(session, 'item_1').content).toEqual(['hello there']);

    // Stale delta from discarded reply must not flush a newer held turn.
    speechStarted(session, 'item_2');
    commit(session, 'item_2', 'second turn');
    agentSpeaks(session, 'resp_1');
    expect(finals(emitted)).toEqual([['item_1', 'hello there']]);
  });

  it('finalizes a stable held turn when interrupting an already-created silent response', async () => {
    const { realtimeSession, session, emitted } = makeSession();
    speechStarted(session, 'item_1');
    commit(session, 'item_1', 'hang on');
    responseCreated(session, undefined, 'resp_1', false);

    await realtimeSession.interrupt();
    expect(finals(emitted)).toEqual([['item_1', 'hang on']]);

    speechStarted(session, 'item_2');
    commit(session, 'item_2', 'later turn');
    agentSpeaks(session, 'resp_1');
    expect(finals(emitted)).toEqual([['item_1', 'hang on']]);

    // A throwing listener during interrupt() still cleans up the generation.
    const throwing = makeSession();
    speechStarted(throwing.session, 'item_1');
    commit(throwing.session, 'item_1', 'hang on');
    responseCreated(throwing.session, undefined, 'resp_1', false);
    const genBefore = throwing.session.currentGeneration as realtime.ResponseGeneration;
    throwing.realtimeSession.on('input_audio_transcription_completed', (ev) => {
      if (ev.isFinal) throw new Error('listener boom');
    });
    await expect(throwing.realtimeSession.interrupt()).resolves.toBeUndefined();
    expect(genBefore._doneFut.done).toBe(true);
    expect(throwing.session.currentGeneration).toBeInstanceOf(realtime.DiscardedGeneration);
  });

  it('flushes fallback completion when a resumed revision fails without a newer delta', () => {
    const { realtimeSession, session, emitted } = makeSession();
    commit(session, 'item_1', 'hello');
    speechStarted(session, 'item_1');
    realtimeSession.emit('openai_server_event_received', {
      type: 'conversation.item.input_audio_transcription.updated',
      item_id: 'item_1',
      transcript: 'hello more',
    });
    requestResponse(realtimeSession, 'req_1');
    responseCreated(session, 'req_1', 'resp_1');
    expect(finals(emitted)).toEqual([]);

    session.handleConversationItemInputAudioTranscriptionFailed({
      type: 'conversation.item.input_audio_transcription.failed',
      event_id: 'evt',
      item_id: 'item_1',
      content_index: 0,
      error: { type: 'server_error', code: 'failed', message: 'boom', param: null },
    });
    expect(finals(emitted)).toEqual([['item_1', 'hello']]);
  });

  it('retains an early finalized transcript until the realtime item arrives and updates remote history on partial failure', () => {
    const early = makeSession();
    commit(early.session, 'item_a', 'I need help');
    requestResponse(early.realtimeSession, 'req_a');
    responseCreated(early.session, 'req_a', 'resp_a');
    expect(finals(early.emitted)).toEqual([['item_a', 'I need help']]);
    expect(early.session.remoteChatCtx.get('item_a')).toBeNull();

    userAudioItemCreated(early.session, 'item_a');
    expect(finals(early.emitted)).toEqual([['item_a', 'I need help']]);
    expect(remoteMessage(early.session, 'item_a').content).toEqual(['I need help']);

    // Failed revision after a fresh delta updates remoteChatCtx with replacement semantics.
    const partial = makeSession();
    userAudioItemCreated(partial.session, 'item_1');
    commit(partial.session, 'item_1', 'hello');
    speechStarted(partial.session, 'item_1');
    (
      partial.session as unknown as {
        handleConversationItemInputAudioTranscriptionDelta: (ev: {
          type: 'conversation.item.input_audio_transcription.delta';
          event_id: string;
          item_id: string;
          content_index: number;
          delta: string;
        }) => void;
      }
    ).handleConversationItemInputAudioTranscriptionDelta({
      type: 'conversation.item.input_audio_transcription.delta',
      event_id: 'evt',
      item_id: 'item_1',
      content_index: 0,
      delta: 'hello world',
    });
    partial.session.handleConversationItemInputAudioTranscriptionFailed({
      type: 'conversation.item.input_audio_transcription.failed',
      event_id: 'evt',
      item_id: 'item_1',
      content_index: 0,
      error: { type: 'server_error', code: 'failed', message: 'boom', param: null },
    });
    expect(finals(partial.emitted)).toEqual([['item_1', 'hello world']]);
    expect(remoteMessage(partial.session, 'item_1').content).toEqual(['hello world']);
  });

  it('reconciles interim transcription before manual commit without corrupting the next turn', () => {
    const { realtimeSession, session, emitted } = makeSession();
    realtimeSession.emit('openai_server_event_received', {
      type: 'conversation.item.input_audio_transcription.updated',
      item_id: 'item_1',
      transcript: 'hel',
    });
    commitAudio(realtimeSession);
    realtimeSession.emit('openai_server_event_received', {
      type: 'input_audio_buffer.committed',
      item_id: 'item_1',
    });
    commit(session, 'item_1', 'hello');
    requestResponse(realtimeSession, 'req_1');
    responseCreated(session, 'req_1', 'resp_1');
    expect(finals(emitted)).toEqual([['item_1', 'hello']]);

    commitAudio(realtimeSession);
    realtimeSession.emit('openai_server_event_received', {
      type: 'input_audio_buffer.committed',
      item_id: 'item_2',
    });
    commit(session, 'item_2', 'second turn');
    expect(finals(emitted)).toEqual([['item_1', 'hello']]);
  });

  it('keeps a turn open when speech or an interim resumes before a discard', () => {
    const resumed = makeSession();
    commit(resumed.session, 'item_1', 'hello');
    requestResponse(resumed.realtimeSession, 'reply_1');
    speechStarted(resumed.session, 'item_1');
    responseCreated(resumed.session, 'reply_1');
    expect(finals(resumed.emitted)).toEqual([]);
    commit(resumed.session, 'item_1', 'hello and more');
    requestResponse(resumed.realtimeSession, 'reply_2');
    responseCreated(resumed.session, 'reply_2');
    expect(finals(resumed.emitted)).toEqual([['item_1', 'hello and more']]);

    const viaInterim = makeSession();
    commit(viaInterim.session, 'item_1', 'hello');
    requestResponse(viaInterim.realtimeSession, 'reply_1');
    transcript(viaInterim.session, 'item_1', 'hello and', 'in_progress');
    responseCreated(viaInterim.session, 'reply_1');
    expect(finals(viaInterim.emitted)).toEqual([]);
    commit(viaInterim.session, 'item_1', 'hello and more');
    viaInterim.session.resetInputTurnState();
    expect(finals(viaInterim.emitted)).toEqual([['item_1', 'hello and more']]);
  });

  it('ignores delayed discarded replies from greetings or earlier turns', () => {
    const greeting = makeSession();
    requestResponse(greeting.realtimeSession, 'greeting_reply');
    commit(greeting.session, 'item_1', 'hello');
    responseCreated(greeting.session, 'greeting_reply');
    expect(finals(greeting.emitted)).toEqual([]);

    const earlier = makeSession();
    commit(earlier.session, 'item_1', 'first');
    requestResponse(earlier.realtimeSession, 'turn_1_reply');
    speechStarted(earlier.session, 'item_2');
    commit(earlier.session, 'item_2', 'second');
    responseCreated(earlier.session, 'turn_1_reply');
    expect(finals(earlier.emitted)).toEqual([['item_1', 'first']]);
  });

  it('finalizes a manually committed turn whether discard arrives before or after transcription', () => {
    const after = makeSession();
    commitAudio(after.realtimeSession, 'c1');
    requestResponse(after.realtimeSession, 'manual_reply');
    userAudioItemCreated(after.session, 'item_1');
    commit(after.session, 'item_1', 'manual turn');
    responseCreated(after.session, 'manual_reply');
    expect(finals(after.emitted)).toEqual([['item_1', 'manual turn']]);

    const before = makeSession();
    commitAudio(before.realtimeSession, 'c1');
    userAudioItemCreated(before.session, 'item_1');
    requestResponse(before.realtimeSession, 'early_discard');
    responseCreated(before.session, 'early_discard');
    expect(finals(before.emitted)).toEqual([]);
    commit(before.session, 'item_1', 'late transcript');
    expect(finals(before.emitted)).toEqual([['item_1', 'late transcript']]);
  });

  it('drops deleted pending items without flushing them', () => {
    const { realtimeSession, session, emitted } = makeSession();
    userAudioItemCreated(session, 'item_1');
    commit(session, 'item_1', 'deleted turn');
    realtimeSession.emit('openai_server_event_received', {
      type: 'conversation.item.deleted',
      item_id: 'item_1',
    });
    session.remoteChatCtx.delete('item_1');
    requestResponse(realtimeSession, 'reply_1');
    responseCreated(session, 'reply_1');
    expect(finals(emitted)).toEqual([]);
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
