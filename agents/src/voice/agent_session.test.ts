// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { ParticipantKind, type RemoteParticipant } from '@livekit/rtc-node';
import { describe, expect, it, vi } from 'vitest';
import { APIConnectionError } from '../_exceptions.js';
import { type JobContext, runWithJobContext } from '../job.js';
import { ChatContext } from '../llm/chat_context.js';
import type { STTMetrics } from '../metrics/base.js';
import { filterZeroValues } from '../metrics/model_usage.js';
import type { STTError } from '../stt/stt.js';
import { Future } from '../utils.js';
import { AgentSession, jobLogFileIsExported, resolveRecordingOptions } from './agent_session.js';
import {
  AgentSessionEventTypes,
  CloseReason,
  type MetricsCollectedEvent,
  type SessionUsageUpdatedEvent,
  createCloseEvent,
  createMetricsCollectedEvent,
  createSessionUsageUpdatedEvent,
  createUserInputTranscribedEvent,
} from './events.js';
import { createSessionReport, sessionReportToJSON } from './report.js';
import { SpeechHandle } from './speech_handle.js';

type AgentSessionInternals = AgentSession & {
  _agentState: string;
  _aecWarmupTimer: NodeJS.Timeout | null;
  _userState: string;
  _setUserAwayTimer: () => void;
};

type AgentSessionCloseInternals = {
  started: boolean;
  closingTask: Promise<void> | null;
  sessionHost?: { close: () => Promise<void> };
  ownsSessionHost: boolean;
};

describe('AgentSession close', () => {
  it('waits for an internal close already in progress', async () => {
    const session = new AgentSession({ vad: null });
    const internals = session as unknown as AgentSessionCloseInternals;
    const closeStarted = new Future<void>();
    const finishClose = new Future<void>();
    const closeSessionHost = vi.fn(async () => {
      closeStarted.resolve();
      await finishClose.await;
    });
    internals.started = true;
    internals.sessionHost = { close: closeSessionHost };
    internals.ownsSessionHost = true;

    session._closeSoon({ reason: CloseReason.PARTICIPANT_DISCONNECTED });
    await closeStarted.await;

    const firstClose = internals.closingTask!;
    let secondCloseSettled = false;
    const secondClose = session.close().finally(() => {
      secondCloseSettled = true;
    });

    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(secondCloseSettled).toBe(false);
    } finally {
      finishClose.resolve();
      await Promise.allSettled([firstClose, secondClose]);
    }

    expect(closeSessionHost).toHaveBeenCalledOnce();
  });

  it('closes the transports even when a Close listener throws, then rethrows', async () => {
    const session = new AgentSession({ vad: null });
    const internals = session as unknown as AgentSessionCloseInternals & {
      _roomIO?: { close: () => Promise<void> };
    };
    const closeSessionHost = vi.fn(async () => {});
    const closeRoomIO = vi.fn(async () => {});
    internals.started = true;
    internals.sessionHost = { close: closeSessionHost };
    internals.ownsSessionHost = true;
    internals._roomIO = { close: closeRoomIO };
    session.on(AgentSessionEventTypes.Close, () => {
      throw new Error('listener exploded');
    });

    await expect(session.close()).rejects.toThrow('listener exploded');

    expect(closeSessionHost).toHaveBeenCalledOnce();
    expect(closeRoomIO).toHaveBeenCalledOnce();
    expect(internals.sessionHost).toBeUndefined();
    expect(internals._roomIO).toBeUndefined();
  });

  it('closes the activity and the transports even when the recorder fails, then rethrows', async () => {
    const session = new AgentSession({ vad: null });
    const internals = session as unknown as AgentSessionCloseInternals & {
      activity?: { agent: object; close: () => Promise<void> };
      _roomIO?: { close: () => Promise<void> };
      _recorderIO?: { close: () => Promise<void> };
    };
    const closeSessionHost = vi.fn(async () => {});
    const closeRoomIO = vi.fn(async () => {});
    const closeActivity = vi.fn(async () => {});
    internals.sessionHost = { close: closeSessionHost };
    internals.ownsSessionHost = true;
    internals._roomIO = { close: closeRoomIO };
    // an activity that was never started (no drain to run), still to be closed
    internals.started = false;
    internals.activity = { agent: {}, close: closeActivity };
    internals._recorderIO = {
      close: async () => {
        throw new Error('recorder stuck');
      },
    };

    await expect(session.close()).rejects.toThrow('recorder stuck');

    expect(closeActivity).toHaveBeenCalledOnce();
    expect(internals.activity).toBeUndefined();
    expect(closeSessionHost).toHaveBeenCalledOnce();
    expect(closeRoomIO).toHaveBeenCalledOnce();
    expect(internals.sessionHost).toBeUndefined();
    expect(internals._roomIO).toBeUndefined();
  });
});

