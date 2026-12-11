// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  APIConnectionError,
  APIStatusError,
  APITimeoutError,
  initializeLogger,
} from '@livekit/agents';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { RivaConnection } from './connection.js';
import { RivaSpeechSynthesis } from './proto.js';
import { STT } from './stt.js';
import { TTS } from './tts.js';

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

it("builds each call's metadata from the callback without an NVIDIA API key", async () => {
  let token = 'token-1';
  const metadataCallback = vi.fn(async (_signal: AbortSignal) => ({
    authorization: `Bearer ${token}`,
    'deployment-id': 'test-deployment',
    'ai-resource-group': 'default',
  }));
  const connection = new RivaConnection(
    { server: '127.0.0.1:1', useSsl: true, functionId: 'unused-function', metadataCallback },
    RivaSpeechSynthesis,
  );
  try {
    expect(metadataCallback).not.toHaveBeenCalled();
    const first = await connection.getMetadata(undefined, 1000);
    expect(first.get('authorization')).toEqual(['Bearer token-1']);
    expect(first.get('deployment-id')).toEqual(['test-deployment']);
    expect(first.get('ai-resource-group')).toEqual(['default']);
    expect(first.get('function-id')).toEqual([]);

    token = 'token-2';
    const second = await connection.getMetadata(undefined, 1000);
    expect(second.get('authorization')).toEqual(['Bearer token-2']);
    expect(second).not.toBe(first);
    expect(metadataCallback).toHaveBeenCalledTimes(2);
    expect(metadataCallback.mock.calls[0]![0]).toBeInstanceOf(AbortSignal);
  } finally {
    await connection.pool.close();
  }
});

function callbackConnection(
  metadataCallback: (signal: AbortSignal) => Promise<Readonly<Record<string, string>>>,
) {
  return new RivaConnection(
    { server: '127.0.0.1:1', useSsl: false, functionId: 'unused', metadataCallback },
    RivaSpeechSynthesis,
  );
}

it('stops waiting on abort even when the callback ignores its signal', async () => {
  let callbackSignal: AbortSignal | undefined;
  let rejectLate!: (error: Error) => void;
  const connection = callbackConnection((signal) => {
    callbackSignal = signal;
    return new Promise((_, reject) => (rejectLate = reject));
  });
  const controller = new AbortController();
  const reason = new Error('stream closed');
  const pending = connection.getMetadata(controller.signal, 60_000);
  await vi.waitFor(() => expect(callbackSignal).toBeDefined());
  controller.abort(reason);

  await expect(pending).rejects.toBe(reason);
  expect(callbackSignal!.aborted).toBe(true);
  // a rejection after the wait stopped must not surface as an unhandled rejection
  rejectLate(new Error('late failure'));
  await new Promise((resolve) => setImmediate(resolve));
  await connection.pool.close();
});

it('turns a callback deadline into a retryable timeout', async () => {
  let callbackSignal: AbortSignal | undefined;
  const connection = callbackConnection((signal) => {
    callbackSignal = signal;
    return new Promise(() => {});
  });
  const error = await connection.getMetadata(undefined, 10).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(APITimeoutError);
  expect((error as APITimeoutError).retryable).toBe(true);
  expect(callbackSignal!.aborted).toBe(true);
  await connection.pool.close();
});

it('normalizes callback failures and keeps explicit API errors', async () => {
  const transient = callbackConnection(async () => {
    throw new Error('token endpoint unavailable');
  });
  const thrown = callbackConnection(() => {
    throw new Error('thrown synchronously');
  });
  const rejected = new APIStatusError({ message: 'bad client', options: { statusCode: 401 } });
  const explicit = callbackConnection(async () => {
    throw rejected;
  });
  const invalid = callbackConnection(async () => ({ 'Bad Header!': 'value' }));
  try {
    const error = await transient.getMetadata(undefined, 1000).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(APIConnectionError);
    expect(error).toMatchObject({ retryable: true });
    expect((error as Error).message).toContain('token endpoint unavailable');
    await expect(thrown.getMetadata(undefined, 1000)).rejects.toMatchObject({
      retryable: true,
      message: expect.stringContaining('thrown synchronously'),
    });
    await expect(explicit.getMetadata(undefined, 1000)).rejects.toBe(rejected);
    await expect(invalid.getMetadata(undefined, 1000)).rejects.toMatchObject({
      retryable: false,
    });
  } finally {
    await Promise.all([transient, thrown, explicit, invalid].map((c) => c.pool.close()));
  }
});
