// SPDX-FileCopyrightText: 2025 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
// FIXME(@livekit/agents): Consider migrating error signaling away from Error subclasses
// toward an AbortSignal-based pattern for cancellation/error propagation. Error subclasses
// work well for synchronous throw/catch, but AbortSignal integrates better with async
// streams, fetch, and the broader Web API ecosystem.

/**
 * Raised when the model behaves in a way the run cannot recover from.
 */
export class UnexpectedModelBehavior extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'UnexpectedModelBehavior';
    Error.captureStackTrace(this, UnexpectedModelBehavior);
  }
}

/**
 * Raised when accepting a job but not receiving an assignment within the specified timeout.
 * The server may have chosen another worker to handle this job.
 */
export class AssignmentTimeoutError extends Error {
  constructor(message = 'Assignment timeout occurred') {
    super(message);
    this.name = 'AssignmentTimeoutError';
    Error.captureStackTrace(this, AssignmentTimeoutError);
  }
}

/**
 * Interface for API error options
 */
interface APIErrorOptions {
  body?: object | string | number | boolean | null;
  retryable?: boolean;
}

const API_ERROR_SYMBOL = Symbol('APIError');

/**
 * Raised when an API request failed.
 * This is used on our TTS/STT/LLM plugins.
 */
export class APIError extends Error {
  readonly body: object | string | number | boolean | null;
  readonly retryable: boolean;

  constructor(message: string, { body = null, retryable = true }: APIErrorOptions = {}) {
    super(message);
    this.name = 'APIError';

    this.body = body;
    this.retryable = retryable;
    Error.captureStackTrace(this, APIError);
    Object.defineProperty(this, API_ERROR_SYMBOL, {
      value: true,
      writable: false,
      enumerable: false,
      configurable: false,
    });
  }

  toString(): string {
    return `${this.message} (body=${JSON.stringify(this.body)}, retryable=${this.retryable})`;
  }
}

/**
 * Interface for API status error options
 */
interface APIStatusErrorOptions extends APIErrorOptions {
  statusCode?: number;
  requestId?: string | null;
  /** HTTP Retry-After header value, if present. */
  retryAfter?: string | null;
  /** Provider delay in milliseconds. Takes precedence over the HTTP header. */
  retryAfterMs?: number;
}

/**
 * Raised when an API response has a status code of 4xx or 5xx.
 */
export class APIStatusError extends APIError {
  readonly statusCode: number;
  readonly requestId: string | null;
  /** Provider-requested delay before retrying, in milliseconds. */
  readonly retryAfterMs?: number;

  constructor({
    message = 'API error.',
    options = {},
  }: {
    message?: string;
    options?: APIStatusErrorOptions;
  }) {
    const statusCode = options.statusCode ?? -1;
    let isRetryable = options.retryable ?? true;
    // 408/429/499 are transient even though they are 4xx. Other 4xx client errors
    // are not retryable, even if a caller asks to retry them.
    if (statusCode >= 400 && statusCode < 500 && ![408, 429, 499].includes(statusCode)) {
      isRetryable = false;
    }

    super(message, { body: options.body, retryable: isRetryable });
    this.name = 'APIStatusError';

    this.statusCode = statusCode;
    this.requestId = options.requestId ?? null;
    const retryAfterMs = options.retryAfterMs;
    this.retryAfterMs =
      typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs >= 0
        ? retryAfterMs
        : parseRetryAfterMs(options.retryAfter);
    Error.captureStackTrace(this, APIStatusError);
  }

  toString(): string {
    return (
      `${this.message} ` +
      `(statusCode=${this.statusCode}, ` +
      `requestId=${this.requestId}, ` +
      `body=${JSON.stringify(this.body)}, ` +
      `retryable=${this.retryable})`
    );
  }
}

/** @internal The largest provider delay honored by an automatic retry. */
export const _MAX_RETRY_AFTER_MS = 60_000;

function parseRetryAfterMs(header: string | null | undefined): number | undefined {
  const value = header?.trim();
  if (!value) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(value)) {
    return Math.ceil(Number(value) * 1000);
  }
  if (!/^[a-z]{3}/i.test(value)) return undefined;
  // Legacy asctime HTTP dates imply UTC even though they omit the timezone.
  const isAsctime = /^[a-z]{3} [a-z]{3} {1,2}\d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/i.test(value);
  const date = Date.parse(isAsctime ? `${value} GMT` : value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

/**
 * Raised when an API request failed due to a connection error.
 */
export class APIConnectionError extends APIError {
  constructor({
    message = 'Connection error.',
    options = {},
  }: {
    message?: string;
    options?: APIErrorOptions;
  }) {
    super(message, { body: null, retryable: options.retryable ?? true });
    this.name = 'APIConnectionError';
    Error.captureStackTrace(this, APIConnectionError);
  }
}

/**
 * Raised when an API request timed out.
 */
export class APITimeoutError extends APIConnectionError {
  constructor({
    message = 'Request timed out.',
    options = {},
  }: {
    message?: string;
    options?: APIErrorOptions;
  }) {
    const retryable = options?.retryable ?? true;

    super({ message, options: { retryable } });
    this.name = 'APITimeoutError';
    Error.captureStackTrace(this, APITimeoutError);
  }
}

export function isAPIError(error: unknown): error is APIError {
  return error !== null && typeof error === 'object' && API_ERROR_SYMBOL in error;
}
