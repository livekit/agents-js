// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { AudioFrame } from '@livekit/rtc-node';
import { ReadableStream } from 'node:stream/web';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import { type JobContext, runWithJobContextAsync } from '../job.js';
import { ChatContext, type ChatMessage, type FunctionCall } from '../llm/chat_context.js';
import {
  type GenerationCreatedEvent,
  type MessageGeneration,
  type RealtimeCapabilities,
  RealtimeModel,
  RealtimeSession,
} from '../llm/realtime.js';
import { type ToolChoice, ToolContext } from '../llm/tool_context.js';
import { initializeLogger, log } from '../log.js';
import type { RealtimeModelMetrics } from '../metrics/base.js';
import { FakeSTT } from '../stt/testing/fake_stt.js';
import { Agent } from './agent.js';
import { AgentSession } from './agent_session.js';
import { AgentSessionEventTypes, type ConversationItemAddedEvent } from './events.js';

initializeLogger({ pretty: false, level: 'silent' });

function emptyStream<T>(): ReadableStream<T> {
  return new ReadableStream<T>({
    start(controller) {
      controller.close();
    },
  });
}

function oneItemStream<T>(item: T): ReadableStream<T> {
  return new ReadableStream<T>({
    start(controller) {
      controller.enqueue(item);
      controller.close();
    },
  });
}

class FakeRealtimeSession extends RealtimeSession {
  closingMetrics?: RealtimeModelMetrics;
  private _chatCtx = ChatContext.empty();
  private _tools = ToolContext.empty();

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

  updateOptions(_options: { toolChoice?: ToolChoice | null }): void {}

  pushAudio(_frame: AudioFrame): void {}

  private replies = 0;

  generation(userInitiated: boolean): GenerationCreatedEvent {
    const message: MessageGeneration = {
      messageId: `message-${++this.replies}`,
      textStream: oneItemStream('Hello'),
      audioStream: emptyStream(),
      modalities: Promise.resolve(['text']),
    };

    return {
      messageStream: oneItemStream(message),
      functionStream: emptyStream<FunctionCall>(),
      userInitiated,
      responseId: 'provider-response-id',
    };
  }

  async generateReply(): Promise<GenerationCreatedEvent> {
    return this.generation(true);
  }

  async commitAudio(): Promise<void> {}

  async clearAudio(): Promise<void> {}

  async interrupt(): Promise<void> {}

  async truncate(): Promise<void> {}

  async close(): Promise<void> {
    if (this.closingMetrics) this.emit('metrics_collected', this.closingMetrics);
    await super.close();
  }
}

class FakeRealtimeModel extends RealtimeModel {
  readonly activeSession: FakeRealtimeSession;

  constructor(turnDetection = false, supportsOverlappingSpeech = false) {
    const capabilities: RealtimeCapabilities = {
      messageTruncation: false,
      turnDetection,
      supportsOverlappingSpeech,
      userTranscription: false,
      autoToolReplyGeneration: false,
      audioOutput: false,
      manualFunctionCalls: false,
      midSessionChatCtxUpdate: true,
      midSessionInstructionsUpdate: true,
      midSessionToolsUpdate: true,
      perResponseToolChoice: false,
    };
    super(capabilities);
    this.activeSession = new FakeRealtimeSession(this);
  }

  get model(): string {
    return 'fake-realtime';
  }

  session(): RealtimeSession {
    return this.activeSession;
  }

  async close(): Promise<void> {}
}

const REALTIME_REDACTION_WARNING =
  'RealtimeModel user turns lack complete speech timestamps, so audio redaction may be inaccurate; disable audio recording to prevent redaction leak';

function fakeJobContext(enableRedaction: boolean): JobContext {
  return {
    job: { enableRecording: true, enableRedaction },
    _redactionEnabled: enableRedaction,
    simulationContext: () => undefined,
    _initRecording: vi.fn(async () => {}),
    _primaryAgentSession: undefined,
    sessionDirectory: undefined,
  } as unknown as JobContext;
}

async function runRealtimeSession({
  projectRedaction,
  sessionRedaction,
  stt,
  serverTurnDetection = true,
}: {
  projectRedaction: boolean;
  sessionRedaction: boolean;
  stt?: FakeSTT;
  serverTurnDetection?: boolean;
}): Promise<void> {
  const session = new AgentSession({
    llm: new FakeRealtimeModel(serverTurnDetection),
    stt,
    vad: null,
    turnHandling: { turnDetection: null },
  });

  await runWithJobContextAsync(fakeJobContext(projectRedaction), async () => {
    await session.start({
      agent: new Agent({ instructions: 'test' }),
      record: sessionRedaction ? { redaction: true } : true,
    });
    await session.close();
  });
}

