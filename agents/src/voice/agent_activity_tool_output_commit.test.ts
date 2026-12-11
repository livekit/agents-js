// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { AudioFrame } from '@livekit/rtc-node';
import { ReadableStream } from 'node:stream/web';
import { describe, expect, it, vi } from 'vitest';
import { type ChatContext, ChatMessage, FunctionCallOutput } from '../llm/chat_context.js';
import { tool } from '../llm/tool_context.js';
import { FakeSTT } from '../stt/testing/fake_stt.js';
import { Future } from '../utils.js';
import { Agent } from './agent.js';
import type { AgentActivity } from './agent_activity.js';
import { AgentSession } from './agent_session.js';
import { AudioRecognition } from './audio_recognition.js';
import { RUNNING_TOOL_PLACEHOLDER, UNHEARD_RESULTS_NOTE_ID } from './generation.js';
import { AudioOutput } from './io.js';
import { FakeLLM } from './testing/fake_llm.js';

type PostToolContextObservation = {
  canonicalHasToolOutput: boolean;
  preToolSnapshotIsEquivalent: boolean;
};

class ContextInspectingLLM extends FakeLLM {
  agent?: Agent;
  preToolContext?: ChatContext;
  readonly mhmmContexts: ChatContext[] = [];
  readonly postToolInference = new Future<PostToolContextObservation>();

  override chat(options: Parameters<FakeLLM['chat']>[0]) {
    if (
      options.chatCtx.items.some(
        (item) => item.type === 'message' && item.role === 'user' && item.textContent === 'Mhmm',
      )
    ) {
      this.mhmmContexts.push(options.chatCtx.copy());
    }

    const toolOutput = options.chatCtx.items.find(
      (item) => item.type === 'function_call_output' && item.output !== RUNNING_TOOL_PLACEHOLDER,
    );
    if (toolOutput && !this.postToolInference.done) {
      if (!this.agent || !this.preToolContext) {
        throw new Error('tool context snapshots were not initialized');
      }
      const canonicalContext = this.agent.chatCtx;
      this.postToolInference.resolve({
        canonicalHasToolOutput: canonicalContext.items.some(
          (item) => item.type === 'function_call_output' && item.callId === toolOutput.callId,
        ),
        preToolSnapshotIsEquivalent: this.preToolContext.isEquivalent(canonicalContext),
      });
    }
    return super.chat(options);
  }
}

class RecordingLLM extends FakeLLM {
  readonly requests: ChatContext[] = [];

  override chat(options: Parameters<FakeLLM['chat']>[0]) {
    this.requests.push(options.chatCtx.copy());
    // Keep FakeLLM driven by the actual conversation tail; the recorded request retains the note.
    const chatCtx = options.chatCtx.copy();
    chatCtx.items = chatCtx.items.filter((item) => item.id !== UNHEARD_RESULTS_NOTE_ID);
    return super.chat({ ...options, chatCtx });
  }
}

function failedResult(createdAt = Date.now() - 10_000): FunctionCallOutput {
  return FunctionCallOutput.create({
    callId: 'c1',
    output: 'FAILED',
    isError: false,
    createdAt,
  });
}

function cutOffResult(activity: AgentActivity) {
  activity._unheardResults.add([failedResult()]);
  activity._unheardResults.onReplyEnded({
    generatedAt: Date.now() - 5_000,
    text: 'Unfortunately,',
    interrupted: true,
    duplex: false,
  });
}

class ImmediateOutput extends AudioOutput {
  constructor() {
    super(24_000);
  }

  override async captureFrame(frame: AudioFrame): Promise<void> {
    const segmentCount = this.capturedPlayoutSegments;
    await super.captureFrame(frame);
    if (this.capturedPlayoutSegments > segmentCount) {
      this.onPlaybackStarted(Date.now());
    }
  }

  override flush(): void {
    super.flush();
    if (this.pendingPlayoutSegments > 0) {
      this.onPlaybackFinished({ playbackPosition: 0.02, interrupted: false });
    }
  }

  override clearBuffer(): void {
    if (this.pendingPlayoutSegments > 0) {
      this.onPlaybackFinished({ playbackPosition: 0, interrupted: true });
    }
  }
}

class FrameAgent extends Agent {
  constructor() {
    super({
      instructions: 'test',
      tools: {
        lookup: tool({
          description: 'Look up a value',
          execute: async () => 'forecast',
        }),
      },
    });
  }

