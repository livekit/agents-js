// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0

const MULAW_BIAS = 132;
const MULAW_CLIP = 32635;

/** Encode 16-bit PCM samples as G.711 mu-law, one byte per sample. */
export function encodeMuLaw(samples: Int16Array): Buffer {
  const encoded = Buffer.alloc(samples.length);
  samples.forEach((sample, i) => {
    const sign = sample < 0 ? 0x80 : 0;
    const magnitude = Math.min(Math.abs(sample) - (sample < 0 ? 1 : 0), MULAW_CLIP) + MULAW_BIAS;
    const exponent = 24 - Math.clz32(magnitude);
    const mantissa = (magnitude >> (exponent + 3)) & 0x0f;
    encoded[i] = ~(sign | (exponent << 4) | mantissa);
  });
  return encoded;
}

/** Decode G.711 mu-law to little-endian 16-bit PCM. */
export function decodeMuLaw(data: Uint8Array): Buffer {
  const pcm = Buffer.alloc(data.length * 2);
  data.forEach((value, i) => {
    const code = ~value & 0xff;
    const magnitude = (((code & 0x0f) << 3) + MULAW_BIAS) << ((code >> 4) & 0x07);
    const sample = magnitude - MULAW_BIAS;
    pcm.writeInt16LE(code & 0x80 ? -sample : sample, i * 2);
  });
  return pcm;
}
