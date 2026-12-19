// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0

/**
 * Integration tests for `AudioRecognition` audio turn-detection wiring.
 *
 * Recognition owns all streaming turn-detection policy: it holds the in-flight
 * inference request's future (`turnDetectorPredictionFut`), starts requests on
 * VAD events only, awaits the future with the model `predictionTimeout` in the
 * eou bounce, and flushes the stream on turn commits. Covered here:
 *
 * 1. Resumed speech during the endpointing window: a `START_OF_SPEECH`
 *    mid-bounce cancels the in-flight eou task so the prior turn doesn't ship.
 * 2. `onEotPrediction` dedup across the vad-EOS and stt-final triggers that
 *    share one resolved prediction future.
 * 3. The prediction-future lifecycle against VAD events: requests start
 *    exclusively on the silence tick, resumed speech rearms the next pause, SOS
 *    teardown, the flushed-turn short-circuit for late stt finals, and the
 *    predict-timeout fallback signal.
 * 4. The `minSilenceDuration` validation guarding an audio-EOT + VAD pairing.
 *
 * The stream-side request lifecycle lives in `inference/eot/base.test.ts`.
 */
import { type AudioFrame, ParticipantKind } from '@livekit/rtc-node';
import { describe, expect, it, vi } from 'vitest';
import {
  BaseStreamingTurnDetector,
  type BaseStreamingTurnDetectorOptions,
  BaseStreamingTurnDetectorStream,
  type FlushSentinel,
  MIN_SILENCE_DURATION_MS,
  type StreamingTurnDetectionTransport,
  type TurnDetectionEvent,
} from '../inference/eot/base.js';
import { ThresholdOptions, type TurnDetectorModel } from '../inference/eot/languages.js';
import { type LanguageCode, asLanguageCode } from '../language.js';
import { ChatContext } from '../llm/chat_context.js';
import type { Logger } from '../log.js';
import { initializeLogger } from '../log.js';
import { type SpeechEvent, SpeechEventType } from '../stt/stt.js';
import * as traceTypes from '../telemetry/trace_types.js';
import { Future } from '../utils.js';
import { type VAD, type VADEvent, VADEventType } from '../vad.js';
import {
  AudioRecognition,
  type AudioRecognitionOptions,
  type EndOfTurnInfo,
  type RecognitionHooks,
  type _TurnDetector,
} from './audio_recognition.js';

initializeLogger({ pretty: false, level: 'silent' });

/** White-box view of the `AudioRecognition` internals these tests drive. */
interface RecognitionInternals {
  speaking: boolean;
  isAgentSpeaking: boolean;
  speechStartTime?: number;
  vad?: VAD;
  turnDetector?: _TurnDetector | BaseStreamingTurnDetector;
  turnDetectorStream?: BaseStreamingTurnDetectorStream;
  turnDetectorPredictionFut?: Future<TurnDetectionEvent>;
  turnDetectorFlushed: boolean;
  turnDetectorLatePredictionWarned: boolean;
  lastEmittedEotPrediction?: TurnDetectionEvent;
  lastSpeakingTime?: number;
  userTurnStart?: number;
  lastLanguage?: LanguageCode;
  audioTranscript: string;
  audioInterimTranscript: string;
  audioPreflightTranscript: string;
  sttRequestIds: string[];
  bounceEOUTask?: {
    result: Promise<void>;
    cancel: () => void;
    cancelAndWait: () => Promise<void>;
    done: boolean;
  };
  runEOUDetection: (chatCtx: ChatContext, trigger?: 'vad' | 'stt' | 'manual') => void;
  createVadTask: (vad: VAD | undefined, signal: AbortSignal) => Promise<void>;
  checkVadSilenceRequirement: (detector?: _TurnDetector | BaseStreamingTurnDetector) => void;
  updateLastLanguage: (language: LanguageCode, transcript: string) => void;
  updateTurnDetector: (detector: _TurnDetector | BaseStreamingTurnDetector | undefined) => void;
  clearUserTurn: () => void;
  stt?: unknown;
  sttPipeline?: { manualFlush: boolean; flush: () => boolean };
  sttFlushRequested: boolean;
  closeWakeController: AbortController;
  logger: Logger;
  onSTTEvent: (ev: SpeechEvent) => Promise<void>;
}

function makeHooks(): RecognitionHooks {
  return {
    interruptionByAudioActivityEnabled: false,
    onOverlapSpeech: vi.fn(),
    onBackchannelConfirmed: vi.fn(),
    onStartOfSpeech: vi.fn(),
    onVADInferenceDone: vi.fn(),
    onEndOfSpeech: vi.fn(),
    onInterimTranscript: vi.fn(),
    onFinalTranscript: vi.fn(),
    onEotPrediction: vi.fn(),
    onAgentBackchannelOpportunity: vi.fn(),
    onPreemptiveGeneration: vi.fn(),
    onUserTurnExceeded: vi.fn(),
    retrieveChatCtx: () => ChatContext.empty(),
    onEndOfTurn: vi.fn(async () => false), // don't commit by default
  };
}

function makeRecognition(opts: Partial<AudioRecognitionOptions> = {}): {
  recognition: AudioRecognition;
  internals: RecognitionInternals;
  hooks: RecognitionHooks;
} {
  const hooks = makeHooks();
  const full: AudioRecognitionOptions = {
    recognitionHooks: hooks,
    stt: undefined,
    vad: undefined,
    interruptionDetection: undefined,
    turnDetectionMode: 'vad',
    minEndpointingDelay: 10,
    maxEndpointingDelay: 500,
    getLinkedParticipant: () => ({ sid: 'p1', identity: 'bob', kind: ParticipantKind.AGENT }),
    ...opts,
  };
  const recognition = new AudioRecognition(full);
  return { recognition, internals: recognition as unknown as RecognitionInternals, hooks };
}

/**
 * A fake audio-EOT detector stream that passes `instanceof BaseStreamingTurnDetectorStream`
 * (so `runEOUDetection` selects the audio path). `predict` hands out a fresh
 * pending future each call, mirroring the real stream; tests install
 * resolved/pending futures directly on `internals.turnDetectorPredictionFut` to
 * model cached/awaiting predictions.
 */
function makeAudioStream(): BaseStreamingTurnDetectorStream {
  const stream = Object.create(BaseStreamingTurnDetectorStream.prototype);
  Object.defineProperties(stream, {
    model: { value: 'turn-detector-v1', writable: true },
    provider: { value: 'livekit', writable: true },
  });
  stream.supportsLanguage = vi.fn(async () => true);
  stream.unlikelyThreshold = vi.fn(async () => 0.5);
  // backchannel disabled by default (server sent no thresholds); the
  // backchannel-emit tests override this with a positive threshold.
  stream.backchannelThreshold = vi.fn(async () => undefined);
  Object.defineProperty(stream, 'predictionTimeout', { value: 10 });
  stream.predict = vi.fn(() => new Future<TurnDetectionEvent>());
  stream.cancelInference = vi.fn();
  stream.flush = vi.fn();
  stream.onStartOfAgentSpeech = vi.fn();
  stream.onEndOfAgentSpeech = vi.fn();
  stream.onEndOfUserSpeech = vi.fn();
  stream.onStartOfUserSpeech = vi.fn();
  return stream as BaseStreamingTurnDetectorStream;
}

