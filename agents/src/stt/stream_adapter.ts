// SPDX-FileCopyrightText: 2024 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { AudioFrame } from '@livekit/rtc-node';
import { ThrowsPromise } from '@livekit/throws-transformer/throws';
import { APIConnectionError, APITimeoutError, isAPIError } from '../_exceptions.js';
import { log } from '../log.js';
import type { STTMetrics } from '../metrics/base.js';
import { type APIConnectOptions, DEFAULT_API_CONNECT_OPTIONS, intervalForRetry } from '../types.js';
import { type AudioBuffer, delay, isStreamClosedError, waitUntilAborted } from '../utils.js';
import type { VAD, VADStream } from '../vad.js';
import { VADEventType } from '../vad.js';
import type { ConversationItemAddedEvent } from '../voice/events.js';
import { errorFields } from './error_fields.js';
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

  /**
   * Like `stream()`, but the stream fails once the wrapped STT can't transcribe a turn, so
   * that a FallbackAdapter can switch to another instance.
   *
   * @internal
   */
  _streamWithFailover(options: { connOptions: APIConnectOptions }): StreamAdapterWrapper {
    const stream = this.stream(options);
    stream._failOnRecognizeError = true;
    return stream;
  }
}

export class StreamAdapterWrapper extends SpeechStream {
  #stt: STT;
  #vadStream: VADStream;
  #connOptions: APIConnectOptions;
  label: string;

  /**
   * Whether a failed recognition ends the stream. By default only that turn is lost: an
   * AgentSession may close on a failed stream, which is too much for one failed request.
   *
   * @internal
   */
  _failOnRecognizeError = false;

  constructor(stt: STT, vad: VAD, connOptions: APIConnectOptions = DEFAULT_API_CONNECT_OPTIONS) {
    super(stt, undefined, connOptions);
    this.#connOptions = connOptions;
    this.#stt = stt;
    this.#vadStream = vad.stream();
    this.label = `stt.StreamAdapterWrapper<${this.#stt.label}>`;
  }

  close() {
    // FallbackAdapter can close a stream twice, which VADStream does not support
    if (this.closed) return;
    super.close();
    this.#vadStream.close();
  }

  async monitorMetrics() {
    // The wrapped STT emits the metrics. The queue closes once run() has settled: end the output
    // then, or the consumer would wait forever for a stream that failed.
    for await (const _ of this.queue);
    if (!this.output.closed) this.output.close();
  }

  /** Send one request, bounded by the connection timeout. */
  async #recognizeOnce(frames: AudioBuffer): Promise<SpeechEvent> {
    const controller = new AbortController();
    const abort = () => controller.abort(this.abortSignal.reason);
    if (this.abortSignal.aborted) abort();
    this.abortSignal.addEventListener('abort', abort, { once: true });
    const { timeoutMs } = this.#connOptions;
    const timer = setTimeout(() => {
      controller.abort(
        new APITimeoutError({ message: `speech recognition timed out after ${timeoutMs}ms` }),
      );
    }, timeoutMs);

    try {
      // Stop waiting even if the provider ignores the signal.
      const outcome = await waitUntilAborted(
        this.#stt.recognize(frames, controller.signal),
        controller.signal,
      );
      if (outcome.isAborted) throw controller.signal.reason;
      return outcome.result;
    } catch (error) {
      // A provider rejects with its own abort error; report the timeout behind it.
      throw controller.signal.aborted ? controller.signal.reason : error;
    } finally {
      clearTimeout(timer);
      this.abortSignal.removeEventListener('abort', abort);
    }
  }

  /**
   * Recognize one turn, retrying with the same audio.
   *
   * @throws {APIConnectionError} Not retryable, when the turn can't be transcribed
   */
  async #recognizeWithRetry(frames: AudioBuffer): Promise<SpeechEvent> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#recognizeOnce(frames);
      } catch (error) {
        const retryable = !isAPIError(error) || error.retryable;
        if (this.abortSignal.aborted || !retryable || attempt >= this.#connOptions.maxRetry) {
          // Not retryable: run() must not restart, as the audio of this turn is already consumed.
          const failure = new APIConnectionError({
            message: `failed to recognize speech after ${attempt + 1} attempts`,
            options: { retryable: false },
          });
          failure.cause = error;
          throw failure;
        }

        const retryIntervalMs = intervalForRetry(this.#connOptions, attempt);
        log().warn(
          {
            stt: this.#stt.label,
            attempt: attempt + 1,
            ...errorFields(error),
            retryIntervalMs,
          },
          'failed to recognize speech; retrying',
        );
        await delay(retryIntervalMs, { signal: this.abortSignal });
      }
    }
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
              const event = this._failOnRecognizeError
                ? await this.#recognizeWithRetry(ev.frames)
                : await this.#stt.recognize(ev.frames, this.abortSignal);
              if (!event.alternatives?.[0]?.text) {
                continue;
              }

              this.output.put({
                ...event,
                speechEndTime: event.speechEndTime ?? speechEndTime,
              });
              break;
            } catch (error) {
              if (this._failOnRecognizeError) throw error;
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
