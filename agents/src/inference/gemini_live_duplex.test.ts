// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { VideoBufferType, VideoFrame } from '@livekit/rtc-node';
import { once } from 'node:events';
import { type IncomingHttpHeaders, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type WebSocket, WebSocketServer } from 'ws';
import { APIStatusError } from '../_exceptions.js';
import { ProviderTool, ToolContext } from '../llm/tool_context.js';
import { DuplexModel, isDuplexModel } from './duplex.js';
import {
  GeminiLiveDuplexModel,
  type GeminiLiveDuplexModelOptions,
  type GeminiLiveDuplexSession,
} from './gemini_live_duplex.js';
import * as inference from './index.js';
import { LLM, llmFromModelString } from './llm.js';
import { RealtimeModel, isRealtimeModel } from './realtime.js';
import * as inferenceUtils from './utils.js';

const MODEL = 'google/gemini-live-duplex-1' as const;
const SECRET = 'test-secret-that-is-at-least-32-bytes';

class HostedSearch extends ProviderTool {
  constructor() {
    super({ id: 'google_search' });
  }
}

type Event = Record<string, unknown>;

class Gateway {
  readonly server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  readonly requests: { url?: string; headers: IncomingHttpHeaders }[] = [];
  readonly events: Event[] = [];
  readonly sockets: WebSocket[] = [];
  closeFirstWith?: number;

  constructor() {
    this.server.on('connection', (socket, request) => {
      this.requests.push({ url: request.url, headers: request.headers });
      this.sockets.push(socket);
      socket.on('message', (data) => {
        const event = JSON.parse(data.toString()) as Event;
        this.events.push(event);
        if (event.event_type === 'interaction.create') {
          socket.send(
            JSON.stringify({ event_type: 'interaction.created', interaction_id: 'int_test' }),
          );
          if (this.closeFirstWith !== undefined && this.sockets.length === 1) {
            socket.close(this.closeFirstWith, 'closed');
          }
        }
      });
    });
  }

