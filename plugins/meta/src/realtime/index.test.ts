// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { inference } from '@livekit/agents';
import * as coreMeta from '@livekit/agents/llm/meta_realtime';
import { describe, expect, it, vi } from 'vitest';

describe('Meta realtime exports', () => {
  it('reexports the canonical core client', async () => {
    vi.stubGlobal('__PACKAGE_NAME__', '@livekit/agents-plugin-meta');
    vi.stubGlobal('__PACKAGE_VERSION__', '0.0.0-test');
    const meta = await import('../index.js');

    expect(meta.realtime.RealtimeModel).toBe(coreMeta.RealtimeModel);
    expect(meta.realtime.RealtimeSession).toBe(coreMeta.RealtimeSession);
    expect(meta.realtime.WebSearch).toBe(coreMeta.WebSearch);
    expect(meta.realtime.DEFAULT_URL).toBe(coreMeta.DEFAULT_URL);
    expect(meta.realtime.InferenceRealtimeModel).toBe(inference.MetaRealtimeModel);
  });
});