function makeAudioDetector(stream: BaseStreamingTurnDetectorStream): BaseStreamingTurnDetector {
  const detector = Object.create(BaseStreamingTurnDetector.prototype);
  detector.stream = vi.fn(() => stream);
  return detector as BaseStreamingTurnDetector;
}

class TurnStartTransport implements StreamingTurnDetectionTransport {
  turnStarts: number[] = [];
  private stream?: BaseStreamingTurnDetectorStream;

  attach(stream: BaseStreamingTurnDetectorStream): void {
    this.stream = stream;
  }
  async run(): Promise<void> {
    await this.stream?._drainAudioChannel();
  }
  runInference(): void {}
  async pushFrame(_frame: AudioFrame): Promise<void> {}
  onStartOfTurn(elapsed: number): void {
    this.turnStarts.push(elapsed);
  }
  async flush(_sentinel: FlushSentinel): Promise<void> {}
  detach(): void {}
}

class TurnStartDetector extends BaseStreamingTurnDetector {
  get model(): TurnDetectorModel {
    return 'turn-detector-v1-mini';
  }
  stream(): BaseStreamingTurnDetectorStream {
    throw new Error('unused');
  }
}

function makeRecordingStream(): {
  stream: BaseStreamingTurnDetectorStream;
  transport: TurnStartTransport;
} {
  const opts: BaseStreamingTurnDetectorOptions = {
    sampleRate: 16000,
    thresholds: new ThresholdOptions('turn-detector-v1-mini', {}),
  };
  const transport = new TurnStartTransport();
  return {
    stream: new BaseStreamingTurnDetectorStream({
      detector: new TurnStartDetector(opts),
      opts,
      transport,
    }),
    transport,
  };
}

async function finishTurnStarts(
  stream: BaseStreamingTurnDetectorStream,
  transport: TurnStartTransport,
): Promise<number[]> {
  stream.endInput();
  await flush();
  await flush();
  return transport.turnStarts;
}

/** A resolved prediction future, as if the transport already answered. */
function resolvedPrediction(
  probability: number,
  opts: {
    inferenceDuration?: number;
    detectionDelay?: number;
    backchannelProbability?: number;
  } = {},
): { fut: Future<TurnDetectionEvent>; event: TurnDetectionEvent } {
  const event: TurnDetectionEvent = {
    type: 'eot_prediction',
    endOfTurnProbability: probability,
    lastSpeakingTimeMs: 0,
    inferenceDuration: opts.inferenceDuration,
    detectionDelay: opts.detectionDelay,
    backchannelProbability: opts.backchannelProbability,
  };
  const fut = new Future<TurnDetectionEvent>();
  fut.resolve(event);
  return { fut, event };
}

function predictMock(stream: BaseStreamingTurnDetectorStream): ReturnType<typeof vi.fn> {
  return stream.predict as unknown as ReturnType<typeof vi.fn>;
}

function cancelInferenceMock(stream: BaseStreamingTurnDetectorStream): ReturnType<typeof vi.fn> {
  return stream.cancelInference as unknown as ReturnType<typeof vi.fn>;
}

function inferenceDone(rawAccumulatedSpeech: number, rawAccumulatedSilence = 0): VADEvent {
  return {
    type: VADEventType.INFERENCE_DONE,
    samplesIndex: 0,
    timestamp: 0,
    speechDuration: 0,
    silenceDuration: 0,
    frames: [],
    probability: 0,
    inferenceDuration: 0,
    speaking: false,
    rawAccumulatedSilence,
    rawAccumulatedSpeech,
  };
}

function startOfSpeech(): VADEvent {
  return {
    type: VADEventType.START_OF_SPEECH,
    samplesIndex: 0,
    timestamp: 0,
    speechDuration: 500,
    silenceDuration: 0,
    frames: [],
    probability: 0,
    inferenceDuration: 0,
    speaking: true,
    rawAccumulatedSilence: 0,
    rawAccumulatedSpeech: 500,
  };
}

function endOfSpeech(): VADEvent {
  return {
    type: VADEventType.END_OF_SPEECH,
    samplesIndex: 0,
    timestamp: 0,
    speechDuration: 0,
    silenceDuration: 300,
    frames: [],
    probability: 0,
    inferenceDuration: 0,
    speaking: false,
    rawAccumulatedSilence: 300,
    rawAccumulatedSpeech: 0,
  };
}

/** Let queued microtasks + the VAD loop body run to completion. */
function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe('TestLanguageTracking', () => {
  it('does not replace a concrete language with a non-specific language', () => {
    const { internals } = makeRecognition();
    internals.lastLanguage = asLanguageCode('en');

    internals.updateLastLanguage(asLanguageCode('multi'), 'ambiguous phrase');

    expect(internals.lastLanguage).toBe(asLanguageCode('en'));
  });

  it('does not initialize language with a non-specific language', () => {
    const { internals } = makeRecognition();
    internals.lastLanguage = undefined;

    internals.updateLastLanguage(asLanguageCode('multi'), 'we');

    expect(internals.lastLanguage).toBeUndefined();
  });

  it('still updates concrete language after a long transcript', () => {
    const { internals } = makeRecognition();
    internals.lastLanguage = asLanguageCode('en');

    internals.updateLastLanguage(asLanguageCode('fr'), 'bonjour');

    expect(internals.lastLanguage).toBe(asLanguageCode('fr'));
  });
});

/**
 * Drive `createVadTask` against a scripted VAD stream so VAD events flow
 * through the real handler. `feed()` resolves once the event has been processed
 * and the loop has parked awaiting the next one.
 */
function runScriptedVad(internals: RecognitionInternals): {
  feed: (ev: VADEvent) => Promise<void>;
  stop: () => Promise<void>;
} {
  let resolveNext: ((r: IteratorResult<VADEvent>) => void) | null = null;
  const buffered: VADEvent[] = [];
  let closed = false;

  const stream = {
    updateInputStream(_s: unknown) {},
    detachInputStream() {},
    close() {
      closed = true;
      if (resolveNext) {
        resolveNext({ done: true, value: undefined as never });
        resolveNext = null;
      }
    },
    [Symbol.asyncIterator](): AsyncIterator<VADEvent> {
      return {
        next(): Promise<IteratorResult<VADEvent>> {
          if (buffered.length > 0) {
            return Promise.resolve({ done: false, value: buffered.shift()! });
          }
          if (closed) {
            return Promise.resolve({ done: true, value: undefined as never });
          }
          return new Promise((res) => {
            resolveNext = res;
          });
        },
      };
    },
  };

  const vad = { stream: () => stream } as unknown as VAD;
  const controller = new AbortController();
  const task = internals.createVadTask(vad, controller.signal);

  return {
    async feed(ev: VADEvent) {
      if (resolveNext) {
        const res = resolveNext;
        resolveNext = null;
        res({ done: false, value: ev });
      } else {
        buffered.push(ev);
      }
      await flush();
      await flush();
    },
    async stop() {
      controller.abort();
      await task.catch(() => {});
    },
  };
}

