// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  APIConnectionError,
  APIError,
  APIStatusError,
  APITimeoutError,
  ConnectionPool,
  type ConnectionPoolOptions,
  Queue,
} from '@livekit/agents';
import http from 'node:http';
import https from 'node:https';
import { WebSocket } from 'ws';

interface Control {
  type: string;
  code?: string;
  meta?: { retry_after_seconds?: number; retry_after_ms?: number };
  turn_id?: string;
  max_append_bytes?: number;
  max_turn_characters?: number;
  max_turns?: number;
  inactivity_timeout_seconds?: number;
  max_session_seconds?: number;
}

const statuses = new Map([
  ['VALIDATION_ERROR', 400],
  ['MODEL_NOT_SUPPORTED', 400],
  ['AUTH_REQUIRED', 401],
  ['AUTH_SESSION_EXPIRED', 502],
  ['BILLING_INSUFFICIENT_CREDITS', 402],
  ['API_KEY_CREDIT_LIMIT_EXCEEDED', 402],
  ['RESOURCE_NOT_FOUND', 404],
  ['RATE_LIMITED', 429],
  ['GENERATION_CONCURRENCY_EXCEEDED', 429],
  ['CAPACITY_EXCEEDED', 503],
  ['GENERATION_CAPACITY_EXCEEDED', 503],
  ['UPSTREAM_TIMEOUT', 504],
]);

function retryAfterMs(meta?: Control['meta']): number {
  const seconds = meta?.retry_after_seconds;
  const delays = [meta?.retry_after_ms, typeof seconds === 'number' ? seconds * 1000 : 0];
  return Math.max(
    0,
    ...delays.filter(
      (v): v is number =>
        typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 3_600_000,
    ),
  );
}

function limit(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new APIConnectionError({ message: 'Invalid Breeze session limits' });
  }
  return Math.min(value, fallback);
}

