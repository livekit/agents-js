// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  type APIConnectOptions,
  APIConnectionError,
  APIStatusError,
  APITimeoutError,
  DEFAULT_API_CONNECT_OPTIONS,
  intervalForRetry,
} from '@livekit/agents';
import { log } from './log.js';
import {
  type LiveKitRoom,
  type SessionDetails,
  type SessionInputProvider,
  type SessionRequest,
  parseSessionDetails,
} from './models.js';

/** Default FaceMode session API URL. @public */
export const DEFAULT_API_URL = 'https://api.facemode.io/api';

const USER_AGENT = `@livekit/agents-plugin-facemode/${__PACKAGE_VERSION__}`;

/** Base error for FaceMode-specific failures. @public */
export class FaceModeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FaceModeError';
  }
}

/** Error raised when a FaceMode API response is incomplete. @public */
export class FaceModeApiError extends FaceModeError {
  constructor(message: string) {
    super(message);
    this.name = 'FaceModeApiError';
  }
}

/** Error raised when the FaceMode ingestion protocol fails. @public */
export class FaceModeProtocolError extends FaceModeError {
  constructor(message: string) {
    super(message);
    this.name = 'FaceModeProtocolError';
  }
}

/** Options for {@link FaceModeAPI}. @public */
export interface FaceModeAPIOptions {
  /** FaceMode API key. Falls back to the `FACEMODE_API_KEY` env var. */
  apiKey?: string | null;
  /** Override the FaceMode API base URL. */
  apiUrl?: string | null;
  /** API retry/timeout options. */
  connOptions?: APIConnectOptions;
}

/** Options for creating a FaceMode session. @public */
export interface StartSessionOptions {
  /** FaceMode avatar ID to render. */
  avatarId: string;
  /** LiveKit room credentials for the avatar worker. */
  room: LiveKitRoom;
  /** Exact LiveKit room name. */
  roomName: string;
  /** Optional speech input provider pinned to the session. */
  inputProvider?: SessionInputProvider;
}

/**
 * Async client for the FaceMode session API.
 *
 * @public
 */
export class FaceModeAPI {
  private apiKey: string;
  private apiUrl: string;
  private connOptions: APIConnectOptions;

  #logger = log();

  constructor(options: FaceModeAPIOptions = {}) {
    const apiKey = options.apiKey ?? process.env.FACEMODE_API_KEY ?? '';
    if (!apiKey) {
      throw new FaceModeApiError(
        'apiKey must be set by passing it to FaceModeAPI or setting the FACEMODE_API_KEY environment variable',
      );
    }

    this.apiKey = apiKey;
    this.apiUrl = trimTrailingSlashes(
      options.apiUrl ?? process.env.FACEMODE_API_URL ?? DEFAULT_API_URL,
    );
    this.connOptions = options.connOptions ?? DEFAULT_API_CONNECT_OPTIONS;
  }

  async startSession(options: StartSessionOptions, signal?: AbortSignal): Promise<SessionDetails> {
    const request: SessionRequest = {
      avatarId: options.avatarId,
      room: options.room,
      livekit_room_id: options.roomName,
      ...(options.inputProvider ? { inputProvider: options.inputProvider } : {}),
    };
    // Session creation is not idempotent. A lost or ambiguous response must not
    // be replayed automatically because that can create a second billable worker.
    const payload = await this.json('POST', '/sessions', request, signal, 0);
    return parseSession(payload, 'session creation');
  }

  async getSession(
    sessionId: string,
    fallback?: Pick<SessionDetails, 'room' | 'roomName' | 'sessionId'>,
    signal?: AbortSignal,
  ): Promise<SessionDetails> {
    const payload = await this.json(
      'GET',
      `/sessions/${encodeURIComponent(sessionId)}`,
      undefined,
      signal,
    );
    return parseSession(payload, 'ingestion status', fallback);
  }