describe('VAD task lifecycle', () => {
  it('ends speech when the VAD task closes mid-speech', async () => {
    const { internals, hooks } = makeRecognition();
    const vad = runScriptedVad(internals);

    await vad.feed(startOfSpeech());
    expect(internals.speaking).toBe(true);

    await vad.stop();

    expect(hooks.onEndOfSpeech).toHaveBeenCalledWith(undefined, expect.any(Number));
    expect(internals.speaking).toBe(false);
  });
});

describe('Turn detector speech lifecycle', () => {
  it('forwards agent speech boundaries', async () => {
    const { recognition, internals } = makeRecognition();
    const stream = makeAudioStream();
    internals.turnDetectorStream = stream;

    await recognition.onStartOfAgentSpeech(10_000);
    await recognition.onEndOfAgentSpeech(12_000);

    expect(stream.onStartOfAgentSpeech).toHaveBeenCalledWith(10_000);
    expect(stream.onEndOfAgentSpeech).toHaveBeenCalledWith(12_000);
  });

  it.each([true, false])(
    'ends agent speech when detaching a stream (speaking=%s)',
    async (speaking) => {
      const { recognition, internals } = makeRecognition();
      const stream = makeAudioStream();
      internals.turnDetectorStream = stream;
      if (speaking) await recognition.onStartOfAgentSpeech(10_000);

      expect(recognition.detachTurnDetector()).toBe(stream);
      expect(stream.onEndOfAgentSpeech).toHaveBeenCalledTimes(speaking ? 1 : 0);
    },
  );

  it('forwards the backdated user end and every resumed onset', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    const { internals } = makeRecognition();
    const stream = makeAudioStream();
    internals.turnDetectorStream = stream;
    const vad = runScriptedVad(internals);
    try {
      await vad.feed(startOfSpeech());
      await vad.feed(endOfSpeech());
      now.mockReturnValue(11_000);
      await vad.feed(startOfSpeech());

      expect(stream.onEndOfUserSpeech).toHaveBeenCalledWith(9700);
      expect(stream.onStartOfUserSpeech).toHaveBeenNthCalledWith(1, 9500, { newTurn: true });
      expect(stream.onStartOfUserSpeech).toHaveBeenNthCalledWith(2, 10_500, { newTurn: false });
    } finally {
      vi.restoreAllMocks();
      await vad.stop();
    }
  });

  it('starts the turn again for a reply after a backchannel', async () => {
    const now = vi.spyOn(Date, 'now');
    const { recognition, internals } = makeRecognition();
    const { stream, transport } = makeRecordingStream();
    internals.turnDetectorStream = stream;
    const vad = runScriptedVad(internals);
    try {
      await recognition.onStartOfAgentSpeech(9000);
      now.mockReturnValue(10_000);
      await vad.feed(startOfSpeech());
      now.mockReturnValue(11_000);
      await vad.feed(endOfSpeech());
      await recognition.onEndOfAgentSpeech(11_500);
      now.mockReturnValue(13_000);
      await vad.feed(startOfSpeech());

      expect(await finishTurnStarts(stream, transport)).toEqual([1000, 1000]);
    } finally {
      vi.restoreAllMocks();
      await vad.stop();
      await stream.aclose();
    }
  });

  it('keeps the start when the reply began over agent speech', async () => {
    const now = vi.spyOn(Date, 'now');
    const { recognition, internals } = makeRecognition();
    const { stream, transport } = makeRecordingStream();
    internals.turnDetectorStream = stream;
    const vad = runScriptedVad(internals);
    try {
      await recognition.onStartOfAgentSpeech(9000);
      now.mockReturnValue(10_000);
      await vad.feed(startOfSpeech());
      await recognition.onEndOfAgentSpeech(9700);
      now.mockReturnValue(11_000);
      await vad.feed(endOfSpeech());
      now.mockReturnValue(13_000);
      await vad.feed(startOfSpeech());

      expect(await finishTurnStarts(stream, transport)).toEqual([1000]);
    } finally {
      vi.restoreAllMocks();
      await vad.stop();
      await stream.aclose();
    }
  });

  it('keeps one turn after a handoff detaches during agent speech', async () => {
    const now = vi.spyOn(Date, 'now');
    const old = makeRecognition();
    const recording = makeRecordingStream();
    old.internals.turnDetectorStream = recording.stream;
    await old.recognition.onStartOfAgentSpeech(9000);
    now.mockReturnValue(10_000);

    const next = makeRecognition();
    next.internals.turnDetectorStream = old.recognition.detachTurnDetector();
    const vad = runScriptedVad(next.internals);
    try {
      now.mockReturnValue(11_000);
      await vad.feed(startOfSpeech());
      now.mockReturnValue(12_000);
      await vad.feed(endOfSpeech());
      now.mockReturnValue(13_000);
      await vad.feed(startOfSpeech());

      expect(await finishTurnStarts(recording.stream, recording.transport)).toEqual([1000]);
    } finally {
      vi.restoreAllMocks();
      await vad.stop();
      await recording.stream.aclose();
    }
  });
});

describe('TestResumedSpeechAbortsCommit', () => {
  it('cancels the in-flight bounce when VAD start-of-speech arrives during endpointing', async () => {
    const { internals, hooks } = makeRecognition();
    const stream = makeAudioStream();
    internals.turnDetectorStream = stream;
    internals.turnDetector = makeAudioDetector(stream);
    // sub-threshold prediction (0.2 < 0.5) extends endpointing to maxDelay
    internals.turnDetectorPredictionFut = resolvedPrediction(0.2).fut;

    internals.runEOUDetection(ChatContext.empty(), 'vad');
    const task = internals.bounceEOUTask;
    expect(task).toBeDefined();

    // The bounce is parked in the ~500ms endpointing delay. Resumed speech
    // well inside that window tears the bounce down via the VAD SOS handler.
    await new Promise((r) => setTimeout(r, 50));
    const vad = runScriptedVad(internals);
    try {
      await vad.feed(startOfSpeech());
    } finally {
      await vad.stop();
    }

    await task!.result.catch(() => {});

    expect(hooks.onEndOfTurn).not.toHaveBeenCalled();
  });
});

