// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0

/** Ported from Python `tests/test_realtime_fallback.py`. */
import { AudioFrame } from '@livekit/rtc-node';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { initializeLogger } from '../log.js';
import { Future } from '../utils.js';
import type { AgentSession } from '../voice/agent_session.js';
import { ChatContext } from './chat_context.js';
import {
  type GenerationCreatedEvent,
  type RealtimeCapabilities,
  RealtimeModel,
  type RealtimeModelError,
  RealtimeSession,
  type RealtimeSessionOptions,
} from './realtime.js';
import {
  type RealtimeAvailabilityChangedEvent,
  RealtimeFallbackSession,
  RealtimeModelFallbackAdapter,
} from './realtime_fallback_adapter.js';
import { type ToolChoice, ToolContext } from './tool_context.js';

beforeAll(() => {
  initializeLogger({ pretty: false, level: 'silent' });
});

/** Everything enabled. Mirrors Python `fake_capabilities()`. */
function fakeCapabilities(overrides: Partial<RealtimeCapabilities> = {}): RealtimeCapabilities {
  return {
    messageTruncation: true,
    turnDetection: true,
    userTranscription: true,
    autoToolReplyGeneration: true,
    audioOutput: true,
    manualFunctionCalls: true,
    midSessionChatCtxUpdate: true,
    midSessionInstructionsUpdate: true,
    midSessionToolsUpdate: true,
    perResponseToolChoice: true,
    canDisableTurnDetection: true,
    supportsOverlappingSpeech: false,
    ...overrides,
  };
}

class FakeRealtimeSession extends RealtimeSession {
  chatCtxValue = ChatContext.empty();
  toolsValue = ToolContext.empty();
  instructions?: string;
  toolChoice?: ToolChoice | null;
  options: RealtimeSessionOptions;
  interrupted = false;
  committed = false;
  cleared = false;
  userActivityStarted = false;
  unheardNotes: Array<{ chatCtx: ChatContext; note: string }> = [];
  generateReplyCalls = 0;
  truncateCalls: unknown[] = [];
  pushedAudio: AudioFrame[] = [];
  closed = false;
  closingMetrics?: unknown;
  closingTranscript?: unknown;
  failOnStartup = false;
  batchUpdates: unknown[][] = [];
  blockClose?: Future<void>;
  closeEntered = new Future<void>();

  constructor(model: FakeRealtimeModel, options: RealtimeSessionOptions) {
    super(model);
    this.options = options;
  }

  get chatCtx(): ChatContext {
    return this.chatCtxValue;
  }
  get tools(): ToolContext {
    return this.toolsValue;
  }
  async updateInstructions(instructions: string): Promise<void> {
    this.instructions = instructions;
  }
  async updateChatCtx(chatCtx: ChatContext): Promise<void> {
    if (this.failOnStartup) {
      // the provider rejects the connection while history is still being replayed
      await Promise.resolve();
      this.emitError(false);
    }
    this.chatCtxValue = chatCtx;
  }
  override async _updateSession(
    instructions?: string,
    chatCtx?: ChatContext,
    tools?: ToolContext,
  ): Promise<void> {
    this.batchUpdates.push([instructions, chatCtx, tools]);
    await super._updateSession(instructions, chatCtx, tools);
  }
  async updateTools(tools: ToolContext): Promise<void> {
    this.toolsValue = tools;
  }
  override async _sendUnheardResultsNote(chatCtx: ChatContext, note: string): Promise<void> {
    this.unheardNotes.push({ chatCtx, note });
    await super._sendUnheardResultsNote(chatCtx, note);
  }
  updateOptions(options: { toolChoice?: ToolChoice | null }): void {
    this.toolChoice = options.toolChoice;
  }
  pushAudio(frame: AudioFrame): void {
    this.pushedAudio.push(frame);
  }
  async generateReply(): Promise<GenerationCreatedEvent> {
    this.generateReplyCalls++;
    return new Future<GenerationCreatedEvent>().await;
  }
  async commitAudio(): Promise<void> {
    this.committed = true;
  }
  async clearAudio(): Promise<void> {
    this.cleared = true;
  }
  async interrupt(): Promise<void> {
    this.interrupted = true;
  }
  async truncate(options: unknown): Promise<void> {
    this.truncateCalls.push(options);
  }
  override startUserActivity(): void {
    this.userActivityStarted = true;
  }
  override async close(): Promise<void> {
    this.closeEntered.resolve();
    if (this.blockClose) await this.blockClose.await;
    if (this.closingMetrics) this.emit('metrics_collected', this.closingMetrics);
    if (this.closingTranscript) {
      this.emit('input_audio_transcription_completed', this.closingTranscript);
    }
    this.closed = true;
    await super.close();
  }

  emitError(recoverable: boolean): void {
    const ev: RealtimeModelError = {
      type: 'realtime_model_error',
      timestamp: Date.now(),
      label: this.realtimeModel.label(),
      error: new Error('boom'),
      recoverable,
    };
    this.emit('error', ev);
  }
}

class FakeRealtimeModel extends RealtimeModel {
  readonly createdSessions: FakeRealtimeSession[] = [];
  bringUpError?: Error;
  failOnStartup = false;
  closed = false;

