// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0

/**
 * Ported from Python `tests/test_amd_detector.py`, from
 * `test_menu_is_observability_only_and_dtmf_tool_is_temporary` through
 * `test_dtmf_tool_propagates_cancelled_publish`.
 */
import {
  AudioFrame,
  ParticipantKind,
  RemoteParticipant,
  RoomEvent,
  TrackKind,
} from '@livekit/rtc-node';
import { EventEmitter } from 'node:events';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { sendDtmfEvents } from '../../beta/tools/send_dtmf.js';
import { ChatContext, ChatMessage } from '../../llm/chat_context.js';
import type { LLMStream } from '../../llm/llm.js';
import { ToolError, ToolResult, handoff, tool } from '../../llm/tool_context.js';
import { FakeSTT } from '../../stt/testing/fake_stt.js';
import { SynthesizeStream, TTS } from '../../tts/tts.js';
import { type APIConnectOptions, DEFAULT_API_CONNECT_OPTIONS } from '../../types.js';
import { Event, Future, delay } from '../../utils.js';
import { Agent, AgentTask } from '../agent.js';
import type { AgentActivity } from '../agent_activity.js';
import { AgentSession } from '../agent_session.js';
import {
  AgentSessionEventTypes,
  type FunctionToolsExecutedEvent,
  type SpeechCreatedEvent,
  type UserTurnExceededEvent,
  createAgentFalseInterruptionEvent,
  createUserTurnExceededEvent,
} from '../events.js';
import { SpeechHandle } from '../speech_handle.js';
import { FakeLLM } from '../testing/fake_llm.js';
import {
  ClassifierLLM,
  CustomerAgent,
  FakeAudioOutput,
  FakeTTS,
  RecordingLLM,
  agentSaid,
  agentSpeech,
  commit,
  commitTurn,
  dtmfCalls,
  dtmfExecuted,
  endOfTurn,
  eventually,
  internals,
  nextDeadline,
  running,
  speechEnded,
  speechStarted,
  waitFor,
} from './amd_test_utils.js';
import { AGENT_REPLY } from './chat_context.js';
import { AMD, DEFAULT_IVR_INSTRUCTIONS, DEFAULT_SCREENING_INSTRUCTIONS } from './detector.js';
import {
  AMDCategory,
  type AMDCompletedEvent,
  AMDLifecycle,
  type AMDMenuObservedEvent,
  type AMDPredictionEvent,
  AMDReason,
} from './events.js';
import { CLASSIFY_PROMPT } from './inference.js';

const jobContext = vi.hoisted(() => ({ current: undefined as unknown }));

// `sendDtmfEvents` reads the job room when the session has no room IO; Python patches it
vi.mock('../../job.js', async (importOriginal) => {
  const actual = await importOriginal<{ getJobContext: (required?: boolean) => unknown }>();
  return {
    ...actual,
    getJobContext: vi.fn((required = true) =>
      jobContext.current !== undefined ? jobContext.current : actual.getJobContext(required),
    ),
  };
});

/** Use a fake job room for `sendDtmfEvents`. Set it after start: AgentSession reads the job. */
function useJobRoom(publishDtmf: (code: number, digit: string) => Promise<void>): void {
  jobContext.current = {
    room: { localParticipant: { publishDtmf } },
    simulationContext: () => undefined,
  };
  onTestFinished(() => {
    jobContext.current = undefined;
  });
}

/** Call `sendDtmfEvents` directly, with a session whose room IO publishes the digits. */
function sendDtmf(
  events: string[],
  publishDtmf: (code: number, digit: string) => Promise<void>,
  abortSignal: AbortSignal = new AbortController().signal,
): Promise<unknown> {
  const session = { _roomIO: { rtcRoom: { localParticipant: { publishDtmf } } } };
  return sendDtmfEvents.execute({ events } as never, {
    ctx: { session } as never,
    toolCallId: 'dtmf',
    abortSignal,
  });
}

/** Long virtual-time waits run on fake timers that also follow real time. */
function useVirtualTime(): void {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'],
    shouldAdvanceTime: true,
  });
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

interface ActivityInternals {
  _authorizationPaused: boolean;
  _currentSpeech: SpeechHandle | undefined;
  speechQueue: { size(): number };
  falseInterruptionPending: boolean;
}

function activityOf(session: AgentSession): AgentActivity & ActivityInternals {
  return session._activity as unknown as AgentActivity & ActivityInternals;
}

function openingOf(detector: AMD): SpeechHandle | undefined {
  return (detector as unknown as { opening: SpeechHandle | undefined }).opening;
}

/** Python `activity._no_pending_speech`. */
function noPendingSpeech(session: AgentSession): boolean {
  const activity = activityOf(session);
  return (
    activity.speechQueue.size() === 0 &&
    (activity._currentSpeech === undefined || activity._currentSpeech.done())
  );
}

/** A classifier that remembers each turn's stream, so a test can see a cancelled request. */
class TrackingClassifier extends ClassifierLLM {
  readonly streams = new Map<number, LLMStream>();

  override chat(options: Parameters<ClassifierLLM['chat']>[0]): LLMStream {
    const before = new Map(this.responses);
    const stream = super.chat(options);
    for (const [turnId, response] of this.responses) {
      if (before.get(turnId) !== response) {
        this.streams.set(turnId, stream);
      }
    }
    return stream;
  }

  /** Python `classifier.responses[turn_id].cancelled()`: the request was closed unanswered. */
  cancelled(turnId: number): boolean {
    const stream = this.streams.get(turnId) as unknown as {
      abortController: AbortController;
    };
    return stream.abortController.signal.aborted;
  }
}

class SlowSynthesizeStream extends SynthesizeStream {
  label = 'slow-tts.stream';

  constructor(
    tts: SlowTTS,
    connOptions: APIConnectOptions,
    private readonly audioDuration: number,
    private readonly startDelay: number | undefined,
  ) {
    super(tts, connOptions);
  }

  protected async run(): Promise<void> {
    let text = '';
    for await (const chunk of this.input) {
      if (typeof chunk === 'string') {
        text += chunk;
      }
    }
    if (this.startDelay !== undefined) {
      await delay(this.startDelay, { signal: this.abortSignal }).catch(() => undefined);
    }
    if (!text || this.abortSignal.aborted) {
      return;
    }
    const sampleRate = 24_000;
    const samples = Math.round((sampleRate * this.audioDuration) / 1000);
    this.queue.put({
      requestId: 'slow',
      segmentId: 'slow',
      final: true,
      frame: new AudioFrame(new Int16Array(samples), sampleRate, 1, samples),
    });
  }
}

/** Python `FakeTTS.update_options(fake_audio_duration=..., fake_timeout=...)`. */
class SlowTTS extends TTS {
  label = 'slow-tts';

  constructor(
    private readonly audioDuration: number,
    private readonly startDelay: number | undefined,
  ) {
    super(24_000, 1, { streaming: true });
  }

  synthesize(): never {
    throw new Error('streaming only');
  }

  stream(options?: { connOptions?: APIConnectOptions }): SynthesizeStream {
    return new SlowSynthesizeStream(
      this,
      options?.connOptions ?? DEFAULT_API_CONNECT_OPTIONS,
      this.audioDuration,
      this.startDelay,
    );
  }
}

interface FakePublication {
  sid: string;
  kind: TrackKind;
  subscribed: boolean;
  track: object | undefined;
}

/** A remote participant that passes `instanceof RemoteParticipant`. */
function fakeParticipant({
  kind = ParticipantKind.STANDARD,
  attributes = {},
  publications = [],
}: {
  kind?: ParticipantKind;
  attributes?: Record<string, string>;
  publications?: FakePublication[];
}): RemoteParticipant {
  const participant = Object.create(RemoteParticipant.prototype) as RemoteParticipant;
  Object.defineProperties(participant, {
    identity: { value: 'callee', writable: true },
    kind: { value: kind, writable: true },
    attributes: { value: attributes, writable: true },
    trackPublications: {
      value: new Map(publications.map((publication) => [publication.sid, publication])),
      writable: true,
    },
  });
  return participant;
}

class FakeRoom extends EventEmitter {
  isConnected = true;
  localParticipant = undefined;
  readonly remoteParticipants = new Map<string, RemoteParticipant>();
}

/** Start a manual-turn session with `room` as its room IO. */
async function sessionWithRoom(room: FakeRoom): Promise<{
  session: AgentSession;
  setParticipant: ReturnType<typeof vi.fn>;
}> {
  const session = new AgentSession({
    llm: new FakeLLM(),
    turnHandling: { turnDetection: 'manual' },
  });
  await session.start({ agent: new Agent({ instructions: 'Hello' }) });
  const setParticipant = vi.fn();
  session._roomIO = { rtcRoom: room, setParticipant } as never;
  return { session, setParticipant };
}

async function closeSessionWithRoom(session: AgentSession): Promise<void> {
  session._roomIO = undefined;
  await session.close();
}

function amdListeners(detector: AMD): Array<(...args: never[]) => void> {
  const amd = detector as unknown as Record<string, (...args: never[]) => void>;
  return [amd.onUserStateChanged!, amd.onUserInputTranscribed!];
}