describe('TestEotPredictionDedup', () => {
  it('emits onEotPrediction once across vad then stt triggers', async () => {
    const { internals, hooks } = makeRecognition();
    // One prediction per inference request — both triggers read this event by
    // reference from the held future.
    const { fut, event } = resolvedPrediction(0.2, { inferenceDuration: 50, detectionDelay: 100 });
    const stream = makeAudioStream();
    internals.turnDetectorStream = stream;
    internals.turnDetector = makeAudioDetector(stream);
    internals.turnDetectorPredictionFut = fut;

    // vad trigger: bounce emits, then parks in the endpointing sleep.
    internals.runEOUDetection(ChatContext.empty(), 'vad');
    await flush();
    await flush();
    expect(hooks.onEotPrediction).toHaveBeenCalledTimes(1);

    // stt trigger: cancels the parked vad bounce and runs a fresh one that
    // reads the same resolved future. Dedup must suppress a second emit.
    internals.runEOUDetection(ChatContext.empty(), 'stt');
    await flush();
    await flush();

    expect(hooks.onEotPrediction).toHaveBeenCalledTimes(1);
    expect(internals.lastEmittedEotPrediction).toBe(event);

    await internals.bounceEOUTask?.cancelAndWait().catch(() => {});
  });

  it('emits on every bounce for a text-based detector', async () => {
    const { internals, hooks } = makeRecognition();
    // A text detector is not a BaseStreamingTurnDetector → no streaming window,
    // so there's no shared prediction event and dedup never applies.
    const textDetector: _TurnDetector = {
      model: 'fake',
      provider: 'fake',
      supportsLanguage: vi.fn(async () => true),
      unlikelyThreshold: vi.fn(async () => 0.5),
      predictEndOfTurn: vi.fn(async () => 0.2),
    };
    internals.turnDetector = textDetector;
    internals.turnDetectorStream = undefined;
    internals.audioTranscript = 'hello there';

    internals.runEOUDetection(ChatContext.empty(), 'vad');
    await flush();
    await flush();
    expect(hooks.onEotPrediction).toHaveBeenCalledTimes(1);

    internals.runEOUDetection(ChatContext.empty(), 'stt');
    await flush();
    await flush();
    expect(hooks.onEotPrediction).toHaveBeenCalledTimes(2);

    await internals.bounceEOUTask?.cancelAndWait().catch(() => {});
  });

  it('clearUserTurn resets the dedup guard so the next turn emits again', () => {
    const { internals } = makeRecognition();
    internals.lastEmittedEotPrediction = resolvedPrediction(0.2).event;
    internals.audioInterimTranscript = '';
    internals.audioPreflightTranscript = '';
    internals.sttRequestIds = [];

    internals.clearUserTurn();

    expect(internals.lastEmittedEotPrediction).toBeUndefined();
  });
});

