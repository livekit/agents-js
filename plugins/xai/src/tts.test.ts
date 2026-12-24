// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { APIStatusError, initializeLogger, tts, waitForWebSocketOpen } from '@livekit/agents';
import { once } from 'node:events';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { type WebSocket as ServerWebSocket, WebSocket, WebSocketServer } from 'ws';
import type { GrokVoices } from './tts.js';
import { TTS } from './tts.js';

const CANONICAL_GROK_VOICES = [
  'carina',
  'zagan',
  'helix',
  'orion',
  'luna',
  'iris',
  'altair',
  'zenith',
  'perseus',
  'helios',
  'lux',
  'kepler',
  'rigel',
  'cosmo',
  'celeste',
  'ursa',
  'sirius',
  'lumen',
  'castor',
  'naksh',
  'atlas',
  'ara',
  'eve',
  'leo',
  'rex',
  'sal',
] as const satisfies readonly GrokVoices[];

const LEGACY_GROK_VOICES = [
  'Ara',
  'Eve',
  'Leo',
  'Rex',
  'Sal',
] as const satisfies readonly GrokVoices[];

beforeAll(() => {
  initializeLogger({ pretty: false, level: 'silent' });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function startWebSocketServer() {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(wss, 'listening');

  const address = wss.address();
  if (address === null || typeof address === 'string') {
    throw new Error('expected websocket server to listen on a TCP port');
  }

  return { wss, url: `ws://127.0.0.1:${address.port}` };
}

async function closeWebSocketServer(wss: WebSocketServer): Promise<void> {
  for (const client of wss.clients) {
    client.close();
  }
  await new Promise<void>((resolve) => wss.close(() => resolve()));
}

const AUDIO_CHUNK = Buffer.alloc(4_800).toString('base64');

function graph(text: string, start: number, step = 0.1) {
  return {
    graph_chars: [...text],
    graph_times: [...text].map((_, i) => [start + i * step, start + (i + 1) * step]),
  };
}

function serveTTS(
  wss: WebSocketServer,
  framesForUtterance: (index: number) => Record<string, unknown>[],
) {
  const deltas: string[][] = [];
  let utteranceIndex = 0;
  wss.on('connection', (ws) => {
    let currentDeltas: string[] = [];
    ws.on('message', (raw) => {
      const message = JSON.parse(raw.toString()) as { type: string; delta?: string };
      if (message.type === 'text.delta' && message.delta !== undefined) {
        currentDeltas.push(message.delta);
      }
      if (message.type !== 'text.done') return;

      deltas.push(currentDeltas);
      currentDeltas = [];
      for (const timestamps of framesForUtterance(utteranceIndex++)) {
        ws.send(
          JSON.stringify({
            type: 'audio.delta',
            delta: AUDIO_CHUNK,
            ...(Object.keys(timestamps).length > 0 ? { audio_timestamps: timestamps } : {}),
          }),
        );
      }
      ws.send(JSON.stringify({ type: 'audio.done' }));
    });
  });
  return deltas;
}

async function synthesizeSegments(xai: TTS, segments: string[]) {
  const stream = xai.stream();
  for (const segment of segments) {
    stream.pushText(segment);
    stream.flush();
  }
  stream.endInput();

  const events: tts.SynthesizedAudio[] = [];
  try {
    for await (const event of stream) {
      if (event !== tts.SynthesizeStream.END_OF_STREAM) events.push(event);
    }
  } finally {
    stream.close();
  }
  return events;
}

function useLocalServer(xai: TTS, url: string) {
  vi.spyOn(xai, 'connectWs').mockImplementation(async () => {
    const ws = new WebSocket(url);
    await once(ws, 'open');
    return ws;
  });
}

describe('xAI TTS', () => {
  it('supports canonical and legacy Grok voice names', () => {
    expect(CANONICAL_GROK_VOICES).toHaveLength(26);
    expect(LEGACY_GROK_VOICES).toEqual(['Ara', 'Eve', 'Leo', 'Rex', 'Sal']);
  });

  it('reports its streaming capabilities and provider metadata', async () => {
    const xai = new TTS({ apiKey: 'test-key' });
    try {
      expect(xai.capabilities.streaming).toBe(true);
      expect(xai.capabilities.alignedTranscript).toBe(false);
      expect(xai.sampleRate).toBe(24_000);
      expect(xai.numChannels).toBe(1);
      expect(xai.provider).toBe('xAI');
      expect(xai.model).toBe('unknown');
    } finally {
      await xai.close();
    }
  });

  it('redacts API keys from rejected WebSocket handshakes', async () => {
    const secret = 'secret-api-key-do-not-log';
    const wss = new WebSocketServer({
      host: '127.0.0.1',
      port: 0,
      verifyClient: (_info, done) => done(false, 401, 'Unauthorized'),
    });
    await once(wss, 'listening');
    const address = wss.address();
    if (address === null || typeof address === 'string') {
      throw new Error('expected websocket server to listen on a TCP port');
    }
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${address.port}`, {
        headers: { Authorization: `Bearer ${secret}` },
        handshakeTimeout: 5_000,
      });
      const error = await waitForWebSocketOpen(ws, 'xAI').catch((error: unknown) => error);

      expect(error).toBeInstanceOf(APIStatusError);
      expect((error as APIStatusError).statusCode).toBe(401);
      expect((error as Error).message).not.toContain(secret);
      expect(String(error)).not.toContain(secret);
    } finally {
      await closeWebSocketServer(wss);
    }
  });

  it('requests and emits per-character timestamps ahead of their audio', async () => {
    const { wss, url } = await startWebSocketServer();
    const deltas = serveTTS(wss, () => [graph('Hi th', 0), graph('ere ', 0.5)]);
    const xai = new TTS({ apiKey: 'test-key', wordTimestamps: true });
    useLocalServer(xai, url);

    try {
      const events = await synthesizeSegments(xai, ['Hi there']);
      const timed = events.flatMap((event) => event.timedTranscripts ?? []);

      expect(xai.capabilities.alignedTranscript).toBe(true);
      expect(deltas).toEqual([['Hi ', 'there ']]);
      expect(timed.map(({ text }) => text).join('')).toBe('Hi there ');
      expect(timed.slice(4, 6)).toMatchObject([
        { text: 'h', startTime: 0.4, endTime: 0.5 },
        { text: 'e', startTime: 0.5, endTime: 0.6 },
      ]);
      expect(events[0]?.timedTranscripts?.map(({ text }) => text).join('')).toBe('Hi th');
      expect(events[1]?.timedTranscripts?.map(({ text }) => text).join('')).toBe('ere ');
    } finally {
      await xai.close();
      await closeWebSocketServer(wss);
    }
  });

  it('does not emit timestamps when word timestamps are disabled', async () => {
    const { wss, url } = await startWebSocketServer();
    serveTTS(wss, () => [graph('Hi ', 0)]);
    const xai = new TTS({ apiKey: 'test-key', wordTimestamps: false });
    useLocalServer(xai, url);

    try {
      const events = await synthesizeSegments(xai, ['Hi']);
      expect(events).not.toHaveLength(0);
      expect(events.flatMap((event) => event.timedTranscripts ?? [])).toEqual([]);
    } finally {
      await xai.close();
      await closeWebSocketServer(wss);
    }
  });

  it('keeps audio when timestamps are malformed', async () => {
    const { wss, url } = await startWebSocketServer();
    serveTTS(wss, () => [
      { graph_chars: ['H', 'i'], graph_times: [[0, 0.1]] },
      { graph_chars: ['H', 'i'] },
      {
        graph_chars: [null, 'i'],
        graph_times: [
          [0, 0.1],
          [0.1, 0.2],
        ],
      },
      { graph_chars: ['H'], graph_times: [['x', 0.1]] },
    ]);
    const xai = new TTS({ apiKey: 'test-key', wordTimestamps: true });
    useLocalServer(xai, url);

    try {
      const events = await synthesizeSegments(xai, ['Hi']);
      expect(events).toHaveLength(4);
      expect(events.flatMap((event) => event.timedTranscripts ?? [])).toEqual([]);
    } finally {
      await xai.close();
      await closeWebSocketServer(wss);
    }
  });

  it.each([
    [undefined, false],
    [true, true],
    [false, false],
  ])('sets with_timestamps only when enabled (%s)', async (wordTimestamps, enabled) => {
    const { wss, url } = await startWebSocketServer();
    const requests: string[] = [];
    wss.on('connection', (_ws: ServerWebSocket, request) => requests.push(request.url ?? ''));
    const NativeURL = URL;
    vi.stubGlobal(
      'URL',
      class extends NativeURL {
        constructor(input: string | URL, base?: string | URL) {
          super(String(input).startsWith('wss://api.x.ai/') ? `${url}/v1/tts` : input, base);
        }
      },
    );
    const xai = new TTS({ apiKey: 'test-key', wordTimestamps });

    try {
      const ws = await xai.connectWs(1_000);
      ws.close();
      expect(new NativeURL(requests[0]!, url).searchParams.get('with_timestamps')).toBe(
        enabled ? 'true' : null,
      );
      expect(xai.capabilities.alignedTranscript).toBe(enabled);
    } finally {
      vi.unstubAllGlobals();
      await xai.close();
      await closeWebSocketServer(wss);
    }
  });
});

describe('xAI TTS websocket pool', () => {
  it('reuses fresh connections and rotates them after 1800 seconds', async () => {
    const { wss, url } = await startWebSocketServer();
    const audio = Buffer.alloc(4_800).toString('base64');
    let connectionCount = 0;

    wss.on('connection', (ws) => {
      connectionCount++;
      ws.on('message', (raw) => {
        const message = JSON.parse(raw.toString());
        if (message.type === 'text.done') {
          ws.send(JSON.stringify({ type: 'audio.delta', delta: audio }));
          ws.send(JSON.stringify({ type: 'audio.done' }));
        }
      });
    });

    const xai = new TTS({ apiKey: 'test-key' });
    vi.spyOn(xai, 'connectWs').mockImplementation(async () => {
      const ws = new WebSocket(url);
      await once(ws, 'open');
      return ws;
    });

    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    try {
      const first = await xai.synthesize('first utterance').collect();
      now += 1_000;
      const second = await xai.synthesize('second utterance').collect();

      expect(first.samplesPerChannel).toBeGreaterThan(0);
      expect(second.samplesPerChannel).toBeGreaterThan(0);
      expect(connectionCount).toBe(1);

      now += 1_800_001;
      const third = await xai.synthesize('third utterance').collect();

      expect(third.samplesPerChannel).toBeGreaterThan(0);
      expect(connectionCount).toBe(2);
    } finally {
      await xai.close();
      await closeWebSocketServer(wss);
    }
  });

  it('synthesizes multiple flushed segments over one connection', async () => {
    const { wss, url } = await startWebSocketServer();
    const audio = Buffer.alloc(4_800).toString('base64');
    let connectionCount = 0;

    wss.on('connection', (ws) => {
      connectionCount++;
      ws.on('message', (raw) => {
        const message = JSON.parse(raw.toString());
        if (message.type === 'text.done') {
          ws.send(JSON.stringify({ type: 'audio.delta', delta: audio }));
          ws.send(JSON.stringify({ type: 'audio.done' }));
        }
      });
    });

    const xai = new TTS({ apiKey: 'test-key' });
    vi.spyOn(xai, 'connectWs').mockImplementation(async () => {
      const ws = new WebSocket(url);
      await once(ws, 'open');
      return ws;
    });

    const stream = xai.stream();
    try {
      stream.pushText('first segment');
      stream.flush();
      stream.pushText('second segment');
      stream.endInput();

      let finalFrames = 0;
      for await (const event of stream) {
        if (event === tts.SynthesizeStream.END_OF_STREAM) continue;
        if (event.final) finalFrames++;
      }

      expect(finalFrames).toBe(2);
      expect(connectionCount).toBe(1);
    } finally {
      stream.close();
      await xai.close();
      await closeWebSocketServer(wss);
    }
  });

  it('restarts timestamps for each utterance on a reused connection', async () => {
    const { wss, url } = await startWebSocketServer();
    let connectionCount = 0;
    wss.on('connection', () => connectionCount++);
    serveTTS(wss, () => [graph('word ', 0)]);
    const xai = new TTS({ apiKey: 'test-key', wordTimestamps: true });
    useLocalServer(xai, url);

    try {
      const events = await synthesizeSegments(xai, ['word', 'word']);
      const timed = events.flatMap((event) => event.timedTranscripts ?? []);
      const firstStarts = timed.slice(0, 5).map(({ startTime }) => startTime);
      const secondStarts = timed.slice(5).map(({ startTime }) => startTime);
      expect(connectionCount).toBe(1);
      expect(timed.map(({ text }) => text).join('')).toBe('word word ');
      expect(secondStarts).toEqual(firstStarts);
      firstStarts.forEach((start, index) => expect(start).toBeCloseTo(index * 0.1));
    } finally {
      await xai.close();
      await closeWebSocketServer(wss);
    }
  });
});
