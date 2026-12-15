// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest';
import {
  AdaptiveInterruptionDetector,
  InterruptionDetector,
} from '../inference/interruption/interruption_detector.js';
import type { InterruptionStream } from '../inference/interruption/types.js';
import { FakeSTT } from '../stt/testing/fake_stt.js';
import type { APIConnectOptions } from '../types.js';
import { VAD, VADStream } from '../vad.js';
import { Agent } from './agent.js';
import { AgentActivity } from './agent_activity.js';
import { AgentSession } from './agent_session.js';
import { FakeLLM } from './testing/fake_llm.js';
import { defaultEndpointingOptions } from './turn_config/endpointing.js';
import { defaultInterruptionOptions } from './turn_config/interruption.js';

class CustomDetector extends InterruptionDetector {
  get model(): string {
    return 'custom';
  }

  get provider(): string {
    return 'test';
  }

  stream(_options?: Partial<APIConnectOptions>): InterruptionStream {
    throw new Error('not implemented');
  }
}

class FakeVADStream extends VADStream {}

class FakeVAD extends VAD {
  label = 'fake-vad';

  constructor() {
    super({ updateInterval: 100 });
  }

  stream(): VADStream {
    return new FakeVADStream(this);
  }
}

function resolveDetector(options: {
  agentMode?: 'adaptive' | 'vad' | InterruptionDetector;
  sessionMode?: 'adaptive' | 'vad' | InterruptionDetector;
  stt?: boolean;
}): InterruptionDetector | undefined {
  const activity = Object.create(AgentActivity.prototype) as Record<string, unknown>;
  activity.agent = {
    _llm: {},
    _stt: options.stt === false ? null : { capabilities: { streaming: true } },
    _vad: {},
    turnHandling: {
      interruption: { enabled: true, mode: options.agentMode },
      turnDetection: 'vad',
    },
  };
  activity.agentSession = {
    _textOnly: false,
    interruptionDetection: options.sessionMode,
    turnDetection: 'vad',
    sessionOptions: {
      turnHandling: {
        interruption: defaultInterruptionOptions,
        endpointing: defaultEndpointingOptions,
      },
    },
  };
  activity.logger = { info: vi.fn(), warn: vi.fn() };
  const resolve = (
    AgentActivity.prototype as unknown as {
      resolveInterruptionDetector(this: Record<string, unknown>): InterruptionDetector | undefined;
    }
  ).resolveInterruptionDetector;
  return resolve.call(activity);
}

describe('custom interruption detector', () => {
  it('uses a detector configured on the session', () => {
    const detector = new CustomDetector();
    expect(resolveDetector({ sessionMode: detector })).toBe(detector);
  });

  it('lets an agent detector override the session mode', () => {
    const detector = new CustomDetector();
    expect(resolveDetector({ agentMode: detector, sessionMode: 'vad' })).toBe(detector);
  });

  it('lets an agent VAD mode override a session detector', () => {
    expect(
      resolveDetector({ agentMode: 'vad', sessionMode: new CustomDetector() }),
    ).toBeUndefined();
  });

  it('still requires STT for a pipeline model', () => {
    expect(resolveDetector({ sessionMode: new CustomDetector(), stt: false })).toBeUndefined();
  });

  it('makes the adaptive detector an interruption detector', () => {
    const detector = Object.create(AdaptiveInterruptionDetector.prototype);
    expect(detector).toBeInstanceOf(InterruptionDetector);
  });

  it.each(['custom', 'built-in'] as const)(
    'falls back when a %s detector stream cannot open',
    async (kind) => {
      const detector =
        kind === 'custom'
          ? new CustomDetector()
          : new AdaptiveInterruptionDetector({ apiKey: 'test', apiSecret: 'test' });
      const emittedErrors = vi.fn();
      detector.on('error', emittedErrors);
      const session = new AgentSession({
        llm: new FakeLLM(),
        stt: new FakeSTT({ fakeUserSpeeches: [] }),
        vad: new FakeVAD(),
        turnHandling: { turnDetection: 'vad', interruption: { mode: detector } },
      });
      let forwardingChannel: { readonly closed: boolean } | undefined;
      vi.spyOn(detector, 'stream').mockImplementation(() => {
        const activity = session._activity as unknown as {
          audioRecognition?: {
            interruptionStreamChannel?: { readonly closed: boolean };
          };
        };
        forwardingChannel = activity.audioRecognition?.interruptionStreamChannel;
        throw new Error('could not open detector stream');
      });

      try {
        await session.start({ agent: new Agent({ instructions: 'test' }) });
        await vi.waitFor(() => expect(forwardingChannel?.closed).toBe(true));

        const activity = session._activity as unknown as {
          isInterruptionDetectionEnabled: boolean;
          interruptionByAudioActivityEnabled: boolean;
          audioRecognition?: { interruptionStreamChannel?: unknown };
        };
        expect(activity.isInterruptionDetectionEnabled).toBe(false);
        expect(activity.interruptionByAudioActivityEnabled).toBe(true);
        expect(activity.audioRecognition?.interruptionStreamChannel).toBeUndefined();
        expect(detector.listenerCount('metrics_collected')).toBe(0);
        expect(detector.listenerCount('error')).toBe(1);
        expect(emittedErrors).not.toHaveBeenCalled();
      } finally {
        await session.close();
      }
    },
  );
});
