// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { APIConnectionError, APIError, APIStatusError, log } from '@livekit/agents';
import WebSocket, { type ClientOptions, type RawData } from 'ws';
import { clientHeaders, gatewayURL } from './common.js';

export const API_VERSION = 'v1alpha';
export const DEFAULT_MODEL = 'google/gemma4-e2b-it:realtime';
export const CLOSE_NORMAL = 1000;
export const CLOSE_REFUSED = 1008;
export const DEFAULT_MAX_FRAME_BYTES = 2 * 1024 * 1024;
const HEARTBEAT_MS = 30_000;
const MAX_HOPS = 4;
const CLOSE_AFTER_ERROR_TIMEOUT_MS = 5_000;

export class Refused extends Error {
  constructor(readonly error: APIError) {
    super(error.message);
  }
}

export class Retry extends Error {
  constructor(
    readonly error: APIError,
    readonly retryAfterMs?: number,
  ) {
    super(error.message);
  }
}

export function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

export function wsURL(baseURL?: string): string {
  const url = new URL(gatewayURL(baseURL));
  url.protocol =
    url.protocol === 'https:' ? 'wss:' : url.protocol === 'http:' ? 'ws:' : url.protocol;
  url.pathname = `${url.pathname.replace(/\/$/, '')}/v1/ws`;
  return url.toString().replace(/\/$/, '');
}

export function joinPrompt(base: string, ...extras: Array<string | undefined>): string {
  return extras.reduce<string>((prompt, extra) => {
    if (!extra) return prompt;
    return prompt ? `${prompt}\n${extra}` : extra;
  }, base);
}

export function sessionCreate({
  model,
  prompt,
  maxTokens,
}: {
  model: string;
  prompt: string;
  maxTokens?: number;
}): Record<string, unknown> {
  return {
    type: 'session.create',
    version: API_VERSION,
    model,
    ...(prompt ? { prompt } : {}),
    ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
  };
}

export function closeError(code: number, reason: string): Refused | Retry {
  const refused = code === CLOSE_REFUSED || (code === CLOSE_NORMAL && reason === 'spent');
  const error = new APIConnectionError({
    message: `VLM Run closed the realtime session (code ${code}, reason ${JSON.stringify(reason)})`,
    options: { retryable: !refused },
  });
  return refused ? new Refused(error) : new Retry(error);
}

export function replyText(content: Record<string, unknown>): string {
  if (content.object === 'img.transcribe.text' || content.object === 'img.ocr.text') {
    return String(content.text ?? '');
  }
  return JSON.stringify(content.object === 'img.transcribe.json' ? content.data : content);
}

export interface Opened {
  ws: WebSocket;
  created: Record<string, unknown>;
  connectMs: number;
  stopHeartbeat: () => void;
}

type WebSocketFactory = (url: string, options: ClientOptions) => WebSocket;

export class Connector {
  #fallback?: string;
  readonly #closing = new Set<Promise<void>>();

  constructor(
    readonly url: string,
    readonly apiKey: string,
    private readonly webSocketFactory: WebSocketFactory = (url, options) =>
      new WebSocket(url, options),
  ) {}

