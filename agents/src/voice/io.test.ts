// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { AudioFrame } from '@livekit/rtc-node';
import { describe, expect, it, vi } from 'vitest';
import { initializeLogger } from '../log.js';
import { delay, isPending } from '../utils.js';
import { AgentInput, AudioInput, AudioOutput } from './io.js';

class TestAudioInput extends AudioInput {
  override setAttached = vi.fn();
  override onAttached = vi.fn();
  override onDetached = vi.fn();
}

class TestAudioOutput extends AudioOutput {
  clearBuffer(): void {}
}

describe('AgentInput', () => {
  it('detaches replaced audio and synchronizes the new stream with the disabled state', () => {
    const audioChanged = vi.fn();
    const agentInput = new AgentInput(audioChanged);
    const original = new TestAudioInput();
    const replacement = new TestAudioInput();

    agentInput.audio = original;
    expect(original.setAttached).toHaveBeenCalledWith(true);
    expect(original.onAttached).toHaveBeenCalledOnce();

    agentInput.setAudioEnabled(false);
    expect(original.setAttached).toHaveBeenCalledWith(false);
    expect(original.onDetached).toHaveBeenCalledOnce();

    agentInput.audio = replacement;
    expect(original.setAttached).toHaveBeenCalledWith(false);
    expect(original.onDetached).toHaveBeenCalledTimes(2);
    expect(replacement.setAttached).toHaveBeenCalledWith(false);
    expect(replacement.onDetached).toHaveBeenCalledOnce();
    expect(replacement.onAttached).not.toHaveBeenCalled();

    agentInput.audio = replacement;
    expect(audioChanged).toHaveBeenCalledTimes(2);
    expect(replacement.onDetached).toHaveBeenCalledOnce();
  });

  it('flips attach state before lifecycle hooks', () => {
    const order: string[] = [];
    class OrderedAudioInput extends AudioInput {
      override setAttached(attached: boolean): void {
        order.push(`setAttached:${attached}`);
      }
      override onAttached(): void {
        order.push('onAttached');
      }
      override onDetached(): void {
        order.push('onDetached');
      }
    }

    const agentInput = new AgentInput(() => {});
    const audio = new OrderedAudioInput();
    agentInput.audio = audio;
    agentInput.setAudioEnabled(false);

    expect(order).toEqual(['setAttached:true', 'onAttached', 'setAttached:false', 'onDetached']);
  });
});

describe('AudioOutput', () => {
  it('resolves every waitForPlayout caller when several segments are pending', async () => {
    initializeLogger({ pretty: false, level: 'silent' });
    const output = new TestAudioOutput(16000);
    for (let i = 0; i < 2; i++) {
      await output.captureFrame(new AudioFrame(new Int16Array(160), 16000, 1, 160));
      output.flush();
    }

    const waits = [output.waitForPlayout(), output.waitForPlayout()];
    output.onPlaybackFinished({ playbackPosition: 0.01, interrupted: false });
    await delay(0);
    expect(await Promise.all(waits.map(isPending))).toEqual([true, true]);

    const last = { playbackPosition: 0.02, interrupted: false };
    output.onPlaybackFinished(last);
    await delay(0);
    expect(await Promise.all(waits.map(isPending))).toEqual([false, false]);
    expect(await Promise.all(waits)).toEqual([last, last]);
  });
});