  get url(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/v1`;
  }

  ofType(type: string): Event[] {
    return this.events.filter((event) => event.event_type === type);
  }

  async stop(): Promise<void> {
    for (const socket of this.server.clients) socket.terminate();
    await new Promise<void>((resolve, reject) =>
      this.server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

describe('inference GeminiLiveDuplexModel', () => {
  let sessions: GeminiLiveDuplexSession[];

  const model = (options: Partial<GeminiLiveDuplexModelOptions<typeof MODEL>> = {}) =>
    new GeminiLiveDuplexModel({
      model: MODEL,
      apiKey: 'key',
      apiSecret: SECRET,
      ...options,
    });

  const track = <T extends GeminiLiveDuplexSession>(session: T): T => {
    session.on('error', () => {});
    sessions.push(session);
    return session;
  };

  beforeEach(() => {
    sessions = [];
    vi.stubEnv('LIVEKIT_API_KEY', 'key');
    vi.stubEnv('LIVEKIT_API_SECRET', SECRET);
    vi.stubEnv('LIVEKIT_INFERENCE_URL', '');
    vi.stubEnv('LIVEKIT_URL', '');
  });

  afterEach(async () => {
    await Promise.all(sessions.map((session) => session.close()));
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('connects to the interactions endpoint with LiveKit auth', async () => {
    const gateway = new Gateway();
    await once(gateway.server, 'listening');
    try {
      vi.spyOn(inferenceUtils, 'createAccessToken')
        .mockResolvedValueOnce('token-one')
        .mockResolvedValueOnce('token-two');
      vi.spyOn(inferenceUtils, 'buildMetadataHeaders').mockReturnValue({ 'X-Test': 'custom' });
      const live = model({ baseURL: gateway.url });
      const first = track(live.session());
      await first._updateSession('Be brief.');
      await vi.waitFor(() => expect(gateway.requests).toHaveLength(1));
      await first.close();

      const second = track(live.session());
      await second._updateSession('Be brief.');
      await vi.waitFor(() => expect(gateway.requests).toHaveLength(2));

      const urls = gateway.requests.map((request) => new URL(request.url!, 'ws://gateway'));
      expect(urls.map((url) => url.pathname)).toEqual([
        '/v1/interactions/live',
        '/v1/interactions/live',
      ]);
      expect(urls.map((url) => url.searchParams.get('model'))).toEqual([MODEL, MODEL]);
      expect(gateway.requests.map((request) => request.headers.authorization)).toEqual([
        'Bearer token-one',
        'Bearer token-two',
      ]);
      expect(gateway.requests[0]!.headers['x-test']).toBe('custom');
      expect(gateway.requests[0]!.headers).not.toHaveProperty('x-livekit-inference-provider');
      expect(gateway.requests[0]!.headers).not.toHaveProperty('x-goog-api-key');
    } finally {
      await Promise.all(sessions.map((session) => session.close()));
      await gateway.stop();
    }
  });

  it.each([
    [
      { LIVEKIT_INFERENCE_URL: 'http://localhost:8080/v1' },
      'ws://localhost:8080/v1/interactions/live',
    ],
    [
      { LIVEKIT_URL: 'wss://project.staging.livekit.cloud' },
      'wss://agent-gateway.staging.livekit.cloud/v1/interactions/live',
    ],
    [{}, 'wss://agent-gateway.livekit.cloud/v1/interactions/live'],
  ])('follows the inference environment for %o', (env, expected) => {
    vi.stubEnv('LIVEKIT_INFERENCE_URL', env.LIVEKIT_INFERENCE_URL ?? '');
    vi.stubEnv('LIVEKIT_URL', env.LIVEKIT_URL ?? '');
    expect(model()._opts.baseURL).toBe(expected);
  });

  it('uses an explicit base URL and pinned provider', async () => {
    const gateway = new Gateway();
    await once(gateway.server, 'listening');
    try {
      const session = track(model({ baseURL: `${gateway.url}/`, provider: 'google' }).session());
      await session._updateSession();
      await vi.waitFor(() => expect(gateway.requests).toHaveLength(1));
      expect(gateway.requests[0]!.headers['x-livekit-inference-provider']).toBe('google');
      expect(gateway.requests[0]!.url).toMatch(/^\/v1\/interactions\/live\?/);
    } finally {
      await Promise.all(sessions.map((session) => session.close()));
      await gateway.stop();
    }
  });

  it('creates a non-stored interaction with the Google model and generation options', async () => {
    const gateway = new Gateway();
    await once(gateway.server, 'listening');
    try {
      const live = model({ baseURL: gateway.url, voice: 'Kore', thinkingLevel: 'low' });
      expect(live.model).toBe(MODEL);
      expect(live.provider).toBe('livekit');
      const session = track(live.session());
      await session._updateSession('Be brief.');
      await vi.waitFor(() => expect(gateway.ofType('interaction.create')).toHaveLength(1));

      expect(gateway.ofType('interaction.create')[0]).toMatchObject({
        event_type: 'interaction.create',
        model: 'models/gemini-live-duplex-1',
        store: false,
        system_instruction: 'Be brief.',
        generation_config: {
          speech_config: [{ voice: 'Kore' }],
          thinking_level: 'low',
        },
      });
      expect(session.interactionId).toBe('int_test');
    } finally {
      await Promise.all(sessions.map((session) => session.close()));
      await gateway.stop();
    }
  });

  it('refuses hosted tools', async () => {
    const session = track(model({ baseURL: 'ws://127.0.0.1:1/v1' }).session());
    await expect(session._updateTools(new ToolContext([new HostedSearch()]))).rejects.toThrow(
      /hosted tools/,
    );
  });

  it('preserves gateway status and quota details from a refused handshake', async () => {
    const server = createServer();
    server.on('upgrade', (_request, socket) => {
      socket.write(
        'HTTP/1.1 429 Too Many Requests\r\n' +
          'X-LiveKit-Inference-Quota-Message: out of connected minutes\r\n' +
          'X-Should-Retry: false\r\n' +
          'X-Request-Id: req_test\r\n' +
          'Connection: close\r\n\r\n',
      );
      socket.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    try {
      const session = track(model({ baseURL: `http://127.0.0.1:${address.port}/v1` }).session());
      const errorEvent = once(session, 'error');
      await session._updateSession();
      const [event] = await errorEvent;
      expect(event.error).toBeInstanceOf(APIStatusError);
      expect((event.error as APIStatusError).statusCode).toBe(429);
      expect(event.error.message).toContain('out of connected minutes');
      expect((event.error as APIStatusError).requestId).toBe('req_test');
      expect((event.error as APIStatusError).retryable).toBe(false);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  it('retries an invalid-argument close after creation', async () => {
    const gateway = new Gateway();
    gateway.closeFirstWith = 1007;
    await once(gateway.server, 'listening');
    try {
      const session = track(model({ baseURL: gateway.url }).session());
      const errors: boolean[] = [];
      session.on('error', (event) => errors.push(event.recoverable));
      await session._updateSession();
      await vi.waitFor(() => expect(gateway.requests).toHaveLength(2));
      expect(gateway.ofType('interaction.create')).toHaveLength(2);
      expect(errors.every(Boolean)).toBe(true);
    } finally {
      await Promise.all(sessions.map((session) => session.close()));
      await gateway.stop();
    }
  });

  it('does not retry a fatal close after creation', async () => {
    const gateway = new Gateway();
    gateway.closeFirstWith = 1009;
    await once(gateway.server, 'listening');
    try {
      const session = track(model({ baseURL: gateway.url }).session());
      const errorEvent = once(session, 'error');
      await session._updateSession();
      const [event] = await errorEvent;
      expect(event.recoverable).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(gateway.requests).toHaveLength(1);
    } finally {
      await Promise.all(sessions.map((session) => session.close()));
      await gateway.stop();
    }
  });

  it('sends video frames as JPEG regardless of the requested format', async () => {
    const gateway = new Gateway();
    await once(gateway.server, 'listening');
    try {
      const session = track(
        model({ baseURL: gateway.url, imageEncodeOptions: { format: 'PNG' } }).session(),
      );
      await session._updateSession();
      await vi.waitFor(() => expect(session.interactionId).toBe('int_test'));
      await new Promise((resolve) => setTimeout(resolve, 1000));
      session.pushVideo(new VideoFrame(new Uint8Array(16 * 16 * 4), 16, 16, VideoBufferType.RGBA));
      await vi.waitFor(() => expect(gateway.ofType('input.video.append')).toHaveLength(1));
      const video = gateway.ofType('input.video.append')[0]!;
      expect(video.mime_type).toBe('image/jpeg');
      const metadata = await sharp(Buffer.from(video.data as string, 'base64')).metadata();
      expect(metadata.format).toBe('jpeg');
    } finally {
      await Promise.all(sessions.map((session) => session.close()));
      await gateway.stop();
    }
  });

  it('requires a provider-prefixed model', () => {
    expect(
      () =>
        new GeminiLiveDuplexModel({
          model: 'gemini-live-duplex-1',
          apiKey: 'key',
          apiSecret: SECRET,
        }),
    ).toThrow(/provider-prefixed/);
  });

  it('routes both new model strings to the correct clients', () => {
    expect(isRealtimeModel('google/gemini-live-1')).toBe(true);
    expect(llmFromModelString('google/gemini-live-1')).toBeInstanceOf(RealtimeModel);
    expect(isDuplexModel(MODEL)).toBe(true);
    expect(isRealtimeModel(MODEL)).toBe(false);
    expect(llmFromModelString(MODEL)).toBeInstanceOf(GeminiLiveDuplexModel);
    expect(llmFromModelString('openai/gpt-live-1')).toBeInstanceOf(DuplexModel);
    expect(llmFromModelString('openai/gpt-5.6-luna')).toBeInstanceOf(LLM);
    expect(inference.GeminiLiveDuplexModel).toBe(GeminiLiveDuplexModel);
  });

  it('points the GPT-Live and realtime clients at GeminiLiveDuplexModel', () => {
    expect(() => new DuplexModel({ model: MODEL, apiKey: 'key', apiSecret: SECRET })).toThrow(
      /inference.GeminiLiveDuplexModel/,
    );
    expect(() => new RealtimeModel({ model: MODEL, apiKey: 'key', apiSecret: SECRET })).toThrow(
      /GeminiLiveDuplexModel/,
    );
  });
});
