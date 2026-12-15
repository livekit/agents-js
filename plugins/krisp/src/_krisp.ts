// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0

/**
 * License-mode Krisp internals.
 *
 * This module is private to the plugin. It wraps the public
 * `@krisp/viva-node-sdk` and exposes a {@link KrispLicenseFrameProcessor} that
 * {@link krispVivaFilter} instantiates when the user picks
 * {@link KrispLicenseAuthProvider}.
 *
 * Wires the documented `@krisp/viva-node-sdk` surface (https://sdk-docs.krisp.ai):
 * `globalInit(workingDir, licenseKey)`, the `enums.SamplingRate` and
 * `enums.FrameDuration` tables, `NcInt16.create(config)`, per-frame `process`
 * (byte `Buffer` in and out), and the session/global destroy calls. The license
 * key is read from `KRISP_VIVA_SDK_LICENSE_KEY` and passed to `globalInit`.
 *
 * The frame buffering / reframing logic is ported from the Python plugin.
 */
import type { KrispModule, KrispNcSession } from '@krisp/viva-node-sdk';
import { AudioFrame, FrameProcessor } from '@livekit/rtc-node';
import { KrispLicenseSdkManager } from './_sdk.js';
import { log } from './log.js';

const SUPPORTED_SAMPLE_RATES: Array<number> = [8000, 16000, 24000, 32000, 44100, 48000] as const;
const SUPPORTED_FRAME_DURATIONS_MS: Array<number> = [10, 15, 20, 30, 32] as const;

