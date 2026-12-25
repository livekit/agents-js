// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { AudioFrame, AudioResampler } from '@livekit/rtc-node';
import { ICOSIA_NUM_CHANNELS, ICOSIA_SAMPLE_RATE, ICOSIA_SAMPLE_WIDTH_BYTES } from './types.js';

/**
 * Downmixes interleaved 16-bit signed little-endian PCM to mono.
 *
 * @param pcmBytes - Interleaved PCM16 little-endian byte buffer.
 * @param numChannels - Number of channels in `pcmBytes`.
 * @returns Mono PCM16 little-endian bytes.
 * @public
 */
export function downmixInt16ToMono(pcmBytes: Uint8Array, numChannels: number): Uint8Array {
  if (numChannels <= 1) {
    return new Uint8Array(pcmBytes);
  }

  const bytesPerFrame = numChannels * ICOSIA_SAMPLE_WIDTH_BYTES;
  const frameCount = Math.floor(pcmBytes.byteLength / bytesPerFrame);
  if (frameCount <= 0) {
    return new Uint8Array(0);
  }

  const input = new DataView(pcmBytes.buffer, pcmBytes.byteOffset, pcmBytes.byteLength);
  const output = new Uint8Array(frameCount * ICOSIA_SAMPLE_WIDTH_BYTES);
  const outView = new DataView(output.buffer, output.byteOffset, output.byteLength);

  for (let i = 0; i < frameCount; i++) {
    let acc = 0;
    const baseOffset = i * bytesPerFrame;
    for (let ch = 0; ch < numChannels; ch++) {
      acc += input.getInt16(baseOffset + ch * ICOSIA_SAMPLE_WIDTH_BYTES, true);
    }
    const sample = Math.floor(acc / numChannels);
    outView.setInt16(i * ICOSIA_SAMPLE_WIDTH_BYTES, sample, true);
  }

  return output;
}

/**
 * Converts arbitrary LiveKit {@link AudioFrame} instances into 24 kHz 16-bit
 * signed little-endian mono PCM bytes for ICOSIA ICO-1.
 * @public
 */
export class Pcm24kMonoResampler {
  private readonly targetRate: number;
  private inputRate: number | null = null;
  private resampler: AudioResampler | null = null;

  constructor(targetRate: number = ICOSIA_SAMPLE_RATE) {
    this.targetRate = targetRate;
  }

  /**
   * Pushes an {@link AudioFrame} and returns resampled mono PCM16 LE bytes.
   */
  push(frame: AudioFrame): Uint8Array {
    const rawBytes = new Uint8Array(
      frame.data.buffer,
      frame.data.byteOffset,
      frame.data.byteLength,
    );
    const monoBytes = downmixInt16ToMono(rawBytes, frame.channels);
    if (monoBytes.byteLength === 0) {
      return new Uint8Array(0);
    }

    if (frame.sampleRate === this.targetRate) {
      return monoBytes;
    }

    if (this.resampler === null || this.inputRate !== frame.sampleRate) {
      this.closeResampler();
      this.inputRate = frame.sampleRate;
      this.resampler = new AudioResampler(frame.sampleRate, this.targetRate, ICOSIA_NUM_CHANNELS);
    }

    const monoSamples = new Int16Array(
      monoBytes.buffer,
      monoBytes.byteOffset,
      monoBytes.byteLength / ICOSIA_SAMPLE_WIDTH_BYTES,
    );
    const monoFrame = new AudioFrame(
      monoSamples,
      frame.sampleRate,
      ICOSIA_NUM_CHANNELS,
      monoSamples.length,
    );
    const outFrames = this.resampler.push(monoFrame);
    return concatFrames(outFrames);
  }

  /**
   * Flushes any buffered samples from the underlying resampler.
   */
  flush(): Uint8Array {
    if (this.resampler === null) {
      return new Uint8Array(0);
    }
    const outFrames = this.resampler.flush();
    return concatFrames(outFrames);
  }

  /**
   * Resets internal resampler state and frees native resources.
   */
  reset(): void {
    this.closeResampler();
    this.inputRate = null;
  }

  private closeResampler(): void {
    if (this.resampler !== null) {
      try {
        this.resampler.close();
      } catch {
        // Ignore already-closed native resampler errors.
      }
      this.resampler = null;
    }
  }
}

function concatFrames(frames: AudioFrame[]): Uint8Array {
  if (frames.length === 0) {
    return new Uint8Array(0);
  }
  let totalBytes = 0;
  for (const frame of frames) {
    totalBytes += frame.data.byteLength;
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const frame of frames) {
    const view = new Uint8Array(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength);
    merged.set(view, offset);
    offset += view.byteLength;
  }
  return merged;
}
