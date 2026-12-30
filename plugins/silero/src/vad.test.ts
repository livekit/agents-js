// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  AudioByteStream,
  ExpFilter,
  type VADEvent,
  VADEventType,
  type VADStream,
  log,
  mergeFrames,
} from '@livekit/agents';
import { VAD_WINDOW_SAMPLES, createVad } from '@livekit/local-inference';
import { AudioFrame, AudioResampler } from '@livekit/rtc-node';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { InferenceSession } from 'onnxruntime-node';
import { describe, expect, it, vi } from 'vitest';
import { OnnxModel, newInferenceSession } from './onnx_model.js';
import { VAD } from './vad.js';

const TARGET_SAMPLE_RATE = 16000;
const CHUNK_DURATION_MS = 10;
const WINDOW_SAMPLES = 512;

async function pushWindow(stream: VADStream, value: number): Promise<VADEvent[]> {
  stream.pushFrame(
    new AudioFrame(
      new Int16Array(WINDOW_SAMPLES).fill(value),
      TARGET_SAMPLE_RATE,
      1,
      WINDOW_SAMPLES,
    ),
  );
  const events: VADEvent[] = [];
  while (true) {
    const { done, value: event } = await stream.next();
    if (done) throw new Error('stream ended before INFERENCE_DONE');
    events.push(event);
    if (event.type === VADEventType.INFERENCE_DONE) return events;
  }
}

const resizeCases = [
  ['maxBufferedSpeech', 'shrink'],
  ['maxBufferedSpeech', 'grow'],
  ['maxBufferedSpeech', 'shrinkThenGrow'],
  ['prefixPaddingDuration', 'shrink'],
  ['prefixPaddingDuration', 'grow'],
  ['prefixPaddingDuration', 'shrinkThenGrow'],
] as const;

/**
 * Build a short, deterministic clip: ~1.5s of real speech (from the shared test
 * wav) followed by ~1.2s of silence so the VAD reliably emits a full
 * START_OF_SPEECH then END_OF_SPEECH cycle, chunked into 10ms frames at 16kHz.
 */
function makeSpeechThenSilenceFrames(): AudioFrame[] {
  const sample = readFileSync(join(import.meta.dirname, '../../test/src/long.wav'));
  const channels = sample.readUInt16LE(22);
  const fileSampleRate = sample.readUInt32LE(24);
  const dataSamples = sample.readUInt32LE(40) / 2;
  const pcm = new Int16Array(sample.buffer, sample.byteOffset, Math.trunc(sample.byteLength / 2));

  // 44-byte WAVE header => 22 samples
  const dataStart = 22;
  const speechSampleCount = Math.min(Math.trunc(fileSampleRate * 1.5), dataSamples);
  const speech = pcm.slice(dataStart, dataStart + speechSampleCount);
  let speechFrame = new AudioFrame(
    speech,
    fileSampleRate,
    channels,
    Math.trunc(speechSampleCount / channels),
  );

  if (fileSampleRate !== TARGET_SAMPLE_RATE) {
    const resampler = new AudioResampler(fileSampleRate, TARGET_SAMPLE_RATE, channels);
    const out = [...resampler.push(speechFrame), ...resampler.flush()];
    resampler.close();
    speechFrame = mergeFrames(out);
  }

  const silenceSamples = Math.trunc(TARGET_SAMPLE_RATE * 1.2);
  const silenceFrame = new AudioFrame(
    new Int16Array(silenceSamples),
    TARGET_SAMPLE_RATE,
    channels,
    silenceSamples,
  );

  const merged = mergeFrames([speechFrame, silenceFrame]);
  const chunkSize = (TARGET_SAMPLE_RATE * CHUNK_DURATION_MS) / 1000;
  const bstream = new AudioByteStream(TARGET_SAMPLE_RATE, channels, chunkSize);
  const arrayBuffer = merged.data.buffer.slice(
    merged.data.byteOffset,
    merged.data.byteOffset + merged.data.byteLength,
  ) as ArrayBuffer;
  const frames = bstream.write(arrayBuffer);
  frames.push(...bstream.flush());
  return frames;
}

