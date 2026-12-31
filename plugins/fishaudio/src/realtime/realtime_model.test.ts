// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { APIError, Task, llm } from '@livekit/agents';
import type { realtime } from '@livekit/agents-plugin-openai';
import { createServer } from 'node:http';
import type { ReadableStream } from 'node:stream/web';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RealtimeModel, RealtimeSession } from './realtime_model.js';

const capturedEvents = new WeakMap<TestSession, realtime.ClientEvent[]>();

class TestSession extends RealtimeSession {
  override sendEvent(event: realtime.ClientEvent): void {
    const events = capturedEvents.get(this) ?? [];
    events.push(event);
    capturedEvents.set(this, events);
    super.sendEvent(event);
  }

  queued(): realtime.ClientEvent[] {
    return capturedEvents.get(this)?.splice(0) ?? [];
  }

  event(event: unknown): void {
    const serverEvent = event as realtime.ServerEvent;
    switch (serverEvent.type as string) {
      case 'conversation.item.added':
        this.handleConversationItemCreated(
          serverEvent as unknown as realtime.ConversationItemCreatedEvent,
        );
        break;
      case 'conversation.item.deleted':
        this.handleConversationItemDeleted(serverEvent as realtime.ConversationItemDeletedEvent);
        break;
      case 'response.created':
        this.handleResponseCreated(serverEvent as realtime.ResponseCreatedEvent);
        break;
      case 'response.output_item.added':
        this.handleResponseOutputItemAdded(serverEvent as realtime.ResponseOutputItemAddedEvent);
        break;
      case 'response.content_part.added':
        this.handleResponseContentPartAdded(serverEvent as realtime.ResponseContentPartAddedEvent);
        break;
      case 'response.output_text.delta':
        this.handleResponseTextDelta(serverEvent as realtime.ResponseTextDeltaEvent);
        break;
      case 'response.output_audio.delta':
        this.handleResponseAudioDelta(serverEvent as realtime.ResponseAudioDeltaEvent);
        break;
      case 'response.output_audio_transcript.done':
        this.handleResponseAudioTranscriptDone(
          serverEvent as realtime.ResponseAudioTranscriptDoneEvent,
        );
        break;
      case 'response.content_part.done':
        this.handleResponseContentPartDone(serverEvent as realtime.ResponseContentPartDoneEvent);
        break;
      case 'response.output_item.done':
        this.handleResponseOutputItemDone(serverEvent as realtime.ResponseOutputItemDoneEvent);
        break;
      case 'response.done':
        this.handleResponseDone(serverEvent as realtime.ResponseDoneEvent);
        break;
    }
  }

  async chatEvents(chatCtx: llm.ChatContext) {
    return this.createChatCtxUpdateEvents(chatCtx);
  }

  async connect() {
    return this.createWsConn();
  }
}

type FishState = {
  activeResponseId?: string;
  currentGeneration?: realtime.ResponseGeneration | realtime.DiscardedGeneration;
  deferredEvents: Array<{ responseId: string; event: unknown }>;
  discardedEventIds: Set<string>;
  droppedReplies: Map<string, string[]>;
  pendingCallIds: Set<string>;
  skipsToolWait: Map<string, boolean>;
};

const state = (target: TestSession) => target as unknown as FishState;

function session(
  options: ConstructorParameters<typeof RealtimeModel>[0] = {},
  sessionOptions?: llm.RealtimeSessionOptions,
): TestSession {
  return new TestSession(new RealtimeModel({ apiKey: 'fake', ...options }), sessionOptions);
}

function responseCreated(
  id: string = 'resp_1',
  metadata?: Record<string, string>,
): realtime.ResponseCreatedEvent {
  return {
    type: 'response.created',
    event_id: 'evt',
    response: { id, object: 'realtime.response', output: [], metadata },
  } as unknown as realtime.ResponseCreatedEvent;
}

function clientEventId(event: realtime.ResponseCreateEvent | undefined): string {
  const id = event?.response?.metadata?.client_event_id;
  if (!id) throw new Error('response.create has no client event ID');
  return id;
}

