// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Set inside a TTS fallback recovery probe. Everything the probe runs inherits it: the streams
 * it creates and any streams those create later, at any depth of nested adapters. Listeners
 * never run inside it (see `emitOutsideProbe`), so a request a caller starts from an event is a
 * real request wherever the event came from.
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
 * Runs a TTS's event emission with its listeners outside the probe scope, recording whether the
 * event came from a probe for the listeners that need to know (see `isProbeEvent`). An event a
 * listener re-emits while handling a probe's event (a wrapper forwarding it) is a probe's too.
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
