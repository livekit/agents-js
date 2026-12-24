// SPDX-FileCopyrightText: 2024 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { AudioFrame } from '@livekit/rtc-node';
import { ThrowsPromise } from '@livekit/throws-transformer/throws';
import { log } from '../log.js';
import type { STTMetrics } from '../metrics/base.js';
import type { APIConnectOptions } from '../types.js';
import { isStreamClosedError } from '../utils.js';
import type { VAD, VADStream } from '../vad.js';
import { VADEventType } from '../vad.js';
import type { ConversationItemAddedEvent } from '../voice/events.js';
import type { STTError, SpeechEvent } from './stt.js';
import { STT, SpeechEventType, SpeechStream } from './stt.js';

export class StreamAdapter extends STT {
  #stt: STT;
  #vad: VAD;
  label: string;

  #forwardMetrics = (metrics: STTMetrics) => {
    this.emit('metrics_collected', metrics);
  };

  #forwardError = (error: STTError) => {
    this.emit('error', error);
  };

  constructor(stt: STT, vad: VAD) {
    super({
      streaming: true,
      interimResults: false,
      keyterms: stt.capabilities.keyterms,
      chatContext: stt.capabilities.chatContext,
    });
    this.#stt = stt;
    this.#vad = vad;
    this.label = `stt.StreamAdapter<${this.#stt.label}>`;

    this.#stt.on('metrics_collected', this.#forwardMetrics);
    this.#stt.on('error', this.#forwardError);
  }

  async close(): Promise<void> {
    this.#stt.off('metrics_collected', this.#forwardMetrics);
    this.#stt.off('error', this.#forwardError);
    await super.close();
  }

  // The wrapped STT emits metrics for batch recognition, which are forwarded above.
  // Bypass the base implementation so the adapter does not emit a duplicate measurement.
  override recognize(frame: AudioFrame, abortSignal?: AbortSignal): Promise<SpeechEvent> {
    return this.#stt.recognize(frame, abortSignal);
  }

  _recognize(frame: AudioFrame, abortSignal?: AbortSignal): Promise<SpeechEvent> {
    return this.#stt.recognize(frame, abortSignal);
  }

  override _updateSessionKeyterms(keyterms: string[]): void {
    this.#stt._updateSessionKeyterms(keyterms);
  }

  override _pushConversationItem(ev: ConversationItemAddedEvent): void {
    this.#stt._pushConversationItem(ev);
  }

  stream(options?: { connOptions?: APIConnectOptions }): StreamAdapterWrapper {
    return new StreamAdapterWrapper(this.#stt, this.#vad, options?.connOptions);
  }
}

export class StreamAdapterWrapper extends SpeechStream {
  #stt: STT;
  #vadStream: VADStream;
  label: string;

  constructor(stt: STT, vad: VAD, connOptions?: APIConnectOptions) {
    super(stt, undefined, connOptions);
    this.#stt = stt;
    this.#vadStream = vad.stream();
    this.label = `stt.StreamAdapterWrapper<${this.#stt.label}>`;
  }

  close() {
    super.close();
    this.#vadStream.close();
  }

  async monitorMetrics() {
    return; // do nothing
  }

  protected async run() {
    const forwardInput = async () => {
      for await (const input of this.input) {
        if (input === SpeechStream.FLUSH_SENTINEL) {
          this.#vadStream.flush();
        } else {
          this.#vadStream.pushFrame(input);
        }
      }

      // Guard against calling endInput() on already-closed stream
      // This happens during handover when close() is called while forwardInput is running
      try {
        this.#vadStream.endInput();
      } catch (e) {
        if (isStreamClosedError(e)) {
          return;
        }
        throw e;
      }
    };

    const recognize = async () => {
      for await (const ev of this.#vadStream) {
        switch (ev.type) {
          case VADEventType.START_OF_SPEECH:
            this.output.put({ type: SpeechEventType.START_OF_SPEECH });
            break;
          case VADEventType.END_OF_SPEECH:
            const speechEndTime = Date.now() - ev.silenceDuration - ev.inferenceDuration;
            this.output.put({ type: SpeechEventType.END_OF_SPEECH, speechEndTime });

            try {
              const event = await this.#stt.recognize(ev.frames, this.abortSignal);
              if (!event.alternatives?.[0]?.text) {
                continue;
              }

              this.output.put({
                ...event,
                speechEndTime: event.speechEndTime ?? speechEndTime,
              });
              break;
            } catch (error) {
              let logger = log();
              if (error instanceof Error) {
                logger = logger.child({ error: error });
              } else {
                logger = logger.child({ error });
              }
              logger.error({ stt: this.label }, 'STT provider recognition task failed');
              continue;
            }
        }
      }
    };

    await ThrowsPromise.all([forwardInput(), recognize()]);
  }
}
