// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { KrispModule } from '@krisp/viva-node-sdk';
import { inference } from '@livekit/agents';
import { AudioFrame } from '@livekit/rtc-node';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FrameChunker, KrispLicenseSdkManager } from './_sdk.js';
import { InterruptionDetector, type InterruptionDetectorStream } from './interruption.js';
import { TurnDetector } from './turn_detector.js';

const FRAME_SAMPLES = 320;

interface FakeModule extends KrispModule {
  destroys: number;
  initArgs: unknown[][];
  ttCalls: boolean[];
  ipCalls: boolean[];
  ttAttempts: number;
  ipAttempts: number;
}

function fakeModule(
  options: {
    tt?: (index: number, botSpeaking: boolean) => number;
    ip?: (index: number, botSpeaking: boolean) => number;
    vad?: (index: number) => number;
    licensing?: boolean;
    ttLoadError?: Error;
    ipLoadError?: Error;
  } = {},
): FakeModule {
  let vadIndex = 0;
  const mod: FakeModule = {
    destroys: 0,
    initArgs: [] as unknown[][],
    ttCalls: [] as boolean[],
    ipCalls: [] as boolean[],
    ttAttempts: 0,
    ipAttempts: 0,
    enums: {
      SamplingRate: { Sr16000Hz: 16000 },
      FrameDuration: { Fd10ms: 10, Fd20ms: 20 },
    },
    globalInit: (...args: unknown[]) => mod.initArgs.push(args),
    globalDestroy: () => {
      mod.destroys += 1;
    },
    VadFloat: { create: () => ({ process: () => options.vad?.(vadIndex++) ?? 1 }) },
    TtFloat: {
      create: () => {
        mod.ttAttempts += 1;
        if (options.ttLoadError) throw options.ttLoadError;
        return {
          process: (_frame: Buffer, _voice: boolean, botSpeaking: boolean): number => {
            const index: number = mod.ttCalls.length;
            mod.ttCalls.push(botSpeaking);
            return options.tt?.(index, botSpeaking) ?? 0;
          },
        };
      },
    },
    IpFloat: {
      create: () => {
        mod.ipAttempts += 1;
        if (options.ipLoadError) throw options.ipLoadError;
        return {
          process: (_frame: Buffer, _voice: boolean, botSpeaking: boolean): number => {
            const index: number = mod.ipCalls.length;
            mod.ipCalls.push(botSpeaking);
            return options.ip?.(index, botSpeaking) ?? 0;
          },
        };
      },
    },
    NcInt16: { create: () => ({ process: (frame: Buffer) => frame, destroy: () => {} }) },
    LicensingError: options.licensing ? {} : undefined,
    LogLevel: { Off: 'off' },
  };
  return mod;
}

function audio(samples: number, channels = 1, values?: number[], sampleRate = 16000): AudioFrame {
  return new AudioFrame(
    values ? Int16Array.from(values) : new Int16Array(samples * channels),
    sampleRate,
    channels,
    samples,
  );
}

function constantAudio(sampleRate: number, channels: number, levels: number[]): AudioFrame {
  const samples = sampleRate / 10;
  const values = Array.from({ length: samples }, () => levels).flat();
  return audio(samples, channels, values, sampleRate);
}

const dirs: string[] = [];

function models(): { dir: string; tt: string; ip: string; vad: string } {
  const dir = mkdtempSync(join(tmpdir(), 'krisp-detectors-'));
  dirs.push(dir);
  const paths = {
    dir,
    tt: join(dir, 'tt.kef'),
    ip: join(dir, 'ip.kef'),
    vad: join(dir, 'vad.kef'),
  };
  writeFileSync(paths.tt, '');
  writeFileSync(paths.ip, '');
  writeFileSync(paths.vad, '');
  return paths;
}

function turnDetector(paths: ReturnType<typeof models>, options: object = {}): TurnDetector {
  return new TurnDetector({ modelPath: paths.tt, vadModelPath: paths.vad, ...options });
}

function interruptionDetector(
  paths: ReturnType<typeof models>,
  options: object = {},
): InterruptionDetector {
  return new InterruptionDetector({ modelPath: paths.ip, vadModelPath: paths.vad, ...options });
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 20));
}

async function readEvent(stream: InterruptionDetectorStream) {
  const reader = stream.stream().getReader();
  return {
    reader,
    event: reader.read(),
  };
}