describe('AgentSession AEC warmup', () => {
  it.each([
    [ParticipantKind.SIP, {}, null],
    [ParticipantKind.SIP, { 'sip.ruleID': 'SDR_inbound' }, 3000],
    [ParticipantKind.STANDARD, {}, 3000],
  ] as const)(
    'uses the call type default for participant kind %s with attributes %o',
    (kind, attributes, expectedDuration) => {
      const session = new AgentSession({ vad: null });
      const participant = { info: { kind }, attributes } as RemoteParticipant;

      session._onRoomIOParticipantLinked(participant);

      expect(session.sessionOptions.aecWarmupDuration).toBe(expectedDuration);
      expect(session._aecWarmupRemaining).toBe(expectedDuration ?? 0);
    },
  );

  it.each([null, 0, 1500] as const)(
    'preserves an explicit AEC warmup duration of %s for outbound SIP',
    (duration) => {
      const session = new AgentSession({ vad: null, aecWarmupDuration: duration });
      const participant = {
        info: { kind: ParticipantKind.SIP },
        attributes: {},
      } as RemoteParticipant;

      session._onRoomIOParticipantLinked(participant);

      expect(session.sessionOptions.aecWarmupDuration).toBe(duration);
      expect(session._aecWarmupRemaining).toBe(duration ?? 0);
    },
  );

  it.each([
    [undefined, null],
    [1500, 1500],
  ] as const)(
    'uses the expected AEC warmup in a simulation when configured as %s',
    (explicit, expectedDuration) => {
      const session = new AgentSession({ vad: null, aecWarmupDuration: explicit });
      const participant = {
        info: { kind: ParticipantKind.STANDARD },
        attributes: {},
      } as RemoteParticipant;
      const jobContext = {
        simulationContext: () => ({}),
      } as unknown as JobContext;

      runWithJobContext(jobContext, () => session._onRoomIOParticipantLinked(participant));

      expect(session.sessionOptions.aecWarmupDuration).toBe(expectedDuration);
      expect(session._aecWarmupRemaining).toBe(expectedDuration ?? 0);
    },
  );

  it('cancels AEC warmup that already started for outbound SIP', () => {
    const session = new AgentSession({ vad: null });
    const internals = session as AgentSessionInternals;
    const timer = setTimeout(() => {}, 10_000);
    internals._aecWarmupTimer = timer;
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    const participant = {
      info: { kind: ParticipantKind.SIP },
      attributes: {},
    } as RemoteParticipant;

    session._onRoomIOParticipantLinked(participant);

    expect(clearTimeoutSpy).toHaveBeenCalledWith(timer);
    expect(internals._aecWarmupTimer).toBeNull();
    clearTimeoutSpy.mockRestore();
  });
});

describe('AgentSession.run', () => {
  it('forwards inputModality to generateReply', async () => {
    const session = new AgentSession();
    const generateReply = vi
      .spyOn(session, 'generateReply')
      .mockImplementation(() => SpeechHandle.create());

    session.run({ userInput: 'hello', inputModality: 'audio' });

    await vi.waitFor(() => {
      expect(generateReply).toHaveBeenCalledWith({
        userInput: 'hello',
        inputModality: 'audio',
      });
    });
  });
});

