// SPDX-FileCopyrightText: 2025 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { APIStatusError, log } from '@livekit/agents';
import {
  type APIConnectOptions,
  AnamException,
  type PersonaConfig,
  type SessionOptions,
} from './types.js';

const DEFAULT_API_URL = 'https://api.anam.ai';

/** @public */
export class AnamAPI {
  constructor(
    private apiKey: string,
    private apiUrl: string = DEFAULT_API_URL,
    private conn: APIConnectOptions = { maxRetry: 3, retryInterval: 2, timeout: 10 },
  ) {}

  private get startPath(): string {
    return '/v1/engine/session';
  }

  private async postWithHeaders<T>(
    path: string,
    body: unknown,
    headersIn: Record<string, string>,
  ): Promise<T> {
    const url = `${this.apiUrl}${path}`;
    const { maxRetry = 3, retryInterval = 2 } = this.conn;
    let lastErr: unknown;
    const logger = log().child({ module: 'AnamAPI' });

    for (let attempt = 0; attempt < maxRetry; attempt++) {
      let statusCode: number | undefined;
      try {
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          ...headersIn,
        };
        logger.debug({ path, attempt: attempt + 1 }, 'sending Anam API request');

        const res = await fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          // simple timeout: rely on AbortController in real impl
        });
        if (!res.ok) {
          statusCode = res.status;
          const text = await res.text().catch(() => undefined);
          throw new AnamException('Anam API request failed', {
            cause: new APIStatusError({
              options: { statusCode, body: text === undefined ? null : { error: text } },
            }),
          });
        }
        const json = (await res.json()) as T;
        logger.debug({ path, statusCode: res.status }, 'Anam API request succeeded');
        return json;
      } catch (e) {
        lastErr = e;
        const diagnostics = { attempt: attempt + 1, maxAttempts: maxRetry, statusCode };
        const error = statusCode === undefined ? e : undefined;
        if (attempt === maxRetry - 1) {
          logger.error({ ...diagnostics, error }, 'Anam API request failed');
          break;
        }
        logger.warn(
          {
            ...diagnostics,
            retryDelayMs: retryInterval * 1000,
            error,
          },
          'Anam API request failed; retrying',
        );
        await new Promise((r) => setTimeout(r, retryInterval * 1000));
      }
    }
    throw lastErr instanceof Error ? lastErr : new AnamException('Anam API error');
  }

  private async post<T>(path: string, body: unknown): Promise<T> {
    return this.postWithHeaders<T>(path, body, { Authorization: `Bearer ${this.apiKey}` });
  }

  startSession(params: {
    personaConfig: PersonaConfig;
    livekitUrl?: string;
    livekitToken?: string;
    sessionOptions?: SessionOptions;
  }) {
    const pc = params.personaConfig;
    // Anam's personaConfig is a `oneOf`: reference a previously created
    // (stateful) persona by `personaId` — the "dev flow" — or configure an
    // ephemeral persona inline with name/avatarId/llmId. The two are mutually
    // exclusive, so when a personaId is given we must not also send the
    // ephemeral fields.
    const personaPayload: Record<string, unknown> = pc.personaId
      ? { personaId: pc.personaId }
      : {
          type: 'ephemeral',
          name: pc.name,
          avatarId: pc.avatarId,
          llmId: 'CUSTOMER_CLIENT_V1',
          // Only forward the avatar model version when set; otherwise let Anam
          // fall back to the avatar's default model.
          ...(pc.avatarModel ? { avatarModel: pc.avatarModel } : {}),
        };

    const payload: Record<string, unknown> = {
      personaConfig: personaPayload,
    };
    payload.environment = {
      livekitUrl: params.livekitUrl,
      livekitToken: params.livekitToken,
    };

    const sessionOptionsPayload: Record<string, unknown> = {};
    if (
      params.sessionOptions?.videoWidth !== undefined ||
      params.sessionOptions?.videoHeight !== undefined
    ) {
      if (
        params.sessionOptions?.videoWidth === undefined ||
        params.sessionOptions?.videoHeight === undefined
      ) {
        throw new AnamException(
          'videoWidth and videoHeight must be set together (both or neither)',
        );
      }
      sessionOptionsPayload.videoWidth = params.sessionOptions.videoWidth;
      sessionOptionsPayload.videoHeight = params.sessionOptions.videoHeight;
    }
    if (params.sessionOptions?.region !== undefined) {
      sessionOptionsPayload.region = params.sessionOptions.region;
    }
    if (params.sessionOptions?.regionPolicy !== undefined) {
      sessionOptionsPayload.regionPolicy = params.sessionOptions.regionPolicy;
    }
    if (Object.keys(sessionOptionsPayload).length > 0) {
      payload.sessionOptions = sessionOptionsPayload;
    }

    return this.post<{ sessionId: string }>(this.startPath, payload);
  }
}
