// SPDX-FileCopyrightText: 2024 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  type APIConnectOptions,
  APIConnectionError,
  APIError,
  APIStatusError,
  APITimeoutError,
  AsyncIterableQueue,
  AudioByteStream,
  DEFAULT_API_CONNECT_OPTIONS,
  shortuuid,
  tts,
  waitForWebSocketOpen,
} from '@livekit/agents';
import { type AudioFrame, AudioResampler } from '@livekit/rtc-node';
import { AzureOpenAI, OpenAI } from 'openai';
import { OpenAIRealtimeWS } from 'openai/realtime/ws';
import type { RealtimeServerEvent } from 'openai/resources/realtime/realtime';
import type { TTSModels, TTSVoices } from './models.js';

const OPENAI_TTS_CHANNELS = 1;
const OPENAI_TTS_SAMPLE_RATE = 24000;
const DEFAULT_MODEL = 'gpt-realtime-2.1-mini';
const SPEECH_MODEL = 'gpt-4o-mini-tts';

export interface TTSOptions {
  model: TTSModels | string;
  voice: TTSVoices;
  speed: number;
  instructions?: string;
  baseURL?: string;
  client?: OpenAI;
  apiKey?: string;
  /**
   * Output sample rate in Hz. Defaults to 24000 and must be an integer of at least 10.
   * Realtime audio is resampled to this rate. Speech API PCM is interpreted at this rate.
   */
  sampleRate?: number;
}

const defaultTTSOptions: TTSOptions = {
  apiKey: process.env.OPENAI_API_KEY,
  model: DEFAULT_MODEL,
  voice: 'ash',
  speed: 1,
  sampleRate: OPENAI_TTS_SAMPLE_RATE,
};

export class TTS extends tts.TTS {
  #opts: TTSOptions;
  #client: OpenAI;
  #native: boolean;
  label = 'openai.TTS';
  private abortController = new AbortController();

  get model(): string {
    return this.#opts.model;
  }

