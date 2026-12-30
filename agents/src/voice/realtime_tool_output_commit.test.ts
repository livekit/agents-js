// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { AudioFrame } from '@livekit/rtc-node';
import { ReadableStream } from 'node:stream/web';
import { describe, expect, it, vi } from 'vitest';
import { ChatContext, FunctionCall, type FunctionCallOutput } from '../llm/chat_context.js';
import {
  type GenerationCreatedEvent,
  type RealtimeCapabilities,
  RealtimeModel,
  RealtimeSession,
  type RealtimeSessionOptions,
} from '../llm/realtime.js';
import { type ToolChoice, ToolContext, ToolResult, handoff, tool } from '../llm/tool_context.js';
import { initializeLogger } from '../log.js';
import { Future } from '../utils.js';
import { Agent } from './agent.js';
import { AgentSession } from './agent_session.js';
import {
  AgentSessionEventTypes,
  type FunctionToolsExecutedEvent,
  type SpeechCreatedEvent,
} from './events.js';
import { INSTRUCTIONS_MESSAGE_ID } from './generation.js';
import { AudioOutput, type PlaybackFinishedEvent } from './io.js';

initializeLogger({ pretty: false, level: 'silent' });

const TOOL_CALL_ID = 'call_lookup_order';

function stream<T>(...items: T[]): ReadableStream<T> {
  return new ReadableStream<T>({
    start(controller) {
      for (const item of items) controller.enqueue(item);
      controller.close();
    },
  });
}

const PLAYBACK_FINISHED: PlaybackFinishedEvent = {
  playbackPosition: 0.02,
  interrupted: false,
};

function frame(): AudioFrame {
  const samples = 480;
  return new AudioFrame(new Int16Array(samples), 24000, 1, samples);
}

class DelayedCleanupAudioOutput extends AudioOutput {
  readonly initialWaitEntered = new Future<void>();
  readonly cleanupWaitEntered = new Future<void>();

  private waitCount = 0;
  private initialPlayout = new Future<PlaybackFinishedEvent>();
  private cleanupPlayout = new Future<PlaybackFinishedEvent>();

  constructor() {
    super(24000);
  }

  override async captureFrame(audioFrame: AudioFrame): Promise<void> {
    await super.captureFrame(audioFrame);
    this.onPlaybackStarted(Date.now());
  }

  override async waitForPlayout(): Promise<PlaybackFinishedEvent> {
    this.waitCount += 1;
    if (this.waitCount === 1) {
      this.initialWaitEntered.resolve();
      return this.initialPlayout.await;
    }
    if (this.waitCount === 2) {
      this.cleanupWaitEntered.resolve();
      return this.cleanupPlayout.await;
    }
    return PLAYBACK_FINISHED;
  }

  override clearBuffer(): void {}

  releaseCleanup(): void {
    if (!this.cleanupPlayout.done) {
      this.cleanupPlayout.resolve({ ...PLAYBACK_FINISHED, interrupted: true });
    }
  }

  releaseAll(): void {
    if (!this.initialPlayout.done) {
      this.initialPlayout.resolve({ ...PLAYBACK_FINISHED, interrupted: true });
    }
    this.releaseCleanup();
  }
}

/** Emits one text message and optionally one tool call per generation. */
class FakeRealtimeSession extends RealtimeSession {
  private _chatCtx = ChatContext.empty();
  private _tools = ToolContext.empty();
  private toolChoice: ToolChoice | null = null;
  private generationCount = 0;
  includeTool = true;
  toolName = 'lookup_order';
  emitAudio = false;
  readonly generatedToolChoices: (ToolChoice | null)[] = [];
  readonly abandoned: FunctionCallOutput[] = [];

  override async _answerAbandonedCalls(outputs: FunctionCallOutput[]): Promise<void> {
    this.abandoned.push(...outputs);
  }

