// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { APIConnectionError } from '@livekit/agents';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FaceModeAPI, FaceModeApiError } from './api.js';

const room = {
  type: 'livekit' as const,
  url: 'wss://livekit.example.test',
  token: 'worker-token',
  name: 'test-room',
};

describe('FaceModeAPI', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('requires an API key', () => {
    vi.stubEnv('FACEMODE_API_KEY', '');

    expect(() => new FaceModeAPI()).toThrow(FaceModeApiError);
  });

  it('preserves the FaceMode session request wire format', async () => {
    vi.stubEnv('FACEMODE_API_KEY', 'facemode-key');
    vi.stubEnv('FACEMODE_API_URL', 'https://api.example.test/');
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            sessionId: 'session-1',
            room,
            ingestion: {
              ready: true,
              url: 'wss://ingestion.example.test',
              wsToken: 'ws-token',
            },
          }),
          { status: 200 },
        ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const api = new FaceModeAPI();
    const session = await api.startSession({
      avatarId: 'avatar-1',
      room,
      roomName: 'test-room',
      inputProvider: 'deepgram',
    });

    expect(session.roomName).toBe('test-room');

    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.example.test/sessions',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          accept: 'application/json',
          authorization: 'Bearer facemode-key',
          'content-type': 'application/json',
          'user-agent': '@livekit/agents-plugin-facemode/0.0.0-test',
        }),
        body: JSON.stringify({
          avatarId: 'avatar-1',
          room,
          livekit_room_id: 'test-room',
          inputProvider: 'deepgram',
        }),
      }),
    );
  });

  it('retries retryable API failures', async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('{"error":"busy"}', { status: 503 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            sessionId: 'session-1',
            room,
            ingestion: { ready: false },
          }),
          { status: 200 },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);
    const api = new FaceModeAPI({
      apiKey: 'facemode-key',
      connOptions: { maxRetry: 1, retryIntervalMs: 1, timeoutMs: 1000 },
    });

    const result = api.getSession('session-1', {
      sessionId: 'session-1',
      room,
      roomName: 'test-room',
    });
    await vi.runAllTimersAsync();

    await expect(result).resolves.toMatchObject({ sessionId: 'session-1' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('raises APIConnectionError after retry exhaustion', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('network unavailable'));
    vi.stubGlobal('fetch', fetchMock);
    const api = new FaceModeAPI({
      apiKey: 'facemode-key',
      connOptions: { maxRetry: 0, retryIntervalMs: 1, timeoutMs: 1000 },
    });

    await expect(api.getSession('session-1')).rejects.toBeInstanceOf(APIConnectionError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not retry session creation after an ambiguous failure', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"error":"busy"}', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    const api = new FaceModeAPI({
      apiKey: 'facemode-key',
      connOptions: { maxRetry: 3, retryIntervalMs: 1, timeoutMs: 1000 },
    });

    await expect(
      api.startSession({ avatarId: 'avatar-1', room, roomName: 'test-room' }),
    ).rejects.toBeInstanceOf(APIConnectionError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
