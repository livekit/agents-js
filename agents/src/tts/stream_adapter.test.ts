// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { AudioFrame } from '@livekit/rtc-node';
import { ReadableStream } from 'node:stream/web';
import { beforeAll, describe, expect, it } from 'vitest';
import { initializeLogger } from '../log.js';
import { basic } from '../tokenize/index.js';
import { type APIConnectOptions, USERDATA_TIMED_TRANSCRIPT } from '../types.js';
import type { TimedString } from '../voice/io.js';
import { FallbackAdapter } from './fallback_adapter.js';
import { StreamAdapter } from './stream_adapter.js';
import { ChunkedStream, SynthesizeStream, TTS } from './tts.js';

const SAMPLE_RATE = 24000;

/** Speaks each sentence as `frames` frames of 100 ms, the last one marked final. */
class FramedChunkedStream extends ChunkedStream {
  label = 'framed.ChunkedStream';

  constructor(
    private readonly provider: TTS,
    text: string,
    private frames: number,
    connOptions?: APIConnectOptions,
  ) {
    super(text, provider, connOptions);
  }

  protected async run(): Promise<void> {
    const samples = this.provider.sampleRate / 10;
    for (let i = 0; i < this.frames; i++) {
      this.queue.put({
        requestId: 'req',
        segmentId: 'seg',
        frame: new AudioFrame(new Int16Array(samples), this.provider.sampleRate, 1, samples),
        final: i === this.frames - 1,
      });
    }
  }
}

class FramedTTS extends TTS {
  label = 'framed';

  constructor(
    private framesFor: (text: string) => number,
    sampleRate = SAMPLE_RATE,
  ) {
    super(sampleRate, 1, { streaming: false });
  }

  synthesize(text: string, connOptions?: APIConnectOptions): ChunkedStream {
    return new FramedChunkedStream(this, text, this.framesFor(text), connOptions);
  }

  stream(): SynthesizeStream {
    throw new Error('not streaming');
  }
}

describe('StreamAdapter', () => {
  beforeAll(() => {
    initializeLogger({ pretty: false });
  });

  it.each([undefined, SAMPLE_RATE, 48000])('marks sentence ends (rate %s)', async (rate) => {
    const tts = new FramedTTS((text) => (text.startsWith('The first') ? 1 : 3));
    const source =
      rate === undefined
        ? tts
        : new FallbackAdapter({
            ttsInstances: [tts, new FramedTTS(() => 1, rate)],
          });
    const adapter = new StreamAdapter(source, new basic.SentenceTokenizer());
    const stream = adapter.stream();
    stream.updateInputStream(
      new ReadableStream<string>({
        start(controller) {
          controller.enqueue('The first sentence is spoken in a single frame. ');
          controller.enqueue('The second sentence takes three frames to speak.');
          controller.close();
        },
      }),
    );

    const marks: { text: string; startTime?: number; endTime?: number }[] = [];
    for await (const audio of stream) {
      if (audio === SynthesizeStream.END_OF_STREAM) break;
      const timed = (audio.frame.userdata[USERDATA_TIMED_TRANSCRIPT] ?? []) as TimedString[];
      for (const { text, startTime, endTime } of timed) {
        marks.push({ text, startTime, endTime });
      }
    }
    await adapter.close();

    expect(marks).toHaveLength(4);
    expect(marks[0]).toMatchObject({ text: expect.stringMatching(/^The first/), startTime: 0 });
    expect(marks[1]).toMatchObject({ text: '', endTime: expect.closeTo(0.1) });
    expect(marks[2]).toMatchObject({
      text: expect.stringMatching(/^The second/),
      startTime: expect.closeTo(0.1),
    });
    expect(marks[3]).toMatchObject({ text: '', endTime: expect.closeTo(0.4) });
  });
});
