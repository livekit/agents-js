// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { log } from '@livekit/agents';
import { VAD } from '@livekit/agents-plugin-silero';
import { stt } from '@livekit/agents-plugins-test';
import { AudioFrame } from '@livekit/rtc-node';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { STT } from './stt.js';

async function startWebSocketServer() {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(wss, 'listening');
  const address = wss.address() as AddressInfo;
  return { wss, baseUrl: `ws://127.0.0.1:${address.port}` };
}

async function closeWebSocketServer(wss: WebSocketServer): Promise<void> {
  for (const client of wss.clients) client.close();
  await new Promise<void>((resolve) => wss.close(() => resolve()));
}

async function waitUntil(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out waiting for condition');
}

it('preserves the first audio frame after a WebSocket reconnect', async () => {
  const { wss, baseUrl } = await startWebSocketServer();
  const received: number[][] = [];
  wss.on('connection', (ws) => {
    const frames: number[] = [];
    const firstConnection = received.length === 0;
    received.push(frames);
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        const audio = Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.isBuffer(data)
            ? data
            : Buffer.from(data);
        frames.push(audio.readInt16LE());
        if (firstConnection) ws.terminate();
      }
    });
  });

  const stream = new STT({ apiKey: 'test-key', baseUrl }).stream();
  const audioFrame = (value: number) =>
    new AudioFrame(new Int16Array(800).fill(value), 16000, 1, 800);
  try {
    stream.pushFrame(audioFrame(100));
    await waitUntil(() => received.length === 2);
    stream.pushFrame(audioFrame(200));
    stream.pushFrame(audioFrame(300));
    await waitUntil(() => received[1]!.length > 0);
    expect(received[1]![0]).toBe(200);
    await waitUntil(() => received[1]!.length === 2);
    expect(received).toEqual([[100], [200, 300]]);
  } finally {
    stream.close();
    await closeWebSocketServer(wss);
  }
});

