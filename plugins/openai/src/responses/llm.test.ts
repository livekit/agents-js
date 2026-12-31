// SPDX-FileCopyrightText: 2024 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { APIStatusError, ChatContext, initializeLogger } from '@livekit/agents';
import { llm, llmStrict } from '@livekit/agents-plugins-test';
import type OpenAI from 'openai';
import { describe, expect, it } from 'vitest';
import { wsServerEventSchema } from '../ws/types.js';
import { LLM } from './llm.js';

initializeLogger({ level: 'silent', pretty: false });

const hasOpenAIApiKey = Boolean(process.env.OPENAI_API_KEY);

describe('OpenAI Responses WebSocket', () => {
  it('preserves top-level code and param on error frames', () => {
    const frame = {
      type: 'error',
      message:
        "Invalid type for 'reasoning.mode': expected one of 'standard' or 'pro', but got null instead.",
      code: 'invalid_type',
      param: 'reasoning.mode',
      status: 400,
    };

    const parsed = wsServerEventSchema.parse(frame);

    expect(parsed.type).toBe('error');
    if (parsed.type !== 'error') throw new Error('expected error event');
    expect(parsed.message).toBe(frame.message);
    expect(parsed.param).toBe('reasoning.mode');
  });
});

type ResponsesEvent = Record<string, unknown>;

// opens every stream, on every provider
const RESPONSE_CREATED: ResponsesEvent = {
  type: 'response.created',
  response: { id: 'resp_1' },
};

// a reasoning phase marker: a message item with no text of its own
const PHASE_METADATA: ResponsesEvent = {
  type: 'response.output_item.done',
  item: { type: 'message', phase: 'thinking' },
};

const TEXT_DELTA: ResponsesEvent = {
  type: 'response.output_text.delta',
  delta: 'hello',
};

it.each([undefined, 'low'] as const)(
  'filters default model sampling with effort %s',
  async (effort) => {
    let body: Record<string, unknown> = {};
    const client = {
      responses: {
        create: async (request: Record<string, unknown>) => {
          body = request;
          return {
            async *[Symbol.asyncIterator]() {
              yield RESPONSE_CREATED;
            },
          };
        },
      },
    };
    const model = new LLM({
      apiKey: 'test-key',
      useWebSocket: false,
      temperature: 0.2,
      reasoning: effort ? { effort } : undefined,
      client: client as unknown as OpenAI,
    });
    const chatCtx = ChatContext.empty();
    chatCtx.addMessage({ role: 'user', content: 'hi' });

    try {
      for await (const _chunk of model.chat({ chatCtx, extraKwargs: { top_p: 0.9 } })) {
        // Consume the reply so the request runs.
      }
    } finally {
      await model.aclose();
    }

    expect(body.model).toBe('gpt-5.4');
    expect(body.reasoning).toEqual({ effort: effort ?? 'none' });
    expect(body.temperature).toBe(effort ? undefined : 0.2);
    expect(body.top_p).toBe(effort ? undefined : 0.9);
  },
);

/**
 * Replays the given events, then dies the way a provider going quiet does.
 * Returns how many times the request was attempted.
 */
async function attemptsUntilStall(events: ResponsesEvent[], maxRetry: number): Promise<number> {
  let attempts = 0;

  const client = {
    responses: {
      create: async () => {
        attempts++;
        return {
          async *[Symbol.asyncIterator]() {
            for (const event of events) {
              yield event;
            }
            throw new Error('stalled mid-stream');
          },
        };
      },
    },
  };

  const model = new LLM({
    model: 'gpt-4.1',
    apiKey: 'test-key',
    useWebSocket: false,
    client: client as unknown as OpenAI,
  });
  // the stream emits 'error' on every failed attempt; without a listener the
  // EventEmitter turns it into an unhandled error and fails the run
  model.on('error', () => {});

  const chatCtx = ChatContext.empty();
  chatCtx.addMessage({ role: 'user', content: 'hi' });

  try {
    const stream = model.chat({
      chatCtx,
      connOptions: { maxRetry, retryIntervalMs: 0, timeoutMs: 5000 },
    });
    for await (const _chunk of stream) {
      void _chunk;
    }
  } catch {
    // the stall surfaces through the 'error' event; the iterator just ends
  }

  return attempts;
}

