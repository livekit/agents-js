// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { log } from '@livekit/agents';
import { expect, it, vi } from 'vitest';
import type { ServerEvent } from './api_proto.js';
import { RealtimeModel } from './realtime_model.js';

const socket = vi.hoisted(() => ({
  sendConfig: vi.fn(),
  sendReset: vi.fn(),
  receive: (_message: ServerEvent) => {},
}));

vi.mock('phonic', () => ({
  PhonicClient: class {
    conversations = {
      connect: async () => ({
        on: (event: string, listener: (message: ServerEvent) => void) => {
          if (event === 'message') socket.receive = listener;
        },
        waitForOpen: async () => {},
        sendConfig: socket.sendConfig,
        sendReset: socket.sendReset,
        close: () => {},
      }),
    };
  },
}));

it.each(['throw', 'reject'] as const)(
  'keeps the Phonic session usable when onConversationCreated handlers %s',
  async (failureMode) => {
    vi.clearAllMocks();
    const failure = new Error('conversation persistence failed');
    const onConversationCreated = vi.fn(() => {
      if (failureMode === 'throw') throw failure;
      return Promise.reject(failure);
    });
    const logError = vi.spyOn(log(), 'error');
    const session = new RealtimeModel({
      apiKey: 'test-key',
      // TypeScript permits a promise-returning function in a void callback slot.
      // eslint-disable-next-line @typescript-eslint/no-misused-promises
      onConversationCreated,
    }).session({
      instructions: 'first',
    });
    try {
      await vi.waitFor(() => expect(socket.sendConfig).toHaveBeenCalledOnce());
      expect(() =>
        socket.receive({ type: 'conversation_created', conversation_id: 'conv_123' }),
      ).not.toThrow();
      expect(onConversationCreated).toHaveBeenCalledExactlyOnceWith('conv_123');
      await vi.waitFor(() =>
        expect(logError).toHaveBeenCalledWith(
          { error: failure },
          'Phonic onConversationCreated callback failed',
        ),
      );
      socket.receive({ type: 'ready_to_start_conversation' });
      await session._updateSession('second');
      expect(socket.sendReset).toHaveBeenCalledWith(
        expect.objectContaining({ config: expect.objectContaining({ system_prompt: 'second' }) }),
      );
    } finally {
      await session.close();
      logError.mockRestore();
    }
  },
);