describe('jobLogFileIsExported', () => {
  it.each([
    [false, false, true],
    [false, true, true],
    [true, true, true],
    [true, { audio: false }, true],
    [true, false, false],
    [true, { logs: false }, false],
  ] as const)('record given %s as %j exports %s', (recordIsGiven, record, exported) => {
    expect(jobLogFileIsExported(recordIsGiven, resolveRecordingOptions(record))).toBe(exported);
  });
});

describe('resolveRecordingOptions', () => {
  it('treats a boolean as all-on or all-off', () => {
    expect(resolveRecordingOptions(true)).toEqual({
      audio: true,
      traces: true,
      logs: true,
      transcript: true,
      redaction: false,
      inputDelta: false,
    });
    expect(resolveRecordingOptions(false)).toEqual({
      audio: false,
      traces: false,
      logs: false,
      transcript: false,
      redaction: false,
      inputDelta: false,
    });
  });

  it('defaults omitted keys to true when given a partial object', () => {
    expect(resolveRecordingOptions({ audio: false })).toEqual({
      audio: false,
      traces: true,
      logs: true,
      transcript: true,
      redaction: false,
      inputDelta: false,
    });

    expect(resolveRecordingOptions({ redaction: true })).toEqual({
      audio: true,
      traces: true,
      logs: true,
      transcript: true,
      redaction: true,
      inputDelta: false,
    });

    // The granular form from the docs: keep audio, drop everything else.
    expect(
      resolveRecordingOptions({
        audio: true,
        traces: false,
        logs: false,
        transcript: false,
        redaction: true,
      }),
    ).toEqual({
      audio: true,
      traces: false,
      logs: false,
      transcript: false,
      redaction: true,
      inputDelta: false,
    });

    expect(resolveRecordingOptions({ inputDelta: true }).inputDelta).toBe(true);
  });

  it('returns a fresh object so callers cannot corrupt the shared defaults', () => {
    const opts = resolveRecordingOptions(true);
    opts.audio = false;
    expect(resolveRecordingOptions(true).audio).toBe(true);
  });
});

describe('AgentSession recording state', () => {
  it('_enableRecording is true when any category is on and false when all are off', () => {
    const session = new AgentSession();
    // Defaults to all-off until start() resolves the record argument.
    expect(session._enableRecording).toBe(false);

    session.sessionOptions.recordingOptions = resolveRecordingOptions({
      audio: false,
      traces: false,
      logs: true,
      transcript: false,
      redaction: false,
    });
    expect(session._enableRecording).toBe(true);

    session.sessionOptions.recordingOptions = resolveRecordingOptions({
      audio: false,
      traces: false,
      logs: false,
      transcript: false,
      redaction: true,
    });
    expect(session._enableRecording).toBe(false);

    session.sessionOptions.recordingOptions = resolveRecordingOptions(false);
    expect(session._enableRecording).toBe(false);
  });

  it.each([true, { audio: false, transcript: true }] as const)(
    'excludes live metrics and usage from reports when record is %j',
    (record) => {
      const session = new AgentSession({ vad: null });
      session.sessionOptions.recordingOptions = resolveRecordingOptions(record);
      const metricsEvents: MetricsCollectedEvent[] = [];
      const usageEvents: SessionUsageUpdatedEvent[] = [];
      session.on(AgentSessionEventTypes.MetricsCollected, (event) => metricsEvents.push(event));
      session.on(AgentSessionEventTypes.SessionUsageUpdated, (event) => usageEvents.push(event));

      for (let i = 0; i < 3; i += 1) {
        const metrics: STTMetrics = {
          type: 'stt_metrics',
          label: 'stt',
          requestId: String(i),
          timestamp: Date.now(),
          durationMs: 0,
          audioDurationMs: 1000,
          streamed: true,
        };
        session._usageCollector.collect(metrics);
        session.emit(
          AgentSessionEventTypes.MetricsCollected,
          createMetricsCollectedEvent({ metrics }),
        );
        session.emit(
          AgentSessionEventTypes.SessionUsageUpdated,
          createSessionUsageUpdatedEvent({ usage: session.usage }),
        );
      }
      session.emit(AgentSessionEventTypes.Close, createCloseEvent(CloseReason.USER_INITIATED));

      const report = createSessionReport({
        jobId: 'job',
        roomId: 'room-id',
        room: 'room',
        options: session.sessionOptions,
        events: session._recordedEvents,
        chatHistory: ChatContext.empty(),
        modelUsage: session._usageCollector.flatten(),
      });

      expect(metricsEvents).toHaveLength(3);
      expect(usageEvents).toHaveLength(3);
      expect(report.events.at(-1)?.type).toBe('close');
      expect(report.events.every((event) => event.type !== 'metrics_collected')).toBe(true);
      expect(report.events.every((event) => event.type !== 'session_usage_updated')).toBe(true);
      expect(report.modelUsage?.map(filterZeroValues)).toEqual(
        usageEvents.at(-1)?.usage.modelUsage,
      );
      expect(sessionReportToJSON(report).usage).toEqual([
        { type: 'stt_usage', provider: '', model: '', audio_duration: 3 },
      ]);
    },
  );
});

