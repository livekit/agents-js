// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0

/**
 * Inference-request lifecycle tests for `BaseStreamingTurnDetectorStream`.
 *
 * The stream is a thin transport-facing surface: per-request state is one
 * `(requestId, requestFut)` pair. `predict` starts a request and returns its
 * future, superseding any previous request; the transport's single prediction
 * completes the request by resolving the future; `cancelInference`/`flush`
 * close a pending request, resolving its future with a default event so
 * waiters never hang. All policy (when to start a request, await timeout, turn
 * commits) lives in `AudioRecognition` and is covered by
 * `voice/audio_recognition_turn_detection.test.ts`.
 */
import { AudioFrame } from '@livekit/rtc-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatContext } from '../../llm/chat_context.js';
import type { Future } from '../../utils.js';
import {
  BaseStreamingTurnDetector,
  type BaseStreamingTurnDetectorOptions,
  BaseStreamingTurnDetectorStream,
  type FlushSentinel,
  PREFIX_PADDING_MS,
  type StreamingTurnDetectionTransport,
  type TurnDetectionEvent,
} from './base.js';
import { ThresholdOptions, type TurnDetectorModel } from './languages.js';

class FakeTransport implements StreamingTurnDetectionTransport {
  events: Array<[string, string | number | undefined]> = [];
  private _stream: BaseStreamingTurnDetectorStream | undefined;

  attach(stream: BaseStreamingTurnDetectorStream): void {
    this._stream = stream;
  }
  async run(): Promise<void> {
    if (this._stream === undefined) {
      throw new Error('stream not bound');
    }
    await this._stream._drainAudioChannel();
  }
  runInference(requestId: string, chatCtx?: ChatContext): void {
    this.events.push(['run_inference', requestId]);
    const last = chatCtx?.items.at(-1);
    this.events.push(['assistant', last?.type === 'message' ? last.textContent : undefined]);
  }
  async pushFrame(frame: AudioFrame): Promise<void> {
    this.events.push(['push_frame', frame.samplesPerChannel]);
  }
  onStartOfTurn(elapsed: number): void {
    this.events.push(['on_start_of_turn', elapsed]);
  }
  async flush(_sentinel: FlushSentinel): Promise<void> {
    this.events.push(['flush', undefined]);
  }
  detach(): void {
    // no-op
  }
}

class FakeDetector extends BaseStreamingTurnDetector {
  // Default to the local mini model so the timed-out-cancel test sees a
  // non-cloud model and skips the fallback.
  get model(): TurnDetectorModel {
    return 'turn-detector-v1-mini';
  }
  stream(): BaseStreamingTurnDetectorStream {
    throw new Error('unused in request-lifecycle tests');
  }
}

class FakeBackend extends BaseStreamingTurnDetectorStream {
  fakeTransport: FakeTransport;

  constructor(opts: BaseStreamingTurnDetectorOptions) {
    const transport = new FakeTransport();
    super({ detector: new FakeDetector(opts), opts, transport });
    this.fakeTransport = transport;
  }

  get events(): Array<[string, string | number | undefined]> {
    return this.fakeTransport.events;
  }

  /** Mirror what a transport would do: hand the prediction to the stream. */
  simulatePrediction(requestId: string, probability: number): void {
    this._resolvePrediction(requestId, probability);
  }

  // Exposed for assertions.
  get requestId(): string | undefined {
    return this._requestId;
  }
  get requestFut(): Future<TurnDetectionEvent> | undefined {
    return this._requestFut;
  }
}

function makeOpts(thresholds: Record<string, number> = {}): BaseStreamingTurnDetectorOptions {
  // Seed the resolved thresholds via a local-model dict override so `lookup`
  // returns them (unmapped languages fall back to the shipped local table).
  return {
    sampleRate: 16000,
    thresholds: new ThresholdOptions('turn-detector-v1-mini', thresholds),
  };
}

function makeStream(thresholds: Record<string, number> = {}): FakeBackend {
  return new FakeBackend(makeOpts(thresholds));
}