function responseDone(
  id: string,
  status: 'completed' | 'cancelled' | 'failed' = 'completed',
): realtime.ResponseDoneEvent {
  return {
    type: 'response.done',
    event_id: 'evt',
    response: { id, object: 'realtime.response', status, output: [] },
  } as unknown as realtime.ResponseDoneEvent;
}

function message(id: string, role: 'user' | 'assistant' = 'assistant') {
  return {
    id,
    object: 'realtime.item',
    type: 'message',
    role,
    content: [],
  } as const;
}

function itemAdded(id: string, role: 'user' | 'assistant'): unknown {
  return {
    type: 'conversation.item.added',
    event_id: 'evt',
    previous_item_id: null,
    item: message(id, role),
  };
}

function replyEvents(responseId: string, itemId: string): unknown[] {
  const item = message(itemId);
  return [
    responseCreated(responseId),
    {
      type: 'response.output_item.added',
      event_id: 'evt',
      response_id: responseId,
      output_index: 0,
      item,
    },
    {
      type: 'response.output_audio.delta',
      event_id: 'evt',
      response_id: responseId,
      item_id: itemId,
      output_index: 0,
      content_index: 0,
      delta: Buffer.alloc(480).toString('base64'),
    },
    {
      type: 'response.output_item.done',
      event_id: 'evt',
      response_id: responseId,
      output_index: 0,
      item,
    },
    responseDone(responseId),
  ];
}

function markAudio(target: TestSession, responseId: string, itemId: string): void {
  target.event({
    type: 'response.content_part.added',
    event_id: 'evt',
    response_id: responseId,
    item_id: itemId,
    output_index: 0,
    content_index: 0,
    part: { type: 'audio', transcript: '' },
  });
}

function toolCallItem(callId: string) {
  return {
    id: 'item_call',
    object: 'realtime.item',
    type: 'function_call',
    call_id: callId,
    name: 'get_weather',
    arguments: '{}',
  } as const;
}

function toolResponse(target: TestSession, callId: string): void {
  target.event(responseCreated('resp_1'));
  target.event({
    type: 'response.output_item.done',
    event_id: 'evt',
    response_id: 'resp_1',
    output_index: 0,
    item: toolCallItem(callId),
  });
  target.event(responseDone('resp_1'));
}

function generations(target: TestSession): llm.GenerationCreatedEvent[] {
  const result: llm.GenerationCreatedEvent[] = [];
  target.on('generation_created', (event) => result.push(event));
  return result;
}

async function streamValues<T>(stream: ReadableStream<T>): Promise<T[]> {
  const values: T[] = [];
  for await (const value of stream) values.push(value);
  return values;
}

function mirror(target: TestSession): Array<[string, string]> {
  return target.chatCtx.items.map((item) => [item.id, item.type]);
}

