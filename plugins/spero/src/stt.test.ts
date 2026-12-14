// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  APIConnectionError,
  APIError,
  APIStatusError,
  DEFAULT_API_CONNECT_OPTIONS,
  stt,
} from '@livekit/agents';
import { AudioFrame } from '@livekit/rtc-node';
import { once } from 'node:events';
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type WebSocket, WebSocketServer } from 'ws';
import { STT, _buildSperoSttWsUrl } from './stt.js';

const swallowExpectedRejection = (reason: unknown) => {
  if (reason instanceof APIError) return;
  throw reason;
};
beforeAll(() => process.on('unhandledRejection', swallowExpectedRejection));
afterAll(() => void process.off('unhandledRejection', swallowExpectedRejection));

const serversToClose: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(serversToClose.splice(0).map((close) => close()));
});

async function startWsServer(
  onConnection?: (ws: WebSocket, req: IncomingMessage) => void,
): Promise<{ wss: WebSocketServer; baseUrl: string }> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(wss, 'listening');
  const { port } = wss.address() as AddressInfo;
  if (onConnection) {
    wss.on('connection', onConnection);
  }
  serversToClose.push(async () => {
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  });
  return { wss, baseUrl: `http://127.0.0.1:${port}/v1` };
}

async function startHttpServer(
  handler: (req: IncomingMessage, body: Buffer, res: ServerResponse) => void,
): Promise<{ baseUrl: string }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => handler(req, Buffer.concat(chunks), res));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  serversToClose.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { baseUrl: `http://127.0.0.1:${port}/v1` };
}

function makeSilentFrame(durationMs = 100, sampleRate = 16000): AudioFrame {
  const samples = Math.floor((sampleRate * durationMs) / 1000);
  return new AudioFrame(new Int16Array(samples), sampleRate, 1, samples);
}

describe('Spero STT options and URL construction', () => {
  it('requires an API key', () => {
    const prev = process.env.SPERO_API_KEY;
    delete process.env.SPERO_API_KEY;
    try {
      expect(() => new STT()).toThrow('SPERO_API_KEY');
    } finally {
      if (prev !== undefined) process.env.SPERO_API_KEY = prev;
    }
  });

  it('uses expected defaults and capabilities', () => {
    const instance = new STT({ apiKey: 'test-key' });
    expect(instance.label).toBe('spero.STT');
    expect(instance.model).toBe('odesa-1-pro');
    expect(instance.provider).toBe('Spero');
    expect(instance.capabilities).toMatchObject({
      streaming: true,
      interimResults: true,
      manualFlush: true,
    });
  });

  it('validates parameter ranges', () => {
    expect(() => new STT({ apiKey: 'test-key', vadSilenceMs: 100 })).toThrow('vadSilenceMs');
    expect(() => new STT({ apiKey: 'test-key', vadSilenceMs: 3500 })).toThrow('vadSilenceMs');
    expect(() => new STT({ apiKey: 'test-key', partialMs: 100 })).toThrow('partialMs');
    expect(() => new STT({ apiKey: 'test-key', partialMs: 2500 })).toThrow('partialMs');
    expect(() => new STT({ apiKey: 'test-key', vadRms: 0.0001 })).toThrow('vadRms');
    expect(() => new STT({ apiKey: 'test-key', vadRms: 0.5 })).toThrow('vadRms');
    expect(() => new STT({ apiKey: 'test-key', maxTurnInS: 2.0 })).toThrow('maxTurnInS');
    expect(() => new STT({ apiKey: 'test-key', maxTurnInS: 31.0 })).toThrow('maxTurnInS');
    expect(
      () => new STT({ apiKey: 'test-key', transcriptionMode: 'invalid' as 'verbatim' }),
    ).toThrow('transcriptionMode');
  });

  it('builds WebSocket URL with exact query params and no api_key in URL', () => {
    const urlStr = _buildSperoSttWsUrl({
      apiKey: 'secret-token-never-in-url',
      baseUrl: 'https://api.spero.audio/v1',
      model: 'odesa-1-fast',
      language: 'auto',
      smartFormat: true,
      transcriptionMode: 'clean',
      vadSilenceMs: 500,
      partialMs: 250,
      vadRms: 0.015,
      maxTurnInS: 12.5,
      audioChunkDurationMs: 100,
      zeroDataRetention: true,
    });
    const parsed = new URL(urlStr);
    expect(parsed.protocol).toBe('wss:');
    expect(parsed.pathname).toBe('/v1/audio/stream');
    expect(parsed.searchParams.get('api_key')).toBeNull();
    expect(urlStr).not.toContain('secret-token-never-in-url');
    expect(parsed.searchParams.get('model')).toBe('odesa-1-fast');
    expect(parsed.searchParams.get('language')).toBe('auto');
    expect(parsed.searchParams.get('smart_format')).toBe('true');
    expect(parsed.searchParams.get('transcription_mode')).toBe('clean');
    expect(parsed.searchParams.get('vad_silence_ms')).toBe('500');
    expect(parsed.searchParams.get('partial_ms')).toBe('250');
    expect(parsed.searchParams.get('vad_rms')).toBe('0.015');
    expect(parsed.searchParams.get('max_turn_s')).toBe('12.5');
  });
});