afterEach(() => {
  KrispLicenseSdkManager._resetForTest();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('shared Krisp runtime', () => {
  it('uses the exact regular and UAR initialization signatures', () => {
    for (const licensing of [false, true]) {
      const mod = fakeModule({ licensing });
      KrispLicenseSdkManager._setModuleLoader(() => mod);
      expect(KrispLicenseSdkManager.acquire('api-key')).toBe(mod);
      KrispLicenseSdkManager.release();

      expect(mod.initArgs).toHaveLength(1);
      const args = mod.initArgs[0]!;
      expect(args[0]).toBe('');
      if (licensing) {
        expect(args).toHaveLength(5);
        expect(args[1]).toBe('api-key');
        expect(args[2]).toBeTypeOf('function');
        expect(args[3]).toBeTypeOf('function');
        expect(args[4]).toBe('off');
        const callback = args[2] as (error: { name: string }, message: string) => void;
        callback({ name: 'LicenseExpired' }, 'expired');
        expect(KrispLicenseSdkManager.licenseError).toContain('LicenseExpired');
      } else {
        expect(args).toHaveLength(3);
        expect(args).not.toContain('api-key');
        expect(args[1]).toBeTypeOf('function');
        expect(args[2]).toBe('off');
      }
      expect(mod.destroys).toBe(1);
      if (licensing) {
        KrispLicenseSdkManager.acquire('api-key');
        expect(KrispLicenseSdkManager.licenseError).toBeNull();
        KrispLicenseSdkManager.release();
      }
      KrispLicenseSdkManager._resetForTest();
    }
  });

  it('shares a UAR lifecycle, rejects a second key, and permits it after shutdown', () => {
    const mod = fakeModule({ licensing: true });
    KrispLicenseSdkManager._setModuleLoader(() => mod);
    KrispLicenseSdkManager.acquire('key-a');
    KrispLicenseSdkManager.acquire('key-a');
    KrispLicenseSdkManager.acquire('');
    let rejection: Error | undefined;
    try {
      KrispLicenseSdkManager.acquire('key-b');
    } catch (error) {
      rejection = error as Error;
    }
    expect(rejection?.message).toMatch(/different license key/);
    expect(rejection?.message).not.toContain('key-a');
    expect(rejection?.message).not.toContain('key-b');
    expect(mod.initArgs).toHaveLength(1);
    KrispLicenseSdkManager.release();
    KrispLicenseSdkManager.release();
    expect(mod.destroys).toBe(0);
    expect(() => KrispLicenseSdkManager.acquire('key-b')).toThrow(/different license key/);
    KrispLicenseSdkManager.release();
    expect(mod.destroys).toBe(1);

    KrispLicenseSdkManager.acquire('key-b');
    expect(mod.initArgs.map((args) => args[1])).toEqual(['key-a', 'key-b']);
    KrispLicenseSdkManager.release();
    expect(mod.destroys).toBe(2);
  });

  it('does not compare keys for regular builds', () => {
    const mod = fakeModule();
    KrispLicenseSdkManager._setModuleLoader(() => mod);
    KrispLicenseSdkManager.acquire('key-a');
    KrispLicenseSdkManager.acquire('key-b');
    KrispLicenseSdkManager.release();
    KrispLicenseSdkManager.release();
    expect(mod.initArgs).toHaveLength(1);
    expect(mod.destroys).toBe(1);
  });

  it('requires the named environment key only for UAR builds', () => {
    const mod = fakeModule({ licensing: true });
    KrispLicenseSdkManager._setModuleLoader(() => mod);
    expect(() => KrispLicenseSdkManager.acquire('')).toThrow(/KRISP_VIVA_SDK_LICENSE_KEY/);
    expect(mod.initArgs).toEqual([]);
    expect(mod.destroys).toBe(0);
  });
});

describe('detector audio chunking', () => {
  it('drops buffered samples when the input rate changes', () => {
    const chunker = new FrameChunker(FRAME_SAMPLES);
    chunker.push(audio(480, 1, new Array(480).fill(1000), 48000));
    const frames = chunker.push(audio(320, 1, new Array(320).fill(3000)));
    expect(frames).toHaveLength(1);
    expect(frames[0]![0]).toBeCloseTo(3000 / 32768);
  });

  for (const sampleRate of [16000, 24000, 48000]) {
    for (const channels of [2, 3]) {
      it(`downmixes ${channels} channels before resampling ${sampleRate} Hz`, () => {
        const levels = Array.from({ length: channels }, (_, index) => 1000 * (index + 1));
        const average = Math.trunc(levels.reduce((sum, level) => sum + level, 0) / channels);
        const multi = new FrameChunker(FRAME_SAMPLES).push(
          constantAudio(sampleRate, channels, levels),
        );
        const mono = new FrameChunker(FRAME_SAMPLES).push(constantAudio(sampleRate, 1, [average]));
        expect(multi).toHaveLength(mono.length);
        expect(multi.length).toBeGreaterThan(0);
        for (let frame = 0; frame < multi.length; frame++) {
          expect(multi[frame]).toHaveLength(mono[frame]!.length);
          for (let sample = 0; sample < multi[frame]!.length; sample++) {
            expect(Math.abs(multi[frame]![sample]! - mono[frame]![sample]!)).toBeLessThanOrEqual(
              5 / 32768,
            );
          }
        }
      });
    }
  }
});

describe('Krisp turn detector', () => {
  it('resolves with the first fresh ready value', async () => {
    const paths = models();
    const mod = fakeModule({
      vad: (index) => (index < 5 ? 1 : 0),
      tt: (index) => (index < 15 ? 0 : 0.9 + (index - 5) / 1000),
    });
    KrispLicenseSdkManager._setModuleLoader(() => mod);
    const stream = turnDetector(paths).stream();
    expect(stream).toBeInstanceOf(inference.TurnDetectorStreamImpl);
    try {
      stream.pushAudio(audio(8 * FRAME_SAMPLES));
      const prediction = stream.predict();
      await settle();
      expect(prediction.done).toBe(false);
      stream.pushAudio(audio(10 * FRAME_SAMPLES));
      expect((await prediction.await).endOfTurnProbability).toBeCloseTo(0.91);
    } finally {
      await stream.aclose();
    }
  });

  it('resolves immediately with the latest ready value', async () => {
    const paths = models();
    KrispLicenseSdkManager._setModuleLoader(() =>
      fakeModule({
        vad: (index) => (index < 5 ? 1 : 0),
        tt: (index) => (index < 15 ? 0 : 0.9 + (index - 5) / 1000),
      }),
    );
    const stream = turnDetector(paths).stream();
    try {
      stream.pushAudio(audio(20 * FRAME_SAMPLES));
      await settle();
      expect((await stream.predict().await).endOfTurnProbability).toBeCloseTo(0.914);
    } finally {
      await stream.aclose();
    }
  });

  it('invalidates a previous pause result when new speech starts', async () => {
    const paths = models();
    KrispLicenseSdkManager._setModuleLoader(() =>
      fakeModule({
        vad: (index) => (index < 5 || (index >= 20 && index < 25) ? 1 : 0),
        tt: (index) => (index >= 15 && index < 20 ? 0.8 : 0),
      }),
    );
    const stream = turnDetector(paths).stream();
    try {
      stream.pushAudio(audio(27 * FRAME_SAMPLES));
      await settle();
      const prediction = stream.predict();
      await settle();
      expect(prediction.done).toBe(false);
    } finally {
      await stream.aclose();
    }
  });

  it('flush resets with botSpeaking and drops a stale partial frame', async () => {
    const paths = models();
    const mod = fakeModule({ vad: (index) => (index < 2 ? 1 : 0) });
    KrispLicenseSdkManager._setModuleLoader(() => mod);
    const stream = turnDetector(paths).stream();
    try {
      stream.pushAudio(audio(3 * FRAME_SAMPLES));
      stream.flush('turn committed');
      stream.pushAudio(audio(3 * FRAME_SAMPLES));
      await settle();
      expect(mod.ttCalls).toEqual([false, false, false, true, false, false]);

      stream.pushAudio(audio((FRAME_SAMPLES * 3) / 2));
      stream.flush('turn committed');
      stream.pushAudio(audio(FRAME_SAMPLES / 2));
      await settle();
      expect(mod.ttCalls).toHaveLength(7);
      stream.pushAudio(audio(FRAME_SAMPLES / 2));
      await settle();
      expect(mod.ttCalls).toHaveLength(8);
      expect(mod.ttCalls[7]).toBe(true);
    } finally {
      await stream.aclose();
    }
  });

  it('continues below threshold and resolves on the crossing value', async () => {
    const paths = models();
    KrispLicenseSdkManager._setModuleLoader(() =>
      fakeModule({
        vad: (index) => (index < 5 ? 1 : 0),
        tt: (index) => {
          const silent = index - 5;
          return silent < 10 ? 0 : 0.2 + 0.02 * (silent - 10);
        },
      }),
    );
    const stream = turnDetector(paths).stream();
    try {
      stream.pushAudio(audio(17 * FRAME_SAMPLES));
      await settle();
      const prediction = stream.predict();
      await settle();
      expect(prediction.done).toBe(false);
      stream.pushAudio(audio(20 * FRAME_SAMPLES));
      expect((await prediction.await).endOfTurnProbability).toBeCloseTo(0.5);
    } finally {
      await stream.aclose();
    }
  });

  it('answers with the latest value after the prediction budget', async () => {
    const paths = models();
    KrispLicenseSdkManager._setModuleLoader(() =>
      fakeModule({
        vad: (index) => (index < 5 ? 1 : 0),
        tt: (index) => {
          const silent = index - 5;
          return silent < 10 ? 0 : 0.2 + 0.001 * (silent - 10);
        },
      }),
    );
    const stream = turnDetector(paths, { maxPredictionDelay: 200 }).stream();
    try {
      stream.pushAudio(audio(17 * FRAME_SAMPLES));
      await settle();
      const prediction = stream.predict();
      stream.pushAudio(audio(9 * FRAME_SAMPLES));
      await settle();
      expect(prediction.done).toBe(false);
      stream.pushAudio(audio(5 * FRAME_SAMPLES));
      expect((await prediction.await).endOfTurnProbability).toBeCloseTo(0.211);
    } finally {
      await stream.aclose();
    }
  });

  it('permanently degrades load failures to immediate 1.0', async () => {
    const paths = models();
    const mod = fakeModule({ ttLoadError: new Error('bad model') });
    KrispLicenseSdkManager._setModuleLoader(() => mod);
    const stream = turnDetector(paths).stream();
    try {
      await settle();
      stream.pushAudio(audio(3 * FRAME_SAMPLES));
      expect((await stream.predict().await).endOfTurnProbability).toBe(1);
      expect((await stream.predict().await).endOfTurnProbability).toBe(1);
      expect(mod.ttAttempts).toBe(1);
    } finally {
      await stream.aclose();
    }
  });

  it('permanently degrades processing failures to immediate 1.0', async () => {
    const paths = models();
    const mod = fakeModule({
      tt: (index) => {
        if (index >= 3) throw new Error('native failure');
        return 0;
      },
    });
    KrispLicenseSdkManager._setModuleLoader(() => mod);
    const stream = turnDetector(paths).stream();
    try {
      stream.pushAudio(audio(2 * FRAME_SAMPLES));
      const pending = stream.predict();
      stream.pushAudio(audio(2 * FRAME_SAMPLES));
      expect((await pending.await).endOfTurnProbability).toBe(1);
      expect((await stream.predict().await).endOfTurnProbability).toBe(1);
      stream.pushAudio(audio(FRAME_SAMPLES));
      await settle();
      expect(mod.ttCalls).toHaveLength(4);
    } finally {
      await stream.aclose();
    }
  });

  it('permanently degrades a terminal UAR license failure to immediate 1.0', async () => {
    const paths = models();
    const mod = fakeModule({ licensing: true });
    KrispLicenseSdkManager._setModuleLoader(() => mod);
    const stream = turnDetector(paths, { licenseKey: 'key-a' }).stream();
    try {
      await settle();
      const callback = mod.initArgs[0]![2] as (error: { name: string }, message: string) => void;
      callback({ name: 'NetworkError' }, 'offline');
      stream.pushAudio(audio(FRAME_SAMPLES));
      await settle();
      expect(mod.ttCalls).toHaveLength(1);

      callback({ name: 'LicenseExpired' }, 'expired');
      const pending = stream.predict();
      stream.pushAudio(audio(FRAME_SAMPLES));
      expect((await pending.await).endOfTurnProbability).toBe(1);
      expect((await stream.predict().await).endOfTurnProbability).toBe(1);
      expect(mod.ttCalls).toHaveLength(1);
    } finally {
      await stream.aclose();
    }
  });

  it('degrades a second UAR key without disturbing the active owner', async () => {
    const paths = models();
    const mod = fakeModule({ licensing: true });
    KrispLicenseSdkManager._setModuleLoader(() => mod);
    KrispLicenseSdkManager.acquire('key-a');
    const stream = turnDetector(paths, { licenseKey: 'key-b' }).stream();
    try {
      await settle();
      expect((await stream.predict().await).endOfTurnProbability).toBe(1);
      expect(mod.destroys).toBe(0);
    } finally {
      await stream.aclose();
      KrispLicenseSdkManager.release();
    }
  });
});

describe('Krisp interruption detector', () => {
  it('scores stereo audio during overlap', async () => {
    const paths = models();
    const mod = fakeModule({ ip: () => 0.9 });
    KrispLicenseSdkManager._setModuleLoader(() => mod);
    const stream = interruptionDetector(paths).stream();
    const { reader, event } = await readEvent(stream);
    try {
      await stream.pushFrame({ type: 'agent-speech-started' });
      await stream.pushFrame({
        type: 'overlap-speech-started',
        speechDuration: 0,
        startedAt: 1000,
      });
      await stream.pushFrame(
        audio(FRAME_SAMPLES, 2, Array.from({ length: FRAME_SAMPLES }, () => [0, 0]).flat()),
      );
      expect((await event).value?.isInterruption).toBe(true);
      expect(mod.ipCalls).toEqual([true]);
    } finally {
      reader.releaseLock();
      await stream.close();
    }
  });

  it('does not score or emit a verdict without agent speech', async () => {
    const paths = models();
    const mod = fakeModule({ ip: () => 0.9 });
    KrispLicenseSdkManager._setModuleLoader(() => mod);
    const detector = interruptionDetector(paths);
    const emitted: inference.OverlappingSpeechEvent[] = [];
    detector.on('overlapping_speech', (event) => emitted.push(event));
    const stream = detector.stream();
    try {
      await stream.pushFrame({ type: 'agent-speech-ended' });
      await stream.pushFrame({
        type: 'overlap-speech-started',
        speechDuration: 0,
        startedAt: 1000,
      });
      await stream.pushFrame(audio(2 * FRAME_SAMPLES));
      await stream.pushFrame({ type: 'overlap-speech-ended', endedAt: 2000 });
      await settle();
      expect(mod.ipCalls).toEqual([]);
      expect(emitted).toEqual([]);
    } finally {
      await stream.close();
    }
  });

  it('resets once on speech end and on a quick restart', async () => {
    const paths = models();
    const mod = fakeModule({ ip: () => 0.1 });
    KrispLicenseSdkManager._setModuleLoader(() => mod);
    const stream = interruptionDetector(paths).stream();
    try {
      await stream.pushFrame({ type: 'agent-speech-started' });
      await stream.pushFrame(audio(2 * FRAME_SAMPLES));
      await stream.pushFrame({ type: 'agent-speech-ended' });
      await stream.pushFrame({ type: 'agent-speech-ended' });
      await stream.pushFrame(audio(2 * FRAME_SAMPLES));
      await stream.pushFrame({ type: 'agent-speech-started' });
      await stream.pushFrame(audio(FRAME_SAMPLES));
      expect(mod.ipCalls).toEqual([true, true, false, true]);

      await stream.pushFrame({ type: 'agent-speech-ended' });
      await stream.pushFrame({ type: 'agent-speech-started' });
      await stream.pushFrame(audio(FRAME_SAMPLES));
      expect(mod.ipCalls.slice(-2)).toEqual([false, true]);
    } finally {
      await stream.close();
    }
  });

  it('does not join a stale half frame across an agent-speech gap', async () => {
    const paths = models();
    const mod = fakeModule({ ip: () => 0.1 });
    KrispLicenseSdkManager._setModuleLoader(() => mod);
    const stream = interruptionDetector(paths).stream();
    try {
      await stream.pushFrame({ type: 'agent-speech-started' });
      await stream.pushFrame(audio((FRAME_SAMPLES * 3) / 2));
      await stream.pushFrame({ type: 'agent-speech-ended' });
      await stream.pushFrame({ type: 'agent-speech-started' });
      await stream.pushFrame(audio(FRAME_SAMPLES / 2));
      expect(mod.ipCalls).toEqual([true, false]);
    } finally {
      await stream.close();
    }
  });

  it('resets the score for each distinct overlap', async () => {
    const paths = models();
    const mod = fakeModule({ ip: (index) => [0.8, 0.8, 0.1, 0.1][index] ?? 0.1 });
    KrispLicenseSdkManager._setModuleLoader(() => mod);
    const stream = interruptionDetector(paths).stream();
    const reader = stream.stream().getReader();
    try {
      await stream.pushFrame({ type: 'agent-speech-started' });
      await stream.pushFrame({
        type: 'overlap-speech-started',
        speechDuration: 0,
        startedAt: 1000,
      });
      await stream.pushFrame(audio(2 * FRAME_SAMPLES));
      expect((await reader.read()).value?.isInterruption).toBe(true);
      await stream.pushFrame({ type: 'overlap-speech-ended', endedAt: 1500 });

      await stream.pushFrame({
        type: 'overlap-speech-started',
        speechDuration: 0,
        startedAt: 2000,
      });
      await stream.pushFrame(audio(2 * FRAME_SAMPLES));
      await stream.pushFrame({ type: 'overlap-speech-ended', endedAt: 2500 });
      const second = (await reader.read()).value;
      expect(second?.isInterruption).toBe(false);
      expect(second?.probability).toBeCloseTo(0.1);
    } finally {
      reader.releaseLock();
      await stream.close();
    }
  });

  it('emits an unrecoverable InterruptionDetectionError on load failure', async () => {
    const paths = models();
    KrispLicenseSdkManager._setModuleLoader(() =>
      fakeModule({ ipLoadError: new Error('bad model') }),
    );
    const detector = interruptionDetector(paths);
    const errors: inference.InterruptionDetectionError[] = [];
    detector.on('error', (error) => errors.push(error));
    const stream = detector.stream();
    try {
      await settle();
      await stream.pushFrame({ type: 'agent-speech-started' });
      await stream.pushFrame(audio(2 * FRAME_SAMPLES));
      expect(errors).toHaveLength(1);
      expect(errors[0]).toBeInstanceOf(inference.InterruptionDetectionError);
      expect(errors[0]?.recoverable).toBe(false);
    } finally {
      await stream.close();
    }
  });

  it('emits one unrecoverable InterruptionDetectionError on processing failure', async () => {
    const paths = models();
    const mod = fakeModule({
      ip: (index) => {
        if (index >= 1) throw new Error('native failure');
        return 0.1;
      },
    });
    KrispLicenseSdkManager._setModuleLoader(() => mod);
    const detector = interruptionDetector(paths);
    const errors: inference.InterruptionDetectionError[] = [];
    detector.on('error', (error) => errors.push(error));
    const stream = detector.stream();
    try {
      await stream.pushFrame({ type: 'agent-speech-started' });
      await stream.pushFrame(audio(2 * FRAME_SAMPLES));
      await settle();
      await stream.pushFrame(audio(FRAME_SAMPLES));
      await settle();
      expect(errors).toHaveLength(1);
      expect(errors[0]).toBeInstanceOf(inference.InterruptionDetectionError);
      expect(errors[0]?.recoverable).toBe(false);
      expect(mod.ipCalls).toHaveLength(2);
    } finally {
      await stream.close();
    }
  });

  it('ignores transient licensing errors and emits on terminal license failure', async () => {
    const paths = models();
    const mod = fakeModule({ licensing: true, ip: () => 0.1 });
    KrispLicenseSdkManager._setModuleLoader(() => mod);
    const detector = interruptionDetector(paths, { licenseKey: 'key-a' });
    const errors: inference.InterruptionDetectionError[] = [];
    detector.on('error', (error) => errors.push(error));
    const stream = detector.stream();
    try {
      await settle();
      const callback = mod.initArgs[0]![2] as (error: { name: string }, message: string) => void;
      await stream.pushFrame({ type: 'agent-speech-started' });
      callback({ name: 'NetworkError' }, 'offline');
      await stream.pushFrame(audio(FRAME_SAMPLES));
      expect(errors).toEqual([]);

      callback({ name: 'LicenseExpired' }, 'expired');
      await stream.pushFrame(audio(FRAME_SAMPLES));
      await settle();
      expect(errors).toHaveLength(1);
      expect(errors[0]).toBeInstanceOf(inference.InterruptionDetectionError);
      expect(errors[0]?.recoverable).toBe(false);
    } finally {
      await stream.close();
    }
  });
});