async function nextTurn(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

async function waitForEvent(
  target: TestSession,
  type: realtime.ClientEvent['type'],
): Promise<void> {
  await vi.waitFor(() => {
    expect(capturedEvents.get(target)?.some((event) => event.type === type)).toBe(true);
  });
}

async function sendToolResult(
  target: TestSession,
  callId: string,
): Promise<realtime.ConversationItemCreateEvent> {
  const ctx = new llm.ChatContext([
    llm.FunctionCallOutput.create({
      id: 'item_result',
      callId,
      output: 'sunny',
      isError: false,
    }),
  ]);
  target.queued();
  const update = target.updateChatCtx(ctx);
  await waitForEvent(target, 'conversation.item.create');
  const sent = target
    .queued()
    .find(
      (event): event is realtime.ConversationItemCreateEvent =>
        event.type === 'conversation.item.create',
    );
  if (!sent) throw new Error('tool result was not queued');
  target.event({
    type: 'conversation.item.added',
    event_id: 'evt',
    previous_item_id: null,
    item: sent.item,
  });
  await update;
  return sent;
}

async function requestDetails(
  options: ConstructorParameters<typeof RealtimeModel>[0] = {},
): Promise<{ url?: string; authorization?: string; userAgent?: string; error: unknown }> {
  let url: string | undefined;
  let authorization: string | undefined;
  let userAgent: string | undefined;
  const server = createServer((request, response) => {
    url = request.url;
    authorization = request.headers.authorization;
    userAgent = request.headers['user-agent'];
    response.writeHead(403, { 'x-fish-error-code': 'feature_required' });
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('test server did not bind');
  let error: unknown;
  try {
    await session({ ...options, baseURL: `ws://127.0.0.1:${address.port}/v1/realtime` }).connect();
  } catch (caught) {
    error = caught;
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((closeError) => (closeError ? reject(closeError) : resolve())),
    );
  }
  return { url, authorization, userAgent, error };
}

describe('Fish Audio realtime', () => {
  beforeEach(() => {
    vi.spyOn(Task, 'from').mockReturnValue({
      cancel: vi.fn(),
      done: true,
      result: Promise.resolve(undefined),
    } as unknown as Task<void>);
  });

  afterEach(() => vi.restoreAllMocks());

  it('capabilities', () => {
    const model = new RealtimeModel({ apiKey: 'fake' });
    expect(model.model).toBe('realtime-1-mini');
    expect(model.capabilities).toMatchObject({
      turnDetection: true,
      canDisableTurnDetection: true,
      userTranscription: true,
      autoToolReplyGeneration: true,
      perResponseToolChoice: false,
    });
  });

  it('api key is required', () => {
    const old = process.env.FISH_API_KEY;
    delete process.env.FISH_API_KEY;
    expect(() => new RealtimeModel()).toThrow(/FISH_API_KEY/);
    process.env.FISH_API_KEY = old;
  });

  it('names the plugin in the User-Agent', async () => {
    const { userAgent } = await requestDetails({ apiKey: 'fake' });
    expect(userAgent).toMatch(/^livekit-agents-plugin-fishaudio\/\S+$/);
  });

  it('empty api key is refused', () => {
    const oldFish = process.env.FISH_API_KEY;
    const oldOpenAI = process.env.OPENAI_API_KEY;
    process.env.FISH_API_KEY = '';
    process.env.OPENAI_API_KEY = 'sk-not-for-fish';
    expect(() => new RealtimeModel()).toThrow(/FISH_API_KEY/);
    process.env.FISH_API_KEY = oldFish;
    process.env.OPENAI_API_KEY = oldOpenAI;
  });

  it('azure settings in the environment are ignored', async () => {
    const old = process.env.OPENAI_API_VERSION;
    process.env.OPENAI_API_VERSION = '2024-10-01-preview';
    const request = await requestDetails();
    process.env.OPENAI_API_VERSION = old;
    expect(request.url).toBe('/v1/realtime?model=realtime-1-mini');
    expect(request.authorization).toBe('Bearer fake');
  });

  it('turn detection the caller set is not turned off', () => {
    const model = new RealtimeModel({
      apiKey: 'fake',
      turnDetection: { type: 'semantic_vad', create_response: false },
    });
    expect(model.capabilities.canDisableTurnDetection).toBe(false);
  });

  it('session update carries the Fish settings', () => {
    expect(session().queued()[0]).toMatchObject({
      type: 'session.update',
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
    });
  });

  it('session update carries the options given', () => {
    const target = session({
      voice: '0123456789abcdef0123456789abcdef',
      language: 'ja',
      clock: 'input',
      inputTranscription: false,
      turnDetection: { type: 'semantic_vad', eagerness: 'low' },
    });
    const update = target.queued()[0] as realtime.SessionUpdateEvent;
    expect(update.session.audio?.output?.voice).toBe('0123456789abcdef0123456789abcdef');
    expect(update.session.audio?.input?.turn_detection).toEqual({
      type: 'semantic_vad',
      eagerness: 'low',
    });
    expect(update.session.audio?.input?.transcription).toBeNull();
    expect((update.session as unknown as { fish: unknown }).fish).toEqual({
      clock: 'input',
      language: 'ja',
    });
    expect(target.realtimeModel.capabilities.userTranscription).toBe(false);
  });

  it.each([
    ['en_us', 'en-US'],
    ['english', 'en'],
  ])('language is sent as a BCP-47 tag: %s -> %s', (given, sent) => {
    const update = session({ language: given }).queued()[0] as realtime.SessionUpdateEvent;
    expect((update.session as unknown as { fish: { language: string } }).fish.language).toBe(sent);
  });

  it('session without turn detection tells the server', () => {
    const target = session({}, { turnDetectionDisabled: true });
    const update = target.queued()[0] as realtime.SessionUpdateEvent;
    expect(update.session.audio?.input?.turn_detection).toBeNull();
  });

  it('URL carries the model', async () => {
    const request = await requestDetails();
    expect(request.url).toBe('/v1/realtime?model=realtime-1-mini');
    expect(request.authorization).toBe('Bearer fake');
  });

  it('instructions and tools updates keep only what the server reads', async () => {
    const weather = llm.tool({
      name: 'get_weather',
      description: 'Get the current weather for a city.',
      execute: async () => 'sunny',
    });
    const target = session();
    target.queued();
    await target.updateInstructions('Be brief.');
    await target.updateTools(new llm.ToolContext([weather]));
    const [instructions, tools] = target.queued() as realtime.SessionUpdateEvent[];
    expect(Object.keys(instructions!.session).sort()).toEqual(['fish', 'instructions', 'type']);
    expect(instructions!.session.instructions).toBe('Be brief.');
    expect(Object.keys(tools!.session).sort()).toEqual(['fish', 'tools', 'type']);
    expect(tools!.session.tools?.[0]).toMatchObject({ type: 'function', name: 'get_weather' });
  });

  it('function call of a held response waits for the one speaking', async () => {
    const target = session();
    const created = generations(target);
    target.event(responseCreated('resp_1'));
    target.event(responseCreated('resp_2'));
    target.event({
      type: 'response.output_item.done',
      event_id: 'evt',
      response_id: 'resp_2',
      output_index: 0,
      item: toolCallItem('call_1'),
    });
    expect(created.map((event) => event.responseId)).toEqual(['resp_1']);
    const reader = created[0]!.functionStream.getReader();
    const read = reader.read();
    await nextTurn();
    expect(await Promise.race([read.then(() => 'read'), Promise.resolve('pending')])).toBe(
      'pending',
    );
    await reader.cancel();
  });

  it('response without metadata is not taken for a waiting generate reply', async () => {
    const target = session();
    target.queued();
    const abort = new AbortController();
    const reply = target.generateReply('Greet the user.', { signal: abort.signal });
    const created = generations(target);
    target.event(responseCreated());
    expect(created[0]?.userInitiated).toBe(false);
    let settled = false;
    void reply.finally(() => (settled = true)).catch(() => {});
    await nextTurn();
    expect(settled).toBe(false);
    abort.abort();
    await expect(reply).rejects.toThrow();
  });

  it("response with nothing waiting is the server's own", () => {
    const target = session();
    const created = generations(target);
    target.event(responseCreated());
    expect(created[0]?.userInitiated).toBe(false);
  });

  it('refused key is not retried', async () => {
    const request = await requestDetails();
    expect(request.error).toMatchObject({
      statusCode: 403,
      retryable: false,
      body: { code: 'feature_required' },
    });
  });

  it('items without a previous item go at the end', () => {
    const target = session();
    target.event(itemAdded('item_user', 'user'));
    target.event(itemAdded('item_reply', 'assistant'));
    target.event(itemAdded('item_user_2', 'user'));
    expect(mirror(target)).toEqual([
      ['item_user', 'message'],
      ['item_reply', 'message'],
      ['item_user_2', 'message'],
    ]);
  });

  it('tool result keeps the call ID', async () => {
    const target = session();
    const callId = 'call_0532b63ae73d4a468bb2527320e72d0b';
    const created = await sendToolResult(target, callId);
    expect(
      (created.item as realtime.FunctionCallItem | realtime.FunctionCallOutputItem).call_id,
    ).toBe(callId);
    expect(mirror(target)).toEqual([['item_result', 'function_call_output']]);
  });

  it('item removed from the chat context is deleted', async () => {
    const target = session();
    target.event(itemAdded('item_user', 'user'));
    target.queued();
    const update = target.updateChatCtx(llm.ChatContext.empty());
    await waitForEvent(target, 'conversation.item.delete');
    const sent = target.queued().find((event) => event.type === 'conversation.item.delete');
    expect(sent).toMatchObject({ type: 'conversation.item.delete', item_id: 'item_user' });
    target.event({ type: 'conversation.item.deleted', event_id: 'evt', item_id: 'item_user' });
    await update;
    expect(mirror(target)).toEqual([]);
  });

  it('reply nobody heard is left for the server to cut', async () => {
    const target = session();
    replyEvents('resp_1', 'item_reply')
      .slice(0, 3)
      .forEach((event) => target.event(event));
    target.queued();
    await target.truncate({
      messageId: 'item_reply',
      modalities: ['audio', 'text'],
      audioEndMs: 0,
    });
    expect(target.queued()).toEqual([]);
  });

  it('reply the server cancelled is left for it to cut', async () => {
    const target = session();
    replyEvents('resp_1', 'item_reply')
      .slice(0, 4)
      .forEach((event) => target.event(event));
    target.event(responseDone('resp_1', 'cancelled'));
    target.queued();
    await target.truncate({
      messageId: 'item_reply',
      modalities: ['audio', 'text'],
      audioEndMs: 0,
    });
    expect(target.queued()).toEqual([]);
  });

  it('finished reply nobody heard is deleted', async () => {
    const target = session();
    const events = replyEvents('resp_1', 'item_reply');
    events.slice(0, 2).forEach((event) => target.event(event));
    markAudio(target, 'resp_1', 'item_reply');
    events.slice(2).forEach((event) => target.event(event));
    target.queued();
    await target.truncate({
      messageId: 'item_reply',
      modalities: ['audio', 'text'],
      audioEndMs: 0,
    });
    expect(target.queued()).toMatchObject([
      { type: 'conversation.item.delete', item_id: 'item_reply' },
    ]);
  });

  it('response that starts before the tool result waits for it', async () => {
    const target = session();
    const created = generations(target);
    const callId = 'call_0532b63ae73d4a468bb2527320e72d0b';
    toolResponse(target, callId);
    replyEvents('resp_2', 'item_reply')
      .slice(0, 3)
      .forEach((event) => target.event(event));
    expect(created.map((event) => event.responseId)).toEqual(['resp_1']);
    await sendToolResult(target, callId);
    expect(created.map((event) => event.responseId)).toEqual(['resp_1', 'resp_2']);
  });

  it('held response the server cancels is never played', () => {
    const target = session();
    const created = generations(target);
    toolResponse(target, 'call_0532b63ae73d4a468bb2527320e72d0b');
    replyEvents('resp_2', 'item_held')
      .slice(0, 3)
      .forEach((event) => target.event(event));
    target.event(responseDone('resp_2', 'cancelled'));
    replyEvents('resp_3', 'item_answer')
      .slice(0, 3)
      .forEach((event) => target.event(event));
    expect(created.map((event) => event.responseId)).toEqual(['resp_1', 'resp_3']);
  });

  it('requested reply does not wait for the tool result', async () => {
    const target = session();
    target.queued();
    toolResponse(target, 'call_0532b63ae73d4a468bb2527320e72d0b');
    const reply = target.generateReply('Read out the checklist.');
    const create = target
      .queued()
      .find((event): event is realtime.ResponseCreateEvent => event.type === 'response.create');
    target.event(responseCreated('resp_2', { client_event_id: clientEventId(create) }));
    await expect(reply).resolves.toMatchObject({ responseId: 'resp_2' });
  });

  it('response that starts early waits for the one being spoken', async () => {
    const target = session();
    const created = generations(target);
    const first = replyEvents('resp_1', 'item_1');
    const second = replyEvents('resp_2', 'item_2');
    first.slice(0, 3).forEach((event) => target.event(event));
    second.slice(0, 3).forEach((event) => target.event(event));
    expect(created.map((event) => event.responseId)).toEqual(['resp_1']);
    first.slice(3).forEach((event) => target.event(event));
    expect(created.map((event) => event.responseId)).toEqual(['resp_1', 'resp_2']);
    second.slice(3).forEach((event) => target.event(event));
    expect(state(target).currentGeneration).toBeUndefined();
    expect(state(target).deferredEvents).toEqual([]);

    const delivered = await Promise.all(
      created.map(async (generation) => {
        const [deliveredMessage] = await streamValues(generation.messageStream);
        return [
          deliveredMessage!.messageId,
          (await streamValues(deliveredMessage!.audioStream)).length,
        ];
      }),
    );
    expect(delivered).toEqual([
      ['item_1', 1],
      ['item_2', 1],
    ]);
  });

  it('reply to the user during a tool call is not held', () => {
    const target = session();
    const created = generations(target);
    toolResponse(target, 'call_0532b63ae73d4a468bb2527320e72d0b');
    target.event(itemAdded('item_user', 'user'));
    replyEvents('resp_2', 'item_answer')
      .slice(0, 3)
      .forEach((event) => target.event(event));
    expect(created.map((event) => event.responseId)).toEqual(['resp_1', 'resp_2']);
  });

  it('stray response done does not end the reply being spoken', async () => {
    const target = session();
    const created = generations(target);
    const first = replyEvents('resp_1', 'item_1');
    first.slice(0, 3).forEach((event) => target.event(event));
    replyEvents('resp_2', 'item_2')
      .slice(0, 3)
      .forEach((event) => target.event(event));
    target.event(responseDone('resp_old', 'cancelled'));
    expect(created).toHaveLength(1);
    expect(state(target).activeResponseId).toBe('resp_1');
    expect(state(target).currentGeneration).toBeDefined();

    // the reply being spoken keeps streaming after the stray completion
    target.event(first[2]);
    first.slice(3).forEach((event) => target.event(event));
    const [deliveredMessage] = await streamValues(created[0]!.messageStream);
    expect(deliveredMessage!.messageId).toBe('item_1');
    expect(await streamValues(deliveredMessage!.audioStream)).toHaveLength(2);
  });

  it('tool reply held before the user spoke still waits for the result', () => {
    const target = session();
    const created = generations(target);
    const callId = 'call_0532b63ae73d4a468bb2527320e72d0b';
    target.event(responseCreated('resp_1'));
    target.event({
      type: 'response.output_item.done',
      event_id: 'evt',
      response_id: 'resp_1',
      output_index: 0,
      item: toolCallItem(callId),
    });
    replyEvents('resp_2', 'item_tool_reply')
      .slice(0, 3)
      .forEach((event) => target.event(event));
    target.event(itemAdded('item_user', 'user'));
    target.event(responseDone('resp_1'));
    replyEvents('resp_3', 'item_answer')
      .slice(0, 3)
      .forEach((event) => target.event(event));
    expect(created.map((event) => event.responseId)).toEqual(['resp_1', 'resp_3']);
  });

  it('turn the server does not answer does not release the tool reply', () => {
    const target = session({ turnDetection: { type: 'semantic_vad', create_response: false } });
    const created = generations(target);
    toolResponse(target, 'call_0532b63ae73d4a468bb2527320e72d0b');
    target.event(itemAdded('item_user', 'user'));
    replyEvents('resp_2', 'item_tool_reply')
      .slice(0, 3)
      .forEach((event) => target.event(event));
    expect(created).toHaveLength(1);
  });

  it('interrupt cancels a held reply', async () => {
    const target = session({}, { turnDetectionDisabled: true });
    const created = generations(target);
    const callId = 'call_0532b63ae73d4a468bb2527320e72d0b';
    toolResponse(target, callId);
    const held = replyEvents('resp_2', 'item_held');
    held.slice(0, 3).forEach((event) => target.event(event));
    target.queued();
    await target.interrupt();
    expect(target.queued().map((event) => event.type)).toEqual(['response.cancel']);
    await sendToolResult(target, callId);
    held.slice(3).forEach((event) => target.event(event));
    replyEvents('resp_3', 'item_answer')
      .slice(0, 3)
      .forEach((event) => target.event(event));
    expect(created.map((event) => event.responseId)).toEqual(['resp_1', 'resp_3']);
  });

  it('tool call of a discarded response does not hold later replies', async () => {
    const target = session();
    target.queued();
    const created = generations(target);
    const abort = new AbortController();
    const reply = target.generateReply('Read out the checklist.', { signal: abort.signal });
    const create = target
      .queued()
      .find((event): event is realtime.ResponseCreateEvent => event.type === 'response.create');
    abort.abort();
    await expect(reply).rejects.toThrow();
    target.event(responseCreated('resp_1', { client_event_id: clientEventId(create) }));
    target.event({
      type: 'response.output_item.done',
      event_id: 'evt',
      response_id: 'resp_1',
      output_index: 0,
      item: toolCallItem('call_0532b63ae73d4a468bb2527320e72d0b'),
    });
    target.event(responseDone('resp_1', 'cancelled'));
    replyEvents('resp_2', 'item_answer')
      .slice(0, 3)
      .forEach((event) => target.event(event));
    expect(created.map((event) => event.responseId)).toEqual(['resp_2']);
  });

  it('user item the client sent does not release the tool reply', () => {
    const target = session();
    const created = generations(target);
    toolResponse(target, 'call_0532b63ae73d4a468bb2527320e72d0b');
    target.sendEvent({
      type: 'conversation.item.create',
      item: {
        id: 'item_frame',
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'a frame' }],
      },
    } as realtime.ConversationItemCreateEvent);
    target.event(itemAdded('item_frame', 'user'));
    replyEvents('resp_2', 'item_tool_reply')
      .slice(0, 3)
      .forEach((event) => target.event(event));
    expect(created).toHaveLength(1);
  });

  it('interrupt forgets a held reply that already finished', async () => {
    const target = session();
    replyEvents('resp_1', 'item_1')
      .slice(0, 3)
      .forEach((event) => target.event(event));
    replyEvents('resp_2', 'item_2').forEach((event) => target.event(event));
    target.queued();
    await target.interrupt();
    const sent = target.queued();
    expect(sent.map((event) => event.type)).toEqual([
      'response.cancel',
      'conversation.item.delete',
    ]);
    expect((sent[1] as realtime.ConversationItemDeleteEvent).item_id).toBe('item_2');
    expect(state(target).droppedReplies.size).toBe(0);
    expect(state(target).skipsToolWait.has('resp_2')).toBe(false);
    expect(state(target).deferredEvents).toEqual([]);
  });

  it('fatal error of a held reply ends the session', () => {
    const target = session();
    replyEvents('resp_1', 'item_1')
      .slice(0, 3)
      .forEach((event) => target.event(event));
    replyEvents('resp_2', 'item_2')
      .slice(0, 3)
      .forEach((event) => target.event(event));
    target.event({
      type: 'response.done',
      event_id: 'evt',
      response: {
        id: 'resp_2',
        object: 'realtime.response',
        status: 'failed',
        output: [],
        status_details: {
          type: 'failed',
          error: { type: 'insufficient_quota', code: 'insufficient_quota', message: 'quota' },
        },
      },
    });
    expect(() => target.event(replyEvents('resp_1', 'item_1').at(-1)!)).toThrow(APIError);
  });

  it('interrupt ends a generate reply waiting on a held reply', async () => {
    const target = session();
    target.queued();
    replyEvents('resp_1', 'item_1')
      .slice(0, 3)
      .forEach((event) => target.event(event));
    const reply = target.generateReply('Read out the checklist.');
    const create = target
      .queued()
      .find((event): event is realtime.ResponseCreateEvent => event.type === 'response.create');
    target.event(responseCreated('resp_2', { client_event_id: clientEventId(create) }));
    await target.interrupt();
    await expect(reply).rejects.toThrow(llm.RealtimeError);
    expect(target.queued().map((event) => event.type)).toEqual(['response.cancel']);
    expect(state(target).discardedEventIds.size).toBe(0);
  });

  it('text of a held reply is held too', () => {
    const target = session();
    toolResponse(target, 'call_0532b63ae73d4a468bb2527320e72d0b');
    replyEvents('resp_2', 'item_held')
      .slice(0, 2)
      .forEach((event) => target.event(event));
    target.event({
      type: 'response.output_text.delta',
      event_id: 'evt',
      response_id: 'resp_2',
      item_id: 'item_held',
      output_index: 0,
      content_index: 0,
      delta: 'sunny',
    });
    expect(
      (state(target).deferredEvents.at(-1)?.event as realtime.ResponseTextDeltaEvent).delta,
    ).toBe('sunny');
  });

  it('end of the transcript and parts of a held reply is held too', () => {
    const target = session();
    const created = generations(target);
    toolResponse(target, 'call_0532b63ae73d4a468bb2527320e72d0b');
    replyEvents('resp_2', 'item_held')
      .slice(0, 3)
      .forEach((event) => target.event(event));
    const ends = [
      {
        type: 'response.output_audio_transcript.done',
        event_id: 'evt',
        response_id: 'resp_2',
        item_id: 'item_held',
        output_index: 0,
        content_index: 0,
        transcript: 'sunny',
      },
      {
        type: 'response.content_part.done',
        event_id: 'evt',
        response_id: 'resp_2',
        item_id: 'item_held',
        output_index: 0,
        content_index: 0,
        part: { type: 'text', text: 'sunny' },
      },
    ];
    // nothing is being spoken, so the base handlers would throw on these
    ends.forEach((event) => expect(() => target.event(event)).not.toThrow());
    expect(created.map((event) => event.responseId)).toEqual(['resp_1']);
    expect(
      state(target)
        .deferredEvents.slice(-2)
        .map(({ event }) => event),
    ).toEqual(ends);
  });

  it('generate reply of a held reply the server cancels ends', async () => {
    const target = session();
    target.queued();
    replyEvents('resp_1', 'item_1')
      .slice(0, 3)
      .forEach((event) => target.event(event));
    const reply = target.generateReply('Read out the checklist.');
    const create = target
      .queued()
      .find((event): event is realtime.ResponseCreateEvent => event.type === 'response.create');
    target.event(responseCreated('resp_2', { client_event_id: clientEventId(create) }));
    target.event(responseDone('resp_2', 'cancelled'));
    target.event(replyEvents('resp_1', 'item_1').at(-1)!);
    await expect(reply).rejects.toThrow(llm.RealtimeError);
  });

  it('interrupted held reply finished later is deleted', async () => {
    const target = session();
    replyEvents('resp_1', 'item_1')
      .slice(0, 3)
      .forEach((event) => target.event(event));
    const held = replyEvents('resp_2', 'item_2');
    held.slice(0, 3).forEach((event) => target.event(event));
    await target.interrupt();
    target.queued();
    held.slice(3).forEach((event) => target.event(event));
    const sent = target.queued();
    expect(sent.map((event) => event.type)).toEqual(['conversation.item.delete']);
    expect((sent[0] as realtime.ConversationItemDeleteEvent).item_id).toBe('item_2');
    expect(state(target).droppedReplies.size).toBe(0);
  });

  it('interrupted held reply ending keeps the tool calls pending', async () => {
    const target = session();
    const callId = 'call_0532b63ae73d4a468bb2527320e72d0b';
    toolResponse(target, callId);
    replyEvents('resp_2', 'item_held')
      .slice(0, 3)
      .forEach((event) => target.event(event));
    await target.interrupt();
    target.event(responseDone('resp_2', 'cancelled'));
    expect(state(target).pendingCallIds).toEqual(new Set([callId]));
  });

  it('finished reply the user read part of is kept', async () => {
    const target = session();
    replyEvents('resp_1', 'item_reply').forEach((event) => target.event(event));
    target.queued();
    await target.truncate({
      messageId: 'item_reply',
      modalities: ['audio', 'text'],
      audioEndMs: 0,
      audioTranscript: "It's sunny",
    });
    expect(target.queued()).toEqual([]);
  });

  it('unheard reply that finishes after the cut is deleted', async () => {
    const target = session();
    const events = replyEvents('resp_1', 'item_reply');
    events.slice(0, 2).forEach((event) => target.event(event));
    markAudio(target, 'resp_1', 'item_reply');
    events.slice(2, 4).forEach((event) => target.event(event));
    target.queued();
    await target.truncate({
      messageId: 'item_reply',
      modalities: ['audio', 'text'],
      audioEndMs: 0,
    });
    expect(target.queued()).toEqual([]);
    target.event(events[4]);
    const sent = target.queued();
    expect(sent.map((event) => event.type)).toEqual(['conversation.item.delete']);
    expect((sent[0] as realtime.ConversationItemDeleteEvent).item_id).toBe('item_reply');
  });
});