describe('AMD lifecycle', () => {
  it('menu is observability only and dtmf tool is temporary', async () => {
    const { detector, session, classifier, model } = await running();
    const menus: AMDMenuObservedEvent[] = [];
    detector.on('amd_menu_observed', (event) => menus.push(event));
    const hooks = (await commit(detector, session, classifier))!;
    classifier.prediction(1, AMDCategory.MACHINE_IVR);
    const context = new ChatContext();
    expect(await hooks.shouldReply(context)).toBe(true);
    const before = session.currentAgent.toolCtx;
    const tools = hooks.onReplyGeneration(before);
    expect(tools.hasTool('send_dtmf_events')).toBe(true);
    expect(session.currentAgent.toolCtx.equals(before)).toBe(true);
    expect(before.hasTool('send_dtmf_events')).toBe(false);
    const response = await classifier.menuRequests.get();
    response.resolve(
      JSON.stringify({
        menu: 'Choose a department',
        options: [{ label: 'Billing', dtmf: '1' }],
      }),
    );
    await eventually(() => menus.length === 1);
    expect(menus[0]!.options[0]!.dtmf).toBe('1');
    expect(model.calls.empty).toBe(true);
    expect(noPendingSpeech(session)).toBe(true);
    expect(internals(detector)._state).toBe(AMDCategory.MACHINE_IVR);
  });

  it.each([AMDCategory.HUMAN, AMDCategory.MACHINE_UNAVAILABLE])(
    'terminal result completes once and releases turn hooks (%s)',
    async (category) => {
      const { detector, session, classifier } = await running();
      expect(session._turnHooks).toBeDefined();
      const events: AMDCompletedEvent[] = [];
      detector.on('amd_completed', (event) => events.push(event));
      const first = detector.execute();
      const second = detector.execute();
      const hooks = (await commit(detector, session, classifier))!;
      classifier.prediction(1, category);
      const [a, b] = await waitFor(Promise.all([first, second]));
      expect(a).toBe(b);
      expect(a.reason).toBe(AMDReason.FINISHED);
      expect(events).toHaveLength(1);
      expect(session.amd).toBeNull();
      expect(session._turnHooks).toBeUndefined();
      expect(activityOf(session)._authorizationPaused).toBe(false);
      expect(internals(detector).tasks.size).toBe(0);
      const [onUserStateChanged, onUserInputTranscribed] = amdListeners(detector);
      expect(session.listeners(AgentSessionEventTypes.UserStateChanged)).not.toContain(
        onUserStateChanged,
      );
      expect(session.listeners(AgentSessionEventTypes.UserInputTranscribed)).not.toContain(
        onUserInputTranscribed,
      );
      expect(await hooks.shouldReply(new ChatContext())).toBe(category === AMDCategory.HUMAN);
      await detector.aclose();
      expect(events).toHaveLength(1);
    },
  );

  it.each([
    [AMDCategory.MACHINE_SCREENING, 'screeningInstructions'],
    [AMDCategory.MACHINE_VM, 'voicemailInstructions'],
    [AMDCategory.MACHINE_IVR, 'ivrInstructions'],
  ] as const)(
    'stage without instructions completes without a reply (%s)',
    async (category, option) => {
      const { detector, session, classifier, model } = await running({ [option]: null });
      await commit(detector, session, classifier, { reply: true });
      classifier.prediction(1, category);
      const result = await waitFor(detector.execute());
      expect(result.category).toBe(category);
      expect(result.reason).toBe(AMDReason.FINISHED);
      expect(result.lastPrediction?.turnId).toBe(1);
      expect(result.voicemailMessagePlayed).toBe(false);
      await eventually(() => noPendingSpeech(session));
      expect(model.calls.empty).toBe(true);
      expect(classifier.menuRequests.empty).toBe(true);
      expect(session._turnHooks).toBeUndefined();
    },
  );

  it('human instructions null keeps agent instructions', async () => {
    const { detector, session, classifier, model } = await running({ humanInstructions: null });
    const hooks = (await commit(detector, session, classifier))!;
    // voicemail has no likely-human turn, so the first human prediction completes AMD
    classifier.prediction(1, AMDCategory.MACHINE_VM);
    expect(await hooks.shouldReply(new ChatContext())).toBe(true);

    await commit(detector, session, classifier, { reply: true });
    classifier.prediction(2, AMDCategory.HUMAN);
    const call = await model.calls.get();
    const messages = call.chatCtx.items.filter(
      (item): item is ChatMessage => item instanceof ChatMessage,
    );
    expect(messages.some((m) => m.id.startsWith(internals(detector).controlPrefix))).toBe(false);
    expect((await detector.execute()).category).toBe(AMDCategory.HUMAN);
    await eventually(() => noPendingSpeech(session));
  });

  it.each([false, true])(
    'late unavailable does not cancel reply (playback started: %s)',
    async (playbackStarted) => {
      const classifier = new TrackingClassifier();
      const { detector, session, model } = await running({
        classifier,
        inferenceTimeout: 20,
        // Python: tts.update_options(fake_audio_duration=10, fake_timeout=None or 2)
        sessionOptions: { tts: new SlowTTS(10_000, playbackStarted ? undefined : 2_000) },
      });
      await commit(detector, session, classifier);
      classifier.prediction(1, AMDCategory.MACHINE_SCREENING);
      await internals(detector)._shouldReply(1, new ChatContext());

      const activity = activityOf(session);
      await commit(detector, session, classifier, { reply: true });
      await model.calls.get();
      await eventually(() => activity._currentSpeech !== undefined);
      const speech = activity._currentSpeech!;
      if (playbackStarted) {
        await eventually(() => session.agentState === 'speaking');
      } else {
        expect(session.agentState).not.toBe('speaking');
      }

      classifier.prediction(2, AMDCategory.MACHINE_UNAVAILABLE);
      await delay(100);
      expect(classifier.cancelled(2)).toBe(true);
      expect(detector.lifecycle).toBe(AMDLifecycle.ACTIVE);
      expect(internals(detector)._state).toBe(AMDCategory.MACHINE_SCREENING);
      expect(speech.interrupted).toBe(false);
      if (playbackStarted) {
        expect(session.agentState).toBe('speaking');
      } else {
        expect(speech.done()).toBe(false);
      }
    },
  );

  it('cancelled execute waiter does not cancel detection', async () => {
    const { detector, session, classifier } = await running();
    // JS promises cannot be cancelled: an abandoned waiter stands in for a cancelled one
    const abandoned = detector.execute();
    await expect(Promise.race([abandoned, delay(0).then(() => 'abandoned')])).resolves.toBe(
      'abandoned',
    );
    await commit(detector, session, classifier);
    classifier.prediction(1, AMDCategory.HUMAN);
    expect((await waitFor(detector.execute())).category).toBe(AMDCategory.HUMAN);
  });

  it('cancelled reply waiter does not block other turns', async () => {
    const { detector, session, classifier } = await running();
    const amd = internals(detector);
    await commit(detector, session, classifier);
    // JS promises cannot be cancelled: an abandoned waiter stands in for a cancelled one
    void amd._shouldReply(1, new ChatContext());
    const surviving = amd._shouldReply(1, new ChatContext());
    await delay(0);

    await commit(detector, session, classifier);
    let currentDone = false;
    const current = amd._shouldReply(2, new ChatContext()).then((decision) => {
      currentDone = true;
      return decision;
    });
    await waitFor(surviving);
    expect(amd.turns.get(1)!.prediction).toBeNull();
    expect(currentDone).toBe(false);
    classifier.prediction(2, AMDCategory.HUMAN);
    await waitFor(current);
    expect(amd.turns.get(2)!.prediction!.category).toBe(AMDCategory.HUMAN);
  });

  it.each(['cancelled', 'participant_disconnected', 'timeout'])(
    'nonterminal finish releases a waiter without a prediction (%s)',
    async (reason) => {
      // Python uses a 0.03 s hard timeout on virtual time; real time needs room for setup
      const { detector, session, classifier } = await running({
        timeout: 300,
        inferenceTimeout: 1_000,
      });
      const amd = internals(detector);
      const events: AMDPredictionEvent[] = [];
      detector.on('amd_prediction', (event) => events.push(event));
      await commit(detector, session, classifier);
      let waiterDone = false;
      const waiter = amd._shouldReply(1, new ChatContext()).then(() => {
        waiterDone = true;
      });
      await delay(0);
      expect(waiterDone).toBe(false);
      if (reason === 'cancelled') {
        await detector.aclose();
      } else if (reason === 'participant_disconnected') {
        const raw = detector as unknown as {
          participantIdentity: string;
          onDisconnected(participant: { identity: string }): void;
        };
        raw.participantIdentity = 'callee';
        raw.onDisconnected({ identity: 'callee' });
      }
      const result = await waitFor(detector.execute());
      expect(result.reason).toBe(reason);
      expect(result.category).toBe(AMDCategory.UNCERTAIN);
      await waitFor(waiter);
      expect(amd.turns.get(1)!.prediction).toBeNull();
      expect(events).toEqual([]);
      expect(nextDeadline(detector)).toBeUndefined();
    },
  );

  it('empty turn does not cancel a pending terminal prediction', async () => {
    const { detector, session, classifier } = await running();
    await commit(detector, session, classifier);
    commitTurn(detector, endOfTurn(''));
    expect(internals(detector).turns.get(2)!.prediction).toBeNull();
    classifier.prediction(1, AMDCategory.HUMAN);
    const result = await waitFor(detector.execute());
    expect(result.lastPrediction).not.toBeNull();
    expect(result.lastPrediction!.turnId).toBe(1);
    expect(result.category).toBe(AMDCategory.HUMAN);
  });

  it('completion is forwarded to session observability', async () => {
    const { detector, session, classifier } = await running();
    const host = { _onAmdPrediction: vi.fn(), _onAmdCompleted: vi.fn() };
    const withHost = session as unknown as { sessionHost?: typeof host };
    withHost.sessionHost = host;
    try {
      await commit(detector, session, classifier);
      classifier.prediction(1, AMDCategory.HUMAN);
      const result = await waitFor(detector.execute());
      expect(host._onAmdCompleted).toHaveBeenCalledExactlyOnceWith(result);
    } finally {
      withHost.sessionHost = undefined;
    }
  });

  it('failing completion listener does not block session close', async () => {
    const { detector, session } = await running();
    const host = { _onAmdPrediction: vi.fn(), _onAmdCompleted: vi.fn() };
    const withHost = session as unknown as { sessionHost?: typeof host };
    withHost.sessionHost = host;
    detector.on('amd_completed', () => {
      throw new TypeError('listener bug');
    });
    try {
      await waitFor(session.close());
      const result = await detector.execute();
      expect(result.reason).toBe(AMDReason.CANCELLED);
      expect(host._onAmdCompleted).toHaveBeenCalledExactlyOnceWith(result);
      expect(session.amd).toBeNull();
    } finally {
      withHost.sessionHost = undefined;
    }
  });

  it('timeout rearms and late result cannot change a newer turn', async () => {
    const classifier = new TrackingClassifier();
    const { detector, session } = await running({ classifier, inferenceTimeout: 20 });
    const events: AMDPredictionEvent[] = [];
    detector.on('amd_prediction', (event) => events.push(event));
    const hooks = (await commit(detector, session, classifier))!;
    expect(await hooks.shouldReply(new ChatContext())).toBe(true);
    expect(events[events.length - 1]!.reason).toBe(AMDReason.INFERENCE_TIMEOUT);
    expect(nextDeadline(detector)).toBeDefined();
    await commit(detector, session, classifier);
    classifier.prediction(1, AMDCategory.MACHINE_VM);
    expect(classifier.cancelled(1)).toBe(true);
    expect(events.map((event) => event.reason)).toEqual([AMDReason.INFERENCE_TIMEOUT]);
    expect(internals(detector)._state).toBe(AMDCategory.UNCERTAIN);
    classifier.prediction(2, AMDCategory.MACHINE_IVR);
    await eventually(() => {
      const last = events[events.length - 1]!;
      return last.turnId === 2 && last.reason === AMDReason.PREDICTION;
    });
    expect(internals(detector)._state).toBe(AMDCategory.MACHINE_IVR);
  });

  it('stop response remains owned by session', async () => {
    const agent = new CustomerAgent({ stop: true });
    const { detector, session, classifier, model } = await running({ agent, idleTimeout: 30 });
    await commit(detector, session, classifier, { reply: true });
    classifier.prediction(1, AMDCategory.MACHINE_SCREENING);
    expect((await waitFor(detector.execute())).reason).toBe(AMDReason.IDLE_TIMEOUT);
    expect(agent.hooks).toHaveLength(1);
    expect(model.calls.empty).toBe(true);
  });

  it.each(['direct', 'inline'])(
    'agent handoff is rejected until amd finishes (%s)',
    async (handoffKind) => {
      const entered = new Event();

      class ReplacementAgent extends Agent {
        override async onEnter(): Promise<void> {
          entered.set();
        }
      }

      const replacement = new ReplacementAgent({ instructions: 'Continue the call.' });
      const { detector, session } = await running();
      const original = session.currentAgent;
      const activity = activityOf(session);
      const handOff = async () => {
        if (handoffKind === 'direct') {
          session.updateAgent(replacement);
        } else {
          await session._updateActivity(replacement, { previousActivity: 'pause' });
        }
      };
      await expect(handOff()).rejects.toThrow('handoffs are not supported while AMD is running');

      expect(session.currentAgent).toBe(original);
      expect(session._activity).toBe(activity);
      expect(activity._newTurnsBlocked).toBe(false);
      expect(entered.isSet).toBe(false);
      expect(session.amd).toBe(detector);
      expect(detector.lifecycle).toBe(AMDLifecycle.ACTIVE);

      await detector.aclose();
      session.updateAgent(replacement);
      await waitFor(entered.wait());
      expect(session.currentAgent).toBe(replacement);
    },
  );

  it.each([false, true])(
    'amd cannot enter during an agent handoff (draining: %s)',
    async (draining) => {
      const exiting = new Event();
      const releaseExit = new Event();

      class OriginalAgent extends Agent {
        override async onExit(): Promise<void> {
          exiting.set();
          await releaseExit.wait();
        }
      }

      const session = new AgentSession({ llm: new FakeLLM() });
      try {
        await session.start({ agent: new OriginalAgent({ instructions: 'Test' }) });
        const replacement = new Agent({ instructions: 'Continue the call.' });
        session.updateAgent(replacement);
        let detector: AMD;
        try {
          if (draining) {
            await waitFor(exiting.wait());
          }
          detector = new AMD(session, { llm: null, stt: null });
          await expect(detector.start()).rejects.toThrow('agent handoff to finish');
          expect(session.amd).toBeNull();
          expect(detector.lifecycle).toBe(AMDLifecycle.INITIALIZED);
        } finally {
          releaseExit.set();
          await (session as unknown as { updateActivityTask: { result: Promise<void> } })
            .updateActivityTask.result;
        }

        await detector.start();
        try {
          expect(session.currentAgent).toBe(replacement);
          expect(session.amd).toBe(detector);
        } finally {
          await detector.aclose();
        }
      } finally {
        await session.close();
      }
    },
  );

  it.each(['close', 'shutdown'] as const)(
    'amd cannot enter while the session closes (%s)',
    async (close) => {
      const exiting = new Event();
      const releaseExit = new Event();

      class ClosingAgent extends Agent {
        override async onExit(): Promise<void> {
          exiting.set();
          await releaseExit.wait();
        }
      }

      const session = new AgentSession({ llm: new FakeLLM() });
      await session.start({ agent: new ClosingAgent({ instructions: 'Test' }) });
      const closing = close === 'close' ? session.close() : (session.shutdown(), session.close());
      try {
        if (close === 'close') {
          // the close has passed its AMD cleanup, so it would not stop an AMD that enters now
          await waitFor(exiting.wait());
        }
        // after shutdown(), the close has only started
        const detector = new AMD(session, { llm: null, stt: null });
        await expect(detector.start()).rejects.toThrow('AgentSession is closing');
        expect(session.amd).toBeNull();
        expect(detector.lifecycle).toBe(AMDLifecycle.INITIALIZED);
      } finally {
        releaseExit.set();
        await closing;
      }
    },
  );

  it('amd enters a session that restarts after shutdown', async () => {
    const session = new AgentSession({ llm: new FakeLLM() });
    await session.start({ agent: new Agent({ instructions: 'Test' }) });
    session.shutdown({ drain: false });
    await session.close();

    await session.start({ agent: new Agent({ instructions: 'Test' }) });
    try {
      const detector = new AMD(session, { llm: new ClassifierLLM(), stt: null });
      await detector.start();
      expect(session.amd).toBe(detector);
      await detector.aclose();
    } finally {
      await session.close();
    }
  });

  it('amd cannot enter a session that restarts while its close still runs', async () => {
    const session = new AgentSession({ llm: new FakeLLM() });
    await session.start({ agent: new Agent({ instructions: 'Test' }) });
    // room I/O closes after the Close event, so it holds the close open there
    const releaseClose = new Event();
    session._roomIO = {
      isParticipantAvailable: true,
      close: () => releaseClose.wait(),
    } as unknown as NonNullable<AgentSession['_roomIO']>;
    let restarted: Promise<void> | undefined;
    session.once(AgentSessionEventTypes.Close, () => {
      restarted = session.start({ agent: new Agent({ instructions: 'Test' }) });
    });
    const closing = session.close();
    try {
      await eventually(() => restarted !== undefined);
      await waitFor(restarted!);
      // start() resets the closing flag, but the close before it has not ended
      const detector = new AMD(session, { llm: null, stt: null });
      await expect(detector.start()).rejects.toThrow('AgentSession is closing');
      expect(session.amd).toBeNull();
      expect(detector.lifecycle).toBe(AMDLifecycle.INITIALIZED);
    } finally {
      releaseClose.set();
      await closing;
      await session.close();
    }
  });

  it('amd cannot enter while an AgentTask runs', async () => {
    const taskEntered = new Event();
    const results: string[] = [];

    class Task extends AgentTask<string> {
      constructor() {
        super({ instructions: 'Collect a value.' });
      }
      override async onEnter(): Promise<void> {
        taskEntered.set();
      }
    }

    class Parent extends Agent {
      readonly task = new Task();
      override async onEnter(): Promise<void> {
        results.push(await this.task.run());
      }
    }

    const parent = new Parent({ instructions: 'Test' });
    const session = new AgentSession({ llm: new FakeLLM() });
    try {
      await session.start({ agent: parent });
      await waitFor(taskEntered.wait());
      const detector = new AMD(session, { llm: null, stt: null });
      // AMD would reject the task's return to its caller and strand the session
      await expect(detector.start()).rejects.toThrow('finish the AgentTask before entering AMD');
      expect(session.amd).toBeNull();
      expect(detector.lifecycle).toBe(AMDLifecycle.INITIALIZED);

      parent.task.complete('done');
      await eventually(() => session.currentAgent === parent);
      expect(results).toEqual(['done']);
      await detector.start();
      try {
        expect(session.amd).toBe(detector);
      } finally {
        await detector.aclose();
      }
    } finally {
      await session.close();
    }
  });

  it('ungated AMD enters while an AgentTask runs', async () => {
    const taskEntered = new Event();
    const results: string[] = [];

    class TaskAgent extends AgentTask<string> {
      constructor() {
        super({ instructions: 'Collect a value.' });
      }
      override async onEnter(): Promise<void> {
        taskEntered.set();
      }
    }

    class ParentAgent extends Agent {
      readonly task = new TaskAgent();
      override async onEnter(): Promise<void> {
        results.push(await this.task.run());
      }
    }

    const parent = new ParentAgent({ instructions: 'Test' });
    const session = new AgentSession({ llm: new FakeLLM(), stt: new FakeSTT() });
    await session.start({ agent: parent });
    await waitFor(taskEntered.wait());
    const detector = new AMD(session, {
      llm: new ClassifierLLM(),
      stt: null,
      gateReplies: false,
    });
    try {
      await detector.start();
      parent.task.complete('done');
      await eventually(() => session.currentAgent === parent);
      expect(results).toEqual(['done']);
      expect(session.amd).toBe(detector);
    } finally {
      await detector.aclose();
      await session.close();
    }
  });

  it.each(['say', 'generateReply'])(
    'direct replies are rejected while amd runs (%s)',
    async (call) => {
      const { detector, session } = await running({ idleTimeout: 50 });
      const created: unknown[] = [];
      session.on(AgentSessionEventTypes.SpeechCreated, (ev) => created.push(ev));
      // a held reply would keep the idle timer off and play after AMD completes
      expect(() =>
        call === 'say'
          ? session.say('Hello there.')
          : session.generateReply({ instructions: 'Greet the caller.' }),
      ).toThrow(`${call}() is not supported while AMD is running`);
      expect(created).toHaveLength(0);
      expect((await waitFor(detector.execute())).reason).toBe(AMDReason.IDLE_TIMEOUT);

      const handle = call === 'say' ? session.say('Hello there.') : session.generateReply();
      await waitFor(handle.waitForPlayout());
    },
  );

  it.each(['say', 'generateReply', 'handoff'] as const)(
    'ungated AMD leaves replies and handoffs to the session (%s)',
    async (call) => {
      const { detector, session, classifier } = await running({ gateReplies: false });
      if (call === 'handoff') {
        const replacement = new Agent({ instructions: 'Continue the call.' });
        session.updateAgent(replacement);
        await eventually(() => session.currentAgent === replacement);
      } else {
        const handle =
          call === 'say'
            ? session.say('Hello there.')
            : session.generateReply({ instructions: 'Greet the caller.' });
        await waitFor(handle.waitForPlayout());
        expect(handle.interrupted).toBe(false);
      }
      expect(detector.lifecycle).toBe(AMDLifecycle.ACTIVE);
      expect(session.amd).toBe(detector);

      // A machine result does not cancel a reply; the application interrupts or hangs up.
      const pending = session.say('Are you still there?');
      commitTurn(detector, endOfTurn('The mailbox is full.'));
      const request = await classifier.request();
      classifier.prediction(request.currentTurn.extra.turn_id as number, AMDCategory.MACHINE_VM);
      expect((await waitFor(detector.execute())).category).toBe(AMDCategory.MACHINE_VM);
      await waitFor(pending.waitForPlayout());
      expect(pending.interrupted).toBe(false);
    },
  );

  describe('opening', () => {
    function assistantMessages(session: AgentSession): string[] {
      return session.currentAgent.chatCtx.items
        .filter((item): item is ChatMessage => item instanceof ChatMessage)
        .filter((message) => message.role === 'assistant')
        .map((message) => message.textContent ?? '');
    }

    it('takes text or instructions but not both', () => {
      const session = new AgentSession({});
      expect(
        () =>
          new AMD(session, {
            llm: null,
            stt: null,
            openingText: 'Hi.',
            openingInstructions: 'Greet.',
          }),
      ).toThrow('either openingText or openingInstructions');
      expect(() => new AMD(session, { llm: null, stt: null, openingText: ' ' })).toThrow(
        'openingText must not be empty',
      );
      expect(() => new AMD(session, { llm: null, stt: null, openingInstructions: '' })).toThrow(
        'openingInstructions must not be empty',
      );
    });

    it('text plays while other replies stay held', async () => {
      const opening = 'Hi, this is Alex from Acme Dental.';
      const created: SpeechCreatedEvent[] = [];
      const { detector, session, classifier, model } = await running({
        openingText: opening,
        beforeAmd: (s) => s.on(AgentSessionEventTypes.SpeechCreated, (ev) => created.push(ev)),
      });
      await eventually(() => assistantMessages(session).join() === opening);
      // a handle keeps its done callbacks, so AMD removes its own
      const doneCallbacks = (handle: SpeechHandle) =>
        (handle as unknown as { doneCallbacks: Set<unknown> }).doneCallbacks.size;
      await eventually(() => doneCallbacks(created[0]!.speechHandle) === 0);
      // the opening skips the reply hold; every other reply still waits for a prediction
      expect(activityOf(session)._authorizationPaused).toBe(true);
      expect(model.calls.size).toBe(0);

      commitTurn(detector, endOfTurn('Hello?'));
      const request = await classifier.request();
      const history = request.chatCtx.items
        .filter((item): item is ChatMessage => item instanceof ChatMessage)
        .slice(2)
        .map((message) => [message.role, message.textContent]);
      expect(history).toEqual([
        ['assistant', AGENT_REPLY],
        ['user', 'Hello?'],
      ]);
    });

    it('instructions generate a reply without tools', async () => {
      const { session, model } = await running({ openingInstructions: 'Greet Sam.' });
      const call = await waitFor(model.calls.get());
      expect(call.toolChoice).toBe('none');
      // JS adds reply instructions to the system message, which the fake LLM cannot answer;
      // the text test covers playback through the reply hold
      const system = call.chatCtx.items[0] as ChatMessage;
      expect(system.role).toBe('system');
      expect(system.textContent).toContain('Greet Sam.');
      expect(activityOf(session)._authorizationPaused).toBe(true);
    });

    it.each(['before listening', 'before playout'])(
      'participant speech %s cancels it',
      async (spoke) => {
        const session = new AgentSession({
          llm: new RecordingLLM(),
          // the opening's audio arrives after the participant starts speaking
          tts: new SlowTTS(50, 500),
          turnHandling: { turnDetection: 'manual' },
          aecWarmupDuration: null,
        });
        session.output.audio = new FakeAudioOutput();
        await session.start({ agent: new CustomerAgent() });
        const created: SpeechCreatedEvent[] = [];
        session.on(AgentSessionEventTypes.SpeechCreated, (ev) => created.push(ev));
        const detector = new AMD(session, {
          llm: new ClassifierLLM(),
          stt: null,
          openingText: 'Hi.',
        });
        onTestFinished(async () => {
          await detector.aclose();
          await session.close();
        });
        if (spoke === 'before listening') {
          session._updateUserState('speaking');
        }
        await detector.start();
        await eventually(() => detector.lifecycle === AMDLifecycle.ACTIVE);
        if (spoke === 'before listening') {
          expect(created).toHaveLength(0);
        } else {
          const opening = openingOf(detector);
          expect(opening).toBeDefined();
          expect(created).toHaveLength(1);
          speechStarted(detector);
          await waitFor(opening!.waitForPlayout());
          expect(opening!.interrupted).toBe(true);
        }
        expect(openingOf(detector)).toBeUndefined();
        expect(assistantMessages(session)).toEqual([]);
      },
    );

    async function startedSession(tts: TTS = new FakeTTS(50)): Promise<AgentSession> {
      const session = new AgentSession({
        llm: new RecordingLLM(),
        tts,
        turnHandling: { turnDetection: 'manual' },
        aecWarmupDuration: null,
      });
      session.output.audio = new FakeAudioOutput();
      await session.start({ agent: new CustomerAgent() });
      onTestFinished(() => session.close());
      return session;
    }

    it('is exempt from the reply hold before it is queued', async () => {
      const session = await startedSession();
      const activity = session._activity as unknown as {
        scheduleSpeech(handle: SpeechHandle, priority: number, force?: boolean): void;
      };
      const schedule = activity.scheduleSpeech.bind(activity);
      const exempt: boolean[] = [];
      vi.spyOn(activity, 'scheduleSpeech').mockImplementation((handle, priority, force) => {
        exempt.push(handle._bypassAuthorizationPause);
        schedule(handle, priority, force);
      });
      const detector = new AMD(session, {
        llm: new ClassifierLLM(),
        stt: null,
        openingText: 'Hi.',
      });
      onTestFinished(() => detector.aclose());
      await detector.start();
      await eventually(() => exempt.length > 0);
      expect(exempt).toEqual([true]);
    });

    it('failure keeps amd listening', async () => {
      const session = await startedSession();
      vi.spyOn(session, '_say').mockImplementation(() => {
        throw new Error('closing');
      });
      const detector = new AMD(session, {
        llm: new ClassifierLLM(),
        stt: null,
        openingText: 'Hi.',
      });
      onTestFinished(() => detector.aclose());
      await detector.start();
      await eventually(() => detector.lifecycle === AMDLifecycle.ACTIVE);
      expect(session._say).toHaveBeenCalled();
      expect(openingOf(detector)).toBeUndefined();
      expect(detector.lifecycle).toBe(AMDLifecycle.ACTIVE);
    });

    it('a turn during it waits for its prediction', async () => {
      const { detector, session, classifier, model } = await running({
        openingText: 'Hi, this is Alex.',
        sessionOptions: { tts: new FakeTTS(1_000) },
      });
      await eventually(() => (detector as unknown as { openingPlayed: boolean }).openingPlayed);
      void session._activity!.onEndOfTurn(endOfTurn());
      const request = await classifier.request();
      // the opening's exemption does not reach the reply to the turn
      await delay(50);
      expect(model.calls.size).toBe(0);
      expect(activityOf(session)._authorizationPaused).toBe(true);
      classifier.prediction(request.currentTurn.extra.turn_id as number, AMDCategory.HUMAN);
      await waitFor(model.calls.get());
    });

    it('a result without a reply cancels it before playout', async () => {
      const { detector, classifier } = await running({
        openingText: 'Hi.',
        sessionOptions: { tts: new SlowTTS(50, 500) },
      });
      const opening = openingOf(detector);
      expect(opening).toBeDefined();
      // a commit without a speech edge, so only completion can stop the opening
      commitTurn(detector, endOfTurn('The number you dialed is not in service.'));
      const request = await classifier.request();
      classifier.prediction(
        request.currentTurn.extra.turn_id as number,
        AMDCategory.MACHINE_UNAVAILABLE,
      );
      await waitFor(detector.execute());
      await waitFor(opening!.waitForPlayout());
      expect(opening!.interrupted).toBe(true);
      expect((detector as unknown as { openingPlayed: boolean }).openingPlayed).toBe(false);
    });

    it('participant speech after it starts is a normal interruption', async () => {
      const { detector } = await running({
        openingText: 'Hi, this is Alex.',
        sessionOptions: { tts: new FakeTTS(1_000) },
      });
      const opening = openingOf(detector);
      expect(opening).toBeDefined();
      await eventually(() => (detector as unknown as { openingPlayed: boolean }).openingPlayed);
      speechStarted(detector);
      await delay(10);
      // AMD leaves a playing opening to the session's interruption handling
      expect(opening!.interrupted).toBe(false);
      expect(openingOf(detector)).toBe(opening);
    });

    it('text needs a TTS model', async () => {
      const session = new AgentSession({
        llm: new RecordingLLM(),
        turnHandling: { turnDetection: 'manual' },
        aecWarmupDuration: null,
      });
      session.output.audio = new FakeAudioOutput();
      await session.start({ agent: new CustomerAgent() });
      onTestFinished(() => session.close());
      const detector = new AMD(session, {
        llm: new ClassifierLLM(),
        stt: null,
        openingText: 'Hi.',
      });
      await expect(detector.start()).rejects.toThrow('openingText requires a TTS model');
      expect(session.amd).toBeNull();
    });
  });

  it('user turn limit does not reply while amd runs', async () => {
    const { detector, session } = await running();
    const activity = activityOf(session);
    // a voicemail greeting can run past the limit; AMD owns replies
    activity.onUserTurnExceeded(
      createUserTurnExceededEvent({
        transcript: "Hi, you've reached Sam.",
        accumulatedTranscript: "Hi, you've reached Sam.",
        accumulatedWordCount: 50,
        duration: 30,
      }),
    );
    expect((activity as unknown as { userTurnExceededTask?: unknown }).userTurnExceededTask).toBe(
      undefined,
    );
    expect(detector.lifecycle).toBe(AMDLifecycle.ACTIVE);
  });

  it('ungated AMD keeps the user turn limit', async () => {
    const received = new Future<UserTurnExceededEvent>();
    class LimitAgent extends CustomerAgent {
      override async onUserTurnExceeded(event: UserTurnExceededEvent): Promise<void> {
        received.resolve(event);
      }
    }
    const event = createUserTurnExceededEvent({
      transcript: "Hi, you've reached Sam.",
      accumulatedTranscript: "Hi, you've reached Sam.",
      accumulatedWordCount: 50,
      duration: 30,
    });
    const { detector, session } = await running({ agent: new LimitAgent(), gateReplies: false });
    activityOf(session).onUserTurnExceeded(event);
    expect(await waitFor(received.await)).toBe(event);
    expect(detector.lifecycle).toBe(AMDLifecycle.ACTIVE);
  });

  it.each([true, false])(
    'without an identity amd listens to the linked participant (linked: %s)',
    async (linked) => {
      useVirtualTime();
      const room = new FakeRoom();
      const callee = fakeParticipant({
        kind: ParticipantKind.SIP,
        attributes: { 'sip.callStatus': 'active' },
        publications: [
          { sid: 'callee-track', kind: TrackKind.KIND_AUDIO, subscribed: true, track: {} },
        ],
      });
      // another audio publisher joins first; AgentSession does not hear it
      const other = fakeParticipant({
        publications: [
          { sid: 'other-track', kind: TrackKind.KIND_AUDIO, subscribed: true, track: {} },
        ],
      });
      (other as unknown as { identity: string }).identity = 'other';
      room.remoteParticipants.set('other', other);
      room.remoteParticipants.set('callee', callee);
      const { session, setParticipant } = await sessionWithRoom(room);
      const link = new Future<RemoteParticipant>();
      (session._roomIO as unknown as Record<string, unknown>)._waitForLinkedParticipant = () =>
        link.await;
      try {
        const detector = new AMD(session, { llm: null, stt: null });
        await detector.start();
        try {
          if (linked) {
            link.resolve(callee);
            await eventually(() => detector.lifecycle === AMDLifecycle.ACTIVE);
            room.emit(RoomEvent.ParticipantDisconnected, other);
            expect(detector.lifecycle).toBe(AMDLifecycle.ACTIVE);
            room.emit(RoomEvent.ParticipantDisconnected, callee);
            expect((await waitFor(detector.execute())).reason).toBe(
              AMDReason.PARTICIPANT_DISCONNECTED,
            );
          } else {
            await vi.advanceTimersByTimeAsync(5_100);
            expect((await waitFor(detector.execute())).reason).toBe(AMDReason.PARTICIPANT_MISSING);
            expect(link.done).toBe(false);
          }
          expect(setParticipant).not.toHaveBeenCalled();
        } finally {
          await detector.aclose();
        }
      } finally {
        await closeSessionWithRoom(session);
      }
    },
  );

  it('unexpected setup error ends amd with internal_error', async () => {
    const room = new FakeRoom();
    const { session } = await sessionWithRoom(room);
    (session._roomIO as unknown as Record<string, unknown>)._waitForLinkedParticipant = () =>
      Promise.reject(new TypeError('setup bug'));
    try {
      const detector = new AMD(session, { llm: null, stt: null });
      await detector.start();
      try {
        expect((await waitFor(detector.execute())).reason).toBe(AMDReason.INTERNAL_ERROR);
      } finally {
        await detector.aclose();
      }
    } finally {
      await closeSessionWithRoom(session);
    }
  });

  it('tool handoff is cancelled while amd is running', async () => {
    const replacement = new Agent({ instructions: 'Continue the call.' });

    class HandoffAgent extends Agent {
      constructor() {
        super({
          instructions: 'You are calling about an appointment.',
          tools: {
            transfer: tool({
              description: 'Transfer the call to the next agent.',
              execute: async () => handoff({ agent: replacement }),
            }),
          },
        });
      }
    }

    const original = new HandoffAgent();
    const { detector, session, classifier, model } = await running({ agent: original });
    const warn = vi.spyOn((detector as unknown as { logger: { warn: () => void } }).logger, 'warn');
    (model as unknown as { responseMap: Map<string, unknown> }).responseMap.set(
      DEFAULT_SCREENING_INSTRUCTIONS,
      {
        input: DEFAULT_SCREENING_INSTRUCTIONS,
        type: 'llm',
        content: '',
        ttft: 0,
        duration: 0,
        toolCalls: [{ name: 'transfer', args: {} }],
      },
    );
    const handles: SpeechHandle[] = [];
    session.once(AgentSessionEventTypes.SpeechCreated, (event: SpeechCreatedEvent) => {
      handles.push(event.speechHandle);
    });
    const executed: FunctionToolsExecutedEvent[] = [];
    session.on(AgentSessionEventTypes.FunctionToolsExecuted, (event) => executed.push(event));
    await commit(detector, session, classifier, { reply: true });
    classifier.prediction(1, AMDCategory.MACHINE_SCREENING);
    await eventually(() => executed.length > 0);
    await waitFor(handles[0]!.waitForPlayout());

    expect(session.currentAgent).toBe(original);
    expect(session.amd).toBe(detector);
    expect(detector.lifecycle).toBe(AMDLifecycle.ACTIVE);
    expect(executed[0]!.hasAgentHandoff).toBe(false);
    expect(session.history.items).toContainEqual(executed[0]!.functionCallOutputs[0]);
    expect(warn).toHaveBeenCalledWith('agent handoff cancelled while AMD is running');

    await detector.aclose();
    // Python passes the instructions; the JS FakeLLM matches on the latest user message
    session.generateReply({ userInput: DEFAULT_SCREENING_INSTRUCTIONS });
    await eventually(() => session.currentAgent === replacement);
  });

  it('invalid model output falls back and releases the reply', async () => {
    const { detector, session, classifier } = await running();
    const hooks = (await commit(detector, session, classifier))!;
    classifier.respond(1, 'not JSON');
    expect(await hooks.shouldReply(new ChatContext())).toBe(true);
    const amd = internals(detector);
    expect(amd.turns.get(1)!.prediction!.reason).toBe(AMDReason.INFERENCE_ERROR);
    expect(amd._state).toBe(AMDCategory.UNCERTAIN);
    expect(detector.lifecycle).toBe(AMDLifecycle.ACTIVE);
    expect(nextDeadline(detector)).toBeDefined();
  });

  it('amd commits short turns during agent speech', async () => {
    const { detector, session } = await running({
      sessionOptions: {
        stt: new FakeSTT(),
        turnHandling: { turnDetection: 'stt', interruption: { minWords: 3 } },
      },
    });
    const activity = activityOf(session);
    const speech = SpeechHandle.create({ allowInterruptions: true });
    activity._currentSpeech = speech;
    // AMD classifies every turn, so the minWords filter does not drop a short one
    expect(await activity.onEndOfTurn(endOfTurn('hi'))).toBe(true);
    const amd = internals(detector);
    expect(amd._turnId).toBe(1);
    expect(amd.turns.get(1)!.transcript.transcript).toBe('hi');
    speech._markDone();
    activity._currentSpeech = undefined;
    await detector.aclose();
    // without AMD the same short turn is dropped while the agent speaks
    const speaking = SpeechHandle.create({ allowInterruptions: true });
    activity._currentSpeech = speaking;
    try {
      expect(await activity.onEndOfTurn(endOfTurn('hi'))).toBe(false);
    } finally {
      speaking._markDone();
      activity._currentSpeech = undefined;
    }
  });

  it('false interruption settlement rearms idle without a speech handle', async () => {
    // Python uses a 0.03 s idle timeout on virtual time; real time needs room for setup
    const { detector, session } = await running({ idleTimeout: 100 });
    const activity = activityOf(session);
    activity.falseInterruptionPending = true;
    session._updateAgentState('thinking');
    session._updateAgentState('listening');
    await delay(150);
    expect(detector.lifecycle).toBe(AMDLifecycle.ACTIVE);
    session.emit(
      AgentSessionEventTypes.AgentFalseInterruption,
      createAgentFalseInterruptionEvent({ resumed: false }),
    );
    activity.falseInterruptionPending = false;
    expect((await waitFor(detector.execute())).reason).toBe(AMDReason.IDLE_TIMEOUT);
  });

  it.each(['inference_error', 'reused', 'prediction'])(
    'unchanged voicemail rearms idle without another reply (%s)',
    async (reason) => {
      const { detector, session, classifier } = await running({ voicemailIdleTimeout: 100 });
      const first = (await commit(detector, session, classifier))!;
      classifier.prediction(1, AMDCategory.MACHINE_VM);
      expect(await first.shouldReply(new ChatContext())).toBe(true);
      const handle = SpeechHandle.create();
      first.onAgentTurnCommitted(handle);
      const output = session.output.audio!;
      await output.captureFrame(new AudioFrame(new Int16Array(24), 24_000, 1, 24));
      output.flush();
      await output.waitForPlayout();
      handle._markDone();
      await waitFor(handle.waitForPlayout());
      speechStarted(detector);
      speechEnded(detector, 0);
      let second;
      if (reason === 'reused') {
        second = commitTurn(detector, endOfTurn(''));
      } else {
        second = (await commit(detector, session, classifier))!;
        if (reason === 'inference_error') {
          classifier.respond(2, 'not JSON');
        } else {
          classifier.prediction(2, AMDCategory.MACHINE_VM);
        }
      }
      expect(await second.shouldReply(new ChatContext())).toBe(false);
      const result = await waitFor(detector.execute());
      expect(result.reason).toBe(AMDReason.IDLE_TIMEOUT);
      expect(result.category).toBe(AMDCategory.MACHINE_VM);
    },
  );

  it('three uncertain predictions complete detection', async () => {
    const { detector, session, classifier } = await running();
    for (let turnId = 1; turnId <= 3; turnId++) {
      await commit(detector, session, classifier);
      classifier.prediction(turnId, AMDCategory.UNCERTAIN);
      await eventually(() => internals(detector).turns.get(turnId)!.prediction !== null);
    }
    expect((await detector.execute()).reason).toBe(AMDReason.MAX_UNCERTAIN_TURNS);
  });

  it.each([undefined, 1, 4])('inference timeout limit completes detection (%s)', async (limit) => {
    const expectedLimit = limit ?? 3;
    const { detector, session, classifier } = await running({
      inferenceTimeout: 10,
      ...(limit === undefined ? {} : { maxInferenceTimeouts: limit }),
    });
    for (let turnId = 1; turnId <= expectedLimit; turnId++) {
      await commit(detector, session, classifier);
      await eventually(() => internals(detector).turns.get(turnId)!.prediction !== null);
      expect(detector.lifecycle === AMDLifecycle.ACTIVE).toBe(turnId < expectedLimit);
    }
    expect((await detector.execute()).reason).toBe(AMDReason.INFERENCE_TIMEOUT);
  });

  it.each([0, -1])('max inference timeouts must be positive (%s)', (limit) => {
    expect(
      () => new AMD(new AgentSession({}), { llm: null, stt: null, maxInferenceTimeouts: limit }),
    ).toThrow('maxInferenceTimeouts must be positive');
  });

  it('supplied model is not closed by amd', async () => {
    const { detector, session, classifier } = await running();
    const aclose = vi.spyOn(classifier, 'aclose');
    await detector.aclose();
    expect(aclose).not.toHaveBeenCalled();
    expect(session.amd).toBeNull();
  });

  it.each([false, true])(
    'missing audio subscription times out and releases session (track published: %s)',
    async (trackPublished) => {
      useVirtualTime();
      const room = new FakeRoom();
      const publication = {
        sid: 'track',
        kind: TrackKind.KIND_AUDIO,
        subscribed: false,
        track: undefined,
      };
      if (trackPublished) {
        room.remoteParticipants.set('callee', fakeParticipant({ publications: [publication] }));
      }
      const { session } = await sessionWithRoom(room);
      const activity = activityOf(session);
      const started = performance.now();
      try {
        const detector = new AMD(session, {
          llm: null,
          stt: null,
          participantIdentity: 'callee',
          timeout: 100,
        });
        await detector.start();
        try {
          await eventually(() => room.listenerCount(RoomEvent.TrackSubscribed) > 0);
          expect(detector.lifecycle).toBe(AMDLifecycle.PENDING);
          expect(internals(detector).hardDeadline).toBeUndefined();
          expect(activity._authorizationPaused).toBe(true);
          // Python pushes a frame through the activity: pre-answer audio is discarded
          expect(detector._blocksSessionAudio).toBe(true);

          const pending = detector.execute();
          await vi.advanceTimersByTimeAsync(5_000);
          const result = await waitFor(pending, 6_000);
          expect(performance.now() - started).toBeGreaterThanOrEqual(5_000);
          expect(performance.now() - started).toBeLessThan(5_000 + 1_000);
          expect(result.reason).toBe(AMDReason.PARTICIPANT_MISSING);
          expect(result.category).toBe(AMDCategory.UNCERTAIN);
          expect(detector.lifecycle).toBe(AMDLifecycle.FINISHED);
          expect(session.amd).toBeNull();
          expect(session._turnHooks).toBeUndefined();
          expect(activity._authorizationPaused).toBe(false);
          expect(internals(detector).tasks.size).toBe(0);
          expect(room.eventNames()).toEqual([]);
          const [onUserStateChanged] = amdListeners(detector);
          expect(session.listeners(AgentSessionEventTypes.UserStateChanged)).not.toContain(
            onUserStateChanged,
          );
          expect(detector._blocksSessionAudio).toBe(false);
        } finally {
          await detector.aclose();
        }
      } finally {
        await closeSessionWithRoom(session);
      }
    },
  );

  describe.each(['track', 'answer'])('waiting for %s', (waitingFor) => {
    it.each([false, true])(
      'disconnect during setup reports disconnected (room disconnected: %s)',
      async (roomDisconnected) => {
        useVirtualTime();
        const room = new FakeRoom();
        const participant = fakeParticipant({
          kind: ParticipantKind.SIP,
          attributes: { 'sip.callStatus': 'ringing' },
          publications: [
            {
              sid: 'track',
              kind: TrackKind.KIND_AUDIO,
              subscribed: waitingFor === 'answer',
              track: waitingFor === 'answer' ? {} : undefined,
            },
          ],
        });
        room.remoteParticipants.set('callee', participant);
        const { session } = await sessionWithRoom(room);
        try {
          const detector = new AMD(session, {
            llm: null,
            stt: null,
            participantIdentity: 'callee',
          });
          await detector.start();
          try {
            const event =
              waitingFor === 'track'
                ? RoomEvent.TrackSubscribed
                : RoomEvent.ParticipantAttributesChanged;
            await eventually(() => room.listenerCount(event) > 0);
            const pending = detector.execute();
            if (roomDisconnected) {
              room.isConnected = false;
              room.emit(RoomEvent.Disconnected);
              // the JS track wait does not observe a room disconnect; Python's does. AMD
              // still reports it when the publication wait times out
              await vi.advanceTimersByTimeAsync(5_000);
            } else {
              room.remoteParticipants.clear();
              room.emit(RoomEvent.ParticipantDisconnected, participant);
            }
            expect((await waitFor(pending)).reason).toBe(AMDReason.PARTICIPANT_DISCONNECTED);
            expect(session.amd).toBeNull();
            expect(activityOf(session)._authorizationPaused).toBe(false);
            expect(room.eventNames()).toEqual([]);
          } finally {
            await detector.aclose();
          }
        } finally {
          await closeSessionWithRoom(session);
        }
      },
    );
  });

  it.each([true, false])(
    'sip answer gating and early media (wait until answered: %s)',
    async (waitUntilAnswered) => {
      useVirtualTime();
      const room = new FakeRoom();
      const on = vi.spyOn(room, 'on');
      const attributes: Record<string, string> = { 'sip.callStatus': 'ringing' };
      const participant = fakeParticipant({
        kind: ParticipantKind.SIP,
        attributes,
        publications: [{ sid: 'track', kind: TrackKind.KIND_AUDIO, subscribed: true, track: {} }],
      });
      room.remoteParticipants.set('callee', participant);
      const { session, setParticipant } = await sessionWithRoom(room);
      try {
        const detector = new AMD(session, {
          llm: null,
          stt: null,
          participantIdentity: 'callee',
          waitUntilAnswered,
        });
        await detector.start();
        try {
          expect(setParticipant).toHaveBeenCalledExactlyOnceWith('callee');
          if (waitUntilAnswered) {
            await eventually(() => room.listenerCount(RoomEvent.ParticipantAttributesChanged) > 0);
            await vi.advanceTimersByTimeAsync(5_100);
            expect(detector.lifecycle).toBe(AMDLifecycle.PENDING);
            expect(nextDeadline(detector)).toBeUndefined();
            attributes['sip.callStatus'] = 'active';
            room.emit(
              RoomEvent.ParticipantAttributesChanged,
              { 'sip.callStatus': 'active' },
              participant,
            );
          }
          await eventually(() => detector.lifecycle === AMDLifecycle.ACTIVE);
          if (!waitUntilAnswered) {
            expect(on).not.toHaveBeenCalledWith(
              RoomEvent.ParticipantAttributesChanged,
              expect.anything(),
            );
          }
          room.emit(RoomEvent.ParticipantDisconnected, participant);
          expect((await waitFor(detector.execute())).reason).toBe(
            AMDReason.PARTICIPANT_DISCONNECTED,
          );
          expect(detector.lifecycle).toBe(AMDLifecycle.FINISHED);
        } finally {
          await detector.aclose();
        }
      } finally {
        await closeSessionWithRoom(session);
      }
    },
  );

  it('session close completes amd and releases resources', async () => {
    const { detector, session } = await running();
    await session.close();
    expect((await detector.execute()).reason).toBe(AMDReason.CANCELLED);
    expect(session.amd).toBeNull();
    expect(internals(detector).tasks.size).toBe(0);
  });

  it('dtmf results are collected once without changing inflight requests', async () => {
    const { detector, session, classifier } = await running();
    const firstSend = dtmfExecuted(session, '12#');
    session.emit(AgentSessionEventTypes.FunctionToolsExecuted, firstSend);
    expect(classifier.requests.empty).toBe(true);
    expect(internals(detector)._state).toBe(AMDCategory.UNCERTAIN);
    expect(internals(detector)._turnId).toBe(0);

    commitTurn(detector, endOfTurn());
    const secondSend = dtmfExecuted(session, '3');
    const first = await classifier.request();
    expect(dtmfCalls(first.chatCtx)).toEqual(firstSend.functionCalls);
    commitTurn(detector, endOfTurn());
    const second = await classifier.request();
    expect(dtmfCalls(second.chatCtx)).toEqual([
      ...firstSend.functionCalls,
      ...secondSend.functionCalls,
    ]);
    expect(dtmfCalls(first.chatCtx)).toEqual(firstSend.functionCalls);
    expect(second.chatCtx.items.slice(2).map((item) => item.type)).toEqual([
      'function_call',
      'function_call_output',
      'message',
      'function_call',
      'function_call_output',
      'message',
    ]);
  });

  it('amd collects only successful dtmf calls from its run', async () => {
    const { detector, session, classifier } = await running();
    const startedAt = (detector as unknown as { startedAt: number }).startedAt;
    session.history.addMessage({ role: 'user', content: 'unrelated session transcript' });
    session.history.addMessage({ role: 'assistant', content: 'agent response' });
    dtmfExecuted(session, '1', { isError: true });
    dtmfExecuted(session, '2', { name: 'another_tool' });
    dtmfExecuted(session, '3', { createdAt: startedAt - 1 });
    const success = dtmfExecuted(session, '4');
    expect(success.hasToolReply).toBe(true);
    commitTurn(detector, endOfTurn());
    const request = await classifier.request();
    expect(dtmfCalls(request.chatCtx)).toEqual(success.functionCalls);
    expect(request.currentTurn.textContent).toBe('hello');
    expect(request.earlierTurns).toEqual([]);
    classifier.prediction(1, AMDCategory.HUMAN);
    await detector.execute();
    dtmfExecuted(session, '5');
    expect(dtmfCalls(internals(detector).chatCtx)).toEqual(success.functionCalls);
  });

  it('classifier sees that the agent spoke but not its words', async () => {
    const { detector, session, classifier } = await running();
    const startedAt = (detector as unknown as { startedAt: number }).startedAt;
    agentSaid(session, 'before AMD', { createdAt: startedAt - 1 });
    commitTurn(detector, endOfTurn('Leave a message after the tone.'));
    await classifier.request();
    agentSaid(session, '');
    agentSaid(session, 'Hi Sam, this is Alex.');
    commitTurn(detector, endOfTurn('To erase it and start over, press two.'));
    const request = await classifier.request();

    const history = request.chatCtx.items
      .filter((item): item is ChatMessage => item instanceof ChatMessage)
      .slice(2)
      .map((message) => [message.role, message.textContent]);
    expect(history).toEqual([
      ['user', 'Leave a message after the tone.'],
      ['assistant', AGENT_REPLY],
      ['user', 'To erase it and start over, press two.'],
    ]);
    expect((request.chatCtx.items[0] as ChatMessage).textContent).toBe(CLASSIFY_PROMPT);
  });

  it('agent reply keeps speaking order when a turn commits during it', async () => {
    const { detector, session, classifier } = await running();
    commitTurn(detector, endOfTurn('Please state your name.'));
    const first = await classifier.request();
    // millisecond timestamps can tie where Python's float seconds do not
    await eventually(() => Date.now() > first.currentTurn.createdAt);
    commitTurn(detector, endOfTurn('Okay.'));
    const second = await classifier.request();
    expect(first.currentTurn.createdAt).toBeLessThan(second.currentTurn.createdAt);
    // the reply started between the two turns but is added when its speech ends
    agentSaid(session, 'This is Alex from Acme.', {
      createdAt: (first.currentTurn.createdAt + second.currentTurn.createdAt) / 2,
    });
    commitTurn(detector, endOfTurn('Please hold.'));
    const request = await classifier.request();

    const history = request.chatCtx.items
      .filter((item): item is ChatMessage => item instanceof ChatMessage)
      .slice(2)
      .map((message) => [message.role, message.textContent]);
    expect(history).toEqual([
      ['user', 'Please state your name.'],
      ['assistant', AGENT_REPLY],
      ['user', 'Okay.'],
      ['user', 'Please hold.'],
    ]);
  });

  it('classifier sees the agent words while a human is held', async () => {
    const { detector, session, classifier } = await running();
    const amd = internals(detector);
    await commit(detector, session, classifier);
    classifier.prediction(1, AMDCategory.MACHINE_IVR);
    await eventually(() => amd.turns.get(1)!.prediction !== null);
    agentSaid(session, 'Pressing one.');
    commitTurn(detector, endOfTurn('Hello?'));
    await classifier.request();
    classifier.prediction(2, AMDCategory.HUMAN);
    await eventually(() => amd.turns.get(2)!.prediction !== null);
    agentSaid(session, 'Hi Sam, can you make it tomorrow?');
    commitTurn(detector, endOfTurn('Yes. Goodbye.'));
    const request = await classifier.request();

    const history = request.chatCtx.items
      .filter((item): item is ChatMessage => item instanceof ChatMessage)
      .slice(2)
      .map((message) => [message.role, message.textContent]);
    expect(history).toEqual([
      ['user', 'hello'],
      ['assistant', AGENT_REPLY],
      ['user', 'Hello?'],
      ['assistant', 'Hi Sam, can you make it tomorrow?'],
      ['user', 'Yes. Goodbye.'],
    ]);
  });

  it.each([
    [AMDCategory.UNCERTAIN, 'Hi Sam, can you make it tomorrow?'],
    [AMDCategory.WAIT, AGENT_REPLY],
  ])('classifier sees the agent words after a %s turn in a menu', async (after, reply) => {
    const { detector, session, classifier } = await running();
    const amd = internals(detector);
    await commit(detector, session, classifier);
    classifier.prediction(1, AMDCategory.MACHINE_IVR);
    await eventually(() => amd.turns.get(1)!.prediction !== null);
    commitTurn(detector, endOfTurn('Sam.'));
    await classifier.request();
    classifier.prediction(2, after);
    await eventually(() => amd.turns.get(2)!.prediction !== null);
    agentSaid(session, 'Hi Sam, can you make it tomorrow?');
    commitTurn(detector, endOfTurn("Yes. That's confirmed."));
    const request = await classifier.request();

    const history = request.chatCtx.items
      .filter((item): item is ChatMessage => item instanceof ChatMessage)
      .slice(2)
      .map((message) => [message.role, message.textContent]);
    expect(history).toEqual([
      ['user', 'hello'],
      ['user', 'Sam.'],
      ['assistant', reply],
      ['user', "Yes. That's confirmed."],
    ]);
  });

  it('a greeting queued before AMD is in the history when it plays', async () => {
    let greeting: SpeechHandle | undefined;
    const { detector, session, classifier } = await running({
      beforeAmd: (s) => {
        greeting = s.say('Hi, this is Alex.');
      },
    });
    // AMD holds the greeting until it allows a reply
    expect(activityOf(session)._authorizationPaused).toBe(true);
    const hooks = await commit(detector, session, classifier);
    classifier.prediction(1, AMDCategory.MACHINE_IVR);
    expect(await hooks!.shouldReply(new ChatContext())).toBe(true);
    await greeting!.waitForPlayout();
    commitTurn(detector, endOfTurn('Press one for sales.'));
    const request = await classifier.request();

    const history = request.chatCtx.items
      .filter((item): item is ChatMessage => item instanceof ChatMessage)
      .slice(2)
      .map((message) => [message.role, message.textContent]);
    expect(history).toEqual([
      ['user', 'hello'],
      ['assistant', AGENT_REPLY],
      ['user', 'Press one for sales.'],
    ]);
  });

  it('AMD detaches from speeches when they end or it finishes', async () => {
    const callbacks = (handle: SpeechHandle) => {
      const internal = handle as unknown as {
        itemAddedCallbacks: Set<unknown>;
        doneCallbacks: Set<unknown>;
      };
      return internal.itemAddedCallbacks.size + internal.doneCallbacks.size;
    };
    const { detector, session, classifier } = await running();
    const ended = agentSpeech(session);
    const playing = agentSpeech(session);
    expect(callbacks(ended)).toBeGreaterThan(0);
    expect(callbacks(playing)).toBeGreaterThan(0);
    ended._markDone();
    // a handle keeps its done callbacks after it ends
    await eventually(() => callbacks(ended) === 0);

    await commit(detector, session, classifier);
    classifier.prediction(1, AMDCategory.HUMAN);
    await detector.execute();
    expect(callbacks(playing)).toBe(0);
  });

  it.each([
    [AMDCategory.UNCERTAIN, AMDCategory.MACHINE_IVR, 'Hi Sam, can you make it tomorrow?'],
    [AMDCategory.MACHINE_IVR, AMDCategory.UNCERTAIN, AGENT_REPLY],
  ])(
    'a reply after a %s turn keeps its words choice when the next turn is %s',
    async (after, nextPrediction, reply) => {
      const { detector, session, classifier } = await running();
      const amd = internals(detector);
      await commit(detector, session, classifier);
      classifier.prediction(1, AMDCategory.MACHINE_IVR);
      await eventually(() => amd.turns.get(1)!.prediction !== null);
      const hooks = commitTurn(detector, endOfTurn('Sam.'));
      await classifier.request();
      // a preemptive reply exists before the prediction it answers
      const handle = agentSpeech(session);
      const shouldReply = hooks.shouldReply(new ChatContext());
      classifier.prediction(2, after);
      expect(await shouldReply).toBe(true);
      hooks.onAgentTurnCommitted(handle);
      const replyStartedAt = Date.now();
      await eventually(() => Date.now() > replyStartedAt);

      // the next turn is classified while the reply still plays
      commitTurn(detector, endOfTurn('Please hold.'));
      await classifier.request();
      classifier.prediction(3, nextPrediction);
      await eventually(() => amd.turns.get(3)!.prediction !== null);
      agentSaid(session, 'Hi Sam, can you make it tomorrow?', {
        handle,
        createdAt: replyStartedAt,
      });
      commitTurn(detector, endOfTurn("Yes. That's confirmed."));
      const request = await classifier.request();

      const history = request.chatCtx.items
        .filter((item): item is ChatMessage => item instanceof ChatMessage)
        .slice(2)
        .map((message) => [message.role, message.textContent]);
      expect(history).toEqual([
        ['user', 'hello'],
        ['user', 'Sam.'],
        ['assistant', reply],
        ['user', 'Please hold.'],
        ['user', "Yes. That's confirmed."],
      ]);
    },
  );

  it('dtmf tool works without amd', async () => {
    const publishDtmf = vi.fn(async () => {});
    const result = await sendDtmf(['1'], publishDtmf);
    expect(publishDtmf).toHaveBeenCalledExactlyOnceWith(1, '1');
    expect(result).toEqual(
      new ToolResult('Successfully sent DTMF events: 1', { replyRequired: false }),
    );
  });

  it('dtmf publish failure does not expose provider error', async () => {
    const publishDtmf = vi.fn(async () => {
      throw new Error('private provider payload');
    });
    const error = await sendDtmf(['1'], publishDtmf).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ToolError);
    expect((error as ToolError).message).toBe('Failed to send DTMF events.');
    // Python raises `from None`: no cause and no chained context
    expect((error as ToolError).cause).toBeUndefined();
    expect(String((error as ToolError).stack)).not.toContain('private provider payload');
  });

  // Python's executor treats a CancelledError from the tool as a cancellation. The JS executor
  // cancels through the call's abort signal and reports an AbortError that the tool throws on
  // its own as an error; that difference predates livekit/agents#6202.
  it.skip('amd observes dtmf tool completion from session (failure: cancelled) (JS ToolExecutor treats a tool-thrown AbortError as an error)', () => {});

  it.each([undefined, 'error'])(
    'amd observes dtmf tool completion from session (failure: %s)',
    async (failure) => {
      let published = 0;
      const publishDtmf = vi.fn(async () => {
        published += 1;
        if (published === 2 && failure === 'error') {
          throw new Error('publish failed');
        }
        if (published === 2 && failure === 'cancelled') {
          throw new DOMException('publish cancelled', 'AbortError');
        }
      });
      const { detector, session, classifier, model } = await running();
      useJobRoom(publishDtmf);
      const executed: FunctionToolsExecutedEvent[] = [];
      session.on(AgentSessionEventTypes.FunctionToolsExecuted, (event) => executed.push(event));
      const handles: SpeechHandle[] = [];
      session.once(AgentSessionEventTypes.SpeechCreated, (event: SpeechCreatedEvent) => {
        handles.push(event.speechHandle);
      });
      (model as unknown as { responseMap: Map<string, unknown> }).responseMap.set(
        DEFAULT_IVR_INSTRUCTIONS,
        {
          input: DEFAULT_IVR_INSTRUCTIONS,
          type: 'llm',
          content: '',
          ttft: 0,
          duration: 0,
          toolCalls: [{ name: 'send_dtmf_events', args: { events: ['1', '2'] } }],
        },
      );
      await commit(detector, session, classifier, { reply: true });
      classifier.prediction(1, AMDCategory.MACHINE_IVR);
      await eventually(() => executed.length > 0);
      await waitFor(handles[0]!.waitForPlayout());
      expect(publishDtmf).toHaveBeenCalledTimes(2);
      const output = executed[0]!.functionCallOutputs[0]!;
      expect(output.isError).toBe(failure === 'error');
      expect(output.replyRequired).toBe(failure === 'error');
      expect(model.calls.size).toBe(failure === 'error' ? 2 : 1);
      expect(session.agentState).toBe('listening');
      if (failure === 'cancelled') {
        expect(output.output).toBeFalsy();
      }
      if (failure === 'error') {
        expect(output.output).toBe('Failed to send DTMF events.');
      }
      commitTurn(detector, endOfTurn('Connecting you.'));
      const request = await classifier.request();
      expect(dtmfCalls(request.chatCtx)).toEqual(failure ? [] : executed[0]!.functionCalls);
      if (!failure) {
        // JS serializes a tool's string output as JSON (older JS behavior)
        expect(output.output).toBe(JSON.stringify('Successfully sent DTMF events: 1, 2'));
        expect(request.chatCtx.items).toContainEqual(output);
        expect(session.history.items).toContain(output);
      }
    },
  );

  it('dtmf tool propagates cancelled publish', async () => {
    // Python cancels the task while `publish_dtmf` waits; JS cancels through the tool's
    // abort signal, and the cancelled publish rejects with an AbortError
    const controller = new AbortController();
    let started!: () => void;
    const publishStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const publishDtmf = vi.fn(
      () =>
        new Promise<void>((_, reject) => {
          started();
          controller.signal.addEventListener('abort', () =>
            reject(new DOMException('publish cancelled', 'AbortError')),
          );
        }),
    );
    const result = sendDtmf(['1'], publishDtmf, controller.signal);
    await publishStarted;
    controller.abort();
    const error = await result.catch((caught: unknown) => caught);
    expect(error).toMatchObject({ name: 'AbortError' });
    expect(error).not.toBeInstanceOf(ToolError);
  });
});
