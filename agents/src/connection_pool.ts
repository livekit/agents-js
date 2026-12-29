// SPDX-FileCopyrightText: 2025 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { Mutex } from '@livekit/mutex';
import { ThrowsPromise } from '@livekit/throws-transformer/throws';
import { log, loggerOptions } from './log.js';
import { waitForAbort } from './utils.js';

const safeErrorType = (error: unknown): string => {
  if (error instanceof AggregateError) return 'AggregateError';
  if (error instanceof EvalError) return 'EvalError';
  if (error instanceof RangeError) return 'RangeError';
  if (error instanceof ReferenceError) return 'ReferenceError';
  if (error instanceof SyntaxError) return 'SyntaxError';
  if (error instanceof TypeError) return 'TypeError';
  if (error instanceof URIError) return 'URIError';
  return error instanceof Error ? 'Error' : typeof error;
};

/**
 * Helper class to manage persistent connections like websockets.
 */
export interface ConnectionPoolOptions<T> {
  /**
   * Maximum duration in milliseconds before forcing reconnection.
   * If not set, connections will never expire based on duration.
   */
  maxSessionDuration?: number;

  /**
   * If true, the session will be marked as fresh when get() is called.
   * Only used when maxSessionDuration is set.
   */
  markRefreshedOnGet?: boolean;

  /**
   * Async callback to create new connections.
   * @param timeout - Connection timeout in milliseconds
   * @returns A new connection object
   */
  connectCb: (timeout: number, signal?: AbortSignal) => Promise<T>;

  /**
   * Optional async callback to close connections.
   * @param conn - The connection to close
   */
  closeCb?: (conn: T) => Promise<void>;

  /**
   * Default connection timeout in milliseconds.
   * Defaults to 10000 (10 seconds).
   */
  connectTimeout?: number;
}

/**
 * Connection pool for managing persistent WebSocket connections.
 *
 * Reuses connections efficiently and automatically refreshes them after max duration.
 * Prevents creating too many connections in a single conversation.
 */
export class ConnectionPool<T> {
  private readonly maxSessionDuration?: number;
  private readonly markRefreshedOnGet: boolean;
  private readonly connectCb: (timeout: number, signal?: AbortSignal) => Promise<T>;
  private readonly closeCb?: (conn: T) => Promise<void>;
  private readonly connectTimeout: number;

  // Track connections and their creation timestamps
  private readonly connections: Map<T, number> = new Map();
  // Available connections ready for reuse
  private readonly available: Set<T> = new Set();
  // Connections queued for closing
  private readonly toClose: Set<T> = new Set();
  // Checked-out connections released by releaseIdle(): they close on return instead of rejoining
  private readonly retired: Set<T> = new Set();
  // Mutex for connection operations
  private readonly connectLock = new Mutex();
  // Prewarm task reference
  private prewarmController?: AbortController;
  private _lastConnectionReused = false;

  constructor(options: ConnectionPoolOptions<T>) {
    this.maxSessionDuration = options.maxSessionDuration;
    this.markRefreshedOnGet = options.markRefreshedOnGet ?? false;
    this.connectCb = options.connectCb;
    this.closeCb = options.closeCb;
    this.connectTimeout = options.connectTimeout ?? 10_000;
  }

  /** Whether the most recent get() returned an existing connection. */
  get lastConnectionReused(): boolean {
    return this._lastConnectionReused;
  }

  /**
   * Create a new connection.
   *
   * @param timeout - Connection timeout in milliseconds
   * @returns The new connection object
   * @throws If connectCb is not provided or connection fails
   */
  private async _connect(timeout: number, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const connection = await this.connectCb(timeout, signal);
    this.connections.set(connection, Date.now());
    return connection;
  }

  /**
   * Drain and close all connections queued for closing.
   */
  private async _drainToClose(): Promise<void> {
    const connectionsToClose = Array.from(this.toClose);
    this.toClose.clear();

    for (const conn of connectionsToClose) {
      await this._maybeCloseConnection(conn);
    }
  }

