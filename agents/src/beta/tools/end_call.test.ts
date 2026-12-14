// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type RealtimeCapabilities,
  RealtimeModel,
  type RealtimeSession,
} from '../../llm/realtime.js';
import { RealtimeModelFallbackAdapter } from '../../llm/realtime_fallback_adapter.js';
import { isFunctionTool } from '../../llm/tool_context.js';
import { createEndCallTool } from './end_call.js';

function capabilities(autoToolReplyGeneration: boolean): RealtimeCapabilities {
  return {
    messageTruncation: true,
    turnDetection: true,
    userTranscription: true,
    autoToolReplyGeneration,
    audioOutput: true,
    manualFunctionCalls: true,
  };
}

class StubRealtimeModel extends RealtimeModel {
  get model(): string {
    return 'stub';
  }
  session(): RealtimeSession {
    throw new Error('not used');
  }
  async close(): Promise<void> {}
}

const controllers: AbortController[] = [];
afterEach(() => {
  for (const controller of controllers.splice(0)) controller.abort();
});

/** Run end_call and finish its speech, with the activity serving `activeAutoToolReply`. */
async function endCallWith(activeAutoToolReply: boolean): Promise<{ shutdown: () => void }> {
  // OpenAI-style manual replies plus Gemini-style auto replies: the adapter reports false
  const llm = new RealtimeModelFallbackAdapter({
    models: [new StubRealtimeModel(capabilities(false)), new StubRealtimeModel(capabilities(true))],
  });
  expect(llm.capabilities.autoToolReplyGeneration).toBe(false);

  const shutdown = vi.fn();
  const session = Object.assign(new EventEmitter(), {
    shutdown,
    currentAgent: {
      getActivityOrThrow: () => ({
        llm,
        realtimeLLMSession: { capabilities: capabilities(activeAutoToolReply) },
      }),
    },
  });
  let onSpeechDone: (() => void) | undefined;
  const ctx = {
    session,
    speechHandle: { addDoneCallback: (cb: () => void) => (onSpeechDone = cb) },
  };
  const controller = new AbortController();
  controllers.push(controller);

  const [endCall] = createEndCallTool({ deleteRoom: false }).tools;
  if (!isFunctionTool(endCall)) throw new Error('end_call is not a function tool');
  await endCall.execute({}, {
    ctx,
    toolCallId: 'call_1',
    abortSignal: controller.signal,
  } as never);
  onSpeechDone!();
  return { shutdown };
}

describe('end_call with a realtime fallback adapter', () => {
  it('waits for the reply when the active model generates it after the tool call', async () => {
    const { shutdown } = await endCallWith(true);
    expect(shutdown).not.toHaveBeenCalled();
  });

  it('shuts down after the tool speech when the active model needs a manual reply', async () => {
    const { shutdown } = await endCallWith(false);
    expect(shutdown).toHaveBeenCalledOnce();
  });
});
