// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import * as grpc from '@grpc/grpc-js';
import {
  APIConnectionError,
  Agent,
  AgentSession,
  ConnectionPool,
  DEFAULT_API_CONNECT_OPTIONS,
  initializeLogger,
  type metrics,
  type tts,
} from '@livekit/agents';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { RivaSpeechSynthesis } from './proto.js';
import { TTS, type TTSOptions } from './tts.js';

type ProtoRecord = Record<string, unknown>;

type SynthesizeCall = grpc.ServerWritableStream<ProtoRecord, ProtoRecord>;

let server: grpc.Server | undefined;
let instance: TTS | undefined;
let stream: tts.SynthesizeStream | undefined;
const sessions: AgentSession[] = [];

async function startServer(
  synthesizeOnline: (call: SynthesizeCall) => void,
  options: Partial<TTSOptions> = {},
  handlers: grpc.UntypedServiceImplementation = {},
): Promise<TTS> {
  server = new grpc.Server();
  const { service } = RivaSpeechSynthesis as unknown as grpc.ServiceClientConstructor;
  server.addService(service, { SynthesizeOnline: synthesizeOnline, ...handlers });
  const port = await new Promise<number>((resolve, reject) =>
    server!.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (error, port) =>
      error ? reject(error) : resolve(port),
    ),
  );
  instance = new TTS({
    server: `127.0.0.1:${port}`,
    useSsl: false,
    apiKey: 'test-key',
    ...options,
  });
  return instance;
}

async function collect(value: tts.SynthesizeStream): Promise<tts.SynthesizedAudio[]> {
  const audio: tts.SynthesizedAudio[] = [];
  for await (const item of value) {
    if (typeof item !== 'symbol') audio.push(item);
  }
  return audio;
}

beforeAll(() => {
  initializeLogger({ pretty: false, level: 'silent' });
});

afterEach(async () => {
  stream?.close();
  await Promise.all(sessions.splice(0).map((session) => session.close()));
  await instance?.close();
  instance = undefined;
  stream = undefined;
  server?.forceShutdown();
  server = undefined;
});

