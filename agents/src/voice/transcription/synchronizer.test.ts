// SPDX-FileCopyrightText: 2024 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { AudioFrame } from '@livekit/rtc-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as logModule from '../../log.js';
import { Future } from '../../utils.js';
import {
  AudioOutput,
  TextOutput,
  type TimedString,
  createTimedString,
  isTimedString,
} from '../io.js';
import {
  SpeakingRateData,
  TranscriptionSynchronizer,
  defaultTextSyncOptions,
} from './synchronizer.js';

describe('SpeakingRateData', () => {
  describe('constructor', () => {
    it('should initialize with empty arrays', () => {
      const data = new SpeakingRateData();
      expect(data.timestamps).toEqual([]);
      expect(data.speakingRate).toEqual([]);
      expect(data.speakIntegrals).toEqual([]);
      expect(data.pushedDuration).toBe(0);
    });
  });

  describe('addByRate', () => {
    it('should add a single rate entry', () => {
      const data = new SpeakingRateData();
      data.addByRate(1.0, 5.0);

      expect(data.timestamps).toEqual([1.0]);
      expect(data.speakingRate).toEqual([5.0]);
      // integral = 0 + 5.0 * (1.0 - 0) = 5.0
      expect(data.speakIntegrals).toEqual([5.0]);
      expect(data.pushedDuration).toBe(1.0);
    });

    it('should accumulate integrals across multiple entries', () => {
      const data = new SpeakingRateData();
      data.addByRate(1.0, 4.0); // integral = 0 + 4.0 * 1.0 = 4.0
      data.addByRate(2.0, 6.0); // integral = 4.0 + 6.0 * 1.0 = 10.0
      data.addByRate(3.5, 2.0); // integral = 10.0 + 2.0 * 1.5 = 13.0

      expect(data.timestamps).toEqual([1.0, 2.0, 3.5]);
      expect(data.speakingRate).toEqual([4.0, 6.0, 2.0]);
      expect(data.speakIntegrals).toEqual([4.0, 10.0, 13.0]);
      expect(data.pushedDuration).toBe(3.5);
    });

    it('should handle zero rate', () => {
      const data = new SpeakingRateData();
      data.addByRate(1.0, 0.0);

      expect(data.timestamps).toEqual([1.0]);
      expect(data.speakingRate).toEqual([0.0]);
      expect(data.speakIntegrals).toEqual([0.0]);
    });
  });

  describe('addByAnnotation', () => {
    it('should buffer text without startTime', () => {
      const data = new SpeakingRateData();
      data.addByAnnotation('hello', undefined, undefined);

      // Text is buffered, no timestamp entry yet
      expect(data.timestamps).toEqual([]);
      expect(data.pushedDuration).toBe(0);
    });

    it('should add entry when startTime is provided', () => {
      const data = new SpeakingRateData();
      data.addByAnnotation('hello', undefined, undefined); // buffer "hello"
      data.addByAnnotation('world', 1.0, undefined); // flush with startTime

      expect(data.timestamps).toEqual([1.0]);
      // textLen = 5 (hello), dt = 1.0, rate = 5/1 = 5.0
      expect(data.speakingRate).toEqual([5.0]);
      expect(data.speakIntegrals).toEqual([5.0]);
    });

    it('should handle startTime and endTime together', () => {
      const data = new SpeakingRateData();
      data.addByAnnotation('hello ', 0.0, 0.5);
      data.addByAnnotation('world', 0.5, 1.0);

      // First annotation: startTime=0.0, text="hello ", then recursively calls with endTime=0.5
      // Second annotation: startTime=0.5, text="world", then recursively calls with endTime=1.0
      expect(data.timestamps.length).toBeGreaterThanOrEqual(2);
      expect(data.pushedDuration).toBe(1.0);
    });

    it('should calculate rate based on buffered text length', () => {
      const data = new SpeakingRateData();
      data.addByAnnotation('ab', undefined, undefined); // buffer 2 chars
      data.addByAnnotation('cde', undefined, undefined); // buffer 3 more chars
      data.addByAnnotation('', 2.0, undefined); // flush: textLen=5, dt=2.0, rate=2.5

      expect(data.timestamps).toEqual([2.0]);
      expect(data.speakingRate).toEqual([2.5]);
      expect(data.speakIntegrals).toEqual([5.0]);
    });

    it('should handle zero time delta gracefully', () => {
      const data = new SpeakingRateData();
      data.addByAnnotation('hello', 0.0, undefined); // dt=0, rate should be 0

      expect(data.timestamps).toEqual([0.0]);
      expect(data.speakingRate).toEqual([0.0]);
      expect(data.speakIntegrals).toEqual([0.0]);
    });
  });

  describe('accumulateTo', () => {
    it('should return 0 for empty data', () => {
      const data = new SpeakingRateData();
      expect(data.accumulateTo(1.0)).toBe(0);
    });

    it('should return 0 for timestamp before first entry', () => {
      const data = new SpeakingRateData();
      data.addByRate(1.0, 5.0);
      expect(data.accumulateTo(0.5)).toBe(0);
    });

    it('should return exact integral at timestamp', () => {
      const data = new SpeakingRateData();
      data.addByRate(1.0, 4.0); // integral = 4.0
      data.addByRate(2.0, 6.0); // integral = 10.0

      expect(data.accumulateTo(1.0)).toBe(4.0);
      expect(data.accumulateTo(2.0)).toBe(10.0);
    });

    it('should interpolate between timestamps', () => {
      const data = new SpeakingRateData();
      data.addByRate(1.0, 4.0); // integral = 4.0
      data.addByRate(2.0, 6.0); // integral = 10.0

      // At 1.5: integral = 4.0 + 6.0 * 0.5 = 7.0
      expect(data.accumulateTo(1.5)).toBe(7.0);
    });

    it('should extrapolate beyond last timestamp', () => {
      const data = new SpeakingRateData();
      data.addByRate(1.0, 4.0); // integral = 4.0
      data.addByRate(2.0, 6.0); // integral = 10.0

      // At 3.0: integral = 10.0 + 6.0 * 1.0 = 16.0
      expect(data.accumulateTo(3.0)).toBe(16.0);
    });

    it('should not exceed next integral when interpolating', () => {
      const data = new SpeakingRateData();
      data.addByRate(1.0, 100.0); // integral = 100.0 (very high rate)
      data.addByRate(2.0, 1.0); // integral = 101.0

      // At 1.5 with rate 1.0: would be 100.0 + 1.0 * 0.5 = 100.5
      // But capped at next integral 101.0, so result is min(100.5, 101.0) = 100.5
      expect(data.accumulateTo(1.5)).toBe(100.5);
    });
  });

  describe('pushedDuration', () => {
    it('should return 0 when empty', () => {
      const data = new SpeakingRateData();
      expect(data.pushedDuration).toBe(0);
    });

    it('should return last timestamp', () => {
      const data = new SpeakingRateData();
      data.addByRate(1.0, 5.0);
      data.addByRate(2.5, 3.0);
      data.addByRate(4.0, 7.0);

      expect(data.pushedDuration).toBe(4.0);
    });
  });

  describe('integration scenarios', () => {
    it('should handle typical TTS word timing scenario', () => {
      const data = new SpeakingRateData();

      // Simulating words with timing: "Hello " at 0-0.3s, "world" at 0.3-0.6s
      data.addByAnnotation('Hello ', 0.0, 0.3);
      data.addByAnnotation('world', 0.3, 0.6);

      // Should have accumulated text lengths at each timestamp
      expect(data.pushedDuration).toBe(0.6);

      // At 0.15s (middle of first word), should be partway through
      const mid1 = data.accumulateTo(0.15);
      expect(mid1).toBeGreaterThan(0);
      expect(mid1).toBeLessThan(6); // "Hello " is 6 chars

      // At 0.45s (middle of second word), should be past first word
      const mid2 = data.accumulateTo(0.45);
      expect(mid2).toBeGreaterThan(6);
    });

    it('should handle mixed rate and annotation data', () => {
      const data = new SpeakingRateData();

      // Start with rate-based data
      data.addByRate(0.5, 4.0); // integral = 2.0

      // Then add annotation
      data.addByAnnotation('test', undefined, undefined);
      data.addByAnnotation('', 1.0, undefined); // textLen=4, dt=0.5, rate=8.0, integral = 2.0 + 4.0 = 6.0

      expect(data.timestamps).toEqual([0.5, 1.0]);
      expect(data.speakIntegrals).toEqual([2.0, 6.0]);
    });
  });
});

