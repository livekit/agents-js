// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest';
import { type ChatContext, FunctionCall, FunctionCallOutput } from '../llm/chat_context.js';
import { type ChatChunk, LLM, LLMStream } from '../llm/llm.js';
import {
  type ToolChoice,
  ToolContext,
  type ToolContextLike,
  ToolFlag,
  tool,
} from '../llm/tool_context.js';
import { type APIConnectOptions, DEFAULT_API_CONNECT_OPTIONS } from '../types.js';
import { Future } from '../utils.js';
import { Agent } from './agent.js';
import { type AgentActivity, onEnterStorage } from './agent_activity.js';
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
    },
  ) {
    super(llm, options);
    this.gate = options.gate;
  }

  private readonly gate: Future<void>;

  protected override async run(): Promise<void> {
    this.queue.put({
      id: 'chunk',
      delta: { role: 'assistant', content: 'one moment' },
    } satisfies ChatChunk);
    await this.gate.await;
  }
}

class GatedLLM extends LLM {
  private readonly gate = new Future<void>();
  readonly requests: Array<{ chatCtx: ChatContext; tools: string[] }> = [];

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
    this.requests.push({
      chatCtx: chatCtx.copy(),
      tools:
        toolCtx instanceof ToolContext
          ? toolCtx
              .flatten()
              .map((entry) => entry.id)
              .sort()
          : [],
    });
    return new GatedStream(this, { chatCtx, toolCtx, connOptions, gate: this.gate });
  }
}

type PreemptiveGeneration = {
  speechHandle: SpeechHandle;
  info: PreemptiveGenerationInfo;
  chatCtx: ChatContext;
};

