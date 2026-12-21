// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { Logger } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NATIVE_DISPOSE_TIMEOUT, disposeNativeResources } from './native_dispose.js';

function createLogger(): Logger {
  return {
    debug: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
  } as unknown as Logger;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('disposeNativeResources', () => {
  it('returns after dispose completes and clears the timeout', async () => {
    vi.useFakeTimers();
    const logger = createLogger();
    const disposeNative = vi.fn(async () => {});

    await disposeNativeResources(disposeNative, logger);

    expect(disposeNative).toHaveBeenCalledOnce();
    expect(logger.debug).toHaveBeenCalledWith('native resources disposed');
    expect(logger.warn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(NATIVE_DISPOSE_TIMEOUT);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('times out a hanging dispose, warns, and continues', async () => {
    vi.useFakeTimers();
    const logger = createLogger();
    const disposeNative = vi.fn(() => new Promise<void>(() => {}));

    const completion = disposeNativeResources(disposeNative, logger);
    await vi.advanceTimersByTimeAsync(NATIVE_DISPOSE_TIMEOUT);
    await completion;

    expect(disposeNative).toHaveBeenCalledOnce();
    expect(logger.warn).toHaveBeenCalledWith(
      { timeoutMs: NATIVE_DISPOSE_TIMEOUT },
      'native resource disposal timed out; proceeding with process exit',
    );
    expect(logger.debug).not.toHaveBeenCalledWith('native resources disposed');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('handles a dispose rejection without throwing', async () => {
    const logger = createLogger();
    const error = new Error('native dispose failed');

    await expect(
      disposeNativeResources(async () => {
        throw error;
      }, logger),
    ).resolves.toBeUndefined();

    expect(logger.warn).toHaveBeenCalledWith({ error }, 'failed to dispose native resources');
    expect(logger.debug).not.toHaveBeenCalledWith('native resources disposed');
  });

  it('swallows a late dispose rejection after the timeout', async () => {
    vi.useFakeTimers();
    const logger = createLogger();
    const error = new Error('late native dispose failure');
    let rejectDispose!: (reason: Error) => void;
    const disposeNative = vi.fn(
      () =>
        new Promise<void>((_, reject) => {
          rejectDispose = reject;
        }),
    );
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const completion = disposeNativeResources(disposeNative, logger);
      await vi.advanceTimersByTimeAsync(NATIVE_DISPOSE_TIMEOUT);
      await completion;

      rejectDispose(error);
      await vi.waitFor(() =>
        expect(logger.debug).toHaveBeenCalledWith(
          { error },
          'native resource disposal rejected after timeout',
        ),
      );
      await Promise.resolve();
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
