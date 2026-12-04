// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import * as grpc from '@grpc/grpc-js';
import { APIConnectionError, ConnectionPool } from '@livekit/agents';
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

/** Endpoint and authentication settings shared by the Riva services. */
interface ConnectionOptions {
  apiKey?: string;
  functionId: string;

  /** Supplies complete gRPC metadata for each call. */
  metadataCallback?: () => Promise<grpc.Metadata>;

  server: string;
  useSsl: boolean;
}

/** Creates authenticated Riva clients and delegates their lifetime to the framework pool. */
export class RivaConnection<T extends grpc.Client> {
  readonly metadata = new grpc.Metadata();
  readonly pool: ConnectionPool<T>;
  #metadataCallback?: () => Promise<grpc.Metadata>;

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

  /** Returns custom per-call metadata or the default NVIDIA metadata. */
  async getMetadata(): Promise<grpc.Metadata> {
    if (this.#metadataCallback) {
      return await this.#metadataCallback();
    }

    return this.metadata;
  }
}