  constructor(
    capabilities: RealtimeCapabilities = fakeCapabilities(),
    private readonly modelName = 'fake-model',
    private readonly providerName = 'fake',
  ) {
    super(capabilities);
  }

  get model(): string {
    return this.modelName;
  }
  override get provider(): string {
    return this.providerName;
  }

  get activeSession(): FakeRealtimeSession {
    return this.createdSessions[this.createdSessions.length - 1]!;
  }

  session(options: RealtimeSessionOptions = {}): FakeRealtimeSession {
    if (this.bringUpError) throw this.bringUpError;
    const session = new FakeRealtimeSession(this, options);
    session.failOnStartup = this.failOnStartup;
    this.createdSessions.push(session);
    return session;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

/** Minimal stand-in for AgentSession that records orchestrated interrupt/generateReply. */
class StubAgentSession {
  interruptCalls = 0;
  generateReplyCalls = 0;
  interruptForce: boolean | undefined;
  _turnHooks: { gatesReplies?: boolean } | undefined = undefined;
  readonly currentAgent: { chatCtx: ChatContext };

  constructor(
    public agentState = 'listening',
    chatCtx: ChatContext = ChatContext.empty(),
  ) {
    this.currentAgent = { chatCtx };
  }

  interrupt(options?: { force?: boolean }): { await: Promise<void> } {
    this.interruptCalls++;
    this.interruptForce = options?.force;
    return { await: Promise.resolve() };
  }

  generateReply(): unknown {
    this.generateReplyCalls++;
    return {};
  }
}

function audioFrame(): AudioFrame {
  return new AudioFrame(new Int16Array(1), 24000, 1, 1);
}

async function swapDone(session: RealtimeFallbackSession): Promise<void> {
  expect(session._swapTask).toBeDefined();
  await session._swapTask!.result;
}

function collectErrors(session: RealtimeSession): RealtimeModelError[] {
  const errors: RealtimeModelError[] = [];
  session.on('error', (ev: RealtimeModelError) => errors.push(ev));
  return errors;
}

describe('RealtimeModelFallbackAdapter', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('forwards unheard-result notes to the active session', async () => {
    const primary = new FakeRealtimeModel();
    const session = new RealtimeModelFallbackAdapter({ models: [primary] }).session();
    const agentCtx = ChatContext.empty();

    await session._sendUnheardResultsNote(agentCtx, 'The cancellation failed.');

    expect(primary.activeSession.unheardNotes).toHaveLength(1);
    expect(primary.activeSession.unheardNotes[0]).toMatchObject({
      chatCtx: agentCtx,
      note: 'The cancellation failed.',
    });
    await session.close();
  });

  it('adds the default note without deleting context known only to the model', async () => {
    const model = new FakeRealtimeModel();
    const session = model.session();
    session.chatCtxValue.addMessage({ id: 'model-only', role: 'assistant', content: 'Working.' });
    const agentCtx = ChatContext.empty();

    await session._sendUnheardResultsNote(agentCtx, 'The cancellation failed.');

    expect(agentCtx.items).toHaveLength(1);
    expect(session.chatCtx.items.map((item) => item.id)).toContain('model-only');
    expect(
      session.chatCtx.items.some(
        (item) =>
          item.type === 'message' && item.role === 'system' && item.textContent?.includes('failed'),
      ),
    ).toBe(true);
    await session.close();
  });

  describe('construction and capabilities', () => {
    it('requires at least one model', () => {
      expect(() => new RealtimeModelFallbackAdapter({ models: [] })).toThrow();
    });

    it('ANDs soft capabilities across models', () => {
      const adapter = new RealtimeModelFallbackAdapter({
        models: [
          new FakeRealtimeModel(fakeCapabilities({ midSessionChatCtxUpdate: true })),
          new FakeRealtimeModel(fakeCapabilities({ midSessionChatCtxUpdate: false })),
        ],
      });
      expect(adapter.capabilities.midSessionChatCtxUpdate).toBe(false);
      expect(adapter.capabilities.messageTruncation).toBe(true);
    });

    it('reports the active model capabilities on the session', async () => {
      const primary = new FakeRealtimeModel(fakeCapabilities({ autoToolReplyGeneration: false }));
      const backup = new FakeRealtimeModel(fakeCapabilities({ autoToolReplyGeneration: true }));
      const adapter = new RealtimeModelFallbackAdapter({ models: [primary, backup] });
      const session = adapter.session() as RealtimeFallbackSession;

      expect(primary.activeSession.capabilities).toBe(primary.capabilities);
      expect(adapter.capabilities.autoToolReplyGeneration).toBe(false);
      expect(session.capabilities.autoToolReplyGeneration).toBe(false);

      await adapter.restartSession({ switchModel: true });
      expect(session.capabilities.autoToolReplyGeneration).toBe(true);
    });

    it('treats an omitted optional soft capability as unsupported', () => {
      const caps = fakeCapabilities();
      delete caps.perResponseToolChoice;
      const adapter = new RealtimeModelFallbackAdapter({
        models: [new FakeRealtimeModel(), new FakeRealtimeModel(caps)],
      });
      expect(adapter.capabilities.perResponseToolChoice).toBe(false);
    });

    it.each([
      ['audioOutput', { audioOutput: false }],
      ['turnDetection', { turnDetection: false }],
      ['supportsOverlappingSpeech', { supportsOverlappingSpeech: true }],
    ] as const)('throws on mismatched hard capability %s', (name, overrides) => {
      expect(
        () =>
          new RealtimeModelFallbackAdapter({
            models: [new FakeRealtimeModel(), new FakeRealtimeModel(fakeCapabilities(overrides))],
          }),
      ).toThrow(name);
    });

    it('treats an omitted supportsOverlappingSpeech as false', () => {
      const caps = fakeCapabilities();
      delete caps.supportsOverlappingSpeech;
      expect(
        () =>
          new RealtimeModelFallbackAdapter({
            models: [new FakeRealtimeModel(), new FakeRealtimeModel(caps)],
          }),
      ).not.toThrow();
    });

    it('allows mismatched autoToolReplyGeneration (soft) and follows the active model per session', async () => {
      const primary = new FakeRealtimeModel(fakeCapabilities({ autoToolReplyGeneration: true }));
      const backup = new FakeRealtimeModel(fakeCapabilities({ autoToolReplyGeneration: false }));
      const adapter = new RealtimeModelFallbackAdapter({ models: [primary, backup] });
      expect(adapter.capabilities.autoToolReplyGeneration).toBe(false);

      const session = adapter.session() as RealtimeFallbackSession;
      expect(session.capabilities.autoToolReplyGeneration).toBe(true);
      primary.activeSession.emitError(false);
      await swapDone(session);
      expect(session.capabilities.autoToolReplyGeneration).toBe(false);
    });

    it('reports the active model and provider, and keeps a stable label', async () => {
      const primary = new FakeRealtimeModel(fakeCapabilities(), 'primary-model', 'primary');
      const backup = new FakeRealtimeModel(fakeCapabilities(), 'backup-model', 'backup');
      const adapter = new RealtimeModelFallbackAdapter({ models: [primary, backup] });
      expect([adapter.model, adapter.provider]).toEqual(['primary-model', 'primary']);

      const session = adapter.session() as RealtimeFallbackSession;
      primary.activeSession.emitError(false);
      await swapDone(session);
      expect([adapter.model, adapter.provider]).toEqual(['backup-model', 'backup']);
      expect(adapter.label()).toBe('RealtimeModelFallbackAdapter');

      // a fresh session always starts on the primary
      adapter.session() as RealtimeFallbackSession;
      expect(adapter.model).toBe('primary-model');
    });

    it('passes session options to the primary child', () => {
      const primary = new FakeRealtimeModel();
      const tools = ToolContext.empty();
      new RealtimeModelFallbackAdapter({ models: [primary] }).session({
        turnDetectionDisabled: true,
        instructions: 'be nice',
        tools,
      });
      expect(primary.activeSession.options).toMatchObject({
        turnDetectionDisabled: true,
        instructions: 'be nice',
        tools,
      });
    });

    it('closes every model on close()', async () => {
      const primary = new FakeRealtimeModel();
      const backup = new FakeRealtimeModel();
      await new RealtimeModelFallbackAdapter({ models: [primary, backup] }).close();
      expect(primary.closed && backup.closed).toBe(true);
    });
  });

  describe('proxying', () => {
    it('proxies calls to the active child and does not start the backup', async () => {
      const primary = new FakeRealtimeModel();
      const backup = new FakeRealtimeModel();
      const session = new RealtimeModelFallbackAdapter({
        models: [primary, backup],
      }).session() as RealtimeFallbackSession;

      await session.interrupt();
      await session.commitAudio();
      await session.clearAudio();
      void session.generateReply('hi');
      session.startUserActivity();
      await session.truncate({ messageId: 'm', audioEndMs: 10 });
      session.pushAudio(audioFrame());
      session.updateOptions({ toolChoice: 'required' });

      const child = primary.activeSession;
      expect(child.interrupted).toBe(true);
      expect(child.committed).toBe(true);
      expect(child.cleared).toBe(true);
      expect(child.generateReplyCalls).toBe(1);
      expect(child.userActivityStarted).toBe(true);
      expect(child.truncateCalls).toEqual([{ messageId: 'm', audioEndMs: 10 }]);
      expect(child.pushedAudio).toHaveLength(1);
      expect(child.toolChoice).toBe('required');
      expect(session.chatCtx).toBe(child.chatCtx);
      expect(session.tools).toBe(child.tools);
      expect(backup.createdSessions).toEqual([]);
    });

    it('forwards child events to wrapper subscribers across a restart', async () => {
      const primary = new FakeRealtimeModel();
      const adapter = new RealtimeModelFallbackAdapter({ models: [primary] });
      const session = adapter.session() as RealtimeFallbackSession;
      const received: unknown[] = [];
      session.on('generation_created', (ev) => received.push(ev));

      primary.activeSession.emit('generation_created', 'before-restart');
      await adapter.restartSession();
      primary.activeSession.emit('generation_created', 'after-restart');

      expect(received).toEqual(['before-restart', 'after-restart']);
    });
  });

  describe('provider-specific events', () => {
    it('preserves provider event subscribers across a restart', async () => {
      const primary = new FakeRealtimeModel();
      const adapter = new RealtimeModelFallbackAdapter({ models: [primary] });
      const session = adapter.session() as RealtimeFallbackSession;
      const received: unknown[] = [];
      session.on('openai_server_event_received', (ev) => received.push(ev));

      primary.activeSession.emit('openai_server_event_received', 'before-restart');
      await adapter.restartSession();
      primary.activeSession.emit('openai_server_event_received', 'after-restart');

      expect(received).toEqual(['before-restart', 'after-restart']);
    });

    it('resubscribes provider events when failing over to a model of the same plugin type', async () => {
      const primary = new FakeRealtimeModel();
      const backup = new FakeRealtimeModel();
      const adapter = new RealtimeModelFallbackAdapter({ models: [primary, backup] });
      const session = adapter.session() as RealtimeFallbackSession;
      const received: unknown[] = [];
      session.once('openai_client_event_queued', (ev) => received.push(['once', ev]));
      session.on('openai_client_event_queued', (ev) => received.push(ev));

      primary.activeSession.emitError(false);
      await swapDone(session);
      backup.activeSession.emit('openai_client_event_queued', 'from-backup');

      expect(received).toEqual([['once', 'from-backup'], 'from-backup']);
      // the old child no longer reaches the wrapper
      primary.activeSession.emit('openai_client_event_queued', 'stale');
      expect(received).toHaveLength(2);
    });

    it('skips the old child when a provider event is subscribed during a restart', async () => {
      const primary = new FakeRealtimeModel();
      const adapter = new RealtimeModelFallbackAdapter({ models: [primary] });
      const session = adapter.session() as RealtimeFallbackSession;
      const oldChild = primary.activeSession;
      oldChild.blockClose = new Future<void>();

      const restart = adapter.restartSession();
      await oldChild.closeEntered.await;

      const received: unknown[] = [];
      session.on('provider_event', (ev) => received.push(ev));
      oldChild.emit('provider_event', 'old-child');

      oldChild.blockClose.resolve();
      await restart;
      primary.activeSession.emit('provider_event', 'new-child');

      expect(received).toEqual(['new-child']);
    });
  });

  describe('restart', () => {
    it('restartSession creates a fresh child on the same model', async () => {
      const primary = new FakeRealtimeModel();
      const adapter = new RealtimeModelFallbackAdapter({ models: [primary] });
      const session = adapter.session() as RealtimeFallbackSession;
      const oldChild = primary.activeSession;

      await adapter.restartSession();

      expect(oldChild.closed).toBe(true);
      expect(primary.createdSessions).toHaveLength(2);
      expect(session._active).toBe(primary.createdSessions[1]);
      expect(primary.createdSessions[1]!.closed).toBe(false);
    });

    it('switchModel moves to the next model and wraps around', async () => {
      const primary = new FakeRealtimeModel();
      const backup = new FakeRealtimeModel();
      const adapter = new RealtimeModelFallbackAdapter({ models: [primary, backup] });
      const session = adapter.session() as RealtimeFallbackSession;
      const old = primary.activeSession;

      await adapter.restartSession({ switchModel: true });
      expect(old.closed).toBe(true);
      expect(session._activeIndex).toBe(1);
      expect(session._active).toBe(backup.activeSession);

      await adapter.restartSession({ switchModel: true });
      expect(session._activeIndex).toBe(0);
      expect(session._active).toBe(primary.activeSession);
    });

    it('switchModel with a single model restarts the same model', async () => {
      const primary = new FakeRealtimeModel();
      const adapter = new RealtimeModelFallbackAdapter({ models: [primary] });
      const session = adapter.session() as RealtimeFallbackSession;

      await adapter.restartSession({ switchModel: true });

      expect(session._activeIndex).toBe(0);
      expect(primary.createdSessions).toHaveLength(2);
      expect(primary.createdSessions[0]!.closed).toBe(true);
    });

    it('emits no error and one session_reconnected', async () => {
      const adapter = new RealtimeModelFallbackAdapter({
        models: [new FakeRealtimeModel(), new FakeRealtimeModel()],
      });
      const session = adapter.session() as RealtimeFallbackSession;
      const errors = collectErrors(session);
      const reconnected: unknown[] = [];
      session.on('session_reconnected', (ev) => reconnected.push(ev));

      await adapter.restartSession({ switchModel: true });

      expect(errors).toEqual([]);
      expect(reconnected).toHaveLength(1);
    });

    it('replays instructions, tools and tool choice onto the new child', async () => {
      const primary = new FakeRealtimeModel();
      const backup = new FakeRealtimeModel();
      const adapter = new RealtimeModelFallbackAdapter({ models: [primary, backup] });
      const session = adapter.session() as RealtimeFallbackSession;
      const tools = ToolContext.empty();

      await session.updateInstructions('speak spanish');
      await session.updateTools(tools);
      session.updateOptions({ toolChoice: 'none' });
      await adapter.restartSession({ switchModel: true });

      const child = backup.activeSession;
      expect(child.instructions).toBe('speak spanish');
      expect(child.tools).toBe(tools);
      expect(child.toolChoice).toBe('none');
      expect(child.options).toMatchObject({ instructions: 'speak spanish', tools });
    });

    it('replays an explicit tool choice reset onto the new child', async () => {
      const primary = new FakeRealtimeModel();
      const backup = new FakeRealtimeModel();
      const adapter = new RealtimeModelFallbackAdapter({ models: [primary, backup] });
      const session = adapter.session() as RealtimeFallbackSession;
      session.updateOptions({ toolChoice: 'required' });
      session.updateOptions({ toolChoice: undefined });

      const spy = vi.spyOn(FakeRealtimeSession.prototype, 'updateOptions');
      await adapter.restartSession({ switchModel: true });

      expect(spy.mock.contexts).toContain(backup.activeSession);
      expect(spy).toHaveBeenLastCalledWith({ toolChoice: undefined });
      spy.mockRestore();
    });

    it('replays the child current chat context when no AgentSession is bound', async () => {
      const primary = new FakeRealtimeModel();
      const backup = new FakeRealtimeModel();
      const adapter = new RealtimeModelFallbackAdapter({ models: [primary, backup] });
      const session = adapter.session() as RealtimeFallbackSession;
      const old = primary.activeSession;

      const ctx1 = ChatContext.empty();
      ctx1.addMessage({ role: 'user', content: 'old turn' });
      await session.updateChatCtx(ctx1);
      const ctx2 = ChatContext.empty();
      ctx2.addMessage({ role: 'user', content: 'old turn' });
      ctx2.addMessage({ role: 'assistant', content: 'newer transcript' });
      await old.updateChatCtx(ctx2);

      await adapter.restartSession();

      expect(session._active.chatCtx).toBe(ctx2);
    });

    it('replays the agent chat context when an AgentSession is bound', async () => {
      const primary = new FakeRealtimeModel();
      const adapter = new RealtimeModelFallbackAdapter({ models: [primary] });
      const session = adapter.session() as RealtimeFallbackSession;
      const agentCtx = ChatContext.empty();
      agentCtx.addMessage({ role: 'user', content: 'what the user heard' });
      session._agentSession = new StubAgentSession(
        'listening',
        agentCtx,
      ) as unknown as AgentSession;

      await adapter.restartSession();

      expect(session._active.chatCtx).toBe(agentCtx);
    });

    it('drops chat context updates while swapping', async () => {
      const primary = new FakeRealtimeModel();
      const adapter = new RealtimeModelFallbackAdapter({ models: [primary] });
      const session = adapter.session() as RealtimeFallbackSession;
      const old = primary.activeSession;
      old.blockClose = new Future<void>();
      const before = old.chatCtx;

      const restart = adapter.restartSession();
      await old.closeEntered.await;
      const ctx = ChatContext.empty();
      ctx.addMessage({ role: 'user', content: 'dropped' });
      await session.updateChatCtx(ctx);
      expect(old.chatCtx).toBe(before);

      old.blockClose.resolve();
      await restart;
      expect(session._active.chatCtx).not.toBe(ctx);
    });
  });

  describe('automatic fallback', () => {
    it('swaps to the next model on a non-recoverable error', async () => {
      const primary = new FakeRealtimeModel();
      const backup = new FakeRealtimeModel();
      const session = new RealtimeModelFallbackAdapter({
        models: [primary, backup],
      }).session() as RealtimeFallbackSession;
      const old = primary.activeSession;

      old.emitError(false);
      await swapDone(session);

      expect(old.closed).toBe(true);
      expect(backup.createdSessions).toHaveLength(1);
      expect(session._active).toBe(backup.activeSession);
    });

    it('re-stamps a non-recoverable error as recoverable while a fallback remains', async () => {
      const primary = new FakeRealtimeModel();
      const session = new RealtimeModelFallbackAdapter({
        models: [primary, new FakeRealtimeModel()],
      }).session() as RealtimeFallbackSession;
      const errors = collectErrors(session);

      primary.activeSession.emitError(false);
      await swapDone(session);

      expect(errors).toHaveLength(1);
      expect(errors[0]!.recoverable).toBe(true);
      expect(errors[0]!.error.message).toBe('boom');
    });

    it('forwards a recoverable error unchanged without swapping', () => {
      const primary = new FakeRealtimeModel();
      const backup = new FakeRealtimeModel();
      const session = new RealtimeModelFallbackAdapter({
        models: [primary, backup],
      }).session() as RealtimeFallbackSession;
      const errors = collectErrors(session);

      primary.activeSession.emitError(true);

      expect(errors).toHaveLength(1);
      expect(errors[0]!.recoverable).toBe(true);
      expect(session._swapTask).toBeUndefined();
      expect(backup.createdSessions).toEqual([]);
    });

    it('escalates as non-recoverable when there is no fallback', () => {
      const primary = new FakeRealtimeModel();
      const session = new RealtimeModelFallbackAdapter({
        models: [primary],
      }).session() as RealtimeFallbackSession;
      const errors = collectErrors(session);

      primary.activeSession.emitError(false);

      expect(session._swapTask).toBeUndefined();
      expect(errors.map((e) => e.recoverable)).toEqual([false]);
      expect(primary.createdSessions).toHaveLength(1);
    });

    it('escalates once all models have failed', async () => {
      const primary = new FakeRealtimeModel();
      const backup = new FakeRealtimeModel();
      const session = new RealtimeModelFallbackAdapter({
        models: [primary, backup],
      }).session() as RealtimeFallbackSession;
      const errors = collectErrors(session);

      primary.activeSession.emitError(false);
      await swapDone(session);
      backup.activeSession.emitError(false);

      expect(session._swapTask!.done).toBe(true);
      expect(errors[errors.length - 1]!.recoverable).toBe(false);
    });

    it('does not throw when an error has no listener', () => {
      const primary = new FakeRealtimeModel();
      new RealtimeModelFallbackAdapter({ models: [primary] }).session() as RealtimeFallbackSession;
      expect(() => primary.activeSession.emitError(false)).not.toThrow();
    });

    it('starts only one swap for errors that arrive while swapping', async () => {
      const primary = new FakeRealtimeModel();
      const backup = new FakeRealtimeModel();
      const third = new FakeRealtimeModel();
      const session = new RealtimeModelFallbackAdapter({
        models: [primary, backup, third],
      }).session() as RealtimeFallbackSession;
      const old = primary.activeSession;
      old.blockClose = new Future<void>();

      old.emitError(false);
      const first = session._swapTask;
      await old.closeEntered.await;
      // the old child is unbound, so a second error from it does not reach the wrapper
      old.emitError(false);
      expect(session._swapTask).toBe(first);

      old.blockClose.resolve();
      await swapDone(session);
      expect(backup.createdSessions).toHaveLength(1);
      expect(third.createdSessions).toHaveLength(0);
    });

    it('prefers the primary again after its cooldown expires', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const primary = new FakeRealtimeModel();
      const backup = new FakeRealtimeModel();
      const adapter = new RealtimeModelFallbackAdapter({
        models: [primary, backup],
        cooldown: 5_000,
      });
      const session = adapter.session() as RealtimeFallbackSession;
      const events: RealtimeAvailabilityChangedEvent[] = [];
      adapter.on('realtime_availability_changed', (ev) => events.push(ev));

      primary.activeSession.emitError(false);
      await swapDone(session);
      expect(session._activeIndex).toBe(1);

      vi.setSystemTime(Date.now() + 6_000);

      backup.activeSession.emitError(false);
      await swapDone(session);
      expect(session._activeIndex).toBe(0);
      expect(session._active).toBe(primary.activeSession);
      expect(events).toContainEqual({ realtimeModel: primary, available: false });
      expect(events).toContainEqual({ realtimeModel: primary, available: true });
    });

    it('keeps a failed model out of rotation during its cooldown', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const primary = new FakeRealtimeModel();
      const backup = new FakeRealtimeModel();
      const adapter = new RealtimeModelFallbackAdapter({
        models: [primary, backup],
        cooldown: 5_000,
      });
      const session = adapter.session() as RealtimeFallbackSession;
      const errors = collectErrors(session);

      primary.activeSession.emitError(false);
      await swapDone(session);
      vi.setSystemTime(Date.now() + 1_000);
      backup.activeSession.emitError(false);

      expect(primary.createdSessions).toHaveLength(1);
      expect(errors[errors.length - 1]!.recoverable).toBe(false);
    });

    it('emits availability changed on failure', async () => {
      const primary = new FakeRealtimeModel();
      const adapter = new RealtimeModelFallbackAdapter({
        models: [primary, new FakeRealtimeModel()],
      });
      const session = adapter.session() as RealtimeFallbackSession;
      const events: RealtimeAvailabilityChangedEvent[] = [];
      const listener = (ev: RealtimeAvailabilityChangedEvent) => events.push(ev);
      adapter.on('realtime_availability_changed', listener);

      primary.activeSession.emitError(false);
      await swapDone(session);
      adapter.off('realtime_availability_changed', listener);

      expect(events).toEqual([{ realtimeModel: primary, available: false }]);
    });

    it('cascades past a model that cannot start', async () => {
      const primary = new FakeRealtimeModel();
      const backup1 = new FakeRealtimeModel();
      const backup2 = new FakeRealtimeModel();
      const session = new RealtimeModelFallbackAdapter({
        models: [primary, backup1, backup2],
      }).session() as RealtimeFallbackSession;
      const errors = collectErrors(session);

      backup1.bringUpError = new Error('cannot start');
      primary.activeSession.emitError(false);
      await swapDone(session);

      expect(session._activeIndex).toBe(2);
      expect(session._active).toBe(backup2.activeSession);
      expect(errors.every((e) => e.recoverable)).toBe(true);
    });

    it('escalates when no model can start', async () => {
      const primary = new FakeRealtimeModel();
      const backup = new FakeRealtimeModel();
      const session = new RealtimeModelFallbackAdapter({
        models: [primary, backup],
      }).session() as RealtimeFallbackSession;
      const errors = collectErrors(session);

      backup.bringUpError = new Error('cannot start');
      primary.activeSession.emitError(false);
      await swapDone(session);

      const last = errors[errors.length - 1]!;
      expect(last.recoverable).toBe(false);
      expect(last.label).toBe('RealtimeModelFallbackAdapter');
      expect(last.error.message).toBe('cannot start');
    });

    it('moves on when a fallback fails fatally while it is starting', async () => {
      const primary = new FakeRealtimeModel();
      const backup1 = new FakeRealtimeModel();
      const backup2 = new FakeRealtimeModel();
      const session = new RealtimeModelFallbackAdapter({
        models: [primary, backup1, backup2],
      }).session() as RealtimeFallbackSession;
      const errors = collectErrors(session);
      let reconnected = 0;
      session.on('session_reconnected', () => reconnected++);

      backup1.failOnStartup = true;
      primary.activeSession.emitError(false);
      await swapDone(session);

      expect(session._active).toBe(backup2.activeSession);
      expect(backup1.activeSession.closed).toBe(true);
      expect(errors.every((e) => e.recoverable)).toBe(true);
      expect(reconnected).toBe(1);
    });

    it('does not bring a failed model straight back with a zero cooldown', async () => {
      const primary = new FakeRealtimeModel();
      const backup = new FakeRealtimeModel();
      const session = new RealtimeModelFallbackAdapter({
        models: [primary, backup],
        cooldown: 0,
      }).session() as RealtimeFallbackSession;

      primary.activeSession.emitError(false);
      await swapDone(session);

      expect(session._activeIndex).toBe(1);
      expect(primary.createdSessions).toHaveLength(1);
    });

    it('escalates instead of looping when no model can start with a zero cooldown', async () => {
      const primary = new FakeRealtimeModel();
      const backup = new FakeRealtimeModel();
      const session = new RealtimeModelFallbackAdapter({
        models: [primary, backup],
        cooldown: 0,
      }).session() as RealtimeFallbackSession;
      const errors = collectErrors(session);

      primary.bringUpError = new Error('primary down');
      backup.bringUpError = new Error('backup down');
      primary.activeSession.emitError(false);
      await swapDone(session);

      expect(errors[errors.length - 1]!.recoverable).toBe(false);
    });

    it('replays a user transcript the old child flushes while closing', async () => {
      const primary = new FakeRealtimeModel();
      const backup = new FakeRealtimeModel();
      const adapter = new RealtimeModelFallbackAdapter({ models: [primary, backup] });
      const session = adapter.session() as RealtimeFallbackSession;
      const agentChatCtx = ChatContext.empty();
      session._agentSession = new StubAgentSession(
        'listening',
        agentChatCtx,
      ) as unknown as AgentSession;
      // stands in for AgentActivity, which commits final transcripts to the agent chat context
      session.on('input_audio_transcription_completed', (ev: { transcript: string }) => {
        agentChatCtx.addMessage({ role: 'user', content: ev.transcript });
      });
      primary.activeSession.closingTranscript = {
        itemId: 'item_1',
        transcript: 'book me an appointment',
        isFinal: true,
      };

      await adapter.restartSession({ switchModel: true });

      const replayed = backup.activeSession.chatCtxValue.items.map((item) =>
        'textContent' in item ? item.textContent : undefined,
      );
      expect(replayed).toContain('book me an appointment');
    });

    it('hands a batch update to the active child and replays it on swap', async () => {
      const primary = new FakeRealtimeModel();
      const backup = new FakeRealtimeModel();
      const adapter = new RealtimeModelFallbackAdapter({ models: [primary, backup] });
      const session = adapter.session() as RealtimeFallbackSession;
      const chatCtx = ChatContext.empty();
      const tools = ToolContext.empty();

      await session._updateSession('speak Spanish', chatCtx, tools);

      expect(primary.activeSession.batchUpdates).toEqual([['speak Spanish', chatCtx, tools]]);

      await adapter.restartSession({ switchModel: true });
      expect(backup.activeSession.instructions).toBe('speak Spanish');
    });

    it('drops audio during a swap and does not replay it', async () => {
      const primary = new FakeRealtimeModel();
      const backup = new FakeRealtimeModel();
      const session = new RealtimeModelFallbackAdapter({
        models: [primary, backup],
      }).session() as RealtimeFallbackSession;
      const old = primary.activeSession;
      old.blockClose = new Future<void>();

      old.emitError(false);
      await old.closeEntered.await;

      const frame = audioFrame();
      session.pushAudio(frame);
      expect(old.pushedAudio).not.toContain(frame);

      old.blockClose.resolve();
      await swapDone(session);
      expect(backup.activeSession.pushedAudio).not.toContain(frame);

      const after = audioFrame();
      session.pushAudio(after);
      expect(backup.activeSession.pushedAudio).toEqual([after]);
    });
  });