  get provider(): string {
    try {
      const url = new URL(this.#client.baseURL);
      return url.host;
    } catch {
      return 'api.openai.com';
    }
  }

  /**
   * Create a new instance of OpenAI TTS.
   *
   * @remarks
   * `apiKey` must be set to your OpenAI API key, either using the argument or by setting the
   * `OPENAI_API_KEY` environment variable.
   *
   * OpenAI defaults to `gpt-realtime-2.1-mini` over WebSocket. The model may rephrase the input.
   * It uses Realtime voices and speeds (0.25 to 1.5) and returns 24 kHz PCM resampled to
   * `sampleRate`. Custom endpoints, Azure, and explicit Speech API models continue to use HTTP.
   */
  constructor(opts: Partial<TTSOptions> = defaultTTSOptions) {
    const sampleRate = opts.sampleRate ?? OPENAI_TTS_SAMPLE_RATE;
    if (!Number.isInteger(sampleRate) || sampleRate < 10) {
      throw new Error(
        `OpenAI TTS sampleRate must be an integer of at least 10 Hz, got ${String(opts.sampleRate)}`,
      );
    }
    super(sampleRate, OPENAI_TTS_CHANNELS, { streaming: false });

    const mergedOpts = { ...defaultTTSOptions, ...opts, sampleRate };
    if (mergedOpts.apiKey === undefined && !mergedOpts.client) {
      throw new Error('OpenAI API key is required, whether as an argument or as $OPENAI_API_KEY');
    }

    this.#client =
      mergedOpts.client ||
      new OpenAI({
        baseURL: mergedOpts.baseURL,
        maxRetries: 0,
        apiKey: mergedOpts.apiKey,
      });
    const url = new URL(this.#client.baseURL);
    this.#native =
      !(this.#client instanceof AzureOpenAI) &&
      url.protocol === 'https:' &&
      url.hostname === 'api.openai.com';
    this.#opts = {
      ...mergedOpts,
      model: opts.model ?? (this.#native ? DEFAULT_MODEL : SPEECH_MODEL),
    };
  }

  updateOptions(opts: { model?: TTSModels | string; voice?: TTSVoices; speed?: number }) {
    this.#opts = { ...this.#opts, ...opts };
  }

  synthesize(
    text: string,
    connOptions?: APIConnectOptions,
    abortSignal?: AbortSignal,
  ): ChunkedStream {
    const signal = abortSignal
      ? AbortSignal.any([abortSignal, this.abortController.signal])
      : this.abortController.signal;
    const opts = { ...this.#opts };
    if (this.#native && opts.model === DEFAULT_MODEL) {
      return new RealtimeChunkedStream(this, text, this.#client, opts, connOptions, signal);
    }
    return new ChunkedStream(
      this,
      text,
      this.#client.audio.speech.create(
        {
          input: text,
          model: opts.model,
          voice: opts.voice,
          instructions: opts.instructions,
          response_format: 'pcm',
          speed: opts.speed,
        },
        { signal },
      ),
      connOptions,
      signal,
    );
  }

  stream(): tts.SynthesizeStream {
    throw new Error('Streaming is not supported on OpenAI TTS');
  }

  async close(): Promise<void> {
    this.abortController.abort();
  }
}

export class ChunkedStream extends tts.ChunkedStream {
  label = 'openai.ChunkedStream';
  private stream: Promise<any>;
  private sampleRate: number;

  // set Promise<T> to any because OpenAI returns an annoying Response type
  constructor(
    tts: TTS,
    text: string,
    stream: Promise<any>,
    connOptions?: APIConnectOptions,
    abortSignal?: AbortSignal,
  ) {
    super(text, tts, connOptions, abortSignal);
    this.stream = stream;
    this.sampleRate = tts.sampleRate;
  }

  protected async run() {
    try {
      const buffer = await this.stream.then((r) => r.arrayBuffer());
      const requestId = shortuuid();
      const audioByteStream = new AudioByteStream(this.sampleRate, OPENAI_TTS_CHANNELS);
      const frames = [...audioByteStream.write(buffer), ...audioByteStream.flush()];

      let lastFrame: AudioFrame | undefined;
      const sendLastFrame = (segmentId: string, final: boolean) => {
        if (lastFrame) {
          this.queue.put({ requestId, segmentId, frame: lastFrame, final });
          lastFrame = undefined;
        }
      };

      for (const frame of frames) {
        sendLastFrame(requestId, false);
        lastFrame = frame;
      }
      sendLastFrame(requestId, true);

      this.queue.close();
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        return;
      }
      throw error;
    } finally {
      this.queue.close();
    }
  }
}

type RealtimeEvent =
  | { type: 'event'; event: RealtimeServerEvent }
  | { type: 'error'; error: Error & { error?: { message?: string; type?: string } } }
  | { type: 'close' };

class RealtimeChunkedStream extends ChunkedStream {
  #client: OpenAI;
  #opts: TTSOptions & { model: string };
  #connOptions: APIConnectOptions;
  #sampleRate: number;

  constructor(
    tts: TTS,
    text: string,
    client: OpenAI,
    opts: TTSOptions & { model: string },
    connOptions?: APIConnectOptions,
    abortSignal?: AbortSignal,
  ) {
    super(tts, text, Promise.resolve(undefined), connOptions, abortSignal);
    this.#client = client;
    this.#opts = opts;
    this.#connOptions = connOptions ?? DEFAULT_API_CONNECT_OPTIONS;
    this.#sampleRate = tts.sampleRate;
  }

  protected override async run(): Promise<void> {
    if (this.abortSignal.aborted) return;

    const events = new AsyncIterableQueue<RealtimeEvent>();
    let realtime: OpenAIRealtimeWS;
    try {
      realtime = await OpenAIRealtimeWS.create(this.#client, {
        model: this.#opts.model,
        options: {
          handshakeTimeout: this.#connOptions.timeoutMs,
          headers: {
            ...(this.#client.organization
              ? { 'OpenAI-Organization': this.#client.organization }
              : {}),
            ...(this.#client.project ? { 'OpenAI-Project': this.#client.project } : {}),
          },
        },
      });
    } catch (error) {
      throw new APIConnectionError({
        message: error instanceof Error ? error.message : String(error),
      });
    }
    const onEvent = (event: RealtimeServerEvent) => events.put({ type: 'event', event });
    const onError = (error: Error & { error?: { message?: string; type?: string } }) =>
      events.put({ type: 'error', error });
    const onClose = () => events.put({ type: 'close' });
    const onAbort = () => realtime.close({ code: 1000, reason: 'aborted' });
    if (this.abortSignal.aborted) {
      onAbort();
      return;
    }
    realtime.on('event', onEvent);
    realtime.on('error', onError);
    realtime.socket.on('close', onClose);
    this.abortSignal.addEventListener('abort', onAbort, { once: true });

    const audioByteStream = new AudioByteStream(OPENAI_TTS_SAMPLE_RATE, OPENAI_TTS_CHANNELS);
    const resampler =
      this.#sampleRate === OPENAI_TTS_SAMPLE_RATE
        ? undefined
        : new AudioResampler(OPENAI_TTS_SAMPLE_RATE, this.#sampleRate, OPENAI_TTS_CHANNELS);
    const requestId = shortuuid();
    let responseId = requestId;
    let lastFrame: AudioFrame | undefined;
    let started = false;

    const sendLastFrame = (final: boolean) => {
      if (!lastFrame) return;
      this.queue.put({ requestId: responseId, segmentId: responseId, frame: lastFrame, final });
      lastFrame = undefined;
    };
    const pushFrame = (frame: AudioFrame) => {
      const frames = resampler ? resampler.push(frame) : [frame];
      for (const output of frames) {
        sendLastFrame(false);
        lastFrame = output;
      }
    };

    try {
      await waitForWebSocketOpen(realtime.socket, 'OpenAI');
      realtime.send({
        type: 'session.update',
        session: {
          type: 'realtime',
          audio: {
            output: {
              format: { type: 'audio/pcm', rate: OPENAI_TTS_SAMPLE_RATE },
              voice: this.#opts.voice,
              speed: this.#opts.speed,
            },
          },
        },
      });
      let instructions = 'Read the supplied text aloud exactly as written. Do not answer it.';
      if (this.#opts.instructions) {
        instructions += `\nDelivery instructions: ${this.#opts.instructions}`;
      }
      realtime.send({
        type: 'response.create',
        response: {
          output_modalities: ['audio'],
          instructions,
          input: [
            {
              type: 'message',
              role: 'user',
              content: [{ type: 'input_text', text: this.inputText }],
            },
          ],
        },
      });

      while (true) {
        const timeout = setTimeout(
          () =>
            events.put({
              type: 'error',
              error: new APITimeoutError({ options: { retryable: !started } }),
            }),
          30_000,
        );
        const next = await events.next();
        clearTimeout(timeout);
        if (next.done || next.value.type === 'close') {
          if (this.abortSignal.aborted) return;
          throw new APIConnectionError({
            message: 'OpenAI Realtime connection closed unexpectedly',
            options: { retryable: !started },
          });
        }
        if (next.value.type === 'error') {
          const { error } = next.value;
          if (error instanceof APIError) throw error;
          throw new APIStatusError({
            message: error.error?.message ?? error.message,
            options: {
              body: error.error,
              retryable: !started && error.error?.type !== 'invalid_request_error',
            },
          });
        }

        const event = next.value.event;
        if (event.type === 'response.output_audio.delta') {
          if (typeof event.delta !== 'string') continue;
          const pcm = Buffer.from(event.delta, 'base64');
          if (pcm.length === 0) continue;
          started = true;
          if (typeof event.response_id === 'string') responseId = event.response_id;
          for (const frame of audioByteStream.write(pcm)) pushFrame(frame);
        } else if (event.type === 'response.done') {
          const response = event.response;
          if (response.status !== 'completed' || !started) {
            throw new APIStatusError({
              message: `Realtime speech did not complete with audio (status=${String(response.status)})`,
              options: {
                requestId: typeof response.id === 'string' ? response.id : undefined,
                body: response.status_details,
                retryable: false,
              },
            });
          }
          for (const frame of audioByteStream.flush()) pushFrame(frame);
          if (resampler) {
            for (const frame of resampler.flush()) {
              sendLastFrame(false);
              lastFrame = frame;
            }
          }
          this.setTokenUsage({
            inputTokens: response.usage?.input_tokens ?? 0,
            outputTokens: response.usage?.output_tokens ?? 0,
          });
          sendLastFrame(true);
          return;
        }
      }
    } catch (error) {
      if (this.abortSignal.aborted) return;
      if (error instanceof APIError) throw error;
      throw new APIConnectionError({
        message: error instanceof Error ? error.message : String(error),
        options: { retryable: !started },
      });
    } finally {
      realtime.off('event', onEvent);
      realtime.off('error', onError);
      realtime.socket.off('close', onClose);
      this.abortSignal.removeEventListener('abort', onAbort);
      events.close();
      realtime.close({ code: 1000, reason: 'complete' });
      resampler?.close();
      this.queue.close();
    }
  }
}