describe('TestBackchannelOpportunityEmit', () => {
  // `onAgentBackchannelOpportunity` fires whenever the backchannel probability
  // clears its threshold, regardless of end-of-turn; the event carries the
  // end-of-turn probability and threshold so AgentActivity can gauge how close
  // the pause is to a reply.
  async function drive(internals: RecognitionInternals): Promise<void> {
    internals.runEOUDetection(ChatContext.empty(), 'vad');
    await flush();
    await flush();
    await internals.bounceEOUTask?.cancelAndWait().catch(() => {});
  }

  it('emits with eot context when the turn continues', async () => {
    const { internals, hooks } = makeRecognition();
    const stream = makeAudioStream();
    stream.backchannelThreshold = vi.fn(async () => 0.5);
    internals.turnDetectorStream = stream;
    internals.turnDetector = makeAudioDetector(stream);
    // eot 0.2 < unlikely 0.5 → turn continues; backchannel 0.8 >= 0.5 → emit
    internals.turnDetectorPredictionFut = resolvedPrediction(0.2, {
      backchannelProbability: 0.8,
    }).fut;

    await drive(internals);

    expect(hooks.onAgentBackchannelOpportunity).toHaveBeenCalledTimes(1);
    const ev = (hooks.onAgentBackchannelOpportunity as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(ev.probability).toBeCloseTo(0.8);
    expect(ev.threshold).toBeCloseTo(0.5);
    expect(ev.endOfTurnProbability).toBeCloseTo(0.2);
    expect(ev.endOfTurnThreshold).toBeCloseTo(0.5);
  });

  it('emits once across vad then stt triggers (shares the eot dedupe)', async () => {
    const { internals, hooks } = makeRecognition();
    const stream = makeAudioStream();
    stream.backchannelThreshold = vi.fn(async () => 0.5);
    internals.turnDetectorStream = stream;
    internals.turnDetector = makeAudioDetector(stream);
    // both triggers read the same cached prediction by reference
    internals.turnDetectorPredictionFut = resolvedPrediction(0.2, {
      backchannelProbability: 0.8,
    }).fut;

    internals.runEOUDetection(ChatContext.empty(), 'vad');
    await flush();
    await flush();
    expect(hooks.onAgentBackchannelOpportunity).toHaveBeenCalledTimes(1);

    // stt trigger runs a fresh bounce against the same resolved future; the
    // dedupe that suppresses the second eot emit must suppress this too.
    internals.runEOUDetection(ChatContext.empty(), 'stt');
    await flush();
    await flush();

    expect(hooks.onAgentBackchannelOpportunity).toHaveBeenCalledTimes(1);
    await internals.bounceEOUTask?.cancelAndWait().catch(() => {});
  });

  it('emits with eot context when the turn ends', async () => {
    // The turn-continuing gate was dropped: a backchannel above threshold still
    // fires at end-of-turn, carrying the EOT context (probability past the
    // threshold) so AgentActivity can let it lead the reply.
    const { internals, hooks } = makeRecognition();
    const stream = makeAudioStream();
    stream.backchannelThreshold = vi.fn(async () => 0.5);
    internals.turnDetectorStream = stream;
    internals.turnDetector = makeAudioDetector(stream);
    // eot 0.9 >= unlikely 0.5 → turn ends; backchannel 0.8 >= 0.5 → still emits
    internals.turnDetectorPredictionFut = resolvedPrediction(0.9, {
      backchannelProbability: 0.8,
    }).fut;

    await drive(internals);

    expect(hooks.onAgentBackchannelOpportunity).toHaveBeenCalledTimes(1);
    const ev = (hooks.onAgentBackchannelOpportunity as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(ev.endOfTurnProbability).toBeCloseTo(0.9);
    expect(ev.endOfTurnThreshold).toBeCloseTo(0.5);
  });

  it('does not emit below threshold', async () => {
    const { internals, hooks } = makeRecognition();
    const stream = makeAudioStream();
    stream.backchannelThreshold = vi.fn(async () => 0.7);
    internals.turnDetectorStream = stream;
    internals.turnDetector = makeAudioDetector(stream);
    // backchannel 0.4 < 0.7 → no emit (turn continues at eot 0.2)
    internals.turnDetectorPredictionFut = resolvedPrediction(0.2, {
      backchannelProbability: 0.4,
    }).fut;

    await drive(internals);

    expect(hooks.onAgentBackchannelOpportunity).not.toHaveBeenCalled();
  });

  it('does not emit when backchannel is disabled', async () => {
    const { internals, hooks } = makeRecognition();
    const stream = makeAudioStream();
    // default fake threshold is undefined (server sent no backchannel defaults)
    internals.turnDetectorStream = stream;
    internals.turnDetector = makeAudioDetector(stream);
    internals.turnDetectorPredictionFut = resolvedPrediction(0.2, {
      backchannelProbability: 0.9,
    }).fut;

    await drive(internals);

    expect(hooks.onAgentBackchannelOpportunity).not.toHaveBeenCalled();
  });

  it('does not emit for a text-based detector', async () => {
    // A text detector produces no streaming prediction event, so there is no
    // backchannel probability to act on.
    const { internals, hooks } = makeRecognition();
    const textDetector: _TurnDetector = {
      model: 'fake',
      provider: 'fake',
      supportsLanguage: vi.fn(async () => true),
      unlikelyThreshold: vi.fn(async () => 0.5),
      predictEndOfTurn: vi.fn(async () => 0.2),
    };
    internals.turnDetector = textDetector;
    internals.turnDetectorStream = undefined;
    internals.audioTranscript = 'hello there';

    await drive(internals);

    expect(hooks.onAgentBackchannelOpportunity).not.toHaveBeenCalled();
  });
});

describe('TestPredictionFutureLifecycle', () => {
  it('silence tick starts a request once', async () => {
    const { internals, hooks } = makeRecognition();
    const stream = makeAudioStream();
    internals.turnDetectorStream = stream;
    internals.turnDetector = makeAudioDetector(stream);
    internals.speaking = true;
    const chatCtx = ChatContext.empty();
    chatCtx.addMessage({ role: 'assistant', content: 'How can I help?' });
    hooks.retrieveChatCtx = () => chatCtx;

    const vad = runScriptedVad(internals);
    try {
      await vad.feed(inferenceDone(0, 300));
      await vad.feed(inferenceDone(0, 400));

      expect(predictMock(stream)).toHaveBeenCalledOnce();
      expect(predictMock(stream)).toHaveBeenCalledWith(chatCtx);
      expect(internals.turnDetectorPredictionFut).toBeDefined();
    } finally {
      await vad.stop();
    }
  });

  it('reports every user speech start while preserving the turn start across VAD bursts', async () => {
    const { internals } = makeRecognition();
    const stream = makeAudioStream();
    internals.turnDetectorStream = stream;
    internals.turnDetector = makeAudioDetector(stream);
    const vad = runScriptedVad(internals);
    try {
      await vad.feed(startOfSpeech());
      const turnStart = internals.userTurnStart;
      await vad.feed(endOfSpeech());
      await vad.feed(startOfSpeech());
      expect(internals.userTurnStart).toBe(turnStart);
      expect(stream.onStartOfUserSpeech).toHaveBeenNthCalledWith(1, turnStart, { newTurn: true });
      expect(stream.onStartOfUserSpeech).toHaveBeenNthCalledWith(2, internals.speechStartTime, {
        newTurn: false,
      });
    } finally {
      await vad.stop();
    }
  });

  it('keeps the detector count when a turn has no known start', async () => {
    const { internals } = makeRecognition();
    const stream = makeAudioStream();
    internals.turnDetectorStream = stream;
    internals.turnDetector = makeAudioDetector(stream);
    const vad = runScriptedVad(internals);
    try {
      await vad.feed(endOfSpeech());
      expect(internals.userTurnStart).toBeDefined();
      expect(stream.onStartOfUserSpeech).not.toHaveBeenCalled();
    } finally {
      await vad.stop();
    }
  });

  it('resumed speech without SOS rearms the next pause', async () => {
    const { internals } = makeRecognition();
    const stream = makeAudioStream();
    internals.turnDetectorStream = stream;
    internals.turnDetector = makeAudioDetector(stream);
    internals.speaking = true;

    const vad = runScriptedVad(internals);
    try {
      await vad.feed(inferenceDone(0, 300));
      const firstFut = internals.turnDetectorPredictionFut;
      expect(firstFut).toBeDefined();
      firstFut!.resolve(resolvedPrediction(0.1).event);

      // Speech resumes inside the still-open VAD segment → drop the request.
      await vad.feed(inferenceDone(1, 0));
      expect(cancelInferenceMock(stream)).toHaveBeenCalledTimes(1);
      expect(cancelInferenceMock(stream)).toHaveBeenCalledWith();
      expect(internals.turnDetectorPredictionFut).toBeUndefined();

      // The next pause gets a fresh window.
      await vad.feed(inferenceDone(0, 300));
      expect(predictMock(stream).mock.calls.length).toBe(2);
      expect(internals.turnDetectorPredictionFut).toBeDefined();
      expect(internals.turnDetectorPredictionFut).not.toBe(firstFut);
    } finally {
      await vad.stop();
    }
  });

  it('silence tick starts a request even while the agent is speaking', async () => {
    // The agent-speaking gate was dropped: the silence tick warms a prediction
    // during the user's pause even while the agent is still speaking.
    const { internals } = makeRecognition();
    const stream = makeAudioStream();
    internals.turnDetectorStream = stream;
    internals.turnDetector = makeAudioDetector(stream);
    internals.speaking = true;
    internals.isAgentSpeaking = true;

    const vad = runScriptedVad(internals);
    try {
      await vad.feed(inferenceDone(0, 300));
      expect(predictMock(stream).mock.calls.length).toBe(1);
      expect(internals.turnDetectorPredictionFut).toBeDefined();
    } finally {
      await vad.stop();
    }
  });

  it('EOS consumes the silence-tick request without predicting', async () => {
    const { internals, hooks } = makeRecognition();
    const stream = makeAudioStream();
    internals.turnDetectorStream = stream;
    internals.turnDetector = makeAudioDetector(stream);
    internals.speaking = true;
    const { fut } = resolvedPrediction(0.9);
    internals.turnDetectorPredictionFut = fut;

    const vad = runScriptedVad(internals);
    try {
      await vad.feed(endOfSpeech());
      expect(predictMock(stream).mock.calls.length).toBe(0);
      expect(internals.turnDetectorPredictionFut).toBe(fut);
      expect(internals.bounceEOUTask).toBeDefined();
      await internals.bounceEOUTask!.result.catch(() => {});
      expect(hooks.onEotPrediction).toHaveBeenCalledTimes(1);
    } finally {
      await vad.stop();
    }
  });

  it('SOS tears down the request and rearms', async () => {
    const { internals } = makeRecognition();
    const stream = makeAudioStream();
    internals.turnDetectorStream = stream;
    internals.turnDetector = makeAudioDetector(stream);
    internals.turnDetectorPredictionFut = new Future<TurnDetectionEvent>();
    internals.turnDetectorFlushed = true;

    const vad = runScriptedVad(internals);
    try {
      await vad.feed(startOfSpeech());
      expect(cancelInferenceMock(stream)).toHaveBeenCalledTimes(1);
      expect(cancelInferenceMock(stream)).toHaveBeenCalledWith();
      expect(internals.turnDetectorPredictionFut).toBeUndefined();
      expect(internals.turnDetectorFlushed).toBe(false);
    } finally {
      await vad.stop();
    }
  });

  it('EOS never starts a request', async () => {
    const { internals } = makeRecognition();
    const stream = makeAudioStream();
    internals.turnDetectorStream = stream;
    internals.turnDetector = makeAudioDetector(stream);

    const vad = runScriptedVad(internals);
    try {
      await vad.feed(endOfSpeech());
      expect(predictMock(stream).mock.calls.length).toBe(0);
      expect(internals.turnDetectorPredictionFut).toBeUndefined();

      const { fut } = resolvedPrediction(0.9);
      internals.turnDetectorPredictionFut = fut;
      await vad.feed(endOfSpeech());
      expect(predictMock(stream).mock.calls.length).toBe(0);
      expect(internals.turnDetectorPredictionFut).toBe(fut);
    } finally {
      await vad.stop();
    }
  });

  it('late stt final after flush short-circuits and warns once', async () => {
    const { internals, hooks } = makeRecognition();
    const stream = makeAudioStream();
    internals.turnDetectorStream = stream;
    internals.turnDetector = makeAudioDetector(stream);
    internals.turnDetectorFlushed = true;

    for (let i = 0; i < 2; i++) {
      internals.runEOUDetection(ChatContext.empty(), 'stt');
      expect(internals.bounceEOUTask).toBeDefined();
      await internals.bounceEOUTask!.result.catch(() => {});
    }

    expect(predictMock(stream).mock.calls.length).toBe(0);
    expect(hooks.onEotPrediction).not.toHaveBeenCalled();
    // Warn-once: the flag flips on the first late prediction, debug after.
    expect(internals.turnDetectorLatePredictionWarned).toBe(true);
  });

  it('predict timeout signals fallback and drops the future', async () => {
    const { internals, hooks } = makeRecognition();
    const stream = makeAudioStream();
    const debug = vi.fn();
    internals.logger = { debug, warn: vi.fn(), error: vi.fn() } as unknown as Logger;
    internals.turnDetectorStream = stream;
    internals.turnDetector = makeAudioDetector(stream);
    cancelInferenceMock(stream).mockImplementation(() => {
      Object.defineProperty(stream, 'model', { value: 'turn-detector-v1-mini' });
    });
    // A pending future that never resolves → times out at predictionTimeout.
    internals.turnDetectorPredictionFut = new Future<TurnDetectionEvent>();

    internals.runEOUDetection(ChatContext.empty(), 'vad');
    expect(internals.bounceEOUTask).toBeDefined();
    await internals.bounceEOUTask!.result.catch(() => {});

    expect(cancelInferenceMock(stream)).toHaveBeenCalledTimes(1);
    expect(cancelInferenceMock(stream)).toHaveBeenCalledWith({ timedOut: true });
    expect(internals.turnDetectorPredictionFut).toBeUndefined();
    expect(hooks.onEotPrediction).not.toHaveBeenCalled();
    expect(stream.unlikelyThreshold).not.toHaveBeenCalled();
    expect(hooks.onEndOfTurn).toHaveBeenCalledTimes(1);
    expect(debug).toHaveBeenCalledWith(
      expect.objectContaining({
        [traceTypes.ATTR_EOU_MODEL]: 'turn-detector-v1',
        [traceTypes.ATTR_EOU_PROVIDER]: 'livekit',
      }),
      'eot prediction',
    );
  });

  it('commit flushes the stream and marks the turn flushed', async () => {
    const { internals, hooks } = makeRecognition();
    (hooks.onEndOfTurn as ReturnType<typeof vi.fn>).mockResolvedValue(true);
    const stream = makeAudioStream();
    internals.turnDetectorStream = stream;
    internals.turnDetector = makeAudioDetector(stream);
    // confident → no maxDelay extension
    internals.turnDetectorPredictionFut = resolvedPrediction(0.9).fut;

    internals.runEOUDetection(ChatContext.empty(), 'vad');
    expect(internals.bounceEOUTask).toBeDefined();
    await internals.bounceEOUTask!.result.catch(() => {});

    expect(stream.flush).toHaveBeenCalledWith('turn committed');
    expect(internals.turnDetectorPredictionFut).toBeUndefined();
    expect(internals.turnDetectorFlushed).toBe(true);
  });
});

describe('TestVadMinSilenceRequirement', () => {
  // The audio EOT detector needs ~200ms of trailing silence, so the VAD must
  // report END_OF_SPEECH no earlier than that floor + a 50ms margin.
  const requiredMs = MIN_SILENCE_DURATION_MS + 50;
  const fakeVad = (minSilenceDuration: number | null): VAD =>
    ({ minSilenceDuration }) as unknown as VAD;

  it('raises when min silence is too low for an audio detector', () => {
    const { internals } = makeRecognition();
    internals.vad = fakeVad(requiredMs - 1);
    internals.turnDetector = makeAudioDetector(makeAudioStream());

    expect(() => internals.checkVadSilenceRequirement()).toThrow(/minSilenceDuration/);
  });

  it('passes when min silence is adequate', () => {
    const { internals } = makeRecognition();
    internals.vad = fakeVad(requiredMs + 250);
    internals.turnDetector = makeAudioDetector(makeAudioStream());

    expect(() => internals.checkVadSilenceRequirement()).not.toThrow();
  });

  it('skips validation for a non-audio detector', () => {
    const { internals } = makeRecognition();
    internals.vad = fakeVad(requiredMs - 1);
    internals.turnDetector = { model: 'x', provider: 'x' } as unknown as _TurnDetector;

    expect(() => internals.checkVadSilenceRequirement()).not.toThrow();
  });

  it('skips validation when there is no VAD', () => {
    const { internals } = makeRecognition();
    internals.vad = undefined;
    internals.turnDetector = makeAudioDetector(makeAudioStream());

    expect(() => internals.checkVadSilenceRequirement()).not.toThrow();
  });

  it('skips validation when the VAD exposes no min-silence knob', () => {
    const { internals } = makeRecognition();
    // A VAD whose minSilenceDuration is null can't be validated → allowed.
    internals.vad = fakeVad(null);
    internals.turnDetector = makeAudioDetector(makeAudioStream());

    expect(() => internals.checkVadSilenceRequirement()).not.toThrow();
  });

  it('updateTurnDetector validates the pairing before building a stream', () => {
    const { internals } = makeRecognition();
    internals.vad = fakeVad(requiredMs - 1);
    const stream = makeAudioStream();
    const detector = makeAudioDetector(stream);

    expect(() => internals.updateTurnDetector(detector)).toThrow(/minSilenceDuration/);

    // Aborted before adopting the detector or opening a stream.
    expect(internals.turnDetectorStream).toBeUndefined();
    expect((detector.stream as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
  });
});

describe('AudioRecognition — STT final after a committed turn', () => {
  function sttEvent(type: SpeechEventType, text = ''): SpeechEvent {
    return {
      type,
      alternatives: text
        ? [{ language: asLanguageCode('en'), text, startTime: 0, endTime: 0, confidence: 1 }]
        : [],
    };
  }

  it('commits a final that arrives after END_OF_SPEECH committed the previous utterance', async () => {
    // https://github.com/livekit/agents/issues/7699
    const { recognition, hooks } = makeRecognition({
      turnDetectionMode: 'stt',
      minEndpointingDelay: 0,
      maxEndpointingDelay: 0,
    });
    const internals = recognition as unknown as {
      stt: unknown;
      onSTTEvent: (ev: SpeechEvent) => Promise<void>;
    };
    // STT turn detection always has an STT attached; it gates EOU on an empty transcript
    internals.stt = vi.fn();
    const turns: string[] = [];
    hooks.onEndOfTurn = vi.fn(async (info: EndOfTurnInfo) => {
      turns.push(info.newTranscript);
      return true;
    });

    await internals.onSTTEvent(sttEvent(SpeechEventType.START_OF_SPEECH));
    await internals.onSTTEvent(sttEvent(SpeechEventType.END_OF_SPEECH));
    await internals.onSTTEvent(sttEvent(SpeechEventType.START_OF_SPEECH));
    await internals.onSTTEvent(sttEvent(SpeechEventType.FINAL_TRANSCRIPT, 'I need the OTP.'));
    await internals.onSTTEvent(sttEvent(SpeechEventType.END_OF_SPEECH));
    await recognition.waitForEndOfTurnTask();
    expect(turns).toEqual(['I need the OTP.']);

    await internals.onSTTEvent(sttEvent(SpeechEventType.FINAL_TRANSCRIPT, 'For the guard.'));
    await recognition.waitForEndOfTurnTask();
    expect(turns).toEqual(['I need the OTP.', 'For the guard.']);
  });

  it.each(['stt', 'vad'] as const)(
    'keeps delayed finals with resumed speech after a %s start without stranding later finals',
    async (resumeSource) => {
      const { recognition, internals, hooks } = makeRecognition({
        turnDetectionMode: 'stt',
        minEndpointingDelay: 0,
        maxEndpointingDelay: 0,
      });
      const sttInternals = recognition as unknown as {
        stt: unknown;
        onSTTEvent: (ev: SpeechEvent) => Promise<void>;
      };
      sttInternals.stt = vi.fn();
      const turns: string[] = [];
      hooks.onEndOfTurn = vi.fn(async (info: EndOfTurnInfo) => {
        turns.push(info.newTranscript);
        return true;
      });
      const vad = resumeSource === 'vad' ? runScriptedVad(internals) : undefined;

      try {
        await sttInternals.onSTTEvent(sttEvent(SpeechEventType.START_OF_SPEECH));
        await sttInternals.onSTTEvent(sttEvent(SpeechEventType.FINAL_TRANSCRIPT, 'hello'));
        await sttInternals.onSTTEvent(sttEvent(SpeechEventType.END_OF_SPEECH));
        await recognition.waitForEndOfTurnTask();
        expect(turns).toEqual(['hello']);

        if (vad) {
          await vad.feed(startOfSpeech());
        } else {
          await sttInternals.onSTTEvent(sttEvent(SpeechEventType.START_OF_SPEECH));
        }
        await sttInternals.onSTTEvent(sttEvent(SpeechEventType.FINAL_TRANSCRIPT, 'there'));
        await recognition.waitForEndOfTurnTask();
        expect(turns).toEqual(['hello']);
        expect(internals.speaking).toBe(true);

        await sttInternals.onSTTEvent(sttEvent(SpeechEventType.FINAL_TRANSCRIPT, 'new words'));
        await sttInternals.onSTTEvent(sttEvent(SpeechEventType.END_OF_SPEECH));
        await recognition.waitForEndOfTurnTask();
        expect(turns).toEqual(['hello', 'there new words']);

        await sttInternals.onSTTEvent(sttEvent(SpeechEventType.FINAL_TRANSCRIPT, 'last fragment'));
        await recognition.waitForEndOfTurnTask();
        expect(turns).toEqual(['hello', 'there new words', 'last fragment']);
      } finally {
        await vad?.stop();
      }
    },
  );

  it('does not split a turn when a local VAD goes quiet before the STT END_OF_SPEECH', async () => {
    const { recognition, hooks } = makeRecognition({
      turnDetectionMode: 'stt',
      minEndpointingDelay: 0,
      maxEndpointingDelay: 0,
    });
    const internals = recognition as unknown as {
      stt: unknown;
      speaking: boolean;
      onSTTEvent: (ev: SpeechEvent) => Promise<void>;
    };
    internals.stt = vi.fn();
    const turns: string[] = [];
    hooks.onEndOfTurn = vi.fn(async (info: EndOfTurnInfo) => {
      turns.push(info.newTranscript);
      return true;
    });

    await internals.onSTTEvent(sttEvent(SpeechEventType.START_OF_SPEECH));
    internals.speaking = false; // VAD end of speech while the STT still hears the utterance
    await internals.onSTTEvent(sttEvent(SpeechEventType.FINAL_TRANSCRIPT, 'first half'));
    await internals.onSTTEvent(sttEvent(SpeechEventType.FINAL_TRANSCRIPT, 'second half'));
    await recognition.waitForEndOfTurnTask();
    expect(turns).toEqual([]);

    await internals.onSTTEvent(sttEvent(SpeechEventType.END_OF_SPEECH));
    await recognition.waitForEndOfTurnTask();
    expect(turns).toEqual(['first half second half']);
  });
});

describe('TestSTTFlushAtEOT', () => {
  /** A VAD-based recognition whose STT finalizes only when flushed, with interim text pending. */
  function flushRecognition(probability = 0.9, maxEndpointingDelay = 500) {
    const made = makeRecognition({ maxEndpointingDelay });
    const { internals } = made;
    const flushMock = vi.fn(() => true);
    internals.stt = vi.fn();
    internals.sttPipeline = { manualFlush: true, flush: flushMock };
    internals.audioInterimTranscript = 'hello there';
    internals.lastSpeakingTime = Date.now();
    const stream = makeAudioStream();
    internals.turnDetectorStream = stream;
    internals.turnDetector = makeAudioDetector(stream);
    internals.turnDetectorPredictionFut = resolvedPrediction(probability).fut;
    return { ...made, stream, flushMock };
  }

  function textDetector(probability: number | Error): _TurnDetector {
    return {
      model: 'fake',
      provider: 'fake',
      supportsLanguage: vi.fn(async () => true),
      unlikelyThreshold: vi.fn(async () => 0.5),
      predictEndOfTurn: vi.fn(async () => {
        if (probability instanceof Error) throw probability;
        return probability;
      }),
    };
  }

  async function settle(internals: RecognitionInternals): Promise<void> {
    await internals.bounceEOUTask?.result.catch(() => {});
  }

  it('flushes on a positive prediction before the final and does not commit an empty turn', async () => {
    const { internals, hooks, flushMock } = flushRecognition();
    internals.runEOUDetection(ChatContext.empty(), 'vad');
    await settle(internals);
    expect(flushMock).toHaveBeenCalledOnce();
    expect(hooks.onEndOfTurn).not.toHaveBeenCalled();

    internals.audioTranscript = 'hello there';
    internals.audioInterimTranscript = '';
    internals.runEOUDetection(ChatContext.empty(), 'stt');
    await settle(internals);
    expect(hooks.onEndOfTurn).toHaveBeenCalledOnce();
    expect(flushMock).toHaveBeenCalledOnce();
  });

  it('flushes on a negative prediction before the maximum delay', async () => {
    const { internals, hooks, flushMock } = flushRecognition(0.1, 300);
    internals.runEOUDetection(ChatContext.empty(), 'vad');
    await new Promise((r) => setTimeout(r, 50));
    expect(flushMock).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(flushMock).toHaveBeenCalledOnce(), { timeout: 200 });
    expect(internals.bounceEOUTask?.done).toBe(false);
    expect(hooks.onEndOfTurn).not.toHaveBeenCalled();

    // a final re-enters detection but keeps the same maximum deadline
    internals.audioTranscript = 'hello there';
    internals.audioInterimTranscript = '';
    internals.runEOUDetection(ChatContext.empty(), 'stt');
    await settle(internals);
    expect(flushMock).toHaveBeenCalledOnce();
    expect(hooks.onEndOfTurn).toHaveBeenCalledOnce();
  });

  it('cancels the delayed flush when speech resumes', async () => {
    const { internals, hooks, flushMock } = flushRecognition(0.1, 100);
    internals.runEOUDetection(ChatContext.empty(), 'vad');
    const pending = internals.bounceEOUTask;
    await flush();
    const vad = runScriptedVad(internals);
    try {
      await vad.feed(startOfSpeech());
    } finally {
      await vad.stop();
    }
    await pending?.result.catch(() => {});
    await new Promise((r) => setTimeout(r, 100));
    expect(flushMock).not.toHaveBeenCalled();
    expect(hooks.onEndOfTurn).not.toHaveBeenCalled();
  });

  it('runs a text detector on final text only', async () => {
    const { internals, flushMock } = flushRecognition();
    const detector = textDetector(0.9);
    internals.turnDetector = detector;
    internals.turnDetectorStream = undefined;
    internals.audioTranscript = 'first sentence';
    internals.runEOUDetection(ChatContext.empty(), 'vad');
    await settle(internals);
    const chatCtx = (detector.predictEndOfTurn as ReturnType<typeof vi.fn>).mock
      .calls[0]![0] as ChatContext;
    expect(chatCtx.items.at(-1)).toMatchObject({ role: 'user', content: ['first sentence'] });
    expect(detector.predictEndOfTurn).toHaveBeenCalledOnce();
    expect(flushMock).toHaveBeenCalledOnce();
  });

  it.each(['', 'ghost interim'])(
    'flushes without committing the interim when the final is missing (%j)',
    async (interim) => {
      const { internals, hooks, flushMock } = flushRecognition(0.9, 6000);
      const detector = textDetector(0.9);
      internals.turnDetector = detector;
      internals.turnDetectorStream = undefined;
      internals.audioInterimTranscript = interim;
      internals.runEOUDetection(ChatContext.empty(), 'vad');
      await vi.waitFor(() => expect(internals.bounceEOUTask?.done).toBe(true), { timeout: 100 });
      expect(detector.predictEndOfTurn).not.toHaveBeenCalled();
      expect(flushMock).toHaveBeenCalledOnce();
      expect(hooks.onEndOfTurn).not.toHaveBeenCalled();
    },
  );

  it('waits for a transcript when the STT does not need flushing', () => {
    const { internals, flushMock } = flushRecognition();
    internals.sttPipeline!.manualFlush = false;
    internals.runEOUDetection(ChatContext.empty(), 'vad');
    expect(internals.bounceEOUTask).toBeUndefined();
    expect(flushMock).not.toHaveBeenCalled();
  });

  it('anchors the delayed flush to the end of speech', async () => {
    const { internals, hooks, flushMock } = flushRecognition(0.1, 6000);
    internals.lastSpeakingTime = Date.now() - 2800;
    internals.runEOUDetection(ChatContext.empty(), 'vad');
    try {
      await new Promise((r) => setTimeout(r, 50));
      expect(flushMock).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(flushMock).toHaveBeenCalledOnce(), { timeout: 300 });
      expect(internals.bounceEOUTask?.done).toBe(false);
      expect(hooks.onEndOfTurn).not.toHaveBeenCalled();
    } finally {
      await internals.bounceEOUTask?.cancelAndWait().catch(() => {});
    }
  });

  it('cancels the delayed flush on close', async () => {
    const { internals, hooks, flushMock } = flushRecognition(0.1);
    internals.runEOUDetection(ChatContext.empty(), 'vad');
    await flush();
    internals.closeWakeController.abort();
    await settle(internals);
    expect(flushMock).not.toHaveBeenCalled();
    expect(hooks.onEndOfTurn).not.toHaveBeenCalled();
  });

  it.each(['timeout', 'missing', 'language', 'threshold', 'error'] as const)(
    'keeps the minimum endpointing delay when the prediction is unavailable (%s)',
    async (unavailable) => {
      const { internals, hooks, stream, flushMock } = flushRecognition(0.9, 6000);
      internals.audioTranscript = 'hello there';
      internals.audioInterimTranscript = '';
      if (unavailable === 'timeout') {
        internals.turnDetectorPredictionFut = new Future<TurnDetectionEvent>();
      } else if (unavailable === 'missing') {
        internals.turnDetectorPredictionFut = undefined;
      } else if (unavailable === 'language') {
        stream.supportsLanguage = vi.fn(async () => false);
      } else if (unavailable === 'threshold') {
        stream.unlikelyThreshold = vi.fn(async () => undefined);
      } else {
        internals.turnDetector = textDetector(new Error('test failure'));
        internals.turnDetectorStream = undefined;
      }
      internals.runEOUDetection(ChatContext.empty(), 'vad');
      await vi.waitFor(() => expect(internals.bounceEOUTask?.done).toBe(true), { timeout: 200 });
      expect(flushMock).toHaveBeenCalledOnce();
      expect(hooks.onEndOfTurn).toHaveBeenCalledOnce();
    },
  );

  it.each([SpeechEventType.INTERIM_TRANSCRIPT, SpeechEventType.PREFLIGHT_TRANSCRIPT])(
    'does not restart detection on non-final text (%s)',
    async (type) => {
      const { recognition, internals } = flushRecognition(0.1);
      const run = vi.spyOn(recognition as never, 'runEOUDetection');
      await internals.onSTTEvent({
        type,
        alternatives: [
          {
            language: asLanguageCode('en'),
            text: 'hello there',
            startTime: 0,
            endTime: 0,
            confidence: 1,
          },
        ],
      });
      expect(run).not.toHaveBeenCalled();
    },
  );
});
