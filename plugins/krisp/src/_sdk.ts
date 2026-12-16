// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type {
  KrispDetectorSession,
  KrispLicensingError,
  KrispModule,
  KrispVadSession,
} from '@krisp/viva-node-sdk';
import { AudioFrame, AudioResampler, AudioResamplerQuality } from '@livekit/rtc-node';
import { existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { log } from './log.js';

export const KRISP_SAMPLE_RATE = 16000;
const SUPPORTED_SAMPLE_RATES = [8000, 16000, 24000, 32000, 44100, 48000];
const SUPPORTED_FRAME_DURATIONS_MS = [10, 15, 20, 30, 32];
const PASS_THROUGH_LICENSING_ERRORS = new Set([
  'LicenseExpired',
  'LicenseSuspended',
  'NoLicense',
  'InvalidAuthToken',
]);

const require = createRequire(import.meta.url);

export function frameSamples(frameDurationMs: number): number {
  return Math.floor((KRISP_SAMPLE_RATE * frameDurationMs) / 1000);
}

export function resolveLicenseKey(licenseKey?: string): string {
  return licenseKey || process.env.KRISP_VIVA_SDK_LICENSE_KEY || '';
}

export function resolveModelPath(
  modelPath: string | undefined,
  envVar: string,
  what: string,
): string {
  const resolved = modelPath || process.env[envVar];
  if (!resolved) {
    throw new Error(`Krisp ${what} model path is required. Pass it or set ${envVar}.`);
  }
  if (!resolved.endsWith('.kef')) {
    throw new Error(`Krisp ${what} model must have a .kef extension`);
  }
  if (!existsSync(resolved) || !statSync(resolved).isFile()) {
    throw new Error(`Krisp ${what} model file not found: ${resolved}`);
  }
  return resolved;
}

/** Process-wide owner for the optional proprietary SDK. */
export class KrispLicenseSdkManager {
  private static module: KrispModule | null = null;
  private static referenceCount = 0;
  private static licenseKey: string | null = null;
  private static licenseFailure: string | null = null;
  private static moduleLoader: () => KrispModule = () => require('@krisp/viva-node-sdk');

  static acquire(licenseKey: string): KrispModule {
    if (this.referenceCount === 0) {
      let mod: KrispModule;
      try {
        mod = this.moduleLoader();
      } catch {
        throw new Error(
          '@krisp/viva-node-sdk is not installed. Install the proprietary Krisp Node SDK ' +
            'or use the default LiveKit Cloud auth provider.',
        );
      }

      this.licenseFailure = null;
      if (mod.LicensingError !== undefined) {
        if (!licenseKey) {
          throw new Error(
            'Krisp license key is required by this @krisp/viva-node-sdk build. ' +
              'Pass licenseKey or set KRISP_VIVA_SDK_LICENSE_KEY.',
          );
        }
        mod.globalInit(
          '',
          licenseKey,
          (error: KrispLicensingError, message: string) => this.onLicensingError(error, message),
          (message: string, level: unknown) =>
            log().debug({ sdkLogLevel: level, message }, 'Krisp SDK diagnostic'),
          mod.LogLevel?.Off,
        );
        this.licenseKey = licenseKey;
      } else {
        mod.globalInit(
          '',
          (message: string, level: unknown) =>
            log().debug({ sdkLogLevel: level, message }, 'Krisp SDK diagnostic'),
          mod.LogLevel?.Off,
        );
      }
      this.module = mod;
      log().debug('Krisp Audio SDK initialized');
    } else if (licenseKey && this.licenseKey && licenseKey !== this.licenseKey) {
      throw new Error(
        'Krisp is already running with a different license key. A process can use only one ' +
          'Krisp license key at a time; give every Krisp component the same key.',
      );
    }

    this.referenceCount += 1;
    return this.module!;
  }

  static release(): void {
    if (this.referenceCount === 0) return;
    this.referenceCount -= 1;
    if (this.referenceCount !== 0 || this.module === null) return;
    try {
      this.module.globalDestroy();
    } catch (error) {
      log().error({ error }, 'failed to clean up Krisp SDK');
    } finally {
      this.module = null;
      this.licenseKey = null;
    }
  }

  static sampleRateEnum(sampleRate: number): unknown {
    if (!SUPPORTED_SAMPLE_RATES.includes(sampleRate)) {
      throw new Error(
        `Unsupported sample rate: ${sampleRate} Hz. Supported rates: ${SUPPORTED_SAMPLE_RATES.join(', ')} Hz`,
      );
    }
    return this.module!.enums.SamplingRate[`Sr${sampleRate}Hz`];
  }

  static frameDurationEnum(frameDurationMs: number): unknown {
    if (!SUPPORTED_FRAME_DURATIONS_MS.includes(frameDurationMs)) {
      throw new Error(
        `Unsupported frame duration: ${frameDurationMs} ms. Supported durations: ${SUPPORTED_FRAME_DURATIONS_MS.join(', ')} ms`,
      );
    }
    return this.module!.enums.FrameDuration[`Fd${frameDurationMs}ms`];
  }

  static get licenseError(): string | null {
    return this.licenseFailure;
  }

  private static onLicensingError(licensingError: KrispLicensingError, message: string): void {
    log().error({ error: { licensingError, message } }, 'Krisp licensing error');
    if (PASS_THROUGH_LICENSING_ERRORS.has(licensingError.name)) {
      this.licenseFailure = `${licensingError.name}: ${message}`;
    }
  }

  /** @internal Test seam for the optional native module. */
  static _setModuleLoader(loader: () => KrispModule): void {
    this.moduleLoader = loader;
  }

  /** @internal */
  static _resetForTest(): void {
    this.module = null;
    this.referenceCount = 0;
    this.licenseKey = null;
    this.licenseFailure = null;
    this.moduleLoader = () => require('@krisp/viva-node-sdk');
  }
}

export type SessionPairKind = 'tt' | 'ip';

/** VAD and TT/IP sessions that are always processed and closed as one unit. */
export class SessionPair {
  readonly frameSamples: number;
  private vad: KrispVadSession | null = null;
  private detector: KrispDetectorSession | null = null;
  private released = false;
  private readonly vadThreshold: number;

  constructor(opts: {
    kind: SessionPairKind;
    licenseKey: string;
    modelPath: string;
    vadModelPath: string;
    vadThreshold: number;
    frameDurationMs: number;
  }) {
    this.vadThreshold = opts.vadThreshold;
    this.frameSamples = frameSamples(opts.frameDurationMs);
    const mod = KrispLicenseSdkManager.acquire(opts.licenseKey);
    try {
      const inputSampleRate = KrispLicenseSdkManager.sampleRateEnum(KRISP_SAMPLE_RATE);
      const inputFrameDuration = KrispLicenseSdkManager.frameDurationEnum(opts.frameDurationMs);
      this.vad = mod.VadFloat.create({
        inputSampleRate,
        inputFrameDuration,
        modelInfo: { path: opts.vadModelPath },
      });
      const factory = opts.kind === 'tt' ? mod.TtFloat : mod.IpFloat;
      this.detector = factory.create({
        inputSampleRate,
        inputFrameDuration,
        modelInfo: { path: opts.modelPath },
      });
    } catch (error) {
      this.close();
      throw error;
    }
  }

  process(frame: Float32Array, botSpeaking: boolean): [boolean, number] {
    if (this.released || this.vad === null || this.detector === null) return [false, 0];
    const bytes = Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength);
    const voice = this.vad.process(bytes) >= this.vadThreshold;
    return [voice, this.detector.process(bytes, voice, botSpeaking)];
  }

  close(): void {
    if (this.released) return;
    this.released = true;
    try {
      this.detector?.destroy?.();
      this.vad?.destroy?.();
    } finally {
      this.detector = null;
      this.vad = null;
      KrispLicenseSdkManager.release();
    }
  }
}