describe('AssemblyAI options', () => {
  it('accepts u3-rt-pro-beta-1', () => {
    const stt = new STT({ apiKey: 'test-key', speechModel: 'u3-rt-pro-beta-1' });

    expect(stt.model).toBe('u3-rt-pro-beta-1');
  });

  it('accepts u3-pro parameters for u3-rt-pro-beta-1', () => {
    expect(
      () =>
        new STT({
          apiKey: 'test-key',
          speechModel: 'u3-rt-pro-beta-1',
          prompt: 'medical dictation',
          agentContext: "The agent asked for the patient's name.",
          previousContextNTurns: 10,
        }),
    ).not.toThrow();
  });

  it('accepts universal-3-6-pro', () => {
    const stt = new STT({ apiKey: 'test-key', speechModel: 'universal-3-6-pro' });

    expect(stt.model).toBe('universal-3-6-pro');
  });

  it('accepts u3-pro parameters for universal-3-6-pro', async () => {
    const { wss, baseUrl } = await startWebSocketServer();
    let requestUrl = '';

    wss.on('connection', (_ws, req) => {
      requestUrl = req.url ?? '';
    });

    try {
      const stream = new STT({
        apiKey: 'test-key',
        baseUrl,
        speechModel: 'universal-3-6-pro',
        prompt: 'medical dictation',
        agentContext: "The agent asked for the patient's name.",
        previousContextNTurns: 10,
        interruptionDelay: 300,
        voiceFocus: 'near-field',
        mode: 'max_accuracy',
        languageCodes: ['en', 'es'],
      }).stream();

      await waitUntil(() => requestUrl !== '');
      stream.close();

      const url = new URL(`ws://127.0.0.1${requestUrl}`);
      expect(url.searchParams.get('speech_model')).toBe('universal-3-6-pro');
      expect(url.searchParams.get('prompt')).toBe('medical dictation');
      expect(url.searchParams.get('agent_context')).toBe("The agent asked for the patient's name.");
      expect(url.searchParams.get('previous_context_n_turns')).toBe('10');
      expect(url.searchParams.get('interruption_delay')).toBe('300');
      expect(url.searchParams.get('voice_focus')).toBe('near-field');
      expect(url.searchParams.get('mode')).toBe('max_accuracy');
      expect(JSON.parse(url.searchParams.get('language_codes')!)).toEqual(['en', 'es']);
    } finally {
      await closeWebSocketServer(wss);
    }
  });

  it('applies u3-pro connection defaults to universal-3-6-pro', async () => {
    const { wss, baseUrl } = await startWebSocketServer();
    let requestUrl = '';

    wss.on('connection', (_ws, req) => {
      requestUrl = req.url ?? '';
    });

    try {
      const stream = new STT({
        apiKey: 'test-key',
        baseUrl,
        speechModel: 'universal-3-6-pro',
      }).stream();

      await waitUntil(() => requestUrl !== '');
      stream.close();

      const url = new URL(`ws://127.0.0.1${requestUrl}`);
      expect(url.searchParams.get('speech_model')).toBe('universal-3-6-pro');
      expect(url.searchParams.get('min_turn_silence')).toBe('100');
      expect(url.searchParams.get('max_turn_silence')).toBe('100');
      expect(url.searchParams.get('language_detection')).toBe('true');
    } finally {
      await closeWebSocketServer(wss);
    }
  });

  it('accepts assemblyai-stt-3-7-realtime-agent', () => {
    const stt = new STT({
      apiKey: 'test-key',
      speechModel: 'assemblyai-stt-3-7-realtime-agent',
    });

    expect(stt.model).toBe('assemblyai-stt-3-7-realtime-agent');
  });

  it('accepts u3-pro parameters for assemblyai-stt-3-7-realtime-agent', async () => {
    const { wss, baseUrl } = await startWebSocketServer();
    let requestUrl = '';

    wss.on('connection', (_ws, req) => {
      requestUrl = req.url ?? '';
    });

    try {
      const stream = new STT({
        apiKey: 'test-key',
        baseUrl,
        speechModel: 'assemblyai-stt-3-7-realtime-agent',
        prompt: 'medical dictation',
        agentContext: "The agent asked for the patient's name.",
        previousContextNTurns: 10,
        continuousPartials: true,
        interruptionDelay: 300,
        voiceFocus: 'near-field',
        voiceFocusThreshold: 0.5,
        mode: 'max_accuracy',
        languageCodes: ['en', 'es'],
      }).stream();

      await waitUntil(() => requestUrl !== '');
      stream.close();

      const url = new URL(`ws://127.0.0.1${requestUrl}`);
      expect(url.searchParams.get('speech_model')).toBe('assemblyai-stt-3-7-realtime-agent');
      expect(url.searchParams.get('prompt')).toBe('medical dictation');
      expect(url.searchParams.get('agent_context')).toBe("The agent asked for the patient's name.");
      expect(url.searchParams.get('previous_context_n_turns')).toBe('10');
      expect(url.searchParams.get('continuous_partials')).toBe('true');
      expect(url.searchParams.get('interruption_delay')).toBe('300');
      expect(url.searchParams.get('voice_focus')).toBe('near-field');
      expect(url.searchParams.get('voice_focus_threshold')).toBe('0.5');
      expect(url.searchParams.get('mode')).toBe('max_accuracy');
      expect(JSON.parse(url.searchParams.get('language_codes')!)).toEqual(['en', 'es']);
    } finally {
      await closeWebSocketServer(wss);
    }
  });

  it('applies u3-pro connection defaults to assemblyai-stt-3-7-realtime-agent', async () => {
    const { wss, baseUrl } = await startWebSocketServer();
    let requestUrl = '';

    wss.on('connection', (_ws, req) => {
      requestUrl = req.url ?? '';
    });

    try {
      const stream = new STT({
        apiKey: 'test-key',
        baseUrl,
        speechModel: 'assemblyai-stt-3-7-realtime-agent',
      }).stream();

      await waitUntil(() => requestUrl !== '');
      stream.close();

      const url = new URL(`ws://127.0.0.1${requestUrl}`);
      expect(url.searchParams.get('speech_model')).toBe('assemblyai-stt-3-7-realtime-agent');
      expect(url.searchParams.get('min_turn_silence')).toBe('100');
      expect(url.searchParams.get('max_turn_silence')).toBe('100');
      expect(url.searchParams.get('language_detection')).toBe('true');
    } finally {
      await closeWebSocketServer(wss);
    }
  });

  it('defaults to assemblyai-stt-3-7-realtime-agent', () => {
    const stt = new STT({ apiKey: 'test-key' });

    expect(stt.model).toBe('assemblyai-stt-3-7-realtime-agent');
  });

  it('accepts u3-pro parameters with the deprecated alias', () => {
    const stt = new STT({ apiKey: 'test-key', speechModel: 'u3-pro', continuousPartials: true });

    expect(stt.model).toBe('assemblyai-stt-3-7-realtime-agent');
  });

  it('warns and rewrites the deprecated u3-pro alias to the default model', () => {
    const warn = vi.spyOn(log(), 'warn').mockImplementation(() => undefined);

    try {
      const stt = new STT({ apiKey: 'test-key', speechModel: 'u3-pro' });

      expect(stt.model).toBe('assemblyai-stt-3-7-realtime-agent');
      expect(warn).toHaveBeenCalledOnce();
      expect(warn.mock.calls[0]?.[0]).toContain('assemblyai-stt-3-7-realtime-agent');
    } finally {
      warn.mockRestore();
    }
  });

  it('limits assemblyai-stt-3-7-realtime-agent to 10 language codes', () => {
    expect(
      () =>
        new STT({
          apiKey: 'test-key',
          speechModel: 'assemblyai-stt-3-7-realtime-agent',
          languageCodes: ['en', 'es', 'fr', 'de', 'it', 'pt', 'nl', 'pl', 'ru', 'ja', 'ko'],
        }),
    ).toThrow(/at most 10/);
  });

  it('allows family-only options for every u3-pro family model', () => {
    const models = [
      'u3-rt-pro',
      'u3-rt-pro-beta-1',
      'universal-3-5-pro',
      'universal-3-6-pro',
      'assemblyai-stt-3-7-realtime-agent',
    ] as const;

    for (const speechModel of models) {
      expect(
        () =>
          new STT({
            apiKey: 'test-key',
            speechModel,
            voiceFocus: 'far-field',
            mode: 'min_latency',
            languageCodes: ['en', 'es'],
          }),
      ).not.toThrow();
    }
  });

  it('enables chat context by default for every u3-pro family model', () => {
    const models = [
      'u3-rt-pro',
      'u3-rt-pro-beta-1',
      'universal-3-5-pro',
      'universal-3-6-pro',
      'assemblyai-stt-3-7-realtime-agent',
      'u3-pro',
    ] as const;

    for (const speechModel of models) {
      expect(new STT({ apiKey: 'test-key', speechModel }).capabilities.chatContext).toBe(true);
    }
  });

  it('requires a u3-rt-pro model for agentContext', () => {
    expect(
      () =>
        new STT({
          apiKey: 'test-key',
          speechModel: 'universal-streaming-english',
          agentContext: 'hello',
        }),
    ).toThrow(/agentContext/);
  });

  it('requires a u3-rt-pro model for previousContextNTurns', () => {
    expect(
      () =>
        new STT({
          apiKey: 'test-key',
          speechModel: 'universal-streaming-english',
          previousContextNTurns: 5,
        }),
    ).toThrow(/previousContextNTurns/);
  });

  it('forwards inactivity timeout to the streaming query', async () => {
    const { wss, baseUrl } = await startWebSocketServer();
    let requestUrl = '';

    wss.on('connection', (_ws, req) => {
      requestUrl = req.url ?? '';
    });

    try {
      const stream = new STT({
        apiKey: 'test-key',
        baseUrl,
        inactivityTimeout: 45,
      }).stream();

      await waitUntil(() => requestUrl !== '');
      stream.close();

      const url = new URL(`ws://127.0.0.1${requestUrl}`);
      expect(url.pathname).toBe('/v3/ws');
      expect(url.searchParams.get('inactivity_timeout')).toBe('45');
    } finally {
      await closeWebSocketServer(wss);
    }
  });
});

const hasAssemblyAIApiKey = Boolean(process.env.ASSEMBLYAI_API_KEY);

if (hasAssemblyAIApiKey) {
  describe('AssemblyAI', async () => {
    await stt(new STT(), await VAD.load(), { nonStreaming: false });
  });
} else {
  describe('AssemblyAI', () => {
    it.skip('requires ASSEMBLYAI_API_KEY', () => {});
  });
}
