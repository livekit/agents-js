// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
//
// What the speech-to-text and the text-to-speech connections have in common.
import {
  APIConnectionError,
  APIError,
  APIStatusError,
  APITimeoutError,
  Future,
  asError,
} from '@livekit/agents';
import { type RawData, WebSocket } from 'ws';

export const DEFAULT_BASE_URL = 'https://api.vartaloop.ai';
const USER_AGENT = `agents-plugin-vartaloop/${__PACKAGE_VERSION__}`;

export const authHeaders = (apiKey: string): Record<string, string> => ({
  Authorization: `Bearer ${apiKey}`,
  'User-Agent': USER_AGENT,
});

export const headerValue = (value: string | string[] | undefined): string | undefined =>
  Array.isArray(value) ? value[0] : value;

export const toBuffer = (data: RawData): Buffer => {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
};

/**
 * An API error with the server's status. `APIStatusError` decides what is retryable: 5xx (503 is
 * every worker busy, retry after `Retry-After`), 408 and 429 are; the other 4xx (bad text, voice,
 * key, credits) are not.
 */
export const statusError = (
  status: number,
  message: string,
  { requestId, retryAfter }: { requestId: string | null; retryAfter?: string | number },
): APIStatusError => {
  let body: object | string = message;
  try {
    const parsed: unknown = JSON.parse(message);
    if (parsed !== null && typeof parsed === 'object') {
      body = parsed;
      const error = (parsed as { error?: unknown }).error;
      if (error !== undefined) message = String(error);
    }
  } catch {
    // a plain-text body is its own message
  }
  if (retryAfter !== undefined && retryAfter !== null) {
    message = `${message} (retry after ${retryAfter}s)`;
  }
  return new APIStatusError({
    message: `Vartaloop returned error: ${message}`,
    options: { statusCode: status, requestId, body },
  });
};

const transientNetworkCodes = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'EAI_AGAIN',
  'ENETUNREACH',
  'ECONNREFUSED',
  'EHOSTUNREACH',
]);

const isRecord = (v: unknown): v is Record<string, unknown> => {
  return v !== null && typeof v === 'object';
};

const sanitizedErrorName = (error: Error): string => {
  if (error instanceof SyntaxError) return 'SyntaxError';
  if (error instanceof TypeError) return 'TypeError';
  if (error instanceof RangeError) return 'RangeError';
  if (error instanceof AggregateError) return 'AggregateError';
  return 'Error';
};

const isAggregateErrorLike = (e: unknown): e is { errors: unknown[]; name?: string } => {
  if (!isRecord(e)) return false;
  return e.name === 'AggregateError' && Array.isArray(e.errors);
};

const hasErrorCode = (e: unknown, code: string): boolean => {
  if (isRecord(e) && e.code === code) return true;
  if (isAggregateErrorLike(e)) {
    return e.errors.some((inner) => hasErrorCode(inner, code));
  }
  return false;
};

const hasAnyTransientCode = (e: unknown): boolean => {
  if (isRecord(e) && typeof e.code === 'string') {
    return transientNetworkCodes.has(e.code);
  }
  if (isAggregateErrorLike(e)) {
    return e.errors.some((inner) => hasAnyTransientCode(inner));
  }
  return false;
};

export const toRetryableConnectionError = (e: unknown): APIConnectionError => {
  const err = asError(e);
  const isTimeout =
    hasErrorCode(e, 'ETIMEDOUT') ||
    (typeof err.message === 'string' && err.message.includes('ETIMEDOUT'));
  const message = isTimeout
    ? 'Vartaloop connection timed out'
    : `Vartaloop connection failed: ${err.message || 'unknown error'}`;
  return isTimeout ? new APITimeoutError({ message }) : new APIConnectionError({ message });
};

