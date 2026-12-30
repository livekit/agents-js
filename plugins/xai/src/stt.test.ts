// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { VAD } from '@livekit/agents-plugin-silero';
import { stt } from '@livekit/agents-plugins-test';
import { AudioFrame } from '@livekit/rtc-node';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { STT } from './stt.js';

const hasXAIApiKey = Boolean(process.env.XAI_API_KEY);

if (hasXAIApiKey) {
  describe('xAI STT', async () => {
    await stt(new STT(), await VAD.load(), { nonStreaming: false });
  });
} else {
  describe('xAI STT', () => {
    it.skip('integration tests require XAI_API_KEY', () => {});
  });
}

describe('xAI STT unit', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it('throws when no API key is provided', () => {
    const orig = process.env.XAI_API_KEY;
    delete process.env.XAI_API_KEY;
    try {
      expect(() => new STT()).toThrow(/API key is required/);
    } finally {
      if (orig !== undefined) process.env.XAI_API_KEY = orig;
    }
  });

  it('reports correct capabilities', () => {
    const instance = new STT({ apiKey: 'dummy' });
    expect(instance.capabilities.streaming).toBe(true);
    expect(instance.capabilities.interimResults).toBe(true);
    expect(instance.capabilities.alignedTranscript).toBe('word');
  });

  it('respects interimResults=false', () => {
    const instance = new STT({ apiKey: 'dummy', interimResults: false });
    expect(instance.capabilities.interimResults).toBe(false);
  });

  it('stream() returns a SpeechStream', () => {
    const instance = new STT({ apiKey: 'dummy' });
    const stream = instance.stream();
    expect(stream).toBeDefined();
    expect(stream.label).toBe('xai.SpeechStream');
    stream.close();
  });

  it('includes the configured model in the REST request', async () => {
    const instance = new STT({ apiKey: 'dummy', model: 'test-model' });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ text: 'hello', words: [], language: 'en' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const frame = new AudioFrame(new Int16Array(160), 16000, 1, 160);

    await instance._recognize(frame);

    const [, init] = fetchSpy.mock.calls[0]!;
    const formData = init?.body as FormData;

    expect(formData.get('model')).toBe('test-model');

    const fields = Array.from(formData.keys());
    expect(fields[fields.length - 1]).toBe('file');
  });

  it('omits the model from the REST request when not configured', async () => {
    const instance = new STT({ apiKey: 'dummy' });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ text: 'hello', words: [], language: 'en' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const frame = new AudioFrame(new Int16Array(160), 16000, 1, 160);

    await instance._recognize(frame);

    const [, init] = fetchSpy.mock.calls[0]!;
    const formData = init?.body as FormData;

    expect(formData.has('model')).toBe(false);

    const fields = Array.from(formData.keys());
    expect(fields[fields.length - 1]).toBe('file');
  });
});
