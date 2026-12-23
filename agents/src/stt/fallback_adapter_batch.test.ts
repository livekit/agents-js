// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { AudioFrame } from '@livekit/rtc-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APIConnectionError, APIError } from '../_exceptions.js';
import { asLanguageCode } from '../language.js';
import type { APIConnectOptions } from '../types.js';
import { type AudioBuffer, Future } from '../utils.js';
import { VAD, type VADEvent, VADEventType, VADStream } from '../vad.js';
import { FallbackAdapter, type FallbackAdapterOptions } from './fallback_adapter.js';
import { StreamAdapter } from './stream_adapter.js';
import { STT, type SpeechEvent, SpeechEventType, type SpeechStream } from './stt.js';

type Recognize = (call: number, abortSignal?: AbortSignal) => Promise<string>;

/** A provider that only supports batch recognition, like OpenAI Whisper. */
class BatchSTT extends STT {
  readonly buffers: AudioBuffer[] = [];

  constructor(
    public label: string,
    private readonly recognizeText: Recognize,
  ) {
    super({ streaming: false, interimResults: false });
  }

  protected async _recognize(buffer: AudioBuffer, abortSignal?: AbortSignal): Promise<SpeechEvent> {
    this.buffers.push(buffer);
    const text = await this.recognizeText(this.buffers.length, abortSignal);
    return {
      type: SpeechEventType.FINAL_TRANSCRIPT,
      alternatives: [
        { text, language: asLanguageCode('en'), startTime: 0, endTime: 0, confidence: 1 },
      ],
    };
  }

  stream(): SpeechStream {
    throw new Error('batch provider does not stream');
  }
}

/** Reports every pushed frame as one complete user turn. */
class TurnVAD extends VAD {
  label = 'turn-vad';

  constructor() {
    super({ updateInterval: 32 });
  }

  stream(): VADStream {
    return new TurnVADStream(this);
  }
}

class TurnVADStream extends VADStream {
  constructor(vad: VAD) {
    super(vad);
    void this.run();
  }

  private async run(): Promise<void> {
    while (true) {
      const { done, value } = await this.inputReader.read();
      if (done || this.closed) break;
      if (typeof value === 'symbol') continue;
      this.sendVADEvent(endOfSpeech(value));
    }
  }
}

function endOfSpeech(frame: AudioFrame): VADEvent {
  return {
    type: VADEventType.END_OF_SPEECH,
    samplesIndex: 0,
    timestamp: 0,
    speechDuration: 1_000,
    silenceDuration: 500,
    frames: [frame],
    probability: 0,
    inferenceDuration: 0,
    speaking: false,
    rawAccumulatedSilence: 500,
    rawAccumulatedSpeech: 1_000,
  };
}

const turn = () => new AudioFrame(new Int16Array(160), 16_000, 1, 160);

const says =
  (text: string): Recognize =>
  async () =>
    text;

const failsWith =
  (error: Error): Recognize =>
  async () => {
    throw error;
  };

function collectTranscripts(stream: SpeechStream): { texts: string[]; ended: Promise<void> } {
  const texts: string[] = [];
  const ended = (async () => {
    for await (const event of stream) {
      if (event.type === SpeechEventType.FINAL_TRANSCRIPT) texts.push(event.alternatives![0]!.text);
    }
  })();
  return { texts, ended };
}

