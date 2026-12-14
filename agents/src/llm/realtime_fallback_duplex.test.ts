// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0

/** `RealtimeModelFallbackAdapter` with full-duplex models (GPT-Live) and slow-closing children. */
import type { AudioFrame } from '@livekit/rtc-node';
import { ReadableStream, type ReadableStreamDefaultController } from 'node:stream/web';
import { describe, expect, it } from 'vitest';
import { initializeLogger } from '../log.js';
import { Future } from '../utils.js';
import { Agent } from '../voice/agent.js';
import { AgentSession } from '../voice/agent_session.js';
import { ChatContext, type ChatItem } from './chat_context.js';
import { type DuplexAudioFrame, DuplexModel, DuplexSession } from './duplex.js';
import { DuplexRealtimeAdapter } from './duplex_adapter.js';
import {
  type GenerationCreatedEvent,
  type RealtimeCapabilities,
  RealtimeModel,
  type RealtimeModelError,
  RealtimeSession,
} from './realtime.js';
import {
  RealtimeFallbackSession,
  RealtimeModelFallbackAdapter,
} from './realtime_fallback_adapter.js';
import { type ToolChoice, ToolContext } from './tool_context.js';

initializeLogger({ pretty: false, level: 'silent' });

const FATAL: RealtimeModelError = {
  type: 'realtime_model_error',
  timestamp: 0,
  label: 'fake',
  error: new Error('boom'),
  recoverable: false,
};

// ---- fake turn-based model whose close can be held open

class SlowCloseSession extends RealtimeSession {
  closeStarted = false;
  readonly releaseClose = new Future<void>();
  private _chatCtx = ChatContext.empty();
  get chatCtx() {
    return this._chatCtx;
  }
  get tools() {
    return ToolContext.empty();
  }
  async updateInstructions(_instructions: string) {}
  async updateChatCtx(chatCtx: ChatContext) {
    this._chatCtx = chatCtx.copy();
  }
  async updateTools(_tools: ToolContext) {}
  updateOptions(_options: { toolChoice?: ToolChoice | null }) {}
  pushAudio(_frame: AudioFrame) {}
  generateReply(): Promise<GenerationCreatedEvent> {
    return new Promise(() => {});
  }
  async commitAudio() {}
  async clearAudio() {}
  async interrupt() {}
  async truncate() {}
  override async close() {
    this.closeStarted = true;
    // like GPT-Live waiting up to 5 s for the provider to acknowledge session.close
    await this.releaseClose.await;
    await super.close();
  }
}

class SlowCloseModel extends RealtimeModel {
  sessions: SlowCloseSession[] = [];
  constructor() {
    super({
      messageTruncation: true,
      turnDetection: true,
      userTranscription: true,
      autoToolReplyGeneration: false,
      audioOutput: true,
      manualFunctionCalls: false,
      midSessionChatCtxUpdate: true,
    } satisfies RealtimeCapabilities);
  }
  get model() {
    return 'slow-close';
  }
  session(): SlowCloseSession {
    const s = new SlowCloseSession(this);
    this.sessions.push(s);
    return s;
  }
  async close() {}
}

// ---- fake duplex model (same shape as duplex_adapter.test.ts)

class FakeDuplexSession extends DuplexSession {
  private readonly connectionTask = this._configured.wait().then(() => undefined);
  controller!: ReadableStreamDefaultController<DuplexAudioFrame>;
  readonly audioStream = new ReadableStream<DuplexAudioFrame>({
    start: (controller) => {
      this.controller = controller;
    },
  });
  tools = ToolContext.empty();
  appended: ChatItem[] = [];
  closed = false;
  async _updateInstructions(_instructions: string): Promise<void> {}
  async _appendItems(items: ChatItem[]): Promise<void> {
    this.appended.push(...items);
  }
  async _updateTools(tools: ToolContext): Promise<void> {
    this.tools = tools;
  }
  _updateOptions(_options: { toolChoice?: ToolChoice | null }): void {}
  pushAudio(_frame: AudioFrame): void {}
  protected async closeConnection(): Promise<void> {
    await this.connectionTask;
    if (!this.closed) this.controller.close();
    this.closed = true;
  }
  fail() {
    this.emit('error', { ...FATAL, label: 'fake-duplex' });
  }
}