describe('Spero STT WebSocket streaming', () => {
  it('streams PCM16 audio, sends Bearer & ZDR headers, handles flush/stop and partial/final/usage events', async () => {
    let seenHeaders: IncomingMessage['headers'] = {};
    let seenUrl = '';
    const binaryFrames: Buffer[] = [];
    const controlFrames: Array<{ type: string }> = [];

    const { baseUrl } = await startWsServer((ws, req) => {
      seenHeaders = req.headers;
      seenUrl = req.url ?? '';

      ws.send(JSON.stringify({ type: 'ready', session_id: 'sess_123' }));

      ws.on('message', (data: Buffer, isBinary: boolean) => {
        if (isBinary) {
          binaryFrames.push(Buffer.from(data));
          if (binaryFrames.length === 1) {
            ws.send(
              JSON.stringify({
                type: 'partial',
                text: 'hello',
                stable: 'hello',
                audio_s: 0.1,
                latency_ms: 45,
              }),
            );
          }
          return;
        }
        const ctrl = JSON.parse(data.toString()) as { type: string };
        controlFrames.push(ctrl);
        if (ctrl.type === 'flush') {
          ws.send(
            JSON.stringify({
              type: 'final',
              turn_id: 1,
              text: 'hello world',
              audio_s: 0.2,
              total_audio_s: 0.2,
              latency_ms: 60,
            }),
          );
          ws.send(JSON.stringify({ type: 'usage', audio_s: 0.2, total_audio_s: 0.2 }));
        } else if (ctrl.type === 'stop') {
          ws.send(JSON.stringify({ type: 'session_summary', total_audio_s: 0.2 }));
          ws.close(1000, 'done');
        }
      });
    });

    const spero = new STT({
      apiKey: 'spero-test-secret',
      baseUrl,
      model: 'odesa-1-mini',
      language: 'en',
      smartFormat: false,
      zeroDataRetention: true,
    });

    const metricsPromise = once(spero, 'metrics_collected') as Promise<
      [Parameters<stt.STTCallbacks['metrics_collected']>[0]]
    >;

    const stream = spero.stream({
      connOptions: { ...DEFAULT_API_CONNECT_OPTIONS, maxRetry: 0 },
    });

    stream.pushFrame(makeSilentFrame(100, 16000));
    stream.pushFrame(makeSilentFrame(100, 16000));
    stream.flush();
    stream.endInput();

    const events: stt.SpeechEvent[] = [];
    for await (const ev of stream) {
      events.push(ev);
    }

    expect(seenHeaders.authorization).toBe('Bearer spero-test-secret');
    expect(seenHeaders['x-data-retention']).toBe('zero');
    expect(seenUrl).toContain('model=odesa-1-mini');
    expect(seenUrl).toContain('smart_format=false');
    expect(seenUrl).not.toContain('api_key=');

    expect(binaryFrames.length).toBeGreaterThanOrEqual(2);
    expect(binaryFrames[0]!.subarray(0, 4).toString()).not.toBe('RIFF');
    expect(binaryFrames[0]!.byteLength).toBe(3200);

    expect(controlFrames).toEqual([{ type: 'flush' }, { type: 'stop' }]);

    expect(events.map((e) => e.type)).toEqual([
      stt.SpeechEventType.START_OF_SPEECH,
      stt.SpeechEventType.INTERIM_TRANSCRIPT,
      stt.SpeechEventType.FINAL_TRANSCRIPT,
      stt.SpeechEventType.END_OF_SPEECH,
      stt.SpeechEventType.RECOGNITION_USAGE,
    ]);
    expect(events[1]!.alternatives?.[0].text).toBe('hello');
    expect(events[2]!.alternatives?.[0].text).toBe('hello world');

    const [metrics] = await metricsPromise;
    expect(metrics.audioDurationMs).toBe(200);
    expect(metrics.metadata).toEqual({ modelProvider: 'Spero', modelName: 'odesa-1-mini' });
  });

  it('reconnects when server closes with code 1000 while input is still open', async () => {
    let attempts = 0;
    const { baseUrl } = await startWsServer((ws) => {
      attempts++;
      const attempt = attempts;
      ws.send(JSON.stringify({ type: 'ready', session_id: `sess_${attempt}` }));
      ws.on('message', (_data, isBinary) => {
        if (attempt === 1 && isBinary) {
          // Unexpected clean close before client sent stop
          ws.close(1000, 'idle timeout');
          return;
        }
        if (attempt === 2 && !isBinary) {
          ws.send(JSON.stringify({ type: 'final', text: 'reconnected', audio_s: 0.1 }));
          ws.close(1000, 'done');
        }
      });
    });

    const spero = new STT({ apiKey: 'test-key', baseUrl });
    const stream = spero.stream({
      connOptions: { maxRetry: 1, retryIntervalMs: 0, timeoutMs: 5000 },
    });

    stream.pushFrame(makeSilentFrame(100, 16000));
    // Wait until the first socket has received the frame and closed cleanly with 1000
    await new Promise((resolve) => setTimeout(resolve, 60));
    stream.pushFrame(makeSilentFrame(100, 16000));
    stream.endInput();

    const finals: string[] = [];
    for await (const ev of stream) {
      if (ev.type === stt.SpeechEventType.FINAL_TRANSCRIPT && ev.alternatives?.[0].text) {
        finals.push(ev.alternatives[0].text);
      }
    }

    expect(attempts).toBe(2);
    expect(finals).toEqual(['reconnected']);
  });

  it('does not bypass retry limit when server sends ready before failing with 4503', async () => {
    let attempts = 0;
    const { baseUrl } = await startWsServer((ws) => {
      attempts++;
      ws.send(JSON.stringify({ type: 'ready', session_id: `sess_${attempts}` }));
      setTimeout(() => {
        ws.close(4503, 'service unavailable');
      }, 5);
    });

    const spero = new STT({ apiKey: 'test-key', baseUrl });
    const errorEvent = once(spero, 'error') as Promise<Parameters<stt.STTCallbacks['error']>>;
    const stream = spero.stream({
      connOptions: { maxRetry: 2, retryIntervalMs: 0, timeoutMs: 5000 },
    });

    const drain = (async () => {
      for await (const _ of stream) {
        // discard
      }
    })();

    const [{ error }] = await errorEvent;
    await drain;

    expect(attempts).toBe(3);
    expect(error).toBeInstanceOf(APIStatusError);
    expect((error as APIStatusError).statusCode).toBe(503);
    expect(stream.terminalError).toBeInstanceOf(APIConnectionError);
    expect(stream.terminalError?.message).toContain('3 attempts');
  });

  it('does not promote interim transcript to FINAL_TRANSCRIPT on failed disconnect and emits END_OF_SPEECH', async () => {
    const { baseUrl } = await startWsServer((ws) => {
      ws.send(JSON.stringify({ type: 'ready', session_id: 'sess_err' }));
      ws.on('message', (_data, isBinary) => {
        if (isBinary) {
          ws.send(JSON.stringify({ type: 'partial', text: 'incomplete interim', audio_s: 0.1 }));
          setTimeout(() => {
            ws.send(JSON.stringify({ type: 'error', status_code: 500, message: 'server error' }));
          }, 10);
        }
      });
    });

    const spero = new STT({ apiKey: 'test-key', baseUrl });
    const errorEvent = once(spero, 'error') as Promise<Parameters<stt.STTCallbacks['error']>>;
    const stream = spero.stream({
      connOptions: { maxRetry: 0, retryIntervalMs: 0, timeoutMs: 5000 },
    });

    stream.pushFrame(makeSilentFrame(100, 16000));

    const events: stt.SpeechEvent[] = [];
    for await (const ev of stream) {
      events.push(ev);
    }
    const [{ error }] = await errorEvent;

    expect(error).toBeInstanceOf(APIStatusError);
    expect(
      events.filter((e) => e.type !== stt.SpeechEventType.RECOGNITION_USAGE).map((e) => e.type),
    ).toEqual([
      stt.SpeechEventType.START_OF_SPEECH,
      stt.SpeechEventType.INTERIM_TRANSCRIPT,
      stt.SpeechEventType.END_OF_SPEECH,
    ]);
    expect(events.some((e) => e.type === stt.SpeechEventType.FINAL_TRANSCRIPT)).toBe(false);
    expect(events.some((e) => e.type === stt.SpeechEventType.END_OF_SPEECH)).toBe(true);
  });

  it('emits END_OF_SPEECH and drops unconfirmed partial when provider closes with 4503 before reconnect', async () => {
    let attempts = 0;
    let resolveSecondReady!: () => void;
    const secondReady = new Promise<void>((resolve) => {
      resolveSecondReady = resolve;
    });

    const { baseUrl } = await startWsServer((ws) => {
      attempts++;
      const attempt = attempts;
      ws.send(JSON.stringify({ type: 'ready', session_id: `sess_${attempt}` }));

      if (attempt === 1) {
        ws.on('message', (_data, isBinary) => {
          if (isBinary) {
            ws.send(JSON.stringify({ type: 'partial', text: 'dropped partial', audio_s: 0.1 }));
            setTimeout(() => {
              ws.close(4503, 'service unavailable');
            }, 10);
          }
        });
        return;
      }

      resolveSecondReady();
      ws.on('message', (data, isBinary) => {
        if (!isBinary) {
          const ctrl = JSON.parse(data.toString()) as { type: string };
          if (ctrl.type === 'stop') {
            ws.close(1000, 'done');
          }
        }
      });
    });

    const spero = new STT({ apiKey: 'test-key', baseUrl });
    const stream = spero.stream({
      connOptions: { maxRetry: 1, retryIntervalMs: 0, timeoutMs: 5000 },
    });

    stream.pushFrame(makeSilentFrame(100, 16000));
    await secondReady;
    stream.endInput();

    const events: stt.SpeechEvent[] = [];
    for await (const ev of stream) {
      events.push(ev);
    }

    expect(attempts).toBe(2);
    expect(
      events.filter((e) => e.type !== stt.SpeechEventType.RECOGNITION_USAGE).map((e) => e.type),
    ).toEqual([
      stt.SpeechEventType.START_OF_SPEECH,
      stt.SpeechEventType.INTERIM_TRANSCRIPT,
      stt.SpeechEventType.END_OF_SPEECH,
    ]);
    expect(events.some((e) => e.type === stt.SpeechEventType.FINAL_TRANSCRIPT)).toBe(false);
  });

  it('downmixes 16 kHz stereo frames to mono PCM16 with exact sample count and averaged values', async () => {
    const binaryFrames: Buffer[] = [];
    const { baseUrl } = await startWsServer((ws) => {
      ws.send(JSON.stringify({ type: 'ready', session_id: 'sess_stereo' }));
      ws.on('message', (data: Buffer, isBinary: boolean) => {
        if (isBinary) {
          binaryFrames.push(Buffer.from(data));
          return;
        }
        const ctrl = JSON.parse(data.toString()) as { type: string };
        if (ctrl.type === 'stop') {
          ws.send(JSON.stringify({ type: 'final', text: 'stereo ok', audio_s: 0.1 }));
          ws.close(1000, 'done');
        }
      });
    });

    const spero = new STT({ apiKey: 'test-key', baseUrl });
    const metricsPromise = once(spero, 'metrics_collected') as Promise<
      [Parameters<stt.STTCallbacks['metrics_collected']>[0]]
    >;
    const stream = spero.stream({
      connOptions: { ...DEFAULT_API_CONNECT_OPTIONS, maxRetry: 0 },
    });

    const samplesPerChannel = 1600; // 100ms at 16 kHz
    const stereoData = new Int16Array(samplesPerChannel * 2);
    for (let i = 0; i < samplesPerChannel; i++) {
      if (i === 0) {
        stereoData[0] = 1;
        stereoData[1] = 2; // Math.round(3 / 2) = 2
      } else if (i === 1) {
        stereoData[2] = -1000;
        stereoData[3] = -2000; // -1500
      } else {
        stereoData[i * 2] = 1000;
        stereoData[i * 2 + 1] = 3000; // 2000
      }
    }
    const stereoFrame = new AudioFrame(stereoData, 16000, 2, samplesPerChannel);

    stream.pushFrame(stereoFrame);
    stream.endInput();

    for await (const _ of stream) {
      // drain
    }

    expect(binaryFrames).toHaveLength(1);
    expect(binaryFrames[0]!.byteLength).toBe(samplesPerChannel * 2);
    const monoSamples = new Int16Array(
      binaryFrames[0]!.buffer,
      binaryFrames[0]!.byteOffset,
      binaryFrames[0]!.byteLength / 2,
    );
    expect(monoSamples[0]).toBe(2);
    expect(monoSamples[1]).toBe(-1500);
    expect(monoSamples[2]).toBe(2000);
    expect(monoSamples[samplesPerChannel - 1]).toBe(2000);

    const [metrics] = await metricsPromise;
    expect(metrics.audioDurationMs).toBe(100);
  });

  it('does not reuse initial stream start timestamp as aligned segment timestamps across turns', async () => {
    const { baseUrl } = await startWsServer((ws) => {
      ws.send(JSON.stringify({ type: 'ready', session_id: 'sess_turns' }));
      let frameCount = 0;
      ws.on('message', (data: Buffer, isBinary: boolean) => {
        if (isBinary) {
          frameCount++;
          if (frameCount === 1) {
            ws.send(
              JSON.stringify({ type: 'final', turn_id: 1, text: 'first turn', audio_s: 0.4 }),
            );
          } else if (frameCount === 2) {
            ws.send(
              JSON.stringify({ type: 'final', turn_id: 2, text: 'second turn', audio_s: 0.7 }),
            );
          }
          return;
        }
        const ctrl = JSON.parse(data.toString()) as { type: string };
        if (ctrl.type === 'stop') {
          ws.close(1000, 'done');
        }
      });
    });

    const spero = new STT({ apiKey: 'test-key', baseUrl });
    const stream = spero.stream({
      connOptions: { ...DEFAULT_API_CONNECT_OPTIONS, maxRetry: 0 },
    });

    stream.pushFrame(makeSilentFrame(100, 16000));
    stream.pushFrame(makeSilentFrame(100, 16000));
    stream.endInput();

    const finals: stt.SpeechEvent[] = [];
    for await (const ev of stream) {
      if (ev.type === stt.SpeechEventType.FINAL_TRANSCRIPT) {
        finals.push(ev);
      }
    }

    expect(finals).toHaveLength(2);
    expect(finals[0]!.alternatives?.[0]).toMatchObject({
      text: 'first turn',
      startTime: 0,
      endTime: 0,
    });
    expect(finals[1]!.alternatives?.[0]).toMatchObject({
      text: 'second turn',
      startTime: 0,
      endTime: 0,
    });
  });

  it('does not leak secret on invalid WebSocket URL error', async () => {
    const secret = 'spero-secret-never-leak';
    const spero = new STT({ apiKey: secret, baseUrl: `http://[${secret}` });
    const errorEvent = once(spero, 'error') as Promise<Parameters<stt.STTCallbacks['error']>>;
    const stream = spero.stream({
      connOptions: { ...DEFAULT_API_CONNECT_OPTIONS, maxRetry: 0 },
    });
    const drain = (async () => {
      for await (const _ of stream) {
        // discard
      }
    })();

    try {
      const [{ error }] = await errorEvent;
      expect(error).toBeInstanceOf(APIConnectionError);
      expect(error.message).toBe('TypeError');
      expect(error.message).not.toContain(secret);
      expect(error.toString()).not.toContain(secret);
    } finally {
      stream.close();
      await drain.catch(() => {});
      await new Promise((resolve) => setImmediate(resolve));
    }
  });

  it('redacts API keys from rejected WebSocket handshakes and retries 4503 close codes', async () => {
    const secret = 'spero-ws-secret-do-not-leak';
    const rejectWss = new WebSocketServer({
      host: '127.0.0.1',
      port: 0,
      verifyClient: (_info, done) => done(false, 401, 'Unauthorized'),
    });
    await once(rejectWss, 'listening');
    const rejectPort = (rejectWss.address() as AddressInfo).port;
    serversToClose.push(async () => {
      await new Promise<void>((resolve) => rejectWss.close(() => resolve()));
    });

    const badSpero = new STT({ apiKey: secret, baseUrl: `http://127.0.0.1:${rejectPort}/v1` });
    const errPromise = once(badSpero, 'error') as Promise<Parameters<stt.STTCallbacks['error']>>;
    const badStream = badSpero.stream({
      connOptions: { ...DEFAULT_API_CONNECT_OPTIONS, maxRetry: 0 },
    });
    const drainBad = (async () => {
      for await (const _ of badStream) {
        // discard
      }
    })();

    try {
      const [{ error }] = await errPromise;
      expect(error).toBeInstanceOf(APIStatusError);
      expect((error as APIStatusError).statusCode).toBe(401);
      expect(error.message).not.toContain(secret);
      expect(error.toString()).not.toContain(secret);
    } finally {
      badStream.close();
      await drainBad.catch(() => {});
      await new Promise((resolve) => setImmediate(resolve));
    }

    let attempts = 0;
    const { baseUrl: retryUrl } = await startWsServer((ws) => {
      attempts++;
      if (attempts === 1) {
        ws.close(4503, 'service unavailable');
        return;
      }
      ws.send(JSON.stringify({ type: 'ready', session_id: 'retry_sess' }));
      ws.on('message', (_data, isBinary) => {
        if (!isBinary) {
          ws.send(JSON.stringify({ type: 'final', text: 'recovered', audio_s: 0.1 }));
          ws.close(1000, 'done');
        }
      });
    });

    const retrySpero = new STT({ apiKey: 'test-key', baseUrl: retryUrl });
    const retryStream = retrySpero.stream({
      connOptions: { maxRetry: 1, retryIntervalMs: 0, timeoutMs: 5000 },
    });
    retryStream.pushFrame(makeSilentFrame(100, 16000));
    retryStream.endInput();

    const texts: string[] = [];
    for await (const ev of retryStream) {
      if (ev.type === stt.SpeechEventType.FINAL_TRANSCRIPT && ev.alternatives?.[0].text) {
        texts.push(ev.alternatives[0].text);
      }
    }
    expect(attempts).toBe(2);
    expect(texts).toEqual(['recovered']);
  });

  it.each([
    [4400, 400, false],
    [4401, 401, false],
    [4402, 402, false],
    [4429, 429, true],
    [4503, 503, true],
  ] as const)(
    'maps Spero close code %i to HTTP status %i (retryable=%s)',
    async (closeCode, expectedStatus, expectedRetryable) => {
      const { baseUrl } = await startWsServer((ws) => {
        ws.close(closeCode, 'protocol error');
      });

      const spero = new STT({ apiKey: 'test-key', baseUrl });
      const errorEvent = once(spero, 'error') as Promise<Parameters<stt.STTCallbacks['error']>>;
      const stream = spero.stream({
        connOptions: { ...DEFAULT_API_CONNECT_OPTIONS, maxRetry: 0 },
      });
      const drain = (async () => {
        for await (const _ of stream) {
          // discard
        }
      })();

      try {
        const [{ error }] = await errorEvent;
        expect(error).toBeInstanceOf(APIStatusError);
        const statusErr = error as APIStatusError;
        expect(statusErr.statusCode).toBe(expectedStatus);
        expect(statusErr.retryable).toBe(expectedRetryable);
      } finally {
        stream.close();
        await drain.catch(() => {});
        await new Promise((resolve) => setImmediate(resolve));
      }
    },
  );
});