describe('AgentSession user input transcription', () => {
  it('resets the away timer on final transcripts when not speaking', () => {
    const session = new AgentSession({ userAwayTimeout: 15 });
    const internals = session as AgentSessionInternals;

    internals._agentState = 'listening';
    internals._userState = 'listening';

    const finalTranscript = createUserInputTranscribedEvent({
      transcript: 'hello',
      isFinal: true,
    });
    const interimTranscript = createUserInputTranscribedEvent({
      transcript: 'hello',
      isFinal: false,
    });

    const setTimer = vi.spyOn(internals, '_setUserAwayTimer').mockImplementation(() => {});
    session.emit(AgentSessionEventTypes.UserInputTranscribed, finalTranscript);
    expect(setTimer).toHaveBeenCalledOnce();
    expect(session.userState).toBe('listening');
    setTimer.mockRestore();

    const setTimerForInterim = vi
      .spyOn(internals, '_setUserAwayTimer')
      .mockImplementation(() => {});
    session.emit(AgentSessionEventTypes.UserInputTranscribed, interimTranscript);
    expect(setTimerForInterim).not.toHaveBeenCalled();
    setTimerForInterim.mockRestore();

    internals._userState = 'speaking';
    const setTimerWhileSpeaking = vi
      .spyOn(internals, '_setUserAwayTimer')
      .mockImplementation(() => {});
    session.emit(AgentSessionEventTypes.UserInputTranscribed, finalTranscript);
    expect(setTimerWhileSpeaking).not.toHaveBeenCalled();
    setTimerWhileSpeaking.mockRestore();
  });
});

describe('AgentSession STT error tolerance', () => {
  function sttError(): STTError {
    return {
      type: 'stt_error',
      timestamp: Date.now(),
      label: 'test',
      error: new APIConnectionError({ message: 'stt unavailable' }),
      recoverable: false,
    };
  }

  type Internals = AgentSessionCloseInternals & { sttErrorCounts: number };

  it('tolerates STT connection failures up to maxUnrecoverableErrors', async () => {
    const session = new AgentSession({ vad: null, connOptions: { maxUnrecoverableErrors: 1 } });
    const internals = session as unknown as Internals;

    session._onError(sttError());
    expect(internals.closingTask).toBeNull();
    expect(internals.sttErrorCounts).toBe(1);

    session._onError(sttError());
    expect(internals.closingTask).not.toBeNull();
    await internals.closingTask;
  });

  it('resets the STT error count on a real user transcript', async () => {
    const session = new AgentSession({ vad: null, connOptions: { maxUnrecoverableErrors: 1 } });
    const internals = session as unknown as Internals;

    session._onError(sttError());
    expect(internals.sttErrorCounts).toBe(1);

    session.emit(
      AgentSessionEventTypes.UserInputTranscribed,
      createUserInputTranscribedEvent({ transcript: 'hello', isFinal: true }),
    );
    expect(internals.sttErrorCounts).toBe(0);

    // an empty placeholder transcript is not a recovery
    session._onError(sttError());
    session.emit(
      AgentSessionEventTypes.UserInputTranscribed,
      createUserInputTranscribedEvent({ transcript: '', isFinal: false }),
    );
    expect(internals.sttErrorCounts).toBe(1);

    session._onError(sttError());
    expect(internals.closingTask).not.toBeNull();
    await internals.closingTask;
  });
});

