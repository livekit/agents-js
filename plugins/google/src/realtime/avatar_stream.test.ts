// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { ChildProcess } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { AvatarStreamDecoder } from './avatar_stream.js';

type DecoderInternals = {
  process: ChildProcess;
  input: PassThrough;
  onAudioData(data: Buffer): void;
};

function controlledDecoder() {
  const decoder = new AvatarStreamDecoder({ onAudio: vi.fn(), onVideo: vi.fn() });
  const internals = decoder as unknown as DecoderInternals;
  internals.process = {} as ChildProcess;
  internals.input = new PassThrough();
  return { decoder, internals };
}

function box(type: string, ...parts: Buffer[]): Buffer {
  const payload = Buffer.concat(parts);
  const result = Buffer.alloc(payload.length + 8);
  result.writeUInt32BE(result.length);
  result.write(type, 4, 'ascii');
  payload.copy(result, 8);
  return result;
}

function audioInit(): Buffer {
  const tkhd = Buffer.alloc(16);
  tkhd.writeUInt32BE(1, 12);
  const mdhd = Buffer.alloc(16);
  mdhd.writeUInt32BE(24000, 12);
  const hdlr = Buffer.alloc(12);
  hdlr.write('soun', 8, 'ascii');
  return box(
    'moov',
    box('trak', box('tkhd', tkhd), box('mdia', box('mdhd', mdhd), box('hdlr', hdlr))),
  );
}

function audioFragment(base: number, duration: number): Buffer {
  const tfhd = Buffer.alloc(12);
  tfhd.writeUIntBE(0x000008, 1, 3);
  tfhd.writeUInt32BE(1, 4);
  tfhd.writeUInt32BE(duration, 8);
  const tfdt = Buffer.alloc(8);
  tfdt.writeUInt32BE(base, 4);
  const trun = Buffer.alloc(8);
  trun.writeUInt32BE(1, 4);
  return box('moof', box('traf', box('tfhd', tfhd), box('tfdt', tfdt), box('trun', trun)));
}

describe('Gemini avatar stream drain boundaries', () => {
  it('reports where the drained frames end', async () => {
    const { decoder, internals } = controlledDecoder();
    decoder.push(Buffer.concat([audioInit(), audioFragment(0, 480)]));
    const drained = new Promise<number>((resolve) => decoder.callWithMediaEndWhenDrained(resolve));
    internals.onAudioData(Buffer.alloc(960));

    expect(await drained).toBeCloseTo(0.02);
  });

  it('runs a drain requested while waiting before later frames', async () => {
    const { decoder, internals } = controlledDecoder();
    decoder.push(Buffer.from('first'));
    const drained = new Promise<number>((resolve) => decoder.callWithMediaEndWhenDrained(resolve));
    internals.onAudioData(Buffer.alloc(960));
    const firstEnd = await drained;

    decoder.push(Buffer.from('second'));
    internals.onAudioData(Buffer.alloc(960));
    expect(firstEnd).toBeCloseTo(0.02);
  });

  it('does not run a drain while the decoder probes', async () => {
    const { decoder, internals } = controlledDecoder();
    const callback = vi.fn();
    decoder.push(Buffer.from('init-and-fragment'));
    decoder.callWhenDrained(callback);
    await new Promise((resolve) => setImmediate(resolve));
    expect(callback).not.toHaveBeenCalled();

    internals.onAudioData(Buffer.alloc(960));
    await vi.waitFor(() => expect(callback).toHaveBeenCalledOnce());
  });
});
