// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { ConnectionPool, initializeLogger, llm, stream, voice } from '@livekit/agents';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ResponsesWebSocket } from '../ws/llm.js';
import type { WsResponseCreateEvent, WsServerEvent } from '../ws/types.js';
import { LLM } from './llm.js';

initializeLogger({ level: 'silent', pretty: false });

/** Answers each request with the next scripted response and records what was sent. */
class ScriptedConnection {
  payloads: WsResponseCreateEvent[] = [];

  constructor(private readonly responses: WsServerEvent[][]) {}

  sendRequest(payload: WsResponseCreateEvent): stream.StreamChannel<WsServerEvent> {
    const id = `resp_${this.payloads.push(payload)}`;
    const events = this.responses[this.payloads.length - 1] ?? [];
    const channel = stream.createStreamChannel<WsServerEvent>();
    void (async () => {
      await channel.write({ type: 'response.created', response: { id } });
      for (const event of events) await channel.write(event);
      await channel.write({ type: 'response.completed', response: { id } });
      await channel.close();
    })();
    return channel;
  }

  close(): void {}
}

const text = (delta: string): WsServerEvent => ({ type: 'response.output_text.delta', delta });

class NameTask extends voice.AgentTask<string> {
  constructor() {
    super({ instructions: 'Collect the name.' });
  }

  override async onEnter(): Promise<void> {
    await this.session.generateReply({ instructions: 'Ask for the name.' }).waitForPlayout();
    this.complete('Ada');
  }
}

describe('Conversations API mode in an AgentSession', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('delivers the result of a tool that ran a nested agent task', async () => {
    const conn = new ScriptedConnection([
      [
        {
          type: 'response.output_item.done',
          item: { type: 'function_call', call_id: 'call_1', name: 'collectName', arguments: '{}' },
        } as WsServerEvent,
      ],
      [text('What is your name?')],
      [text('Thanks, Ada.')],
    ]);
    vi.spyOn(ConnectionPool.prototype, 'withConnection').mockImplementation(async (fn) =>
      fn(conn as unknown as ResponsesWebSocket),
    );

    const collectName = llm.tool({
      name: 'collectName',
      description: 'Collect the name of the user.',
      execute: async () => `Collected name: ${await new NameTask().run()}`,
    });
    const session = new voice.AgentSession({
      llm: new LLM({ model: 'gpt-4.1', apiKey: 'test-key', conversation: 'conv_1' }),
      turnHandling: { preemptiveGeneration: { enabled: false } },
    });

    try {
      await session.start({
        agent: new voice.Agent({ instructions: 'Run the survey.', tools: [collectName] }),
      });
      session.generateReply({ userInput: 'Start the survey' });
      await vi.waitFor(() => expect(conn.payloads).toHaveLength(3), { timeout: 4000 });
    } finally {
      await session.close();
    }

    const [, nested, final] = conn.payloads;
    expect(nested!.input).toContainEqual({
      type: 'function_call_output',
      call_id: 'call_1',
      output: 'The tool call is still in progress.',
    });
    expect(final!.input).toEqual([
      { type: 'function_call', call_id: 'call_1_late', name: 'collectName', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_1_late', output: '"Collected name: Ada"' },
    ]);
  });
});
