// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { initializeLogger } from '@livekit/agents';
import { APIUserAbortError, OpenAI } from 'openai';
import { beforeAll, describe, expect, it } from 'vitest';
import { type ChunkedStream, TTS } from './tts.js';

beforeAll(() => {
  initializeLogger({ pretty: false, level: 'silent' });
});

async function collectAudio(stream: ChunkedStream) {
  const audio = [];
  for await (const chunk of stream) {
    audio.push(chunk);
  }
  return audio;
}

type CapturedTTSError = {
  type: string;
  label: string;
  recoverable: boolean;
  error: Error;
};

describe('OpenAI TTS abort handling (#3336)', () => {
  it('ends quietly without emitting tts_error when speech creation rejects with APIUserAbortError', async () => {
    const client = {
      audio: {
        speech: {
          create: async () => {
            throw new APIUserAbortError({});
          },
        },
      },
    } as unknown as OpenAI;

    const ttsInstance = new TTS({ client, model: 'tts-1', voice: 'alloy' });
    const errors: CapturedTTSError[] = [];
    ttsInstance.on('error', (err) => errors.push(err));

    const stream = ttsInstance.synthesize('Hello.');
    const audio = await collectAudio(stream);

    expect(audio).toHaveLength(0);
    expect(errors).toHaveLength(0);
    expect(stream.error).toBeUndefined();
    await ttsInstance.close();
  });

  it('ends quietly when caller AbortSignal aborts an OpenAI SDK request before response headers', async () => {
    const abortController = new AbortController();
    const client = new OpenAI({
      apiKey: 'test-key',
      maxRetries: 0,
      fetch: (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          const onAbort = () =>
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          if (signal?.aborted) {
            onAbort();
            return;
          }
          signal?.addEventListener('abort', onAbort, { once: true });
        }),
    });

    const ttsInstance = new TTS({ client, model: 'tts-1', voice: 'alloy' });
    const errors: CapturedTTSError[] = [];
    ttsInstance.on('error', (err) => errors.push(err));

    const stream = ttsInstance.synthesize('Hello.', undefined, abortController.signal);
    abortController.abort();
    const audio = await collectAudio(stream);

    expect(audio).toHaveLength(0);
    expect(errors).toHaveLength(0);
    expect(stream.error).toBeUndefined();
    await ttsInstance.close();
  });

  it('still emits a non-recoverable tts_error for non-abort errors', async () => {
    const client = {
      audio: {
        speech: {
          create: async () => {
            throw new Error('boom');
          },
        },
      },
    } as unknown as OpenAI;

    const ttsInstance = new TTS({ client, model: 'tts-1', voice: 'alloy' });
    const errors: CapturedTTSError[] = [];
    ttsInstance.on('error', (err) => errors.push(err));

    const stream = ttsInstance.synthesize('Hello.');
    const audio = await collectAudio(stream);

    expect(audio).toHaveLength(0);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      type: 'tts_error',
      label: 'openai.TTS',
      recoverable: false,
    });
    expect(errors[0]?.error.message).toBe('boom');
    expect(stream.error?.message).toBe('boom');
    await ttsInstance.close();
  });
});