  /**
   * Close a connection if closeCb is provided.
   *
   * @param conn - The connection to close
   */
  private async _maybeCloseConnection(conn: T): Promise<void> {
    if (this.closeCb) {
      await this.closeCb(conn);
    }
  }

  private _abortError(): Error {
    const error = new Error('The operation was aborted.');
    error.name = 'AbortError';
    return error;
  }

  /**
   * Get an available connection or create a new one if needed.
   *
   * @param timeout - Connection timeout in milliseconds
   * @param signal - Optional signal for cancelling a new connection attempt
   * @returns An active connection object
   */
  async get(timeout?: number, signal?: AbortSignal): Promise<T> {
    const unlock = await this.connectLock.lock();
    try {
      await this._drainToClose();
      const now = Date.now();

      // Try to reuse an available connection that hasn't expired
      while (this.available.size > 0) {
        const conn = this.available.values().next().value as T;
        this.available.delete(conn);

        if (
          this.maxSessionDuration === undefined ||
          now - (this.connections.get(conn) ?? 0) <= this.maxSessionDuration
        ) {
          if (this.markRefreshedOnGet) {
            this.connections.set(conn, now);
          }
          this._lastConnectionReused = true;
          return conn;
        }

        // Connection expired; close it now so callers observing get() see it closed promptly.
        // (Also makes tests deterministic: closeCb should have been called by the time get() resolves.)
        if (this.connections.has(conn)) {
          this.connections.delete(conn);
        }
        this.toClose.delete(conn);
        await this._maybeCloseConnection(conn);
      }

      this._lastConnectionReused = false;
      return await this._connect(timeout ?? this.connectTimeout, signal);
    } finally {
      unlock();
    }
  }

  /**
   * Mark a connection as available for reuse.
   *
   * If connection has been removed, it will not be added to the pool.
   *
   * @param conn - The connection to make available
   */
  put(conn: T): void {
    if (this.retired.delete(conn)) {
      this._closeInBackground(conn);
      return;
    }
    if (this.connections.has(conn)) {
      this.available.add(conn);
    }
  }

  /**
   * Remove a specific connection from the pool.
   *
   * Marks the connection to be closed during the next drain cycle.
   *
   * @param conn - The connection to remove
   */
  remove(conn: T): void {
    this.available.delete(conn);
    const retired = this.retired.delete(conn);
    if (this.connections.delete(conn) || retired) {
      this._closeInBackground(conn);
    }
  }

  // Important for Node websockets: if we just "mark to close later" but remove listeners,
  // the ws library can buffer incoming frames in memory. Close ASAP in background.
  private _closeInBackground(conn: T): void {
    this.toClose.add(conn);
    void (async () => {
      const unlock = await this.connectLock.lock();
      try {
        if (!this.toClose.has(conn)) return;
        await this._maybeCloseConnection(conn);
        this.toClose.delete(conn);
      } catch (error) {
        // nobody awaits this; a failed close stays queued for the next drain instead of
        // surfacing as an unhandled rejection
        log().warn({ exceptionType: safeErrorType(error) }, 'failed to close pooled connection');
      } finally {
        unlock();
      }
    })();
  }

  /**
   * Drop every current connection so the next checkout connects fresh, for example after the
   * connection settings changed.
   *
   * Idle connections close on the next drain. A checked-out connection is still serving a
   * request, so it is retired instead: it finishes and then closes on return.
   */
  invalidate(): void {
    if (this.prewarmController) {
      this.prewarmController.abort();
      this.prewarmController = undefined;
    }
    for (const conn of this.connections.keys()) {
      if (this.available.has(conn)) {
        this.toClose.add(conn);
      } else {
        this.retired.add(conn);
      }
    }
    this.connections.clear();
    this.available.clear();
  }

