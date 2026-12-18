// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { AudioFrame } from '@livekit/rtc-node';
import { ReadableStream, type ReadableStreamDefaultController } from 'node:stream/web';
import { describe, expect, it, vi } from 'vitest';
import { initializeLogger, log } from '../log.js';
import { FakeSTT } from '../stt/testing/fake_stt.js';
import { Agent } from './agent.js';
import { AgentSession } from './agent_session.js';
import { AudioInput } from './io.js';
import { FakeLLM } from './testing/fake_llm.js';

const TRANSCRIPT = 'the mailbox is full and cannot accept new messages at this time';
const ENDPOINTING_DELAY_MS = 3_000;
const CLOSE_DEADLINE_MS = 1_500;
const SLOW_RECORDER_CLOSE_MS = 1_500;

class FakeAudioInput extends AudioInput {
  readonly #controller: ReadableStreamDefaultController<AudioFrame>;

  constructor() {
    super();
    let controller!: ReadableStreamDefaultController<AudioFrame>;
    this.multiStream.addInputStream(
      new ReadableStream<AudioFrame>({
        start(streamController) {
          controller = streamController;
        },
      }),
    );
    this.#controller = controller;
  }

  push(durationMs: number, sampleRate = 16_000): void {
    const samples = Math.floor((sampleRate * durationMs) / 1000);
    this.#controller.enqueue(new AudioFrame(new Int16Array(samples), sampleRate, 1, samples));
  }
}

describe('AgentSession close final user turn', () => {
  initializeLogger({ pretty: false, level: 'silent' });

  it('commits a trailing transcript without waiting for endpointing', async () => {
    const stt = new FakeSTT({
      fakeUserSpeeches: [{ startTime: 50, endTime: 200, transcript: TRANSCRIPT, sttDelay: 300 }],
    });
    const session = new AgentSession({
      stt,
      llm: new FakeLLM(),
      turnHandling: {
        turnDetection: 'stt',
        endpointing: { minDelay: ENDPOINTING_DELAY_MS, maxDelay: ENDPOINTING_DELAY_MS },
      },
    });
    const agent = new Agent({ instructions: 'You are a helpful assistant.' });
    const audioInput = new FakeAudioInput();
    session.input.audio = audioInput;
    await session.start({ agent });

    audioInput.push(100);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const closeStartedAt = performance.now();
    await session.close();
    const closeDurationMs = performance.now() - closeStartedAt;

    expect(closeDurationMs).toBeLessThan(CLOSE_DEADLINE_MS);
    expect(
      agent.chatCtx.items
        .filter((item) => item.type === 'message' && item.role === 'user')
        .map((item) => item.textContent),
    ).toEqual([TRANSCRIPT]);
  });

  it('does not warn about skipped user input when a text-only session closes', async () => {
    const session = new AgentSession({ llm: new FakeLLM() });
    const agent = new Agent({ instructions: 'You are a helpful assistant.' });
    await session.start({ agent });

    const warn = vi.spyOn(log(), 'warn');
    try {
      await session.close();

      expect(warn).not.toHaveBeenCalledWith(
        expect.anything(),
        'skipping user input, speech scheduling is paused',
      );
    } finally {
      warn.mockRestore();
    }
  });

  it.each(['stt', 'manual'] as const)(
    'commits a final transcript that arrives after the commit wait (%s turn detection)',
    async (turnDetection) => {
      // interim at 800ms and final at 900ms: both after the 500ms close-time commit wait
      const stt = new FakeSTT({
        fakeUserSpeeches: [{ startTime: 50, endTime: 700, transcript: TRANSCRIPT, sttDelay: 200 }],
      });
      const session = new AgentSession({
        stt,
        llm: new FakeLLM(),
        turnHandling: { turnDetection },
      });
      const agent = new Agent({ instructions: 'You are a helpful assistant.' });
      const audioInput = new FakeAudioInput();
      session.input.audio = audioInput;
      await session.start({ agent });

      // a recorder that is slow to close keeps recognition alive after the commit wait
      const internals = session as unknown as { _recorderIO?: { close: () => Promise<void> } };
      internals._recorderIO = {
        close: () => new Promise((resolve) => setTimeout(resolve, SLOW_RECORDER_CLOSE_MS)),
      };

      audioInput.push(100);
      await new Promise((resolve) => setTimeout(resolve, 100));
      await session.close();

      expect(
        agent.chatCtx.items
          .filter((item) => item.type === 'message' && item.role === 'user')
          .map((item) => item.textContent),
      ).toEqual([TRANSCRIPT]);
    },
  );
});
