// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Set inside a TTS fallback recovery probe. The probe's streams inherit it, so an event a child
 * emits from one of them (its metrics, a fallback notice) can be told apart from one a user
 * request caused, even while the same instance serves a request. A child's listeners run inside
 * it too, so every request a caller makes starts outside it (see `startRequest`): one a listener
 * starts from a probe's event is a real request.
 * @internal
 */
export const inRecoveryProbe = new AsyncLocalStorage<true>();

/**
 * Above 0 only while an adapter itself calls the TTS it wraps (`stream()` or `synthesize()`): for
 * a probe, or for a request it is serving.
 */
let ownCallDepth = 0;

/**
 * An adapter's own call to a TTS it wraps, which stays in whatever scope it runs in: a probe's
 * call, or one a request makes from inside a probe of an outer adapter, at any depth.
 * @internal
 */
export function ownCall<T>(call: () => T): T {
  ownCallDepth++;
  try {
    return call();
  } finally {
    ownCallDepth--;
  }
}

/**
 * Whether a stream created now belongs to a recovery probe: it is created inside a probe, by an
 * adapter's own call (the probe's, or a nested adapter's or StreamAdapter's on its behalf). A
 * request a caller makes directly on a provider, even from a listener running inside a probe,
 * is not.
 * @internal
 */
export function isProbeCall(): boolean {
  return ownCallDepth > 0 && inRecoveryProbe.getStore() === true;
}

/**
 * Starts an adapter request outside the probe scope, unless an adapter's own call makes it: an
 * outer adapter calling this one as its instance, whose probe, if any, this request is part of.
 * @internal
 */
export function startRequest<T>(create: () => T): T {
  return ownCallDepth > 0 ? create() : inRecoveryProbe.exit(create);
}