class MockAudioOutput extends AudioOutput {
  constructor() {
    super(8000);
  }

  async captureFrame(frame: AudioFrame): Promise<void> {
    await super.captureFrame(frame);
  }

  clearBuffer(): void {}
}

class MockTextOutput extends TextOutput {
  captured: string[] = [];

  async captureText(text: string | TimedString): Promise<void> {
    this.captured.push(isTimedString(text) ? text.text : text);
  }

  flush(): void {}
}

describe('TranscriptionSynchronizer enabled behavior', () => {
  it('retains words that finished pacing while the caption output was blocked', async () => {
    vi.useFakeTimers();
    const releaseCaption = new Future<void>();
    const audio = new MockAudioOutput();
    const captions = new (class extends MockTextOutput {
      override async captureText(text: string | TimedString) {
        await super.captureText(text);
        await releaseCaption.await;
      }
    })();
    const synchronizer = new TranscriptionSynchronizer(audio, captions, {
      ...defaultTextSyncOptions,
      hyphenateWord: (word) => [word],
    });

    try {
      await synchronizer.textOutput.captureText('one two three');
      await synchronizer.textOutput.flush();
      await synchronizer.audioOutput.captureFrame(
        new AudioFrame(new Int16Array(8000), 8000, 1, 8000),
      );
      synchronizer.audioOutput.flush();
      audio.onPlaybackStarted(Date.now());

      // At 3.83 syllables per second, two one-syllable words have finished pacing.
      await vi.advanceTimersByTimeAsync(600);
      expect(captions.captured).toEqual(['one']);
      audio.onPlaybackFinished({ playbackPosition: 0.6, interrupted: true });
      await expect(synchronizer.audioOutput.waitForPlayout()).resolves.toMatchObject({
        synchronizedTranscript: 'one two',
      });
    } finally {
      releaseCaption.resolve();
      await vi.runAllTimersAsync();
      await synchronizer.close();
      vi.useRealTimers();
    }
  });

  it.each([
    ['It is', ' sunny'],
    ['It is curren', 'tly sunny'],
  ])(
    'releases trailing words of timed spans before text input ends: %s + %s',
    async (first, second) => {
      const downstream = new MockTextOutput();
      const synchronizer = new TranscriptionSynchronizer(new MockAudioOutput(), downstream);
      await synchronizer.barrier();
      const impl = synchronizer._impl;
      try {
        impl.pushAudio(new AudioFrame(new Int16Array(6400), 16_000, 1, 6400));
        impl.endAudioInput();
        impl.onPlaybackStarted(Date.now());
        impl.pushText(createTimedString({ text: first, startTime: 0, endTime: 0.2 }));
        impl.pushText(createTimedString({ text: second, startTime: 0.2, endTime: 0.4 }));
        await vi.waitFor(() => expect(downstream.captured.join('')).toBe(first + second), {
          timeout: 2000,
        });
        expect(impl.textInputEnded).toBe(false);
      } finally {
        await synchronizer.close();
      }
    },
  );

  it('directly forwards text when synchronization is disabled', async () => {
    const downstream = new MockTextOutput();
    const synchronizer = new TranscriptionSynchronizer(new MockAudioOutput(), downstream, {
      ...defaultTextSyncOptions,
      enabled: false,
    });

    await synchronizer.textOutput.captureText('hello');

    expect(downstream.captured).toEqual(['hello']);
    await synchronizer.close();
  });
});

