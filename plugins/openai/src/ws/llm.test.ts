// SPDX-FileCopyrightText: 2025 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  APIStatusError,
  ChatContext,
  ConnectionPool,
  initializeLogger,
  stream,
} from '@livekit/agents';
import { llm, llmStrict } from '@livekit/agents-plugins-test';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { LLM } from '../responses/llm.js';
import { ResponsesWebSocket, WSLLM, WSLLMStream, buildResponsesWsUrl } from './llm.js';
import type { WsResponseCreateEvent, WsServerEvent } from './types.js';
import { wsServerEventSchema } from './types.js';

initializeLogger({ level: 'silent', pretty: false });

const hasOpenAIApiKey = Boolean(process.env.OPENAI_API_KEY);

describe('buildResponsesWsUrl', () => {
  it('points at the OpenAI Responses WS endpoint without model when no baseURL is set', () => {
    const url = new URL(buildResponsesWsUrl(undefined, 'gpt-4.1'));

    expect(url.protocol).toBe('wss:');
    expect(url.host).toBe('api.openai.com');
    expect(url.pathname).toBe('/v1/responses');
    expect(url.searchParams.get('model')).toBe(null);
  });

  it('rewrites https baseURL to wss and appends /responses with the model', () => {
    const url = new URL(buildResponsesWsUrl('https://gateway.example.com/v1', 'gpt-4o'));

    expect(url.protocol).toBe('wss:');
    expect(url.host).toBe('gateway.example.com');
    expect(url.pathname).toBe('/v1/responses');
    expect(url.searchParams.get('model')).toBe('gpt-4o');
  });

  it('rewrites full https Responses endpoint to wss without duplicating /responses', () => {
    const url = new URL(buildResponsesWsUrl('https://gateway.example.com/v1/responses', 'gpt-4o'));

    expect(url.protocol).toBe('wss:');
    expect(url.host).toBe('gateway.example.com');
    expect(url.pathname).toBe('/v1/responses');
    expect(url.searchParams.get('model')).toBe('gpt-4o');
  });

  it('uses full wss Responses endpoint with the model', () => {
    const url = new URL(buildResponsesWsUrl('wss://gateway.example.com/v1/responses', 'gpt-4o'));

    expect(url.protocol).toBe('wss:');
    expect(url.host).toBe('gateway.example.com');
    expect(url.pathname).toBe('/v1/responses');
    expect(url.searchParams.get('model')).toBe('gpt-4o');
  });

  it('omits the model when an explicit baseURL still points at api.openai.com', () => {
    const url = new URL(buildResponsesWsUrl('https://api.openai.com/v1', 'gpt-4.1'));

    expect(url.host).toBe('api.openai.com');
    expect(url.pathname).toBe('/v1/responses');
    expect(url.searchParams.get('model')).toBe(null);
  });

  it('strips a trailing slash on baseURL before appending /responses', () => {
    const url = new URL(buildResponsesWsUrl('https://gateway.example.com/v1/', 'gpt-4o-mini'));

    expect(url.pathname).toBe('/v1/responses');
    expect(url.searchParams.get('model')).toBe('gpt-4o-mini');
  });

  it('rewrites http baseURL to ws (not wss)', () => {
    const url = new URL(buildResponsesWsUrl('http://gateway.example.com/v1', 'gpt-4o-mini'));

    expect(url.protocol).toBe('ws:');
    expect(url.host).toBe('gateway.example.com');
    expect(url.pathname).toBe('/v1/responses');
    expect(url.searchParams.get('model')).toBe('gpt-4o-mini');
  });

  it('strips a trailing slash on an http baseURL before appending /responses', () => {
    const url = new URL(buildResponsesWsUrl('http://gateway.example.com/v1/', 'gpt-4o-mini'));

    expect(url.protocol).toBe('ws:');
    expect(url.pathname).toBe('/v1/responses');
    expect(url.searchParams.get('model')).toBe('gpt-4o-mini');
  });
});

// opens every stream, on every provider
const RESPONSE_CREATED: WsServerEvent = {
  type: 'response.created',
  response: { id: 'resp_1' },
};

// a reasoning phase marker: a message item with no text of its own
const PHASE_METADATA: WsServerEvent = {
  type: 'response.output_item.done',
  item: { type: 'message', phase: 'thinking' },
};

const TEXT_DELTA: WsServerEvent = {
  type: 'response.output_text.delta',
  delta: 'hello',
};

