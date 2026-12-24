// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { Logger } from 'pino';
import { IdleTimeoutError, waitUntilTimeout } from '../utils.js';

/**
 * Bound for native FFI cleanup before a job child calls `process.exit()`.
 *
 * Disposal is still attempted first so the normal path keeps the libc++abi
 * teardown guard (livekit/node-sdks#564). The timeout only covers a hang.
 */
export const NATIVE_DISPOSE_TIMEOUT = 10_000;

/**
 * Dispose native resources, then continue even if disposal hangs or fails.
 *
 * A late rejection after the timeout is swallowed so it cannot become an
 * unhandled promise rejection while the process is exiting.
 */
export async function disposeNativeResources(
  disposeNative: () => Promise<void>,
  logger: Logger,
  timeoutMs: number = NATIVE_DISPOSE_TIMEOUT,
): Promise<void> {
  const disposePromise = Promise.resolve().then(disposeNative);
  try {
    await waitUntilTimeout(disposePromise, timeoutMs);
    logger.debug('native resources disposed');
  } catch (error) {
    if (!(error instanceof IdleTimeoutError)) {
      logger.warn({ error }, 'failed to dispose native resources');
      return;
    }

    void disposePromise.catch((lateError) => {
      logger.debug({ error: lateError }, 'native resource disposal rejected after timeout');
    });
    logger.warn({ timeoutMs }, 'native resource disposal timed out; proceeding with process exit');
  }
}