function makeTestSpeechPcm(): Int16Array {
  const sample = readFileSync(join(import.meta.dirname, '../../test/src/long.wav'));
  const channels = sample.readUInt16LE(22);
  const fileSampleRate = sample.readUInt32LE(24);
  const dataSamples = sample.readUInt32LE(40) / 2;
  if (channels !== 1) {
    throw new Error(`expected mono test audio, got ${channels} channels`);
  }

  const pcm = new Int16Array(sample.buffer, sample.byteOffset + 44, dataSamples);
  if (fileSampleRate === TARGET_SAMPLE_RATE) {
    return pcm;
  }

  const resampler = new AudioResampler(fileSampleRate, TARGET_SAMPLE_RATE, channels);
  const frame = new AudioFrame(pcm, fileSampleRate, channels, dataSamples);
  const out = [...resampler.push(frame), ...resampler.flush()];
  resampler.close();
  return mergeFrames(out).data;
}

/**
 * Push every frame (synchronous + ordered relative to `flush()`), then consume
 * events until a complete speech segment has been observed.
 */
async function drainSpeechSegment(
  stream: VADStream,
  frames: AudioFrame[],
): Promise<[VADEvent, VADEvent]> {
  for (const frame of frames) {
    stream.pushFrame(frame);
  }

  let sos: VADEvent | undefined;
  while (true) {
    const { done, value } = await stream.next();
    if (done) {
      throw new Error('stream ended before END_OF_SPEECH');
    }
    if (value.type === VADEventType.START_OF_SPEECH && sos === undefined) {
      sos = value;
    } else if (value.type === VADEventType.END_OF_SPEECH && sos !== undefined) {
      return [sos, value];
    }
  }
}

