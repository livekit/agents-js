// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { expect, it, vi } from 'vitest';
import { initializeLogger } from '../log.js';
import { STT, type SpeechEvent, SpeechEventType, SpeechStream } from '../stt/stt.js';
import type { APIConnectOptions } from '../types.js';
import { Agent } from './agent.js';
import { AgentSession } from './agent_session.js';

const USAGE_REPORTED_ON_CLOSE_MS = 4_000;

initializeLogger({ pretty: false, level: 'silent' });

class UsageOnCloseStream extends SpeechStream {
  label = 'usage-on-close-stream';
  private usageReported = false;

  protected async run(): Promise<void> {
    for await (const _ of this.input) {
      // Drain input until the session closes.
    }
  }

  override close(): void {
    if (!this.usageReported) {
      this.usageReported = true;
      this.queue.put({
        type: SpeechEventType.RECOGNITION_USAGE,
        recognitionUsage: { audioDuration: USAGE_REPORTED_ON_CLOSE_MS / 1000 },
      });
    }
    super.close();
  }
}

class UsageOnCloseSTT extends STT {
  label = 'usage-on-close-stt';
  streams: UsageOnCloseStream[] = [];

  constructor() {
    super({ streaming: true, interimResults: false });
  }

  protected async _recognize(): Promise<SpeechEvent> {
    throw new Error('Use stream()');
  }

  stream(options?: { connOptions?: APIConnectOptions }): UsageOnCloseStream {
    const stream = new UsageOnCloseStream(this, undefined, options?.connOptions);
    this.streams.push(stream);
    return stream;
  }
}

it('counts STT usage reported while the stream closes', async () => {
  const stt = new UsageOnCloseSTT();
  const session = new AgentSession({
    stt,
    vad: null,
    turnHandling: { turnDetection: 'manual' },
  });
  await session.start({
    agent: new Agent({ instructions: 'test' }),
    inputOptions: { audioEnabled: false, textEnabled: false },
    outputOptions: { audioEnabled: false, transcriptionEnabled: false },
  });
  await vi.waitFor(() => expect(stt.streams).toHaveLength(1));

  expect(session.usage.modelUsage).toEqual([]);
  await session.close();

  const sttUsage = session.usage.modelUsage.filter((usage) => usage.type === 'stt_usage');
  expect(sttUsage.reduce((total, usage) => total + (usage.audioDurationMs ?? 0), 0)).toBe(
    USAGE_REPORTED_ON_CLOSE_MS,
  );
});
