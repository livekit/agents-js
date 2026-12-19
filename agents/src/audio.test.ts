// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { AudioByteStream } from './audio.js';

describe('AudioByteStream samplesPerChannel', () => {
  it('reports per-channel samples for stereo frames from write', () => {
    const stream = new AudioByteStream(8000, 2, 2);
    const frames = stream.write(new Int16Array([1, 2, 3, 4]).buffer);

    expect(frames).toHaveLength(1);
    expect(frames[0]!.data).toHaveLength(4);
    expect(frames[0]!.samplesPerChannel).toBe(2);
  });

  it('reports per-channel samples for stereo frames from flush', () => {
    const stream = new AudioByteStream(8000, 2, 4);
    expect(stream.write(new Int16Array([1, 2, 3, 4]).buffer)).toHaveLength(0);
    const frames = stream.flush();

    expect(frames).toHaveLength(1);
    expect(frames[0]!.data).toHaveLength(4);
    expect(frames[0]!.samplesPerChannel).toBe(2);
  });
});