describe('NVIDIA TTS', () => {
  it('sends flushed text in one logical segment and reports all text and audio', async () => {
    const requests: ProtoRecord[] = [];
    const metadata: grpc.Metadata[] = [];
    const defaultMaxRetry = DEFAULT_API_CONNECT_OPTIONS.maxRetry;
    const provider = await startServer((call) => {
      requests.push(call.request);
      metadata.push(call.metadata);
      // one full 100 ms frame plus a partial one that only a segment flush emits
      call.write({ audio: Buffer.alloc(1700 * 2, requests.length) });
      call.end();
    });
    const collected: metrics.TTSMetrics[] = [];
    provider.on('metrics_collected', (value) => collected.push(value));

    stream = provider.stream();
    stream.pushText('Hello there.');
    stream.flush();
    stream.pushText('See you later.');
    stream.endInput();
    const audio = await collect(stream);

    expect(requests).toEqual([
      expect.objectContaining({
        text: 'Hello there.',
        languageCode: 'en-US',
        encoding: 1, // LINEAR_PCM on the wire
        sampleRateHz: 16000,
        voiceName: 'Magpie-Multilingual.EN-US.Leo',
      }),
      expect.objectContaining({ text: 'See you later.' }),
    ]);
    expect(metadata[0]!.get('authorization')).toEqual([]);
    expect(metadata[0]!.get('function-id')).toEqual([]);

    expect(new Set(audio.map((item) => item.segmentId)).size).toBe(1);
    expect(audio.map((item) => item.final)).toEqual([false, false, true]);
    expect(audio.map((item) => item.frame.samplesPerChannel)).toEqual([1600, 1600, 200]);
    expect(collected.map((value) => value.charactersCount)).toEqual([26]);
    expect(collected.map((value) => value.audioDurationMs)).toEqual([213]);
    expect(DEFAULT_API_CONNECT_OPTIONS.maxRetry).toBe(defaultMaxRetry);
  });

  it('sends updated callback metadata for each sentence RPC', async () => {
    let token = 'token-1';
    const received: grpc.Metadata[] = [];

    const metadataCallback = vi.fn(async (_signal: AbortSignal) => ({
      authorization: `Bearer ${token}`,
      'deployment-id': 'test-deployment',
      'ai-resource-group': 'default',
    }));

    const provider = await startServer(
      (call) => {
        received.push(call.metadata);
        token = 'token-2';
        call.write({ audio: Buffer.alloc(3200) });
        call.end();
      },
      { metadataCallback },
    );

    stream = provider.stream();
    stream.pushText('Hello there.');
    stream.flush();
    stream.pushText('See you later.');
    stream.endInput();

    const audio = await collect(stream);

    expect(received).toHaveLength(2);
    expect(received[0]!.get('authorization')).toEqual(['Bearer token-1']);
    expect(received[1]!.get('authorization')).toEqual(['Bearer token-2']);

    for (const metadata of received) {
      expect(metadata.get('deployment-id')).toEqual(['test-deployment']);
      expect(metadata.get('ai-resource-group')).toEqual(['default']);
      expect(metadata.get('function-id')).toEqual([]);
    }

    expect(metadataCallback).toHaveBeenCalledTimes(2);
    expect(audio.length).toBeGreaterThan(0);
  });

  it('skips a sentence whose metadata callback fails and keeps the rest', async () => {
    const texts: string[] = [];
    let requests = 0;
    const provider = await startServer(
      (call) => {
        texts.push(call.request['text'] as string);
        call.write({ audio: Buffer.alloc(1600 * 2, texts.length) });
        call.end();
      },
      {
        metadataCallback: async () => {
          if (++requests === 2) throw new Error('token refresh failed');
          return { authorization: `Bearer token-${requests}` };
        },
      },
    );
    const errors: unknown[] = [];
    provider.on('error', (error) => errors.push(error));

    stream = provider.stream();
    for (const text of ['First sentence.', 'Second sentence.', 'Third sentence.']) {
      stream.pushText(text);
      stream.flush();
    }
    stream.endInput();
    const audio = await collect(stream);

    expect(texts).toEqual(['First sentence.', 'Third sentence.']);
    expect(audio.map((item) => item.frame.data[0])).toEqual([257, 514]);
    expect(audio.map((item) => item.final)).toEqual([false, true]);
    expect(errors).toEqual([]);
  });

  it('skips a chunked sentence whose metadata callback fails and keeps the rest', async () => {
    const texts: string[] = [];
    let requests = 0;
    const provider = await startServer(
      (call) => {
        texts.push(call.request['text'] as string);
        call.write({ audio: Buffer.alloc(1600 * 2, texts.length) });
        call.end();
      },
      {
        metadataCallback: async () => {
          if (++requests === 2) throw new Error('token refresh failed');
          return { authorization: `Bearer token-${requests}` };
        },
      },
    );
    const errors: unknown[] = [];
    provider.on('error', (error) => errors.push(error));

    const sentences = [
      'This is the first sentence of the reply.',
      'This is the second sentence of the reply.',
      'This is the third sentence of the reply.',
    ];
    const audio: tts.SynthesizedAudio[] = [];
    for await (const item of provider.synthesize(sentences.join(' '))) audio.push(item);

    expect(texts).toEqual([sentences[0], sentences[2]]);
    expect(audio.map((item) => item.frame.data[0])).toEqual([257, 514]);
    expect(errors).toEqual([]);
  });

  it('sends callback metadata when listing voices', async () => {
    let received: grpc.Metadata | undefined;
    const provider = await startServer(
      () => {},
      { metadataCallback: async () => ({ authorization: 'Bearer discovery-token' }) },
      {
        GetRivaSynthesisConfig: (
          call: grpc.ServerUnaryCall<ProtoRecord, ProtoRecord>,
          callback: grpc.sendUnaryData<ProtoRecord>,
        ) => {
          received = call.metadata;
          callback(null, {
            modelConfig: [
              { modelName: 'tts', parameters: { language_code: 'en-US', voice_name: 'Leo' } },
            ],
          });
        },
      },
    );

    expect(await provider.listVoices()).toEqual({ 'en-US': { voices: ['Leo'] } });
    expect(received!.get('authorization')).toEqual(['Bearer discovery-token']);
    expect(received!.get('function-id')).toEqual([]);
  });

  it('does not replay input when NVIDIA rejects it with a fatal status', async () => {
    let calls = 0;
    const provider = await startServer((call) => {
      calls++;
      call.emit('error', { code: grpc.status.INVALID_ARGUMENT, details: 'invalid request' });
    });
    const recoverable: boolean[] = [];
    provider.on('error', (error) => recoverable.push(error.recoverable));
    const connOptions = { maxRetry: 3, retryIntervalMs: 1, timeoutMs: 1000 };

    stream = provider.stream({ connOptions });
    stream.pushText('Hello there.');
    stream.endInput();
    expect(await collect(stream)).toEqual([]);

    expect(calls).toBe(1);
    expect(recoverable).toEqual([false]);
    expect(connOptions.maxRetry).toBe(3);
  });

  it('replays input after a transient NVIDIA error before audio', async () => {
    const texts: string[] = [];
    const provider = await startServer((call) => {
      texts.push(call.request.text as string);
      if (texts.length === 1) {
        call.emit('error', { code: grpc.status.UNAVAILABLE, details: 'unavailable' });
        return;
      }
      call.write({ audio: Buffer.alloc(3200) });
      call.end();
    });
    const errors: unknown[] = [];
    provider.on('error', (error) => errors.push(error));

    stream = provider.stream({ connOptions: { maxRetry: 1, retryIntervalMs: 0, timeoutMs: 1000 } });
    stream.pushText('Hello there.');
    stream.endInput();

    expect(await collect(stream)).toHaveLength(1);
    expect(texts).toEqual(['Hello there.', 'Hello there.']);
    expect(errors).toEqual([]);
  });

  it('replays flushed and ended input after a failed channel acquisition', async () => {
    const texts: string[] = [];
    const provider = await startServer((call) => {
      texts.push(call.request.text as string);
      call.write({ audio: Buffer.alloc(3200) });
      call.end();
    });
    const acquire = vi
      .spyOn(ConnectionPool.prototype, 'get')
      .mockRejectedValueOnce(new APIConnectionError({ message: 'no channel' }));

    stream = provider.stream({ connOptions: { maxRetry: 1, retryIntervalMs: 0, timeoutMs: 1000 } });
    stream.pushText('Hello there.');
    stream.flush();
    stream.pushText('See you later.');
    stream.endInput();
    const audio = await collect(stream);

    expect(acquire).toHaveBeenCalledTimes(2);
    expect(texts).toEqual(['Hello there.', 'See you later.']);
    expect(audio.length).toBeGreaterThan(0);
  });

  it('preserves audio and continues after a failed sentence', async () => {
    const texts: string[] = [];
    const provider = await startServer((call) => {
      texts.push(call.request['text'] as string);
      if (texts.length === 2) {
        call.emit('error', { code: grpc.status.INTERNAL, details: 'bad sentence' });
      } else {
        call.write({ audio: Buffer.alloc(1600 * 2, texts.length) });
        call.end();
      }
    });
    const errors: unknown[] = [];
    provider.on('error', (error) => errors.push(error));
    stream = provider.stream();
    for (const text of ['First sentence.', 'Second sentence.', 'Third sentence.']) {
      stream.pushText(text);
      stream.flush();
    }
    stream.endInput();
    const audio = await collect(stream);
    expect(texts).toEqual(['First sentence.', 'Second sentence.', 'Third sentence.']);
    expect(audio.map((item) => item.frame.data[0])).toEqual([257, 771]);
    expect(audio.map((item) => item.final)).toEqual([false, true]);
    expect(errors).toEqual([]);
  });

  it('reuses the same connection across synthesis streams', async () => {
    const peers: string[] = [];
    const provider = await startServer((call) => {
      peers.push(call.getPeer());
      call.write({ audio: Buffer.alloc(3200) });
      call.end();
    });
    for (let i = 0; i < 2; i++) {
      stream = provider.stream();
      stream.pushText('Hello there.');
      stream.endInput();
      expect(await collect(stream)).toHaveLength(1);
      stream.close();
    }
    expect(peers).toHaveLength(2);
    expect(peers[0]).toBe(peers[1]);
  });

  it('releases a shared channel only when the last session closes', async () => {
    const peers: string[] = [];
    const provider = await startServer((call) => {
      peers.push(call.getPeer());
      call.write({ audio: Buffer.alloc(3200) });
      call.end();
    });
    const first = new AgentSession({ tts: provider });
    const second = new AgentSession({ tts: provider });
    sessions.push(first, second);
    await first.start({ agent: Agent.create({ instructions: 'test' }) });
    await second.start({ agent: Agent.create({ instructions: 'test' }) });
    const synthesize = async () => {
      stream = provider.stream();
      stream.pushText('Hello there.');
      stream.endInput();
      expect(await collect(stream)).toHaveLength(1);
    };

    await synthesize();
    await first.close();
    await synthesize();
    expect(peers[0]).toBe(peers[1]);
    await second.close();
    await synthesize();
    expect(peers[2]).not.toBe(peers[1]);
  });

  it('keeps active synthesis alive during idle release and retires its channel afterwards', async () => {
    const calls: SynthesizeCall[] = [];
    const provider = await startServer((call) => calls.push(call));
    stream = provider.stream();
    stream.pushText('Hello there.');
    stream.endInput();
    const audio = collect(stream);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    const firstPeer = calls[0]!.getPeer();
    await provider.releaseIdleConnections();
    calls[0]!.write({ audio: Buffer.alloc(3200) });
    calls[0]!.end();
    expect(await audio).toHaveLength(1);

    stream = provider.stream();
    stream.pushText('Another sentence.');
    stream.endInput();
    const nextAudio = collect(stream);
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]!.getPeer()).not.toBe(firstPeer);
    calls[1]!.write({ audio: Buffer.alloc(3200) });
    calls[1]!.end();
    expect(await nextAudio).toHaveLength(1);
  });

  it('cancels the active request and skips buffered text on close', async () => {
    const calls: SynthesizeCall[] = [];
    let cancelled = 0;
    const provider = await startServer((call) => {
      calls.push(call);
      call.on('cancelled', () => cancelled++);
    });

    stream = provider.stream();
    stream.pushText('First sentence.');
    stream.flush();
    stream.pushText('Second sentence.');
    stream.endInput();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    stream.close();

    await vi.waitFor(() => expect(cancelled).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(calls).toHaveLength(1);
  });

  it('reports pending text and cancelled usage when interrupted before endInput', async () => {
    let cancelled = false;
    const provider = await startServer((call) => {
      call.on('cancelled', () => {
        cancelled = true;
      });
      call.write({ audio: Buffer.alloc(1600 * 6 * 2) });
    });
    const collected: metrics.TTSMetrics[] = [];
    provider.on('metrics_collected', (value) => collected.push(value));
    const text = 'This sentence is long enough to start speaking.';
    stream = provider.stream();
    stream.pushText(text);
    stream.flush();
    expect((await stream.next()).done).toBe(false);
    stream.close();

    await vi.waitFor(() => expect(cancelled).toBe(true));
    await vi.waitFor(() => expect(collected).toHaveLength(1));
    expect(collected[0]).toMatchObject({ charactersCount: text.length, cancelled: true });
  });

  it('does not send text for a chunked request that was already aborted', async () => {
    let calls = 0;
    const provider = await startServer((call) => {
      calls++;
      call.write({ audio: Buffer.alloc(3200) });
      call.end();
    });
    const controller = new AbortController();
    controller.abort();

    const audio: tts.SynthesizedAudio[] = [];
    for await (const item of provider.synthesize('Hello there.', undefined, controller.signal)) {
      audio.push(item);
    }

    expect(calls).toBe(0);
    expect(audio).toEqual([]);
  });

  it('synthesizes complete text one sentence per request', async () => {
    const first = 'This is the first sentence of the reply.';
    const second = 'This is the second sentence of the reply.';
    const texts: string[] = [];
    const provider = await startServer((call) => {
      texts.push(call.request['text'] as string);
      call.write({ audio: Buffer.alloc(1700 * 2, texts.length) });
      call.end();
    });
    const collected: metrics.TTSMetrics[] = [];
    provider.on('metrics_collected', (value) => collected.push(value));

    const audio: tts.SynthesizedAudio[] = [];
    for await (const item of provider.synthesize(`${first} ${second}`)) audio.push(item);

    expect(texts).toEqual([first, second]);
    expect(new Set(audio.map((item) => item.requestId)).size).toBe(1);
    expect(audio.map((item) => item.frame.samplesPerChannel)).toEqual([1600, 1600, 200]);
    expect(audio.map((item) => item.final)).toEqual([false, false, true]);
    expect(collected.map((value) => value.audioDurationMs)).toEqual([213]);
  });

  it('retries a chunked request only when no audio was produced', async () => {
    let calls = 0;
    const provider = await startServer((call) => {
      calls++;
      if (calls === 1) {
        call.emit('error', { code: grpc.status.UNAVAILABLE, details: 'unavailable' });
        return;
      }
      call.write({ audio: Buffer.alloc(3200) });
      call.end();
    });
    const errors: unknown[] = [];
    provider.on('error', (error) => errors.push(error));
    const connOptions = { maxRetry: 1, retryIntervalMs: 1, timeoutMs: 1000 };

    const audio: tts.SynthesizedAudio[] = [];
    for await (const item of provider.synthesize('Hello there.', connOptions)) audio.push(item);

    expect(calls).toBe(2);
    expect(audio).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  it('does not retry a chunked request rejected by the provider', async () => {
    let calls = 0;
    const provider = await startServer((call) => {
      calls++;
      call.emit('error', { code: grpc.status.UNAUTHENTICATED, details: 'bad key' });
    });
    const errors: { recoverable: boolean; error: Error }[] = [];
    provider.on('error', (error) => errors.push(error));
    const connOptions = { maxRetry: 3, retryIntervalMs: 1, timeoutMs: 1000 };

    const audio: tts.SynthesizedAudio[] = [];
    for await (const item of provider.synthesize('Hello there.', connOptions)) audio.push(item);

    expect(calls).toBe(1);
    expect(audio).toEqual([]);
    expect(errors).toMatchObject([{ recoverable: false }]);
    expect(errors[0]!.error.message).toContain('bad key');
  });
});