  /**
   * Release every current connection without interrupting in-flight work, and abort a pending
   * prewarm.
   *
   * Idle connections close now. A checked-out connection finishes its request and then closes on
   * return instead of rejoining the pool. Use this when the pool's owner is done with it, for
   * example an agent that handed off. The pool stays usable: the next `get()` or `prewarm()`
   * connects fresh rather than reviving a released connection.
   */
  async releaseIdle(): Promise<void> {
    if (this.prewarmController) {
      this.prewarmController.abort();
      this.prewarmController = undefined;
    }

    // the lock serializes with an in-flight prewarm, so its connection lands in `available`
    // before we look
    const unlock = await this.connectLock.lock();
    try {
      const idle = Array.from(this.available);
      this.available.clear();
      for (const conn of idle) {
        this.connections.delete(conn);
        this.toClose.delete(conn);
      }
      // whatever is still checked out closes when it comes back
      for (const conn of this.connections.keys()) {
        this.retired.add(conn);
      }
      this.connections.clear();
      // every idle connection gets its close attempt; one failure must not strand the others.
      // A connection whose close failed goes back on the close queue for the next drain.
      const results = await Promise.allSettled(
        idle.map((conn) => this._maybeCloseConnection(conn)),
      );
      const failures: unknown[] = [];
      results.forEach((result, i) => {
        if (result.status === 'rejected') {
          this.toClose.add(idle[i]!);
          failures.push(result.reason);
        }
      });
      if (failures.length === 0) {
        await this._drainToClose();
      }
      if (failures.length > 0) {
        throw failures[0];
      }
    } finally {
      unlock();
    }
  }

  /**
   * Initiate prewarming of the connection pool without blocking.
   *
   * This method starts a background task that creates a new connection if none exist.
   * The task automatically cleans itself up when the connection pool is closed.
   */
  prewarm(): void {
    if (this.prewarmController || this.connections.size > 0) {
      return;
    }

    const controller = new AbortController();
    this.prewarmController = controller;

    // Start prewarm in background
    this._prewarmImpl(controller.signal)
      .catch((error: unknown) => {
        if (loggerOptions()) {
          log().warn({ exceptionType: safeErrorType(error) }, 'failed to prewarm connection pool');
        }
      })
      .finally(() => {
        if (this.prewarmController === controller) {
          this.prewarmController = undefined;
        }
      });
  }

  private async _prewarmImpl(signal: AbortSignal): Promise<void> {
    const unlock = await this.connectLock.lock();
    try {
      if (signal.aborted) {
        return;
      }

      if (this.connections.size === 0) {
        const conn = await this._connect(this.connectTimeout, signal);
        this.available.add(conn);
      }
    } finally {
      unlock();
    }
  }

  /**
   * Get a connection from the pool and automatically return it when done.
   * Handles abort signals and ensures proper cleanup.
   *
   * @param fn - Function to execute with the connection
   * @param options - Options including timeout and abort signal
   * @returns The result of the function
   */
  async withConnection<R>(
    fn: (conn: T) => Promise<R>,
    options?: {
      timeout?: number;
      signal?: AbortSignal;
    },
  ): Promise<R> {
    // Check if already aborted before getting connection
    if (options?.signal?.aborted) {
      throw this._abortError();
    }

    const conn = await this.get(options?.timeout, options?.signal);

    const signal = options?.signal;
    if (signal?.aborted) {
      this.put(conn);
      throw this._abortError();
    }

    try {
      const fnPromise = fn(conn);
      const result = signal
        ? await ThrowsPromise.race([
            fnPromise.then((value) => ({ type: 'result' as const, value })),
            waitForAbort(signal).then(() => ({ type: 'abort' as const })),
          ]).then((r) => {
            if (r.type === 'abort') throw this._abortError();
            return r.value;
          })
        : await fnPromise;
      // Return connection to pool on success
      this.put(conn);
      return result;
    } catch (error) {
      // Remove connection from pool on error (don't return it)
      this.remove(conn);
      throw error;
    }
  }

  /**
   * Close all connections, draining any pending connection closures.
   */
  async close(): Promise<void> {
    // Cancel prewarm task if running
    if (this.prewarmController) {
      this.prewarmController.abort();
      this.prewarmController = undefined;
    }

    this.invalidate();
    for (const conn of this.retired) {
      this.toClose.add(conn);
    }
    this.retired.clear();
    await this._drainToClose();
  }
}