describe('Silero VADStream inference errors', () => {
  it('closes the output when inference fails', async () => {
    const error = new Error('inference failed');
    const vad = await VAD.load();
    const stream = vad.stream();
    const runSpy = vi.spyOn(OnnxModel.prototype, 'run').mockRejectedValueOnce(error);
    const closeSpy = vi.spyOn(stream, 'close');
    const errorSpy = vi.spyOn(log(), 'error');

    try {
      stream.pushFrame(new AudioFrame(new Int16Array(512), TARGET_SAMPLE_RATE, 1, 512));
      await expect(stream.next()).resolves.toEqual({ done: true, value: undefined });
      expect(errorSpy).toHaveBeenCalledWith({ error }, 'error in VAD inference task');
    } finally {
      if (!closeSpy.mock.calls.length) stream.close();
      runSpy.mockRestore();
      closeSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});

describe('Silero VADStream flush reset', () => {
  it(
    'recovers a full speech segment after flush() resets the stream',
    { timeout: 30000 },
    async () => {
      const frames = makeSpeechThenSilenceFrames();
      expect(frames.length).toBeGreaterThan(1);

      const vad = await VAD.load();
      const stream = vad.stream();
      try {
        const [firstSos, firstEos] = await drainSpeechSegment(stream, frames);
        expect(firstSos.type).toBe(VADEventType.START_OF_SPEECH);
        expect(firstEos.type).toBe(VADEventType.END_OF_SPEECH);

        // hard segment boundary: drop accumulated speech/silence state
        stream.flush();

        const [secondSos, secondEos] = await drainSpeechSegment(stream, frames);
        expect(secondSos.type).toBe(VADEventType.START_OF_SPEECH);
        expect(secondEos.type).toBe(VADEventType.END_OF_SPEECH);
      } finally {
        stream.close();
      }
    },
  );
});

describe('Silero VADStream buffer resize', () => {
  it.each(resizeCases)('handles %s %s during speech', async (option, resize) => {
    const runSpy = vi
      .spyOn(OnnxModel.prototype, 'run')
      .mockImplementation(async (samples) => (samples.some((sample) => sample !== 0) ? 1 : 0));
    const vad = new VAD({} as InferenceSession, {
      minSpeechDuration: 32,
      // Silero uses a strict boundary, so 31ms ends speech after one 32ms window.
      minSilenceDuration: 31,
      prefixPaddingDuration: 64,
      maxBufferedSpeech: 256,
      activationThreshold: 0.5,
      sampleRate: TARGET_SAMPLE_RATE,
      forceCPU: true,
    });
    const stream = vad.stream();

    try {
      for (let value = 1; value < 10; value++) {
        await pushWindow(stream, value);
      }

      let samples = Int16Array.from(
        { length: 9 * WINDOW_SAMPLES },
        (_, index) => Math.trunc(index / WINDOW_SAMPLES) + 1,
      );
      if (resize !== 'grow') {
        vad.updateOptions({ [option]: 16 });
        const retained = ((option === 'maxBufferedSpeech' ? 80 : 272) * TARGET_SAMPLE_RATE) / 1000;
        samples = samples.slice(0, retained);
      }
      if (resize !== 'shrink') {
        vad.updateOptions({ [option]: 512 });
        const grown = new Int16Array(samples.length + WINDOW_SAMPLES);
        grown.set(samples);
        samples = grown;
      }

      await pushWindow(stream, 0);
      let result = await stream.next();
      expect(result.done).toBe(false);
      expect(result.value?.type).toBe(VADEventType.END_OF_SPEECH);
      expect(result.value?.frames[0]?.samplesPerChannel).toBe(samples.length);
      expect(result.value?.frames[0]?.data).toEqual(samples);

      for (const reset of [false, true]) {
        if (reset) stream.flush();
        await pushWindow(stream, 10);
        const events = await pushWindow(stream, 0);
        expect(events.some((event) => event.type === VADEventType.START_OF_SPEECH)).toBe(true);
        result = await stream.next();
        expect(result.value?.type).toBe(VADEventType.END_OF_SPEECH);
        expect(result.value?.frames[0]?.samplesPerChannel).toBe(
          result.value?.frames[0]?.data.length,
        );
        expect(result.value?.frames[0]?.data).toContain(10);
      }
    } finally {
      stream.close();
      runSpy.mockRestore();
    }
  });
});

describe('Silero VADStream interruption duration', () => {
  it.each([
    { name: 'short speech', windows: Array(4).fill(1), speechDuration: 128, interruptAt: null },
    {
      name: 'first silent window',
      windows: Array(15).fill(1),
      speechDuration: 480,
      interruptAt: null,
    },
    { name: 'continuous speech', windows: Array(16).fill(1), speechDuration: 512, interruptAt: 16 },
    {
      name: 'internal pause',
      windows: [...Array(8).fill(1), ...Array(4).fill(0), ...Array(4).fill(1)],
      speechDuration: 512,
      interruptAt: 16,
    },
  ])('excludes trailing silence for $name', async ({ windows, speechDuration, interruptAt }) => {
    const runSpy = vi
      .spyOn(OnnxModel.prototype, 'run')
      .mockImplementation(async (samples) => (samples.some((sample) => sample !== 0) ? 1 : 0));
    const filterSpy = vi
      .spyOn(ExpFilter.prototype, 'apply')
      .mockImplementation((_exp, sample) => sample);
    const vad = new VAD({} as InferenceSession, {
      minSpeechDuration: 50,
      minSilenceDuration: 550,
      prefixPaddingDuration: 64,
      maxBufferedSpeech: 2000,
      activationThreshold: 0.5,
      sampleRate: TARGET_SAMPLE_RATE,
      forceCPU: true,
    });
    const stream = vad.stream();

    try {
      for (const value of [...windows, ...Array(18).fill(0)]) {
        stream.pushFrame(
          new AudioFrame(
            new Int16Array(WINDOW_SAMPLES).fill(value),
            TARGET_SAMPLE_RATE,
            1,
            WINDOW_SAMPLES,
          ),
        );
      }
      const transitions: VADEvent[] = [];
      let firstInterruption: number | null = null;
      let inferenceEvents = 0;
      while (inferenceEvents < windows.length + 18) {
        const { value: event } = await stream.next();
        if (event === undefined) throw new Error('stream ended before all windows were processed');
        if (event.type === VADEventType.INFERENCE_DONE) {
          inferenceEvents += 1;
          if (event.speechDuration >= 500 && firstInterruption === null) {
            firstInterruption = event.samplesIndex / WINDOW_SAMPLES;
          }
        } else {
          transitions.push(event);
        }
      }
      const { value: endEvent } = await stream.next();
      if (endEvent !== undefined) transitions.push(endEvent);

      expect(transitions.map((event) => event.type)).toEqual([
        VADEventType.START_OF_SPEECH,
        VADEventType.END_OF_SPEECH,
      ]);
      expect(transitions[0]?.speechDuration).toBeCloseTo(64);
      expect(transitions[1]?.speechDuration).toBeCloseTo(speechDuration);
      expect(firstInterruption).toBe(interruptAt);
    } finally {
      stream.close();
      runSpy.mockRestore();
      filterSpy.mockRestore();
    }
  });
});

describe('Silero VADStream remainder frames', () => {
  it('runs every complete window when frames are not window-aligned', async () => {
    const runSpy = vi.spyOn(OnnxModel.prototype, 'run').mockResolvedValue(0);
    const vad = new VAD({} as InferenceSession, {
      minSpeechDuration: 32,
      minSilenceDuration: 31,
      prefixPaddingDuration: 64,
      maxBufferedSpeech: 256,
      activationThreshold: 0.5,
      sampleRate: TARGET_SAMPLE_RATE,
      forceCPU: true,
    });
    const stream = vad.stream();

    try {
      // Five 20ms frames hold 1600 samples: three complete 512-sample windows and a 64-sample
      // tail. The tail is carried over as a frame, so its sample count must not be halved.
      for (let i = 0; i < 5; i++) {
        stream.pushFrame(new AudioFrame(new Int16Array(320), TARGET_SAMPLE_RATE, 1, 320));
      }
      await vi.waitFor(() => expect(runSpy).toHaveBeenCalledTimes(3));
    } finally {
      stream.close();
      runSpy.mockRestore();
    }
  });
});

describe('Silero VADStream buffer reuse', () => {
  it('reuses the pre-allocated inferenceData buffer across ticks without stale values', async () => {
    const seenBuffers: Float32Array[] = [];
    const seenSnapshots: Float32Array[] = [];
    const runSpy = vi
      .spyOn(OnnxModel.prototype, 'run')
      .mockImplementation(async (samples: Float32Array) => {
        seenBuffers.push(samples);
        seenSnapshots.push(samples.slice());
        return 0;
      });
    const vad = new VAD({} as InferenceSession, {
      minSpeechDuration: 32,
      minSilenceDuration: 31,
      prefixPaddingDuration: 64,
      maxBufferedSpeech: 256,
      activationThreshold: 0.5,
      sampleRate: TARGET_SAMPLE_RATE,
      forceCPU: true,
    });
    const stream = vad.stream();

    try {
      await pushWindow(stream, 1000);
      await pushWindow(stream, -1000);

      expect(seenBuffers).toHaveLength(2);
      expect(seenBuffers[0]).toBe(seenBuffers[1]);
      expect(seenSnapshots[0]!.every((v) => v === Math.fround(1000 / 32767))).toBe(true);
      expect(seenSnapshots[1]!.every((v) => v === Math.fround(-1000 / 32767))).toBe(true);
    } finally {
      stream.close();
      runSpy.mockRestore();
    }
  });

  it('preserves trailing context samples across OnnxModel.run calls', async () => {
    const capturedInputs: Float32Array[] = [];
    const mockSession = {
      run: vi.fn(async (feeds: Record<string, { data: Float32Array }>) => {
        capturedInputs.push(feeds.input!.data.slice());
        return {
          output: { data: new Float32Array([0.5]) },
          stateN: { data: new Float32Array(2 * 1 * 128) },
        };
      }),
    } as unknown as InferenceSession;

    const model = new OnnxModel(mockSession, TARGET_SAMPLE_RATE);
    const first = Float32Array.from({ length: model.windowSizeSamples }, (_, i) => (i + 1) / 1024);
    const second = Float32Array.from(
      { length: model.windowSizeSamples },
      (_, i) => -(i + 1) / 1024,
    );

    await model.run(first);
    await model.run(second);

    expect(capturedInputs).toHaveLength(2);
    // First call starts with zeroed context followed by `first`
    expect(capturedInputs[0]!.subarray(0, model.contextSize).every((v) => v === 0)).toBe(true);
    expect(capturedInputs[0]!.subarray(model.contextSize)).toEqual(first);
    // Second call prepends the exact trailing contextSize samples of `first` before `second`
    expect(capturedInputs[1]!.subarray(0, model.contextSize)).toEqual(
      first.subarray(-model.contextSize),
    );
    expect(capturedInputs[1]!.subarray(model.contextSize)).toEqual(second);
  });
});

// The plugin and inference.VAD ship the model separately, so this prevents them from drifting.
describe('Silero VAD checkpoint', () => {
  it('matches inference.VAD window by window', { timeout: 30000 }, async () => {
    const pcm = makeTestSpeechPcm();
    const session = await newInferenceSession(true);
    const pluginModel = new OnnxModel(session, TARGET_SAMPLE_RATE);
    const nativeModel = createVad();

    let windows = 0;
    try {
      for (let i = 0; i + VAD_WINDOW_SAMPLES <= pcm.length; i += VAD_WINDOW_SAMPLES) {
        const window = pcm.slice(i, i + VAD_WINDOW_SAMPLES);
        const input = Float32Array.from(window, (sample) => sample / 32767);
        const pluginProbability = await pluginModel.run(input);
        const nativeProbability = await nativeModel.predict(window);

        expect(
          Math.abs(pluginProbability - nativeProbability),
          `checkpoints diverge at window ${windows}`,
        ).toBeLessThanOrEqual(1e-3);
        windows += 1;
      }
    } finally {
      await session.release();
    }

    expect(windows).toBeGreaterThan(100);
  });
});