describe('Realtime message metrics', () => {
  it('collects usage reported while the provider session closes', async () => {
    const model = new FakeRealtimeModel();
    const session = new AgentSession({
      llm: model,
      vad: null,
      turnHandling: { turnDetection: null },
    });
    await session.start({ agent: new Agent({ instructions: 'test' }) });
    model.activeSession.closingMetrics = {
      type: 'realtime_model_metrics',
      label: 'fake',
      requestId: 'sess_1',
      timestamp: Date.now(),
      durationMs: 0,
      ttftMs: -1,
      cancelled: false,
      tokensPerSecond: 0,
      sessionDurationMs: 12_500,
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
      inputTokenDetails: { audioTokens: 90, textTokens: 10, imageTokens: 0, cachedTokens: 0 },
      outputTokenDetails: { audioTokens: 40, textTokens: 10, imageTokens: 0 },
      metadata: { modelName: 'fake-live', modelProvider: 'fake.provider' },
    };
    await session.close();
    expect(session.usage.modelUsage).toContainEqual(
      expect.objectContaining({
        provider: 'fake.provider',
        inputTokens: 100,
        inputAudioTokens: 90,
        outputTokens: 50,
        outputAudioTokens: 40,
        sessionDurationMs: 12_500,
      }),
    );
    expect(model.activeSession.listenerCount('metrics_collected')).toBe(0);
  });

  it('makes realtime response IDs available on assistant messages', async () => {
    const llm = new FakeRealtimeModel();
    const session = new AgentSession({ llm, vad: null, turnHandling: { turnDetection: null } });
    const conversationEvents: ConversationItemAddedEvent[] = [];

    session.on(AgentSessionEventTypes.ConversationItemAdded, (ev) => {
      conversationEvents.push(ev);
    });

    await session.start({ agent: new Agent({ instructions: 'test' }) });
    try {
      await session.generateReply().waitForPlayout();
    } finally {
      await session.close();
    }

    const assistantMessages = conversationEvents
      .map((event) => event.item)
      .filter((item) => item.type === 'message' && item.role === 'assistant');

    expect(assistantMessages).toHaveLength(1);
    expect(assistantMessages[0]?.metrics.providerRequestIds).toEqual(['provider-response-id']);
  });
});

