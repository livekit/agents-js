// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0

/** AgentActivity wiring for `RealtimeModelFallbackAdapter`. */
import type { AudioFrame } from '@livekit/rtc-node';
import { describe, expect, it } from 'vitest';
import { ChatContext } from '../llm/chat_context.js';
import {
  type GenerationCreatedEvent,
  type RealtimeCapabilities,
  RealtimeModel,
  type RealtimeModelError,
  RealtimeSession,
} from '../llm/realtime.js';
import {
  RealtimeFallbackSession,
  RealtimeModelFallbackAdapter,
} from '../llm/realtime_fallback_adapter.js';
import { type ToolChoice, ToolContext } from '../llm/tool_context.js';
import { initializeLogger } from '../log.js';
import { Future } from '../utils.js';
import { Agent } from './agent.js';
import { AgentSession } from './agent_session.js';

initializeLogger({ pretty: false, level: 'silent' });

const CAPABILITIES: RealtimeCapabilities = {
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
  supportsOverlappingSpeech: false,
};

class FakeRealtimeSession extends RealtimeSession {
  private _chatCtx = ChatContext.empty();
  private _tools = ToolContext.empty();
  instructions?: string;
  closed = false;

  get chatCtx(): ChatContext {
    return this._chatCtx;
  }
  get tools(): ToolContext {
    return this._tools;
  }
  async updateInstructions(instructions: string): Promise<void> {
    this.instructions = instructions;
  }
  async updateChatCtx(chatCtx: ChatContext): Promise<void> {
    this._chatCtx = chatCtx.copy();
  }
  async updateTools(tools: ToolContext): Promise<void> {
    this._tools = tools.copy();
  }
  updateOptions(_options: { toolChoice?: ToolChoice | null }): void {}
  pushAudio(_frame: AudioFrame): void {}
  async generateReply(): Promise<GenerationCreatedEvent> {
    return new Future<GenerationCreatedEvent>().await;
  }
  async commitAudio(): Promise<void> {}
  async clearAudio(): Promise<void> {}
  async interrupt(): Promise<void> {}
  async truncate(): Promise<void> {}
  override async close(): Promise<void> {
    this.closed = true;
    await super.close();
  }
}

class FakeRealtimeModel extends RealtimeModel {
  readonly sessions: FakeRealtimeSession[] = [];

  constructor(private readonly name: string) {
    super(CAPABILITIES);
  }
  get model(): string {
    return this.name;
  }
  session(): RealtimeSession {
    const session = new FakeRealtimeSession(this);
    this.sessions.push(session);
    return session;
  }
  async close(): Promise<void> {}
}

describe('RealtimeModelFallbackAdapter in an AgentSession', () => {
  it('binds the AgentSession, fails over without closing the session, and unbinds on close', async () => {
    const primary = new FakeRealtimeModel('primary');
    const backup = new FakeRealtimeModel('backup');
    const adapter = new RealtimeModelFallbackAdapter({ models: [primary, backup] });
    const session = new AgentSession({
      llm: adapter,
      vad: null,
      turnHandling: { turnDetection: null },
    });
    await session.start({ agent: new Agent({ instructions: 'Habla español.' }) });

    const rt = session._activity!.realtimeLLMSession;
    expect(rt).toBeInstanceOf(RealtimeFallbackSession);
    const fallback = rt as RealtimeFallbackSession;
    expect(fallback._agentSession).toBe(session);
    expect(primary.sessions[0]!.instructions).toContain('Habla español.');

    const ev: RealtimeModelError = {
      type: 'realtime_model_error',
      timestamp: Date.now(),
      label: 'primary',
      error: new Error('socket closed'),
      recoverable: false,
    };
    primary.sessions[0]!.emit('error', ev);
    await fallback._swapTask!.result;

    expect(primary.sessions[0]!.closed).toBe(true);
    expect(fallback._active).toBe(backup.sessions[0]);
    expect(backup.sessions[0]!.instructions).toContain('Habla español.');
    expect(adapter.model).toBe('backup');
    // the session keeps running on the backup
    expect(session._activity).toBeDefined();
    expect(session._activity!.realtimeLLMSession).toBe(fallback);

    await session.close();
    expect(fallback._agentSession).toBeUndefined();
    expect(backup.sessions[0]!.closed).toBe(true);
  });
});
