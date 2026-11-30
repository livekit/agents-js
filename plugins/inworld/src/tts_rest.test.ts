// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { APIStatusError, initializeLogger } from '@livekit/agents';
import { once } from 'node:events';
import { type Server, createServer } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TTS } from './tts.js';

const SAMPLE_RATE = 24_000;
const pcm = Buffer.alloc(2 * (SAMPLE_RATE / 10), 7);
const partialPcm = Buffer.alloc(pcm.length / 2, 11);
const audioRow = (audio: Buffer) =>
  JSON.stringify({ result: { audioContent: audio.toString('base64') } });
const unavailableRow = JSON.stringify({ error: { code: 14, message: 'Service unavailable' } });

let server: Server;
let requests: number;

async function startSynthesis(...responses: string[]) {
  server = createServer((request, response) => {
    request.resume();
    response.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    response.end(responses[Math.min(requests++, responses.length - 1)]);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('expected TCP address');

  const provider = new TTS({ apiKey: 'test', baseURL: `http://127.0.0.1:${address.port}` });
  const error = vi.fn();
  provider.on('error', error);
  const stream = provider.synthesize('Hello there.', {
    maxRetry: 1,
    retryIntervalMs: 1,
    timeoutMs: 1000,
  });
  const frames = [];
  for await (const event of stream) frames.push(event.frame);
  return { error, stream, frames };
}

beforeEach(() => {
  initializeLogger({ pretty: false, level: 'silent' });
  requests = 0;
});

afterEach(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
});

describe('Inworld REST TTS stream', () => {
  it('reports a permanent provider error without retrying the HTTP request', async () => {
    const { error, stream, frames } = await startSynthesis(
      JSON.stringify({ error: { code: 3, message: 'Invalid request' } }) + '\n',
    );

    expect(frames).toEqual([]);
    expect(stream.error).toBeInstanceOf(APIStatusError);
    expect(stream.error).toMatchObject({ statusCode: 3, retryable: false });
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ error: stream.error }));
    expect(requests).toBe(1);
  });

  it('preserves partial audio and reports an unterminated error row without replaying speech', async () => {
    const { stream, frames } = await startSynthesis(
      `${audioRow(Buffer.concat([pcm, partialPcm]))}\n${unavailableRow}`,
      audioRow(pcm),
    );

    expect(frames).toHaveLength(2);
    expect(Buffer.from(frames[0]!.data.buffer)).toEqual(pcm);
    expect(Buffer.from(frames[1]!.data.buffer)).toEqual(partialPcm);
    expect(stream.error).toMatchObject({ statusCode: 14, retryable: false });
    expect(requests).toBe(1);
  });

  it('retries a transient error before audio and reads a final audio row without a newline', async () => {
    const { error, stream, frames } = await startSynthesis(
      `${audioRow(partialPcm)}\n${unavailableRow}\n`,
      audioRow(pcm),
    );

    expect(requests).toBe(2);
    expect(frames).toHaveLength(1);
    expect(Buffer.from(frames[0]!.data.buffer)).toEqual(pcm);
    expect(stream.error).toBeUndefined();
    expect(error).not.toHaveBeenCalled();
  });
});