class FakeDuplexModel extends DuplexModel {
  sessions: FakeDuplexSession[] = [];
  constructor() {
    super({
      userTranscription: true,
      autoToolReplyGeneration: true,
      midSessionChatCtxUpdate: true,
    });
  }
  get model() {
    return 'fake-duplex';
  }
  get provider() {
    return 'fake';
  }
  session(): FakeDuplexSession {
    const s = new FakeDuplexSession(this);
    this.sessions.push(s);
    return s;
  }
  async close(): Promise<void> {}
}

describe('RealtimeModelFallbackAdapter with full-duplex models', () => {
  it('takes DuplexModels directly and wraps them', () => {
    const adapter = new RealtimeModelFallbackAdapter({
      models: [new FakeDuplexModel(), new FakeDuplexModel()],
    });
    expect(adapter.models.every((m) => m instanceof DuplexRealtimeAdapter)).toBe(true);
    expect(adapter.capabilities.supportsOverlappingSpeech).toBe(true);
  });

  it('still rejects mixing a full-duplex and a turn-based model', () => {
    expect(
      () =>
        new RealtimeModelFallbackAdapter({
          models: [new FakeDuplexModel(), new SlowCloseModel()],
        }),
    ).toThrow(/supportsOverlappingSpeech/);
  });

  it('keeps Agent.duplexSession on the live session across a swap and replays history', async () => {
    const primary = new FakeDuplexModel();
    const backup = new FakeDuplexModel();
    const agent = new Agent({ instructions: '' });
    const session = new AgentSession({
      llm: new RealtimeModelFallbackAdapter({ models: [primary, backup] }),
      vad: null,
      aecWarmupDuration: null,
    });
    await session.start({ agent });
    try {
      expect(agent.duplexSession).toBe(primary.sessions[0]);

      const ctx = agent.chatCtx.copy();
      ctx.addMessage({ id: 'paul', role: 'user', content: 'my name is Paul' });
      await agent.updateChatCtx(ctx);

      primary.sessions[0]!.fail();
      const rt = agent.getActivityOrThrow().realtimeLLMSession;
      expect(rt).toBeInstanceOf(RealtimeFallbackSession);
      await (rt as RealtimeFallbackSession)._swapTask!.result;

      expect(primary.sessions[0]!.closed).toBe(true);
      expect(agent.duplexSession).toBe(backup.sessions[0]);
      expect(backup.sessions[0]!.appended.some((item) => item.id === 'paul')).toBe(true);
    } finally {
      await session.close();
    }
  });
});

describe('RealtimeModelFallbackAdapter swap with a slow-closing child', () => {
  it('brings up the next model without waiting for the old one to finish closing', async () => {
    const primary = new SlowCloseModel();
    const backup = new SlowCloseModel();
    const session = new RealtimeModelFallbackAdapter({
      models: [primary, backup],
    }).session() as RealtimeFallbackSession;
    session.on('error', () => {});

    primary.sessions[0]!.emit('error', FATAL);
    // the old child's close is held open, so this only resolves if the swap stops waiting for it
    await session._swapTask!.result;

    expect(primary.sessions[0]!.closeStarted).toBe(true);
    expect(session._active).toBe(backup.sessions[0]);

    // close() still waits for the background close
    let closed = false;
    const closing = session.close().then(() => (closed = true));
    backup.sessions[0]!.releaseClose.resolve();
    await new Promise((r) => setTimeout(r, 20));
    expect(closed).toBe(false);
    primary.sessions[0]!.releaseClose.resolve();
    await closing;
    expect(closed).toBe(true);
  });
});
