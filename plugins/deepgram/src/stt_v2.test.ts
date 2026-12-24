// SPDX-FileCopyrightText: 2025 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { log } from '@livekit/agents';
import { VAD } from '@livekit/agents-plugin-silero';
import { stt } from '@livekit/agents-plugins-test';
import { AudioFrame } from '@livekit/rtc-node';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { STTv2, type STTv2Options } from './stt_v2.js';

type TestSpeechStream = {
  updateOptions(opts: Partial<STTv2Options>): void;
  readonly _reconnectPending: boolean;
  _liveConfig(): Record<string, string | string[] | boolean>;
  close(): void;
};

function makeStream(opts: Partial<STTv2Options> = {}): TestSpeechStream {
  return new STTv2({ apiKey: 'test-api-key', ...opts }).stream() as unknown as TestSpeechStream;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Deepgram STTv2 connection options', () => {
  it.each([
    ['numerals', 'numerals', true],
    ['profanityFilter', 'profanity_filter', true],
    ['redact', 'redact', 'numbers'],
  ] as const)('reconnects when %s changes', (field, configField, value) => {
    const stream = makeStream();

    stream.updateOptions({ [field]: value });

    expect(stream._reconnectPending).toBe(true);
    expect(stream._liveConfig()[configField]).toBe(value);
    stream.close();
  });

  it('includes formatting fields in the connection config', () => {
    const stream = makeStream({
      numerals: true,
      profanityFilter: true,
      redact: 'aggressive_numbers',
    });

    expect(stream._liveConfig()).toMatchObject({
      numerals: true,
      profanity_filter: true,
      redact: 'aggressive_numbers',
    });
    stream.close();

    const defaultStream = makeStream();
    expect(defaultStream._liveConfig()).not.toHaveProperty('numerals');
    expect(defaultStream._liveConfig()).not.toHaveProperty('profanity_filter');
    expect(defaultStream._liveConfig()).not.toHaveProperty('redact');
    defaultStream.close();
  });
});

describe('Deepgram STTv2 language hints', () => {
  // Flux is the only model Deepgram accepts `language_hint` on: any other one is a 400 at
  // connect, so the option is kept but never sent.
  it('leaves the hint off the wire for a model that cannot take it', () => {
    const warnSpy = vi.spyOn(log(), 'warn');
    const stream = makeStream({ model: 'flux-general-en', languageHint: ['en', 'es'] });

    expect(stream._liveConfig()).not.toHaveProperty('language_hint');
    expect(warnSpy).toHaveBeenCalledExactlyOnceWith(
      { model: 'flux-general-en' },
      'ignoring `languageHint`: it is only supported by `flux-general-multi`',
    );
    stream.close();
  });

  it('sends the hint for flux-general-multi', () => {
    const warnSpy = vi.spyOn(log(), 'warn');
    const stream = makeStream({ model: 'flux-general-multi', languageHint: ['en', 'es'] });

    expect(stream._liveConfig().language_hint).toEqual(['en', 'es']);
    expect(warnSpy).not.toHaveBeenCalled();
    stream.close();
  });

  // The default model is flux-general-en, so a session with no hint at all is the common case:
  // warning there would name an option nobody set. The once-per-instance flag has to survive it
  // too, or the warning a caller should get for a hint they did set is spent before they set it.
  it('does not warn for a session with no hint', () => {
    const warnSpy = vi.spyOn(log(), 'warn');
    const provider = new STTv2({ apiKey: 'test-api-key' });
    const stream = provider.stream() as unknown as TestSpeechStream;

    expect(stream._liveConfig()).not.toHaveProperty('language_hint');
    expect(warnSpy).not.toHaveBeenCalled();
    stream.close();
  });

  it('warns once for a hint an update sets after a hint-free construction', () => {
    const warnSpy = vi.spyOn(log(), 'warn');
    const provider = new STTv2({ apiKey: 'test-api-key' });
    const stream = provider.stream() as unknown as TestSpeechStream;

    expect(warnSpy).not.toHaveBeenCalled();

    provider.updateOptions({ languageHint: ['en', 'es'] });

    expect(stream._liveConfig()).not.toHaveProperty('language_hint');
    expect(warnSpy).toHaveBeenCalledExactlyOnceWith(
      { model: 'flux-general-en' },
      'ignoring `languageHint`: it is only supported by `flux-general-multi`',
    );
    stream.close();
  });

  it('leaves a hint a later update sets for a model that cannot take it off the wire', () => {
    const warnSpy = vi.spyOn(log(), 'warn');
    const provider = new STTv2({ apiKey: 'test-api-key', model: 'flux-general-en' });
    const stream = provider.stream() as unknown as TestSpeechStream;

    provider.updateOptions({ languageHint: ['en', 'es'] });

    expect(stream._liveConfig()).not.toHaveProperty('language_hint');
    expect(warnSpy).toHaveBeenCalledExactlyOnceWith(
      { model: 'flux-general-en' },
      'ignoring `languageHint`: it is only supported by `flux-general-multi`',
    );
    stream.close();
  });

  it('keeps a hint an update sets for flux-general-multi', () => {
    const provider = new STTv2({ apiKey: 'test-api-key', model: 'flux-general-multi' });
    const stream = provider.stream() as unknown as TestSpeechStream;

    provider.updateOptions({ languageHint: ['en'] });

    expect(stream._liveConfig().language_hint).toEqual(['en']);
    stream.close();
  });

  it('never puts the hint on the live config of a model that cannot take it', () => {
    const stream = makeStream({ model: 'flux-general-en' });

    stream.updateOptions({ languageHint: ['en', 'es'] });

    expect(stream._liveConfig()).not.toHaveProperty('language_hint');
    stream.close();
  });

  // A model switch only ever reaches a stream as a delta, so a hint cleared from the provider's
  // options left the existing stream and a new one disagreeing about the same configuration.
  it('sends the hint again when the model leaves flux-general-multi and comes back', () => {
    const warnSpy = vi.spyOn(log(), 'warn');
    const provider = new STTv2({
      apiKey: 'test-api-key',
      model: 'flux-general-multi',
      languageHint: ['es'],
    });
    const stream = provider.stream() as unknown as TestSpeechStream;

    expect(stream._liveConfig().language_hint).toEqual(['es']);

    provider.updateOptions({ model: 'flux-general-en' });
    expect(stream._liveConfig()).not.toHaveProperty('language_hint');

    provider.updateOptions({ model: 'flux-general-multi' });
    expect(stream._liveConfig().language_hint).toEqual(['es']);

    // the same configuration on a brand-new stream, which reads the provider's options directly
    const newStream = provider.stream() as unknown as TestSpeechStream;
    expect(newStream._liveConfig().language_hint).toEqual(['es']);

    expect(warnSpy).toHaveBeenCalledExactlyOnceWith(
      { model: 'flux-general-en' },
      'ignoring `languageHint`: it is only supported by `flux-general-multi`',
    );

    stream.close();
    newStream.close();
  });
});