  get chatCtx(): ChatContext {
    return this._chatCtx;
  }
  get tools(): ToolContext {
    return this._tools;
  }
  async updateInstructions(_instructions: string): Promise<void> {}
  async updateChatCtx(chatCtx: ChatContext): Promise<void> {
    this._chatCtx = chatCtx.copy();
  }
  async updateTools(tools: ToolContext): Promise<void> {
    this._tools = tools.copy();
  }
  updateOptions(options: { toolChoice?: ToolChoice | null }): void {
    if (options.toolChoice !== undefined) this.toolChoice = options.toolChoice;
  }
  pushAudio(_frame: AudioFrame): void {}
  async commitAudio(): Promise<void> {}
  async clearAudio(): Promise<void> {}
  async interrupt(): Promise<void> {}
  async truncate(): Promise<void> {}

  async generateReply(): Promise<GenerationCreatedEvent> {
    const generation = this.generationCount++;
    this.generatedToolChoices.push(this.toolChoice);
    return {
      messageStream: stream({
        messageId: `message-${generation}`,
        textStream: stream('Let me check that.'),
        audioStream: this.emitAudio
          ? stream(new AudioFrame(new Int16Array(24_000), 24_000, 1, 24_000))
          : stream<AudioFrame>(),
        modalities: Promise.resolve(this.emitAudio ? ['audio', 'text'] : ['text']),
      }),
      functionStream:
        this.includeTool && this.toolChoice !== 'none'
          ? stream(
              FunctionCall.create({
                callId: generation === 0 ? TOOL_CALL_ID : `${TOOL_CALL_ID}-${generation}`,
                name: this.toolName,
                args: '{}',
              }),
            )
          : stream<FunctionCall>(),
      userInitiated: generation === 0,
      responseId: `response-${generation}`,
    };
  }
}

class InterruptibleAudioOutput extends AudioOutput {
  override async captureFrame(frame: AudioFrame): Promise<void> {
    await super.captureFrame(frame);
    this.onPlaybackStarted(Date.now());
  }

  override clearBuffer(): void {
    this.flush();
    this.onPlaybackFinished({ playbackPosition: 0, interrupted: true });
  }
}

class FakeRealtimeModel extends RealtimeModel {
  readonly activeSession = new FakeRealtimeSession(this);

  constructor(autoToolReplyGeneration = true) {
    // autoToolReplyGeneration keeps the run to a single generation.
    super({
      messageTruncation: false,
      turnDetection: false,
      userTranscription: false,
      autoToolReplyGeneration,
      audioOutput: false,
      manualFunctionCalls: false,
      midSessionChatCtxUpdate: true,
    } satisfies RealtimeCapabilities);
  }

  get model(): string {
    return 'fake-realtime';
  }
  session(): RealtimeSession {
    return this.activeSession;
  }
  async close(): Promise<void> {}
}

