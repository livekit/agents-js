// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { AudioFrame } from '@livekit/rtc-node';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { initializeLogger } from './log.js';
import type { VADMetrics } from './metrics/base.js';
import { delay } from './utils.js';
import { VAD, VADEventType, VADStream } from './vad.js';

beforeAll(() => {
  initializeLogger({ level: 'silent', pretty: false });
});

class InputProbeStream extends VADStream {
  /** Reads what a VAD implementation would receive from its input. */
  async readInput(): Promise<(AudioFrame | 'flush')[]> {
    const received: (AudioFrame | 'flush')[] = [];
    while (true) {
      const { done, value } = await this.inputReader.read();
      if (done) return received;
      received.push(value === VADStream.FLUSH_SENTINEL ? 'flush' : value);
    }
  }
}

class ProbeVAD extends VAD {
  label = 'test.ProbeVAD';

  constructor() {
    super({ updateInterval: 100 });
  }

  stream(): InputProbeStream {
    return new InputProbeStream(this);
  }
}

function makeFrame(samples: number): AudioFrame {
  return new AudioFrame(new Int16Array(samples), 16000, 1, samples);
}

/** Emits the events a VAD implementation would produce. */
class EventProbeStream extends VADStream {
  send(type: VADEventType, inferenceDuration = 0): void {
    this.sendVADEvent({
      type,
      samplesIndex: 0,
      timestamp: Date.now(),
      speechDuration: 0,
      silenceDuration: 0,
      frames: [],
      probability: 0,
      inferenceDuration,
      speaking: type === VADEventType.START_OF_SPEECH,
      rawAccumulatedSilence: 0,
      rawAccumulatedSpeech: 0,
    });
  }
}

// ProbeVAD's updateInterval is 100ms, so a second of audio is 10 inferences
describe('VADStream metrics', () => {
  it('reports once per second of inferences, not per speech start', async () => {
    const vad = new ProbeVAD();
    const reports: VADMetrics[] = [];
    vad.on('metrics_collected', (metrics) => reports.push(metrics));
    const stream = new EventProbeStream(vad);

    for (let i = 0; i < 10; i++) stream.send(VADEventType.START_OF_SPEECH);
    for (let i = 0; i < 25; i++) stream.send(VADEventType.INFERENCE_DONE, 0.25);

    await vi.waitFor(() => expect(reports).toHaveLength(2));
    expect(reports).toMatchObject([
      { inferenceCount: 10, inferenceDurationTotalMs: 2.5 },
      { inferenceCount: 10, inferenceDurationTotalMs: 2.5 },
    ]);
    stream.close();
  });

  it('measures idle time from the last speech event', async () => {
    const vad = new ProbeVAD();
    const reports: VADMetrics[] = [];
    vad.on('metrics_collected', (metrics) => reports.push(metrics));
    const started = performance.now();
    const stream = new EventProbeStream(vad);

    for (let i = 0; i < 10; i++) stream.send(VADEventType.INFERENCE_DONE);
    await vi.waitFor(() => expect(reports).toHaveLength(1));
    // no speech yet, so idle since the stream started
    expect(reports[0]!.idleTimeMs).toBeLessThanOrEqual(performance.now() - started);

    stream.send(VADEventType.END_OF_SPEECH);
    await delay(60);
    for (let i = 0; i < 10; i++) stream.send(VADEventType.INFERENCE_DONE);
    await vi.waitFor(() => expect(reports).toHaveLength(2));
    // inferences are not activity
    expect(reports[1]!.idleTimeMs).toBeGreaterThanOrEqual(50);
    stream.close();
  });
});

describe('VADStream.endInput', () => {
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => rejections.push(reason);

  afterEach(() => {
    process.off('unhandledRejection', onRejection);
    rejections.length = 0;
  });

  it('closes the input after buffered frames without an unhandled rejection', async () => {
    process.on('unhandledRejection', onRejection);
    const stream = new ProbeVAD().stream();
    const first = makeFrame(160);
    const second = makeFrame(320);

    stream.pushFrame(first);
    stream.flush();
    stream.pushFrame(second);
    stream.endInput();

    const received = await Promise.race([
      stream.readInput(),
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 500)),
    ]);
    // Let any discarded close() rejection surface before asserting.
    await new Promise((resolve) => setImmediate(resolve));

    expect(received).toEqual([first, 'flush', second]);
    expect(rejections).toEqual([]);
    expect(() => stream.pushFrame(first)).toThrow('Input is closed');
    expect(() => stream.endInput()).toThrow('Input is closed');
    stream.close();
  });
});