async function runFluxUsageStream({
  audioSeconds,
  endInput,
  closeDelayMs = 0,
}: {
  audioSeconds: number;
  endInput: boolean;
  closeDelayMs?: number;
}): Promise<number> {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  let audioChunks = 0;
  let closeStreamReceived = false;
  server.on('connection', (socket) => {
    socket.on('message', (data, isBinary) => {
      if (isBinary) {
        audioChunks++;
      } else if (data.toString().includes('CloseStream')) {
        closeStreamReceived = true;
        socket.close();
      }
    });
  });

  const provider = new STTv2({
    apiKey: 'test-key',
    sampleRate: 16_000,
    endpointUrl: `ws://127.0.0.1:${address.port}`,
  });
  const reported: number[] = [];
  provider.on('metrics_collected', (metrics) => reported.push(metrics.audioDurationMs / 1000));
  const stream = provider.stream();

  const originalClose = WebSocket.prototype.close;
  if (closeDelayMs > 0) {
    vi.spyOn(WebSocket.prototype, 'close').mockImplementation(function (
      this: WebSocket,
      code?: number,
      data?: string | Buffer,
    ) {
      setTimeout(() => originalClose.call(this, code, data), closeDelayMs);
    });
  }

  const samplesPerFrame = 160;
  const totalFrames = Math.floor(audioSeconds * 100);
  try {
    for (let i = 0; i < totalFrames; i++) {
      stream.pushFrame(new AudioFrame(new Int16Array(samplesPerFrame), 16_000, 1, samplesPerFrame));
    }
    const expectedChunks = Math.floor((audioSeconds * 1000) / 50);
    if (endInput) {
      stream.endInput();
      await vi.waitFor(() => expect(closeStreamReceived).toBe(true));
    } else {
      await vi.waitFor(() => expect(audioChunks).toBe(expectedChunks));
    }
  } finally {
    stream.close();
    if (closeDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, closeDelayMs + 50));
    await vi.waitFor(() => expect(reported.length).toBeGreaterThan(0));
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  return reported.reduce((total, duration) => total + duration, 0);
}

describe('Deepgram STTv2 usage', () => {
  it('reports unflushed audio when closed', async () => {
    const reported = await runFluxUsageStream({ audioSeconds: 3, endInput: false });
    expect(reported).toBeCloseTo(3, 1);
  });

  it('does not double count usage after endInput', async () => {
    const reported = await runFluxUsageStream({ audioSeconds: 3, endInput: true });
    expect(reported).toBeCloseTo(3, 1);
  });

  it('does not add audio during a slow close', async () => {
    const reported = await runFluxUsageStream({
      audioSeconds: 0.5,
      endInput: false,
      closeDelayMs: 1_000,
    });
    expect(reported).toBeCloseTo(0.5, 1);
  });
});

const hasDeepgramApiKey = Boolean(process.env.DEEPGRAM_API_KEY);

if (hasDeepgramApiKey) {
  describe('Deepgram STTv2 (Flux)', async () => {
    await stt(new STTv2(), await VAD.load(), { nonStreaming: false });
  });
} else {
  describe('Deepgram STTv2 (Flux)', () => {
    it.skip('requires DEEPGRAM_API_KEY', () => {});
  });
}