/** Downmixes, resamples to 16 kHz, converts to float and emits fixed chunks. */
export class FrameChunker {
  private readonly chunkSamples: number;
  private buffer = new Float32Array(0);
  private inputRate: number | undefined;
  private resampler: AudioResampler | undefined;

  constructor(chunkSamples: number) {
    this.chunkSamples = chunkSamples;
  }

  reset(): void {
    this.buffer = new Float32Array(0);
    this.inputRate = undefined;
    this.resampler?.close();
    this.resampler = undefined;
  }

  close(): void {
    this.reset();
  }

  push(frame: AudioFrame): Float32Array[] {
    const mono = this.downmix(frame);
    if (mono.sampleRate !== this.inputRate) {
      this.buffer = new Float32Array(0);
      this.inputRate = mono.sampleRate;
      this.resampler?.close();
      this.resampler =
        mono.sampleRate === KRISP_SAMPLE_RATE
          ? undefined
          : new AudioResampler(mono.sampleRate, KRISP_SAMPLE_RATE, 1, AudioResamplerQuality.QUICK);
    }

    const frames = this.resampler?.push(mono) ?? [mono];
    let added = 0;
    for (const item of frames) added += item.data.length;
    const merged = new Float32Array(this.buffer.length + added);
    merged.set(this.buffer);
    let offset = this.buffer.length;
    for (const item of frames) {
      for (const sample of item.data) merged[offset++] = sample / 32768;
    }
    this.buffer = merged;

    const count = Math.floor(this.buffer.length / this.chunkSamples);
    const output: Float32Array[] = [];
    for (let i = 0; i < count; i++) {
      output.push(this.buffer.slice(i * this.chunkSamples, (i + 1) * this.chunkSamples));
    }
    this.buffer = this.buffer.slice(count * this.chunkSamples);
    return output;
  }

  private downmix(frame: AudioFrame): AudioFrame {
    if (frame.channels === 1) return frame;
    const data = new Int16Array(frame.samplesPerChannel);
    for (let i = 0; i < frame.samplesPerChannel; i++) {
      let sum = 0;
      for (let channel = 0; channel < frame.channels; channel++) {
        sum += frame.data[i * frame.channels + channel]!;
      }
      data[i] = Math.trunc(sum / frame.channels);
    }
    return new AudioFrame(data, frame.sampleRate, 1, frame.samplesPerChannel);
  }
}