  async reconnectSession(
    sessionId: string,
    room: LiveKitRoom,
    fallback?: Pick<SessionDetails, 'room' | 'roomName' | 'sessionId'>,
  ): Promise<SessionDetails> {
    const payload = await this.json(
      'POST',
      `/sessions/${encodeURIComponent(sessionId)}/reconnect`,
      { room },
    );
    return parseSession(payload, 'session reconnect', fallback);
  }

  async deleteSession(sessionId: string): Promise<Record<string, unknown>> {
    return await this.json('DELETE', `/sessions/${encodeURIComponent(sessionId)}`);
  }

  private async json(
    method: string,
    path: string,
    body?: object,
    signal?: AbortSignal,
    maxRetry = this.connOptions.maxRetry,
  ): Promise<Record<string, unknown>> {
    const url = `${this.apiUrl}${path}`;
    let lastError: unknown;

    for (let attempt = 0; attempt <= maxRetry; attempt += 1) {
      const requestSignal = createRequestSignal(this.connOptions.timeoutMs, signal);
      try {
        const response = await fetch(url, {
          method,
          headers: {
            accept: 'application/json',
            authorization: `Bearer ${this.apiKey}`,
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
            'user-agent': USER_AGENT,
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: requestSignal.signal,
        });
        const payload = await readPayload(response);
        if (response.ok) {
          if (!isRecord(payload)) {
            throw new APIStatusError({
              message: 'FaceMode API returned a non-object JSON response',
              options: {
                statusCode: response.status,
                body: { payload },
                retryable: false,
              },
            });
          }
          return payload;
        }

        throw new APIStatusError({
          message: 'FaceMode API returned an error',
          options: {
            statusCode: response.status,
            body: isRecord(payload) ? payload : { payload },
          },
        });
      } catch (error) {
        if (signal?.aborted) throw error;
        if (error instanceof APIStatusError && !error.retryable) {
          throw error;
        }
        lastError = normalizeConnectionError(error);
      } finally {
        requestSignal.cleanup();
      }

      if (attempt < maxRetry) {
        this.#logger.warn(
          { attempt: attempt + 1, method, path },
          'facemode api request failed, retrying',
        );
        await sleep(intervalForRetry(this.connOptions, attempt));
        if (signal?.aborted) throw lastError;
      }
    }

    throw new APIConnectionError({
      message: 'Failed to call FaceMode API after all retries.',
      options: { body: errorBody(lastError) },
    });
  }
}

function parseSession(
  payload: Record<string, unknown>,
  operation: string,
  fallback?: Pick<SessionDetails, 'room' | 'roomName' | 'sessionId'>,
): SessionDetails {
  try {
    return parseSessionDetails(payload, fallback);
  } catch {
    throw new FaceModeApiError(`FaceMode ${operation} response was incomplete`);
  }
}

async function readPayload(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return { raw: text };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function createRequestSignal(
  timeoutMs: number,
  parentSignal?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timeout = setTimeout(() => {
    const error = new Error('FaceMode API request timed out');
    error.name = 'TimeoutError';
    controller.abort(error);
  }, timeoutMs);
  const onParentAbort = (): void => controller.abort();
  if (parentSignal?.aborted) onParentAbort();
  else parentSignal?.addEventListener('abort', onParentAbort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timeout);
      parentSignal?.removeEventListener('abort', onParentAbort);
    },
  };
}

function normalizeConnectionError(error: unknown): unknown {
  if (error instanceof APIStatusError || error instanceof APIConnectionError) {
    return error;
  }
  if (
    (error instanceof DOMException && error.name === 'TimeoutError') ||
    (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name))
  ) {
    return new APITimeoutError({ message: 'FaceMode API request timed out.' });
  }
  return new APIConnectionError({
    message: 'FaceMode API request failed.',
    options: { body: errorBody(error) },
  });
}

function errorBody(error: unknown): Record<string, unknown> | null {
  if (isRecord(error)) return error;
  if (error instanceof Error) return { name: error.name, message: error.message };
  return null;
}

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return value.slice(0, end);
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