describe('OpenAI Responses HTTP retry eligibility', () => {
  it('retries a stall that follows the stream-opening event alone', async () => {
    expect(await attemptsUntilStall([RESPONSE_CREATED], 2)).toBe(3);
  });

  it('retries a stall that follows a phase marker', async () => {
    expect(await attemptsUntilStall([RESPONSE_CREATED, PHASE_METADATA], 2)).toBe(3);
  });

  it('does not retry once generated text has reached the caller', async () => {
    expect(await attemptsUntilStall([RESPONSE_CREATED, TEXT_DELTA], 2)).toBe(1);
  });
});

describe('OpenAI Responses HTTP incomplete handling', () => {
  it.each([
    ['max_output_tokens', 'max_output_tokens'],
    [undefined, 'reason unavailable'],
  ] as const)('surfaces %s as non-retryable', async (reason, expectedMessage) => {
    let attempts = 0;
    const incomplete = {
      type: 'response.incomplete',
      response: {
        id: 'resp_1',
        ...(reason === undefined ? {} : { incomplete_details: { reason } }),
      },
    };
    const client = {
      responses: {
        create: async () => {
          attempts++;
          return {
            async *[Symbol.asyncIterator]() {
              yield RESPONSE_CREATED;
              yield incomplete;
            },
          };
        },
      },
    };
    const model = new LLM({
      model: 'gpt-4.1',
      apiKey: 'test-key',
      useWebSocket: false,
      client: client as unknown as OpenAI,
    });
    const errorEvent = new Promise<Error>((resolve) => {
      model.once('error', (event) => resolve(event.error));
    });
    const chatCtx = ChatContext.empty();
    chatCtx.addMessage({ role: 'user', content: 'hi' });

    const stream = model.chat({
      chatCtx,
      connOptions: { maxRetry: 2, retryIntervalMs: 0, timeoutMs: 5000 },
    });
    for await (const _chunk of stream) void _chunk;
    const error = await errorEvent;

    expect(error).toBeInstanceOf(APIStatusError);
    expect(error.message).toContain(expectedMessage);
    expect((error as APIStatusError).statusCode).toBe(-1);
    expect((error as APIStatusError).retryable).toBe(false);
    expect(attempts).toBe(1);
    await model.aclose();
  });
});

function functionCallDone(status: string | undefined, args: string): ResponsesEvent {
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
  events: ResponsesEvent[],
): Promise<{ toolCalls: [string, string][]; error?: Error }> {
  const client = {
    responses: {
      create: async () => ({
        async *[Symbol.asyncIterator]() {
          yield* events;
        },
      }),
    },
  };
  const model = new LLM({
    model: 'gpt-4.1',
    apiKey: 'test-key',
    useWebSocket: false,
    client: client as unknown as OpenAI,
  });
  let error: Error | undefined;
  model.once('error', (event) => {
    error = event.error;
  });
  const chatCtx = ChatContext.empty();
  chatCtx.addMessage({ role: 'user', content: 'Set the temperature to 21 degrees.' });

  const toolCalls: [string, string][] = [];
  const stream = model.chat({
    chatCtx,
    connOptions: { maxRetry: 0, retryIntervalMs: 0, timeoutMs: 5000 },
  });
  for await (const chunk of stream) {
    for (const call of chunk.delta?.toolCalls ?? []) {
      toolCalls.push([call.name, call.args]);
    }
  }
  await model.aclose();
  return { toolCalls, error };
}

describe('OpenAI Responses HTTP function call completion', () => {
  it.each(['incomplete', 'in_progress'])(
    'does not emit a %s function call cut off by an incomplete response',
    async (status) => {
      const result = await replayToolCalls([
        RESPONSE_CREATED,
        functionCallDone(status, '{"temperature": 2'),
        {
          type: 'response.incomplete',
          response: { id: 'resp_1', incomplete_details: { reason: 'max_output_tokens' } },
        },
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
      { type: 'response.completed', response: { id: 'resp_1', status: 'completed' } },
    ]);

    expect(result.error).toBeUndefined();
    expect(result.toolCalls).toEqual([['set_temperature', '{"temperature": 21}']]);
  });
});

if (hasOpenAIApiKey) {
  describe('OpenAI Responses', async () => {
    await llm(
      new LLM({
        temperature: 0,
        strictToolSchema: false,
      }),
      true,
    );
  });
} else {
  describe('OpenAI Responses', () => {
    it.skip('requires OPENAI_API_KEY', () => {});
  });
}

if (hasOpenAIApiKey) {
  describe('OpenAI Responses strict tool schema', async () => {
    await llmStrict(
      new LLM({
        temperature: 0,
        strictToolSchema: true,
      }),
    );
  });
} else {
  describe('OpenAI Responses strict tool schema', () => {
    it.skip('requires OPENAI_API_KEY', () => {});
  });
}