describe('AgentSession close with in-flight updateAgent', () => {
  it('closes nextActivity and releases its TTS ref when session closes mid-handoff', async () => {
    const { Agent } = await import('./agent.js');
    const { TTS } = await import('../tts/tts.js');

    let releaseCount = 0;
    const fakeTts = Object.create(TTS.prototype) as InstanceType<typeof TTS>;
    Object.defineProperty(fakeTts, 'label', { value: 'fake-tts' });
    fakeTts.prewarm = () => {};
    fakeTts.releaseIdleConnections = async () => {
      releaseCount += 1;
    };

    const session = new AgentSession({ vad: null, tts: fakeTts });
    const drainStarted = new Future<void>();
    const finishDrain = new Future<void>();

    const agentA = new Agent({ instructions: 'agent A' });
    const agentB = new Agent({ instructions: 'agent B' });

    await session.start({ agent: agentA });

    const initialActivity = session._activity!;
    const origDrain = initialActivity.drain.bind(initialActivity);
    vi.spyOn(initialActivity, 'drain').mockImplementation(async (opts) => {
      drainStarted.resolve();
      await finishDrain.await;
      return origDrain(opts);
    });

    session.updateAgent(agentB);
    await drainStarted.await;

    const closePromise = session.close();
    await new Promise<void>((resolve) => setImmediate(resolve));

    finishDrain.resolve();
    await closePromise;

    // Both the session's retain and initialActivity + nextActivity retains must be balanced
    expect(releaseCount).toBe(1);
    expect(session._nextActivity).toBeUndefined();
    expect(session._activity).toBeUndefined();
  });

  it('does not deadlock if close() is called inside Agent.onExit during updateAgent', async () => {
    const { Agent } = await import('./agent.js');
    const session = new AgentSession({ vad: null });

    class ExitClosingAgent extends Agent {
      override async onExit(): Promise<void> {
        session.shutdown();
      }
    }

    const agentA = new ExitClosingAgent({ instructions: 'agent A' });
    const agentB = new Agent({ instructions: 'agent B' });

    await session.start({ agent: agentA });
    session.updateAgent(agentB);

    await vi.waitFor(() => {
      expect(session._started).toBe(false);
      expect(session._activity).toBeUndefined();
    });
  });
  it('does not detach target agent if started in another session before aborted handoff closes', async () => {
    const { Agent } = await import('./agent.js');
    const session1 = new AgentSession({ vad: null });
    const session2 = new AgentSession({ vad: null });

    const drainStarted = new Future<void>();
    const finishDrain = new Future<void>();

    const agentA = new Agent({ instructions: 'agent A' });
    const sharedTarget = new Agent({ instructions: 'shared target' });

    await session1.start({ agent: agentA });

    const initialActivity = session1._activity!;
    const origDrain = initialActivity.drain.bind(initialActivity);
    vi.spyOn(initialActivity, 'drain').mockImplementation(async (opts) => {
      drainStarted.resolve();
      await finishDrain.await;
      return origDrain(opts);
    });

    session1.updateAgent(sharedTarget);
    await drainStarted.await;

    // Start sharedTarget in session2 while session1 is still draining agentA
    await session2.start({ agent: sharedTarget });
    const session2Activity = session2._activity;
    expect(sharedTarget._agentActivity).toBe(session2Activity);

    const closePromise = session1.close();
    await new Promise<void>((resolve) => setImmediate(resolve));

    finishDrain.resolve();
    await closePromise;

    // Closing session1's unstarted nextActivity must not detach sharedTarget from session2
    expect(sharedTarget._agentActivity).toBe(session2Activity);
    expect(sharedTarget.session).toBe(session2);

    await session2.close();
  });
});
