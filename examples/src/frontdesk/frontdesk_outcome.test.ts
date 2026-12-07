// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { type JobContext, Tagger, llm, log, runWithJobContextAsync, voice } from '@livekit/agents';
import { afterEach, expect, it, vi } from 'vitest';
import { createAvailableSlot, getUniqueHash } from './calendar_api.js';
import frontdesk, { type Userdata } from './frontdesk_agent.js';

const { mockModel, releaseConnections } = vi.hoisted(() => {
  const releaseConnections = vi.fn(async () => {});
  return {
    releaseConnections,
    mockModel: async () => {
      const { EventEmitter } = await import('node:events');
      return class extends EventEmitter {
        capabilities = {};
        async close(): Promise<void> {}
        releaseIdleConnections = releaseConnections;
      };
    },
  };
});

vi.mock('@livekit/agents-plugin-deepgram', async () => ({ STT: await mockModel() }));
vi.mock('@livekit/agents-plugin-elevenlabs', async () => ({ TTS: await mockModel() }));
vi.mock('@livekit/agents-plugin-openai', async () => ({ LLM: await mockModel() }));
vi.mock('@livekit/noise-cancellation-node', () => ({
  BackgroundVoiceCancellation: () => undefined,
}));

// Load the internal finalizer without pulling agents sources into the examples TypeScript build.
const lifecyclePath = '../../../agents/src/job_lifecycle.js';
const { finalizeSession } = (await import(/* @vite-ignore */ lifecyclePath)) as {
  finalizeSession: (
    ctx: JobContext,
    onSessionEnd: typeof frontdesk.onSessionEnd,
    sessionEndTimeout: number,
    logger: ReturnType<typeof log>,
  ) => Promise<void>;
};

afterEach(() => {
  releaseConnections.mockClear();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each([
  { booked: true, tag: 'lk.success', reason: undefined },
  { booked: false, tag: 'lk.fail', reason: 'Appointment was not booked' },
])('records $tag before reporting the frontdesk session', async ({ booked, tag, reason }) => {
  vi.stubEnv('CAL_API_KEY', undefined);
  vi.spyOn(voice.AgentSession.prototype, 'say').mockImplementation(() => {
    const greeting = voice.SpeechHandle.create();
    greeting._markDone();
    return greeting;
  });

  const tagger = new Tagger();
  const report = vi.fn<(tags: Set<string>, reason?: string) => void>();
  const ctx = {
    tagger,
    job: { id: 'frontdesk-test', agentName: 'frontdesk', enableRecording: false },
    simulationContext: () => undefined,
    _initRecording: async () => {},
    _onSessionEnd: async () => {
      report(tagger.tags, tagger.outcomeReason);
    },
  } as unknown as JobContext;

  try {
    await runWithJobContextAsync(ctx, () => frontdesk.entry(ctx));
    const session = ctx._primaryAgentSession as voice.AgentSession<Userdata>;
    if (booked) {
      const slot = createAvailableSlot(new Date('2026-12-08T10:00:00Z'), 30);
      vi.spyOn(session.userData.cal, 'listAvailableSlots').mockResolvedValue([slot]);
      const bookAppointment = vi.spyOn(session.userData.cal, 'scheduleAppointment');
      const tools = (session.currentAgent as voice.Agent<Userdata>).toolCtx;

      const runTool = async (name: string, args: Record<string, string>) => {
        const tool = tools.getFunctionTool(name);
        if (!tool) throw new Error(`Missing frontdesk tool ${name}`);
        const call = llm.FunctionCall.create({ name, callId: name, args: JSON.stringify(args) });
        const ctx = new voice.RunContext(session, voice.SpeechHandle.create(), call);
        await tool.execute(args, {
          ctx,
          toolCallId: call.callId,
          abortSignal: new AbortController().signal,
        });
      };

      await runTool('listAvailableSlots', { range: 'default' });
      await runTool('scheduleAppointment', { slotId: getUniqueHash(slot) });
      expect(bookAppointment).toHaveBeenCalledExactlyOnceWith({
        startTime: slot.startTime,
        attendeeEmail: 'user@example.com',
      });
    }
    expect(tagger.tags.size).toBe(0);

    await finalizeSession(ctx, frontdesk.onSessionEnd, 1_000, log());

    expect(report).toHaveBeenCalledExactlyOnceWith(new Set([tag]), reason);
    expect(releaseConnections).toHaveBeenCalledOnce();
  } finally {
    await ctx._primaryAgentSession?.close();
  }
});
