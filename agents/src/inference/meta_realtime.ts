// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { WebSocket } from 'ws';
import type * as llm from '../llm/index.js';
import {
  RealtimeModel as CoreRealtimeModel,
  type RealtimeModelOptions as CoreRealtimeModelOptions,
  RealtimeSession as CoreRealtimeSession,
} from '../llm/meta_realtime/index.js';
import type { MetaRealtimeModels } from './realtime.js';
import {
  INFERENCE_PROVIDER_HEADER,
  buildMetadataHeaders,
  createAccessToken,
  getDefaultInferenceUrl,
  resolveCredentials,
} from './utils.js';

/** Options for Meta Muse Realtime Voice served through LiveKit Inference. */
export interface MetaRealtimeModelOptions
  extends Omit<CoreRealtimeModelOptions, 'accessToken' | 'apiKey' | 'model' | 'url'> {
  /** Provider-prefixed Muse model. */
  model?: MetaRealtimeModels;
  /** LiveKit API key. Defaults to `LIVEKIT_INFERENCE_API_KEY`, then `LIVEKIT_API_KEY`. */
  apiKey?: string;
  /** LiveKit API secret. Defaults to `LIVEKIT_INFERENCE_API_SECRET`, then `LIVEKIT_API_SECRET`. */
  apiSecret?: string;
  /** LiveKit Inference endpoint. Defaults to `LIVEKIT_INFERENCE_URL`. */
  baseURL?: string;
  /** Require a particular inference provider. */
  provider?: string;
}

interface InferenceOptions {
  provider?: string;
  apiKey: string;
  apiSecret: string;
}

/** Meta Muse Realtime Voice authenticated through LiveKit Inference. */
export class MetaRealtimeModel extends CoreRealtimeModel {
  /** @internal */ readonly _inferenceOptions: InferenceOptions;
  private readonly inferenceSessions = new Set<MetaRealtimeSession>();

  constructor(options: MetaRealtimeModelOptions = {}) {
    if ('accessToken' in options || 'url' in options) {
      throw new Error('LiveKit Inference supplies the Meta credential and URL');
    }
    const {
      model = 'meta/muse-realtime-voice-1.0',
      apiKey,
      apiSecret,
      baseURL,
      provider,
      ...modelOptions
    } = options;
    const credentials = resolveCredentials(apiKey, apiSecret);
    super({
      ...modelOptions,
      model: model.replace(/^meta\//, ''),
      accessToken: 'livekit-inference',
      url: inferenceURL(baseURL ?? getDefaultInferenceUrl()),
    });
    this._inferenceOptions = {
      provider,
      apiKey: credentials.apiKey,
      apiSecret: credentials.apiSecret,
    };
  }

  override get provider(): string {
    return 'livekit';
  }

  override label(): string {
    return 'inference.MetaRealtimeModel';
  }

  /** Create a hosted Muse model from its provider-prefixed model string. */
  static fromModelString(model: string): MetaRealtimeModel {
    return new MetaRealtimeModel({ model: model as MetaRealtimeModels });
  }

  override session(options?: llm.RealtimeSessionOptions): MetaRealtimeSession {
    const session = new MetaRealtimeSession(this, options);
    this.inferenceSessions.add(session);
    session.once('closed', () => this.inferenceSessions.delete(session));
    return session;
  }

  override updateOptions(options: { language?: string | null }): void {
    if (options.language === undefined) return;
    const language =
      options.language === null ? undefined : this.normalizeLanguage(options.language);
    for (const session of this.inferenceSessions) session.validateLanguage(language);
    this._options.session.language = language;
    for (const session of this.inferenceSessions) session.updateLanguage(language);
  }

  override async close(): Promise<void> {
    await Promise.all([...this.inferenceSessions].map((session) => session.close()));
    await super.close();
  }
}

/** A native Muse protocol session authenticated through LiveKit Inference. */
export class MetaRealtimeSession extends CoreRealtimeSession {
  private readonly inferenceModel: MetaRealtimeModel;

  constructor(model: MetaRealtimeModel, options?: llm.RealtimeSessionOptions) {
    super(model, options);
    this.inferenceModel = model;
  }

  protected override async webSocketHeaders(
    headers: Record<string, string>,
  ): Promise<Record<string, string>> {
    const { apiKey, apiSecret } = this.inferenceModel._inferenceOptions;
    const inferenceHeaders: Record<string, string> = {
      ...headers,
      ...buildMetadataHeaders(),
      Authorization: `Bearer ${await createAccessToken(apiKey, apiSecret, 3_600)}`,
    };
    const provider = this.inferenceModel._inferenceOptions.provider;
    if (provider) inferenceHeaders[INFERENCE_PROVIDER_HEADER] = provider;
    return inferenceHeaders;
  }

  protected override createWebSocket(url: string, headers: Record<string, string>): WebSocket {
    const target = new URL(url);
    target.searchParams.delete('session_id');
    target.searchParams.set('model', `meta/${this.inferenceModel.model}`);
    return new WebSocket(target, { headers });
  }
}

function inferenceURL(baseURL: string): string {
  const url = new URL(baseURL);
  url.protocol =
    url.protocol === 'https:' ? 'wss:' : url.protocol === 'http:' ? 'ws:' : url.protocol;
  url.pathname = `${url.pathname.replace(/\/$/, '')}/realtime`;
  return url.toString();
}
