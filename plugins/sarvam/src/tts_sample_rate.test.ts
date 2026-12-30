// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { tts } from '@livekit/agents';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { expect, it } from 'vitest';
import { TTS } from './tts.js';

it('resamples audio after the Sarvam provider changes its sample rate', async () => {
  const sampleRates: string[] = [];
  const server = createServer((req, res) => {
    req.setEncoding('utf8');
    let body = '';
    req.on('data', (chunk: string) => {
      body += chunk;
    });
    req.on('end', () => {
      const options = JSON.parse(body) as { speech_sample_rate: string };
      sampleRates.push(options.speech_sample_rate);
      const pcm = Buffer.alloc((Number(options.speech_sample_rate) / 10) * 2);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ audios: [pcm.toString('base64')] }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  try {
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('Expected a TCP server');
    const provider = new TTS({
      apiKey: 'test-key',
      baseURL: `http://127.0.0.1:${address.port}`,
      sampleRate: 24000,
      streaming: false,
    });
    const adapter = new tts.FallbackAdapter({ ttsInstances: [provider] });
    try {
      provider.updateOptions({ sampleRate: 16000 });
      const audio = await adapter.synthesize('hello').collect();

      expect(sampleRates).toEqual(['16000']);
      expect(audio.sampleRate).toBe(24000);
      expect(audio.samplesPerChannel).toBe(2400);
      expect(provider.sampleRate).toBe(16000);
    } finally {
      await adapter.close();
    }
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});
