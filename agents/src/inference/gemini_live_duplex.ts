// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { IncomingMessage } from 'node:http';
import { APIStatusError } from '../_exceptions.js';
import {
  GeminiLiveDuplexModel as BaseGeminiLiveDuplexModel,
  GeminiLiveDuplexSession as BaseGeminiLiveDuplexSession,
  type GeminiLiveDuplexImageEncodeOptions,
  type GeminiLiveDuplexThinkingLevel,
} from '../llm/gemini_live_duplex.js';
import { RealtimeError } from '../llm/realtime.js';
import { type ToolContext, isProviderTool } from '../llm/tool_context.js';
import type { APIConnectOptions } from '../types.js';
import type { GoogleDuplexModels } from './duplex.js';
import {
  type AnyString,
  INFERENCE_PROVIDER_HEADER,
  buildMetadataHeaders,
  createAccessToken,
  getDefaultInferenceUrl,
  resolveCredentials,
} from './utils.js';

export type {
  GeminiLiveDuplexImageEncodeOptions,
  GeminiLiveDuplexThinkingLevel,
} from '../llm/gemini_live_duplex.js';

export interface GeminiLiveDuplexModelOptions<
  TModel extends GoogleDuplexModels | AnyString = GoogleDuplexModels | AnyString,
> {
  /** Provider-prefixed Gemini Live Duplex model. */
  model: TModel;
  /**
   * @deprecated Provider pinning will no longer be supported on March 1, 2027.
   * Omit this option to let LiveKit route requests and use fallback providers.
   */
  provider?: string;
  baseURL?: string;
  apiKey?: string;
  apiSecret?: string;
  /** Prebuilt voice such as Kore or Puck. The server default is Fola. */
  voice?: string;
  /** Spoken language; only en-US is supported. */
  language?: string;
  /** Depth of the bundled background reasoning model. */
  thinkingLevel?: GeminiLiveDuplexThinkingLevel;
  /** How video frames are resized and encoded to JPEG before sending. */
  imageEncodeOptions?: GeminiLiveDuplexImageEncodeOptions;
  connOptions?: APIConnectOptions & { livenessTimeoutMs?: number };
}

interface InferenceOptions {
  model: string;
  provider?: string;
  apiKey: string;
  apiSecret: string;
}

/** Gemini Live Duplex full-duplex voice model, served through LiveKit Inference. */
export class GeminiLiveDuplexModel<
  TModel extends GoogleDuplexModels | AnyString = GoogleDuplexModels | AnyString,
> extends BaseGeminiLiveDuplexModel {
  /** @internal */
  readonly _inferenceOptions: InferenceOptions;

  constructor(options: GeminiLiveDuplexModelOptions<TModel>) {
    if (!options.model.includes('/')) {
      throw new Error("model must be provider-prefixed, for example 'google/gemini-live-duplex-1'");
    }
    const credentials = resolveCredentials(options.apiKey, options.apiSecret);
    super({
      model: options.model.slice(options.model.indexOf('/') + 1),
      baseURL: interactionsURL(options.baseURL || getDefaultInferenceUrl()),
      ...(options.voice !== undefined ? { voice: options.voice } : {}),
      ...(options.language !== undefined ? { language: options.language } : {}),
      ...(options.thinkingLevel !== undefined ? { thinkingLevel: options.thinkingLevel } : {}),
      ...(options.imageEncodeOptions !== undefined
        ? { imageEncodeOptions: options.imageEncodeOptions }
        : {}),
      ...(options.connOptions !== undefined ? { connOptions: options.connOptions } : {}),
    });
    this._inferenceOptions = {
      model: options.model,
      provider: options.provider,
      apiKey: credentials.apiKey,
      apiSecret: credentials.apiSecret,
    };
  }

  static fromModelString(model: string): GeminiLiveDuplexModel {
    return new GeminiLiveDuplexModel({ model });
  }

  override get model(): string {
    return this._inferenceOptions.model;
  }

  override get provider(): string {
    return 'livekit';
  }

  override label(): string {
    return 'inference.GeminiLiveDuplexModel';
  }

  override session(): GeminiLiveDuplexSession {
    return new GeminiLiveDuplexSession(this);
  }
}

export class GeminiLiveDuplexSession extends BaseGeminiLiveDuplexSession {
  private readonly inferenceModel: GeminiLiveDuplexModel;

  constructor(model: GeminiLiveDuplexModel) {
    super(model);
    this.inferenceModel = model;
  }

  protected override async createWsUrlAndHeaders() {
    const options = this.inferenceModel._inferenceOptions;
    const url = new URL(this.inferenceModel._opts.baseURL);
    url.searchParams.set('model', options.model);
    const headers = buildMetadataHeaders();
    headers.Authorization = `Bearer ${await createAccessToken(options.apiKey, options.apiSecret)}`;
    if (options.provider) headers[INFERENCE_PROVIDER_HEADER] = options.provider;
    return { url, headers };
  }

  protected override createWsHandshakeError(response: IncomingMessage): APIStatusError {
    const statusCode = response.statusCode ?? -1;
    const quotaMessage = header(response, 'x-livekit-inference-quota-message');
    const category = header(response, 'x-livekit-inference-quota-category');
    const shouldRetry = header(response, 'x-should-retry');
    return new APIStatusError({
      message: quotaMessage || `Unexpected server response: ${statusCode}`,
      options: {
        statusCode,
        requestId: header(response, 'x-request-id'),
        body: category ? { category } : undefined,
        retryable: shouldRetry?.trim().toLowerCase() !== 'false',
      },
    });
  }

  override async _updateTools(tools: ToolContext): Promise<void> {
    const hosted = tools
      .flatten()
      .filter(isProviderTool)
      .map((tool) => tool.id)
      .sort();
    if (hosted.length) {
      throw new RealtimeError(
        `LiveKit Inference does not run hosted tools on Gemini Live Duplex, so the model can never call ${hosted.join(
          ', ',
        )}. Use function tools, or the Google plugin's GeminiLiveDuplexModel directly.`,
      );
    }
    await super._updateTools(tools);
  }
}

function interactionsURL(baseURL: string): string {
  const url = new URL(baseURL);
  url.protocol =
    url.protocol === 'https:' ? 'wss:' : url.protocol === 'http:' ? 'ws:' : url.protocol;
  url.pathname = url.pathname.replace(/\/$/, '');
  if (!url.pathname.endsWith('/interactions/live')) url.pathname += '/interactions/live';
  url.search = '';
  url.hash = '';
  return url.toString();
}

function header(response: IncomingMessage, name: string): string | undefined {
  const value = response.headers[name];
  return Array.isArray(value) ? value[0] : value;
}
