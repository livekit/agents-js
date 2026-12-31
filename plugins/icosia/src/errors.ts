// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { APIError } from '@livekit/agents';

/** Reason an active {@link AvatarSession} fell back from avatar output. @public */
export type AvatarErrorReason = 'websocket_disconnected' | 'participant_disconnected';

/**
 * Structured error payload emitted when an active ICOSIA avatar fails and audio
 * falls back to the previous room output.
 * @public
 */
export interface AvatarError {
  type: 'avatar_error';
  timestamp: number;
  label: string;
  error: IcosiaError;
  recoverable: boolean;
  reason: AvatarErrorReason;
}

/** Options for constructing an {@link IcosiaError}. @public */
export interface IcosiaErrorOptions {
  body?: object | null;
  retryable?: boolean;
  cause?: unknown;
}

/** Base error for ICOSIA LiveKit plugin failures. @public */
export class IcosiaError extends APIError {
  constructor(message: string, options: IcosiaErrorOptions = {}) {
    super(redactSensitiveText(message), {
      body: options.body,
      retryable: options.retryable ?? false,
    });
    this.name = 'IcosiaError';
    if (options.cause !== undefined) {
      this.cause = options.cause;
    }
    Error.captureStackTrace(this, IcosiaError);
  }
}

/** Options for constructing an {@link IcosiaAPIError}. @public */
export interface IcosiaAPIErrorOptions {
  status: number;
  code: string;
  message: string;
  requestId?: string;
  errorType?: string | null;
  retryable?: boolean;
  body?: object | null;
  cause?: unknown;
}

/** Raised when an ICOSIA REST API request fails. @public */
export class IcosiaAPIError extends IcosiaError {
  readonly status: number;
  readonly code: string;
  readonly requestId: string;
  readonly errorType: string | null;

  constructor(options: IcosiaAPIErrorOptions) {
    super(options.message, {
      body: options.body,
      retryable:
        options.retryable ??
        (options.status === 429 || options.status === 502 || options.status === 503),
      cause: options.cause,
    });
    this.name = 'IcosiaAPIError';
    this.status = options.status;
    this.code = options.code;
    this.requestId = options.requestId ?? '';
    this.errorType = options.errorType ?? null;
    Error.captureStackTrace(this, IcosiaAPIError);
  }
}

/** Options for constructing an {@link IcosiaCommandError}. @public */
export interface IcosiaCommandErrorOptions {
  commandId: string;
  code: string;
  message: string;
  cause?: unknown;
}

/** Raised when an ICOSIA realtime control command is rejected or errors. @public */
export class IcosiaCommandError extends IcosiaError {
  readonly commandId: string;
  readonly code: string;

  constructor(options: IcosiaCommandErrorOptions) {
    const formatted = options.code ? `[${options.code}] ${options.message}` : options.message;
    super(formatted, {
      retryable: options.code === 'busy',
      cause: options.cause,
    });
    this.name = 'IcosiaCommandError';
    this.commandId = options.commandId;
    this.code = options.code;
    Error.captureStackTrace(this, IcosiaCommandError);
  }
}

/**
 * Redacts Bearer tokens and API key-like tokens from diagnostic strings so
 * credentials are never leaked in error messages or logs.
 * @internal
 */
export function redactSensitiveText(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(ik|ico|sk)_(live|test)_[A-Za-z0-9._-]{6,}/g, '$1_$2_[REDACTED]');
}
