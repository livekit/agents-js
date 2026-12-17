// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest';
import { AgentHandoffItem } from '../llm/chat_context.js';
import { Future, type Task } from '../utils.js';
import { Agent } from './agent.js';
import { AgentActivity, type ReusableResources } from './agent_activity.js';
import { AgentSession } from './agent_session.js';
import { FakeLLM } from './testing/fake_llm.js';

function createFakeLock() {
  return {
    lock: vi.fn(async () => () => {}),
  };
}

function createFakeSession() {
  return {
    activityLock: createFakeLock(),
    rootSpanContext: undefined,
    agent: undefined,
    activity: undefined,
    nextActivity: undefined,
    _globalRunState: undefined,
    _conversationItemAdded: vi.fn(),
    logger: {
      debug: vi.fn(),
      warn: vi.fn(),
    },
    interruptionDetection: undefined,
    turnDetection: undefined,
    vad: undefined,
    stt: undefined,
    llm: undefined,
    tts: undefined,
    useTtsAlignedTranscript: false,
    _input: {},
  } as unknown as AgentSession;
}

describe('AgentSession reusable resources handoff', () => {
  it('runs onExit once when the session closes during a handoff', async () => {
    const exitStarted = new Future<void>();
    const releaseExit = new Future<void>();
    const onExit = vi.fn(async () => {
      exitStarted.resolve();
      await releaseExit.await;
    });
    const departingAgent = Agent.create({ instructions: 'old agent', onExit });
    const session = new AgentSession({
      llm: new FakeLLM(),
      vad: null,
      turnHandling: { turnDetection: null },
    });
    await session.start({ agent: departingAgent });
    const departingActivity = session._activity!;
    session.updateAgent(new Agent({ instructions: 'new agent' }));
    const handoff = (session as unknown as { updateActivityTask?: Task<void> }).updateActivityTask;
    expect(handoff).toBeDefined();

    try {
      await exitStarted.await;
      // resolve() doesn't yield, so this drain queues before the handoff's close.
      // The drain inside session.close() then queues behind that close.
      releaseExit.resolve();
      await departingActivity.drain();
      await session.close();
    } finally {
      releaseExit.resolve();
      await handoff!.result;
      await session.close();
    }

    expect(onExit).toHaveBeenCalledOnce();
  });

  it('passes reusable resources from drain into the next resumed activity', async () => {
    const resources: ReusableResources = {
      sttPipeline: { close: vi.fn(async () => {}) } as any,
    };
    const previousAgent = new Agent({ instructions: 'old' });
    const nextAgent = new Agent({ instructions: 'new' });
    const previousActivity = {
      agent: previousAgent,
      blockNewTurns: vi.fn(),
      drain: vi.fn(async () => resources),
      close: vi.fn(async () => {}),
    };
    const nextActivity = {
      agent: nextAgent,
      resume: vi.fn(async () => {}),
      attachAudioInput: vi.fn(),
      _onEnterTask: undefined,
    };
    nextAgent._agentActivity = nextActivity as any;

    const session = createFakeSession();
    (session as any).activity = previousActivity as any;

    await AgentSession.prototype._updateActivity.call(session, nextAgent, {
      newActivity: 'resume',
      waitOnEnter: false,
    });

    // the handoff runs under an update_agent span: drain and resume are parented to it
    expect(previousActivity.drain).toHaveBeenCalledWith({
      newActivity: nextActivity,
      traceContext: expect.anything(),
    });
    expect(nextActivity.resume).toHaveBeenCalledWith({
      reuseResources: resources,
      traceContext: expect.anything(),
    });
  });

  it('cleans up reusable resources if the next activity fails to start', async () => {
    const closeFn = vi.fn(async () => {});
    const resources: ReusableResources = {
      sttPipeline: { close: closeFn } as any,
    };
    const previousAgent = new Agent({ instructions: 'old' });
    const nextAgent = new Agent({ instructions: 'new' });
    const previousActivity = {
      agent: previousAgent,
      blockNewTurns: vi.fn(),
      drain: vi.fn(async () => resources),
      close: vi.fn(async () => {}),
    };
    const nextActivity = {
      agent: nextAgent,
      resume: vi.fn(async () => {
        throw new Error('resume failed');
      }),
      attachAudioInput: vi.fn(),
      _onEnterTask: undefined,
    };
    nextAgent._agentActivity = nextActivity as any;

    const session = createFakeSession();
    (session as any).activity = previousActivity as any;

    await expect(
      AgentSession.prototype._updateActivity.call(session, nextAgent, {
        newActivity: 'resume',
        waitOnEnter: false,
      }),
    ).rejects.toThrow('resume failed');

    expect(closeFn).toHaveBeenCalledTimes(1);
  });

  it('does not cleanup reusable resources after the next activity starts successfully', async () => {
    const closeFn = vi.fn(async () => {});
    const resources: ReusableResources = {
      sttPipeline: { close: closeFn } as any,
    };
    const previousAgent = new Agent({ instructions: 'old' });
    const nextAgent = new Agent({ instructions: 'new' });
    const previousActivity = {
      agent: previousAgent,
      blockNewTurns: vi.fn(),
      drain: vi.fn(async () => resources),
      close: vi.fn(async () => {}),
    };
    const nextActivity = {
      agent: nextAgent,
      resume: vi.fn(async () => {}),
      attachAudioInput: vi.fn(() => {
        throw new Error('attach failed');
      }),
      _onEnterTask: undefined,
    };
    nextAgent._agentActivity = nextActivity as any;

    const session = createFakeSession();
    (session as any).activity = previousActivity as any;
    (session as any)._input = { audio: { stream: {} } } as any;

    await expect(
      AgentSession.prototype._updateActivity.call(session, nextAgent, {
        newActivity: 'resume',
        waitOnEnter: false,
      }),
    ).rejects.toThrow('attach failed');

    expect(nextActivity.resume).toHaveBeenCalledWith({
      reuseResources: resources,
      traceContext: expect.anything(),
    });
    // pipeline was already transferred, so cleanup should NOT have been called
    expect(closeFn).not.toHaveBeenCalled();
  });

  it('skips detach when the same activity object is reused', async () => {
    const agent = new Agent({ instructions: 'same' });
    const activity = {
      agent,
      drain: vi.fn(async () => undefined),
      close: vi.fn(async () => {}),
      pause: vi.fn(async () => undefined),
      resume: vi.fn(async () => {}),
      attachAudioInput: vi.fn(),
      _onEnterTask: undefined,
    };
    agent._agentActivity = activity as any;

    const session = createFakeSession();
    (session as any).activity = activity as any;

    await AgentSession.prototype._updateActivity.call(session, agent, {
      newActivity: 'resume',
      waitOnEnter: false,
    });

    expect(activity.drain).not.toHaveBeenCalled();
    expect(activity.pause).not.toHaveBeenCalled();
    expect(activity.resume).toHaveBeenCalledWith({
      reuseResources: undefined,
      traceContext: expect.anything(),
    });
  });

  it('emits ConversationItemAdded with an AgentHandoffItem on handoff', async () => {
    const previousAgent = new Agent({ instructions: 'old' });
    const nextAgent = new Agent({ instructions: 'new' });
    const previousActivity = {
      agent: previousAgent,
      blockNewTurns: vi.fn(),
      drain: vi.fn(async () => undefined),
      close: vi.fn(async () => {}),
    };
    const nextActivity = {
      agent: nextAgent,
      resume: vi.fn(async () => {}),
      attachAudioInput: vi.fn(),
      _onEnterTask: undefined,
    };
    nextAgent._agentActivity = nextActivity as any;

    const session = createFakeSession();
    (session as any).activity = previousActivity as any;

    await AgentSession.prototype._updateActivity.call(session, nextAgent, {
      newActivity: 'resume',
      waitOnEnter: false,
    });

    expect((session as any)._conversationItemAdded).toHaveBeenCalledOnce();
    const item = (session as any)._conversationItemAdded.mock.calls[0][0];
    expect(item).toBeInstanceOf(AgentHandoffItem);
    expect(item.oldAgentId).toBe(previousAgent.id);
    expect(item.newAgentId).toBe(nextAgent.id);
  });

  it('skips starting a new activity while the session is closing', async () => {
    const previousAgent = new Agent({ instructions: 'old' });
    const nextAgent = new Agent({ instructions: 'new' });
    const previousActivity = {
      agent: previousAgent,
      blockNewTurns: vi.fn(),
      drain: vi.fn(async () => undefined),
      close: vi.fn(async () => {}),
    };

    const startSpy = vi.spyOn(AgentActivity.prototype, 'start').mockResolvedValue(undefined);

    try {
      const session = createFakeSession();
      (session as any).activity = previousActivity as any;
      (session as any).closing = true;

      await AgentSession.prototype._updateActivity.call(session, nextAgent, {
        newActivity: 'start',
        waitOnEnter: false,
      });

      expect(previousActivity.drain).not.toHaveBeenCalled();
      expect(previousActivity.close).not.toHaveBeenCalled();
      expect(startSpy).not.toHaveBeenCalled();
      expect((session as any).activity).toBe(previousActivity);
      expect((session as any).nextActivity).toBeUndefined();
    } finally {
      startSpy.mockRestore();
    }
  });
});
