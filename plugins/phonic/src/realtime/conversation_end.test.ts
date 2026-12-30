// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { llm } from '@livekit/agents';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type PhonicConversationEndedEvent,
  PhonicNoInputTimeoutError,
  RealtimeModel,
  type RealtimeSession,
} from './realtime_model.js';

const socketHandlers = vi.hoisted(() => new Map<string, (arg: unknown) => void>());

vi.mock('phonic', () => ({
  PhonicClient: class {
    conversations = {
      connect: async () => ({
        on: (event: string, handler: (arg: unknown) => void) => socketHandlers.set(event, handler),
        waitForOpen: async () => {},
        sendConfig: () => {},
        close: () => {},
      }),
    };
  },
}));

describe('Phonic conversation end', () => {
  let session: RealtimeSession | undefined;
  let errors: llm.RealtimeModelError[];
  let ended: PhonicConversationEndedEvent[];

  async function startSession(): Promise<void> {
    session = new RealtimeModel({ apiKey: 'test-key' }).session({ instructions: 'be brief' });
    errors = [];
    ended = [];
    session.on('error', (error: llm.RealtimeModelError) => errors.push(error));
    session.on('phonic_conversation_ended', (event: PhonicConversationEndedEvent) =>
      ended.push(event),
    );
    await vi.waitFor(() => expect(socketHandlers.has('close')).toBe(true));
  }

  afterEach(async () => {
    await session?.close();
    session = undefined;
    socketHandlers.clear();
  });

  it.each([
    [
      'assistant_ended_conversation',
      () => socketHandlers.get('message')!({ type: 'assistant_ended_conversation' }),
    ],
    ['time_limit_reached', () => socketHandlers.get('close')!({ code: 4505, reason: 'closed' })],
  ])('reports %s with the event and one unrecoverable error', async (reason, end) => {
    await startSession();
    end();

    expect(ended).toEqual([{ reason }]);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.recoverable).toBe(false);
    expect(errors[0]!.error).not.toBeInstanceOf(PhonicNoInputTimeoutError);
  });

  it('reports a no-input timeout as one typed unrecoverable error', async () => {
    await startSession();
    socketHandlers.get('close')!({ code: 4500, reason: 'Conversation became inactive' });

    expect(errors).toHaveLength(1);
    expect(errors[0]!.recoverable).toBe(false);
    expect(errors[0]!.error).toBeInstanceOf(PhonicNoInputTimeoutError);
  });

  it('still reports other close codes as errors', async () => {
    await startSession();
    socketHandlers.get('close')!({ code: 4501, reason: 'error' });

    expect(errors).toHaveLength(1);
    expect(errors[0]!.error).not.toBeInstanceOf(PhonicNoInputTimeoutError);
  });
});
