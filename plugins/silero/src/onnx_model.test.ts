// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type * as agents from '@livekit/agents';
import { log, loggerOptions } from '@livekit/agents';
import type * as ort from 'onnxruntime-node';
import { InferenceSession, listSupportedBackends } from 'onnxruntime-node';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { newInferenceSession } from './onnx_model.js';

vi.mock('@livekit/agents', async (importOriginal) => {
  const actual = await importOriginal<typeof agents>();
  return { ...actual, loggerOptions: vi.fn(actual.loggerOptions) };
});

vi.mock('onnxruntime-node', async (importOriginal) => ({
  ...(await importOriginal<typeof ort>()),
  listSupportedBackends: vi.fn(),
}));

const withCuda = [
  { name: 'cpu', bundled: true },
  { name: 'cuda', bundled: false },
];
const session = {} as InferenceSession;

const providers = (create: { mock: { calls: unknown[][] } }) =>
  create.mock.calls.map((call) => (call[1] as InferenceSession.SessionOptions).executionProviders);

describe('Silero newInferenceSession', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uses the CPU when forceCPU is true', async () => {
    vi.mocked(listSupportedBackends).mockReturnValue(withCuda);
    const create = vi.spyOn(InferenceSession, 'create').mockResolvedValue(session);

    await expect(newInferenceSession(true)).resolves.toBe(session);
    expect(providers(create)).toEqual([[{ name: 'cpu' }]]);
  });

  it('uses CUDA when forceCPU is false and the runtime supports it', async () => {
    vi.mocked(listSupportedBackends).mockReturnValue(withCuda);
    const create = vi.spyOn(InferenceSession, 'create').mockResolvedValue(session);

    await expect(newInferenceSession(false)).resolves.toBe(session);
    expect(providers(create)).toEqual([['cuda', 'cpu']]);
  });

  it('falls back to the CPU when CUDA cannot be initialized', async () => {
    const error = new Error('libcudnn.so: cannot open shared object file');
    vi.mocked(listSupportedBackends).mockReturnValue(withCuda);
    const create = vi
      .spyOn(InferenceSession, 'create')
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce(session);
    const warn = vi.spyOn(log(), 'warn');

    await expect(newInferenceSession(false)).resolves.toBe(session);
    expect(providers(create)).toEqual([['cuda', 'cpu'], [{ name: 'cpu' }]]);
    expect(warn).toHaveBeenCalledWith(
      { error },
      'CUDA is unavailable for Silero VAD inference, falling back to CPU',
    );
  });

  it('falls back to the CPU before the logger is initialized', async () => {
    const error = new Error('libcudnn.so: cannot open shared object file');
    vi.mocked(listSupportedBackends).mockReturnValue(withCuda);
    vi.mocked(loggerOptions).mockReturnValueOnce(undefined);
    const create = vi
      .spyOn(InferenceSession, 'create')
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce(session);
    const logWarn = vi.spyOn(log(), 'warn');
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(newInferenceSession(false)).resolves.toBe(session);
    expect(providers(create)).toEqual([['cuda', 'cpu'], [{ name: 'cpu' }]]);
    expect(logWarn).not.toHaveBeenCalled();
    expect(consoleWarn).toHaveBeenCalledWith(
      'CUDA is unavailable for Silero VAD inference, falling back to CPU',
      error,
    );
  });

  it('uses the CPU when the runtime has no CUDA provider', async () => {
    vi.mocked(listSupportedBackends).mockReturnValue([{ name: 'cpu', bundled: true }]);
    const create = vi.spyOn(InferenceSession, 'create').mockResolvedValue(session);

    await expect(newInferenceSession(false)).resolves.toBe(session);
    expect(providers(create)).toEqual([[{ name: 'cpu' }]]);
  });
});
