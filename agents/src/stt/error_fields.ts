// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { APIStatusError } from '../_exceptions.js';

/** Log fields for a provider error, without its message: that can quote the caller's speech. */
export function errorFields(error: unknown): { errorType: string; statusCode?: number } {
  return {
    errorType: error instanceof Error ? error.constructor.name : typeof error,
    ...(error instanceof APIStatusError && { statusCode: error.statusCode }),
  };
}
