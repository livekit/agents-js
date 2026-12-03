// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { AudioFrame } from '@livekit/rtc-node';
import { ReadableStream, type WritableStreamDefaultWriter } from 'node:stream/web';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AdaptiveInterruptionDetector } from '../inference/interruption/interruption_detector.js';
import type {
  InterruptionSentinel,
  OverlappingSpeechEvent,
} from '../inference/interruption/types.js';
import { ChatContext } from '../llm/chat_context.js';
import { initializeLogger } from '../log.js';
import type { SpeechEvent } from '../stt/stt.js';
import { VAD as BaseVAD, VADStream } from '../vad.js';
import { AudioRecognition, type RecognitionHooks } from './audio_recognition.js';
import type { STTNode } from './io.js';

function createHooks(): RecognitionHooks {
  return {
    interruptionByAudioActivityEnabled: false,
    onOverlapSpeech: vi.fn(),
    onBackchannelConfirmed: vi.fn(),
    onStartOfSpeech: vi.fn(),
    onVADInferenceDone: vi.fn(),
    onEndOfSpeech: vi.fn(),
    onInterimTranscript: vi.fn(),
    onFinalTranscript: vi.fn(),
    onTranscriptionTimeout: vi.fn(),
    onEndOfTurn: vi.fn(async () => true),
    onEotPrediction: vi.fn(),
    onAgentBackchannelOpportunity: vi.fn(),
    onPreemptiveGeneration: vi.fn(),
    onUserTurnExceeded: vi.fn(),
    retrieveChatCtx: () => ChatContext.empty(),
  };
}

function markerFrame(marker: number, samples = 160, sampleRate = 16000): AudioFrame {
  const data = new Int16Array(samples).fill(marker);
  return new AudioFrame(data, sampleRate, 1, samples);
}

async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const startedAt = Date.now();
  while (!check()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error('timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

class RecordingVADStream extends VADStream {
  readonly receivedFrames: AudioFrame[] = [];

  constructor(vad: BaseVAD) {
    super(vad);
    void this.consumeInput();
  }

  private async consumeInput(): Promise<void> {
    try {
      while (!this.closed) {
        const { done, value } = await this.inputReader.read();
        if (done) break;
        if (value !== VADStream.FLUSH_SENTINEL) {
          this.receivedFrames.push(value);
        }
      }
    } catch {
      // expected on close
    }
  }
}

class RecordingVAD extends BaseVAD {
  label = 'recording-vad';
  readonly streams: RecordingVADStream[] = [];

  constructor() {
    super({ updateInterval: 32 });
  }

  stream(): VADStream {
    const s = new RecordingVADStream(this);
    this.streams.push(s);
    return s;
  }
}

function createRecordingSttNode(sink: AudioFrame[]): STTNode {
  return async (audioStream) => {
    void (async () => {
      const reader = audioStream.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) return;
          sink.push(value);
        }
      } catch {
        // stream released/closed
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // ignore
        }
      }
    })();
    return new ReadableStream<SpeechEvent | string>({ start() {} });
  };
}