describe('Spero STT REST batch recognition', () => {
  it('posts multipart WAV audio to /audio/transcriptions and returns FINAL_TRANSCRIPT', async () => {
    let seenAuth: string | undefined;
    let seenUrl: string | undefined;
    let seenContentType: string | undefined;
    let seenBodyText = '';

    const { baseUrl } = await startHttpServer((req, body, res) => {
      seenAuth = req.headers.authorization;
      seenUrl = req.url;
      seenContentType = req.headers['content-type'];
      seenBodyText = body.toString('latin1');
      res.writeHead(200, { 'content-type': 'application/json', 'x-request-id': 'req_batch_1' });
      res.end(JSON.stringify({ text: 'Hello from Spero batch.', language: 'en', duration: 0.5 }));
    });

    const spero = new STT({
      apiKey: 'batch-secret',
      baseUrl,
      model: 'odesa-1-pro',
      language: 'en',
      smartFormat: true,
      transcriptionMode: 'clean',
      prompt: 'Medical terminology',
      temperature: 0.1,
    });

    const event = await spero.recognize(makeSilentFrame(500, 16000));
    expect(seenUrl).toBe('/v1/audio/transcriptions');
    expect(seenAuth).toBe('Bearer batch-secret');
    expect(seenContentType).toContain('multipart/form-data');
    expect(seenBodyText).toContain('RIFF');
    expect(seenBodyText).toContain('odesa-1-pro');
    expect(seenBodyText).toContain('clean');
    expect(seenBodyText).toContain('Medical terminology');

    expect(event.type).toBe(stt.SpeechEventType.FINAL_TRANSCRIPT);
    expect(event.requestId).toBe('req_batch_1');
    expect(event.alternatives?.[0]).toMatchObject({
      text: 'Hello from Spero batch.',
      language: 'en',
      endTime: 0.5,
    });
  });

  it('throws APIStatusError on non-2xx batch response', async () => {
    const { baseUrl } = await startHttpServer((_req, _body, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
    });

    const spero = new STT({ apiKey: 'bad-key', baseUrl });
    await expect(spero.recognize(makeSilentFrame(100, 16000))).rejects.toBeInstanceOf(
      APIStatusError,
    );
  });
});