const countRunInference = (events: Array<[string, string | number | undefined]>) =>
  events.filter((e) => e[0] === 'run_inference').length;

const frame = (samples = 160) => new AudioFrame(new Int16Array(samples), 16000, 1, samples);

async function drain(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

const NOW = 1_000_000;

async function turnStarts(stream: FakeBackend): Promise<number[]> {
  stream.endInput();
  await drain();
  return stream.events
    .filter(([name]) => name === 'on_start_of_turn')
    .map(([, elapsed]) => elapsed as number);
}

describe('TurnStart', () => {
  beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
  });
  afterEach(() => vi.restoreAllMocks());

  it('pads a new turn before the onset', async () => {
    const s = makeStream();
    s.onStartOfUserSpeech(NOW - 500, { newTurn: true });
    expect(await turnStarts(s)).toEqual([1000]);
    await s.aclose();
  });

  it('pads a reply after agent speech before the onset', async () => {
    const s = makeStream();
    s.onStartOfAgentSpeech(NOW - 15_000);
    s.onEndOfAgentSpeech(NOW - 8000);
    s.onStartOfUserSpeech(NOW - 500, { newTurn: true });
    expect(await turnStarts(s)).toEqual([1000]);
    await s.aclose();
  });

  it('pads a fast reply into the agent speech', async () => {
    const s = makeStream();
    s.onStartOfAgentSpeech(NOW - 3000);
    s.onEndOfAgentSpeech(NOW - 700);
    s.onStartOfUserSpeech(NOW - 500, { newTurn: true });
    expect(await turnStarts(s)).toEqual([1000]);
    await s.aclose();
  });

  it('keeps the turn start for a later burst without agent speech', async () => {
    const s = makeStream();
    s.onStartOfUserSpeech(NOW - 3000, { newTurn: true });
    s.onEndOfUserSpeech(NOW - 2500);
    s.onStartOfUserSpeech(NOW - 1000, { newTurn: false });
    expect(await turnStarts(s)).toEqual([3500]);
    await s.aclose();
  });

  it('starts again for a reply after a backchannel', async () => {
    const s = makeStream();
    s.onStartOfAgentSpeech(NOW - 10_000);
    s.onStartOfUserSpeech(NOW - 6000, { newTurn: true });
    s.onEndOfUserSpeech(NOW - 5600);
    s.onEndOfAgentSpeech(NOW - 3000);
    s.onStartOfUserSpeech(NOW - 1000, { newTurn: false });
    expect(await turnStarts(s)).toEqual([6500, 1500]);
    await s.aclose();
  });

  it('keeps agent speech across a flush', async () => {
    const s = makeStream();
    s.onStartOfAgentSpeech(NOW - 10_000);
    s.flush();
    s.onStartOfUserSpeech(NOW - 6000, { newTurn: true });
    s.onEndOfUserSpeech(NOW - 5600);
    s.onStartOfUserSpeech(NOW - 2000, { newTurn: false });
    expect(await turnStarts(s)).toEqual([6500, 2500]);
    await s.aclose();
  });

  it('starts again for a burst while the agent still speaks', async () => {
    const s = makeStream();
    s.onStartOfAgentSpeech(NOW - 10_000);
    s.onStartOfUserSpeech(NOW - 6000, { newTurn: true });
    s.onEndOfUserSpeech(NOW - 5600);
    s.onStartOfUserSpeech(NOW - 2000, { newTurn: false });
    expect(await turnStarts(s)).toEqual([6500, 2500]);
    await s.aclose();
  });

  it('starts again when interrupted agent speech falls between bursts', async () => {
    const s = makeStream();
    s.onStartOfAgentSpeech(NOW - 10_000);
    s.onStartOfUserSpeech(NOW - 5000, { newTurn: true });
    s.onEndOfUserSpeech(NOW - 4600);
    s.onEndOfAgentSpeech(NOW - 4000);
    s.onStartOfUserSpeech(NOW - 1000, { newTurn: false });
    expect(await turnStarts(s)).toEqual([5500, 1500]);
    await s.aclose();
  });

  it('keeps the start when the reply began over agent speech', async () => {
    const s = makeStream();
    s.onStartOfAgentSpeech(NOW - 10_000);
    s.onStartOfUserSpeech(NOW - 5000, { newTurn: true });
    s.onEndOfAgentSpeech(NOW - 4700);
    s.onEndOfUserSpeech(NOW - 4500);
    s.onStartOfUserSpeech(NOW - 1000, { newTurn: false });
    expect(await turnStarts(s)).toEqual([5500]);
    await s.aclose();
  });

  it('keeps the start when agent and user speech end together', async () => {
    const s = makeStream();
    s.onStartOfAgentSpeech(NOW - 10_000);
    s.onStartOfUserSpeech(NOW - 6000, { newTurn: true });
    s.onEndOfUserSpeech(NOW - 3000);
    s.onEndOfAgentSpeech(NOW - 3000);
    s.onStartOfUserSpeech(NOW - 1000, { newTurn: false });
    expect(await turnStarts(s)).toEqual([6500]);
    await s.aclose();
  });

  it('splits after a late-reported backchannel start', async () => {
    const s = makeStream();
    s.onStartOfAgentSpeech(NOW - 10_000);
    s.onEndOfAgentSpeech(NOW - 3000);
    s.onStartOfUserSpeech(NOW - 3200, { newTurn: true });
    s.onEndOfUserSpeech(NOW - 3050);
    s.onStartOfUserSpeech(NOW - 1000, { newTurn: false });
    expect(await turnStarts(s)).toEqual([3700, 1500]);
    await s.aclose();
  });

  it('splits only when agent speech starts before the user onset', async () => {
    const before = makeStream();
    before.onStartOfUserSpeech(NOW - 6000, { newTurn: true });
    before.onEndOfUserSpeech(NOW - 5000);
    before.onStartOfAgentSpeech(NOW - 600);
    before.onStartOfUserSpeech(NOW - 500, { newTurn: false });
    expect(await turnStarts(before)).toEqual([6500, 1000]);
    await before.aclose();

    const after = makeStream();
    after.onStartOfUserSpeech(NOW - 6000, { newTurn: true });
    after.onEndOfUserSpeech(NOW - 5000);
    after.onStartOfAgentSpeech(NOW - 200);
    after.onStartOfUserSpeech(NOW - 500, { newTurn: false });
    expect(await turnStarts(after)).toEqual([6500]);
    await after.aclose();
  });
});

