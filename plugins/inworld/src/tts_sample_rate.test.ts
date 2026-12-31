// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { initializeLogger, tts } from '@livekit/agents';
import { once } from 'node:events';
import { type Server, createServer } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TTS } from './tts.js';

let server: Server;
let baseURL: string;
let requestedRates: number[];

beforeEach(async () => {
  initializeLogger({ pretty: false, level: 'silent' });
  requestedRates = [];
  // Answers every request with one second of audio at the sample rate it asked for.
  server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => (body += chunk));
    req.on('end', () => {
      const { audioConfig } = JSON.parse(body) as { audioConfig: { sampleRateHertz: number } };
      requestedRates.push(audioConfig.sampleRateHertz);
      const audioContent = Buffer.alloc(audioConfig.sampleRateHertz * 2).toString('base64');
      res.end(JSON.stringify({ result: { audioContent } }) + '\n');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('expected TCP address');
  baseURL = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  server.close();
  await once(server, 'close');
});

describe('Inworld TTS sample rate', () => {
  it('reports the sample rate set through updateOptions', () => {
    const provider = new TTS({ apiKey: 'test', baseURL, sampleRate: 24000 });
    expect(provider.sampleRate).toBe(24000);

    provider.updateOptions({ sampleRate: 16000 });
    expect(provider.sampleRate).toBe(16000);

    provider.updateOptions({ voice: 'other' });
    expect(provider.sampleRate).toBe(16000);
  });

  it('keeps the audio duration when a fallback adapter resamples after an update', async () => {
    const primary = new TTS({ apiKey: 'test', baseURL, sampleRate: 24000 });
    const fallback = new TTS({ apiKey: 'test', baseURL, sampleRate: 48000 });
    primary.updateOptions({ sampleRate: 16000 });
    const adapter = new tts.FallbackAdapter({ ttsInstances: [primary, fallback] });

    let durationMs = 0;
    for await (const { frame } of adapter.synthesize('hello')) {
      expect(frame.sampleRate).toBe(48000);
      durationMs += (frame.samplesPerChannel / frame.sampleRate) * 1000;
    }

    expect(requestedRates).toEqual([16000]);
    // The resampler may hold back or pad a few milliseconds at the edges.
    expect(Math.abs(durationMs - 1000)).toBeLessThan(50);
  });
});