type ActivityInternals = AgentActivity & {
  _currentSpeech?: SpeechHandle;
  _preemptiveGeneration?: PreemptiveGeneration;
  refusedPreemptiveInfo?: PreemptiveGenerationInfo;
  _userTurnCompletedTask?: { done: boolean };
  audioRecognition?: {
    audioTranscript: string;
    audioInterimTranscript: string;
    readonly currentTranscript: string;
  };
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

async function startSession(agent = new Agent({ instructions: 'qualify the caller' })): Promise<{
  llm: GatedLLM;
  session: AgentSession;
  activity: ActivityInternals;
}> {
  const llm = new GatedLLM();
  const session = new AgentSession({ llm });
  session.output.setAudioEnabled(false);
  await session.start({ agent });
  return { llm, session, activity: session._activity! as ActivityInternals };
}

function startPreemptiveGeneration(activity: ActivityInternals): void {
  activity.onPreemptiveGeneration({
    newTranscript: 'what is the rate',
    transcriptConfidence: 1,
    startedSpeakingAt: Date.now(),
  } satisfies PreemptiveGenerationInfo);
}

function setTranscript(activity: ActivityInternals, transcript: string, interim = ''): void {
  if (!activity.audioRecognition) throw new Error('audio recognition is not initialized');
  activity.audioRecognition.audioTranscript = transcript;
  activity.audioRecognition.audioInterimTranscript = interim;
}

function hearTranscript(activity: ActivityInternals, transcript: string): void {
  setTranscript(activity, transcript);
  activity.onPreemptiveGeneration({
    newTranscript: transcript,
    transcriptConfidence: 1,
    startedSpeakingAt: Date.now(),
  });
}

async function finishSpeech(handle: SpeechHandle, interrupted: boolean): Promise<void> {
  if (interrupted) handle.interrupt();
  handle._markDone();
  await Promise.resolve();
}

describe('AgentActivity parked preemptive generation', () => {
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

const BARGE_IN = 'Can you stop?';

describe('AgentActivity refused preemptive generation', () => {
  it.each([true, false])(
    'starts a barge-in reply preemptively when audio pause support is %s',
    async (canPauseAudio) => {
      const { llm, session, activity } = await startSession();
      const speech = SpeechHandle.create();
      activity._currentSpeech = speech;
      setTranscript(activity, BARGE_IN);

      try {
        if (!canPauseAudio) speech.interrupt();
        activity.onPreemptiveGeneration({
          newTranscript: BARGE_IN,
          transcriptConfidence: 1,
          startedSpeakingAt: Date.now(),
        });
        expect(activity._preemptiveGeneration).toBeUndefined();

        await finishSpeech(speech, canPauseAudio);
        await vi.waitFor(() => expect(activity._preemptiveGeneration).toBeDefined());

        expect(
          llm.requests.filter(({ chatCtx }) => chatCtx.items.at(-1)?.type === 'message'),
        ).toHaveLength(1);
      } finally {
        llm.release();
        await session.close().catch(() => {});
      }
    },
  );

  it('includes interrupted tool results in the retried request', async () => {
    const agent = new Agent({ instructions: 'qualify the caller' });
    const { llm, session, activity } = await startSession(agent);
    const speech = SpeechHandle.create();
    activity._currentSpeech = speech;

    try {
      hearTranscript(activity, BARGE_IN);
      agent._chatCtx.items.push(
        FunctionCall.create({ callId: '1', name: 'get_weather', args: '{"location":"Tokyo"}' }),
        FunctionCallOutput.create({ callId: '1', output: 'sunny', isError: false }),
      );
      await finishSpeech(speech, true);
      await vi.waitFor(() => expect(activity._preemptiveGeneration).toBeDefined());

      const itemTypes = llm.requests[0]!.chatCtx.items.map((item) => item.type);
      expect(itemTypes).toContain('function_call');
      expect(itemTypes).toContain('function_call_output');
    } finally {
      llm.release();
      await session.close().catch(() => {});
    }
  });

  it.each([BARGE_IN, 'can you stop'])(
    'uses the final transcript after refusing preflight %j',
    async (preflight) => {
      const { llm, session, activity } = await startSession();
      const speech = SpeechHandle.create();
      activity._currentSpeech = speech;

      try {
        setTranscript(activity, BARGE_IN);
        activity.onPreemptiveGeneration({
          newTranscript: preflight,
          transcriptConfidence: 1,
          startedSpeakingAt: Date.now(),
        });
        activity.onPreemptiveGeneration({
          newTranscript: BARGE_IN,
          transcriptConfidence: 1,
          startedSpeakingAt: Date.now(),
        });
        await finishSpeech(speech, true);
        await vi.waitFor(() => expect(activity._preemptiveGeneration).toBeDefined());

        expect(activity._preemptiveGeneration!.info.newTranscript).toBe(BARGE_IN);
        expect(llm.requests).toHaveLength(1);
      } finally {
        llm.release();
        await session.close().catch(() => {});
      }
    },
  );

  it('retries a barge-in on a greeting outside the onEnter tool scope', async () => {
    const keep = tool({ name: 'keep', description: 'keep', execute: async () => 'ok' });
    const ignored = tool({
      name: 'ignored',
      description: 'ignored on enter',
      flags: ToolFlag.IGNORE_ON_ENTER,
      execute: async () => 'ok',
    });
    const agent = new Agent({
      instructions: 'qualify the caller',
      tools: [keep, ignored],
    });
    const { llm, session, activity } = await startSession(agent);
    const speech = onEnterStorage.run({ session, agent }, () => SpeechHandle.create());
    activity._currentSpeech = speech;

    try {
      hearTranscript(activity, 'Can you transfer me?');
      await finishSpeech(speech, true);
      await vi.waitFor(() => expect(llm.requests).toHaveLength(1));

      expect(llm.requests[0]!.tools).toEqual(['ignored', 'keep']);
    } finally {
      llm.release();
      await session.close().catch(() => {});
    }
  });

  it('waits for interrupted speech to finish before generating', async () => {
    const { llm, session, activity } = await startSession();
    const speech = SpeechHandle.create();
    activity._currentSpeech = speech;

    try {
      speech.interrupt();
      hearTranscript(activity, 'what is the rate');
      expect(activity._preemptiveGeneration).toBeUndefined();

      await finishSpeech(speech, false);
      await vi.waitFor(() => expect(activity._preemptiveGeneration).toBeDefined());
      expect(activity._preemptiveGeneration!.chatCtx.isEquivalent(activity.agent.chatCtx)).toBe(
        true,
      );
    } finally {
      llm.release();
      await session.close().catch(() => {});
    }
  });

  it('does not retry after uninterrupted speech', async () => {
    const { llm, session, activity } = await startSession();
    const speech = SpeechHandle.create();
    activity._currentSpeech = speech;

    try {
      hearTranscript(activity, 'what is the rate');
      await finishSpeech(speech, false);
      expect(activity._preemptiveGeneration).toBeUndefined();
      expect(llm.requests).toHaveLength(0);
    } finally {
      llm.release();
      await session.close().catch(() => {});
    }
  });

  it.each([
    ['none', true],
    ['clearUserTurn', false],
    ['interimWithNewWords', false],
  ] as const)('follows the current user turn after %s', async (userTurnEvent, retried) => {
    const { llm, session, activity } = await startSession();
    const speech = SpeechHandle.create();
    activity._currentSpeech = speech;

    try {
      hearTranscript(activity, 'what is the rate');
      if (userTurnEvent === 'clearUserTurn') {
        session.clearUserTurn();
      } else if (userTurnEvent === 'interimWithNewWords') {
        setTranscript(activity, 'what is the rate', 'for a group of twenty');
      }

      await finishSpeech(speech, true);
      await vi.waitFor(() => expect(activity._preemptiveGeneration !== undefined).toBe(retried));
    } finally {
      llm.release();
      await session.close().catch(() => {});
    }
  });

  it('replaces an outdated attempt after a barge-in', async () => {
    const agent = new Agent({ instructions: 'qualify the caller' });
    const { llm, session, activity } = await startSession(agent);

    try {
      hearTranscript(activity, 'what is the rate');
      const stale = activity._preemptiveGeneration;
      expect(stale).toBeDefined();

      const speech = SpeechHandle.create();
      activity._currentSpeech = speech;
      setTranscript(activity, 'What is the rate?');
      activity.onPreemptiveGeneration({
        newTranscript: 'What is the rate?',
        transcriptConfidence: 1,
        startedSpeakingAt: Date.now(),
      });
      agent._chatCtx.items.push(
        FunctionCall.create({ callId: '2', name: 'lookup_rate', args: '{}' }),
        FunctionCallOutput.create({ callId: '2', output: 'ten', isError: false }),
      );
      await finishSpeech(speech, true);
      await vi.waitFor(() => expect(activity._preemptiveGeneration).not.toBe(stale));

      expect(stale!.chatCtx.isEquivalent(agent.chatCtx)).toBe(false);
      expect(activity._preemptiveGeneration!.chatCtx.isEquivalent(agent.chatCtx)).toBe(true);
    } finally {
      llm.release();
      await session.close().catch(() => {});
    }
  });
});
