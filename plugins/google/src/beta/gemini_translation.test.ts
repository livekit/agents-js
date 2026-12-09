// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type * as genai from '@google/genai';
import { DEFAULT_API_CONNECT_OPTIONS, beta } from '@livekit/agents';
import { AudioFrame } from '@livekit/rtc-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GeminiTranslationModel,
  type GeminiTranslationModels,
  _isSetupError,
} from './gemini_translation.js';

interface ConnectCall {
  model: string;
  config: genai.LiveConnectConfig;
  callbacks: genai.LiveCallbacks;
  session: FakeLiveSession;
}

const { live } = vi.hoisted(() => ({
  live: {
    connections: [] as ConnectCall[],
    clientOptions: [] as genai.GoogleGenAIOptions[],
    handshakeErrors: [] as Error[],
    callbackErrors: [] as Error[],
  },
}));

class FakeLiveSession {
  readonly sent: genai.LiveSendRealtimeInputParameters[] = [];
  failSends = false;

  constructor(readonly callbacks: genai.LiveCallbacks) {}

  sendRealtimeInput(input: genai.LiveSendRealtimeInputParameters): void {
    if (this.failSends) throw new Error('connection reset');
    this.sent.push(input);
  }

  emit(serverContent: genai.LiveServerContent): void {
    this.callbacks.onmessage?.({ serverContent } as genai.LiveServerMessage);
  }

  goAway(): void {
    this.callbacks.onmessage?.({ goAway: {} } as genai.LiveServerMessage);
  }

  drop(code = 1011): void {
    this.callbacks.onclose?.({ code, reason: 'connection lost' } as CloseEvent);
  }

  async close(): Promise<void> {}
}

vi.mock('@google/genai', async (importOriginal) => {
  const actual = await importOriginal<typeof genai>();
  return {
    ...actual,
    GoogleGenAI: class {
      constructor(options: genai.GoogleGenAIOptions) {
        live.clientOptions.push(options);
      }

      live = {
        connect: async ({
          model,
          config,
          callbacks,
        }: {
          model: string;
          config: genai.LiveConnectConfig;
          callbacks: genai.LiveCallbacks;
        }) => {
          const error = live.handshakeErrors.shift();
          if (error) throw error;
          // Like the real SDK, report a failed handshake through the callbacks and leave
          // `connect()` pending forever.
          const callbackError = live.callbackErrors.shift();
          if (callbackError) {
            queueMicrotask(() => callbacks.onerror?.({ error: callbackError } as ErrorEvent));
            return new Promise<never>(() => {});
          }
          const session = new FakeLiveSession(callbacks);
          live.connections.push({ model, config, callbacks, session });
          callbacks.onopen?.();
          return session;
        },
      };
    },
  };
});

function model(options: Partial<ConstructorParameters<typeof GeminiTranslationModel>[0]> = {}) {
  return new GeminiTranslationModel({
    targetLanguage: 'es',
    apiKey: 'test',
    vertexai: false,
    ...options,
  });
}

function pcm(duration: number, fill: number): Buffer {
  const samples = Math.floor(16000 * duration);
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) data.writeInt16LE(fill, i * 2);
  return data;
}

function frame(duration: number, fill: number, sampleRate = 16000): AudioFrame {
  const samples = Math.floor(sampleRate * duration);
  return new AudioFrame(new Int16Array(samples).fill(fill), sampleRate, 1, samples);
}

async function waitFor(predicate: () => boolean, timeout = 2000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeout) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function sentBytes(session: FakeLiveSession): Buffer[] {
  return session.sent.map((input) => Buffer.from(input.audio!.data!, 'base64'));
}