describe('AudioRecognition dynamic VAD stream subscription', () => {
  initializeLogger({ pretty: false, level: 'silent' });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('consumes all frames via STT without teeing or buffering when vad is undefined', async () => {
    const teeSpy = vi.spyOn(ReadableStream.prototype, 'tee');
    const sttFrames: AudioFrame[] = [];
    const recognition = new AudioRecognition({
      recognitionHooks: createHooks(),
      stt: createRecordingSttNode(sttFrames),
      vad: undefined,
      minEndpointingDelay: 0,
      maxEndpointingDelay: 0,
    });
    const internals = recognition as unknown as {
      subscriberWriters: Set<WritableStreamDefaultWriter<AudioFrame>>;
    };

    try {
      expect(teeSpy).not.toHaveBeenCalled();
      expect(internals.subscriberWriters.size).toBe(0);

      await recognition.start();

      const totalFrames = 500;
      recognition.setInputAudioStream(
        new ReadableStream<AudioFrame>({
          start(controller) {
            for (let i = 0; i < totalFrames; i += 1) {
              controller.enqueue(markerFrame(i % 1000));
            }
            controller.close();
          },
        }),
      );

      await waitFor(() => sttFrames.length === totalFrames);
      expect(sttFrames).toHaveLength(totalFrames);
      expect(internals.subscriberWriters.size).toBe(0);
    } finally {
      await recognition.close();
    }
  });

  it('attaches and detaches VAD dynamically via updateVad', async () => {
    const sttFrames: AudioFrame[] = [];
    const vad = new RecordingVAD();
    const recognition = new AudioRecognition({
      recognitionHooks: createHooks(),
      stt: createRecordingSttNode(sttFrames),
      vad: undefined,
      minEndpointingDelay: 0,
      maxEndpointingDelay: 0,
    });
    const internals = recognition as unknown as {
      subscriberWriters: Set<WritableStreamDefaultWriter<AudioFrame>>;
    };

    let inputController!: ReadableStreamDefaultController<AudioFrame>;
    const inputStream = new ReadableStream<AudioFrame>({
      start(controller) {
        inputController = controller;
      },
    });

    try {
      await recognition.start();
      recognition.setInputAudioStream(inputStream);

      inputController.enqueue(markerFrame(1));
      inputController.enqueue(markerFrame(2));
      await waitFor(() => sttFrames.length === 2);
      expect(internals.subscriberWriters.size).toBe(0);

      await recognition.updateVad(vad);
      expect(internals.subscriberWriters.size).toBe(1);
      const activeVadStream = vad.streams[0]!;
      expect(activeVadStream).toBeDefined();

      inputController.enqueue(markerFrame(3));
      inputController.enqueue(markerFrame(4));
      await waitFor(() => sttFrames.length === 4 && activeVadStream.receivedFrames.length === 2);
      expect(activeVadStream.receivedFrames.map((f) => f.data[0])).toEqual([3, 4]);

      await recognition.updateVad(undefined);
      expect(internals.subscriberWriters.size).toBe(0);

      inputController.enqueue(markerFrame(5));
      inputController.enqueue(markerFrame(6));
      await waitFor(() => sttFrames.length === 6);
      expect(activeVadStream.receivedFrames.map((f) => f.data[0])).toEqual([3, 4]);
    } finally {
      inputController.close();
      await recognition.close();
    }
  });

  it('drains sttInputStream for VAD-only sessions without STT and supports updateVad toggles', async () => {
    const vad1 = new RecordingVAD();
    const vad2 = new RecordingVAD();
    const recognition = new AudioRecognition({
      recognitionHooks: createHooks(),
      stt: undefined,
      vad: vad1,
      minEndpointingDelay: 0,
      maxEndpointingDelay: 0,
    });
    const internals = recognition as unknown as {
      subscriberWriters: Set<WritableStreamDefaultWriter<AudioFrame>>;
      sttInputStream: ReadableStream<AudioFrame>;
    };

    let inputController!: ReadableStreamDefaultController<AudioFrame>;
    const inputStream = new ReadableStream<AudioFrame>({
      start(controller) {
        inputController = controller;
      },
    });

    try {
      await recognition.start();
      recognition.setInputAudioStream(inputStream);

      inputController.enqueue(markerFrame(10));
      inputController.enqueue(markerFrame(11));
      await waitFor(() => vad1.streams[0]?.receivedFrames.length === 2);
      expect(vad1.streams[0]!.receivedFrames.map((f) => f.data[0])).toEqual([10, 11]);

      await recognition.updateVad(undefined);
      expect(internals.subscriberWriters.size).toBe(0);
      expect(internals.sttInputStream.locked).toBe(false);

      await recognition.updateVad(vad2);
      expect(internals.subscriberWriters.size).toBe(1);

      inputController.enqueue(markerFrame(12));
      inputController.enqueue(markerFrame(13));
      await waitFor(() => vad2.streams[0]?.receivedFrames.length === 2);
      expect(vad2.streams[0]!.receivedFrames.map((f) => f.data[0])).toEqual([12, 13]);
    } finally {
      inputController.close();
      await recognition.close();
    }
  });

  it('transitions cleanly when updateStt toggles STT on and off while VAD is active', async () => {
    const sttFrames: AudioFrame[] = [];
    const vad = new RecordingVAD();
    const recognition = new AudioRecognition({
      recognitionHooks: createHooks(),
      stt: undefined,
      vad,
      minEndpointingDelay: 0,
      maxEndpointingDelay: 0,
    });

    let inputController!: ReadableStreamDefaultController<AudioFrame>;
    const inputStream = new ReadableStream<AudioFrame>({
      start(controller) {
        inputController = controller;
      },
    });

    try {
      await recognition.start();
      recognition.setInputAudioStream(inputStream);

      inputController.enqueue(markerFrame(21));
      await waitFor(() => vad.streams[0]?.receivedFrames.length === 1);

      await recognition.updateStt(createRecordingSttNode(sttFrames));
      inputController.enqueue(markerFrame(22));
      await waitFor(() => sttFrames.length === 1 && vad.streams[0]?.receivedFrames.length === 2);
      expect(sttFrames.map((f) => f.data[0])).toEqual([22]);

      await recognition.updateStt(undefined);
      inputController.enqueue(markerFrame(23));
      await waitFor(() => vad.streams[0]?.receivedFrames.length === 3);
      expect(vad.streams[0]!.receivedFrames.map((f) => f.data[0])).toEqual([21, 22, 23]);
    } finally {
      inputController.close();
      await recognition.close();
    }
  });

  it('tees only once with interruptionDetection enabled and supports dynamic updateVad', async () => {
    const teeSpy = vi.spyOn(ReadableStream.prototype, 'tee');
    const sttFrames: AudioFrame[] = [];
    const interruptionFrames: Array<AudioFrame | InterruptionSentinel> = [];
    const vad = new RecordingVAD();

    const fakeInterruptionDetector = {
      label: 'fake-interruption',
      emitError: vi.fn(),
      createStream: () => ({
        stream: () => new ReadableStream<OverlappingSpeechEvent>({ start() {} }),
        pushFrame: async (frame: AudioFrame | InterruptionSentinel) => {
          interruptionFrames.push(frame);
        },
        close: async () => {},
      }),
    } as unknown as AdaptiveInterruptionDetector;

    const recognition = new AudioRecognition({
      recognitionHooks: createHooks(),
      stt: createRecordingSttNode(sttFrames),
      vad: undefined,
      interruptionDetection: fakeInterruptionDetector,
      minEndpointingDelay: 0,
      maxEndpointingDelay: 0,
    });

    let inputController!: ReadableStreamDefaultController<AudioFrame>;
    const inputStream = new ReadableStream<AudioFrame>({
      start(controller) {
        inputController = controller;
      },
    });

    try {
      expect(teeSpy).toHaveBeenCalledTimes(1);

      await recognition.start();
      recognition.setInputAudioStream(inputStream);

      inputController.enqueue(markerFrame(31));
      await waitFor(() => sttFrames.length === 1 && interruptionFrames.length === 1);

      await recognition.updateVad(vad);
      inputController.enqueue(markerFrame(32));
      await waitFor(
        () =>
          sttFrames.length === 2 &&
          interruptionFrames.length === 2 &&
          vad.streams[0]?.receivedFrames.length === 1,
      );
      expect(vad.streams[0]!.receivedFrames.map((f) => f.data[0])).toEqual([32]);
    } finally {
      inputController.close();
      await recognition.close();
    }
  });
});