  async close(): Promise<void> {
    await Promise.race([
      Promise.allSettled(this.#closing),
      new Promise((resolve) => setTimeout(resolve, 1_000)),
    ]);
    for (const task of this.#closing) void task.catch(() => undefined);
  }

  closeSoon(ws: WebSocket): void {
    const task = new Promise<void>((resolve) => {
      if (ws.readyState === WebSocket.CLOSED) return resolve();
      const timer = setTimeout(() => {
        ws.terminate();
        resolve();
      }, 1_000);
      ws.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
      ws.close();
    });
    this.#closing.add(task);
    void task.finally(() => this.#closing.delete(task));
  }

  async open(
    create: Record<string, unknown>,
    deadline: number,
    signal?: AbortSignal,
  ): Promise<Opened> {
    let url = this.#fallback ?? this.url;
    let bearer = this.apiKey;
    this.#fallback = undefined;
    let onEdge = false;

    for (let hop = 0; hop < MAX_HOPS; hop++) {
      const startedAt = Date.now();
      let ws: WebSocket;
      try {
        ws = await this.#connect(url, bearer, deadline, onEdge, signal);
      } catch (error) {
        if (error instanceof Retry && onEdge) throw new Retry(markRetryable(error.error));
        throw error;
      }
      const stopHeartbeat = heartbeat(ws);
      try {
        // Listen before sending: a local or fast gateway can answer in the send callback's turn.
        const createdPromise = awaitCreated(ws, deadline, signal);
        try {
          await send(ws, JSON.stringify(create), { deadline, signal });
        } catch (error) {
          void createdPromise.catch(() => undefined);
          throw error;
        }
        const created = await createdPromise;
        if (created.type === 'session.redirect') {
          stopHeartbeat();
          this.closeSoon(ws);
          if (!onEdge)
            this.#fallback = typeof created.fallback === 'string' ? created.fallback : undefined;
          if (typeof created.url !== 'string' || typeof created.client_secret !== 'string') {
            throw new Error('invalid VLM Run session.redirect');
          }
          url = created.url;
          bearer = created.client_secret;
          onEdge = true;
          continue;
        }
        this.#fallback = undefined;
        log().debug(
          { sessionId: created.session_id, model: created.model },
          'VLM Run realtime session opened',
        );
        return { ws, created, connectMs: Date.now() - startedAt, stopHeartbeat };
      } catch (error) {
        stopHeartbeat();
        this.closeSoon(ws);
        if (error instanceof Retry && onEdge) throw new Retry(markRetryable(error.error));
        if (error instanceof Refused && onEdge) throw new Retry(markRetryable(error.error));
        throw error;
      }
    }
    throw new Retry(
      new APIConnectionError({ message: 'VLM Run redirected the realtime session too often' }),
    );
  }

  #connect(
    url: string,
    bearer: string,
    deadline: number,
    onEdge: boolean,
    signal?: AbortSignal,
  ): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return reject(new DOMException('Timed out', 'TimeoutError'));
      const ws = this.webSocketFactory(url, {
        headers: clientHeaders(bearer),
        perMessageDeflate: false,
        handshakeTimeout: remaining,
        followRedirects: false,
      });
      let settled = false;
      const timer = setTimeout(
        () => finish(new DOMException('Timed out', 'TimeoutError')),
        remaining,
      );
      const cleanup = () => {
        clearTimeout(timer);
        ws.off('open', onOpen);
        ws.off('error', onError);
        ws.off('close', onClose);
        ws.off('unexpected-response', onUnexpectedResponse);
        signal?.removeEventListener('abort', onAbort);
      };
      const finish = (error?: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) {
          ws.terminate();
          reject(error);
        } else resolve(ws);
      };
      const onOpen = () => finish();
      const onError = (error: Error) =>
        finish(
          new Retry(
            new APIConnectionError({
              message: `VLM Run realtime connection failed: ${describe(error)}`,
            }),
          ),
        );
      const onClose = (code: number, reason: Buffer) => finish(closeError(code, reason.toString()));
      const onAbort = () =>
        finish(signal?.reason instanceof Error ? signal.reason : new Error('aborted'));
      const onUnexpectedResponse = (
        _request: unknown,
        response: {
          statusCode?: number;
          headers: Record<string, string | string[] | undefined>;
          resume(): void;
        },
      ) => {
        response.resume();
        const status = response.statusCode ?? -1;
        if ((status === 401 || status === 403) && !onEdge) {
          finish(
            new Refused(
              new APIStatusError({
                message: 'VLM Run refused the realtime connection',
                options: { statusCode: status, retryable: false },
              }),
            ),
          );
          return;
        }
        const value = response.headers['retry-after'];
        const retryAfterMs =
          typeof value === 'string' && Number.isFinite(Number(value))
            ? Number(value) * 1_000
            : undefined;
        finish(
          new Retry(
            new APIStatusError({
              message: `VLM Run failed the realtime connection upgrade (HTTP ${status})`,
              options: { statusCode: status, retryable: true },
            }),
            onEdge ? undefined : retryAfterMs,
          ),
        );
      };
      ws.once('open', onOpen);
      ws.once('error', onError);
      ws.once('close', onClose);
      ws.once('unexpected-response', onUnexpectedResponse);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
  }
}

