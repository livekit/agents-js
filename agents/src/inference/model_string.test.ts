// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { AccessToken } from 'livekit-server-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { RealtimeModel as MetaRealtimeModel } from '../llm/meta_realtime/index.js';
import { AgentSession } from '../voice/agent_session.js';
import { LLM, llmFromModelString } from './llm.js';
import {
  MetaRealtimeModel as HostedMetaRealtimeModel,
  type MetaRealtimeModelOptions,
  MetaRealtimeSession,
} from './meta_realtime.js';
import { RealtimeModel, isRealtimeModel } from './realtime.js';

describe('inference model strings', () => {
  beforeEach(() => {
    vi.stubEnv('LIVEKIT_API_KEY', 'key');
    vi.stubEnv('LIVEKIT_API_SECRET', 'test-secret-that-is-at-least-32-bytes');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each(['meta/muse-spark-1.3', 'meta/muse-wonder-1.0', 'meta/muse-ember-1.1'] as const)(
    'resolves Meta text model %s as an inference LLM',
    (model) => {
      expect(isRealtimeModel(model)).toBe(false);
      const resolved = llmFromModelString(model);
      expect(resolved).toBeInstanceOf(LLM);
      expect(resolved.model).toBe(model);
    },
  );

  it('routes the Meta realtime model to its native protocol client', () => {
    const model = 'meta/muse-realtime-voice-1.0';
    expect(isRealtimeModel(model)).toBe(true);

    const resolved = llmFromModelString(model);
    expect(resolved).toBeInstanceOf(MetaRealtimeModel);
    expect(resolved.model).toBe('muse-realtime-voice-1.0');
    expect(resolved.provider).toBe('livekit');
  });

  it('hands Meta models and options from RealtimeModel to the native client', () => {
    const resolved = new RealtimeModel({
      model: 'meta/muse-realtime-voice-1.0',
      voice: 'rain',
      webSearch: true,
    });

    expect(resolved).toBeInstanceOf(MetaRealtimeModel);
    const meta = resolved as unknown as MetaRealtimeModel;
    expect(meta._options.session.voice).toBe('rain');
    expect(meta._options.webSearch).toBe(true);
  });

  it('does not redirect RealtimeModel subclasses to the Meta implementation', () => {
    class CustomRealtimeModel extends RealtimeModel {}
    const resolved = new CustomRealtimeModel({ model: 'meta/muse-realtime-voice-1.0' });
    expect(resolved).toBeInstanceOf(CustomRealtimeModel);
    expect(resolved).not.toBeInstanceOf(MetaRealtimeModel);
  });

  it('lets AgentSession accept the Meta realtime model string', () => {
    const session = new AgentSession({ llm: 'meta/muse-realtime-voice-1.0' });
    expect(session.llm).toBeInstanceOf(MetaRealtimeModel);
  });

  it('refuses direct Meta credentials on the hosted model', () => {
    expect(
      () =>
        new HostedMetaRealtimeModel({
          accessToken: 'meta-key',
        } as MetaRealtimeModelOptions & { accessToken: string }),
    ).toThrow('supplies the Meta credential');
  });

  it('signs hosted authorization for every WebSocket connection attempt', async () => {
    class TestHostedSession extends MetaRealtimeSession {
      headers(): Promise<Record<string, string>> {
        return this.webSocketHeaders({});
      }

      protected override createWebSocket(): WebSocket {
        throw new Error('not used');
      }
    }
    const sign = vi
      .spyOn(AccessToken.prototype, 'toJwt')
      .mockResolvedValueOnce('token-1')
      .mockResolvedValueOnce('token-2');
    const model = new HostedMetaRealtimeModel();
    const session = new TestHostedSession(model);
    expect((await session.headers()).Authorization).toBe('Bearer token-1');
    expect((await session.headers()).Authorization).toBe('Bearer token-2');
    expect(sign).toHaveBeenCalledTimes(2);
    await session.close();
  });

  it('validates hosted language updates before mutating the model', async () => {
    const model = new HostedMetaRealtimeModel({ language: 'fin' });
    model.session();
    expect(model._options.session.language).toBe('Finnish');
    expect(() => model.updateOptions({ language: '' })).toThrow(/non-empty/);
    expect(model._options.session.language).toBe('Finnish');
    await model.close();
  });
});