describe('Realtime tool output commit', () => {
  it('runs realtime tool replies on one handle until maxToolSteps disables tools', async () => {
    const model = new FakeRealtimeModel(false);
    const session = new AgentSession({
      llm: model,
      vad: null,
      maxToolSteps: 3,
      turnHandling: { turnDetection: null },
    });
    const agent = new Agent({
      instructions: 'test',
      tools: { lookup_order: tool({ description: 'x', execute: async () => 'ships tomorrow' }) },
    });

    await session.start({ agent });
    const created: SpeechCreatedEvent[] = [];
    session.on(AgentSessionEventTypes.SpeechCreated, (ev) => created.push(ev));
    try {
      const handle = session.generateReply();
      await handle.waitForPlayout();
      expect(model.activeSession.generatedToolChoices.slice(1)).toEqual([
        'auto',
        'auto',
        'auto',
        'none',
      ]);
      // the first reply and four tool replies are steps of the one handle
      expect(created.map((ev) => ev.speechHandle)).toEqual([handle]);
      expect(handle.numSteps).toBe(5);
    } finally {
      await session.close();
    }
  });

  it('restores audio interruption after a reply without tools', async () => {
    const model = new FakeRealtimeModel();
    model.activeSession.includeTool = false;
    const session = new AgentSession({
      llm: model,
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const agent = new Agent({ instructions: 'test' });

    await session.start({ agent });
    const activity = session._activity as unknown as {
      isInterruptionDetectionEnabled: boolean;
      isInterruptionByAudioActivityEnabled: boolean;
    };
    activity.isInterruptionDetectionEnabled = true;
    activity.isInterruptionByAudioActivityEnabled = false;

    try {
      await session.generateReply().waitForPlayout();
      await vi.waitFor(() => expect(activity.isInterruptionByAudioActivityEnabled).toBe(true));
    } finally {
      await session.close();
    }
  });

  it('answers a tool call cut off by an interrupt, outside the chat history', async () => {
    const toolStarted = new Future<void>();
    const releaseTool = new Future<void>();
    const model = new FakeRealtimeModel();
    model.activeSession.emitAudio = true;
    const session = new AgentSession({
      llm: model,
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const agent = new Agent({
      instructions: 'test',
      tools: {
        lookup_order: tool({
          description: 'x',
          execute: async () => {
            toolStarted.resolve();
            await releaseTool.await;
            return 'ships tomorrow';
          },
        }),
      },
    });
    session.output.audio = new InterruptibleAudioOutput();

    await session.start({ agent });
    try {
      const speech = session.generateReply();
      await toolStarted.await;
      session.interrupt();
      await speech.waitForPlayout();
      await vi.waitFor(() => expect(model.activeSession.abandoned).toHaveLength(1));
      expect(model.activeSession.abandoned[0]).toMatchObject({
        callId: TOOL_CALL_ID,
        isError: true,
      });
      expect(agent.chatCtx.items.some((item) => item.type === 'function_call_output')).toBe(false);
    } finally {
      releaseTool.resolve();
      await session.close();
    }
  });

  it('answers the tool calls of a generation interrupted before it started', async () => {
    const model = new FakeRealtimeModel();
    const realtime = model.activeSession;
    realtime.emitAudio = true;
    realtime.includeTool = false;
    const session = new AgentSession({
      llm: model,
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const execute = vi.fn(async () => 'ships tomorrow');
    const agent = new Agent({
      instructions: 'test',
      tools: { lookup_order: tool({ description: 'x', execute }) },
    });
    const audio = new InterruptibleAudioOutput();
    const playing = new Promise((resolve) =>
      audio.once(AudioOutput.EVENT_PLAYBACK_STARTED, resolve),
    );
    session.output.audio = audio;
    const call = (callId: string) =>
      FunctionCall.create({ callId, name: 'lookup_order', args: '{}' });

    await session.start({ agent });
    try {
      const speech = session.generateReply();
      await playing;
      realtime.emit('generation_created', {
        messageStream: stream(),
        functionStream: stream(call('queued')),
        userInitiated: false,
        responseId: 'queued',
      } satisfies GenerationCreatedEvent);
      session.interrupt();
      await speech.waitForPlayout();
      await vi.waitFor(() =>
        expect(realtime.abandoned.map((output) => output.callId)).toEqual(['queued']),
      );
      expect(execute).not.toHaveBeenCalled();
    } finally {
      await session.close();
    }
  });

  it('answers a tool call aborted by a forced interrupt after its speech ended', async () => {
    const toolStarted = new Future<void>();
    const model = new FakeRealtimeModel();
    const session = new AgentSession({
      llm: model,
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const agent = new Agent({
      instructions: 'test',
      tools: {
        lookup_order: tool({
          description: 'x',
          execute: async (_, { abortSignal }) => {
            toolStarted.resolve();
            await new Promise((_resolve, reject) =>
              abortSignal!.addEventListener('abort', () => reject(new Error('aborted'))),
            );
          },
        }),
      },
    });

    await session.start({ agent });
    try {
      const speech = session.generateReply();
      await toolStarted.await;
      await vi.waitFor(() => expect(session.currentSpeech).toBeUndefined());
      session.interrupt({ force: true });
      await speech.waitForPlayout();
      await vi.waitFor(() => expect(model.activeSession.abandoned).toHaveLength(1));
      expect(model.activeSession.abandoned[0]!.callId).toBe(TOOL_CALL_ID);
    } finally {
      await session.close();
    }
  });

  it("doesn't leak an interrupted reply's tool choice into the next reply", async () => {
    const model = new FakeRealtimeModel();
    const realtime = model.activeSession;
    realtime.emitAudio = true;
    realtime.includeTool = false;
    const updateOptions = vi.spyOn(realtime, 'updateOptions');
    const session = new AgentSession({
      llm: model,
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const audio = new InterruptibleAudioOutput();
    const playing = new Promise((resolve) =>
      audio.once(AudioOutput.EVENT_PLAYBACK_STARTED, resolve),
    );
    session.output.audio = audio;
    await session.start({ agent: new Agent({ instructions: 'test' }) });
    try {
      session.generateReply({ toolChoice: 'none' });
      await playing;
      // the interrupted reply is still cleaning up when the next one starts
      const release = new Future<void>();
      const activity = (session as unknown as { activity: Record<string, unknown> }).activity;
      vi.spyOn(
        activity as { cancelToolExecutions(): Promise<void> },
        'cancelToolExecutions',
      ).mockImplementationOnce(() => release.await);
      session.interrupt({ force: true });
      session.generateReply({ instructions: 'next' });
      await vi.waitFor(() => expect(realtime.generatedToolChoices).toHaveLength(2));
      expect(realtime.generatedToolChoices).toEqual(['none', null]);

      const updates = updateOptions.mock.calls.length;
      release.resolve();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(updateOptions.mock.calls).toHaveLength(updates);
    } finally {
      vi.restoreAllMocks();
      await session.close();
    }
  });

  it('answers a call the model made although tools were turned off', async () => {
    const model = new FakeRealtimeModel();
    const realtime = model.activeSession;
    const session = new AgentSession({
      llm: model,
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const execute = vi.fn(async () => 'ships tomorrow');
    const agent = new Agent({
      instructions: 'test',
      tools: { lookup_order: tool({ description: 'x', execute }) },
    });
    // a model that ignores the tool choice
    vi.spyOn(realtime, 'updateOptions').mockImplementation(() => {});
    await session.start({ agent });
    try {
      await session.generateReply({ toolChoice: 'none' }).waitForPlayout();
      await vi.waitFor(() => expect(realtime.abandoned).toHaveLength(1));
      expect(realtime.abandoned[0]!.output).toContain('tools are turned off');
      expect(execute).not.toHaveBeenCalled();
    } finally {
      await session.close();
    }
  });

  it('answers the calls of a generation skipped while scheduling is paused', async () => {
    const model = new FakeRealtimeModel();
    const realtime = model.activeSession;
    const session = new AgentSession({
      llm: model,
      vad: null,
      turnHandling: { turnDetection: null },
    });
    await session.start({ agent: new Agent({ instructions: 'test' }) });
    try {
      const activity = (session as unknown as { activity: object }).activity;
      vi.spyOn(
        activity as { schedulingPaused: boolean },
        'schedulingPaused',
        'get',
      ).mockReturnValue(true);
      realtime.emit('generation_created', {
        messageStream: stream(),
        functionStream: stream(
          FunctionCall.create({ callId: 'skipped', name: 'lookup_order', args: '{}' }),
        ),
        userInitiated: false,
        responseId: 'skipped',
      } satisfies GenerationCreatedEvent);
      await vi.waitFor(() => expect(realtime.abandoned[0]?.callId).toBe('skipped'));
    } finally {
      vi.restoreAllMocks();
      await session.close();
    }
  });

  it('ends active speech before waiting for a tool', async () => {
    const toolStarted = new Future<void>();
    const releaseTool = new Future<void>();
    const toolFinished = new Future<void>();

    const session = new AgentSession({
      llm: new FakeRealtimeModel(),
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const agent = new Agent({
      instructions: 'test',
      tools: {
        lookup_order: tool({
          description: 'x',
          execute: async () => {
            toolStarted.resolve();
            await releaseTool.await;
            toolFinished.resolve();
            return 'ships tomorrow';
          },
        }),
      },
    });

    await session.start({ agent });
    const speech = session.generateReply();
    await toolStarted.await;
    try {
      await vi.waitFor(() => expect(session.agentState).toBe('thinking'));
    } finally {
      releaseTool.resolve();
      await toolFinished.await;
      await speech.waitForPlayout();
      await session.close();
    }
  });

  it('ignores delayed cleanup while a newer reply waits for a tool', async () => {
    vi.useFakeTimers();
    const output = new DelayedCleanupAudioOutput();
    const toolStarted = new Future<void>();
    const releaseTool = new Future<void>();
    const session = new AgentSession({
      llm: new FakeRealtimeModel(),
      vad: null,
      userAwayTimeout: 15,
      turnHandling: { turnDetection: null },
    });
    session.output.audio = output;
    const agent = new Agent({
      instructions: 'test',
      tools: {
        lookup_order: tool({
          description: 'x',
          execute: async () => {
            toolStarted.resolve();
            await releaseTool.await;
            return 'ships tomorrow';
          },
        }),
      },
    });

    let currentSpeech: ReturnType<AgentSession['generateReply']> | undefined;
    await session.start({ agent });
    try {
      const staleSpeech = session.say('stale speech', {
        audio: stream(frame()),
        addToChatCtx: false,
      });
      const staleTask = staleSpeech._tasks[0]!;
      await output.initialWaitEntered.await;
      expect(session.agentState).toBe('speaking');

      session.interrupt();
      await output.cleanupWaitEntered.await;
      currentSpeech = session.generateReply();

      await vi.advanceTimersByTimeAsync(5000);
      await toolStarted.await;
      await vi.waitFor(() => {
        expect(session.agentState).toBe('thinking');
        expect(session._activity?.currentSpeech).toBeUndefined();
      });

      output.releaseCleanup();
      await staleTask.result.catch(() => undefined);

      expect(session.agentState).toBe('thinking');
      await vi.advanceTimersByTimeAsync(15_001);
      expect(session.userState).toBe('listening');
    } finally {
      releaseTool.resolve();
      output.releaseAll();
      await currentSpeech?.waitForPlayout();
      const closeTask = session.close();
      await vi.runAllTimersAsync();
      await closeTask;
      vi.useRealTimers();
    }
  });

  // Regression: the realtime path pushed tool outputs only into the copy sent to
  // the provider and into `session.history`, never into `agent._chatCtx`. That left
  // the agent context with a `function_call` and no matching output, so history
  // summarization (which distills tool results) and handoff merges saw a dangling
  // call. Python commits both (agent_activity.py `_upsert_item`).
  it('commits tool outputs to the agent chat context', async () => {
    const session = new AgentSession({
      llm: new FakeRealtimeModel(),
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const agent = new Agent({
      instructions: 'test',
      tools: { lookup_order: tool({ description: 'x', execute: async () => 'ships tomorrow' }) },
    });

    await session.start({ agent });
    try {
      await session.generateReply().waitForPlayout();
      // The tool runs as a background speech, so the output lands after playout.
      await vi.waitFor(() =>
        expect(agent.chatCtx.items.some((i) => i.type === 'function_call_output')).toBe(true),
      );
    } finally {
      await session.close();
    }

    const items = agent.chatCtx.items;
    const call = items.find((i) => i.type === 'function_call');
    const output = items.find((i) => i.type === 'function_call_output');

    expect(call?.callId).toBe(TOOL_CALL_ID);
    expect(output?.callId).toBe(TOOL_CALL_ID);
    expect(output?.output).toBe(JSON.stringify('ships tomorrow'));
    // The output must follow its call so summarization renders them in order.
    expect(items.indexOf(output!)).toBeGreaterThan(items.indexOf(call!));
  });

  it.each([false, true])(
    'carries cancelToolReply to the realtime session output (wrapped: %s)',
    async (wrapped) => {
      const model = new FakeRealtimeModel();
      const session = new AgentSession({
        llm: model,
        vad: null,
        turnHandling: { turnDetection: null },
      });
      const agent = new Agent({
        instructions: 'test',
        tools: {
          lookup_order: tool({
            description: 'x',
            execute: async () => (wrapped ? new ToolResult('ok', { replyRequired: true }) : 'ok'),
          }),
        },
      });
      session.on(AgentSessionEventTypes.FunctionToolsExecuted, (event) => event.cancelToolReply());

      await session.start({ agent });
      try {
        await session.generateReply().waitForPlayout();
        await vi.waitFor(() =>
          expect(
            model.activeSession.chatCtx.items.some(
              (item) => item.type === 'function_call_output' && !item.replyRequired,
            ),
          ).toBe(true),
        );
      } finally {
        await session.close();
      }
    },
  );

  describe.each([false, true])('with an interrupted turn: %s', (interrupt) => {
    it.each([true, false])(
      'syncs a ToolResult replyRequired (%s) to the realtime session',
      async (replyRequired) => {
        const model = new FakeRealtimeModel();
        model.activeSession.emitAudio = interrupt;
        model.activeSession.toolName = 'send_dtmf';
        const session = new AgentSession({
          llm: model,
          vad: null,
          turnHandling: { turnDetection: null },
        });
        if (interrupt) session.output.audio = new InterruptibleAudioOutput();
        const toolFinished = new Future<void>();
        const agent = new Agent({
          instructions: 'test',
          tools: {
            send_dtmf: tool({
              description: 'Send DTMF events.',
              execute: async () => {
                toolFinished.resolve();
                return new ToolResult('Successfully sent DTMF events: 1', { replyRequired });
              },
            }),
          },
        });

        await session.start({ agent });
        try {
          const speech = session.generateReply();
          if (interrupt) {
            await toolFinished.await;
            await new Promise<void>((resolve) => setImmediate(resolve));
            session.interrupt();
          }
          await speech.waitForPlayout();
          await vi.waitFor(() =>
            expect(
              model.activeSession.chatCtx.items.some(
                (item) => item.type === 'function_call_output',
              ),
            ).toBe(true),
          );
        } finally {
          await session.close();
        }

        for (const [label, items] of [
          ['agent chat context', agent.chatCtx.items],
          ['session history', session.history.items],
          ['realtime session', model.activeSession.chatCtx.items],
        ] as const) {
          const outputs = items.filter((item) => item.type === 'function_call_output');
          expect(outputs, label).toHaveLength(1);
          expect(outputs[0], label).toMatchObject({
            callId: TOOL_CALL_ID,
            output: JSON.stringify('Successfully sent DTMF events: 1'),
            isError: false,
            replyRequired: replyRequired && !interrupt,
          });
        }
        expect(model.activeSession.generatedToolChoices).toHaveLength(1);
      },
    );
  });

  it('preserves and syncs a completed tool output when a realtime turn is interrupted', async () => {
    const model = new FakeRealtimeModel();
    model.activeSession.emitAudio = true;
    const session = new AgentSession({
      llm: model,
      vad: null,
      turnHandling: { turnDetection: null },
    });
    session.output.audio = new InterruptibleAudioOutput();
    let toolExecuted!: () => void;
    const toolFinished = new Promise<void>((resolve) => (toolExecuted = resolve));
    const events: FunctionToolsExecutedEvent[] = [];
    session.on(AgentSessionEventTypes.FunctionToolsExecuted, (event) => events.push(event));
    const agent = new Agent({
      instructions: 'test',
      tools: {
        lookup_order: tool({
          description: 'x',
          execute: async () => {
            toolExecuted();
            return 'ships tomorrow';
          },
        }),
      },
    });

    await session.start({ agent });
    try {
      const speech = session.generateReply();
      await toolFinished;
      await new Promise<void>((resolve) => setImmediate(resolve));
      session.interrupt();
      await speech.waitForPlayout();
    } finally {
      await session.close();
    }

    expect(events).toHaveLength(1);
    expect(events[0]!.functionCallOutputs[0]).toMatchObject({
      callId: TOOL_CALL_ID,
      output: JSON.stringify('ships tomorrow'),
      replyRequired: false,
    });
    const synced = model.activeSession.chatCtx.items.filter(
      (item) => item.type === 'function_call_output',
    );
    expect(synced).toHaveLength(1);
    expect(synced[0]).toMatchObject({ callId: TOOL_CALL_ID, replyRequired: false });
  });

  it('answers an interrupted realtime handoff as a silent error', async () => {
    const model = new FakeRealtimeModel();
    model.activeSession.emitAudio = true;
    model.activeSession.toolName = 'transfer_to_billing';
    const session = new AgentSession({
      llm: model,
      vad: null,
      turnHandling: { turnDetection: null },
    });
    session.output.audio = new InterruptibleAudioOutput();
    const toolFinished = new Future<void>();
    const agent = new Agent({
      instructions: 'test',
      tools: {
        transfer_to_billing: tool({
          description: 'Transfer the user to billing.',
          execute: async () => {
            toolFinished.resolve();
            return handoff({ agent: new Agent({ instructions: 'You are the billing agent.' }) });
          },
        }),
      },
    });

    await session.start({ agent });
    try {
      const speech = session.generateReply();
      await toolFinished.await;
      await new Promise<void>((resolve) => setImmediate(resolve));
      session.interrupt();
      await speech.waitForPlayout();
      expect(session.currentAgent, 'the handoff must not be applied').toBe(agent);
    } finally {
      await session.close();
    }

    // The realtime session holds the call open until it is answered, and an empty success
    // would claim a transfer that never happened.
    for (const [label, items] of [
      ['agent chat context', agent.chatCtx.items],
      ['session history', session.history.items],
      ['realtime session', model.activeSession.chatCtx.items],
    ] as const) {
      const outputs = items.filter((item) => item.type === 'function_call_output');
      expect(outputs, label).toHaveLength(1);
      expect(outputs[0], label).toMatchObject({
        callId: TOOL_CALL_ID,
        isError: true,
        replyRequired: false,
      });
    }
  });
});

describe('Realtime session creation', () => {
  it('passes the agent configuration to the new session', async () => {
    const model = new FakeRealtimeModel();
    const created: Array<RealtimeSessionOptions | undefined> = [];
    model.session = (options?: RealtimeSessionOptions) => {
      created.push(options);
      return model.activeSession;
    };
    const session = new AgentSession({
      llm: model,
      vad: null,
      turnHandling: { turnDetection: null },
    });
    const chatCtx = ChatContext.empty();
    chatCtx.addMessage({ role: 'user', content: 'earlier question' });
    const agent = new Agent({
      instructions: 'test instructions',
      chatCtx,
      tools: { lookup_order: tool({ description: 'x', execute: async () => 'ships tomorrow' }) },
    });

    await session.start({ agent });
    try {
      expect(created).toHaveLength(1);
      const options = created[0]!;
      expect(options.instructions).toBe('test instructions');
      expect(Object.keys(options.tools!.functionTools)).toEqual(['lookup_order']);
      // the same context _updateSession receives: the history without the instructions message
      const itemIds = options.chatCtx!.items.map((item) => item.id);
      expect(itemIds).toContain(chatCtx.items[0]!.id);
      expect(itemIds).not.toContain(INSTRUCTIONS_MESSAGE_ID);
      expect(options.turnDetectionDisabled).toBe(true);
    } finally {
      await session.close();
    }
  });
});