  override async ttsNode(): Promise<ReadableStream<AudioFrame>> {
    return new ReadableStream<AudioFrame>({
      start(controller) {
        controller.enqueue(new AudioFrame(new Int16Array(480), 24_000, 1, 480));
        controller.close();
      },
    });
  }
}

describe('AgentActivity tool output commit ordering', () => {
  it('stops adding the pipeline note on the fourth user turn', async () => {
    const llm = new RecordingLLM();
    const session = new AgentSession({ llm, vad: null, turnHandling: { turnDetection: null } });
    session.output.setAudioEnabled(false);
    session.output.setTranscriptionEnabled(false);
    await session.start({ agent: new Agent({ instructions: 'test' }) });
    try {
      cutOffResult(session._activity!);
      for (const userInput of ['Reschedule.', 'Tuesday.', 'At ten.', 'Bye.']) {
        await session.run({ userInput }).wait();
      }
      expect(
        llm.requests.map((request) =>
          request.items.some((item) => item.id === UNHEARD_RESULTS_NOTE_ID),
        ),
      ).toEqual([true, true, true, false]);
    } finally {
      await session.close();
    }
  });

  it('does not make a discarded preemptive reply leave a note', async () => {
    const llm = new FakeLLM();
    const agent = new Agent({ instructions: 'test' });
    const session = new AgentSession({ llm, vad: null, turnHandling: { turnDetection: null } });
    session.output.setAudioEnabled(false);
    session.output.setTranscriptionEnabled(false);
    await session.start({ agent });
    try {
      const activity = session._activity!;
      activity._unheardResults.add([failedResult()]);
      const handle = activity.generateReply({
        userMessage: ChatMessage.create({ role: 'user', content: 'Reschedule.' }),
        chatCtx: agent.chatCtx.copy(),
        scheduleSpeech: false,
      });
      handle._cancel();
      await expect.poll(() => handle._tasks.every((task) => task.done)).toBe(true);
      expect(activity._unheardResults.note()).toBeUndefined();
    } finally {
      await session.close();
    }
  });

  it('adds a cut-off-result note only to the next pipeline request', async () => {
    const llm = new RecordingLLM();
    const session = new AgentSession({ llm, vad: null, turnHandling: { turnDetection: null } });
    session.output.setAudioEnabled(false);
    session.output.setTranscriptionEnabled(false);
    await session.start({ agent: new Agent({ instructions: 'test' }) });
    try {
      cutOffResult(session._activity!);
      await session.run({ userInput: 'Reschedule.' }).wait();
      expect(llm.requests).toHaveLength(1);
      const note = llm.requests[0]!.items.find((item) => item.id === UNHEARD_RESULTS_NOTE_ID);
      expect(note?.type === 'message' ? note.textContent : '').toContain(
        'They heard up to: "Unfortunately,"',
      );
      expect(
        session.history.items.some(
          (item) => item.type === 'message' && item.textContent?.includes('may not have told'),
        ),
      ).toBe(false);
    } finally {
      await session.close();
    }
  });

  it('removes the note from a tool continuation after the reply told the result', async () => {
    const llm = new RecordingLLM([
      {
        input: 'Reschedule.',
        content: 'It failed. Let me check Thursday.',
        toolCalls: [{ name: 'check_thursday', args: {} }],
      },
      { input: '"free"', content: 'Thursday is free.' },
    ]);
    const session = new AgentSession({ llm, vad: null, turnHandling: { turnDetection: null } });
    session.output.setAudioEnabled(false);
    session.output.setTranscriptionEnabled(false);
    await session.start({
      agent: new Agent({
        instructions: 'test',
        tools: {
          check_thursday: tool({
            description: 'Check Thursday.',
            execute: async () => 'free',
          }),
        },
      }),
    });
    try {
      cutOffResult(session._activity!);
      await session.run({ userInput: 'Reschedule.' }).wait();
      expect(llm.requests).toHaveLength(2);
      expect(llm.requests[0]!.items.some((item) => item.id === UNHEARD_RESULTS_NOTE_ID)).toBe(true);
      expect(llm.requests[1]!.items.some((item) => item.id === UNHEARD_RESULTS_NOTE_ID)).toBe(
        false,
      );
    } finally {
      await session.close();
    }
  });

  it('ends active speech after entering the tool-call thinking state', async () => {
    const llm = new FakeLLM([
      {
        input: 'look it up',
        content: 'Let me check.',
        toolCalls: [{ name: 'lookup', args: {} }],
      },
      { input: '"forecast"', content: 'The forecast is clear.' },
    ]);
    const session = new AgentSession({ llm, stt: new FakeSTT() });
    session.output.audio = new ImmediateOutput();
    const speechEndStates: string[] = [];
    const onEndOfAgentSpeech = AudioRecognition.prototype.onEndOfAgentSpeech;
    const speechEndSpy = vi
      .spyOn(AudioRecognition.prototype, 'onEndOfAgentSpeech')
      .mockImplementation(async function (this: AudioRecognition, ignoreUntil: number) {
        speechEndStates.push(session.agentState);
        await onEndOfAgentSpeech.call(this, ignoreUntil);
      });

    await session.start({ agent: new FrameAgent() });
    try {
      const speech = session.generateReply({ userInput: 'look it up' });
      await speech.waitForPlayout();

      expect(speechEndStates[0]).toBe('thinking');
      expect(speechEndStates.slice(1).every((state) => state === 'listening')).toBe(true);
    } finally {
      speechEndSpy.mockRestore();
      await session.close();
    }
  });

  it('invalidates a stale preemptive generation when late EOU interrupts the post-tool reply', async () => {
    const llm = new ContextInspectingLLM([
      {
        input: 'find loads',
        toolCalls: [{ name: 'lookup_loads', args: {} }],
      },
      { input: 'Mhmm', content: 'Let me check.' },
      { input: '"no loads"', content: 'No loads were found.', duration: 1_000 },
    ]);
    const toolStarted = new Future<void>();
    const releaseTool = new Future<void>();
    const agent: Agent = new Agent({
      instructions: 'test',
      tools: {
        lookup_loads: tool({
          description: 'Look up available loads',
          execute: async () => {
            llm.preToolContext = agent.chatCtx.copy();
            toolStarted.resolve();
            await releaseTool.await;
            return 'no loads';
          },
        }),
      },
    });
    llm.agent = agent;

    const session = new AgentSession({ llm });
    session.output.setAudioEnabled(false);
    session.output.setTranscriptionEnabled(false);

    await session.start({ agent });
    try {
      const speech = session.generateReply({ userInput: 'find loads' });
      await toolStarted.await;

      const activity = session._activity as unknown as {
        _currentSpeech?: unknown;
        onPreemptiveGeneration: (info: {
          newTranscript: string;
          transcriptConfidence: number;
          startedSpeakingAt?: number;
        }) => void;
        userTurnCompleted: (info: {
          newTranscript: string;
          transcriptConfidence: number;
          skipReply: boolean;
        }) => Promise<void>;
      };
      await vi.waitFor(() => expect(activity._currentSpeech).toBeUndefined());
      activity.onPreemptiveGeneration({
        newTranscript: 'Mhmm',
        transcriptConfidence: 0.9,
      });
      await vi.waitFor(() => expect(llm.mhmmContexts).toHaveLength(1));

      releaseTool.resolve();
      const observation = await llm.postToolInference.await;

      expect(llm.preToolContext?.items.some((item) => item.type === 'function_call')).toBe(true);
      expect(observation.canonicalHasToolOutput).toBe(true);
      expect(observation.preToolSnapshotIsEquivalent).toBe(false);

      await vi.waitFor(() => expect(activity._currentSpeech).toBeDefined());
      await activity.userTurnCompleted({
        newTranscript: 'Mhmm',
        transcriptConfidence: 0.9,
        skipReply: false,
      });
      await vi.waitFor(() => expect(llm.mhmmContexts).toHaveLength(2));

      const staleOutput = llm.mhmmContexts[0]!.items.find(
        (item) => item.type === 'function_call_output',
      );
      const regeneratedOutput = llm.mhmmContexts[1]!.items.find(
        (item) => item.type === 'function_call_output',
      );
      expect(staleOutput?.output).toBe(RUNNING_TOOL_PLACEHOLDER);
      expect(regeneratedOutput?.output).toBe('"no loads"');

      await speech.waitForPlayout();

      const toolCall = agent.chatCtx.items.find((item) => item.type === 'function_call');
      const toolOutputs = agent.chatCtx.items.filter(
        (item) => item.type === 'function_call_output' && item.callId === toolCall?.callId,
      );
      expect(toolCall).toBeDefined();
      expect(toolOutputs).toHaveLength(1);
      expect(agent.chatCtx.items.indexOf(toolOutputs[0]!)).toBeGreaterThan(
        agent.chatCtx.items.indexOf(toolCall!),
      );
    } finally {
      await session.close();
    }
  });
});