describe('AudioTurnDetectionRequests', () => {
  it('predict starts inference', async () => {
    const s = makeStream();
    try {
      const fut = s.predict();
      expect(s.requestId).toBeDefined();
      expect(fut.done).toBe(false);
      await drain();
      expect(s.events).toEqual([
        ['run_inference', s.requestId!],
        ['assistant', undefined],
      ]);
    } finally {
      await s.aclose();
    }
  });

  it('predict supersedes previous request', async () => {
    const s = makeStream();
    try {
      const oldFut = s.predict();
      const oldId = s.requestId;
      const newFut = s.predict();

      expect(newFut).not.toBe(oldFut);
      expect(s.requestId).not.toBe(oldId);
      expect(oldFut.done).toBe(true);
      expect((await oldFut.await).endOfTurnProbability).toBe(0.0);
      await drain();
      expect(countRunInference(s.events)).toBe(1);
    } finally {
      await s.aclose();
    }
  });

  it('cancelInference closes the request', async () => {
    const s = makeStream();
    try {
      const fut = s.predict();
      s.cancelInference();

      expect(s.requestId).toBeUndefined();
      expect(fut.done).toBe(true);
      expect((await fut.await).endOfTurnProbability).toBe(0.0);
    } finally {
      await s.aclose();
    }
  });

  it('cancelInference when idle is a no-op', async () => {
    const s = makeStream();
    try {
      s.cancelInference();
      expect(s.events).toEqual([]);
    } finally {
      await s.aclose();
    }
  });

  it('late prediction after cancelInference is dropped', async () => {
    const s = makeStream();
    try {
      const fut = s.predict();
      const cancelledId = s.requestId!;
      expect(cancelledId).toBeDefined();

      s.cancelInference();
      s.simulatePrediction(cancelledId, 0.9);
      // cancelInference default (0.0), not the late 0.9.
      expect((await fut.await).endOfTurnProbability).toBe(0.0);

      const nextFut = s.predict();
      expect(nextFut).not.toBe(fut);
      expect(nextFut.done).toBe(false);
      await drain();
      expect(countRunInference(s.events)).toBe(1);
    } finally {
      await s.aclose();
    }
  });

  it('prediction completes the request', async () => {
    const s = makeStream();
    try {
      const fut = s.predict();
      const requestId = s.requestId!;
      expect(requestId).toBeDefined();

      s.simulatePrediction(requestId, 0.3);
      expect(fut.done).toBe(true);
      expect((await fut.await).endOfTurnProbability).toBe(0.3);
      expect(s.requestId).toBeUndefined();
    } finally {
      await s.aclose();
    }
  });

  it('queues turn starts and inference in audio order', async () => {
    const s = makeStream();
    try {
      const now = Date.now();
      s.pushAudio(frame());
      s.onStartOfUserSpeech(now - 250, { newTurn: true });
      s.pushAudio(frame());
      const chatCtx = ChatContext.empty();
      chatCtx.addMessage({ role: 'assistant', content: 'First question' });
      s.predict(chatCtx);
      chatCtx.addMessage({ role: 'assistant', content: 'Second question' });
      await drain();

      expect(s.events[0]).toEqual(['push_frame', 160]);
      expect(s.events[1]![0]).toBe('on_start_of_turn');
      expect(s.events[1]![1]).toBeGreaterThanOrEqual(250 + PREFIX_PADDING_MS);
      expect(s.events.slice(2)).toEqual([
        ['push_frame', 160],
        ['run_inference', s.requestId!],
        ['assistant', 'First question'],
      ]);
    } finally {
      await s.aclose();
    }
  });

  it('flush closes the request', async () => {
    const s = makeStream();
    try {
      const fut = s.predict();
      s.flush('turn committed');
      expect(s.requestId).toBeUndefined();
      expect((await fut.await).endOfTurnProbability).toBe(0.0);
    } finally {
      await s.aclose();
    }
  });

  it('flush does not overwrite a resolved prediction', async () => {
    const s = makeStream();
    try {
      const fut = s.predict();
      const requestId = s.requestId!;
      expect(requestId).toBeDefined();
      s.simulatePrediction(requestId, 0.7);

      s.flush('turn committed');
      expect((await fut.await).endOfTurnProbability).toBe(0.7);
      expect(s.requestId).toBeUndefined();
    } finally {
      await s.aclose();
    }
  });

  it('predict after endInput returns a resolved default', async () => {
    const s = makeStream();
    try {
      s.endInput();
      // `endInput` closes the audio channel asynchronously; wait for it.
      await new Promise((resolve) => setTimeout(resolve, 20));
      const fut = s.predict();
      expect(fut.done).toBe(true);
      expect((await fut.await).endOfTurnProbability).toBe(1.0);
      expect(s.events.some((e) => e[0] === 'run_inference')).toBe(false);
    } finally {
      await s.aclose();
    }
  });

  it('aclose resolves a pending future', async () => {
    const s = makeStream();
    const fut = s.predict();
    await s.aclose();
    expect(fut.done).toBe(true);
    expect((await fut.await).endOfTurnProbability).toBe(0.0);
  });

  it('timed-out cancelInference does not fall back for the local model', async () => {
    // `timedOut: true` only promotes the cloud→local fallback for the cloud
    // model; the base stream (mini model) just closes the request — the cloud
    // case is covered in detector.test.ts.
    const s = makeStream();
    try {
      const fut = s.predict();
      s.cancelInference({ timedOut: true });
      expect((await fut.await).endOfTurnProbability).toBe(0.0);
      expect(s.model).toBe('turn-detector-v1-mini');
    } finally {
      await s.aclose();
    }
  });
});
