// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { once } from 'node:events';
import { createServer } from 'node:http';
import { expect, it } from 'vitest';
import { TTS } from './tts.js';

it('synthesizes Aura speech through the configured HTTP host, port, and path', async () => {
  const requests: { method: string | undefined; url: string | undefined; body: string }[] = [];
  const server = createServer((req, res) => {
    req.setEncoding('utf8');
    let body = '';
    req.on('data', (chunk: string) => {
      body += chunk;
    });
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, body });
      res.writeHead(200, { 'Content-Type': 'audio/linear16' });
      res.end(Buffer.alloc(960, 1));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP server');
    const provider = new TTS({
      apiKey: 'test-key',
      baseUrl: `http://127.0.0.1:${address.port}/proxy/`,
    });
    const errors: Error[] = [];
    provider.on('error', ({ error }) => errors.push(error));

    const stream = provider.synthesize('Hello.', {
      maxRetry: 0,
      retryIntervalMs: 0,
      timeoutMs: 500,
    });
    try {
      const samples = [];
      for await (const audio of stream) {
        samples.push(...audio.frame.data);
      }

      expect(errors).toEqual([]);
      expect(samples).toEqual(new Array(480).fill(257));
      expect(requests).toHaveLength(1);
      expect(requests[0]?.method).toBe('POST');
      expect(requests[0]?.body).toBe('{"text":"Hello."}');
      const requestUrl = new URL(requests[0]!.url!, 'http://localhost');
      expect(requestUrl.pathname).toBe('/proxy/v1/speak');
      expect(requestUrl.searchParams.get('model')).toBe('aura-2-andromeda-en');
      expect(requestUrl.searchParams.get('sample_rate')).toBe('24000');
    } finally {
      stream.close();
    }
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});