export function withTimeout(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const deadline = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

/** A pooled WebSocket carries one active turn at a time. */
export class Connection {
  private readonly events = new Queue<Buffer | Control | APIError>();
  private lastUsed = Date.now();
  private expires = 0;
  private remaining = 0;
  private instructions?: string;
  idleMs = 0;
  maxBytes = 0;
  maxCharacters = 0;

  private constructor(private readonly ws: WebSocket) {
    ws.on('unexpected-response', (_, response) => {
      const statusCode = response.statusCode ?? 502;
      void this.events.put(
        new APIStatusError({
          message: 'Breeze handshake returned HTTP ' + statusCode,
          options: {
            statusCode,
            retryable:
              statusCode === 408 || statusCode === 429 || (statusCode >= 500 && statusCode < 600),
            retryAfter: response.headers['retry-after'],
          },
        }),
      );
      response.destroy();
    });
    ws.on('error', () => {
      void this.events.put(new APIConnectionError({ message: 'Breeze WebSocket failed' }));
    });
    ws.on('close', () => {
      void this.events.put(new APIConnectionError({ message: 'Breeze WebSocket closed' }));
    });
    ws.on('message', (data: Buffer, binary) => {
      this.lastUsed = Date.now();
      if (binary) {
        void this.events.put(data);
        return;
      }
      try {
        const event: Control = JSON.parse(data.toString());
        if (typeof event?.type === 'string') {
          if (event.type === 'session.expiring') this.expires = 0;
          void this.events.put(event);
          return;
        }
      } catch {
        // Do not log the server payload. It can contain the input text.
      }
      void this.events.put(new APIConnectionError({ message: 'Invalid Breeze event' }));
    });
  }

  static async connect(
    url: URL,
    apiKey: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<Connection> {
    signal?.throwIfAborted();
    const socket = new WebSocket(url, {
      headers: {
        'xi-api-key': apiKey,
        'User-Agent': `livekit-agents-plugin-breezeblue/${__PACKAGE_VERSION__}`,
      },
      // ws supplies createConnection, bypassing the process proxy unless an agent is explicit.
      agent: url.protocol === 'wss:' ? https.globalAgent : http.globalAgent,
    });
    const conn = new Connection(socket);
    try {
      const ready = await conn.expect('session.ready', withTimeout(timeoutMs, signal));
      conn.maxBytes = limit(ready.max_append_bytes, 2048);
      conn.maxCharacters = limit(ready.max_turn_characters, 2000);
      conn.remaining = limit(ready.max_turns, 1024);
      conn.idleMs = limit(ready.inactivity_timeout_seconds, 30) * 1000;
      const lifetimeMs = limit(ready.max_session_seconds, 1800) * 1000;
      conn.expires = Date.now() + lifetimeMs - Math.min(1000, lifetimeMs / 10);
      return conn;
    } catch (error) {
      conn.close();
      throw error;
    }
  }

  reusable(instructions?: string): boolean {
    // Empty session updates are rejected. Clearing the style needs a fresh socket.
    return (
      this.ws.readyState === WebSocket.OPEN &&
      this.remaining > 0 &&
      Date.now() < this.expires &&
      Date.now() - this.lastUsed < this.idleMs * 0.9 &&
      (!!instructions || !this.instructions)
    );
  }

  close(): void {
    this.ws.terminate();
  }

  send(type: string, fields?: Record<string, string>): void {
    if (this.ws.readyState !== WebSocket.OPEN) {
      throw new APIConnectionError({ message: 'Breeze WebSocket closed' });
    }
    this.ws.send(JSON.stringify({ type, ...fields }));
  }

  async receive(signal: AbortSignal, turnId?: string): Promise<Control | Buffer> {
    while (true) {
      const event = await this.events.get({ signal }).catch((error: unknown) => {
        if (signal.reason?.name === 'TimeoutError') throw new APITimeoutError({});
        throw error;
      });
      if (event instanceof APIError) throw event;
      if (Buffer.isBuffer(event) || event.type !== 'error') return event;
      // A cancelled turn may still report an error after the socket is reused.
      const id = event.turn_id;
      if (turnId && typeof id === 'string' && id.trim() && id !== turnId) continue;
      const code = event.code && statuses.has(event.code) ? event.code : 'UNKNOWN';
      throw new APIStatusError({
        message: 'Breeze error: ' + code,
        options: { statusCode: statuses.get(code) ?? 502, retryAfterMs: retryAfterMs(event.meta) },
      });
    }
  }

  private async expect(type: string, signal: AbortSignal, turnId?: string): Promise<Control> {
    while (true) {
      const event = await this.receive(signal, turnId);
      if (Buffer.isBuffer(event) || event.type !== type) continue;
      if (type === 'turn.started' && event.turn_id !== turnId) {
        throw new APIConnectionError({ message: 'Breeze acknowledged a different turn' });
      }
      return event;
    }
  }

  async start(turnId: string, signal: AbortSignal, instructions?: string): Promise<void> {
    if (instructions && instructions !== this.instructions) {
      this.send('session.update', { instructions });
      await this.expect('session.updated', signal, turnId);
      this.instructions = instructions;
    }
    this.send('turn.start', { turn_id: turnId });
    await this.expect('turn.started', signal, turnId);
    this.remaining--;
  }
}

/** Keep LiveKit recovery probes from opening sockets during a provider cooldown. */
export class BreezePool extends ConnectionPool<Connection> {
  private cooldown?: { until: number; statusCode: number };
  readonly shutdown = new AbortController();

  constructor(connect: ConnectionPoolOptions<Connection>['connectCb']) {
    super({
      connectCb: async (timeout, signal) => {
        // A previous handshake can be rate-limited while this request waits for the pool lock.
        this.checkCooldown();
        try {
          return await connect(timeout, signal);
        } catch (error) {
          if (error instanceof APIStatusError && error.retryable) this.defer(error);
          throw error;
        }
      },
      closeCb: async (conn) => conn.close(),
    });
  }

  override async close(): Promise<void> {
    this.shutdown.abort();
    await super.close();
  }

  defer(error: APIStatusError): void {
    const delay = error.retryAfterMs;
    if (!delay || delay > 3_600_000) return;
    const until = performance.now() + delay;
    if (until > (this.cooldown?.until ?? 0))
      this.cooldown = { until, statusCode: error.statusCode };
  }

  private checkCooldown(): void {
    if (this.cooldown) {
      const remaining = Math.ceil(this.cooldown.until - performance.now());
      if (remaining > 0) {
        throw new APIStatusError({
          message: 'Breeze is cooling down',
          options: {
            statusCode: this.cooldown.statusCode,
            retryAfterMs: remaining,
            retryable: false,
          },
        });
      }
      this.cooldown = undefined;
    }
  }

  override async get(timeout?: number, signal?: AbortSignal): Promise<Connection> {
    signal?.throwIfAborted();
    this.checkCooldown();
    return super.get(timeout, signal);
  }
}
