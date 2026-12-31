// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import { IcosiaAPIError, IcosiaError, redactSensitiveText } from './errors.js';
import {
  type AvatarInfo,
  DEFAULT_BASE_URL,
  type SessionInfo,
  type SessionQuality,
  parseSessionInfo,
} from './types.js';

/** Options for configuring {@link IcosiaAPIClient}. @public */
export interface IcosiaAPIClientOptions {
  /** ICOSIA API key. Falls back to `ICOSIA_API_KEY`. */
  apiKey?: string;
  /** Base URL for the ICOSIA REST API. Falls back to `ICOSIA_BASE_URL` or `https://api.icosia.ai`. */
  baseUrl?: string;
  /** Per-request HTTP timeout in milliseconds. Defaults to `30000`. */
  timeoutMs?: number;
  /** Maximum retry attempts for retryable HTTP responses (429, 502, 503). Defaults to `2`. */
  maxRetries?: number;
  /** Custom `fetch` implementation (for testing or custom transports). */
  fetch?: typeof globalThis.fetch;
}

/** Options for creating an ICOSIA session via {@link IcosiaAPIClient.createSession}. @public */
export interface CreateSessionOptions {
  quality?: SessionQuality;
  waitS?: number;
  idleTimeoutS?: number;
  maxDurationS?: number;
  /**
   * Optional signal that suppresses further retry attempts once aborted,
   * without aborting an already-in-flight HTTP attempt.
   */
  retrySignal?: AbortSignal;
}

/** Options for polling a queued session via {@link IcosiaAPIClient.waitForSessionSlot}. @public */
export interface WaitForSessionSlotOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
  signal?: AbortSignal;
}

/** Async HTTP client for the ICOSIA ICO-1 REST API. @public */
export class IcosiaAPIClient {
  #apiKey: string;
  readonly baseUrl: string;
  readonly timeoutMs: number;
  readonly maxRetries: number;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(options: IcosiaAPIClientOptions = {}) {
    const key = (options.apiKey ?? process.env.ICOSIA_API_KEY ?? '').trim();
    if (!key) {
      throw new IcosiaError(
        'Missing ICOSIA_API_KEY. Create a test or live key at ' +
          'https://console.icosia.ai/platform/keys and set ICOSIA_API_KEY.',
      );
    }
    this.#apiKey = key;
    this.baseUrl = (options.baseUrl ?? process.env.ICOSIA_BASE_URL ?? DEFAULT_BASE_URL)
      .trim()
      .replace(/\/+$/, '');
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.maxRetries = options.maxRetries ?? 2;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  /**
   * Returns HTTP authorization headers for authenticated REST and WebSocket requests.
   * @internal
   */
  _getAuthHeaders(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.#apiKey}`,
    };
  }

  /**
   * Builds the `wss://` (or `ws://`) control WebSocket URL for a given session ID.
   */
  wsUrlForSession(sessionId: string): string {
    let wsBase = this.baseUrl;
    if (wsBase.startsWith('https://')) {
      wsBase = `wss://${wsBase.slice('https://'.length)}`;
    } else if (wsBase.startsWith('http://')) {
      wsBase = `ws://${wsBase.slice('http://'.length)}`;
    }
    return `${wsBase}/v1/sessions/${encodeURIComponent(sessionId)}/control`;
  }

  /** Lists avatars available to this ICOSIA account (`GET /v1/avatars`). */
  async listAvatars(signal?: AbortSignal): Promise<AvatarInfo[]> {
    const res = await this.request('GET', '/v1/avatars', { signal });
    return Array.isArray(res.avatars) ? (res.avatars as AvatarInfo[]) : [];
  }

  /** Fetches metadata for a single avatar (`GET /v1/avatars/{id}`). */
  async getAvatar(avatarId: string, signal?: AbortSignal): Promise<AvatarInfo> {
    return (await this.request('GET', `/v1/avatars/${encodeURIComponent(avatarId)}`, {
      signal,
    })) as AvatarInfo;
  }

