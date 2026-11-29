// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { RateLimiter } from './rate_limiter.js';

describe('RateLimiter', () => {
  it('expires an event exactly one minute old', () => {
    const limiter = new RateLimiter(1);
    expect(limiter.allow(100_000)).toBe(true);
    expect(limiter.allow(160_000)).toBe(true);
  });

  it('still blocks before the event reaches one minute old', () => {
    const limiter = new RateLimiter(1);
    expect(limiter.allow(100_000)).toBe(true);
    expect(limiter.allow(159_999)).toBe(false);
  });
});
