// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import * as grpc from '@grpc/grpc-js';
import {
  APIConnectionError,
  APITimeoutError,
  ConnectionPool,
  Future,
  isAPIError,
} from '@livekit/agents';
import type { RivaClientConstructor } from './proto.js';

/** gRPC statuses that a retry cannot fix: bad requests and rejected credentials. */
const FATAL_STATUSES: ReadonlySet<grpc.status> = new Set([
  grpc.status.INVALID_ARGUMENT,
  grpc.status.PERMISSION_DENIED,
  grpc.status.UNAUTHENTICATED,
]);

/** Convert a failed Riva call into an error that is retryable unless its status is fatal. */
export function toAPIConnectionError(
  error: grpc.ServiceError,
  message: string,
): APIConnectionError {
  return new APIConnectionError({
    message: `${message}: ${error.message}`,
    options: { retryable: !FATAL_STATUSES.has(error.code) },
  });
}

/** Supplies the complete gRPC metadata for one Riva call. */
type MetadataCallback = (signal: AbortSignal) => Promise<Readonly<Record<string, string>>>;

/** Endpoint and authentication settings shared by the Riva services. */
interface ConnectionOptions {
  apiKey?: string;
  functionId: string;
  metadataCallback?: MetadataCallback;
  server: string;
  useSsl: boolean;
}

/** Creates authenticated Riva clients and delegates their lifetime to the framework pool. */
export class RivaConnection<T extends grpc.Client> {
  readonly metadata = new grpc.Metadata();
  readonly pool: ConnectionPool<T>;
  #metadataCallback?: MetadataCallback;

  constructor(options: ConnectionOptions, Client: RivaClientConstructor<T>) {
    if (options.useSsl && !options.apiKey && !options.metadataCallback) {
      throw new Error(
        'NVIDIA API key is required when using SSL without metadataCallback. Pass apiKey, set NVIDIA_API_KEY, provide metadataCallback or disable SSL for a locally hosted Riva NIM service.',
      );
    }
    if (options.useSsl && !options.metadataCallback) {
      if (options.apiKey) this.metadata.set('authorization', `Bearer ${options.apiKey}`);
      this.metadata.set('function-id', options.functionId);
    }
    const credentials = options.useSsl
      ? grpc.credentials.createSsl()
      : grpc.credentials.createInsecure();
    this.pool = new ConnectionPool({
      connectCb: async () => new Client(options.server, credentials),
      closeCb: async (client) => client.close(),
    });
    this.#metadataCallback = options.metadataCallback;
  }

  /**
   * Metadata for one call: the built-in metadata, or the callback's metadata. The callback
   * gets a signal that aborts at `timeoutMs` or when `signal` aborts, and the wait stops then
   * even if the callback ignores the signal. Failures become retryable connection errors unless
   * the callback throws an `APIError`; an abort through `signal` rethrows its reason.
   */
  async getMetadata(signal: AbortSignal | undefined, timeoutMs: number): Promise<grpc.Metadata> {
    const callback = this.#metadataCallback;
    if (!callback) return this.metadata;
    signal?.throwIfAborted();

    const deadline = new AbortController();
    const callbackSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
    const aborted = new Future<never>();
    const onAbort = () => aborted.reject(callbackSignal.reason);
    callbackSignal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(
      () =>
        deadline.abort(
          new APITimeoutError({
            message: `NVIDIA metadataCallback timed out after ${timeoutMs} ms`,
          }),
        ),
      timeoutMs,
    );
    let values: Readonly<Record<string, string>>;
    try {
      // Promise.race also handles a callback that rejects after the wait stopped.
      values = await Promise.race([
        Promise.resolve().then(() => {
          callbackSignal.throwIfAborted();
          return callback(callbackSignal);
        }),
        aborted.await,
      ]);
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (isAPIError(error)) throw error;
      throw new APIConnectionError({
        message: `NVIDIA metadataCallback failed: ${error instanceof Error ? error.message : 'callback rejected'}`,
      });
    } finally {
      clearTimeout(timer);
      callbackSignal.removeEventListener('abort', onAbort);
    }

    const metadata = new grpc.Metadata();
    try {
      for (const [key, value] of Object.entries(values)) metadata.set(key, value);
    } catch {
      // gRPC validation errors can include the rejected credential.
      throw new APIConnectionError({
        message: 'NVIDIA metadataCallback returned invalid metadata',
        options: { retryable: false },
      });
    }
    return metadata;
  }
}