  /** Creates a new ICOSIA rendering session (`POST /v1/sessions`). */
  async createSession(
    options: CreateSessionOptions = {},
    signal?: AbortSignal,
  ): Promise<SessionInfo> {
    const body: Record<string, unknown> = {
      quality: options.quality ?? '720p',
      wait_s: options.waitS ?? 2,
    };
    if (options.idleTimeoutS !== undefined) {
      body.idle_timeout_s = options.idleTimeoutS;
    }
    if (options.maxDurationS !== undefined) {
      body.max_duration_s = options.maxDurationS;
    }
    const data = await this.request('POST', '/v1/sessions', {
      jsonBody: body,
      idempotent: true,
      signal,
      retrySignal: options.retrySignal,
    });
    return parseSessionInfo(data);
  }

  /** Fetches current state for a session (`GET /v1/sessions/{id}`). */
  async getSession(sessionId: string, signal?: AbortSignal): Promise<SessionInfo> {
    const data = await this.request('GET', `/v1/sessions/${encodeURIComponent(sessionId)}`, {
      signal,
    });
    return parseSessionInfo(data);
  }

  /** Polls `GET /v1/sessions/{id}` until the session leaves the `queued` state. */
  async waitForSessionSlot(
    sessionId: string,
    options: WaitForSessionSlotOptions = {},
  ): Promise<SessionInfo> {
    const timeoutMs = options.timeoutMs ?? 60_000;
    const pollIntervalMs = options.pollIntervalMs ?? 1_000;
    const deadline = Date.now() + timeoutMs;

    const makeTimeoutError = () =>
      new IcosiaAPIError({
        status: 504,
        code: 'queue_timeout',
        message: `Session ${sessionId} remained queued after ${(timeoutMs / 1000).toFixed(1)}s`,
      });

    const deadlineController = new AbortController();
    const deadlineTimer = setTimeout(() => deadlineController.abort(), Math.max(0, timeoutMs));
    deadlineTimer.unref?.();

    const combinedSignal = options.signal
      ? AbortSignal.any([options.signal, deadlineController.signal])
      : deadlineController.signal;

    try {
      while (true) {
        if (options.signal?.aborted) {
          throw new IcosiaError('ICOSIA operation aborted');
        }
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0 || deadlineController.signal.aborted) {
          throw makeTimeoutError();
        }

        let info: SessionInfo;
        try {
          info = await this.getSession(sessionId, combinedSignal);
        } catch (err) {
          if (deadlineController.signal.aborted && !options.signal?.aborted) {
            throw makeTimeoutError();
          }
          throw err;
        }

        if (Date.now() >= deadline || deadlineController.signal.aborted) {
          throw makeTimeoutError();
        }
        if (info.state !== 'queued') {
          return info;
        }

        const sleepMs = Math.min(pollIntervalMs, Math.max(0, deadline - Date.now()));
        if (sleepMs <= 0) {
          throw makeTimeoutError();
        }
        try {
          await sleep(sleepMs, combinedSignal);
        } catch (err) {
          if (deadlineController.signal.aborted && !options.signal?.aborted) {
            throw makeTimeoutError();
          }
          throw err;
        }
      }
    } finally {
      clearTimeout(deadlineTimer);
    }
  }

  /** Sends a session keepalive heartbeat (`POST /v1/sessions/{id}/keepalive`). */
  async keepaliveSession(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.request('POST', `/v1/sessions/${encodeURIComponent(sessionId)}/keepalive`, {
      jsonBody: {},
      signal,
    });
  }

  /** Terminates a live or queued ICOSIA session (`DELETE /v1/sessions/{id}`). */
  async endSession(sessionId: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.request('DELETE', `/v1/sessions/${encodeURIComponent(sessionId)}`, { signal });
  }

  /** No-op close hook for symmetry with async clients. */
  async aclose(): Promise<void> {
    // Global fetch manages connection pooling automatically.
  }

  private async request(
    method: string,
    endpoint: string,
    options: {
      jsonBody?: Record<string, unknown>;
      idempotent?: boolean;
      idempotencyKey?: string;
      signal?: AbortSignal;
      retrySignal?: AbortSignal;
    } = {},
  ): Promise<Record<string, unknown>> {
    const url = `${this.baseUrl}${endpoint}`;
    const idemKey = options.idempotencyKey ?? (options.idempotent ? randomUUID() : undefined);

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const headers: Record<string, string> = {
        ...this._getAuthHeaders(),
        Accept: 'application/json',
      };
      if (idemKey !== undefined) {
        headers['Idempotency-Key'] = idemKey;
      }
      let body: string | undefined;
      if (options.jsonBody !== undefined) {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify(options.jsonBody);
      }

      const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
      const signal = options.signal
        ? AbortSignal.any([options.signal, timeoutSignal])
        : timeoutSignal;

      let resp: Response;
      try {
        resp = await this.fetchImpl(url, {
          method,
          headers,
          body,
          signal,
        });
      } catch (err) {
        if (options.signal?.aborted) {
          throw new IcosiaError(`ICOSIA API ${method} ${endpoint} aborted`);
        }
        const message = err instanceof Error ? err.message : String(err);
        throw new IcosiaError(
          `ICOSIA API ${method} ${endpoint} network error: ${redactSensitiveText(message)}`,
          { retryable: true },
        );
      }

      const text = await resp.text();
      let parsed: Record<string, unknown> = {};
      if (text) {
        try {
          const raw: unknown = JSON.parse(text);
          parsed = isRecord(raw) ? raw : { data: raw };
        } catch {
          parsed = { raw: text };
        }
      }

      if (resp.status >= 200 && resp.status < 300) {
        return parsed;
      }

      const retryable =
        (resp.status === 429 || resp.status === 502 || resp.status === 503) &&
        attempt < this.maxRetries &&
        !options.retrySignal?.aborted;
      if (retryable) {
        const retryAfterRaw = resp.headers.get('retry-after');
        const retryAfterSec =
          retryAfterRaw && /^\d+(\.\d+)?$/.test(retryAfterRaw.trim())
            ? Number.parseFloat(retryAfterRaw.trim())
            : null;
        const delayMs = retryAfterSec !== null ? retryAfterSec * 1_000 : 400 * Math.pow(2, attempt);
        const sleepSignal =
          options.signal && options.retrySignal
            ? AbortSignal.any([options.signal, options.retrySignal])
            : options.signal ?? options.retrySignal;
        let retryCancelled = false;
        try {
          await sleep(delayMs, sleepSignal);
        } catch {
          if (options.signal?.aborted || !options.retrySignal?.aborted) {
            throw new IcosiaError(`ICOSIA API ${method} ${endpoint} aborted`);
          }
          retryCancelled = true;
        }
        if (!retryCancelled && !options.retrySignal?.aborted) {
          continue;
        }
      }

      const errObj = isRecord(parsed.error) ? parsed.error : {};
      const code = String(errObj.code ?? parsed.code ?? `http_${resp.status}`);
      const message = String(
        errObj.message ??
          parsed.message ??
          `ICOSIA API ${method} ${endpoint} failed with HTTP ${resp.status}`,
      );
      const requestId = String(errObj.request_id ?? resp.headers.get('x-request-id') ?? '');
      const errorType =
        errObj.type !== undefined && errObj.type !== null ? String(errObj.type) : null;

      throw new IcosiaAPIError({
        status: resp.status,
        code,
        message,
        requestId,
        errorType,
        body: parsed,
      });
    }

    throw new IcosiaAPIError({
      status: 503,
      code: 'retries_exhausted',
      message: `ICOSIA API ${method} ${endpoint} failed after ${this.maxRetries + 1} attempts`,
    });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new IcosiaError('ICOSIA operation aborted'));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new IcosiaError('ICOSIA operation aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