describe('Realtime end-to-end latency', () => {
  async function assistantReplies(
    turns: (llm: FakeRealtimeModel, session: AgentSession, said: () => number) => Promise<void>,
    supportsOverlappingSpeech = false,
  ): Promise<ChatMessage[]> {
    const llm = new FakeRealtimeModel(true, supportsOverlappingSpeech);
    const session = new AgentSession({ llm, vad: null });
    const replies: ChatMessage[] = [];
    session.on(AgentSessionEventTypes.ConversationItemAdded, (ev) => {
      if (ev.item.type === 'message' && ev.item.role === 'assistant') replies.push(ev.item);
    });

    await session.start({ agent: new Agent({ instructions: 'test' }) });
    try {
      await turns(llm, session, () => replies.length);
    } finally {
      await session.close();
    }
    return replies;
  }

  function userSpeaks(llm: FakeRealtimeModel): void {
    llm.activeSession.emit('input_speech_started', {});
    llm.activeSession.emit('input_speech_stopped', { userTranscriptionEnabled: false });
  }

  // a reply the server starts on its own end of turn, as OpenAI's server VAD does
  async function serverReplies(llm: FakeRealtimeModel, said: () => number): Promise<void> {
    const before = said();
    llm.activeSession.emit('generation_created', llm.activeSession.generation(false));
    const deadline = Date.now() + 5000;
    while (said() === before) {
      if (Date.now() > deadline) throw new Error("timed out waiting for the server's reply");
      await delay(5);
    }
  }

  it("measures a reply from the server's end of speech", async () => {
    const replies = await assistantReplies(async (llm, _session, said) => {
      userSpeaks(llm);
      await delay(40);
      await serverReplies(llm, said);
    });

    expect(replies).toHaveLength(1);
    // a timer may fire a millisecond early
    expect(replies[0]?.metrics.e2eLatency).toBeGreaterThanOrEqual(0.035);
  });

  it('measures a reply generated for audio input', async () => {
    const replies = await assistantReplies(async (llm, session) => {
      userSpeaks(llm);
      await session.generateReply({ inputModality: 'audio' }).waitForPlayout();
    });

    expect(replies).toHaveLength(1);
    expect(replies[0]?.metrics.e2eLatency).toBeGreaterThanOrEqual(0);
  });

  it('measures one speech once', async () => {
    const replies = await assistantReplies(async (llm, _session, said) => {
      userSpeaks(llm);
      await serverReplies(llm, said);
      await serverReplies(llm, said);
    });

    expect(replies).toHaveLength(2);
    expect(replies[0]?.metrics.e2eLatency).toBeGreaterThanOrEqual(0);
    expect(replies[1]?.metrics.e2eLatency).toBeUndefined();
  });

  it('does not measure a reply to text input, nor later for the speech before it', async () => {
    const replies = await assistantReplies(async (llm, session, said) => {
      userSpeaks(llm);
      await session.generateReply({ userInput: 'hello' }).waitForPlayout();
      await serverReplies(llm, said);
    });

    expect(replies).toHaveLength(2);
    expect(replies[0]?.metrics.e2eLatency).toBeUndefined();
    expect(replies[1]?.metrics.e2eLatency).toBeUndefined();
  });

  it("does not take a speech event sent around a reply for the user's end of speech", async () => {
    // Gemini Live sends input_speech_started when it creates a reply and input_speech_stopped
    // when the reply is done.
    const replies = await assistantReplies(async (llm, session, said) => {
      llm.activeSession.emit('input_speech_started', {});
      await serverReplies(llm, said);
      llm.activeSession.emit('input_speech_stopped', { userTranscriptionEnabled: false });
      await delay(20);
      // a reply for audio input with no speech in between: the stop above was the first reply's end
      await session.generateReply({ inputModality: 'audio' }).waitForPlayout();
    });

    expect(replies).toHaveLength(2);
    expect(replies[0]?.metrics.e2eLatency).toBeUndefined();
    expect(replies[1]?.metrics.e2eLatency).toBeUndefined();
  });

  it('measures a speech that began before the reply to an earlier one and ended after it', async () => {
    const replies = await assistantReplies(async (llm, _session, said) => {
      userSpeaks(llm);
      await delay(20);
      llm.activeSession.emit('input_speech_started', {});
      await delay(20);
      // the reply to the first speech, while the user already speaks again
      await serverReplies(llm, said);
      await delay(20);
      llm.activeSession.emit('input_speech_stopped', { userTranscriptionEnabled: false });
      await delay(40);
      await serverReplies(llm, said);
    }, true);

    expect(replies).toHaveLength(2);
    expect(replies[0]?.metrics.e2eLatency).toBeUndefined();
    expect(replies[1]?.metrics.e2eLatency).toBeGreaterThanOrEqual(0.035);
  });

  it('does not measure the next reply from a late end of a speech already answered', async () => {
    // GPT-Live sends input_speech_stopped after 800 ms of silence, when its reply may have begun.
    const replies = await assistantReplies(async (llm, _session, said) => {
      llm.activeSession.emit('input_speech_started', {});
      await delay(20);
      await serverReplies(llm, said);
      await delay(20);
      llm.activeSession.emit('input_speech_stopped', { userTranscriptionEnabled: false });
      await delay(20);
      await serverReplies(llm, said);
    }, true);

    expect(replies).toHaveLength(2);
    expect(replies[0]?.metrics.e2eLatency).toBeUndefined();
    expect(replies[1]?.metrics.e2eLatency).toBeUndefined();
  });

  it('does not measure while the user is still speaking', async () => {
    const replies = await assistantReplies(async (llm, _session, said) => {
      userSpeaks(llm);
      llm.activeSession.emit('input_speech_started', {});
      await serverReplies(llm, said);
    });

    expect(replies).toHaveLength(1);
    expect(replies[0]?.metrics.e2eLatency).toBeUndefined();
  });
});

describe('Realtime audio redaction warning', () => {
  it.each([
    { source: 'project', projectRedaction: true, sessionRedaction: false },
    { source: 'session', projectRedaction: false, sessionRedaction: true },
  ])('warns when $source redaction is enabled', async (options) => {
    const warn = vi.spyOn(log(), 'warn').mockImplementation(() => undefined);

    try {
      await runRealtimeSession(options);
      expect(warn).toHaveBeenCalledWith(REALTIME_REDACTION_WARNING);
    } finally {
      warn.mockRestore();
    }
  });

  it('warns when STT is configured', async () => {
    const warn = vi.spyOn(log(), 'warn').mockImplementation(() => undefined);

    try {
      await runRealtimeSession({
        projectRedaction: true,
        sessionRedaction: false,
        stt: new FakeSTT(),
      });
      expect(warn).toHaveBeenCalledWith(REALTIME_REDACTION_WARNING);
    } finally {
      warn.mockRestore();
    }
  });

  it('warns when server-side turn detection is disabled', async () => {
    const warn = vi.spyOn(log(), 'warn').mockImplementation(() => undefined);

    try {
      await runRealtimeSession({
        projectRedaction: true,
        sessionRedaction: false,
        serverTurnDetection: false,
      });
      expect(warn).toHaveBeenCalledWith(REALTIME_REDACTION_WARNING);
    } finally {
      warn.mockRestore();
    }
  });

  it('does not warn when redaction is disabled', async () => {
    const warn = vi.spyOn(log(), 'warn').mockImplementation(() => undefined);

    try {
      await runRealtimeSession({
        projectRedaction: false,
        sessionRedaction: false,
      });
      expect(warn).not.toHaveBeenCalledWith(REALTIME_REDACTION_WARNING);
    } finally {
      warn.mockRestore();
    }
  });
});
