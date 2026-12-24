// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  type APIConnectOptions,
  DEFAULT_API_CONNECT_OPTIONS,
  getBaseLanguage,
  tts,
} from '@livekit/agents';
import { BreezePool, Connection } from './connection.js';
import { synthesize } from './synthesis.js';

/** Settings for a Breeze bidirectional speech session. @public */
export interface TTSOptions {
  /** Saved Breeze voice ID. */
  voice: string;
  /** A bidirectional model ID. Defaults to breeze-tts-2.6. */
  model?: string;
  /** Optional language hint, e.g. "en". */
  language?: string;
  /** Speaking style. Omit to use the saved voice's style. */
  instructions?: string;
  /** Optional speech rate and volume multipliers. */
  voiceSettings?: { speed?: number; volume?: number };
  /** Defaults to BREEZE_API_KEY. */
  apiKey?: string;
  /** Breeze Developer API base URL. */
  baseURL?: string;
}

/** Streams speech from Breeze as the agent generates text. @public */
export class TTS extends tts.TTS {
  label = 'breezeblue.TTS';
  private readonly pool: BreezePool;
  private readonly opts: TTSOptions;

  constructor(options: TTSOptions) {
    super(24000, 1, { streaming: true });
    const { apiKey: key, ...opts } = options;
    const apiKey = key ?? process.env.BREEZE_API_KEY ?? process.env.BREEZEBLUE_API_KEY;
    if (!apiKey) throw new Error('Set BREEZE_API_KEY or pass apiKey');
    if (!options.voice?.trim()) throw new Error('A Breeze voice ID is required');
    if (options.model !== undefined && !options.model.trim())
      throw new Error('A Breeze model ID is required');
    this.opts = opts;
    this.pool = new BreezePool(async (timeout, signal) => {
      const voice = this.opts.voice;
      const conn = await Connection.connect(this.url(), apiKey, timeout, signal);
      // Pool invalidation cannot see a connection until its handshake completes.
      if (voice !== this.opts.voice) conn.close();
      return conn;
    });
  }

  override get model(): string {
    return this.opts.model ?? 'breeze-tts-2.6';
  }

  override get provider(): string {
    return 'BreezeBlue';
  }

  private url(): URL {
    const { voice, baseURL, voiceSettings, language } = this.opts;
    const url = new URL(baseURL ?? 'https://api.breeze.blue');
    if (url.protocol === 'https:') url.protocol = 'wss:';
    if (url.protocol === 'http:') url.protocol = 'ws:';
    url.pathname =
      url.pathname.replace(/\/$/, '') +
      '/v1/text-to-speech/' +
      encodeURIComponent(voice) +
      '/stream-input-bidi';
    url.searchParams.set('model_id', this.model);
    url.searchParams.set('enable_logging', 'false');
    if (language) url.searchParams.set('language_code', getBaseLanguage(language));
    if (voiceSettings?.speed !== undefined)
      url.searchParams.set('speed', String(voiceSettings.speed));
    if (voiceSettings?.volume !== undefined)
      url.searchParams.set('volume', String(voiceSettings.volume));
    return url;
  }

  /** Change the voice or style for subsequent requests. Pass an empty string to clear instructions. */
  updateOptions({
    voice,
    instructions,
  }: Pick<Partial<TTSOptions>, 'voice' | 'instructions'>): void {
    if (voice !== undefined && voice !== this.opts.voice) {
      if (!voice.trim()) throw new Error('A Breeze voice ID is required');
      this.opts.voice = voice;
      this.pool.invalidate();
    }
    if (instructions !== undefined) this.opts.instructions = instructions;
  }

  /** Synthesize a complete text input. */
  synthesize(
    text: string,
    connOptions?: APIConnectOptions,
    abortSignal?: AbortSignal,
  ): tts.ChunkedStream {
    return new ChunkedStream(
      this,
      this.pool,
      this.opts.instructions,
      text,
      connOptions,
      abortSignal,
    );
  }

  /** Synthesize text incrementally over a bidirectional WebSocket. */
  stream(options?: { connOptions?: APIConnectOptions }): tts.SynthesizeStream {
    return new SynthesizeStream(this, this.pool, this.opts.instructions, options?.connOptions);
  }

  /** Retire idle sockets without interrupting active turns. */
  override async releaseIdleConnections(): Promise<void> {
    await this.pool.releaseIdle();
  }

  /** Close the WebSocket pool. */
  override async close(): Promise<void> {
    await this.pool.close();
  }
}

class ChunkedStream extends tts.ChunkedStream {
  label = 'breezeblue.ChunkedStream';

  constructor(
    provider: TTS,
    private readonly pool: BreezePool,
    private readonly instructions: string | undefined,
    text: string,
    private readonly options: APIConnectOptions = DEFAULT_API_CONNECT_OPTIONS,
    signal?: AbortSignal,
  ) {
    super(text, provider, options, signal);
    if (signal?.aborted) this.abortController.abort();
  }

  protected async run(): Promise<void> {
    const text = this.inputText;
    await synthesize({
      pool: this.pool,
      instructions: this.instructions,
      options: this.options,
      signal: this.abortSignal,
      input: async function* () {
        yield text;
      },
      output: (audio) => this.queue.put(audio),
    });
  }
}

class SynthesizeStream extends tts.SynthesizeStream {
  label = 'breezeblue.SynthesizeStream';

  constructor(
    provider: TTS,
    private readonly pool: BreezePool,
    private readonly instructions: string | undefined,
    options?: APIConnectOptions,
  ) {
    super(provider, options);
  }

  private async *deltas(signal: AbortSignal) {
    while (true) {
      const item = await this.input.next({ signal });
      if (item.done) return;
      if (item.value === SynthesizeStream.FLUSH_SENTINEL) {
        yield null;
      } else {
        if (item.value.trim()) this.markStarted();
        yield item.value;
      }
    }
  }

  protected async run(): Promise<void> {
    await synthesize({
      pool: this.pool,
      instructions: this.instructions,
      options: this.connOptions,
      signal: this.abortSignal,
      input: (signal) => this.deltas(signal),
      onTurn: (id) => this.noteProviderRequestId(id),
      output: (audio) => this.queue.put(audio),
    });
  }
}