describe('TranscriptionSynchronizer attachment warnings', () => {
  const textDetachedWarning =
    'transcription output detached while audio was active; transcript synchronization is disabled';
  const audioDetachedWarning =
    'audio output detached while transcription was active; transcript synchronization is disabled';

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('warns once per enabled cycle when text output is detached while audio is still attached', async () => {
    const warn = vi.fn();
    vi.spyOn(logModule, 'log').mockReturnValue({
      warn,
      debug: vi.fn(),
      info: vi.fn(),
      error: vi.fn(),
    } as unknown as ReturnType<typeof logModule.log>);
    const synchronizer = new TranscriptionSynchronizer(new MockAudioOutput(), new MockTextOutput());
    const frame = new AudioFrame(new Int16Array(160), 8000, 1, 160);

    synchronizer.textOutput.onDetached();
    await synchronizer.audioOutput.captureFrame(frame);
    await synchronizer.audioOutput.captureFrame(frame);

    expect(warn.mock.calls.filter((c) => c[1] === textDetachedWarning)).toHaveLength(1);

    synchronizer.textOutput.onAttached();
    synchronizer.textOutput.onDetached();
    await synchronizer.audioOutput.captureFrame(frame);

    expect(warn.mock.calls.filter((c) => c[1] === textDetachedWarning)).toHaveLength(2);
    await synchronizer.close();
  });

  it('warns once per enabled cycle when audio output is detached while text is still attached', async () => {
    const warn = vi.fn();
    vi.spyOn(logModule, 'log').mockReturnValue({
      warn,
      debug: vi.fn(),
      info: vi.fn(),
      error: vi.fn(),
    } as unknown as ReturnType<typeof logModule.log>);
    const synchronizer = new TranscriptionSynchronizer(new MockAudioOutput(), new MockTextOutput());

    synchronizer.audioOutput.onDetached();
    await synchronizer.textOutput.captureText('hello');
    await synchronizer.textOutput.captureText('again');

    expect(warn.mock.calls.filter((c) => c[1] === audioDetachedWarning)).toHaveLength(1);

    synchronizer.audioOutput.onAttached();
    synchronizer.audioOutput.onDetached();
    await synchronizer.textOutput.captureText('third');

    expect(warn.mock.calls.filter((c) => c[1] === audioDetachedWarning)).toHaveLength(2);
    await synchronizer.close();
  });
});