function responseIncomplete(reason?: string): WsServerEvent {
  return {
    type: 'response.incomplete',
    response: {
      id: 'resp_1',
      incomplete_details: reason === undefined ? {} : { reason },
    },
  };
}

describe('OpenAI Responses WS incomplete events', () => {
  it.each(['max_output_tokens', 'content_filter'])('parses the provider reason %s', (reason) => {
    const parsed = wsServerEventSchema.parse(responseIncomplete(reason));

    expect(parsed.type).toBe('response.incomplete');
    if (parsed.type !== 'response.incomplete') throw new Error('expected incomplete event');
    expect(parsed.response.incomplete_details?.reason).toBe(reason);
  });

  it('accepts incomplete details without a reason', () => {
    const parsed = wsServerEventSchema.parse({
      type: 'response.incomplete',
      response: { id: 'resp_1', incomplete_details: {} },
    });

    expect(parsed.type).toBe('response.incomplete');
    if (parsed.type !== 'response.incomplete') throw new Error('expected incomplete event');
    expect(parsed.response.incomplete_details?.reason).toBeUndefined();
  });

  it('closes the request channel after the terminal frame', async () => {
    class RecordingSocket extends EventEmitter {
      readyState = 1;
      sent: string[] = [];

      send(data: string): void {
        this.sent.push(data);
      }

      close(): void {}
    }

    const socket = new RecordingSocket();
    const transport = new ResponsesWebSocket(socket as never);
    const channel = transport.sendRequest({
      type: 'response.create',
      model: 'gpt-4.1',
      input: [],
    });

    socket.emit('message', Buffer.from(JSON.stringify(responseIncomplete())));
    const events = [];
    for await (const event of channel.stream()) events.push(event);

    expect(events).toEqual([responseIncomplete()]);
    expect(socket.sent).toHaveLength(1);
  });
});

/** Replays the given frames, then dies the way a socket going quiet does. */
class StallingConnection {
  attempts = 0;

  constructor(private readonly frames: WsServerEvent[]) {}

  request?: WsResponseCreateEvent;

  sendRequest(request: WsResponseCreateEvent): stream.StreamChannel<WsServerEvent> {
    this.request = request;
    this.attempts++;
    const channel = stream.createStreamChannel<WsServerEvent>();

    void (async () => {
      for (const frame of this.frames) {
        await channel.write(frame);
      }
      await channel.abort(new Error('stalled mid-stream'));
    })();

    return channel;
  }

  close(): void {}
}

it.each([
  { model: 'gpt-5.4', target: 'gpt-4.1', effort: undefined },
  { model: 'gpt-5.4', target: 'gpt-4.1', effort: 'low' as const },
  { model: 'gpt-4.1', target: 'gpt-5.6-luna', effort: undefined },
  { model: 'gpt-5.5', target: 'gpt-5.4', effort: 'low' as const },
])('applies WebSocket per-call model $target', async ({ model, target, effort }) => {
  const instance = new WSLLM({
    model,
    apiKey: 'test-key',
    temperature: 0.2,
    reasoning: effort ? { effort } : undefined,
  });
  instance.on('error', () => {});
  const conn = new StallingConnection([RESPONSE_CREATED, TEXT_DELTA]);
  const get = vi.spyOn(ConnectionPool.prototype, 'get').mockResolvedValue(conn);
  const chatCtx = ChatContext.empty();
  chatCtx.addMessage({ role: 'user', content: 'hi' });
  const reply = instance.chat({ chatCtx, extraKwargs: { model: target, top_p: 0.9 } });
  try {
    await reply.next();
    expect(conn.request?.model).toBe(target);
    expect(conn.request?.reasoning).toEqual(
      target === 'gpt-4.1' ? undefined : { effort: effort ?? 'none' },
    );
    const sampling = target === 'gpt-4.1' || !effort;
    expect(conn.request?.temperature).toBe(sampling ? 0.2 : undefined);
    expect(conn.request?.top_p).toBe(sampling ? 0.9 : undefined);
  } finally {
    get.mockRestore();
    reply.close();
    await instance.aclose();
  }
});

