// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0

/** AgentActivity wiring for `RealtimeModelFallbackAdapter`. */
import type { AudioFrame } from '@livekit/rtc-node';
import { describe, expect, it } from 'vitest';
import { ChatContext } from '../llm/chat_context.js';
import {
  type GenerationCreatedEvent,
  type InputTranscriptionCompleted,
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
  closingTranscript?: InputTranscriptionCompleted;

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
    if (this.closingTranscript) {
      this.emit('input_audio_transcription_completed', this.closingTranscript);
    }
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

function userLines(chatCtx: ChatContext): (string | undefined)[] {
  return chatCtx.items
    .filter((item) => item.type === 'message' && item.role === 'user')
    .map((item) => item.textContent);
}

describe('Realtime models in an AgentSession', () => {
  it('keeps a turn still open when the session closes in the history', async () => {
    const model = new FakeRealtimeModel('primary');
    const session = new AgentSession({
      llm: model,
      vad: null,
      turnHandling: { turnDetection: null },
    });
    await session.start({ agent: new Agent({ instructions: 'test' }) });
    model.sessions[0]!.closingTranscript = {
      itemId: 'item_open_at_close',
      transcript: 'thank you, take care',
      isFinal: true,
    };

    await session.close();

    expect(userLines(session.history)).toEqual(['thank you, take care']);
  });

  it('replays a turn finalized while swapping into the next model', async () => {
    const primary = new FakeRealtimeModel('primary');
    const backup = new FakeRealtimeModel('backup');
    const adapter = new RealtimeModelFallbackAdapter({ models: [primary, backup] });
    const session = new AgentSession({
      llm: adapter,
      vad: null,
      turnHandling: { turnDetection: null },
    });
    await session.start({ agent: new Agent({ instructions: 'test' }) });
    primary.sessions[0]!.closingTranscript = {
      itemId: 'item_open_at_swap',
      transcript: 'thank you, take care',
      isFinal: true,
    };

    await adapter.restartSession({ switchModel: true });

    expect(userLines(session.history)).toEqual(['thank you, take care']);
    expect(userLines(backup.sessions[0]!.chatCtx)).toEqual(['thank you, take care']);
    await session.close();
  });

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
