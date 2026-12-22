// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from 'vitest';
import { APIStatusError } from './_exceptions.js';

describe('APIStatusError retryability defaults', () => {
  it('treats 408 as retryable by default', () => {
    const error = new APIStatusError({
      message: 'timeout',
      options: { statusCode: 408 },
    });
    expect(error.retryable).toBe(true);
  });

  it('treats 429 as retryable by default', () => {
    const error = new APIStatusError({
      message: 'rate limited',
      options: { statusCode: 429 },
    });
    expect(error.retryable).toBe(true);
  });

  it('keeps other 4xx responses non-retryable by default', () => {
    const error = new APIStatusError({
      message: 'not found',
      options: { statusCode: 404 },
    });
    expect(error.retryable).toBe(false);
  });

  it('respects explicit retryable override', () => {
    const forceRetryable = new APIStatusError({
      message: 'force retry',
      options: { statusCode: 500, retryable: true },
    });
    const forceNonRetryable = new APIStatusError({
      message: 'force no retry',
      options: { statusCode: 429, retryable: false },
    });

    expect(forceRetryable.retryable).toBe(true);
    expect(forceNonRetryable.retryable).toBe(false);
  });
});

describe('APIStatusError Retry-After', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([
    ['Thu Jan  1 00:00:02 2026', 2000],
    ['Thu, 01 Jan 2026 00:00:02 GMT', 2000],
    ['Thursday, 01-Jan-26 00:00:02 GMT', 2000],
    ['2', 2000],
    ['invalid', undefined],
  ])('reads %j independently of the local timezone', (retryAfter, expected) => {
    vi.stubEnv('TZ', 'America/Los_Angeles');
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 0, 1));
    const error = new APIStatusError({ options: { statusCode: 429, retryAfter } });
    expect(error.retryAfterMs).toBe(expected);
  });
});
