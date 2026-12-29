// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { initializeLogger, log } from '@livekit/agents';
import { inspect } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AnamAPI } from './api.js';
import { AnamException } from './types.js';

describe('Anam API request logging', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('sends the room token without logging it on success or retry', async () => {
    const roomToken = 'test-room-token';
    const apiKey = 'test-anam-key';
    initializeLogger({ pretty: false, level: 'debug' });
    const child = log().child<string>({});
    vi.spyOn(log(), 'child').mockReturnValue(child);
    const debug = vi.spyOn(child, 'debug').mockImplementation(() => {});
    const warn = vi.spyOn(child, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(child, 'error').mockImplementation(() => {});
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementationOnce(async () => new Response(roomToken, { status: 503 }))
      .mockImplementationOnce(async () => Response.json({ sessionId: 'session' }));
    vi.stubGlobal('fetch', fetch);

    const api = new AnamAPI(apiKey, 'https://anam.invalid', { maxRetry: 2, retryInterval: 0 });
    await expect(
      api.startSession({ personaConfig: { personaId: 'persona' }, livekitToken: roomToken }),
    ).resolves.toEqual({ sessionId: 'session' });

    expect(fetch).toHaveBeenCalledTimes(2);
    for (const [, request] of fetch.mock.calls) {
      expect(JSON.parse(String(request?.body)).environment.livekitToken).toBe(roomToken);
      expect(request?.headers).toMatchObject({ Authorization: `Bearer ${apiKey}` });
    }
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ statusCode: 503, attempt: 1, maxAttempts: 2 }),
      'Anam API request failed; retrying',
    );
    const logs = inspect([...debug.mock.calls, ...warn.mock.calls, ...error.mock.calls], {
      depth: null,
    });
    expect(logs).not.toContain(roomToken);
    expect(logs).not.toContain(apiKey);
  });

  it('reports the final status and preserves response details on the thrown error', async () => {
    initializeLogger({ pretty: false, level: 'info' });
    const child = log().child<string>({});
    vi.spyOn(log(), 'child').mockReturnValue(child);
    const error = vi.spyOn(child, 'error').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('invalid avatar', { status: 400 })),
    );
    const api = new AnamAPI('test-key', 'https://anam.invalid', { maxRetry: 1 });

    await expect(
      api.startSession({ personaConfig: { personaId: 'persona' } }),
    ).rejects.toMatchObject({
      constructor: AnamException,
      cause: { statusCode: 400, body: { error: 'invalid avatar' } },
    });
    expect(error).toHaveBeenCalledExactlyOnceWith(
      { statusCode: 400, attempt: 1, maxAttempts: 1, error: undefined },
      'Anam API request failed',
    );
  });
});
