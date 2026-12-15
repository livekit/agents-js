// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0

/**
 * Hermetic tests for the Zoom Voice Agent realtime model.
 *
 * A local WebSocket server stands in for Zoom Voice Agent and speaks the live-session protocol
 * (`voice-agent.zoom.v2` subprotocol, server events in `{"type", "payload"}` envelopes).
 */
import { APIStatusError, initializeLogger, llm, type metrics } from '@livekit/agents';
import { AudioFrame } from '@livekit/rtc-node';
import type { IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type WebSocket, WebSocketServer } from 'ws';
import {
  RealtimeModel,
  type RealtimeModelOptions,
  type RealtimeSession,
} from './realtime_model.js';

const API_KEY = 'test-key';
const LONG_CALL_ID = 'call_7552bb1e87185342b467aa230c2ae072'; // Zoom's are 37 characters
const FAST_RETRY = { maxRetry: 2, retryIntervalMs: 10, timeoutMs: 5000 };
const NO_RETRY = { maxRetry: 0, retryIntervalMs: 10, timeoutMs: 5000 };
const REPLY_TIMEOUT_MS = 10000; // how long a sent reply request waits for response.created

// Fakes timeouts so a test can jump past the reply timeout; time still advances on its own, so
// the WebSocket traffic and the waits in between keep working.
function useFakeTimeouts(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
}

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

class Conn {
  events: Json[] = [];
  audio: Buffer[] = [];
  // the last conversation item, which the next one is placed after
  lastItem?: string;
  outputs = 0;
  #sent = 0;

  constructor(
    readonly ws: WebSocket,
    readonly headers: IncomingHttpHeaders,
    readonly protocol: string,
  ) {}

  get audioBytes(): number {
    return this.audio.reduce((n, b) => n + b.length, 0);
  }

  ofType(type: string): Json[] {
    return this.events.filter((e) => e.type === type);
  }

  emit(type: string, payload: Json = {}): void {
    // like Zoom, every server event carries its own event_id
    this.#sent += 1;
    this.ws.send(
      JSON.stringify({ type, payload: { type, event_id: `event_${this.#sent}`, ...payload } }),
    );
  }

  /** Announce a conversation item; like Zoom, a connection's first has no previous id. */
  addItem(item: Json, type = 'conversation.item.added'): void {
    this.emit(type, { item, ...(this.lastItem ? { previous_item_id: this.lastItem } : {}) });
    this.lastItem = item.id;
  }
}

class FakeVoiceAgent {
  conns: Conn[] = [];
  onEvent?: (conn: Conn, event: Json) => void;
  rejectUpdate?: string;
  status = 101;
  // accept the WebSocket, then close it before the session is configured
  closeOnConnect = false;
  // acknowledge function results as conversation.item.created
  ackOutputs = true;
  server!: WebSocketServer;
  url = '';

  async start(): Promise<void> {
    this.server = new WebSocketServer({
      port: 0,
      handleProtocols: (protocols) =>
        protocols.has('voice-agent.zoom.v2') ? 'voice-agent.zoom.v2' : false,
      verifyClient: (_info, callback) =>
        this.status === 101 ? callback(true) : callback(false, this.status),
    });
    await new Promise<void>((resolve) => this.server.once('listening', resolve));
    this.url = `ws://127.0.0.1:${(this.server.address() as AddressInfo).port}/live`;
    this.server.on('connection', (ws, request) => {
      const conn = new Conn(ws, request.headers, ws.protocol);
      this.conns.push(conn);
      if (this.closeOnConnect) {
        ws.close();
        return;
      }
      conn.emit('session.created', { session: { id: 'sess_1' } });
      ws.on('message', (data) => {
        const event = JSON.parse(data.toString()) as Json;
        conn.events.push(event);
        if (event.type === 'input_audio_buffer.append') {
          conn.audio.push(Buffer.from(event.audio, 'base64'));
        } else if (
          event.type === 'conversation.item.create' &&
          event.item.type === 'function_call_output' &&
          this.ackOutputs
        ) {
          // Zoom acknowledges a function result as conversation.item.created
          conn.outputs += 1;
          conn.addItem(
            { id: `item_out_${conn.outputs}`, status: 'completed', ...event.item },
            'conversation.item.created',
          );
        } else if (event.type === 'session.update') {
          if (this.rejectUpdate) {
            ws.send(
              JSON.stringify({
                type: 'error',
                payload: {
                  type: 'error',
                  error: { type: 'invalid_request_error', message: this.rejectUpdate },
                },
              }),
            );
            return;
          }
          conn.emit('session.updated', { session: { id: 'sess_1', ...event.session } });
        }
        this.onEvent?.(conn, event);
      });
    });
  }

  async conn(index = 0): Promise<Conn> {
    await waitFor(() => this.conns.length > index);
    return this.conns[index]!;
  }

