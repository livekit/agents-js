// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest';
import type { ChatContext } from '../llm/chat_context.js';
import { type ChatChunk, LLM, LLMStream } from '../llm/llm.js';
import type { ToolChoice, ToolContextLike } from '../llm/tool_context.js';
import { type APIConnectOptions, DEFAULT_API_CONNECT_OPTIONS } from '../types.js';
import { Future } from '../utils.js';
import { Agent, StopResponse } from './agent.js';
import type { AgentActivity } from './agent_activity.js';
import { AgentSession } from './agent_session.js';
import type { EndOfTurnInfo, PreemptiveGenerationInfo } from './audio_recognition.js';
import { SpeechHandle } from './speech_handle.js';

const TIMEOUT = 2_000;

class GatedStream extends LLMStream {
  constructor(
    llm: LLM,
    options: {
      chatCtx: ChatContext;
      toolCtx?: ToolContextLike;
      connOptions: APIConnectOptions;
      gate: Future<void>;
      cancelled: Future<void>;
    },
  ) {
    super(llm, options);
    this.gate = options.gate;
    this.cancelled = options.cancelled;
  }

  private readonly gate: Future<void>;
  private readonly cancelled: Future<void>;

  protected override async run(): Promise<void> {
    this.queue.put({
      id: 'chunk',
      delta: { role: 'assistant', content: 'one moment' },
    } satisfies ChatChunk);
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<void>((resolve) => {
      onAbort = () => {
        this.cancelled.resolve();
        resolve();
      };
      this.abortController.signal.addEventListener('abort', onAbort, { once: true });
      if (this.abortController.signal.aborted) onAbort();
    });
    try {
      await Promise.race([this.gate.await, aborted]);
    } finally {
      this.abortController.signal.removeEventListener('abort', onAbort!);
    }
  }
}

class GatedLLM extends LLM {
  private readonly gate = new Future<void>();
  readonly cancelled = new Future<void>();

  override get model(): string {
    return 'gated';
  }

  override get provider(): string {
    return 'test';
  }

  override label(): string {
    return 'test.GatedLLM';
  }

  release(): void {
    this.gate.resolve();
  }

  override chat({
    chatCtx,
    toolCtx,
    connOptions = DEFAULT_API_CONNECT_OPTIONS,
  }: {
    chatCtx: ChatContext;
    toolCtx?: ToolContextLike;
    connOptions?: APIConnectOptions;
    parallelToolCalls?: boolean;
    toolChoice?: ToolChoice;
    extraKwargs?: Record<string, unknown>;
  }): LLMStream {
    return new GatedStream(this, {
      chatCtx,
      toolCtx,
      connOptions,
      gate: this.gate,
      cancelled: this.cancelled,
    });
  }
}

type ActivityInternals = AgentActivity & {
  _currentSpeech?: SpeechHandle;
  _preemptiveGeneration?: {
    speechHandle: SpeechHandle;
    info: PreemptiveGenerationInfo;
  };
  _userTurnCompletedTask?: { done: boolean };
};

function endOfTurn(newTranscript: string): EndOfTurnInfo {
  return {
    skipReply: false,
    newTranscript,
    transcriptConfidence: 1,
    transcriptionDelay: 0,
    endOfUtteranceDelay: 0,
    startedSpeakingAt: undefined,
    stoppedSpeakingAt: undefined,
  };
}

async function startSession(): Promise<{
  llm: GatedLLM;
  session: AgentSession;
  activity: ActivityInternals;
}> {
  const llm = new GatedLLM();
  const session = new AgentSession({ llm });
  session.output.setAudioEnabled(false);
  await session.start({ agent: new Agent({ instructions: 'qualify the caller' }) });
  return { llm, session, activity: session._activity! as ActivityInternals };
}

function startPreemptiveGeneration(activity: ActivityInternals): void {
  activity.onPreemptiveGeneration({
    newTranscript: 'what is the rate',
    transcriptConfidence: 1,
    startedSpeakingAt: Date.now(),
  } satisfies PreemptiveGenerationInfo);
}