describe('FallbackAdapter with non-streaming STTs', () => {
  let cleanups: Array<() => void | Promise<void>>;

  beforeEach(() => {
    cleanups = [];
  });

  afterEach(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  });

  function start(
    sttInstances: STT[],
    options: Partial<FallbackAdapterOptions> = {},
    connOptions?: APIConnectOptions,
  ) {
    const adapter = new FallbackAdapter({
      sttInstances,
      vad: new TurnVAD(),
      maxRetryPerSTT: 0,
      retryIntervalMs: 10,
      ...options,
    });
    const onError = vi.fn();
    adapter.on('error', onError);
    const stream = adapter.stream({ connOptions });
    cleanups.push(
      () => adapter.close(),
      () => stream.close(),
    );
    const available = () => adapter.status.map((status) => status.available);
    return { stream, available, onError, ...collectTranscripts(stream) };
  }

  it.each([
    ['an APIError', new APIConnectionError({ message: 'provider down' })],
    ['a provider SDK error', new Error('500 internal server error')],
  ])('switches to the next instance after %s', async (_, error) => {
    const primary = new BatchSTT('primary', failsWith(error));
    const backup = new BatchSTT('backup', says('hello'));
    const { stream, texts, available, onError } = start([primary, backup]);

    stream.pushFrame(turn());
    await vi.waitFor(() => expect(available()).toEqual([false, true]));
    stream.pushFrame(turn());

    await vi.waitFor(() => expect(texts).toEqual(['hello']));
    expect(onError).not.toHaveBeenCalled();
  });

  it('switches when the caller wrapped the STT in a StreamAdapter', async () => {
    const primary = new BatchSTT('primary', failsWith(new Error('down')));
    const wrapped = new StreamAdapter(primary, new TurnVAD());
    cleanups.push(() => wrapped.close());
    const { stream, texts, available } = start([wrapped, new BatchSTT('backup', says('hello'))]);

    stream.pushFrame(turn());
    await vi.waitFor(() => expect(available()).toEqual([false, true]));
    stream.pushFrame(turn());

    await vi.waitFor(() => expect(texts).toEqual(['hello']));
  });

  it('retries the same speech before switching', async () => {
    const primary = new BatchSTT('primary', async (call) => {
      if (call === 1) throw new Error('blip');
      return 'recovered';
    });
    const backup = new BatchSTT('backup', says('hello'));
    const { stream, texts, available } = start([primary, backup], { maxRetryPerSTT: 1 });

    stream.pushFrame(turn());

    await vi.waitFor(() => expect(texts).toEqual(['recovered']));
    expect(primary.buffers[1]).toBe(primary.buffers[0]);
    expect(available()).toEqual([true, true]);
    expect(backup.buffers).toHaveLength(0);
  });

  it('does not retry an error that is not retryable', async () => {
    const primary = new BatchSTT(
      'primary',
      failsWith(new APIError('invalid API key', { retryable: false })),
    );
    const { stream, available } = start([primary, new BatchSTT('backup', says('hello'))], {
      maxRetryPerSTT: 3,
    });

    stream.pushFrame(turn());

    await vi.waitFor(() => expect(available()).toEqual([false, true]));
    expect(primary.buffers).toHaveLength(1);
  });

  it('marks the primary available again once it transcribes later speech', async () => {
    const primary = new BatchSTT('primary', async (call) => {
      if (call === 1) throw new Error('down');
      return 'primary is back';
    });
    const { stream, texts, available } = start([primary, new BatchSTT('backup', says('hello'))]);

    stream.pushFrame(turn());
    await vi.waitFor(() => expect(available()).toEqual([false, true]));
    stream.pushFrame(turn());

    await vi.waitFor(() => expect(available()).toEqual([true, true]));
    await vi.waitFor(() => expect(texts).toEqual(['hello']));
  });

  it('switches when the provider never answers', async () => {
    let signal: AbortSignal | undefined;
    const primary = new BatchSTT('primary', (_, abortSignal) => {
      signal = abortSignal;
      return new Promise(() => {});
    });
    const backup = new BatchSTT('backup', says('hello'));
    const { stream, texts, available } = start([primary, backup], { attemptTimeoutMs: 50 });

    stream.pushFrame(turn());
    await vi.waitFor(() => expect(available()).toEqual([false, true]));
    expect(signal!.aborted).toBe(true);
    stream.pushFrame(turn());

    await vi.waitFor(() => expect(texts).toEqual(['hello']));
  });

  // an AgentSession opens its stream with retries, unlike a bare adapter.stream()
  it('keeps listening after every instance has failed when the stream has retries left', async () => {
    let down = true;
    const recognize: Recognize = async () => {
      if (down) throw new Error('down');
      return 'back online';
    };
    const primary = new BatchSTT('primary', recognize);
    const backup = new BatchSTT('backup', recognize);
    const { stream, texts, available, onError } = start(
      [primary, backup],
      {},
      { maxRetry: 3, retryIntervalMs: 10, timeoutMs: 10_000 },
    );

    stream.pushFrame(turn());
    await vi.waitFor(() => expect(available()).toEqual([false, true]));
    stream.pushFrame(turn());
    await vi.waitFor(() => expect(available()).toEqual([false, false]));
    down = false;
    stream.pushFrame(turn());

    await vi.waitFor(() => expect(texts).toEqual(['back online']));
    expect(onError).not.toHaveBeenCalled();
  });

  it('reports an error once every instance has failed', async () => {
    const { stream, available, onError, ended } = start([
      new BatchSTT('primary', failsWith(new Error('down'))),
      new BatchSTT('backup', failsWith(new Error('down'))),
    ]);

    stream.pushFrame(turn());
    await vi.waitFor(() => expect(available()).toEqual([false, true]));
    stream.pushFrame(turn());

    await ended;
    expect(available()).toEqual([false, false]);
    expect(onError).toHaveBeenCalledOnce();
  });

  it('keeps the instance available when the stream closes during recognition', async () => {
    const started = new Future<void>();
    const primary = new BatchSTT(
      'primary',
      (_, abortSignal) =>
        new Promise((_resolve, reject) => {
          abortSignal!.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
          started.resolve();
        }),
    );
    const backup = new BatchSTT('backup', says('hello'));
    const { stream, available, onError, ended } = start([primary, backup], { maxRetryPerSTT: 1 });

    stream.pushFrame(turn());
    await started.await;
    stream.close();
    await ended;
    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(available()).toEqual([true, true]);
    expect(primary.buffers).toHaveLength(1);
    expect(backup.buffers).toHaveLength(0);
    expect(onError).not.toHaveBeenCalled();
  });
});

describe('StreamAdapter outside a FallbackAdapter', () => {
  it('keeps transcribing after a failed turn', async () => {
    const provider = new BatchSTT('provider', async (call) => {
      if (call === 1) throw new Error('blip');
      return 'second turn';
    });
    const adapter = new StreamAdapter(provider, new TurnVAD());
    const onError = vi.fn();
    adapter.on('error', onError);
    const stream = adapter.stream();
    const { texts } = collectTranscripts(stream);

    try {
      stream.pushFrame(turn());
      stream.pushFrame(turn());
      await vi.waitFor(() => expect(texts).toEqual(['second turn']));
      expect(onError).not.toHaveBeenCalled();
      expect(stream.terminalError).toBeUndefined();
    } finally {
      stream.close();
      await adapter.close();
    }
  });
});
