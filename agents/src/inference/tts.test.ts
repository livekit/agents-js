// SPDX-FileCopyrightText: 2025 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { APIConnectionError, APIError, APIStatusError } from '../_exceptions.js';
import * as agents from '../index.js';
import { normalizeLanguage } from '../language.js';
import { initializeLogger, log } from '../log.js';
import type { TTSError } from '../tts/tts.js';
import { type APIConnectOptions, DEFAULT_API_CONNECT_OPTIONS } from '../types.js';
import { STT } from './stt.js';
import { describeLiveKitInference } from './test_utils.js';
import {
  type FallbackActivatedEvent,
  TTS,
  type TTSFallbackModel,
  type TTSFallbackModelType,
  hasAlignedTranscript,
  normalizeTTSFallback,
  parseTTSModelString,
} from './tts.js';

beforeAll(() => {
  initializeLogger({ level: 'silent', pretty: false });
});

/** Helper to create TTS with required credentials. */
function makeTts(overrides: Record<string, unknown> = {}) {
  const defaults = {
    model: 'cartesia/sonic' as const,
    apiKey: 'test-key',
    apiSecret: 'test-secret',
    baseURL: 'https://example.livekit.cloud',
  };
  return new TTS({ ...defaults, ...overrides });
}

async function captureSessionCreate(overrides: Record<string, unknown> = {}) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  let resolvePayload!: (payload: Record<string, unknown>) => void;
  const payload = new Promise<Record<string, unknown>>((resolve) => {
    resolvePayload = resolve;
  });

  server.on('connection', (socket) => {
    socket.once('message', (raw) => {
      resolvePayload(JSON.parse(raw.toString()) as Record<string, unknown>);
    });
  });

  const tts = makeTts({ ...overrides, baseURL: `http://127.0.0.1:${port}` });
  let socket: WebSocket | undefined;
  try {
    socket = await tts.connectWs(1_000);
    return await payload;
  } finally {
    socket?.terminate();
    await tts.close();
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function runGatewayEvents(events: Record<string, unknown>[]) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;

  server.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const event = JSON.parse(raw.toString()) as { type: string };
      if (event.type !== 'session.flush') return;
      for (const serverEvent of events) {
        socket.send(JSON.stringify(serverEvent));
      }
    });
  });

  const tts = makeTts({
    baseURL: `http://127.0.0.1:${port}`,
    connOptions: { maxRetry: 0, retryIntervalMs: 0, timeoutMs: 1_000 },
  });
  const fallbackEvents: FallbackActivatedEvent[] = [];
  tts.on('fallback_activated', (event) => fallbackEvents.push(event));
  const stream = tts.stream();

  try {
    stream.updateInputStream(
      new ReadableStream<string>({
        start(controller) {
          controller.enqueue('hello');
          controller.close();
        },
      }),
    );

    const output = [];
    for await (const event of stream) output.push(event);
    return {
      fallbackEvents,
      audioEvents: output.filter((event) => typeof event !== 'symbol'),
    };
  } finally {
    stream.close();
    await tts.close();
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('Inference TTS connection', () => {
  it('includes the model in the dial URL', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const address = server.address() as AddressInfo;
    let resolveRequestUrl!: (url: string) => void;
    const requestUrl = new Promise<string>((resolve) => {
      resolveRequestUrl = resolve;
    });

    server.on('connection', (_socket, request) => {
      resolveRequestUrl(request.url ?? '');
    });

    const tts = makeTts({
      model: 'cartesia/sonic-3',
      baseURL: `http://127.0.0.1:${address.port}`,
    });
    let socket: WebSocket | undefined;

    try {
      socket = await tts.connectWs(1_000);

      expect(new URL(await requestUrl, 'ws://127.0.0.1').searchParams.get('model')).toBe(
        'cartesia/sonic-3',
      );
    } finally {
      socket?.terminate();
      for (const client of server.clients) client.terminate();
      await tts.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

type GatewayPacket = {
  type: string;
  transcript?: string;
  extra?: Record<string, unknown>;
};

/** Feed text to a TTS stream backed by an in-process gateway and return its input packets. */
async function captureInputTranscriptPackets(
  model: string,
  expressive: boolean,
  feed: (input: ReadableStreamDefaultController<string>, packets: GatewayPacket[]) => Promise<void>,
  modelOptions: Record<string, unknown> = {},
): Promise<GatewayPacket[]> {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const packets: GatewayPacket[] = [];
  server.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const event = JSON.parse(raw.toString()) as GatewayPacket;
      packets.push(event);
      if (event.type === 'session.create') {
        socket.send(JSON.stringify({ type: 'session.created', session_id: 'session-1' }));
      } else if (event.type === 'session.flush') {
        socket.send(JSON.stringify({ type: 'done', session_id: 'session-1' }));
      }
    });
  });
  const tts = makeTts({
    model,
    modelOptions,
    baseURL: `http://127.0.0.1:${port}`,
    connOptions: { maxRetry: 0, retryIntervalMs: 0, timeoutMs: 1_000 },
  });
  tts._setExpressive(expressive);
  const stream = tts.stream();
  let input!: ReadableStreamDefaultController<string>;
  stream.updateInputStream(
    new ReadableStream<string>({
      start(controller) {
        input = controller;
      },
    }),
  );

  try {
    await feed(input, packets);
    input.close();
    for await (const _event of stream) {
      // Drain the stream to completion.
    }
    return packets.filter(({ type }) => type === 'input_transcript');
  } finally {
    await stream.close();
    await tts.close();
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** Feed text to a TTS stream backed by an in-process gateway and return the transcripts. */
async function captureInputTranscripts(
  model: string,
  expressive: boolean,
  feed: (input: ReadableStreamDefaultController<string>, packets: GatewayPacket[]) => Promise<void>,
): Promise<Array<string | undefined>> {
  return (await captureInputTranscriptPackets(model, expressive, feed)).map(
    ({ transcript }) => transcript,
  );
}

describe('Inference TTS input streaming', () => {
  it.each([
    ['gradium/default', false, true],
    ['gradium/gradium-tts-beta', false, true],
    ['gradium/default', true, false],
    ['xai/tts-1', false, false],
  ] as const)(
    'streams words for plain Gradium speech: %s expressive=%s',
    async (model, expressive, streamWords) => {
      const transcripts = await captureInputTranscripts(
        model,
        expressive,
        async (input, packets) => {
          input.enqueue('Hel');
          input.enqueue('lo, how are ');
          if (streamWords) {
            await vi.waitFor(() =>
              expect(packets.some(({ type }) => type === 'input_transcript')).toBe(true),
            );
          }
          input.enqueue('you?');
        },
      );
      expect(transcripts).toEqual(
        streamWords ? ['Hello, ', 'how ', 'are ', 'you? '] : ['Hello, how are you? '],
      );
    },
  );

  it('keeps no-break spaces inside a streamed Gradium word', async () => {
    // "1 234,56 €" groups the digits with U+202F and keeps the currency attached with U+00A0;
    // the input chunk ends right after a no-break space
    const transcripts = await captureInputTranscripts('gradium/default', false, async (input) => {
      input.enqueue('Votre solde est de 1\u202F');
      input.enqueue('234,56\u00A0€.');
    });
    expect(transcripts).toEqual(['Votre ', 'solde ', 'est ', 'de ', '1\u202F234,56\u00A0€. ']);
  });
});

describe('Inference TTS session.create fallback', () => {
  const basePayload = {
    type: 'session.create',
    handoff_protocol: 1,
    sample_rate: '16000',
    encoding: 'pcm_s16le',
    extra: {},
    model: 'cartesia/sonic',
    language: 'en',
    connection: { timeout: 10, retries: 3 },
  };

  it.each([{}, { fallback: [] }])(
    'omits fallback when no models and system fallback remains enabled',
    async (overrides) => {
      expect(await captureSessionCreate(overrides)).toEqual(basePayload);
    },
  );

  it.each([
    { disableSystemDefaultFallback: true },
    { fallback: [], disableSystemDefaultFallback: true },
  ])('can disable system fallback without customer fallback models', async (overrides) => {
    expect(await captureSessionCreate(overrides)).toEqual({
      ...basePayload,
      fallback: {
        models: [],
        disable_system_default_fallback: true,
      },
    });
  });

  it.each([false, true])(
    'maps customer fallback models exactly when opt-out is %s',
    async (disableSystemDefaultFallback) => {
      expect(
        await captureSessionCreate({
          fallback: [
            'deepgram/aura-2:asteria',
            {
              model: 'rime/mistv3',
              voice: 'speaker-1',
              extraKwargs: { speed_alpha: 0.9 },
            },
          ],
          disableSystemDefaultFallback,
        }),
      ).toEqual({
        ...basePayload,
        fallback: {
          models: [
            { model: 'deepgram/aura-2', voice: 'asteria', extra: {} },
            {
              model: 'rime/mistv3',
              voice: 'speaker-1',
              extra: { speed_alpha: 0.9 },
            },
          ],
          ...(disableSystemDefaultFallback ? { disable_system_default_fallback: true } : {}),
        },
      });
    },
  );
});

describe('Inference Gemini TTS', () => {
  it.each(['google/gemini-3.8-flash-tts', 'google/gemini-3.8-flash-lite-tts'] as const)(
    'sends style as extra for %s',
    async (model) => {
      const payload = await captureSessionCreate({
        model,
        voice: 'Kore',
        modelOptions: { style: 'calm and warm' },
      });

      expect(payload.model).toBe(model);
      expect(payload.voice).toBe('Kore');
      expect(payload.extra).toEqual({ style: 'calm and warm' });
    },
  );

  it.each([
    ['google/gemini-3.8-flash-tts', 'gemini'],
    ['google/gemini-3.8-flash-lite-tts', 'gemini'],
    ['google/some-future-tts', ''],
  ] as const)('uses the Gemini markup for %s', (model, key) => {
    expect(makeTts({ model }).markup.providerKey).toBe(key);
  });

  it.each([
    ['cartesia/sonic-3', 'cartesia'],
    ['cartesia/sonic-3.6', 'cartesia'],
    ['cartesia/sonic-latest', 'cartesia'],
    ['cartesia/sonic-2', ''],
    ['cartesia/sonic-turbo', ''],
    ['cartesia/sonic', ''],
    ['inworld/inworld-tts-2', 'inworld'],
    ['inworld/inworld-tts-2-flash', ''],
    ['inworld/inworld-tts-1.5-max', ''],
    ['fishaudio/s3-pro', 'fishaudio'],
  ] as const)('applies markup to %s only if it supports expressive mode', (model, key) => {
    expect(makeTts({ model }).markup.providerKey).toBe(key);
  });

  it('carries expression markers in each transcript style', async () => {
    const packets = await captureInputTranscriptPackets(
      'google/gemini-3.8-flash-tts',
      true,
      async (input) => {
        input.enqueue(
          '<expr type="expression" label="thoughtful"/> <expr type="sound" label="chuckle"/>' +
            ' Sienna? Okay. Let me check. ' +
            '<expr type="expression" label="wistful"/> What is on your mind?',
        );
      },
      { style: 'warm' },
    );

    expect(packets.map(({ transcript, extra }) => [transcript, extra])).toEqual([
      ['<chuckle> Sienna? Okay. Let me check. ', { style: 'warm, thoughtful' }],
      ['What is on your mind? ', { style: 'warm, wistful' }],
    ]);
  });

  it('clears style on an unmarked span', async () => {
    const packets = await captureInputTranscriptPackets(
      'google/gemini-3.8-flash-tts',
      true,
      async (input) => {
        input.enqueue('Hi. <expr type="expression" label="sad"/> Sorry.');
      },
    );

    expect(packets.map(({ transcript, extra }) => [transcript, extra])).toEqual([
      ['Hi. ', { style: '' }],
      ['Sorry. ', { style: 'sad' }],
    ]);
  });

  it('keeps the base style when a marker would overflow', async () => {
    const base = 'x'.repeat(995);
    const packets = await captureInputTranscriptPackets(
      'google/gemini-3.8-flash-tts',
      true,
      async (input) => {
        input.enqueue('<expr type="expression" label="cheerful"/> Hello.');
      },
      { style: base },
    );

    expect(packets.map(({ transcript, extra }) => [transcript, extra])).toEqual([
      ['Hello. ', { style: base }],
    ]);
  });

  it('leaves literal <expr> tags unchanged when expressive mode is off', async () => {
    const packets = await captureInputTranscriptPackets(
      'google/gemini-3.8-flash-tts',
      false,
      async (input) => {
        input.enqueue('The tag is <expr type="expression" label="sad"/> here.');
      },
    );

    expect(packets.map(({ transcript, extra }) => [transcript, extra])).toEqual([
      ['The tag is <expr type="expression" label="sad"/> here. ', { style: '' }],
    ]);
  });
});

describe('Inference TTS gateway notices', () => {
  const audioEvent = {
    type: 'output_audio',
    session_id: 'session-1',
    audio: Buffer.alloc(3200).toString('base64'),
  };
  const doneEvent = { type: 'done', session_id: 'session-1' };

  it('emits fallback activation notices without interrupting audio', async () => {
    const result = await runGatewayEvents([
      { type: 'session.created', session_id: 'session-1' },
      {
        type: 'fallback_activated',
        session_id: 'session-1',
        fallback_type: 'fallback',
        provider: 'deepgram',
        model: 'deepgram/aura-2',
        voice: 'asteria',
        cause: 'quota_exceeded',
      },
      audioEvent,
      doneEvent,
    ]);

    expect(result.fallbackEvents).toEqual([
      {
        sessionId: 'session-1',
        fallbackType: 'fallback',
        provider: 'deepgram',
        model: 'deepgram/aura-2',
        voice: 'asteria',
        cause: 'quota_exceeded',
      },
    ]);
    expect(result.audioEvents).toHaveLength(1);
  });

  it('ignores unrelated unknown gateway messages', async () => {
    const result = await runGatewayEvents([
      { type: 'session.created', session_id: 'session-1' },
      { type: 'future_message', session_id: 'session-1', data: 'ignored' },
      audioEvent,
      doneEvent,
    ]);

    expect(result.fallbackEvents).toEqual([]);
    expect(result.audioEvents).toHaveLength(1);
  });

  it('drops malformed fallback activation notices without interrupting audio', async () => {
    const result = await runGatewayEvents([
      { type: 'session.created', session_id: 'session-1' },
      {
        type: 'fallback_activated',
        session_id: 'session-1',
        fallback_type: 'fallback',
        model: 42,
        cause: 'timeout',
      },
      audioEvent,
      doneEvent,
    ]);

    expect(result.fallbackEvents).toEqual([]);
    expect(result.audioEvents).toHaveLength(1);
  });

  it('normalizes unsupported fallback causes without interrupting audio', async () => {
    const result = await runGatewayEvents([
      { type: 'session.created', session_id: 'session-1' },
      {
        type: 'fallback_activated',
        session_id: 'session-1',
        fallback_type: 'future_type',
        provider: 'deepgram',
        model: 'deepgram/aura-2',
        voice: 'asteria',
        cause: 'future_cause',
      },
      audioEvent,
      doneEvent,
    ]);

    expect(result.fallbackEvents).toEqual([
      {
        sessionId: 'session-1',
        fallbackType: 'unknown',
        provider: 'deepgram',
        model: 'deepgram/aura-2',
        voice: 'asteria',
        cause: 'unknown',
      },
    ]);
    expect(result.audioEvents).toHaveLength(1);
  });
});

describe('Inference TTS fallback activation logs', () => {
  const docsUrl = 'https://docs.livekit.io/agents/logic/fallback-strategies/#inference';
  const audioEvent = {
    type: 'output_audio',
    session_id: 'session-1',
    audio: Buffer.alloc(3200).toString('base64'),
  };
  const doneEvent = { type: 'done', session_id: 'session-1' };

  function spyOnFallbackLogs() {
    const warn = vi.spyOn(log(), 'warn').mockImplementation(() => undefined);
    const info = vi.spyOn(log(), 'info').mockImplementation(() => undefined);
    const fallbackCalls = (spy: typeof warn) =>
      spy.mock.calls.filter(
        (args) => typeof args[1] === 'string' && args[1].startsWith('LiveKit Inference TTS'),
      );
    return {
      warnCalls: () => fallbackCalls(warn),
      infoCalls: () => fallbackCalls(info),
    };
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('warns once with a docs link when a system default voice serves the turn', async () => {
    const logs = spyOnFallbackLogs();
    const result = await runGatewayEvents([
      { type: 'session.created', session_id: 'session-1' },
      {
        type: 'fallback_activated',
        session_id: 'session-1',
        fallback_type: 'system_default',
        provider: 'cartesia',
        model: 'cartesia/sonic-3',
        voice: 'default-voice',
        cause: 'provider_error',
      },
      audioEvent,
      doneEvent,
    ]);

    const expectedEvent = {
      sessionId: 'session-1',
      fallbackType: 'system_default',
      provider: 'cartesia',
      model: 'cartesia/sonic-3',
      voice: 'default-voice',
      cause: 'provider_error',
    };
    expect(logs.warnCalls()).toEqual([
      [
        expectedEvent,
        'LiveKit Inference TTS: the primary model failed, so a system default voice is serving ' +
          'this turn (cartesia/sonic-3, cause: provider_error). To choose your own ' +
          `fallback models, see ${docsUrl}`,
      ],
    ]);
    expect(logs.infoCalls()).toEqual([]);
    expect(result.fallbackEvents).toEqual([expectedEvent]);
    expect(result.audioEvents).toHaveLength(1);
  });

  it('logs one info line without a docs link when a configured fallback serves the turn', async () => {
    const logs = spyOnFallbackLogs();
    const result = await runGatewayEvents([
      { type: 'session.created', session_id: 'session-1' },
      {
        type: 'fallback_activated',
        session_id: 'session-1',
        fallback_type: 'fallback',
        provider: 'deepgram',
        model: 'deepgram/aura-2',
        voice: 'asteria',
        cause: 'timeout',
      },
      audioEvent,
      doneEvent,
    ]);

    const infoCalls = logs.infoCalls();
    expect(infoCalls).toHaveLength(1);
    expect(infoCalls[0]![1]).toBe(
      'LiveKit Inference TTS: fallback model deepgram/aura-2 is serving this turn ' +
        '(cause: timeout).',
    );
    expect(infoCalls[0]![1]).not.toContain('https://');
    expect(infoCalls[0]![0]).toMatchObject({
      sessionId: 'session-1',
      provider: 'deepgram',
      model: 'deepgram/aura-2',
      voice: 'asteria',
      cause: 'timeout',
    });
    expect(logs.warnCalls()).toEqual([]);
    expect(result.fallbackEvents).toHaveLength(1);
  });

  it('logs unknown fallback types as info without a docs link', async () => {
    const logs = spyOnFallbackLogs();
    await runGatewayEvents([
      { type: 'session.created', session_id: 'session-1' },
      {
        type: 'fallback_activated',
        session_id: 'session-1',
        fallback_type: 'future_type',
        provider: 'deepgram',
        model: 'deepgram/aura-2',
        voice: 'asteria',
        cause: 'future_cause',
      },
      audioEvent,
      doneEvent,
    ]);

    expect(logs.warnCalls()).toEqual([]);
    expect(logs.infoCalls().map((args) => args[1])).toEqual([
      'LiveKit Inference TTS: fallback model deepgram/aura-2 is serving this turn ' +
        '(cause: unknown).',
    ]);
  });

  it('does not log or emit for malformed fallback notices', async () => {
    const logs = spyOnFallbackLogs();
    const result = await runGatewayEvents([
      { type: 'session.created', session_id: 'session-1' },
      {
        type: 'fallback_activated',
        session_id: 'session-1',
        fallback_type: 'system_default',
        model: 42,
        cause: 'timeout',
      },
      audioEvent,
      doneEvent,
    ]);

    expect(logs.warnCalls()).toEqual([]);
    expect(logs.infoCalls()).toEqual([]);
    expect(result.fallbackEvents).toEqual([]);
    expect(result.audioEvents).toHaveLength(1);
  });
});

describe('parseTTSModelString', () => {
  it('simple model without voice', () => {
    const [model, voice] = parseTTSModelString('cartesia');
    expect(model).toBe('cartesia');
    expect(voice).toBeUndefined();
  });

  it('model with voice suffix', () => {
    const [model, voice] = parseTTSModelString('cartesia:my-voice-id');
    expect(model).toBe('cartesia');
    expect(voice).toBe('my-voice-id');
  });

  it('provider/model format without voice', () => {
    const [model, voice] = parseTTSModelString('cartesia/sonic');
    expect(model).toBe('cartesia/sonic');
    expect(voice).toBeUndefined();
  });

  it('provider/model format with voice', () => {
    const [model, voice] = parseTTSModelString('cartesia/sonic:my-voice-id');
    expect(model).toBe('cartesia/sonic');
    expect(voice).toBe('my-voice-id');
  });

  it.each([
    ['deepgram/aura-2:voice123', 'deepgram/aura-2', 'voice123'],
    ['rime:speaker-a', 'rime', 'speaker-a'],
    ['rime/mist:narrator', 'rime/mist', 'narrator'],
    ['inworld/inworld-tts-1:character', 'inworld/inworld-tts-1', 'character'],
    ['cartesia/sonic-turbo:deep-voice', 'cartesia/sonic-turbo', 'deep-voice'],
  ])('various providers and voices: %s', (modelStr, expectedModel, expectedVoice) => {
    const [model, voice] = parseTTSModelString(modelStr);
    expect(model).toBe(expectedModel);
    expect(voice).toBe(expectedVoice);
  });

  it('empty voice after colon', () => {
    const [model, voice] = parseTTSModelString('cartesia/sonic:');
    expect(model).toBe('cartesia/sonic');
    expect(voice).toBe('');
  });
});

describe('normalizeTTSFallback', () => {
  it('single string model', () => {
    const result = normalizeTTSFallback('cartesia/sonic');
    expect(result).toEqual([{ model: 'cartesia/sonic', voice: '' }]);
  });

  it('single string model with voice', () => {
    const result = normalizeTTSFallback('cartesia/sonic:my-voice');
    expect(result).toEqual([{ model: 'cartesia/sonic', voice: 'my-voice' }]);
  });

  it('single FallbackModel dict', () => {
    const fallback: TTSFallbackModel = { model: 'cartesia/sonic', voice: 'narrator' };
    const result = normalizeTTSFallback(fallback);
    expect(result).toEqual([{ model: 'cartesia/sonic', voice: 'narrator' }]);
  });

  it('list of string models', () => {
    const result = normalizeTTSFallback(['cartesia/sonic', 'deepgram/aura-2']);
    expect(result).toEqual([
      { model: 'cartesia/sonic', voice: '' },
      { model: 'deepgram/aura-2', voice: '' },
    ]);
  });

  it('list of string models with voices', () => {
    const result = normalizeTTSFallback(['cartesia/sonic:voice1', 'deepgram/aura-2:voice2']);
    expect(result).toEqual([
      { model: 'cartesia/sonic', voice: 'voice1' },
      { model: 'deepgram/aura-2', voice: 'voice2' },
    ]);
  });

  it('list of FallbackModel dicts', () => {
    const fallbacks: TTSFallbackModel[] = [
      { model: 'cartesia/sonic', voice: 'narrator' },
      { model: 'deepgram/aura-2', voice: '' },
    ];
    const result = normalizeTTSFallback(fallbacks);
    expect(result).toEqual([
      { model: 'cartesia/sonic', voice: 'narrator' },
      { model: 'deepgram/aura-2', voice: '' },
    ]);
  });

  it('mixed list of strings and dicts', () => {
    const result = normalizeTTSFallback([
      'cartesia/sonic:voice1',
      { model: 'deepgram/aura-2', voice: 'custom' } as TTSFallbackModel,
      'rime/mist',
    ]);
    expect(result).toEqual([
      { model: 'cartesia/sonic', voice: 'voice1' },
      { model: 'deepgram/aura-2', voice: 'custom' },
      { model: 'rime/mist', voice: '' },
    ]);
  });

  it('FallbackModel with extraKwargs is preserved', () => {
    const fallback: TTSFallbackModel = {
      model: 'cartesia/sonic',
      voice: 'narrator',
      extraKwargs: { duration: 30.0, speed: 'fast' },
    };
    const result = normalizeTTSFallback(fallback);
    expect(result).toEqual([
      {
        model: 'cartesia/sonic',
        voice: 'narrator',
        extraKwargs: { duration: 30.0, speed: 'fast' },
      },
    ]);
  });

  it('list with extraKwargs preserved', () => {
    const result = normalizeTTSFallback([
      { model: 'cartesia/sonic', voice: 'v1', extraKwargs: { speed: 'slow' } } as TTSFallbackModel,
      'deepgram/aura-2:voice2',
      { model: 'rime/mist', voice: '', extraKwargs: { custom: true } } as TTSFallbackModel,
    ]);
    expect(result).toEqual([
      { model: 'cartesia/sonic', voice: 'v1', extraKwargs: { speed: 'slow' } },
      { model: 'deepgram/aura-2', voice: 'voice2' },
      { model: 'rime/mist', voice: '', extraKwargs: { custom: true } },
    ]);
  });

  it('empty list returns empty list', () => {
    const result = normalizeTTSFallback([]);
    expect(result).toEqual([]);
  });

  it('FallbackModel with empty voice', () => {
    const fallback: TTSFallbackModel = { model: 'cartesia/sonic', voice: '' };
    const result = normalizeTTSFallback(fallback);
    expect(result).toEqual([{ model: 'cartesia/sonic', voice: '' }]);
  });
});

describe('TTS constructor fallback and connOptions', () => {
  it('normalizes language in constructor', () => {
    const tts = makeTts({ language: 'english' });
    expect(tts['opts'].language).toBe('en');
  });

  it('normalizes updated language values', () => {
    const tts = makeTts();
    tts.updateOptions({ language: 'en_US' });
    expect(tts['opts'].language).toBe(normalizeLanguage('en_US'));
  });

  it('fallback not given defaults to undefined', () => {
    const tts = makeTts();
    expect(tts['opts'].fallback).toBeUndefined();
    expect(tts['opts'].disableSystemDefaultFallback).toBe(false);
  });

  it('stores the system fallback opt-out', () => {
    const tts = makeTts({ disableSystemDefaultFallback: true });
    expect(tts['opts'].disableSystemDefaultFallback).toBe(true);
  });

  it('fallback single string is normalized', () => {
    const tts = makeTts({ fallback: 'deepgram/aura-2' });
    expect(tts['opts'].fallback).toEqual([{ model: 'deepgram/aura-2', voice: '' }]);
  });

  it('fallback single string with voice is normalized', () => {
    const tts = makeTts({ fallback: 'cartesia/sonic:my-voice' });
    expect(tts['opts'].fallback).toEqual([{ model: 'cartesia/sonic', voice: 'my-voice' }]);
  });

  it('fallback list of strings is normalized', () => {
    const tts = makeTts({ fallback: ['cartesia/sonic', 'deepgram/aura-2'] });
    expect(tts['opts'].fallback).toEqual([
      { model: 'cartesia/sonic', voice: '' },
      { model: 'deepgram/aura-2', voice: '' },
    ]);
  });

  it('fallback single FallbackModel is normalized to list', () => {
    const tts = makeTts({ fallback: { model: 'cartesia/sonic', voice: 'narrator' } });
    expect(tts['opts'].fallback).toEqual([{ model: 'cartesia/sonic', voice: 'narrator' }]);
  });

  it('fallback with extraKwargs is preserved', () => {
    const tts = makeTts({
      fallback: {
        model: 'cartesia/sonic',
        voice: 'narrator',
        extraKwargs: { duration: 30.0, speed: 'fast' },
      },
    });
    expect(tts['opts'].fallback).toEqual([
      {
        model: 'cartesia/sonic',
        voice: 'narrator',
        extraKwargs: { duration: 30.0, speed: 'fast' },
      },
    ]);
  });

  it('fallback mixed list is normalized', () => {
    const tts = makeTts({
      fallback: [
        'cartesia/sonic:voice1',
        { model: 'deepgram/aura-2', voice: 'custom', extraKwargs: { mip_opt_out: true } },
        'rime/mist',
      ],
    });
    expect(tts['opts'].fallback).toEqual([
      { model: 'cartesia/sonic', voice: 'voice1' },
      { model: 'deepgram/aura-2', voice: 'custom', extraKwargs: { mip_opt_out: true } },
      { model: 'rime/mist', voice: '' },
    ]);
  });

  it('connOptions not given uses default', () => {
    const tts = makeTts();
    expect(tts['opts'].connOptions).toEqual(DEFAULT_API_CONNECT_OPTIONS);
  });

  it('connOptions custom timeout', () => {
    const custom: APIConnectOptions = { timeoutMs: 30000, maxRetry: 3, retryIntervalMs: 2000 };
    const tts = makeTts({ connOptions: custom });
    expect(tts['opts'].connOptions).toEqual(custom);
    expect(tts['opts'].connOptions!.timeoutMs).toBe(30000);
  });

  it('connOptions custom maxRetry', () => {
    const custom: APIConnectOptions = { timeoutMs: 10000, maxRetry: 5, retryIntervalMs: 2000 };
    const tts = makeTts({ connOptions: custom });
    expect(tts['opts'].connOptions).toEqual(custom);
    expect(tts['opts'].connOptions!.maxRetry).toBe(5);
  });

  it('connOptions full custom', () => {
    const custom: APIConnectOptions = { timeoutMs: 60000, maxRetry: 10, retryIntervalMs: 2000 };
    const tts = makeTts({ connOptions: custom });
    expect(tts['opts'].connOptions).toEqual(custom);
    expect(tts['opts'].connOptions!.timeoutMs).toBe(60000);
    expect(tts['opts'].connOptions!.maxRetry).toBe(10);
    expect(tts['opts'].connOptions!.retryIntervalMs).toBe(2000);
  });
});

describe('TTS provider modelOptions', () => {
  it('accepts expanded Cartesia inference model options', () => {
    const modelOptions = {
      speed: 1.15,
      emotion: 'curious',
      add_timestamps: true,
    };

    const tts = new TTS({
      model: 'cartesia/sonic' as const,
      apiKey: 'test-key',
      apiSecret: 'test-secret',
      baseURL: 'https://example.livekit.cloud',
      modelOptions,
    });

    expect(tts['opts'].modelOptions).toEqual(modelOptions);
  });

  it('accepts Deepgram inference model options', () => {
    const modelOptions = { mip_opt_out: true };

    const tts = new TTS({
      model: 'deepgram/aura-2' as const,
      apiKey: 'test-key',
      apiSecret: 'test-secret',
      baseURL: 'https://example.livekit.cloud',
      modelOptions,
    });

    expect(tts['opts'].modelOptions).toEqual(modelOptions);
  });

  it('accepts Rime inference model options', () => {
    const modelOptions = {
      speed_alpha: 0.9,
      pause_between_brackets: true,
    };

    const tts = new TTS({
      model: 'rime/mistv2' as const,
      apiKey: 'test-key',
      apiSecret: 'test-secret',
      baseURL: 'https://example.livekit.cloud',
      modelOptions,
    });

    expect(tts['opts'].modelOptions).toEqual(modelOptions);
  });

  it('accepts Inworld inference model options', () => {
    const modelOptions = {
      timestamp_type: 'WORD' as const,
      apply_text_normalization: 'ON' as const,
    };

    const tts = new TTS({
      model: 'inworld/inworld-tts-1' as const,
      apiKey: 'test-key',
      apiSecret: 'test-secret',
      baseURL: 'https://example.livekit.cloud',
      modelOptions,
    });

    expect(tts['opts'].modelOptions).toEqual(modelOptions);
  });
});

describe('hasAlignedTranscript', () => {
  it('returns false for unknown provider', () => {
    expect(hasAlignedTranscript('rime/mistv2', { add_timestamps: true })).toBe(false);
    expect(hasAlignedTranscript('deepgram/aura-2', { timestamp_type: 'WORD' })).toBe(false);
  });

  it('returns false for an empty options payload', () => {
    expect(hasAlignedTranscript('cartesia/sonic', {})).toBe(false);
    expect(hasAlignedTranscript('inworld/inworld-tts-1', undefined)).toBe(false);
    expect(hasAlignedTranscript(undefined, { add_timestamps: true })).toBe(false);
  });

  it('detects Cartesia add_timestamps opt-in', () => {
    expect(hasAlignedTranscript('cartesia/sonic', { add_timestamps: true })).toBe(true);
    expect(hasAlignedTranscript('cartesia/sonic-3', { add_timestamps: false })).toBe(false);
  });

  it('detects Inworld WORD/CHARACTER timestamp types', () => {
    expect(hasAlignedTranscript('inworld/inworld-tts-1', { timestamp_type: 'WORD' })).toBe(true);
    expect(hasAlignedTranscript('inworld/inworld-tts-1', { timestamp_type: 'CHARACTER' })).toBe(
      true,
    );
    expect(
      hasAlignedTranscript('inworld/inworld-tts-1', {
        timestamp_type: 'TIMESTAMP_TYPE_UNSPECIFIED',
      }),
    ).toBe(false);
  });
});

describe('TTS alignedTranscript capability', () => {
  it('defaults to alignedTranscript=false when no opt-in is provided', () => {
    const tts = makeTts();
    expect(tts.capabilities.alignedTranscript).toBe(false);
  });

  it('reports alignedTranscript=true when Cartesia add_timestamps is set', () => {
    const tts = makeTts({
      model: 'cartesia/sonic',
      modelOptions: { add_timestamps: true },
    });
    expect(tts.capabilities.alignedTranscript).toBe(true);
  });

  it('reports alignedTranscript=true when Inworld timestamp_type is WORD', () => {
    const tts = makeTts({
      model: 'inworld/inworld-tts-1',
      modelOptions: { timestamp_type: 'WORD' },
    });
    expect(tts.capabilities.alignedTranscript).toBe(true);
  });

  it('reports AssemblyAI aligned transcripts by default unless explicitly disabled', () => {
    const capabilities = (modelOptions?: Record<string, unknown>) =>
      makeTts({
        model: 'assemblyai/assemblyai-tts-1',
        ...(modelOptions === undefined ? {} : { modelOptions }),
      }).capabilities.alignedTranscript;

    expect(capabilities()).toBe(true);
    expect(capabilities({ word_timestamps: true })).toBe(true);
    expect(capabilities({ word_timestamps: false })).toBe(false);
    expect(capabilities({ word_timestamps: 'no' })).toBe(true);
  });

  it('drops alignedTranscript when a server-side fallback cannot emit alignment', () => {
    const capabilities = (fallback: TTSFallbackModelType | TTSFallbackModelType[]) =>
      makeTts({ model: 'assemblyai/assemblyai-tts-1', fallback }).capabilities.alignedTranscript;

    expect(capabilities('deepgram/aura-2')).toBe(false);
    expect(capabilities({ model: 'cartesia/sonic', voice: 'v' })).toBe(false);
    expect(
      capabilities([
        { model: 'cartesia/sonic', voice: 'v', extraKwargs: { add_timestamps: true } },
        'assemblyai/assemblyai-tts-1',
      ]),
    ).toBe(true);
  });

  it('recomputes alignedTranscript when updateOptions changes modelOptions', () => {
    const tts = makeTts({ model: 'cartesia/sonic' });
    expect(tts.capabilities.alignedTranscript).toBe(false);

    tts.updateOptions({ modelOptions: { add_timestamps: true } });
    expect(tts.capabilities.alignedTranscript).toBe(true);

    tts.updateOptions({ modelOptions: { add_timestamps: false } });
    expect(tts.capabilities.alignedTranscript).toBe(false);
  });

  it('recomputes alignedTranscript when updateOptions changes the model', () => {
    const tts = makeTts({
      model: 'cartesia/sonic',
      modelOptions: { timestamp_type: 'WORD' },
    });
    expect(tts.capabilities.alignedTranscript).toBe(false);

    tts.updateOptions({ model: 'inworld/inworld-tts-1' });
    expect(tts.capabilities.alignedTranscript).toBe(true);
  });

  it('invalidates the connection pool when session-affecting options change', () => {
    const tts = makeTts({ model: 'cartesia/sonic' });
    const invalidateSpy = vi.spyOn(tts.pool, 'invalidate');

    tts.updateOptions({ modelOptions: { add_timestamps: true } });
    expect(invalidateSpy).toHaveBeenCalledTimes(1);

    tts.updateOptions({ model: 'deepgram/aura-2' });
    expect(invalidateSpy).toHaveBeenCalledTimes(2);

    tts.updateOptions({ voice: 'narrator' });
    expect(invalidateSpy).toHaveBeenCalledTimes(3);

    tts.updateOptions({ language: 'en' });
    expect(invalidateSpy).toHaveBeenCalledTimes(4);

    // Empty update should not churn the pool.
    tts.updateOptions({});
    expect(invalidateSpy).toHaveBeenCalledTimes(4);
  });
});

describeLiveKitInference('LiveKit Inference TTS integration', agents, async (harness) => {
  const models = [
    {
      model: 'cartesia/sonic-3',
      voice: '9626c31c-bec5-4cca-baa8-f8ba9e84c8bc',
    },
    { model: 'inworld/inworld-tts-2', voice: 'Ashley' },
    { model: 'rime/coda', voice: 'celeste' },
  ] as const;

  for (const options of models) {
    describe(options.model, async () => {
      await harness.tts(
        new TTS(options),
        new STT({
          model: 'deepgram/nova-3',
          modelOptions: { endpointing: 1000 },
        }),
        {
          streamingValidationStt: true,
        },
      );
    });
  }
});

describe('Inference TTS releaseIdleConnections', () => {
  it('closes pooled sockets and reconnects on the next use', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const address = server.address() as AddressInfo;
    const opened: WebSocket[] = [];
    const closed: number[] = [];
    server.on('connection', (socket) => {
      opened.push(socket);
      socket.on('close', (code) => closed.push(code));
    });

    const tts = makeTts({ baseURL: `http://127.0.0.1:${address.port}` });
    try {
      tts.prewarm();
      await vi.waitFor(() => expect(opened).toHaveLength(1));

      await tts.releaseIdleConnections();
      await vi.waitFor(() => expect(closed).toHaveLength(1));
      expect(closed[0]).not.toBe(1006);

      // the pool is still usable
      tts.prewarm();
      await vi.waitFor(() => expect(opened).toHaveLength(2));
    } finally {
      for (const client of server.clients) client.terminate();
      await tts.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('Inference TTS gateway drain', () => {
  it.each(['close', 'socket error'])('reports %s during synthesis promptly', async (failure) => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    server.on('connection', (socket) => {
      socket.on('message', (raw) => {
        const event = JSON.parse(raw.toString()) as { type: string };
        if (event.type === 'session.create') {
          socket.send(JSON.stringify({ type: 'session.created', session_id: 'session-1' }));
        } else if (event.type === 'session.flush' && failure === 'close') {
          socket.close(1001);
        }
      });
    });
    const original = WebSocket.prototype.send;
    const send = vi.spyOn(WebSocket.prototype, 'send').mockImplementation(function (
      this: WebSocket,
      ...args: Parameters<WebSocket['send']>
    ) {
      const data = args[0];
      if (
        failure === 'socket error' &&
        typeof data === 'string' &&
        JSON.parse(data).type === 'session.flush'
      ) {
        queueMicrotask(() => this.emit('error', new Error('test transport error')));
      }
      return original.apply(this, args);
    });
    const tts = makeTts({
      baseURL: `http://127.0.0.1:${port}`,
      connOptions: { maxRetry: 0, retryIntervalMs: 0, timeoutMs: 10_000 },
    });
    const errors: unknown[] = [];
    tts.on('error', ({ error }) => errors.push(error));
    const synth = tts.stream();
    try {
      synth.updateInputStream(
        new ReadableStream<string>({
          start(controller) {
            controller.enqueue('Hello.');
            controller.close();
          },
        }),
      );
      await vi.waitFor(
        () =>
          expect(errors[0]).toBeInstanceOf(
            failure === 'close' ? APIStatusError : APIConnectionError,
          ),
        { timeout: 1_000 },
      );
    } finally {
      send.mockRestore();
      await synth.close();
      await tts.close();
      for (const client of server.clients) client.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it.each(['idle', 'synthesizing', 'closed'])(
    'gets the next turn off the %s pooled socket',
    async (state) => {
      const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
      await once(server, 'listening');
      const { port } = server.address() as AddressInfo;
      const requests: Array<{ socket: WebSocket; event: Record<string, unknown> }> = [];
      const tts = makeTts({
        baseURL: `http://127.0.0.1:${port}`,
        connOptions: { maxRetry: 0, retryIntervalMs: 0, timeoutMs: 2_000 },
      });
      server.on('connection', (socket) => {
        socket.on('message', (raw) => {
          const event = JSON.parse(raw.toString()) as Record<string, unknown>;
          requests.push({ socket, event });
          if (event.type === 'session.create') {
            socket.send(JSON.stringify({ type: 'session.created', session_id: 'session-1' }));
          }
        });
      });
      const synthesize = async () => {
        const synth = tts.stream();
        try {
          synth.updateInputStream(
            new ReadableStream<string>({
              start(controller) {
                controller.enqueue('Hello.');
                controller.close();
              },
            }),
          );
          const output = [];
          for await (const frame of synth) {
            if (typeof frame !== 'symbol') output.push(frame);
          }
          return output;
        } finally {
          await synth.close();
        }
      };
      const sendAudio = (socket: WebSocket) => {
        socket.send(
          JSON.stringify({
            type: 'output_audio',
            session_id: 'session-1',
            audio: Buffer.alloc(640).toString('base64'),
          }),
        );
        socket.send(JSON.stringify({ type: 'done', session_id: 'session-1' }));
      };
      try {
        tts.prewarm();
        await vi.waitFor(() => expect(requests[0]?.event.type).toBe('session.create'));
        const first = requests[0]!.socket;
        expect(requests[0]!.event.handoff_protocol).toBe(1);

        const firstTurn = state === 'synthesizing' ? synthesize() : undefined;
        if (firstTurn) {
          void firstTurn.catch(() => {});
          await vi.waitFor(() =>
            expect(requests.some(({ event }) => event.type === 'session.flush')).toBe(true),
          );
        }

        if (state === 'closed') {
          const closed = once(first, 'close');
          first.close();
          await closed;
        } else {
          first.send(JSON.stringify({ type: 'session.handoff.request', handoff_id: 'tts-drain' }));
        }
        if (firstTurn) {
          await new Promise((resolve) => setTimeout(resolve, 75));
          expect(requests.filter(({ event }) => event.type === 'session.handoff.complete')).toEqual(
            [],
          );
          sendAudio(first);
          expect(await firstTurn).toHaveLength(1);
        }

        const expectedAck =
          state === 'closed'
            ? []
            : [
                {
                  socket: first,
                  event: { type: 'session.handoff.complete', handoff_id: 'tts-drain' },
                },
              ];
        if (state !== 'closed') {
          await vi.waitFor(() =>
            expect(requests.filter(({ event }) => event.type === 'session.create')).toHaveLength(2),
          );
        }
        expect(requests.filter(({ event }) => event.type === 'session.handoff.complete')).toEqual(
          expectedAck,
        );
        const secondTurn = synthesize();
        void secondTurn.catch(() => {});
        await vi.waitFor(() =>
          expect(requests.filter(({ event }) => event.type === 'session.create')).toHaveLength(2),
        );
        const next = requests.find(({ socket }) => socket !== first)!.socket;
        await vi.waitFor(() =>
          expect(
            requests.some(({ socket, event }) => socket === next && event.type === 'session.flush'),
          ).toBe(true),
        );
        sendAudio(next);
        expect(await secondTurn).toHaveLength(1);
      } finally {
        await tts.close();
        for (const client of server.clients) client.terminate();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );
});

describe('TTS stream registry', () => {
  it('forgets a stream once it settles', async () => {
    // nothing listens on this port: the stream fails to connect and settles
    const tts = makeTts({ baseURL: 'http://127.0.0.1:1' });
    tts.on('error', () => {});
    try {
      const streams = (tts as unknown as { streams: Set<unknown> }).streams;
      for (let i = 0; i < 3; i++) {
        const stream = tts.stream({
          connOptions: { maxRetry: 0, timeoutMs: 1000, retryIntervalMs: 0 },
        });
        expect(streams.has(stream)).toBe(true);
        stream.pushText('hello');
        stream.endInput();
        for await (const _ of stream) {
          // drain
        }
        await vi.waitFor(() => expect(streams.has(stream)).toBe(false));
      }
      expect(streams.size).toBe(0);
    } finally {
      await tts.close();
    }
  });
});

describe('Inference TTS gateway error frames', () => {
  async function runWithErrorFrame(frame: Record<string, unknown>, connOptions: APIConnectOptions) {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    let connections = 0;
    server.on('connection', (socket) => {
      connections++;
      socket.on('message', (raw) => {
        const event = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (event.type === 'session.flush') {
          socket.send(JSON.stringify({ session_id: `s${connections}`, ...frame }));
        }
      });
    });

    const tts = makeTts({ baseURL: `http://127.0.0.1:${port}` });
    const errors: TTSError[] = [];
    tts.on('error', (e: TTSError) => errors.push(e));
    const stream = tts.stream({ connOptions });
    try {
      stream.pushText('Hello there.');
      stream.endInput();
      for await (const _ of stream) {
        // drain
      }
      return { connections, errors };
    } finally {
      stream.close();
      for (const client of server.clients) client.terminate();
      await tts.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  it('does not retry a frame marked retryable:false and reports its code and data', async () => {
    const { connections, errors } = await runWithErrorFrame(
      { type: 'error', code: 'BAD_REQUEST', data: 'x', retryable: false },
      { maxRetry: 3, retryIntervalMs: 0, timeoutMs: 2_000 },
    );

    expect(connections).toBe(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.recoverable).toBe(false);
    const error = errors[0]!.error as APIError;
    expect(error).toBeInstanceOf(APIError);
    expect(error.retryable).toBe(false);
    expect(error.message).toContain('x');
    expect(error.message).toContain('BAD_REQUEST');
  });

  it('keeps retrying a frame without a retryable field', async () => {
    const maxRetry = 2;
    const { connections, errors } = await runWithErrorFrame(
      { type: 'error', code: 'SERVER_ERROR', data: 'boom' },
      { maxRetry, retryIntervalMs: 0, timeoutMs: 2_000 },
    );

    expect(connections).toBe(maxRetry + 1);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.recoverable).toBe(false);
  });

  it('puts code and data in the message of a retryable frame', async () => {
    const maxRetry = 2;
    const { connections, errors } = await runWithErrorFrame(
      { type: 'error', code: 'SERVER_ERROR', data: 'boom', retryable: true },
      { maxRetry, retryIntervalMs: 0, timeoutMs: 2_000 },
    );

    expect(connections).toBe(maxRetry + 1);
    expect(errors).toHaveLength(1);
    const error = errors[0]!.error as APIError;
    expect(error.retryable).toBe(true);
    expect(error.message).toContain('boom');
    expect(error.message).toContain('SERVER_ERROR');
  });

  it('accepts a numeric code and surfaces it as a string', async () => {
    const { errors } = await runWithErrorFrame(
      { type: 'error', code: 4001, data: 'boom', retryable: false },
      { maxRetry: 0, retryIntervalMs: 0, timeoutMs: 2_000 },
    );

    expect(errors).toHaveLength(1);
    const error = errors[0]!.error as APIError;
    expect(error.message).toContain('4001: boom');
    expect((error.body as { code?: unknown }).code).toBe('4001');
  });

  it('treats retryable:null as retryable', async () => {
    const maxRetry = 2;
    const { connections, errors } = await runWithErrorFrame(
      { type: 'error', code: 'SERVER_ERROR', data: 'boom', retryable: null },
      { maxRetry, retryIntervalMs: 0, timeoutMs: 2_000 },
    );

    expect(connections).toBe(maxRetry + 1);
    expect(errors).toHaveLength(1);
  });

  it('falls back to message when data is an empty string', async () => {
    const { errors } = await runWithErrorFrame(
      { type: 'error', code: 'SERVER_ERROR', data: '', message: 'x', retryable: false },
      { maxRetry: 0, retryIntervalMs: 0, timeoutMs: 2_000 },
    );

    const error = errors[0]!.error as APIError;
    expect(error.message).toBe('LiveKit TTS returned error: SERVER_ERROR: x');
  });

  it('logs an error frame on an idle pooled socket and keeps the socket usable', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const sockets: WebSocket[] = [];
    server.on('connection', (socket) => {
      sockets.push(socket);
      socket.on('message', (raw) => {
        const event = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (event.type !== 'session.flush') return;
        socket.send(
          JSON.stringify({
            type: 'output_audio',
            session_id: 's1',
            audio: Buffer.alloc(3200).toString('base64'),
          }),
        );
        socket.send(JSON.stringify({ type: 'done', session_id: 's1' }));
      });
    });

    const warn = vi.spyOn(log(), 'warn');
    const tts = makeTts({ baseURL: `http://127.0.0.1:${port}` });
    try {
      tts.prewarm();
      await vi.waitFor(() => expect(sockets).toHaveLength(1));
      sockets[0]!.send(
        JSON.stringify({ type: 'error', session_id: 's1', code: 'SERVER_ERROR', data: 'boom' }),
      );
      await vi.waitFor(() =>
        expect(warn).toHaveBeenCalledWith(
          expect.objectContaining({ code: 'SERVER_ERROR', data: 'boom' }),
          expect.stringContaining('idle'),
        ),
      );

      const stream = tts.stream({
        connOptions: { maxRetry: 0, retryIntervalMs: 0, timeoutMs: 2_000 },
      });
      const errors: TTSError[] = [];
      tts.on('error', (e: TTSError) => errors.push(e));
      stream.pushText('Hello there.');
      stream.endInput();
      const audio = [];
      for await (const event of stream) if (typeof event !== 'symbol') audio.push(event);
      stream.close();

      expect(errors).toHaveLength(0);
      expect(audio.length).toBeGreaterThan(0);
      expect(sockets).toHaveLength(1);
    } finally {
      warn.mockRestore();
      for (const client of server.clients) client.terminate();
      await tts.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