  describe('AgentSession coordination', () => {
    it.each([
      ['speaking', 1],
      ['thinking', 1],
      ['listening', 0],
    ] as const)('regenerates via the AgentSession when the agent is %s', async (state, n) => {
      const primary = new FakeRealtimeModel();
      const backup = new FakeRealtimeModel();
      const session = new RealtimeModelFallbackAdapter({
        models: [primary, backup],
      }).session() as RealtimeFallbackSession;
      const agentSession = new StubAgentSession(state);
      session._agentSession = agentSession as unknown as AgentSession;

      primary.activeSession.emitError(false);
      await swapDone(session);

      expect(agentSession.interruptCalls).toBe(1);
      expect(agentSession.interruptForce).toBe(true);
      expect(agentSession.generateReplyCalls).toBe(n);
      expect(backup.activeSession.generateReplyCalls).toBe(0);
    });

    it('does not regenerate when regenerateOnSwap is false', async () => {
      const primary = new FakeRealtimeModel();
      const session = new RealtimeModelFallbackAdapter({
        models: [primary, new FakeRealtimeModel()],
        regenerateOnSwap: false,
      }).session() as RealtimeFallbackSession;
      const agentSession = new StubAgentSession('speaking');
      session._agentSession = agentSession as unknown as AgentSession;

      primary.activeSession.emitError(false);
      await swapDone(session);

      expect(agentSession.interruptCalls).toBe(1);
      expect(agentSession.generateReplyCalls).toBe(0);
    });

    it('does not regenerate while AMD gates replies', async () => {
      const primary = new FakeRealtimeModel();
      const session = new RealtimeModelFallbackAdapter({
        models: [primary, new FakeRealtimeModel()],
      }).session() as RealtimeFallbackSession;
      const agentSession = new StubAgentSession('speaking');
      agentSession._turnHooks = { gatesReplies: true };
      session._agentSession = agentSession as unknown as AgentSession;

      primary.activeSession.emitError(false);
      await swapDone(session);

      expect(agentSession.interruptCalls).toBe(1);
      expect(agentSession.generateReplyCalls).toBe(0);
    });

    it('captures the speaking state when the error arrives', async () => {
      const primary = new FakeRealtimeModel();
      const session = new RealtimeModelFallbackAdapter({
        models: [primary, new FakeRealtimeModel()],
      }).session() as RealtimeFallbackSession;
      const agentSession = new StubAgentSession('speaking');
      session._agentSession = agentSession as unknown as AgentSession;

      primary.activeSession.emitError(false);
      agentSession.agentState = 'listening';
      await swapDone(session);

      expect(agentSession.generateReplyCalls).toBe(1);
    });
  });