describe('Gemini Live translation', () => {
  beforeEach(() => {
    live.connections = [];
    live.clientOptions = [];
    live.handshakeErrors = [];
    live.callbackErrors = [];
    Reflect.deleteProperty(process.env, 'GOOGLE_GENAI_API_VERSION');
  });

  afterEach(() => {
    Reflect.deleteProperty(process.env, 'GOOGLE_GENAI_API_VERSION');
  });

  it('connects with its translation and transcription config', async () => {
    const session = model({ echoTargetLanguage: true }).session();
    await waitFor(() => live.connections.length === 1);
    const config = live.connections[0]!.config;
    expect(config.translationConfig).toEqual({
      targetLanguageCode: 'es',
      echoTargetLanguage: true,
    });
    expect(config.inputAudioTranscription).toEqual({});
    expect(config.outputAudioTranscription).toEqual({});
    await session.close();
  });

  it.each<GeminiTranslationModels>([
    'gemini-3.5-live-translate-preview',
    'gemini-4-live-translate',
  ])('passes the chosen model to live.connect: %s', async (chosenModel) => {
    const session = model({ model: chosenModel }).session();
    await waitFor(() => live.connections.length === 1);
    expect(live.connections.map((connection) => connection.model)).toEqual([chosenModel]);
    await session.close();
  });

  it('can turn transcription off', () => {
    const translation = model({ inputAudioTranscription: null });
    expect(translation.capabilities.inputTranscription).toBe(false);
    expect(translation.capabilities.outputTranscription).toBe(true);
  });

  it('resamples and chunks input audio into 100ms 16kHz blobs', async () => {
    const session = model().session();
    await waitFor(() => live.connections.length === 1);
    session.pushAudio(frame(0.2, 1, 48000));
    session.pushAudio(frame(0.2, 1, 48000));
    await waitFor(() => live.connections[0]!.session.sent.length >= 3);
    const sent = live.connections[0]!.session.sent;
    expect(sent.every((input) => input.audio?.mimeType === 'audio/pcm;rate=16000')).toBe(true);
    expect(
      sent.every((input) => Buffer.from(input.audio!.data!, 'base64').byteLength === 3200),
    ).toBe(true);
    await session.close();
  });

  it('marks translated audio complete on generation complete', async () => {
    const session = model().session();
    await waitFor(() => live.connections.length === 1);
    const audio = Buffer.alloc(480 * 2, 2).toString('base64');
    live.connections[0]!.session.emit({
      modelTurn: { parts: [{ inlineData: { data: audio, mimeType: 'audio/pcm' } }] },
    });
    live.connections[0]!.session.emit({ generationComplete: true });

    const reader = session.audioStream.getReader();
    const first = (await reader.read()).value!;
    const second = (await reader.read()).value!;
    expect(first).not.toBeInstanceOf(beta.translation.OutputSpeechStopped);
    if (!(first instanceof beta.translation.OutputSpeechStopped)) {
      expect(first.frame.samplesPerChannel).toBe(480);
      expect(first.frame.sampleRate).toBe(24000);
      expect(first.language).toBe('es');
    }
    expect(second).toBeInstanceOf(beta.translation.OutputSpeechStopped);
    reader.releaseLock();
    await session.close();
  });

  it('ends transcripts when finished or quiet', async () => {
    const session = model({ transcriptSegmentTimeout: 20 }).session();
    const heard: beta.translation.InputTranscript[] = [];
    const spoken: beta.translation.OutputTranscript[] = [];
    session.on('input_transcript', (event) => heard.push(event));
    session.on('output_transcript', (event) => spoken.push(event));
    await waitFor(() => live.connections.length === 1);
    live.connections[0]!.session.emit({
      inputTranscription: { text: ' hello', languageCode: 'en' },
    });
    live.connections[0]!.session.emit({
      inputTranscription: { text: ' there', finished: true },
      outputTranscription: { text: 'hola' },
    });
    await waitFor(() => heard.length === 3 && spoken.length === 2);
    expect(heard).toEqual([
      { text: 'hello', isFinal: false, language: 'en' },
      { text: 'hello there', isFinal: false, language: 'en' },
      { text: 'hello there', isFinal: true, language: 'en' },
    ]);
    expect(spoken).toEqual([
      { text: 'hola', isFinal: false, language: 'es' },
      { text: '', isFinal: true, language: 'es' },
    ]);
    await session.close();
  });

  it('retargets by reconnecting and preserves each connection output language', async () => {
    const session = model().session();
    await waitFor(() => live.connections.length === 1);
    const reader = session.audioStream.getReader();
    const audio = Buffer.alloc(960, 2).toString('base64');
    live.connections[0]!.session.emit({ modelTurn: { parts: [{ inlineData: { data: audio } }] } });
    const first = (await reader.read()).value!;
    session.updateOptions({ targetLanguage: 'fr' });
    await waitFor(() => live.connections.length === 2);
    expect(live.connections[1]!.config.translationConfig?.targetLanguageCode).toBe('fr');
    live.connections[1]!.session.emit({ modelTurn: { parts: [{ inlineData: { data: audio } }] } });
    expect((await reader.read()).value).toBeInstanceOf(beta.translation.OutputSpeechStopped);
    const second = (await reader.read()).value!;
    expect('language' in first && first.language).toBe('es');
    expect('language' in second && second.language).toBe('fr');
    reader.releaseLock();
    await session.close();
  });

  it('reconnects without an error on go-away', async () => {
    const session = model().session();
    const errors: beta.translation.TranslationModelError[] = [];
    session.on('error', (error) => errors.push(error));
    await waitFor(() => live.connections.length === 1);
    live.connections[0]!.session.goAway();
    await waitFor(() => live.connections.length === 2);
    expect(errors).toEqual([]);
    await session.close();
  });

  it('retries a dropped connection and then gives up', async () => {
    const session = model({
      connOptions: { ...DEFAULT_API_CONNECT_OPTIONS, maxRetry: 1, retryIntervalMs: 0 },
    }).session();
    const errors: beta.translation.TranslationModelError[] = [];
    session.on('error', (error) => errors.push(error));
    await waitFor(() => live.connections.length === 1);
    live.connections[0]!.session.drop();
    await waitFor(() => live.connections.length === 2);
    expect(errors[0]?.recoverable).toBe(true);
    live.connections[1]!.session.drop();
    await waitFor(() => errors.length === 2);
    expect(errors[1]?.recoverable).toBe(false);
    expect((await session.audioStream.getReader().read()).done).toBe(true);
    await session.close();
  });

  it('replays audio whose send failed on the next connection', async () => {
    const session = model({
      connOptions: { ...DEFAULT_API_CONNECT_OPTIONS, retryIntervalMs: 0 },
    }).session();
    await waitFor(() => live.connections.length === 1);
    live.connections[0]!.session.failSends = true;
    session.pushAudio(frame(0.1, 3));
    await waitFor(
      () => live.connections.length === 2 && live.connections[1]!.session.sent.length > 0,
    );
    expect(sentBytes(live.connections[1]!.session)).toEqual([pcm(0.1, 3)]);
    await session.close();
  });

  it('sends the tail shorter than one chunk while closing', async () => {
    const session = model().session();
    await waitFor(() => live.connections.length === 1);
    session.pushAudio(frame(0.08, 4));
    await session.close();
    expect(sentBytes(live.connections[0]!.session)).toEqual([pcm(0.08, 4)]);
  });

  it('keeps the old sample-rate tail when the rate changes', async () => {
    const session = model().session();
    await waitFor(() => live.connections.length === 1);
    session.pushAudio(frame(0.01, 1, 48000));
    session.pushAudio(frame(0.09, 6));
    await session.close();
    expect(
      sentBytes(live.connections[0]!.session).reduce((n, data) => n + data.byteLength, 0),
    ).toBe(3200);
  });

  it('retries transient setup failures but not rejected setup', async () => {
    live.handshakeErrors.push(new Error('network down'));
    const retrying = model({
      connOptions: { ...DEFAULT_API_CONNECT_OPTIONS, retryIntervalMs: 0 },
    }).session();
    const retryErrors: beta.translation.TranslationModelError[] = [];
    retrying.on('error', (error) => retryErrors.push(error));
    await waitFor(() => live.connections.length === 1);
    expect(retryErrors.map((error) => error.recoverable)).toEqual([true]);
    await retrying.close();

    live.connections = [];
    const rejected = Object.assign(new Error('invalid argument'), { status: 1007 });
    live.handshakeErrors.push(rejected);
    const terminal = model().session();
    const terminalErrors: beta.translation.TranslationModelError[] = [];
    terminal.on('error', (error) => terminalErrors.push(error));
    await waitFor(() => terminalErrors.length === 1);
    expect(terminalErrors[0]!.recoverable).toBe(false);
    expect(live.connections).toEqual([]);
    await terminal.close();
  });

  it('fails setup when the handshake is rejected through callbacks while connect is pending', async () => {
    live.callbackErrors.push(Object.assign(new Error('expired api key'), { status: 403 }));
    const session = model().session();
    const errors: beta.translation.TranslationModelError[] = [];
    session.on('error', (error) => errors.push(error));
    await waitFor(() => errors.length === 1);
    expect(errors[0]!.recoverable).toBe(false);
    await session.close();
  });

  it('closes while connect is still pending', async () => {
    live.callbackErrors.push(new Error('never reported'));
    const session = model({
      connOptions: { ...DEFAULT_API_CONNECT_OPTIONS, maxRetry: 0 },
    }).session();
    await session.close();
  });

  it('does not spin when closed during setup with audio queued', async () => {
    live.callbackErrors.push(new Error('never reported'));
    const session = model({
      connOptions: { ...DEFAULT_API_CONNECT_OPTIONS, timeoutMs: 60000 },
    }).session();
    session.pushAudio(frame(0.1, 1));
    await expect(
      Promise.race([
        session.close(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('close hung')), 1000)),
      ]),
    ).resolves.toBeUndefined();
  });

  it('downmixes stereo input to mono before resampling', async () => {
    const session = model().session();
    await waitFor(() => live.connections.length === 1);
    const samples = 1600;
    const data = new Int16Array(samples * 2);
    for (let i = 0; i < samples; i++) {
      data[i * 2] = 1000;
      data[i * 2 + 1] = 3000;
    }
    session.pushAudio(new AudioFrame(data, 16000, 2, samples));
    await session.close();
    const bytes = Buffer.concat(sentBytes(live.connections[0]!.session));
    expect(bytes.byteLength).toBe(samples * 2);
    expect(bytes.readInt16LE(0)).toBe(2000);
  });

  it('honours an explicit vertexai=false over the environment', async () => {
    process.env.GOOGLE_GENAI_USE_VERTEXAI = 'true';
    try {
      const session = model({ vertexai: false }).session();
      await waitFor(() => live.clientOptions.length === 1);
      expect(live.clientOptions[0]!.enterprise).toBe(false);
      await session.close();
    } finally {
      Reflect.deleteProperty(process.env, 'GOOGLE_GENAI_USE_VERTEXAI');
    }
  });

  it.each([
    [429, false],
    [499, false],
    [400, true],
    [403, true],
    [503, false],
    [1007, true],
  ])('classifies setup status %i', (status, expected) => {
    expect(_isSetupError(Object.assign(new Error('setup failed'), { status }))).toBe(expected);
  });

  it.each([
    [false, undefined, undefined, 'v1beta'],
    [false, { timeout: 5000 }, undefined, 'v1beta'],
    [false, { apiVersion: 'v1alpha' }, undefined, 'v1alpha'],
    [false, { apiVersion: 'v1beta' }, 'v1alpha', 'v1beta'],
    [false, undefined, 'v1alpha', undefined],
    [false, { apiVersion: '' }, undefined, 'v1beta'],
    [true, undefined, undefined, undefined],
  ] as const)(
    'uses the API version that serves translation %#',
    async (vertexai, httpOptions, envVersion, expected) => {
      if (envVersion) Reflect.set(process.env, 'GOOGLE_GENAI_API_VERSION', envVersion);
      const session = model({
        vertexai,
        project: vertexai ? 'test-project' : undefined,
        httpOptions: httpOptions ? { ...httpOptions } : undefined,
      }).session();
      await waitFor(() => live.clientOptions.length === 1);
      expect(live.clientOptions[0]!.httpOptions?.apiVersion).toBe(expected);
      expect(live.clientOptions[0]!.httpOptions?.headers).toHaveProperty('x-goog-api-client');
      expect(httpOptions && 'headers' in httpOptions).toBeFalsy();
      await session.close();
    },
  );

  it('drops punctuation trailing past quiet but keeps transcript-owned punctuation', async () => {
    const session = model({ transcriptSegmentTimeout: 20 }).session();
    const finals: string[] = [];
    session.on('input_transcript', (event) => {
      if (event.isFinal) finals.push(event.text);
    });
    await waitFor(() => live.connections.length === 1);
    live.connections[0]!.session.emit({ inputTranscription: { text: 'where is the restroom' } });
    await waitFor(() => finals.length === 1);
    live.connections[0]!.session.emit({
      inputTranscription: { text: '? What are you saying?', finished: true },
    });
    live.connections[0]!.session.emit({
      inputTranscription: { text: '.NET is available', finished: true },
    });
    live.connections[0]!.session.emit({ inputTranscription: { text: '... and so on' } });
    await waitFor(() => finals.length === 4);
    expect(finals).toEqual([
      'where is the restroom',
      'What are you saying?',
      '.NET is available',
      '... and so on',
    ]);
    await session.close();
  });
});