it.each(['none', 'low'])('filters GPT-5.4 WebSocket options with effort %s', async (effort) => {
  const model = 'gpt-5.4';
  const wsLLM = new WSLLM({ model, apiKey: 'test-key' });
  wsLLM.on('error', () => {});
  const conn = new StallingConnection([RESPONSE_CREATED, TEXT_DELTA]);
  const pool = new ConnectionPool<ResponsesWebSocket>({
    connectCb: async () => conn as unknown as ResponsesWebSocket,
  });
  const chatCtx = ChatContext.empty();
  chatCtx.addMessage({ role: 'user', content: 'hi' });
  const stream = new WSLLMStream(wsLLM, {
    pool,
    model,
    chatCtx,
    fullChatCtx: chatCtx,
    connOptions: { maxRetry: 0, retryIntervalMs: 0, timeoutMs: 5000 },
    modelOptions: {
      reasoning: { effort },
      temperature: 0.2,
      top_p: 0.9,
      prompt_cache_options: { ttl: '30m' },
    },
    strictToolSchema: true,
  });
  try {
    await stream.next();
    expect(conn.request).toMatchObject({ model, reasoning: { effort } });
    expect(conn.request).not.toHaveProperty('prompt_cache_options');
    if (effort === 'none') {
      expect(conn.request).toMatchObject({ temperature: 0.2, top_p: 0.9 });
    } else {
      expect(conn.request).not.toHaveProperty('temperature');
      expect(conn.request).not.toHaveProperty('top_p');
    }
  } finally {
    stream.close();
    await wsLLM.aclose();
    await pool.close();
  }
});

/** Returns how many times the response was requested before the stream gave up. */
async function attemptsUntilStall(frames: WsServerEvent[], maxRetry: number): Promise<number> {
  const wsLLM = new WSLLM({ model: 'gpt-4.1', apiKey: 'test-key' });
  // the stream emits 'error' on every failed attempt; without a listener the
  // EventEmitter turns it into an unhandled error and fails the run
  wsLLM.on('error', () => {});

  const conn = new StallingConnection(frames);
  const pool = new ConnectionPool<ResponsesWebSocket>({
    connectCb: async () => conn as unknown as ResponsesWebSocket,
  });

  const chatCtx = ChatContext.empty();
  chatCtx.addMessage({ role: 'user', content: 'hi' });

  const llmStream = new WSLLMStream(wsLLM, {
    pool,
    model: 'gpt-4.1',
    chatCtx,
    fullChatCtx: chatCtx,
    connOptions: { maxRetry, retryIntervalMs: 0, timeoutMs: 5000 },
    modelOptions: {},
    strictToolSchema: true,
  });

  try {
    for await (const _chunk of llmStream) {
      void _chunk;
    }
  } catch {
    // the stall surfaces through the 'error' event; the iterator just ends
  }

  return conn.attempts;
}

describe('OpenAI Responses WS retry eligibility', () => {
  it('retries a stall that follows the stream-opening frame alone', async () => {
    expect(await attemptsUntilStall([RESPONSE_CREATED], 2)).toBe(3);
  });

  it('retries a stall that follows a phase marker', async () => {
    expect(await attemptsUntilStall([RESPONSE_CREATED, PHASE_METADATA], 2)).toBe(3);
  });

  it('does not retry once generated text has reached the caller', async () => {
    expect(await attemptsUntilStall([RESPONSE_CREATED, TEXT_DELTA], 2)).toBe(1);
  });
});

describe('OpenAI Responses WS incomplete handling', () => {
  it.each([
    ['max_output_tokens', 'max_output_tokens'],
    [undefined, 'reason unavailable'],
  ] as const)(
    'surfaces %s as non-retryable without updating context',
    async (reason, expectedMessage) => {
      class ReplayConnection {
        attempts = 0;
        payloads: WsResponseCreateEvent[] = [];

        sendRequest(payload: WsResponseCreateEvent): stream.StreamChannel<WsServerEvent> {
          this.attempts++;
          this.payloads.push(payload);
          const channel = stream.createStreamChannel<WsServerEvent>();
          void (async () => {
            await channel.write(RESPONSE_CREATED);
            await channel.write(responseIncomplete(reason));
            await channel.close();
          })();
          return channel;
        }

        close(): void {}
      }

      const model = new WSLLM({ model: 'gpt-4.1', apiKey: 'test-key' });
      const onCompleted = vi.spyOn(model, '_onResponseCompleted');
      const errorEvent = new Promise<Error>((resolve) => {
        model.once('error', (event) => resolve(event.error));
      });
      const conn = new ReplayConnection();
      let connectCalls = 0;
      const pool = new ConnectionPool<ResponsesWebSocket>({
        connectCb: async () => {
          connectCalls++;
          return conn as unknown as ResponsesWebSocket;
        },
      });
      const chatCtx = ChatContext.empty();
      chatCtx.addMessage({ role: 'user', content: 'hi' });
      const llmStream = new WSLLMStream(model, {
        pool,
        model: 'gpt-4.1',
        chatCtx,
        fullChatCtx: chatCtx,
        connOptions: { maxRetry: 2, retryIntervalMs: 0, timeoutMs: 5000 },
        modelOptions: {},
        strictToolSchema: true,
      });

      for await (const _chunk of llmStream) void _chunk;
      const error = await errorEvent;

      expect(error).toBeInstanceOf(APIStatusError);
      expect(error.message).toContain(expectedMessage);
      expect((error as APIStatusError).statusCode).toBe(-1);
      expect((error as APIStatusError).retryable).toBe(false);
      expect(conn.attempts).toBe(1);
      expect(onCompleted).not.toHaveBeenCalled();

      await pool.withConnection(async (pooled) => expect(pooled).toBe(conn));
      expect(connectCalls).toBe(1);
      expect(conn.payloads[0]).not.toHaveProperty('previous_response_id');
      await pool.close();
      await model.aclose();
    },
  );
});