function concatInt16(a: Int16Array, b: Int16Array): Int16Array {
  const out = new Int16Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/**
 * Reinterpret a byte buffer of interleaved int16 PCM as an `Int16Array`. Copies
 * into a fresh, 2-byte-aligned buffer — a native-returned `Buffer` may sit at an
 * odd `byteOffset` in a pooled `ArrayBuffer`, which a zero-copy `Int16Array`
 * view cannot represent.
 */
function bufferToInt16(buf: Buffer): Int16Array {
  const usableBytes = buf.byteLength - (buf.byteLength % 2);
  const copy = buf.buffer.slice(buf.byteOffset, buf.byteOffset + usableBytes);
  return new Int16Array(copy);
}

function clampLevel(value: number): number {
  return Math.max(0, Math.min(100, value));
}

export interface KrispLicenseFrameProcessorOptions {
  licenseKey: string;
  modelPath: string;
  noiseSuppressionLevel: number;
  frameDurationMs: number;
}

/**
 * License-mode FrameProcessor wrapping `@krisp/viva-node-sdk`.
 *
 * Internal implementation detail — users call `voiceIsolation()` and the facade
 * selects this when the auth provider is {@link KrispLicenseAuthProvider}.
 *
 * The buffering strategy mirrors the Python plugin: Krisp processes fixed-size
 * chunks (`frameDurationMs` worth of samples) but input frames may arrive at any
 * size, so incoming samples accumulate in {@link inBuf}, are processed one whole
 * chunk at a time, and results queue in {@link outBuf}. Each call emits whatever
 * processed audio is ready (never zero-padded — see {@link process}), so the
 * output frame size floats and real audio is never interrupted by silence.
 */
export class KrispLicenseFrameProcessor extends FrameProcessor<AudioFrame> {
  private enabled = true;

  private sdkAcquired = false;
  private module: KrispModule;
  private session: KrispNcSession | null = null;
  private level: number;
  private readonly frameDurationMs: number;
  private readonly modelPath: string;
  private sampleRate: number | null = null;
  private chunkSamples: number | null = null;
  private warnedChannels = false;
  private inBuf: Int16Array = new Int16Array(0);
  private outBuf: Int16Array = new Int16Array(0);

  constructor(opts: KrispLicenseFrameProcessorOptions) {
    super();
    this.level = clampLevel(opts.noiseSuppressionLevel);
    this.frameDurationMs = opts.frameDurationMs;
    this.modelPath = opts.modelPath;

    if (!SUPPORTED_FRAME_DURATIONS_MS.includes(this.frameDurationMs)) {
      throw new Error(
        `Unsupported frame duration: ${this.frameDurationMs} ms. ` +
          `Supported durations: ${SUPPORTED_FRAME_DURATIONS_MS.join(', ')} ms`,
      );
    }

    this.module = KrispLicenseSdkManager.acquire(opts.licenseKey);
    this.sdkAcquired = true;

    try {
      // Pre-load the model now to fail fast on a bad license/model path. The
      // session is recreated automatically if the first frame arrives at a
      // different sample rate.
      this.createSession(16000);
      log().info('Krisp license frame processor initialized (adapts to input sample rate)');
    } catch (e) {
      this.teardown();
      throw e;
    }
  }

  private createSession(sampleRate: number): void {
    if (this.session !== null && this.sampleRate === sampleRate) {
      return;
    }
    if (!SUPPORTED_SAMPLE_RATES.includes(sampleRate as never)) {
      throw new Error(
        `Unsupported sample rate: ${sampleRate} Hz. ` +
          `Supported rates: ${SUPPORTED_SAMPLE_RATES.join(', ')} Hz`,
      );
    }

    log().info({ sampleRateHz: sampleRate }, 'creating Krisp session');

    // Free the previous session (if any) before replacing it on a rate change.
    if (this.session !== null) {
      try {
        this.session.destroy();
      } catch (e) {
        log().error({ error: e }, 'failed to close Krisp session');
      }
      this.session = null;
    }

    // Int16 noise-cancellation session. Our AudioFrame samples are int16 PCM, so
    // NcInt16 avoids a float round-trip (the docs' Node example shows the NcFloat
    // sibling). Output sample rate is pinned to the input rate — we only filter.
    const inputSampleRate = KrispLicenseSdkManager.sampleRateEnum(sampleRate);
    const config = {
      inputSampleRate,
      inputFrameDuration: KrispLicenseSdkManager.frameDurationEnum(this.frameDurationMs),
      outputSampleRate: inputSampleRate,
      modelInfo: { path: this.modelPath },
    };
    this.session = this.module.NcInt16.create(config);
    this.sampleRate = sampleRate;
    this.chunkSamples = Math.floor((sampleRate * this.frameDurationMs) / 1000);
    // The pending/processed buffers belong to the old rate; start fresh.
    this.inBuf = new Int16Array(0);
    this.outBuf = new Int16Array(0);
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) {
      return;
    }
    this.enabled = enabled;
    // Drop buffered audio across the transition: while disabled, process()
    // returns raw frames without draining, so a partial input chunk (inBuf) and
    // processed-but-unemitted output (outBuf) captured before the mute would
    // otherwise replay on re-enable and produce a discontinuity.
    this.inBuf = new Int16Array(0);
    this.outBuf = new Int16Array(0);
  }

  get noiseSuppressionLevel(): number {
    return this.level;
  }

  setNoiseSuppressionLevel(value: number): void {
    // Applied on the next processed frame — the level is passed per-call to the
    // Krisp session, so no session recreation is needed.
    this.level = clampLevel(value);
  }

  process(frame: AudioFrame): AudioFrame {
    if (!this.enabled) {
      return frame;
    }

    if (frame.channels !== 1) {
      if (!this.warnedChannels) {
        log().debug(
          { channelCount: frame.channels, expectedChannelCount: 1 },
          'Krisp filter skipped because audio is not mono; passing frames through unprocessed',
        );
        this.warnedChannels = true;
      }
      return frame;
    }

    // Adapt to the input sample rate, recreating the session on a change.
    if (this.session === null || this.sampleRate !== frame.sampleRate) {
      this.createSession(frame.sampleRate);
    }

    const chunk = this.chunkSamples!;

    // Accumulate the incoming samples and process every whole chunk available.
    this.inBuf = concatInt16(this.inBuf, frame.data);

    const nChunks = Math.floor(this.inBuf.length / chunk);
    if (nChunks > 0) {
      const consumed = nChunks * chunk;
      const pending = this.inBuf.subarray(0, consumed);
      this.inBuf = this.inBuf.slice(consumed);

      for (let i = 0; i < nChunks; i++) {
        const chunkIn = pending.subarray(i * chunk, (i + 1) * chunk);
        let chunkOut: Int16Array;
        try {
          // The SDK takes/returns byte buffers of interleaved int16 PCM, so wrap
          // the input samples as a Buffer view and reinterpret the returned
          // Buffer's bytes as int16 samples (its `.length` is bytes = samples×2).
          const inputBuf = Buffer.from(chunkIn.buffer, chunkIn.byteOffset, chunkIn.byteLength);
          // Non-null: the guard above (re)creates the session or throws.
          const outputBuf = this.session!.process(inputBuf, this.level);
          chunkOut = bufferToInt16(outputBuf);
        } catch (e) {
          log().debug({ error: e }, 'failed to process Krisp audio chunk; using original audio');
          chunkOut = chunkIn;
        }
        if (chunkOut.length !== chunk) {
          log().debug(
            { actualSamples: chunkOut.length, expectedSamples: chunk },
            'Krisp returned an unexpected sample count; using original audio',
          );
          chunkOut = chunkIn;
        }
        this.outBuf = concatInt16(this.outBuf, chunkOut);
      }
    }

    // Emit the processed audio that is ready, keeping any surplus buffered for
    // the next call. We never zero-pad a deficit: doing so injects silence
    // *between* real audio (which recurs whenever the input frame size isn't a
    // multiple of the chunk size) and surfaces as audible gaps once frames are
    // concatenated downstream. Instead the output frame size floats — up to a
    // full chunk of latency at the start (and an empty frame if the buffer is
    // momentarily starved), both of which downstream reframing handles fine —
    // so real audio is never interrupted.
    const n = frame.samplesPerChannel;
    const k = Math.min(n, this.outBuf.length);
    const out = this.outBuf.slice(0, k);
    this.outBuf = this.outBuf.slice(k);

    return new AudioFrame(out, frame.sampleRate, frame.channels, out.length);
  }

  private teardown(): void {
    if (this.session !== null) {
      try {
        this.session.destroy();
      } catch (e) {
        log().error({ error: e }, 'failed to close Krisp session');
      }
      this.session = null;
    }
    this.inBuf = new Int16Array(0);
    this.outBuf = new Int16Array(0);
    if (this.sdkAcquired) {
      KrispLicenseSdkManager.release();
      this.sdkAcquired = false;
    }
  }

  close(): void {
    this.teardown();
    log().debug('Krisp license frame processor closed');
  }
}