async function awaitCreated(
  ws: WebSocket,
  deadline: number,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let openError: Record<string, unknown> | undefined;
    let timer: NodeJS.Timeout;
    const resetTimer = () => {
      clearTimeout(timer);
      const until = openError
        ? Math.min(deadline, Date.now() + CLOSE_AFTER_ERROR_TIMEOUT_MS)
        : deadline;
      timer = setTimeout(
        () => {
          cleanup();
          reject(
            openError
              ? classifyOpenError(openError)
              : new DOMException('Timed out', 'TimeoutError'),
          );
        },
        Math.max(0, until - Date.now()),
      );
    };
    const cleanup = () => {
      clearTimeout(timer);
      ws.off('message', onMessage);
      ws.off('close', onClose);
      ws.off('error', onError);
      signal?.removeEventListener('abort', onAbort);
    };
    const onMessage = (data: RawData, binary: boolean) => {
      if (binary) return;
      try {
        const event = JSON.parse(data.toString()) as Record<string, unknown>;
        if (event.type === 'session.created' || event.type === 'session.redirect') {
          cleanup();
          resolve(event);
        } else if (event.type === 'session.queued') {
          log().debug({ position: event.position }, 'VLM Run realtime session queued');
        } else if (event.type === 'error') {
          openError = event;
          resetTimer();
        }
      } catch (error) {
        cleanup();
        reject(error);
      }
    };
    const onClose = (code: number, reason: Buffer) => {
      cleanup();
      reject(openError ? classifyOpenError(openError, code) : closeError(code, reason.toString()));
    };
    const onError = (error: Error) => {
      cleanup();
      reject(
        new Retry(
          new APIConnectionError({
            message: `VLM Run realtime connection failed: ${describe(error)}`,
          }),
        ),
      );
    };
    const onAbort = () => {
      cleanup();
      ws.terminate();
      reject(signal?.reason instanceof Error ? signal.reason : new Error('aborted'));
    };
    ws.on('message', onMessage);
    ws.once('close', onClose);
    ws.once('error', onError);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    resetTimer();
  });
}

function classifyOpenError(event: Record<string, unknown>, code?: number): Refused | Retry {
  const message = `VLM Run refused the realtime session (${event.error_type}, close ${code ?? 'none'}): ${event.message}`;
  const error = new APIError(message, { body: event, retryable: code !== CLOSE_REFUSED });
  if (code === CLOSE_REFUSED) return new Refused(error);
  const retryAfterMs =
    typeof event.retry_after === 'number' ? event.retry_after * 1_000 : undefined;
  return new Retry(error, retryAfterMs);
}

function markRetryable(error: APIError): APIError {
  Object.defineProperty(error, 'retryable', { value: true });
  return error;
}

export function send(
  ws: WebSocket,
  data: string | Buffer,
  options: { deadline?: number; signal?: AbortSignal } = {},
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timeoutMs = options.deadline === undefined ? undefined : options.deadline - Date.now();
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(
            () => finish(new DOMException('Timed out', 'TimeoutError')),
            Math.max(0, timeoutMs),
          );
    const onAbort = () =>
      finish(
        options.signal?.reason instanceof Error ? options.signal.reason : new Error('aborted'),
      );
    const finish = (error?: Error | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve();
    };
    if (options.signal?.aborted) return onAbort();
    options.signal?.addEventListener('abort', onAbort, { once: true });
    ws.send(data, finish);
  });
}

function heartbeat(ws: WebSocket): () => void {
  let alive = true;
  const onPong = () => (alive = true);
  ws.on('pong', onPong);
  const timer = setInterval(() => {
    if (!alive) return ws.terminate();
    alive = false;
    ws.ping();
  }, HEARTBEAT_MS);
  timer.unref();
  return () => {
    clearInterval(timer);
    ws.off('pong', onPong);
  };
}