function functionCallDone(status: string | undefined, args: string): WsServerEvent {
  return {
    type: 'response.output_item.done',
    item: {
      type: 'function_call',
      call_id: 'call_1',
      name: 'set_temperature',
      arguments: args,
      ...(status === undefined ? {} : { status }),
    },
  };
}

async function replayToolCalls(
  frames: WsServerEvent[],
): Promise<{ toolCalls: [string, string][]; error?: Error }> {
  class ReplayConnection {
    sendRequest(): stream.StreamChannel<WsServerEvent> {
      const channel = stream.createStreamChannel<WsServerEvent>();
      void (async () => {
        for (const frame of frames) await channel.write(frame);
        await channel.close();
      })();
      return channel;
    }

    close(): void {}
  }

  const model = new WSLLM({ model: 'gpt-4.1', apiKey: 'test-key' });
  let error: Error | undefined;
  model.once('error', (event) => {
    error = event.error;
  });
  const conn = new ReplayConnection();
  const pool = new ConnectionPool<ResponsesWebSocket>({
    connectCb: async () => conn as unknown as ResponsesWebSocket,
  });
  const chatCtx = ChatContext.empty();
  chatCtx.addMessage({ role: 'user', content: 'Set the temperature to 21 degrees.' });
  const llmStream = new WSLLMStream(model, {
    pool,
    model: 'gpt-4.1',
    chatCtx,
    fullChatCtx: chatCtx,
    connOptions: { maxRetry: 0, retryIntervalMs: 0, timeoutMs: 5000 },
    modelOptions: {},
    strictToolSchema: true,
  });

  const toolCalls: [string, string][] = [];
  for await (const chunk of llmStream) {
    for (const call of chunk.delta?.toolCalls ?? []) {
      toolCalls.push([call.name, call.args]);
    }
  }
  await pool.close();
  await model.aclose();
  return { toolCalls, error };
}

describe('OpenAI Responses WS function call completion', () => {
  it.each(['incomplete', 'in_progress'])(
    'does not emit a %s function call cut off by an incomplete response',
    async (status) => {
      const result = await replayToolCalls([
        RESPONSE_CREATED,
        functionCallDone(status, '{"temperature": 2'),
        responseIncomplete('max_output_tokens'),
      ]);

      expect(result.toolCalls).toEqual([]);
      expect(result.error).toBeInstanceOf(APIStatusError);
      expect(result.error?.message).toContain('max_output_tokens');
    },
  );

  it.each([
    ['completed', 'completed'],
    ['no status', undefined],
  ] as const)('emits a function call with %s', async (_label, status) => {
    const result = await replayToolCalls([
      RESPONSE_CREATED,
      functionCallDone(status, '{"temperature": 21}'),
      { type: 'response.completed', response: { id: 'resp_1' } },
    ]);

    expect(result.error).toBeUndefined();
    expect(result.toolCalls).toEqual([['set_temperature', '{"temperature": 21}']]);
  });
});

if (hasOpenAIApiKey) {
  describe('OpenAI Responses WS wrapper', async () => {
    await llm(
      new LLM({
        temperature: 0,
        strictToolSchema: false,
        useWebSocket: true,
      }),
      true,
    );
  });

  describe('OpenAI Responses WS wrapper strict tool schema', async () => {
    await llmStrict(
      new LLM({
        temperature: 0,
        strictToolSchema: true,
        useWebSocket: true,
      }),
    );
  });
} else {
  describe('OpenAI Responses WS wrapper', () => {
    it.skip('requires OPENAI_API_KEY', () => {});
  });
}
