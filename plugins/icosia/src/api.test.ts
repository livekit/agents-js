// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IcosiaAPIClient } from './api.js';
import { IcosiaAPIError, IcosiaError, redactSensitiveText } from './errors.js';

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

describe('IcosiaAPIClient', () => {
  const originalKey = process.env.ICOSIA_API_KEY;
  const originalBaseUrl = process.env.ICOSIA_BASE_URL;

  afterEach(() => {
    if (originalKey === undefined) delete process.env.ICOSIA_API_KEY;
    else process.env.ICOSIA_API_KEY = originalKey;
    if (originalBaseUrl === undefined) delete process.env.ICOSIA_BASE_URL;
    else process.env.ICOSIA_BASE_URL = originalBaseUrl;
  });

  it('throws when ICOSIA_API_KEY is missing', () => {
    delete process.env.ICOSIA_API_KEY;
    expect(() => new IcosiaAPIClient()).toThrow(IcosiaError);
  });

  it('does not expose apiKey via JSON.stringify or Object.keys', () => {
    const secret = 'ico_live_super_secret_key_123456';
    const client = new IcosiaAPIClient({ apiKey: secret });
    expect(JSON.stringify(client)).not.toContain(secret);
    expect(Object.keys(client)).not.toContain('apiKey');
  });

  it('builds WebSocket URLs correctly for https and http bases', () => {
    const httpsClient = new IcosiaAPIClient({
      apiKey: 'ico_test_key_123456',
      baseUrl: 'https://api.icosia.ai/',
    });
    expect(httpsClient.wsUrlForSession('ses_123')).toBe(
      'wss://api.icosia.ai/v1/sessions/ses_123/control',
    );

    const httpClient = new IcosiaAPIClient({
      apiKey: 'ico_test_key_123456',
      baseUrl: 'http://127.0.0.1:8080',
    });
    expect(httpClient.wsUrlForSession('ses/abc')).toBe(
      'ws://127.0.0.1:8080/v1/sessions/ses%2Fabc/control',
    );
  });

  it('sends Authorization and Idempotency-Key on createSession and DELETE on endSession', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.endsWith('/v1/sessions') && init?.method === 'POST') {
        return jsonResponse({ id: 'ses_001', state: 'ready', quality: '720p' });
      }
      if (url.endsWith('/v1/sessions/ses_001') && init?.method === 'DELETE') {
        return jsonResponse({ id: 'ses_001', state: 'ended' });
      }
      return jsonResponse({}, 404);
    };

    const client = new IcosiaAPIClient({
      apiKey: 'ico_test_12345678',
      baseUrl: 'https://api.icosia.ai',
      fetch: mockFetch,
    });

    const session = await client.createSession({
      quality: '1080p',
      waitS: 2,
      idleTimeoutS: 120,
      maxDurationS: 600,
    });
    expect(session.id).toBe('ses_001');
    expect(session.state).toBe('ready');

    const createHeaders = calls[0]!.init?.headers as Record<string, string>;
    expect(createHeaders.Authorization).toBe('Bearer ico_test_12345678');
    expect(createHeaders['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/i);
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({
      quality: '1080p',
      wait_s: 2,
      idle_timeout_s: 120,
      max_duration_s: 600,
    });

    await client.endSession('ses_001');
    expect(calls[1]!.init?.method).toBe('DELETE');
  });

  it('retries on 429 and 503 responses and succeeds', async () => {
    let attempts = 0;
    const mockFetch: typeof fetch = async () => {
      attempts++;
      if (attempts === 1) {
        return jsonResponse({ error: { code: 'rate_limit', message: 'slow down' } }, 429, {
          'Retry-After': '0.01',
        });
      }
      return jsonResponse({ avatars: [{ id: 'av_1', status: 'ready' }] });
    };

    const client = new IcosiaAPIClient({
      apiKey: 'ico_test_12345678',
      maxRetries: 2,
      fetch: mockFetch,
    });

    const avatars = await client.listAvatars();
    expect(attempts).toBe(2);
    expect(avatars).toHaveLength(1);
    expect(avatars[0]?.id).toBe('av_1');
  });

  it('throws IcosiaAPIError with structured metadata on 4xx errors', async () => {
    const mockFetch: typeof fetch = async () =>
      jsonResponse(
        {
          error: {
            code: 'unauthorized',
            type: 'auth_error',
            message: 'Invalid token',
            request_id: 'req_abc',
          },
        },
        401,
      );

    const client = new IcosiaAPIClient({
      apiKey: 'ico_test_secret_999999',
      fetch: mockFetch,
    });

    const err = await client.listAvatars().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IcosiaAPIError);
    expect(err).toMatchObject({
      name: 'IcosiaAPIError',
      status: 401,
      code: 'unauthorized',
      errorType: 'auth_error',
      requestId: 'req_abc',
      retryable: false,
    });
  });

  it('polls queued sessions until ready or timeout', async () => {
    let polls = 0;
    const mockFetch: typeof fetch = async () => {
      polls++;
      return jsonResponse({
        id: 'ses_q',
        state: polls < 2 ? 'queued' : 'ready',
        quality: '720p',
      });
    };

    const client = new IcosiaAPIClient({
      apiKey: 'ico_test_12345678',
      fetch: mockFetch,
    });

    const info = await client.waitForSessionSlot('ses_q', {
      timeoutMs: 2_000,
      pollIntervalMs: 10,
    });
    expect(polls).toBe(2);
    expect(info.state).toBe('ready');
  });

  it('enforces queue deadline across slow polls and rejects late ready responses with queue_timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const mockFetch: typeof fetch = (_input, init) =>
        new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => {
            resolve(jsonResponse({ id: 'ses_slow', state: 'ready', quality: '720p' }));
          }, 200);
          init?.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(new DOMException('Aborted', 'AbortError'));
            },
            { once: true },
          );
        });

      const client = new IcosiaAPIClient({
        apiKey: 'ico_test_12345678',
        timeoutMs: 5_000,
        fetch: mockFetch,
      });

      const started = Date.now();
      const errPromise = client
        .waitForSessionSlot('ses_slow', { timeoutMs: 40, pollIntervalMs: 10 })
        .catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(50);
      const err = await errPromise;
      const elapsed = Date.now() - started;

      expect(err).toBeInstanceOf(IcosiaAPIError);
      expect(err).toMatchObject({ status: 504, code: 'queue_timeout' });
      expect(elapsed).toBeLessThan(180);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops starting new createSession retries once retrySignal is aborted', async () => {
    let attempts = 0;
    const retryAbort = new AbortController();
    const mockFetch: typeof fetch = async () => {
      attempts++;
      retryAbort.abort();
      return jsonResponse({ error: { code: 'unavailable', message: 'busy' } }, 503);
    };

    const client = new IcosiaAPIClient({
      apiKey: 'ico_test_12345678',
      maxRetries: 2,
      fetch: mockFetch,
    });

    await expect(
      client.createSession({ quality: '720p', retrySignal: retryAbort.signal }),
    ).rejects.toBeInstanceOf(IcosiaAPIError);
    expect(attempts).toBe(1);
  });

  it('surfaces the real HTTP error when retrySignal aborts during retry backoff sleep', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      let attempts = 0;
      const retryAbort = new AbortController();
      const mockFetch: typeof fetch = async () => {
        attempts++;
        setTimeout(() => retryAbort.abort(), 15);
        return jsonResponse({ error: { code: 'rate_limit', message: 'Too many requests' } }, 429, {
          'Retry-After': '5',
        });
      };

      const client = new IcosiaAPIClient({
        apiKey: 'ico_test_12345678',
        maxRetries: 2,
        fetch: mockFetch,
      });

      const started = Date.now();
      const errPromise = client
        .createSession({ quality: '720p', retrySignal: retryAbort.signal })
        .catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(20);
      const err = await errPromise;
      const elapsed = Date.now() - started;

      expect(attempts).toBe(1);
      expect(elapsed).toBeLessThan(500);
      expect(err).toBeInstanceOf(IcosiaAPIError);
      expect(err).toMatchObject({ status: 429, code: 'rate_limit' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('redacts Bearer tokens and API keys from error messages', async () => {
    const secret = 'ico_live_should_never_leak_987654';
    expect(redactSensitiveText(`Authorization: Bearer ${secret}`)).toBe(
      'Authorization: Bearer [REDACTED]',
    );
    expect(redactSensitiveText(`failed with key ${secret}`)).toBe(
      'failed with key ico_live_[REDACTED]',
    );

    const mockFetch = vi.fn().mockRejectedValue(new Error(`failed with Bearer ${secret}`));
    const client = new IcosiaAPIClient({
      apiKey: secret,
      fetch: mockFetch as unknown as typeof fetch,
    });

    try {
      await client.listAvatars();
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(IcosiaError);
      expect((err as Error).message).not.toContain(secret);
      expect((err as Error).message).toContain('[REDACTED]');
    }
  });
});
