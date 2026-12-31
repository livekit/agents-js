// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  type APIConnectOptions,
  APIConnectionError,
  APIStatusError,
  APITimeoutError,
  DEFAULT_API_CONNECT_OPTIONS,
  type llm,
  normalizeLanguage,
} from '@livekit/agents';
import { realtime } from '@livekit/agents-plugin-openai';
import {
  FISH_DEFAULT_VOICE,
  FishRealtimeSession,
  applyFishCapabilities,
  fishDefaultTurnDetection,
  fishInputTranscription,
} from '@livekit/agents/llm/openai_realtime/fishaudio';
import type { IncomingMessage } from 'node:http';
import { WebSocket } from 'ws';
import type { RealtimeClock, RealtimeModels } from '../models.js';
import { USER_AGENT } from '../user_agent.js';

const FISH_REALTIME_BASE_URL = 'wss://api.fish.audio/v1/realtime';
const DEFAULT_MODEL: RealtimeModels = 'realtime-1-mini';
const REFUSALS: Record<number, string> = {
  401: 'the API key is missing or invalid',
  402: 'not enough API credit, or the API key reached its spend limit',
  403: 'the API key does not have access',
};

/** @public */
export interface RealtimeModelOptions {
  model?: RealtimeModels | string;
  voice?: string;
  /** BCP-47 language tag or language name. Omit to detect each sentence. */
  language?: string;
  clock?: RealtimeClock;
  inputTranscription?: boolean;
  turnDetection?: realtime.TurnDetectionType | null;
  apiKey?: string;
  baseURL?: string;
  /** Milliseconds before recycling the connection. `null` disables recycling. */
  maxSessionDuration?: number | null;
  connOptions?: APIConnectOptions;
}

/** Fish Audio Realtime API model, ready to pass to `AgentSession`. @public */
export class RealtimeModel extends realtime.RealtimeModel {
  /** @internal */
  readonly fishLanguage?: string;
  /** @internal */
  readonly fishClock: RealtimeClock;

  constructor(options: RealtimeModelOptions = {}) {
    const apiKey = options.apiKey || process.env.FISH_API_KEY;
    if (!apiKey) {
      throw new Error(
        'The apiKey option must be set either by passing apiKey or by setting the FISH_API_KEY environment variable',
      );
    }

    const inputTranscription = options.inputTranscription ?? true;
    super({
      model: options.model ?? DEFAULT_MODEL,
      voice: options.voice ?? FISH_DEFAULT_VOICE,
      apiKey,
      baseURL: options.baseURL ?? FISH_REALTIME_BASE_URL,
      modalities: ['audio', 'text'],
      inputAudioTranscription: fishInputTranscription(inputTranscription),
      turnDetection:
        options.turnDetection === undefined ? fishDefaultTurnDetection() : options.turnDetection,
      maxSessionDuration: options.maxSessionDuration ?? null,
      connOptions: options.connOptions ?? DEFAULT_API_CONNECT_OPTIONS,
    });
    this.fishLanguage =
      options.language === undefined ? undefined : normalizeLanguage(options.language);
    this.fishClock = options.clock ?? 'wall';
    applyFishCapabilities(this, { turnDetectionGiven: options.turnDetection !== undefined });
  }

  override label(): string {
    return 'fishaudio.RealtimeModel';
  }

  override session(options?: llm.RealtimeSessionOptions): RealtimeSession {
    return new RealtimeSession(this, options);
  }
}

/** A session on the Fish Audio Realtime API. @public */
export class RealtimeSession extends FishRealtimeSession {
  protected get fishClock(): RealtimeClock {
    return (this.realtimeModel as RealtimeModel).fishClock;
  }

  protected get fishLanguage(): string | undefined {
    return (this.realtimeModel as RealtimeModel).fishLanguage;
  }

  protected override async createWsConn(): Promise<WebSocket> {
    const opts = this.realtimeOptions;
    const url = realtime.processBaseURL({
      baseURL: opts.baseURL,
      model: opts.model,
      isAzure: false,
    });
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, {
        headers: { Authorization: `Bearer ${opts.apiKey}`, 'User-Agent': USER_AGENT },
      });
      let waiting = true;
      const fail = (error: Error) => {
        if (!waiting) return;
        waiting = false;
        clearTimeout(timeout);
        reject(error);
      };
      const timeout = setTimeout(() => {
        fail(new APITimeoutError({ message: 'Fish Audio Realtime API connection timed out' }));
        ws.terminate();
      }, opts.connOptions.timeoutMs);
      ws.once('open', () => {
        if (!waiting) return;
        waiting = false;
        clearTimeout(timeout);
        resolve(ws);
      });
      ws.once('unexpected-response', (_request, response: IncomingMessage) => {
        const statusCode = response.statusCode ?? -1;
        const reason = REFUSALS[statusCode];
        const code = response.headers['x-fish-error-code'];
        fail(
          new APIStatusError({
            message: reason
              ? `Fish Audio Realtime API refused the connection: ${reason} (${String(code)})`
              : `Fish Audio Realtime API refused the connection: ${statusCode}`,
            options: {
              statusCode,
              body: reason ? { code: typeof code === 'string' ? code : null } : null,
              retryable: reason === undefined,
            },
          }),
        );
        ws.terminate();
      });
      ws.once('error', (error) =>
        fail(
          new APIConnectionError({
            message: `Fish Audio Realtime API connection failed: ${error.message}`,
          }),
        ),
      );
      ws.once('close', () =>
        fail(new APIConnectionError({ message: 'Fish Audio Realtime API connection closed' })),
      );
    });
  }
}