class DroppingAudioOutput extends AudioOutput {
  constructor() {
    super(8000);
  }

  async captureFrame(_frame: AudioFrame): Promise<void> {
    // dropped: no super.captureFrame(), no playback-finished event
  }

  clearBuffer(): void {}
}

describe('TranscriptionSynchronizer playback-counter drift on a dropped frame', () => {
  it('does not strand waitForPlayout() when the downstream sink drops a captured frame', async () => {
    const synchronizer = new TranscriptionSynchronizer(
      new DroppingAudioOutput(),
      new MockTextOutput(),
    );
    const frame = new AudioFrame(new Int16Array(160), 8000, 1, 160);

    await synchronizer.audioOutput.captureFrame(frame);

    const result = await Promise.race([
      synchronizer.audioOutput.waitForPlayout().then(() => 'resolved' as const),
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 1000)),
    ]);

    expect(result).toBe('resolved');
    await synchronizer.close();
  });

  it('does not let a synthetic drift finish consume a rotated segment awaiting its real finish', async () => {
    // downstream that accepts segment A, then drops segment B at its
    // pause/interrupt gate (bails before counting it)
    class GateDroppingAudioOutput extends AudioOutput {
      dropping = false;
      constructor() {
        super(8000);
      }
      async captureFrame(frame: AudioFrame): Promise<void> {
        if (this.dropping) return;
        await super.captureFrame(frame);
      }
      clearBuffer(): void {}
    }

    const downstream = new GateDroppingAudioOutput();
    const synchronizer = new TranscriptionSynchronizer(downstream, new MockTextOutput());
    const frame = new AudioFrame(new Int16Array(160), 8000, 1, 160);

    // segment A: text + audio accepted downstream; its real finish stays in flight
    await synchronizer.textOutput.captureText('alpha');
    synchronizer.textOutput.flush();
    await synchronizer.audioOutput.captureFrame(frame);
    synchronizer.audioOutput.flush();

    // the next reply's text arrives before A's playback_finished -> A is rotated out and queued
    await synchronizer.textOutput.captureText('bravo');
    await synchronizer.barrier();
    expect(synchronizer._pendingRotatedSegments).toHaveLength(1);

    // segment B: dropped at the downstream gate -> drift of 1
    downstream.dropping = true;
    await synchronizer.audioOutput.captureFrame(frame);
    synchronizer.audioOutput.flush();

    // drift reconciliation must settle B (never accepted downstream) and leave
    // A's queue entry for the real finish that is still coming
    const playout = synchronizer.audioOutput.waitForPlayout();
    expect(synchronizer._pendingRotatedSegments).toHaveLength(1);

    // A's real finish arrives and settles A's queued segment
    downstream.onPlaybackFinished({ playbackPosition: 1, interrupted: true });
    await playout;
    expect(synchronizer._pendingRotatedSegments).toHaveLength(0);

    await synchronizer.close();
  });

  it('routes the synthetic finish through the synchronizer like a real playback finish', async () => {
    const synchronizer = new TranscriptionSynchronizer(
      new DroppingAudioOutput(),
      new MockTextOutput(),
    );
    const frame = new AudioFrame(new Int16Array(160), 8000, 1, 160);
    const implBefore = (synchronizer as unknown as { _impl: unknown })._impl;

    await synchronizer.audioOutput.captureFrame(frame);
    const ev = await synchronizer.audioOutput.waitForPlayout();

    // the reconciled segment was captured through the synchronizer, so its
    // synthetic finish must also mark the segment finished there: the event
    // carries a synchronized transcript and the segment is rotated
    expect(ev.interrupted).toBe(true);
    expect(typeof ev.synchronizedTranscript).toBe('string');
    await synchronizer.barrier();
    expect((synchronizer as unknown as { _impl: unknown })._impl).not.toBe(implBefore);

    await synchronizer.close();
  });
});

