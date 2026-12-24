// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { AudioFrame, type Room, TrackPublishOptions } from '@livekit/rtc-node';
import { ReadableStream } from 'node:stream/web';
import { describe, expect, it } from 'vitest';
import { initializeLogger } from '../log.js';
import type { Future } from '../utils.js';
import { performAudioForwarding } from './generation.js';
import { AudioOutput } from './io.js';
import { ParticipantAudioOutput } from './room_io/_output.js';

const OUTPUT_RATE = 24000;

/** A frame whose channels each hold a constant value. */
function frame(sampleRate: number, channelValues: number[], durationMs = 100): AudioFrame {
  const samplesPerChannel = (sampleRate * durationMs) / 1000;
  const channels = channelValues.length;
  const data = new Int16Array(samplesPerChannel * channels);
  for (let i = 0; i < data.length; i++) {
    data[i] = channelValues[i % channels]!;
  }
  return new AudioFrame(data, sampleRate, channels, samplesPerChannel);
}

function streamOf(frames: AudioFrame[]): ReadableStream<AudioFrame> {
  return new ReadableStream<AudioFrame>({
    start(controller) {
      for (const f of frames) controller.enqueue(f);
      controller.close();
    },
  });
}

class CollectingAudioOutput extends AudioOutput {
  frames: AudioFrame[] = [];

  constructor() {
    super(OUTPUT_RATE);
  }

  override async captureFrame(f: AudioFrame): Promise<void> {
    await super.captureFrame(f);
    this.frames.push(f);
  }

  clearBuffer(): void {}

  get durationMs(): number {
    return this.frames.reduce((ms, f) => ms + (f.samplesPerChannel / f.sampleRate) * 1000, 0);
  }
}

/** The room output over a real `AudioSource`, which rejects frames in any other format. */
function roomOutput(numChannels: number) {
  const output = new ParticipantAudioOutput({} as Room, {
    sampleRate: OUTPUT_RATE,
    numChannels,
    trackPublishOptions: new TrackPublishOptions(),
  });
  const internals = output as unknown as {
    startedFuture: Future<void>;
    audioSource: { captureFrame(f: AudioFrame): Promise<void> };
  };
  internals.startedFuture.resolve();

  const captured: AudioFrame[] = [];
  const source = internals.audioSource;
  const capture = source.captureFrame.bind(source);
  source.captureFrame = async (f) => {
    await capture(f);
    captured.push(f);
  };
  return { output, captured };
}

async function forward(frames: AudioFrame[], output: AudioOutput): Promise<void> {
  const [task] = performAudioForwarding(streamOf(frames), output, new AbortController(), () => {});
  await task.result;
}

describe('audio forwarding when the frame format changes', () => {
  initializeLogger({ pretty: false, level: 'silent' });

  it.each([
    ['resampled to native', [48000, OUTPUT_RATE]],
    ['native to resampled', [OUTPUT_RATE, 48000]],
    ['one resampled rate to another', [48000, 16000]],
    ['resampled to native and back', [48000, OUTPUT_RATE, 48000]],
  ])('keeps the duration of every frame: %s', async (_name, rates) => {
    const output = new CollectingAudioOutput();

    await forward(
      rates.map((rate) => frame(rate, [1000])),
      output,
    );

    expect(output.frames.every((f) => f.sampleRate === OUTPUT_RATE)).toBe(true);
    // the resampler may hold back or pad a few samples at each boundary
    expect(Math.abs(output.durationMs - rates.length * 100)).toBeLessThan(5);
  });

  it('starts a new resampler when only the channel count changes', async () => {
    const output = new CollectingAudioOutput();

    await forward([frame(48000, [1000]), frame(48000, [1000, 1000])], output);

    expect(output.frames[0]!.channels).toBe(1);
    expect(output.frames.at(-1)!.channels).toBe(2);
    expect(Math.abs(output.durationMs - 200)).toBeLessThan(5);
  });

  it('plays stereo frames on a mono room output', async () => {
    const { output, captured } = roomOutput(1);

    await forward([frame(OUTPUT_RATE, [500]), frame(OUTPUT_RATE, [1000, 3000])], output);

    expect(captured.map((f) => f.channels)).toEqual([1, 1]);
    expect(captured[1]!.samplesPerChannel).toBe(2400);
    expect(captured[1]!.data.every((sample) => sample === 2000)).toBe(true);
  });

  it('plays mono frames on a stereo room output', async () => {
    const { output, captured } = roomOutput(2);

    await forward([frame(OUTPUT_RATE, [700])], output);

    expect(captured.map((f) => f.channels)).toEqual([2]);
    expect(captured[0]!.samplesPerChannel).toBe(2400);
    expect(captured[0]!.data.length).toBe(4800);
    expect(captured[0]!.data.every((sample) => sample === 700)).toBe(true);
  });
});
