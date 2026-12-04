// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { initializeLogger } from '@livekit/agents';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { RivaConnection } from './connection.js';
import { RivaSpeechSynthesis } from './proto.js';
import { STT } from './stt.js';
import { TTS } from './tts.js';
import { Metadata } from '@grpc/grpc-js';

beforeAll(() => initializeLogger({ pretty: false, level: 'silent' }));
afterEach(() => vi.unstubAllEnvs());

it('reuses its channel and sends authentication metadata only with TLS', async () => {
  const options = {
    apiKey: 'test-key',
    functionId: 'test-function',
    server: '127.0.0.1:1',
    useSsl: true,
  };
  const secure = new RivaConnection(options, RivaSpeechSynthesis);
  const local = new RivaConnection({ ...options, useSsl: false }, RivaSpeechSynthesis);
  try {
    expect(secure.metadata.get('authorization')).toEqual(['Bearer test-key']);
    expect(secure.metadata.get('function-id')).toEqual(['test-function']);
    expect(local.metadata.get('authorization')).toEqual([]);
    expect(local.metadata.get('function-id')).toEqual([]);
    const client = await local.pool.get();
    local.pool.put(client);
    const reused = await local.pool.get();
    expect(reused).toBe(client);
    local.pool.put(reused);
  } finally {
    await secure.pool.close();
    await local.pool.close();
  }
});

it('reads the API key at construction when the option is undefined', async () => {
  vi.stubEnv('NVIDIA_API_KEY', 'environment-key');
  const stt = new STT({ apiKey: undefined });
  const tts = new TTS({ apiKey: undefined });
  await Promise.all([stt.close(), tts.close()]);
  vi.stubEnv('NVIDIA_API_KEY', '');
  expect(() => new STT()).toThrow('NVIDIA API key is required');
  expect(() => new TTS()).toThrow('NVIDIA API key is required');
});

it('retrieves updated callback metadata without an NVIDIA API key', async () => {
  let token = 'token-1';

  const metadataCallback = vi.fn(async () => {
    const metadata = new Metadata();
    metadata.set('authorization', `Bearer ${token}`);
    metadata.set('deployment-id', 'test-deployment');
    metadata.set('ai-resource-group', 'default');
    return metadata;
  });

  const connection = new RivaConnection(
    {
      server: '127.0.0.1:1',
      useSsl: true,
      functionId: 'unused-function',
      metadataCallback,
    },
    RivaSpeechSynthesis,
  );

  try {
    expect(metadataCallback).not.toHaveBeenCalled();

    const first = await connection.getMetadata();
    expect(first.get('authorization')).toEqual(['Bearer token-1']);
    expect(first.get('deployment-id')).toEqual(['test-deployment']);
    expect(first.get('ai-resource-group')).toEqual(['default']);
    expect(first.get('function-id')).toEqual([]);

    token = 'token-2';

    const second = await connection.getMetadata();
    expect(second.get('authorization')).toEqual(['Bearer token-2']);
    expect(metadataCallback).toHaveBeenCalledTimes(2);
  } finally {
    await connection.pool.close();
  }
});