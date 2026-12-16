// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Set inside a TTS fallback recovery probe and inherited by everything it runs. Listeners run
 * outside it (see `emitOutsideProbe`), so a request started from an event is a real one.
 * @internal
 */
export const inRecoveryProbe = new AsyncLocalStorage<true>();

/** Whether the code runs inside a recovery probe. @internal */
export function inProbe(): boolean {
  return inRecoveryProbe.getStore() === true;
}

/** True while listeners run for an event raised inside a recovery probe. */
let probeEvent = false;

/**
 * Runs an emit with listeners outside the probe scope, recording for `isProbeEvent` whether the
 * event (or the one a wrapper is re-emitting) came from a probe.
 * @internal
 */
export function emitOutsideProbe<T>(emit: () => T): T {
  const previous = probeEvent;
  probeEvent = previous || inProbe();
  try {
    return inRecoveryProbe.exit(emit);
  } finally {
    probeEvent = previous;
  }
}

/** Whether the event being emitted now came from a recovery probe. @internal */
export function isProbeEvent(): boolean {
  return probeEvent;
}