  async stop(): Promise<void> {
    for (const client of this.server.clients) client.terminate();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

async function waitFor(predicate: () => unknown, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await sleep(5);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const getOrderStatus = llm.tool({
  name: 'get_order_status',
  description: 'Get the current status of an order.',
  parameters: {
    type: 'object',
    properties: { order_id: { type: 'string', description: 'The order number.' } },
    required: ['order_id'],
  },
  execute: async () => 'shipped',
});

function userTurn(conn: Conn, itemId = 'user_1', transcript = 'Hi'): void {
  conn.emit('input_audio_buffer.speech_started', { item_id: itemId, audio_start_ms: 0 });
  conn.emit('input_audio_buffer.speech_stopped', { item_id: itemId, audio_end_ms: 900 });
  conn.emit('input_audio_buffer.committed', { item_id: itemId });
  conn.addItem({
    id: itemId,
    type: 'message',
    role: 'user',
    status: 'completed',
    content: [{ type: 'input_audio', transcript }],
  });
  conn.emit('conversation.item.input_audio_transcription.completed', {
    item_id: itemId,
    content_index: 0,
    transcript,
    usage: { type: 'duration', seconds: 0.9 },
  });
}

function functionCall(conn: Conn, responseId = 'resp_fc', itemId = 'item_fc'): void {
  const args = '{"order_id":"123"}';
  conn.emit('response.created', { response: { id: responseId, status: 'in_progress' } });
  const item = {
    id: itemId,
    type: 'function_call',
    call_id: LONG_CALL_ID,
    name: 'get_order_status',
  };
  conn.emit('response.output_item.added', {
    response_id: responseId,
    output_index: 0,
    item: { ...item, arguments: '', status: 'in_progress' },
  });
  conn.addItem({ ...item, arguments: '', status: 'in_progress' });
  conn.emit('response.output_item.done', {
    response_id: responseId,
    output_index: 0,
    item: { ...item, arguments: args, status: 'completed' },
  });
  conn.emit('response.done', { response: { id: responseId, status: 'completed' } });
}

function reply(conn: Conn, responseId = 'resp_1', itemId = 'item_1'): void {
  conn.emit('response.created', { response: { id: responseId, status: 'in_progress' } });
  const message = { id: itemId, type: 'message', role: 'assistant' };
  const content = [{ type: 'output_audio' }];
  conn.emit('response.output_item.added', {
    response_id: responseId,
    output_index: 0,
    item: { ...message, status: 'in_progress', content },
  });
  conn.addItem({ ...message, status: 'in_progress', content });
  conn.emit('response.content_part.added', {
    response_id: responseId,
    item_id: itemId,
    output_index: 0,
    content_index: 0,
    part: { type: 'audio', transcript: '' },
  });
  conn.emit('response.output_audio_transcript.delta', {
    response_id: responseId,
    item_id: itemId,
    delta: 'Hello there.',
  });
  const pcm = Buffer.alloc(3200, 0);
  for (let i = 0; i < 1600; i++) pcm.writeInt16LE(1, i * 2); // 100 ms at 16 kHz
  conn.emit('response.output_audio.delta', {
    response_id: responseId,
    item_id: itemId,
    delta: pcm.toString('base64'),
  });
  conn.emit('response.output_audio.done', { response_id: responseId, item_id: itemId });
  conn.emit('response.output_item.done', {
    response_id: responseId,
    output_index: 0,
    item: { ...message, status: 'completed', content },
  });
  conn.emit('response.done', {
    response: {
      id: responseId,
      status: 'completed',
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    },
  });
}

const ACTIVE_RESPONSE_ERROR = JSON.stringify({
  type: 'error',
  payload: {
    type: 'error',
    error: {
      type: 'invalid_request_error',
      message: 'Conversation already has an active response',
    },
  },
});

async function collect(
  gen: llm.GenerationCreatedEvent,
): Promise<{ text: string; samples: number; calls: llm.FunctionCall[] }> {
  let text = '';
  let samples = 0;
  for await (const msg of gen.messageStream) {
    const readText = async () => {
      let t = '';
      for await (const piece of msg.textStream) t += typeof piece === 'string' ? piece : piece.text;
      return t;
    };
    const readAudio = async () => {
      let n = 0;
      for await (const frame of msg.audioStream) n += frame.samplesPerChannel;
      return n;
    };
    const [t, n] = await Promise.all([readText(), readAudio()]);
    text += t;
    samples += n;
  }
  const calls: llm.FunctionCall[] = [];
  for await (const call of gen.functionStream) calls.push(call);
  return { text, samples, calls };
}

describe('Zoom Voice Agent RealtimeModel', () => {
  let fake: FakeVoiceAgent;
  const sessions: RealtimeSession[] = [];

  beforeAll(() => {
    initializeLogger({ pretty: false, level: 'silent' });
  });

  beforeEach(async () => {
    fake = new FakeVoiceAgent();
    await fake.start();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(sessions.splice(0).map((s) => s.close()));
    await fake.stop();
  });

  function makeModel(options: RealtimeModelOptions = {}): RealtimeModel {
    return new RealtimeModel({ apiKey: API_KEY, url: fake.url, connOptions: NO_RETRY, ...options });
  }

  function newSession(model: RealtimeModel): RealtimeSession {
    const session = model.session();
    sessions.push(session);
    return session;
  }

  async function start(
    model: RealtimeModel,
    {
      instructions = 'You are a helpful agent.',
      chatCtx,
      tools = [],
    }: { instructions?: string; chatCtx?: llm.ChatContext; tools?: llm.FunctionTool[] } = {},
  ): Promise<RealtimeSession> {
    const session = newSession(model);
    await session._updateSession(
      instructions,
      chatCtx ?? llm.ChatContext.empty(),
      new llm.ToolContext(tools),
    );
    return session;
  }

  function errorsOf(session: RealtimeSession): llm.RealtimeModelError[] {
    const errors: llm.RealtimeModelError[] = [];
    session.on('error', (e: llm.RealtimeModelError) => errors.push(e));
    return errors;
  }

  // ------------------------------------------------------------------ construction

  describe('construction', () => {
    it('requires an API key', () => {
      const saved = process.env.ZOOM_AI_API_KEY;
      delete process.env.ZOOM_AI_API_KEY;
      try {
        expect(() => new RealtimeModel()).toThrow('ZOOM_AI_API_KEY');
        process.env.ZOOM_AI_API_KEY = 'from-env';
        expect(new RealtimeModel()._zoomOptions.apiKey).toBe('from-env');
      } finally {
        if (saved === undefined) delete process.env.ZOOM_AI_API_KEY;
        else process.env.ZOOM_AI_API_KEY = saved;
      }
    });

    it('needs provider headers and a model of its own to bring your own provider', () => {
      expect(
        () => new RealtimeModel({ apiKey: API_KEY, llmProvider: 'openai', model: 'gpt-4.1' }),
      ).toThrow('providerHeaders');
      expect(
        () =>
          new RealtimeModel({
            apiKey: API_KEY,
            llmProvider: 'openai',
            providerHeaders: { 'X-Api-Key': 'sk-test' },
          }),
      ).toThrow('model IDs');
    });

    it('reports its model, provider and capabilities', () => {
      const model = new RealtimeModel({ apiKey: API_KEY });
      expect(model.model).toBe('gemma-4');
      expect(model.provider).toBe('Zoom');
      expect(model.capabilities).toMatchObject({
        turnDetection: true,
        canDisableTurnDetection: false,
        userTranscription: true,
        audioOutput: true,
        messageTruncation: true,
        autoToolReplyGeneration: false,
        manualFunctionCalls: false,
        midSessionChatCtxUpdate: false,
        midSessionInstructionsUpdate: true,
        midSessionToolsUpdate: true,
        perResponseToolChoice: false,
      });
    });
  });

  // ------------------------------------------------------------------ session setup

  describe('session setup', () => {
    it('connects once configured, with one complete session.update first', async () => {
      const model = makeModel({
        voice: 'tony',
        vocabulary: ['LiveKit'],
        reasoningEffort: 'low',
        toolChoice: 'auto',
      });
      const session = newSession(model);
      await sleep(50);
      expect(fake.conns).toHaveLength(0); // connects only once the agent has configured it

      await session._updateSession(
        'Be brief.',
        llm.ChatContext.empty(),
        new llm.ToolContext([getOrderStatus]),
      );
      const conn = await fake.conn();
      await waitFor(() => conn.events.length > 0);

      expect(conn.protocol).toBe('voice-agent.zoom.v2');
      expect(conn.headers.authorization).toBe(`Bearer ${API_KEY}`);
      expect(conn.headers['x-zm-trackingid']).toMatch(/^zoom_ai_community_livekit_/);
      const first = conn.events[0]!;
      expect(first.type).toBe('session.update');
      const s = first.session;
      expect(s.listen).toEqual({
        format: { type: 'pcm16', rate: 16000 },
        transcription: { vocabulary: { phrases: ['LiveKit'] } },
      });
      expect(s.think.provider).toEqual({ type: 'zoom', model: 'gemma-4' });
      expect(s.think.instructions).toBe('Be brief.');
      expect(s.think.tool_choice).toBe('auto');
      expect(s.think.reasoning).toEqual({ effort: 'low' });
      expect(s.think.tools).toHaveLength(1);
      expect(s.think.tools[0]).toMatchObject({ type: 'function', name: 'get_order_status' });
      expect(s.think.tools[0].parameters.properties.order_id.type).toBe('string');
      expect(s.speak).toEqual({ format: { type: 'pcm16' }, voice: 'tony' });
      expect(conn.ofType('session.update')).toHaveLength(1);

      await waitFor(() => session.sessionId === 'sess_1');
    });

    it('sends your own provider key in think.provider', async () => {
      await start(
        makeModel({
          llmProvider: 'anthropic',
          model: 'claude-sonnet-5-5',
          providerHeaders: { 'X-Api-Key': 'sk-ant' },
          providerMetadata: { context_window: 200000 },
        }),
      );
      const conn = await fake.conn();
      await waitFor(() => conn.events.length > 0);
      expect(conn.events[0]!.session.think.provider).toEqual({
        type: 'anthropic',
        model: 'claude-sonnet-5-5',
        headers: { 'X-Api-Key': 'sk-ant' },
        metadata: { context_window: 200000 },
      });
    });

    it('resamples audio to 16 kHz PCM and sends no commit', async () => {
      const session = await start(makeModel());
      const frame = new AudioFrame(new Int16Array(4800), 48000, 1, 4800);
      for (let i = 0; i < 5; i++) session.pushAudio(frame); // 500 ms
      await session.commitAudio();
      const conn = await fake.conn();
      await waitFor(() => conn.audioBytes >= (2 * 16000 * 4) / 10);
      expect(conn.events[0]!.type).toBe('session.update');
      expect(conn.ofType('input_audio_buffer.commit')).toHaveLength(0);
    });

    it('ends the session when Zoom rejects the configuration', async () => {
      fake.rejectUpdate = 'Unknown voice: bogus';
      const session = newSession(makeModel({ voice: 'bogus' }));
      const errors = errorsOf(session);
      await session._updateSession('Hi.', llm.ChatContext.empty(), new llm.ToolContext([]));
      await waitFor(() => errors.some((e) => !e.recoverable));
      expect(String(errors.at(-1)!.error)).toContain('Unknown voice');
    });

    it('does not retry a refused handshake', async () => {
      fake.status = 401;
      const session = newSession(makeModel({ connOptions: FAST_RETRY }));
      const errors = errorsOf(session);
      await session._updateSession('Hi.', llm.ChatContext.empty(), new llm.ToolContext([]));
      await waitFor(() => errors.length > 0);
      await sleep(50);
      expect(errors).toHaveLength(1);
      expect(errors[0]!.recoverable).toBe(false);
      expect(errors[0]!.error).toBeInstanceOf(APIStatusError);
      expect((errors[0]!.error as APIStatusError).statusCode).toBe(401);
      expect(String(errors[0]!.error)).not.toContain(API_KEY);
    });

    it('puts history from before the conversation into the instructions', async () => {
      const chatCtx = llm.ChatContext.empty();
      chatCtx.addMessage({ role: 'user', content: 'My order is 123.' });
      chatCtx.addMessage({ role: 'assistant', content: 'Let me transfer you.' });
      const session = await start(makeModel(), { instructions: 'You are Nova.', chatCtx });
      const conn = await fake.conn();
      await waitFor(() => conn.events.length > 0);
      const instructions: string = conn.events[0]!.session.think.instructions;
      expect(instructions.startsWith('You are Nova.\n\n')).toBe(true);
      expect(instructions).toContain('user: My order is 123.');
      expect(instructions).toContain('assistant: Let me transfer you.');
      // the history counts as part of the session, so a handoff can reuse it
      expect(session.chatCtx.items.map((i) => i.id)).toEqual(chatCtx.items.map((i) => i.id));
    });

    it('applies the configuration given at creation', async () => {
      const model = makeModel();
      const session = model.session({
        instructions: 'From the agent.',
        tools: new llm.ToolContext([getOrderStatus]),
      });
      sessions.push(session);
      await session._updateSession();
      const conn = await fake.conn();
      await waitFor(() => conn.events.length > 0);
      expect(conn.events[0]!.session.think.instructions).toBe('From the agent.');
      expect(conn.events[0]!.session.think.tools).toHaveLength(1);
      expect(Object.keys(session.tools.functionTools)).toEqual(['get_order_status']);
    });

    it('resends the whole session for instruction and option updates', async () => {
      const model = makeModel({ reasoningEffort: 'low' });
      const session = await start(model);
      const conn = await fake.conn();
      await session.updateInstructions('New instructions.');
      model.updateOptions({ voice: 'ava' });
      await waitFor(() => conn.ofType('session.update').length === 3);
      const updates = conn.ofType('session.update');
      expect(updates[1]!.session.think.instructions).toBe('New instructions.');
      expect(updates[2]!.session.speak.voice).toBe('ava');
      // reasoning is set in the connection's first update only
      expect(updates[1]!.session.think.reasoning).toBeUndefined();
    });

    it('resets cleared settings on later updates', async () => {
      const model = makeModel({ vocabulary: ['LiveKit'] });
      const session = await start(model);
      const conn = await fake.conn();
      session.updateOptions({ toolChoice: 'required' });
      session.updateOptions({ toolChoice: null }); // what AgentActivity does after a forced turn
      model.updateOptions({ vocabulary: null });
      await session.updateInstructions('');
      await waitFor(() => conn.ofType('session.update').length === 5);
      const [first, required, cleared, noVocab, noInstructions] = conn.ofType('session.update');

      // the first update leaves unset options out, so Zoom's defaults apply
      expect(first!.session.think.tool_choice).toBeUndefined();
      expect(first!.session.think.response_token_limit).toBeUndefined();
      expect(required!.session.think.tool_choice).toBe('required');
      // once sent, clearing a setting sends its reset value instead of leaving it out
      expect(cleared!.session.think.tool_choice).toBe('auto');
      expect(noVocab!.session.listen.transcription).toEqual({ vocabulary: { phrases: [] } });
      expect(noInstructions!.session.think.instructions).toBe('');
      // a setting never sent on this connection stays out
      expect(noInstructions!.session.think.response_token_limit).toBeUndefined();
    });

    it("sends an unlimited response token limit as 'inf'", async () => {
      await start(makeModel({ responseTokenLimit: Infinity }));
      const conn = await fake.conn();
      await waitFor(() => conn.ofType('session.update').length > 0);
      expect(conn.ofType('session.update')[0]!.session.think.response_token_limit).toBe('inf');
    });

    it("restores the model's tool choice after a tool reply overrides it", async () => {
      const session = await start(makeModel({ toolChoice: 'required' }));
      const conn = await fake.conn();
      // AgentActivity around a tool reply: "auto" for the reply, then its own unset choice
      session.updateOptions({ toolChoice: 'auto' });
      session.updateOptions({ toolChoice: null });
      await waitFor(() => conn.ofType('session.update').length === 3);
      const updates = conn.ofType('session.update');
      expect(updates.map((u) => u.session.think.tool_choice)).toEqual([
        'required',
        'auto',
        'required',
      ]);
    });

    it("doesn't send tool choice changes Zoom treats the same", async () => {
      const session = await start(makeModel());
      const conn = await fake.conn();
      // what AgentActivity does around a tool reply: both mean "auto" for Zoom
      session.updateOptions({ toolChoice: 'auto' });
      session.updateOptions({ toolChoice: null });
      session.updateOptions({ toolChoice: 'none' });
      await waitFor(() => conn.ofType('session.update').length === 2);
      await sleep(50);
      const updates = conn.ofType('session.update');
      expect(updates).toHaveLength(2);
      expect(updates[1]!.session.think.tool_choice).toBe('none');
    });

    it('replaces the history before the conversation starts', async () => {
      const chatCtx = llm.ChatContext.empty();
      chatCtx.addMessage({ role: 'user', content: 'My order is 123.' });
      const session = await start(makeModel(), { instructions: 'You are Nova.', chatCtx });
      const conn = await fake.conn();
      await waitFor(() => conn.events.length > 0);
      expect(conn.events[0]!.session.think.instructions).toContain('My order is 123.');

      await session.updateChatCtx(chatCtx.copy()); // unchanged: nothing to send
      await session.updateChatCtx(llm.ChatContext.empty()); // cleared
      await waitFor(() => conn.ofType('session.update').length >= 2);
      await sleep(50);
      const updates = conn.ofType('session.update');
      expect(updates).toHaveLength(2);
      expect(updates[1]!.session.think.instructions).toBe('You are Nova.');
      expect(session.chatCtx.items).toEqual([]);
    });

    it('never connects when closed before it is configured', async () => {
      const session = makeModel().session();
      await session.close();
      await sleep(50);
      expect(fake.conns).toHaveLength(0);
    });
  });

  // ------------------------------------------------------------------ responses

  describe('responses', () => {
    it('streams the audio and transcript of a requested reply', async () => {
      fake.onEvent = (conn, event) => {
        if (event.type === 'response.create') reply(conn);
      };
      const session = await start(makeModel());
      const gen = await session.generateReply();
      expect(gen.userInitiated).toBe(true);
      expect(gen.responseId).toBe('resp_1');
      const { text, samples, calls } = await collect(gen);
      expect(text).toBe('Hello there.');
      expect(samples).toBe(1600);
      expect(calls).toEqual([]);
      await waitFor(() => session.chatCtx.items.length === 1);
      const item = session.chatCtx.items[0]!;
      expect(item.type === 'message' && item.role).toBe('assistant');
      expect(item.type === 'message' && item.textContent).toBe('Hello there.');
    });

    it('sends a reply request without a response object', async () => {
      fake.onEvent = (conn, event) => {
        if (event.type === 'response.create') reply(conn);
      };
      const session = await start(makeModel());
      await session.generateReply('Say hi.');
      const conn = await fake.conn();
      // Zoom refuses a response object ("use session.update") and doesn't echo metadata
      const creates = conn.ofType('response.create');
      expect(creates).toHaveLength(1);
      expect(Object.keys(creates[0]!).sort()).toEqual(['event_id', 'type']);
    });

    it('labels transcription usage apart from the LLM', async () => {
      const session = await start(makeModel());
      const collected: metrics.STTMetrics[] = [];
      session.on('metrics_collected', (m: metrics.AgentMetrics) => {
        if (m.type === 'stt_metrics') collected.push(m);
      });
      const conn = await fake.conn();
      await waitFor(() => conn.ofType('session.update').length > 0);
      userTurn(conn);
      await waitFor(() => collected.length > 0);
      expect(collected[0]!.audioDurationMs).toBe(900);
      // Zoom doesn't name its transcription model, and it isn't the LLM
      expect(collected[0]!.metadata).toEqual({ modelName: 'voice-agent', modelProvider: 'Zoom' });
    });

    it('places new turns after the carried-over history', async () => {
      const chatCtx = llm.ChatContext.empty();
      chatCtx.addMessage({ role: 'user', content: 'My order is 123.' });
      chatCtx.addMessage({ role: 'assistant', content: 'Transferring you now.' });
      const session = await start(makeModel(), { chatCtx });
      const conn = await fake.conn();
      // the connection's first item comes without a previous_item_id
      userTurn(conn, 'user_1', 'Hello?');
      reply(conn);
      await waitFor(() => session.chatCtx.items.length === 4);
      await waitFor(
        () =>
          session.chatCtx.items.at(-1)?.type === 'message' &&
          (session.chatCtx.items.at(-1) as llm.ChatMessage).textContent,
      );
      expect(
        session.chatCtx.items.map((i) => (i.type === 'message' ? [i.role, i.textContent] : [])),
      ).toEqual([
        ['user', 'My order is 123.'],
        ['assistant', 'Transferring you now.'],
        ['user', 'Hello?'], // once, though Zoom sends the transcript twice
        ['assistant', 'Hello there.'],
      ]);
    });

    it('treats a response Zoom starts itself as not user initiated', async () => {
      const session = await start(makeModel());
      const gens: llm.GenerationCreatedEvent[] = [];
      const transcripts: llm.InputTranscriptionCompleted[] = [];
      let started = 0;
      session.on('generation_created', (g: llm.GenerationCreatedEvent) => gens.push(g));
      session.on('input_speech_started', () => started++);
      session.on('input_audio_transcription_completed', (t: llm.InputTranscriptionCompleted) =>
        transcripts.push(t),
      );
      const conn = await fake.conn();
      userTurn(conn, 'user_1', 'Where is my order?');
      reply(conn);
      await waitFor(() => gens.length > 0 && transcripts.length > 0);
      expect(started).toBeGreaterThan(0);
      expect(gens[0]!.userInitiated).toBe(false);
      expect(transcripts[0]).toMatchObject({ itemId: 'user_1', transcript: 'Where is my order?' });
      await collect(gens[0]!);
      await waitFor(() => session.chatCtx.items.length === 2);
      expect(
        session.chatCtx.items.map((i) => (i.type === 'message' ? [i.role, i.textContent] : [])),
      ).toEqual([
        ['user', 'Where is my order?'],
        ['assistant', 'Hello there.'],
      ]);
    });

    it('waits for the active response before requesting a reply', async () => {
      const session = await start(makeModel());
      const conn = await fake.conn();
      const gens: llm.GenerationCreatedEvent[] = [];
      session.on('generation_created', (g: llm.GenerationCreatedEvent) => gens.push(g));
      conn.emit('response.created', { response: { id: 'resp_auto' } });
      await waitFor(() => gens.length === 1);

      const fut = session.generateReply();
      await sleep(50);
      expect(conn.ofType('response.create')).toHaveLength(0); // only one response may be active

      conn.emit('response.done', { response: { id: 'resp_auto', status: 'completed' } });
      await waitFor(() => conn.ofType('response.create').length > 0);
      reply(conn, 'resp_2');
      const gen = await fut;
      expect(gen.userInitiated).toBe(true);
      expect(gen.responseId).toBe('resp_2');
    });

    it('asks again after response.done when refused for an active response', async () => {
      const session = await start(makeModel());
      const errors = errorsOf(session);
      const conn = await fake.conn();
      const fut = session.generateReply();
      await waitFor(() => conn.ofType('response.create').length > 0);
      // the server was starting its own response and refuses ours before announcing it
      conn.ws.send(ACTIVE_RESPONSE_ERROR);
      conn.emit('response.created', { response: { id: 'resp_auto' } });
      conn.emit('response.done', { response: { id: 'resp_auto', status: 'completed' } });
      await waitFor(() => conn.ofType('response.create').length === 2);
      reply(conn, 'resp_2');
      expect((await fut).responseId).toBe('resp_2');
      expect(errors).toHaveLength(0);
    });

    it('lets a server response racing the request answer it', async () => {
      const session = await start(makeModel());
      const errors = errorsOf(session);
      const conn = await fake.conn();
      const fut = session.generateReply();
      await waitFor(() => conn.ofType('response.create').length > 0);
      // the server's own response is announced first, then ours is refused
      conn.emit('response.created', { response: { id: 'resp_auto' } });
      conn.ws.send(ACTIVE_RESPONSE_ERROR);
      expect((await fut).responseId).toBe('resp_auto');
      conn.emit('response.done', { response: { id: 'resp_auto', status: 'completed' } });
      await sleep(50);
      expect(conn.ofType('response.create')).toHaveLength(1);
      expect(errors).toHaveLength(0);
    });

    it("doesn't let a rejected reply request block the next", async () => {
      const session = await start(makeModel());
      const errors = errorsOf(session);
      const conn = await fake.conn();
      const first = session.generateReply();
      await waitFor(() => conn.ofType('response.create').length > 0);
      const rejectedId = conn.ofType('response.create')[0]!.event_id;
      conn.emit('error', {
        error: { type: 'invalid_request_error', message: 'Invalid request', event_id: rejectedId },
      });
      await expect(first).rejects.toThrow('Invalid request');
      expect(errors).toHaveLength(1);
      expect(errors[0]!.recoverable).toBe(true);

      const second = session.generateReply();
      await waitFor(() => conn.ofType('response.create').length === 2);
      reply(conn, 'resp_2');
      expect((await second).responseId).toBe('resp_2');
    });

    it('times out a queued reply only after it is sent', async () => {
      useFakeTimeouts();
      const session = await start(makeModel());
      const conn = await fake.conn();
      const gens: llm.GenerationCreatedEvent[] = [];
      session.on('generation_created', (g: llm.GenerationCreatedEvent) => gens.push(g));
      conn.emit('response.created', { response: { id: 'resp_auto' } });
      await waitFor(() => gens.length === 1);

      let settled = false;
      const fut = session.generateReply().finally(() => (settled = true));
      // the server's own response outlasts the reply timeout
      await vi.advanceTimersByTimeAsync(REPLY_TIMEOUT_MS + 1000);
      expect(settled).toBe(false);
      expect(conn.ofType('response.create')).toHaveLength(0);

      conn.emit('response.done', { response: { id: 'resp_auto', status: 'completed' } });
      await waitFor(() => conn.ofType('response.create').length > 0);
      reply(conn, 'resp_2');
      expect((await fut).responseId).toBe('resp_2');
    });

    it('reconnects when Zoom never answers a reply request', async () => {
      useFakeTimeouts();
      const session = await start(makeModel({ connOptions: FAST_RETRY }));
      const errors = errorsOf(session);
      const conn = await fake.conn();
      const first = session.generateReply();
      await waitFor(() => conn.ofType('response.create').length > 0);
      const queued = session.generateReply();
      // Zoom never answers the first request: it times out, and the one queued behind it fails
      // with the reconnection instead of waiting forever
      const firstFailed = expect(first).rejects.toThrow('timed out');
      const queuedFailed = expect(queued).rejects.toThrow('reconnected');
      await vi.advanceTimersByTimeAsync(REPLY_TIMEOUT_MS);
      await firstFailed;
      await queuedFailed;
      expect(conn.ofType('response.create')).toHaveLength(1);
      expect(errors).toHaveLength(1);
      expect(errors[0]!.recoverable).toBe(true);
      expect(String(errors[0]!.error)).toContain("didn't answer");

      // the new connection takes requests again
      const conn2 = await fake.conn(1);
      await waitFor(() => conn2.ofType('session.update').length > 0);
      const fut = session.generateReply();
      await waitFor(() => conn2.ofType('response.create').length > 0);
      reply(conn2, 'resp_2');
      expect((await fut).responseId).toBe('resp_2');
    });

    it("doesn't reconnect for a late response to an interrupted request", async () => {
      useFakeTimeouts();
      const session = await start(makeModel({ connOptions: FAST_RETRY }));
      const errors = errorsOf(session);
      const gens: llm.GenerationCreatedEvent[] = [];
      session.on('generation_created', (g: llm.GenerationCreatedEvent) => gens.push(g));
      const conn = await fake.conn();
      const fut = session.generateReply();
      await waitFor(() => conn.ofType('response.create').length > 0);
      await session.interrupt();
      conn.emit('response.created', { response: { id: 'resp_late' } });
      await expect(fut).rejects.toThrow();
      await waitFor(() => conn.ofType('response.cancel').length > 0);
      expect(conn.ofType('response.cancel')[0]!.response_id).toBe('resp_late');
      await vi.advanceTimersByTimeAsync(REPLY_TIMEOUT_MS + 1000); // past the timeout
      expect(fake.conns).toHaveLength(1);
      expect(errors).toHaveLength(0);
      expect(gens).toHaveLength(0);
    });

    it('cancels the active response once and truncates by item', async () => {
      const session = await start(makeModel());
      const conn = await fake.conn();
      const gens: llm.GenerationCreatedEvent[] = [];
      session.on('generation_created', (g: llm.GenerationCreatedEvent) => gens.push(g));
      conn.emit('response.created', { response: { id: 'resp_9' } });
      await waitFor(() => gens.length === 1);
      await session.interrupt();
      await session.interrupt(); // already being cancelled: no second response.cancel
      await session.truncate({ messageId: 'item_9', modalities: ['audio'], audioEndMs: 1500 });
      await waitFor(() => conn.ofType('conversation.item.truncate').length > 0);
      expect(conn.ofType('response.cancel')).toEqual([
        { type: 'response.cancel', response_id: 'resp_9' },
      ]);
      expect(conn.ofType('conversation.item.truncate')).toEqual([
        {
          type: 'conversation.item.truncate',
          item_id: 'item_9',
          content_index: 0,
          audio_end_ms: 1500,
        },
      ]);
    });

    // a reply the caller barged into, truncated to what played before Zoom ends the response
    async function interruptedReply(heard = 'Your order') {
      const session = await start(makeModel());
      const gens: llm.GenerationCreatedEvent[] = [];
      session.on('generation_created', (g: llm.GenerationCreatedEvent) => gens.push(g));
      const conn = await fake.conn();
      const message = { id: 'item_9', type: 'message', role: 'assistant' };
      conn.emit('response.created', { response: { id: 'resp_9' } });
      conn.emit('response.output_item.added', {
        response_id: 'resp_9',
        output_index: 0,
        item: { ...message, content: [] },
      });
      conn.addItem({ ...message, content: [] });
      conn.emit('response.output_audio_transcript.delta', {
        response_id: 'resp_9',
        item_id: 'item_9',
        delta: 'Your order ',
      });
      await waitFor(() => gens.length === 1 && session.chatCtx.items.length === 1);
      const read = collect(gens[0]!);
      await session.interrupt();
      await session.truncate({
        messageId: 'item_9',
        modalities: ['audio'],
        audioEndMs: heard ? 600 : 0,
        audioTranscript: heard,
      });
      conn.emit('response.output_audio_transcript.delta', {
        response_id: 'resp_9',
        item_id: 'item_9',
        delta: 'ships Thursday.',
      });
      return { session, conn, read };
    }

    it('keeps only what was heard of a reply interrupted before response.done', async () => {
      const { session, conn, read } = await interruptedReply();
      conn.emit('response.done', { response: { id: 'resp_9', status: 'cancelled' } });
      await read;
      expect((session.chatCtx.items[0] as llm.ChatMessage).content).toEqual(['Your order']);
    });

    it('keeps what was heard when a late response.done for another response comes first', async () => {
      const { session, conn, read } = await interruptedReply();
      // the engine ends the current response at any response.done, whatever its id
      conn.emit('response.done', { response: { id: 'resp_8', status: 'completed' } });
      conn.emit('response.done', { response: { id: 'resp_9', status: 'cancelled' } });
      await read;
      await sleep(50);
      expect((session.chatCtx.items[0] as llm.ChatMessage).content).toEqual(['Your order']);
    });

    it('leaves a reply interrupted before any of it was heard empty', async () => {
      const { session, conn, read } = await interruptedReply('');
      conn.emit('response.done', { response: { id: 'resp_9', status: 'cancelled' } });
      await read;
      expect((session.chatCtx.items[0] as llm.ChatMessage).content).toEqual([]);
    });

    it("sends no cancel after Zoom's own barge-in", async () => {
      const session = await start(makeModel());
      const conn = await fake.conn();
      const gens: llm.GenerationCreatedEvent[] = [];
      session.on('generation_created', (g: llm.GenerationCreatedEvent) => gens.push(g));
      let started = 0;
      session.on('input_speech_started', () => started++);
      conn.emit('response.created', { response: { id: 'resp_9' } });
      // the caller talks over the agent: Zoom cancels the response itself
      conn.emit('input_audio_buffer.speech_started', { item_id: 'user_2' });
      await waitFor(() => started > 0);
      await session.interrupt(); // what AgentActivity does on the barge-in
      conn.emit('response.done', { response: { id: 'resp_9', status: 'cancelled' } });
      await sleep(50);
      expect(conn.ofType('response.cancel')).toHaveLength(0);
    });

    it('cancels only the aborted reply’s own response', async () => {
      const session = await start(makeModel());
      const gens: llm.GenerationCreatedEvent[] = [];
      session.on('generation_created', (g: llm.GenerationCreatedEvent) => gens.push(g));
      const conn = await fake.conn();
      const abort = new AbortController();
      const old = session.generateReply(undefined, { signal: abort.signal });
      await waitFor(() => conn.ofType('response.create').length > 0);
      abort.abort(); // e.g. the user barged in on the reply task
      await expect(old).rejects.toThrow('aborted');
      const next = session.generateReply();
      await sleep(50);
      expect(conn.ofType('response.create')).toHaveLength(1); // waits for the aborted one's response

      conn.emit('response.created', { response: { id: 'resp_old' } });
      await waitFor(() => conn.ofType('response.cancel').length > 0);
      expect(conn.ofType('response.cancel')).toEqual([
        { type: 'response.cancel', response_id: 'resp_old' },
      ]);
      conn.emit('response.done', { response: { id: 'resp_old', status: 'cancelled' } });
      await waitFor(() => conn.ofType('response.create').length === 2);
      reply(conn, 'resp_new');
      expect((await next).responseId).toBe('resp_new');
      expect(gens.map((g) => g.responseId)).toEqual(['resp_new']);
      expect(conn.ofType('response.cancel')).toHaveLength(1);
    });

    it('leaves the next turn alone when an aborted reply is refused', async () => {
      const session = await start(makeModel());
      const gens: llm.GenerationCreatedEvent[] = [];
      session.on('generation_created', (g: llm.GenerationCreatedEvent) => gens.push(g));
      const conn = await fake.conn();
      const abort = new AbortController();
      const fut = session.generateReply(undefined, { signal: abort.signal });
      await waitFor(() => conn.ofType('response.create').length > 0);
      abort.abort();
      await expect(fut).rejects.toThrow('aborted');
      // refused: a response the server started itself is running
      conn.ws.send(ACTIVE_RESPONSE_ERROR);
      conn.emit('response.done', { response: { id: 'resp_auto', status: 'completed' } });

      // Zoom's reply to the caller's next turn plays
      reply(conn, 'resp_turn');
      await waitFor(() => gens.length > 0);
      expect(gens[0]!.responseId).toBe('resp_turn');
      await sleep(50);
      expect(conn.ofType('response.cancel')).toHaveLength(0);
      expect(conn.ofType('response.create')).toHaveLength(1); // an aborted request isn't asked again
    });
  });

  // ------------------------------------------------------------------ function calling

  describe('function calling', () => {
    it('round-trips a function call and its result', async () => {
      const session = await start(makeModel(), { tools: [getOrderStatus] });
      const gens: llm.GenerationCreatedEvent[] = [];
      session.on('generation_created', (g: llm.GenerationCreatedEvent) => gens.push(g));
      const conn = await fake.conn();
      userTurn(conn, 'user_1', 'Status of order 123?');
      functionCall(conn);
      await waitFor(() => gens.length > 0);
      const { calls } = await collect(gens[0]!);
      expect(calls.map((c) => [c.callId, c.name, c.args])).toEqual([
        [LONG_CALL_ID, 'get_order_status', '{"order_id":"123"}'],
      ]);

      // what AgentActivity does once the tool has run
      const chatCtx = session.chatCtx.copy();
      chatCtx.items.push(
        llm.FunctionCallOutput.create({
          callId: LONG_CALL_ID,
          name: 'get_order_status',
          output: 'shipped',
          isError: false,
        }),
      );
      await session.updateChatCtx(chatCtx);
      await session.updateChatCtx(chatCtx); // sent once, though Zoom gives it its own id
      await session.interrupt(); // no active response: nothing to cancel
      const fut = session.generateReply(undefined, { toolChoice: 'none' });

      await waitFor(() => conn.ofType('response.create').length > 0);
      expect(conn.ofType('conversation.item.create')).toEqual([
        {
          type: 'conversation.item.create',
          // the call id goes back as Zoom sent it
          item: { type: 'function_call_output', call_id: LONG_CALL_ID, output: 'shipped' },
        },
      ]);
      expect(conn.ofType('response.cancel')).toHaveLength(0);
      const itemCreate = conn.events.indexOf(conn.ofType('conversation.item.create')[0]!);
      expect(itemCreate).toBeLessThan(conn.events.indexOf(conn.ofType('response.create')[0]!));
      reply(conn, 'resp_after');
      expect((await fut).responseId).toBe('resp_after');
      await waitFor(() => session.chatCtx.items.length === 4);
      expect(session.chatCtx.items.map((i) => i.type)).toEqual([
        'message',
        'function_call',
        'function_call_output',
        'message',
      ]);
    });

    it("can't add messages mid-conversation", async () => {
      const session = await start(makeModel());
      const conn = await fake.conn();
      userTurn(conn, 'u1', 'Hi');
      await waitFor(() => session.chatCtx.items.length > 0);
      const chatCtx = session.chatCtx.copy();
      chatCtx.addMessage({ role: 'user', content: 'typed text' });
      await session.updateChatCtx(chatCtx);
      await sleep(50);
      expect(conn.ofType('conversation.item.create')).toHaveLength(0);
      expect(conn.ofType('session.update')).toHaveLength(1);
      expect(session.chatCtx.items).toHaveLength(1);
    });
  });

  // ------------------------------------------------------------------ reconnection

  describe('reconnection', () => {
    it('reconnects with the conversation after the server closes', async () => {
      const session = await start(makeModel({ connOptions: FAST_RETRY }), {
        instructions: 'Be kind.',
      });
      let reconnected = 0;
      session.on('session_reconnected', () => reconnected++);
      const conn = await fake.conn();
      userTurn(conn, 'u1', 'My name is Sam.');
      reply(conn);
      await waitFor(
        () =>
          session.chatCtx.items.length === 2 &&
          (session.chatCtx.items[1] as llm.ChatMessage).textContent === 'Hello there.',
      );

      conn.ws.close(); // e.g. the 60-minute session limit
      const conn2 = await fake.conn(1);
      await waitFor(() => conn2.events.length > 0 && reconnected > 0);
      const first = conn2.events[0]!;
      expect(first.type).toBe('session.update');
      const instructions: string = first.session.think.instructions;
      expect(instructions.startsWith('Be kind.\n\n')).toBe(true);
      expect(instructions).toContain('user: My name is Sam.');
      expect(instructions).toContain('assistant: Hello there.');
      // the session keeps the conversation, and new turns follow it
      userTurn(conn2, 'u2', 'Still there?');
      await waitFor(() => session.chatCtx.items.length === 3);
      await waitFor(() => (session.chatCtx.items[2] as llm.ChatMessage).textContent !== undefined);
      expect(session.chatCtx.items.map((i) => (i as llm.ChatMessage).textContent)).toEqual([
        'My name is Sam.',
        'Hello there.',
        'Still there?',
      ]);
    });

    it('carries over a function result Zoom never acknowledged', async () => {
      fake.ackOutputs = false;
      const session = await start(makeModel({ connOptions: FAST_RETRY }), {
        tools: [getOrderStatus],
      });
      const gens: llm.GenerationCreatedEvent[] = [];
      session.on('generation_created', (g: llm.GenerationCreatedEvent) => gens.push(g));
      const conn = await fake.conn();
      userTurn(conn, 'user_1', 'Status of order 123?');
      functionCall(conn);
      await waitFor(() => gens.length > 0);
      await collect(gens[0]!);
      const chatCtx = session.chatCtx.copy();
      chatCtx.items.push(
        llm.FunctionCallOutput.create({
          callId: LONG_CALL_ID,
          name: 'get_order_status',
          output: 'shipped',
          isError: false,
        }),
      );
      await session.updateChatCtx(chatCtx);
      await waitFor(() => conn.ofType('conversation.item.create').length > 0);

      // the connection drops before Zoom acknowledges the result
      conn.ws.close();
      const conn2 = await fake.conn(1);
      await waitFor(() => conn2.ofType('session.update').length > 0);
      const instructions: string = conn2.ofType('session.update')[0]!.session.think.instructions;
      expect(instructions).toContain('assistant called get_order_status({"order_id":"123"})');
      expect(instructions.trimEnd().endsWith('get_order_status returned: shipped')).toBe(true);
      // it isn't sent again as an item the new session never asked for
      await session.updateChatCtx(chatCtx);
      await sleep(50);
      expect(conn2.ofType('conversation.item.create')).toHaveLength(0);
    });

    it('carries over what was heard of a reply interrupted before the connection dropped', async () => {
      const session = await start(makeModel({ connOptions: FAST_RETRY }), {
        instructions: 'Be kind.',
      });
      const gens: llm.GenerationCreatedEvent[] = [];
      session.on('generation_created', (g: llm.GenerationCreatedEvent) => gens.push(g));
      const conn = await fake.conn();
      const message = { id: 'item_9', type: 'message', role: 'assistant' };
      conn.emit('response.created', { response: { id: 'resp_9' } });
      conn.emit('response.output_item.added', {
        response_id: 'resp_9',
        output_index: 0,
        item: { ...message, content: [] },
      });
      conn.addItem({ ...message, content: [] });
      conn.emit('response.output_audio_transcript.delta', {
        response_id: 'resp_9',
        item_id: 'item_9',
        delta: 'Your order ships Thursday.',
      });
      await waitFor(() => gens.length === 1 && session.chatCtx.items.length === 1);
      await session.interrupt();
      await session.truncate({
        messageId: 'item_9',
        modalities: ['audio'],
        audioEndMs: 600,
        audioTranscript: 'Your order',
      });

      // Zoom drops the connection before ending the cancelled response
      conn.ws.close();
      const conn2 = await fake.conn(1);
      await waitFor(() => conn2.ofType('session.update').length > 0);
      const instructions: string = conn2.ofType('session.update')[0]!.session.think.instructions;
      expect(instructions).toContain('assistant: Your order');
      expect(instructions).not.toContain('Thursday');
      expect((session.chatCtx.items[0] as llm.ChatMessage).textContent).toBe('Your order');
    });

    it('drops events queued for the old connection but keeps the audio', async () => {
      const session = await start(
        makeModel({ connOptions: { maxRetry: 2, retryIntervalMs: 300, timeoutMs: 5000 } }),
      );
      const errors = errorsOf(session);
      const gens: llm.GenerationCreatedEvent[] = [];
      session.on('generation_created', (g: llm.GenerationCreatedEvent) => gens.push(g));
      const conn = await fake.conn();
      conn.emit('response.created', { response: { id: 'resp_1' } });
      await waitFor(() => gens.length === 1);

      fake.status = 503; // the first retry fails, so the session waits out a backoff
      conn.ws.close();
      await waitFor(() => errors.length >= 1);
      // queued during the backoff
      await session.interrupt();
      await session.truncate({ messageId: 'item_1', modalities: ['audio'], audioEndMs: 500 });
      session.pushAudio(new AudioFrame(new Int16Array(1600).fill(1), 16000, 1, 1600));
      fake.status = 101;

      const conn2 = await fake.conn(1);
      await waitFor(() => conn2.audio.length > 0);
      await sleep(50);
      expect(conn2.events.map((e) => e.type)).toEqual([
        'session.update',
        'input_audio_buffer.append',
      ]);
      expect(errors.every((e) => e.recoverable)).toBe(true);
    });

    it('gives up on a server that closes right away', async () => {
      fake.closeOnConnect = true;
      const session = await start(makeModel({ connOptions: FAST_RETRY }));
      const errors = errorsOf(session);
      await waitFor(() => errors.some((e) => !e.recoverable));
      expect(fake.conns).toHaveLength(FAST_RETRY.maxRetry + 1);
    });
  });
});