describe('TranscriptionSynchronizer pause, clear and resume', () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  // starts a paused segment with 5 s of audio, so pacing alone would keep releasing words
  async function startPausedSegment() {
    const downstreamAudio = new MockAudioOutput();
    const downstreamText = new MockTextOutput();
    const synchronizer = new TranscriptionSynchronizer(downstreamAudio, downstreamText);

    await synchronizer.textOutput.captureText(
      'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen',
    );
    synchronizer.textOutput.flush();
    for (let i = 0; i < 50; i++) {
      await synchronizer.audioOutput.captureFrame(
        new AudioFrame(new Int16Array(800), 8000, 1, 800),
      );
    }
    synchronizer.audioOutput.flush();

    await sleep(600); // a few words go out while the segment plays
    synchronizer.audioOutput.pause();
    await sleep(600);
    return { synchronizer, downstreamAudio, downstreamText };
  }

  it.each([
    ['clear, then resume', ['clearBuffer', 'resume'] as const],
    ['resume, then clear', ['resume', 'clearBuffer'] as const],
  ])(
    'does not release more words of a paused segment whose audio is cleared (%s)',
    async (_name, calls) => {
      const { synchronizer, downstreamAudio, downstreamText } = await startPausedSegment();
      const beforeCut = downstreamText.captured.join('');
      expect(beforeCut).not.toBe('');

      // the paused speech is interrupted: its audio is cleared and the output resumes
      // for the next speech, before the cut segment's playback_finished arrives
      for (const call of calls) {
        synchronizer.audioOutput[call]();
      }
      await sleep(300);
      expect(downstreamText.captured.join('')).toBe(beforeCut);

      const playout = synchronizer.audioOutput.waitForPlayout();
      downstreamAudio.onPlaybackFinished({ playbackPosition: 0.6, interrupted: true });
      expect((await playout).synchronizedTranscript).toBe(beforeCut);
      await synchronizer.close();
      expect(downstreamText.captured.join('')).toBe(beforeCut);
    },
  );

  it('holds a due word when the clear lands after the resume', async () => {
    const { synchronizer, downstreamAudio, downstreamText } = await startPausedSegment();

    // AgentActivity order: the resume runs first, and the clear lands while the main task
    // sleeps before its next word
    synchronizer.audioOutput.resume();
    await sleep(50);
    const beforeClear = downstreamText.captured.join('');
    synchronizer.audioOutput.clearBuffer();
    await sleep(300);
    expect(downstreamText.captured.join('')).toBe(beforeClear);

    downstreamAudio.onPlaybackFinished({ playbackPosition: 0.6, interrupted: true });
    await synchronizer.close();
    expect(downstreamText.captured.join('')).toBe(beforeClear);
  });

  it('holds a word that waits for audio when a late frame follows the clear', async () => {
    const downstreamAudio = new MockAudioOutput();
    const downstreamText = new MockTextOutput();
    const synchronizer = new TranscriptionSynchronizer(downstreamAudio, downstreamText);
    const frame = () => new AudioFrame(new Int16Array(3200), 8000, 1, 3200);

    await synchronizer.audioOutput.captureFrame(frame());
    await synchronizer.textOutput.captureText('one two three four five six seven eight nine ten');
    await sleep(1000); // the 0.4 s of audio runs dry, so the next word waits for a frame
    const beforeClear = downstreamText.captured.join('');
    expect(beforeClear).not.toBe('');

    synchronizer.audioOutput.clearBuffer();
    await synchronizer.audioOutput.captureFrame(frame());
    await sleep(300);
    expect(downstreamText.captured.join('')).toBe(beforeClear);
    await synchronizer.close();
  });

  it('holds the words when the pause discarded all the audio before the clear', async () => {
    const { synchronizer, downstreamAudio, downstreamText } = await startPausedSegment();
    vi.spyOn(downstreamAudio, '_pauseDiscardedMs', 'get').mockReturnValue(5000);
    const beforeClear = downstreamText.captured.join('');

    synchronizer.audioOutput.resume();
    synchronizer.audioOutput.clearBuffer();
    await sleep(600);
    expect(downstreamText.captured.join('')).toBe(beforeClear);
    await synchronizer.close();
  });

  it('releases the remaining words when a paused segment resumes without a clear', async () => {
    const { synchronizer, downstreamText } = await startPausedSegment();
    const beforeResume = downstreamText.captured.join('');

    synchronizer.audioOutput.resume();
    await vi.waitFor(
      () => expect(downstreamText.captured.join('').length).toBeGreaterThan(beforeResume.length),
      { timeout: 2000 },
    );
    await synchronizer.close();
  });

  it('closes a segment cleared while paused', async () => {
    const { synchronizer } = await startPausedSegment();
    synchronizer.audioOutput.clearBuffer();
    synchronizer.audioOutput.resume();

    const result = await Promise.race([
      synchronizer.close().then(() => 'closed' as const),
      sleep(1000).then(() => 'timeout' as const),
    ]);
    expect(result).toBe('closed');
  });
});