const waitForWsOpen = async ({
  ws,
  timeoutMs,
  abortSignal,
}: {
  ws: WebSocket;
  timeoutMs: number;
  abortSignal?: AbortSignal;
}) => {
  if (abortSignal?.aborted) {
    throw new Error('aborted');
  }

  const fut = new Future<void>();
  let timeout: NodeJS.Timeout | undefined;

  const cleanup = () => {
    if (timeout) clearTimeout(timeout);
    ws.off('open', onOpen);
    ws.off('unexpected-response', onUnexpectedResponse);
    ws.off('error', onError);
    ws.off('close', onClose);
    abortSignal?.removeEventListener('abort', onAbort);
  };

  const onOpen = () => fut.resolve();
  const onError = (err: Error) => fut.reject(asError(err));
  const onUnexpectedResponse = (_request: unknown, response: { statusCode?: number }) => {
    // The handshake request carries the Authorization header: keep the status only.
    const statusCode = response.statusCode ?? -1;
    fut.reject(
      new APIStatusError({
        message: `Vartaloop WebSocket connection rejected with status ${statusCode}`,
        options: { statusCode },
      }),
    );
  };
  const onClose = (code: number, reason: Buffer) =>
    fut.reject(
      new Error(`WebSocket closed before open (code=${code}, reason=${reason.toString()})`),
    );
  const onAbort = () => fut.reject(new Error('aborted'));

  ws.on('open', onOpen);
  ws.on('unexpected-response', onUnexpectedResponse);
  ws.on('error', onError);
  ws.on('close', onClose);
  abortSignal?.addEventListener('abort', onAbort, { once: true });

  if (timeoutMs > 0) {
    timeout = setTimeout(
      () =>
        fut.reject(new APITimeoutError({ message: 'Vartaloop WebSocket connection timed out' })),
      timeoutMs,
    );
  }

  try {
    await fut.await;
  } finally {
    cleanup();
  }
};

const safeTerminateWebSocket = (ws: WebSocket) => {
  // `ws` can emit 'error' during teardown (especially if CONNECTING); without a listener Node
  // treats it as unhandled and crashes the process.
  try {
    ws.on('error', () => {});
  } catch {
    // ignore
  }

  try {
    // `terminate()` can throw if the socket was never established; `close()` is safer in CONNECTING.
    if (ws.readyState === WebSocket.CONNECTING) {
      ws.close();
    } else {
      ws.terminate();
    }
  } catch {
    // ignore
  }
};

// Graceful close used by the connection pool. A pooled socket is healthy when it is retired
// (session age, option change, or TTS close), so a clean close frame is preferable to an abrupt
// terminate; terminate remains the fallback for a socket caught mid-handshake.
export const safeCloseWebSocket = (ws: WebSocket) => {
  try {
    ws.on('error', () => {});
  } catch {
    // ignore
  }

  try {
    if (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN) {
      ws.close();
    } else if (ws.readyState !== WebSocket.CLOSED && ws.readyState !== WebSocket.CLOSING) {
      ws.terminate();
    }
  } catch {
    // ignore
  }
};

export const connectWebSocket = async ({
  url,
  headers,
  timeoutMs,
  abortSignal,
}: {
  url: string;
  headers: Record<string, string>;
  timeoutMs: number;
  abortSignal?: AbortSignal;
}): Promise<WebSocket> => {
  const connectOnce = async (family?: number): Promise<WebSocket> => {
    const ws = new WebSocket(url, {
      handshakeTimeout: timeoutMs,
      family,
      headers,
      perMessageDeflate: false, // compressing audio would only delay it
    });
    try {
      await waitForWsOpen({ ws, timeoutMs, abortSignal });
      return ws;
    } catch (e) {
      safeTerminateWebSocket(ws);
      throw e;
    }
  };

  let connectError: unknown;
  try {
    return await connectOnce();
  } catch (e) {
    connectError = e;
    // Mitigation for Node.js dual-stack (IPv6/IPv4) connect flakiness ("happy eyeballs"): some
    // environments surface `AggregateError` with nested `ETIMEDOUT` during the initial WebSocket
    // open. Retry once forcing IPv4 before letting the outer retry loop handle further attempts.
    if (!(e instanceof APIError) && (hasAnyTransientCode(e) || isAggregateErrorLike(e))) {
      try {
        return await connectOnce(4);
      } catch (retryError) {
        connectError = retryError;
      }
    }
  }

  if (connectError instanceof APIError) throw connectError;
  const error = asError(connectError);
  const isTimeout =
    hasErrorCode(connectError, 'ETIMEDOUT') || /timed?\s*out|timeout/i.test(error.message);
  if (isTimeout) {
    throw new APITimeoutError({ message: 'Vartaloop WebSocket connection timed out' });
  }
  // Transport errors can quote the URL (which may carry a key): keep the type only.
  throw new APIConnectionError({ message: sanitizedErrorName(error) });
};