describe('AgentActivity parked preemptive generation', () => {
  it.each([false, true])(
    'cancels only its own preemptive reply when StopResponse starts a newer turn: %s',
    async (newTurn) => {
      const { llm, session, activity } = await startSession();
      vi.spyOn(session.currentAgent, 'onUserTurnCompleted').mockImplementation(async () => {
        if (newTurn) {
          activity.onPreemptiveGeneration({
            newTranscript: 'another question',
            transcriptConfidence: 1,
            startedSpeakingAt: Date.now(),
          });
        }
        throw new StopResponse();
      });

      try {
        startPreemptiveGeneration(activity);
        const first = activity._preemptiveGeneration;
        expect(first).toBeDefined();

        await activity.onEndOfTurn(endOfTurn('what is the rate'));
        await vi.waitFor(() => expect(activity._userTurnCompletedTask?.done).toBe(true), {
          timeout: TIMEOUT,
        });

        expect(first!.speechHandle.interrupted).toBe(true);
        await llm.cancelled.await;
        await first!.speechHandle.waitForPlayout();
        expect(
          session.currentAgent.chatCtx.items.filter(
            (item) => item.type === 'message' && item.role === 'user',
          ),
        ).toHaveLength(0);
        expect(session.history.items.filter((item) => item.type === 'message')).toHaveLength(0);
        if (newTurn) {
          expect(activity._preemptiveGeneration).toBeDefined();
          expect(activity._preemptiveGeneration).not.toBe(first);
          expect(activity._preemptiveGeneration!.speechHandle.interrupted).toBe(false);
        } else {
          expect(activity._preemptiveGeneration).toBeUndefined();
        }
      } finally {
        llm.release();
        await session.close().catch(() => {});
      }
    },
  );

  it('preserves the next turn preemptive reply when an older turn raises StopResponse', async () => {
    const { llm, session, activity } = await startSession();
    vi.spyOn(session.currentAgent, 'onUserTurnCompleted').mockImplementation(async () => {
      const handle = SpeechHandle.create();
      activity._currentSpeech = handle;
      handle.interrupt();
      activity.onPreemptiveGeneration({
        newTranscript: 'can I apply online',
        transcriptConfidence: 1,
        startedSpeakingAt: Date.now(),
      });
      activity._currentSpeech = undefined;
      throw new StopResponse();
    });

    try {
      startPreemptiveGeneration(activity);
      const first = activity._preemptiveGeneration;
      expect(first).toBeDefined();

      await activity.onEndOfTurn(endOfTurn('what is the rate'));
      await vi.waitFor(() => expect(activity._userTurnCompletedTask?.done).toBe(true), {
        timeout: TIMEOUT,
      });

      expect(first!.speechHandle.interrupted).toBe(true);
      const retry = activity._preemptiveGeneration;
      expect(retry).toBeDefined();
      expect(retry!.info.newTranscript).toBe('can I apply online');
      expect(retry!.speechHandle.interrupted).toBe(false);
    } finally {
      llm.release();
      await session.close().catch(() => {});
    }
  });

  it('does not hang a handoff after a turn is discarded for uninterruptible speech', async () => {
    const { llm, session, activity } = await startSession();

    try {
      expect(session.currentSpeech).toBeUndefined();
      startPreemptiveGeneration(activity);
      expect(activity._preemptiveGeneration).toBeDefined();

      const holdSpeech = SpeechHandle.create({ allowInterruptions: false });
      activity._currentSpeech = holdSpeech;

      await activity.onEndOfTurn(endOfTurn('can you tell me the rate'));
      await vi.waitFor(() => expect(activity._userTurnCompletedTask?.done).toBe(true), {
        timeout: TIMEOUT,
      });

      holdSpeech._markDone();
      activity._currentSpeech = undefined;

      await session._updateActivity(new Agent({ instructions: 'hand off' }), {
        previousActivity: 'pause',
        blockedTasks: [],
        waitOnEnter: false,
      });
      expect(activity._preemptiveGeneration).toBeUndefined();
    } finally {
      llm.release();
      await session.close().catch(() => {});
    }
  });

  it('clears a parked preemptive reply before waiting for speech tasks', async () => {
    const { llm, session, activity } = await startSession();

    try {
      startPreemptiveGeneration(activity);
      expect(activity._preemptiveGeneration).toBeDefined();

      await session._updateActivity(new Agent({ instructions: 'hand off' }), {
        previousActivity: 'pause',
        blockedTasks: [],
        waitOnEnter: false,
      });

      expect(activity._preemptiveGeneration).toBeUndefined();
    } finally {
      llm.release();
      await session.close().catch(() => {});
    }
  });

  it('does not start a parked preemptive reply during onExit', async () => {
    const llm = new GatedLLM();
    const chat = vi.spyOn(llm, 'chat');
    const session = new AgentSession({ llm });
    session.output.setAudioEnabled(false);

    class TalkingExit extends Agent {
      constructor() {
        super({ instructions: 'qualify the caller' });
      }

      override async onExit(): Promise<void> {
        const activity = session._activity! as ActivityInternals;
        startPreemptiveGeneration(activity);
        expect(activity._preemptiveGeneration).toBeUndefined();
        expect(chat).not.toHaveBeenCalled();
      }
    }

    await session.start({ agent: new TalkingExit() });
    const activity = session._activity! as ActivityInternals;

    try {
      await session._updateActivity(new Agent({ instructions: 'hand off' }), {
        waitOnEnter: false,
      });
      expect(activity._preemptiveGeneration).toBeUndefined();
    } finally {
      llm.release();
      await session.close().catch(() => {});
      chat.mockRestore();
    }
  });
});