describe('TranscriptionSynchronizer captions follow the audio', () => {
  const SAMPLE_RATE = 8000;

  async function play(ms: number) {
    for (let elapsed = 0; elapsed < ms; elapsed += 10) {
      await vi.advanceTimersByTimeAsync(10);
    }
  }

  /** A synchronizer fed the way StreamAdapter feeds it: each piece's audio, then its timed text. */
  function captioning(speaker = new MockAudioOutput()) {
    let shown = '';
    const captions = new (class extends MockTextOutput {
      override async captureText(text: string | TimedString) {
        shown += isTimedString(text) ? text.text : text;
      }
    })();
    const sync = new TranscriptionSynchronizer(speaker, captions);
    let duration = 0;
    async function audio(seconds: number) {
      const samples = Math.round(seconds * SAMPLE_RATE);
      await sync.audioOutput.captureFrame(
        new AudioFrame(new Int16Array(samples), SAMPLE_RATE, 1, samples),
      );
      duration += seconds;
    }
    /** One piece of speech. `complete: false` leaves out its end mark, as while it still plays. */
    async function say({
      text,
      seconds,
      complete = true,
    }: {
      text: string;
      seconds: number;
      complete?: boolean;
    }) {
      const startTime = duration;
      await audio(seconds);
      await sync.textOutput.captureText(createTimedString({ text, startTime }));
      if (complete) {
        await sync.textOutput.captureText(createTimedString({ text: '', endTime: duration }));
      }
      await vi.advanceTimersByTimeAsync(0);
    }
    async function finish(event: { playbackPosition: number; interrupted: boolean }) {
      sync.audioOutput.flush();
      await sync.textOutput.flush();
      await vi.advanceTimersByTimeAsync(0);
      speaker.onPlaybackFinished(event);
      const { synchronizedTranscript } = await sync.audioOutput.waitForPlayout();
      const closing = sync.close();
      await vi.runAllTimersAsync();
      await closing;
      return synchronizedTranscript;
    }
    return { say, audio, finish, shown: () => shown, output: sync.audioOutput };
  }

  const stalled = {
    text: 'The quick brown fox jumps over the lazy dog and runs away. ',
    seconds: 0.4,
    complete: false,
  };

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('holds queued words while the audio runs dry', async () => {
    const { say, shown, finish } = captioning();
    await say(stalled);
    await play(750);
    const before = shown();
    await play(3_000);

    expect(before).toMatch(/^The/);
    expect(shown()).toBe(before);
    expect(await finish({ playbackPosition: 0.4, interrupted: true })).toBe(before);
  });

  it('continues queued words when more audio arrives', async () => {
    const { say, audio, shown, finish } = captioning();
    await say(stalled);
    await play(3_000);
    await audio(3);
    await play(800);
    await finish({ playbackPosition: 1.2, interrupted: true });

    expect(shown()).toMatch(/^The quick brown fox/);
    expect(shown()).not.toContain('dog');
  });

  it('resumes at the spoken word after a gap between pieces', async () => {
    const { say, shown, finish } = captioning();
    const first = 'Hello there. ';
    await say({ text: first, seconds: 0.4 });
    await play(1_400);
    await say({
      text: 'This sentence is only spoken once the silence has ended, word by word. ',
      seconds: 2,
    });
    await play(500);
    const transcript = await finish({ playbackPosition: 0.9, interrupted: true });

    expect(shown()).toMatch(new RegExp(`^${first}This sentence`));
    expect(shown()).not.toContain('spoken');
    expect(transcript).toBe(shown());
  });

  it('does not race through a slower piece after a brisk opener', async () => {
    const { say, audio, shown, finish } = captioning();
    const first = 'Okay, quick recap now. ';
    await say({ text: first, seconds: 0.8 });
    await play(800);
    await say({
      text: 'The little horse is walking slowly down the road to the farm beside the red barn and into the field. ',
      seconds: 0.1,
      complete: false,
    });
    for (let frame = 1; frame < 25; frame++) {
      await play(100);
      await audio(0.1);
    }
    await play(90);
    const transcript = await finish({ playbackPosition: 3.29, interrupted: true });

    expect(shown()).toMatch(new RegExp(`^${first}The little horse is walking`));
    expect(shown()).not.toContain('road');
    expect(transcript).toBe(shown());
  });

  it('keeps to a slow voice before the next end mark arrives', async () => {
    const { say, shown, finish } = captioning();
    const first = 'The little horse is walking slowly down the road. ';
    await say({ text: first, seconds: 6 });
    await play(6_000);
    await say({
      text: 'The old farmer is waiting beside the red barn. ',
      seconds: 6,
      complete: false,
    });
    await play(3_000);
    const transcript = await finish({ playbackPosition: 9, interrupted: true });

    // Halfway through the piece, the voice is between "waiting" and "beside".
    expect(shown()).toMatch(new RegExp(`^${first}The old farmer is waiting`));
    expect(shown()).not.toContain('red');
    expect(transcript).toBe(shown());
  });

  it('keeps the word shown just before an interruption', async () => {
    const { say, audio, shown, finish } = captioning();
    await say({ text: 'Yes, I can help.', seconds: 0.1, complete: false });
    await play(100);
    await audio(0.1);
    await play(80);

    expect(shown()).toBe('Yes,');
    expect(await finish({ playbackPosition: 0.18, interrupted: true })).toBe('Yes,');
  });

  it('keeps pacing buffered words when a pause clears no audio', async () => {
    const { say, shown, finish, output } = captioning();
    await say({ ...stalled, seconds: 2 });
    await play(300);
    output.pause();
    const before = shown();
    await play(100);
    output.resume();
    await play(1000);
    const after = shown();
    await finish({ playbackPosition: 1.4, interrupted: true });

    expect(after.length).toBeGreaterThan(before.length);
  });

  it('drops audio cleared by a pause from the clock', async () => {
    const speaker = new MockAudioOutput();
    vi.spyOn(speaker, '_pauseDiscardedMs', 'get').mockReturnValue(150);
    const { say, audio, shown, finish, output } = captioning(speaker);
    await say({
      text: 'Yes, I can help you with your homework today.',
      seconds: 0.45,
      complete: false,
    });
    await play(300);
    output.pause();
    const beforePause = shown();
    await play(2_000);
    expect(shown()).toBe(beforePause);
    output.resume();
    await audio(0.1);
    await play(250);
    await audio(0.5);
    await play(10);
    const transcript = await finish({ playbackPosition: 0.41, interrupted: true });

    expect(shown()).toBe('Yes, I can');
    expect(transcript).toBe(shown());
  });

  it('delivers the remaining words when playback completes', async () => {
    const { say, shown, finish } = captioning();
    const text = 'The quick brown fox.';
    await say({ text, seconds: 0.4 });
    await play(400);

    expect(await finish({ playbackPosition: 0.4, interrupted: false })).toBe(text);
    expect(shown()).toBe(text);
  });
});
