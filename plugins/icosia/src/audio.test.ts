// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { AudioFrame } from '@livekit/rtc-node';
import { describe, expect, it } from 'vitest';
import { Pcm24kMonoResampler, downmixInt16ToMono } from './audio.js';
import { ICOSIA_SAMPLE_RATE } from './types.js';

describe('downmixInt16ToMono', () => {
  it('returns a copy unchanged for mono input', () => {
    const samples = new Int16Array([1000, -1000, 32767, -32768]);
    const input = new Uint8Array(samples.buffer);
    const out = downmixInt16ToMono(input, 1);
    expect(out).toEqual(input);
    expect(out).not.toBe(input);
  });

  it('averages interleaved stereo int16 LE samples to mono', () => {
    const stereo = new Int16Array([1000, 3000, -2000, 2000, -500, -1500]);
    const outBytes = downmixInt16ToMono(new Uint8Array(stereo.buffer), 2);
    const out = new Int16Array(outBytes.buffer, outBytes.byteOffset, outBytes.byteLength / 2);
    expect(Array.from(out)).toEqual([2000, 0, -1000]);
  });

  it('returns empty buffer for empty input', () => {
    expect(downmixInt16ToMono(new Uint8Array(0), 2).byteLength).toBe(0);
  });
});

describe('Pcm24kMonoResampler', () => {
  it('passes 24 kHz mono frames through without resampling', () => {
    const resampler = new Pcm24kMonoResampler(ICOSIA_SAMPLE_RATE);
    const samples = new Int16Array(240).fill(500);
    const frame = new AudioFrame(samples, 24_000, 1, 240);
    const out = resampler.push(frame);
    expect(out.byteLength).toBe(480);
    expect(resampler.flush().byteLength).toBe(0);
    resampler.reset();
  });

  it('downmixes and resamples 48 kHz stereo frames to 24 kHz mono', () => {
    const resampler = new Pcm24kMonoResampler(ICOSIA_SAMPLE_RATE);
    const samplesPerChannel = 960; // 20 ms at 48 kHz
    const stereo = new Int16Array(samplesPerChannel * 2);
    for (let i = 0; i < samplesPerChannel; i++) {
      const val = Math.round(Math.sin((2 * Math.PI * 440 * i) / 48_000) * 10_000);
      stereo[i * 2] = val;
      stereo[i * 2 + 1] = val;
    }
    const frame = new AudioFrame(stereo, 48_000, 2, samplesPerChannel);
    const pushed = resampler.push(frame);
    const flushed = resampler.flush();
    const totalBytes = pushed.byteLength + flushed.byteLength;

    // 20 ms at 24 kHz mono PCM16 = 480 samples = 960 bytes (allow small resampler filter tolerance)
    expect(totalBytes).toBeGreaterThan(800);
    expect(totalBytes).toBeLessThanOrEqual(1_100);
    expect(totalBytes % 2).toBe(0);
    resampler.reset();
  });

  it('handles sample rate changes mid-stream cleanly', () => {
    const resampler = new Pcm24kMonoResampler(ICOSIA_SAMPLE_RATE);
    const f1 = new AudioFrame(new Int16Array(480), 48_000, 1, 480);
    const f2 = new AudioFrame(new Int16Array(160), 16_000, 1, 160);
    expect(resampler.push(f1).byteLength % 2).toBe(0);
    expect(resampler.push(f2).byteLength % 2).toBe(0);
    resampler.reset();
  });
});