  describe('metrics and close', () => {
    it('forwards metrics the child reports on close', async () => {
      const primary = new FakeRealtimeModel();
      const session = new RealtimeModelFallbackAdapter({
        models: [primary],
      }).session() as RealtimeFallbackSession;
      primary.activeSession.closingMetrics = { requestId: 'session_close' };
      const seen: unknown[] = [];
      session.on('metrics_collected', (m) => seen.push(m));

      await session.close();

      expect(seen).toEqual([{ requestId: 'session_close' }]);
      expect(primary.activeSession.closed).toBe(true);
    });

    it('forwards metrics the old child reports on swap', async () => {
      const primary = new FakeRealtimeModel();
      const adapter = new RealtimeModelFallbackAdapter({
        models: [primary, new FakeRealtimeModel()],
      });
      const session = adapter.session() as RealtimeFallbackSession;
      const old = primary.activeSession;
      old.closingMetrics = { requestId: 'session_close' };
      const seen: unknown[] = [];
      session.on('metrics_collected', (m) => seen.push(m));

      await adapter.restartSession({ switchModel: true });

      expect(old.closed).toBe(true);
      expect(seen).toEqual([{ requestId: 'session_close' }]);
    });

    it('close() cancels an in-flight swap without leaking a new child', async () => {
      const primary = new FakeRealtimeModel();
      const backup = new FakeRealtimeModel();
      const adapter = new RealtimeModelFallbackAdapter({ models: [primary, backup] });
      const session = adapter.session() as RealtimeFallbackSession;
      const old = primary.activeSession;
      old.blockClose = new Future<void>();

      old.emitError(false);
      await old.closeEntered.await;
      const closing = session.close();
      old.blockClose.resolve();
      await closing;

      expect(old.closed).toBe(true);
      expect(backup.createdSessions).toHaveLength(0);
      expect(session._swapTask!.done).toBe(true);
      // closed sessions are no longer restarted by the adapter
      await adapter.restartSession();
      expect(primary.createdSessions).toHaveLength(1);
    });

    it('close() detaches the wrapper from the child', async () => {
      const primary = new FakeRealtimeModel();
      const session = new RealtimeModelFallbackAdapter({
        models: [primary],
      }).session() as RealtimeFallbackSession;
      const received: unknown[] = [];
      session.on('generation_created', (ev) => received.push(ev));
      session.on('provider_event', (ev) => received.push(ev));
      const child = primary.activeSession;

      await session.close();
      child.emit('generation_created', 'late');
      child.emit('provider_event', 'late');

      expect(received).toEqual([]);
      expect(child.listenerCount('generation_created')).toBe(0);
      expect(child.listenerCount('provider_event')).toBe(0);
    });

    it('is an instance of RealtimeSession and RealtimeModel', () => {
      const adapter = new RealtimeModelFallbackAdapter({ models: [new FakeRealtimeModel()] });
      expect(adapter).toBeInstanceOf(RealtimeModel);
      const session = adapter.session() as RealtimeFallbackSession;
      expect(session).toBeInstanceOf(RealtimeSession);
      expect(session).toBeInstanceOf(RealtimeFallbackSession);
    });
  });
});
