// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { Mutex } from '@livekit/mutex';
import { AudioFrame } from '@livekit/rtc-node';
import { ReadableStream } from 'node:stream/web';
import { describe, expect, it, vi } from 'vitest';
import { ChatContext, FunctionCall } from '../llm/chat_context.js';
import {
  type GenerationCreatedEvent,
  type MessageGeneration,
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
import type { SpeechHandle } from './speech_handle.js';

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

  get chatCtx(): ChatContext {
    return this._chatCtx;
  }
  get tools(): ToolContext {
    return this._tools;
  }
  async updateInstructions(_instructions: string): Promise<void> {}
  /** While set, the provider acknowledges no chat context update until it resolves. */
  ackGate?: Future<void>;
  readonly sentChatCtxs: ChatContext[] = [];
  private updateLock = new Mutex();
  // like OpenAI: one update at a time, and an acknowledged update leaves the provider with
  // exactly the context it was given, so it deletes what that context lacks
  async updateChatCtx(chatCtx: ChatContext): Promise<void> {
    const unlock = await this.updateLock.lock();
    try {
      this.sentChatCtxs.push(chatCtx.copy());
      await this.ackGate?.await;
      this._chatCtx = chatCtx.copy();
    } finally {
      unlock();
    }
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

  // #3077: Gemini opens a generation of its own while a tool runs, which interrupts the tool's
  // speech, and that generation stays silent until it receives the tool result.
  describe.each([true, false])('with autoToolReplyGeneration: %s', (autoToolReplyGeneration) => {
    it.each([false, true])(
      'sends the result of a tool whose speech is interrupted (during the wait: %s)',
      async (interruptDuringWait) => {
        const model = new FakeRealtimeModel(autoToolReplyGeneration);
        const rtSession = model.activeSession;
        const session = new AgentSession({
          llm: model,
          vad: null,
          turnHandling: { turnDetection: null },
        });
        const toolStarted = new Future<void>();
        const releaseTool = new Future<void>();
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
        const created: SpeechHandle[] = [];
        session.on(AgentSessionEventTypes.SpeechCreated, (ev) => created.push(ev.speechHandle));
        const toolsExecuted = new Future<void>();
        session.on(AgentSessionEventTypes.FunctionToolsExecuted, () => toolsExecuted.resolve());
        const closeStreams: (() => void)[] = [];
        const openStream = <T>(...items: T[]) =>
          new ReadableStream<T>({
            start(controller) {
              for (const item of items) controller.enqueue(item);
              closeStreams.push(() => controller.close());
            },
          });
        const syncedOutputs = () =>
          rtSession.chatCtx.items.filter((item) => item.type === 'function_call_output');

        await session.start({ agent });
        const activity = session._activity as unknown as {
          _backgroundSpeeches: Set<SpeechHandle>;
          autoToolReplyTurn: { held?: { from: SpeechHandle } };
        };
        try {
          const handle = session.generateReply();
          await toolStarted.await;
          await vi.waitFor(() => expect(activity._backgroundSpeeches.has(handle)).toBe(true));

          if (!interruptDuringWait) rtSession.emit('input_speech_started', {});
          rtSession.emit('generation_created', {
            messageStream: openStream<MessageGeneration>({
              messageId: 'pending-message',
              textStream: openStream<string>(),
              audioStream: openStream<AudioFrame>(),
              modalities: Promise.resolve(['text']),
            }),
            functionStream: openStream<FunctionCall>(),
            userInitiated: false,
          } satisfies GenerationCreatedEvent);
          const pendingSpeech = created[1]!;
          expect(handle.interrupted).toBe(!interruptDuringWait);
          const interruptCalls = vi.spyOn(rtSession, 'interrupt');

          releaseTool.resolve();
          if (interruptDuringWait) {
            await toolsExecuted.await;
            handle.interrupt();
          }

          await vi.waitFor(() => expect(syncedOutputs()).toHaveLength(1));
          expect(syncedOutputs()[0]).toMatchObject({
            callId: TOOL_CALL_ID,
            output: JSON.stringify('ships tomorrow'),
          });
          // the result did not wait for the speech that is waiting for it
          expect(pendingSpeech.done()).toBe(false);
          await handle.waitForPlayout();
          // the interrupted speech asks for no reply, so the pending generation is left alone
          expect(interruptCalls).not.toHaveBeenCalled();
          expect(rtSession.generatedToolChoices).toHaveLength(1);
          // a model that replies to tool output itself still does: its reply continues this turn
          expect(activity.autoToolReplyTurn.held?.from).toBe(
            autoToolReplyGeneration ? handle : undefined,
          );
        } finally {
          releaseTool.resolve();
          for (const close of closeStreams) close();
          await session.close();
        }
      },
    );
  });

  // A realtime update carries the whole context, so one built while another waits for its
  // acknowledgement would delete that one's item (livekit/agents#7905).
  it.each(['typed text', 'tool output'] as const)(
    'keeps the %s that waits for its acknowledgement',
    async (heldFirst) => {
      const model = new FakeRealtimeModel(false);
      const rtSession = model.activeSession;
      const session = new AgentSession({
        llm: model,
        vad: null,
        turnHandling: { turnDetection: null },
      });
      const toolStarted = new Future<void>();
      const releaseTool = new Future<void>();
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
      const text = 'Ship it to my office instead';
      const hasText = (ctx: ChatContext) =>
        ctx.items.some((item) => item.type === 'message' && item.textContent === text);
      const hasOutput = (ctx: ChatContext) =>
        ctx.items.some((item) => item.type === 'function_call_output');
      // the default room text input callback
      const typeText = () => {
        session.interrupt();
        return session.generateReply({ userInput: text });
      };

      await session.start({ agent });
      const activity = session._activity as unknown as { _backgroundSpeeches: Set<SpeechHandle> };
      const ackGate = new Future<void>();
      try {
        const handle = session.generateReply();
        await toolStarted.await;
        await vi.waitFor(() => expect(activity._backgroundSpeeches.has(handle)).toBe(true));
        rtSession.includeTool = false;
        rtSession.ackGate = ackGate;

        let reply: SpeechHandle;
        if (heldFirst === 'typed text') {
          reply = typeText();
          await vi.waitFor(() => expect(rtSession.sentChatCtxs.some(hasText)).toBe(true));
          releaseTool.resolve();
        } else {
          releaseTool.resolve();
          await vi.waitFor(() => expect(rtSession.sentChatCtxs.some(hasOutput)).toBe(true));
          reply = typeText();
        }
        // time for the other update to be built before the first one is acknowledged
        await new Promise((resolve) => setTimeout(resolve, 50));
        ackGate.resolve();
        await reply.waitForPlayout();
        await handle.waitForPlayout();

        expect(hasText(rtSession.chatCtx)).toBe(true);
        expect(hasOutput(rtSession.chatCtx)).toBe(true);
      } finally {
        releaseTool.resolve();
        ackGate.resolve();
        await session.close();
      }
    },
  );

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
