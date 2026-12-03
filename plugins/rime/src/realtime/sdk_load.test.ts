// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { initializeLogger, type llm } from '@livekit/agents';
import { expect, it, vi } from 'vitest';
import type * as sdk from '../sdk.js';
import { RealtimeModel } from './realtime_model.js';

vi.mock('../sdk.js', async (importOriginal) => {
  const actual = await importOriginal<typeof sdk>();
  return {
    ...actual,
    loadRimeSDK: async (feature: string) => {
      throw new actual.RimeSDKLoadError(`Rime ${feature} requires the optional @rimelabs/sdk`);
    },
  };
});

initializeLogger({ pretty: false, level: 'silent' });

it('reports a missing SDK in the session error instead of a generic failure', async () => {
  const model = new RealtimeModel({ apiKey: 'test' });
  const session = model.session();
  const errors: llm.RealtimeModelError[] = [];
  session.on('error', (error) => errors.push(error));
  try {
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(errors[0]).toMatchObject({
      recoverable: false,
      error: {
        name: 'RimeSDKLoadError',
        message: 'Rime Prism realtime requires the optional @rimelabs/sdk',
      },
    });
  } finally {
    await model.close();
  }
});
