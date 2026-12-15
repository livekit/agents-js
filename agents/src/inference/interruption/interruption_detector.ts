// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { ThrowsPromise } from '@livekit/throws-transformer/throws';
import type { TypedEventEmitter } from '@livekit/typed-emitter';
import EventEmitter from 'events';
import { log } from '../../log.js';
import type { InterruptionMetrics } from '../../metrics/base.js';
import type { APIConnectOptions } from '../../types.js';
import { getDefaultInferenceUrl, inferenceTokenMode } from '../utils.js';
import { FRAMES_PER_SECOND, SAMPLE_RATE, interruptionOptionDefaults } from './defaults.js';
import type { InterruptionDetectionError } from './errors.js';
import { InterruptionStreamBase } from './interruption_stream.js';
import type {
  ApiConnectOptions as InterruptionApiConnectOptions,
  InterruptionOptions,
  InterruptionStream,
  OverlappingSpeechEvent,
} from './types.js';

export type InterruptionCallbacks = {
  overlapping_speech: (event: OverlappingSpeechEvent) => void;
  metrics_collected: (metrics: InterruptionMetrics) => void;
  error: (error: InterruptionDetectionError) => void;
};

export type AdaptiveInterruptionDetectorOptions = Partial<InterruptionOptions>;

/** Base class for detectors that classify overlapping user speech as an interruption or backchannel. */
export abstract class InterruptionDetector extends (EventEmitter as new () => TypedEventEmitter<InterruptionCallbacks>) {
  abstract get model(): string;
  abstract get provider(): string;

  get label(): string {
    return this.constructor.name;
  }

  abstract stream(options?: Partial<APIConnectOptions>): InterruptionStream;

  /** Report a stream failure to the owning session. */
  emitError(error: InterruptionDetectionError): void {
    this.emit('error', error);
  }
}

export class AdaptiveInterruptionDetector extends InterruptionDetector {
  options: InterruptionOptions;
  private readonly _label: string;
  private logger = log();
  // Use Set instead of WeakSet to allow iteration for propagating option updates
  private streams: Set<InterruptionStreamBase> = new Set();

  constructor(options: AdaptiveInterruptionDetectorOptions = {}) {
    super();

    const {
      maxAudioDurationInS,
      baseUrl,
      audioPrefixDurationInS,
      threshold,
      detectionIntervalInS,
      inferenceTimeout,
      minInterruptionDurationInS,
    } = { ...interruptionOptionDefaults, ...options };
    const { apiKey, apiSecret } = options;

    if (maxAudioDurationInS > 3.0) {
      throw new RangeError('maxAudioDurationInS must be less than or equal to 3.0 seconds');
    }

    const lkBaseUrl = baseUrl ?? getDefaultInferenceUrl();

    const lkApiKey =
      apiKey || process.env.LIVEKIT_INFERENCE_API_KEY || process.env.LIVEKIT_API_KEY || '';
    // token mode: no key or secret, createAccessToken uses the job's token
    const tokenMode = inferenceTokenMode(apiKey, apiSecret);
    if (!lkApiKey && !tokenMode) {
      throw new TypeError(
        'apiKey is required, either as argument or set LIVEKIT_API_KEY environmental variable',
      );
    }

    const lkApiSecret =
      apiSecret || process.env.LIVEKIT_INFERENCE_API_SECRET || process.env.LIVEKIT_API_SECRET || '';
    if (!lkApiSecret && !tokenMode) {
      throw new TypeError(
        'apiSecret is required, either as argument or set LIVEKIT_API_SECRET environmental variable',
      );
    }

    this.options = {
      sampleRate: SAMPLE_RATE,
      threshold,
      minFrames: Math.ceil(minInterruptionDurationInS * FRAMES_PER_SECOND),
      maxAudioDurationInS,
      audioPrefixDurationInS,
      detectionIntervalInS,
      inferenceTimeout,
      baseUrl: lkBaseUrl,
      apiKey: lkApiKey,
      apiSecret: lkApiSecret,
      minInterruptionDurationInS,
    };

    this._label = `${this.constructor.name}`;

    this.logger.debug(
      {
        baseUrl: this.options.baseUrl,
        detectionIntervalInS: this.options.detectionIntervalInS,
        audioPrefixDurationInS: this.options.audioPrefixDurationInS,
        maxAudioDurationInS: this.options.maxAudioDurationInS,
        minFrames: this.options.minFrames,
        threshold: this.options.threshold ?? null,
        inferenceTimeout: this.options.inferenceTimeout,
      },
      '=== Adaptive interruption detector initialized',
    );
  }

  /**
   * The model identifier for this detector.
   */
  get model(): string {
    return 'adaptive interruption';
  }

  /**
   * The provider identifier for this detector.
   */
  get provider(): string {
    return 'livekit';
  }

  /**
   * The label for this detector instance.
   */
  get label(): string {
    return this._label;
  }

  /**
   * The sample rate used for audio processing.
   */
  get sampleRate(): number {
    return this.options.sampleRate;
  }

  /**
   * Creates a new InterruptionStreamBase for internal use.
   * The stream can receive audio frames and sentinels via pushFrame().
   * Use this when you need direct access to the stream for pushing frames.
   */
  stream(options: Partial<APIConnectOptions> = {}): InterruptionStream {
    const streamOptions: Partial<InterruptionApiConnectOptions> = {};
    if (options.maxRetry !== undefined) streamOptions.maxRetries = options.maxRetry;
    if (options.retryIntervalMs !== undefined) {
      streamOptions.retryInterval = options.retryIntervalMs;
    }
    if (options.timeoutMs !== undefined) streamOptions.timeout = options.timeoutMs;
    const streamBase = new InterruptionStreamBase(this, streamOptions);
    this.streams.add(streamBase);
    return streamBase;
  }

  /**
   * Remove a stream from tracking (called when stream is closed).
   */
  /** @internal */
  _removeStream(stream: InterruptionStream): void {
    this.streams.delete(stream as InterruptionStreamBase);
  }

  /**
   * Update options for the detector and propagate to all active streams.
   * For WebSocket streams, this triggers a reconnection with new settings.
   */
  async updateOptions(options: {
    threshold?: number;
    minInterruptionDurationInS?: number;
  }): Promise<void> {
    if (options.threshold !== undefined) {
      this.options.threshold = options.threshold;
    }
    if (options.minInterruptionDurationInS !== undefined) {
      this.options.minInterruptionDurationInS = options.minInterruptionDurationInS;
      this.options.minFrames = Math.ceil(options.minInterruptionDurationInS * FRAMES_PER_SECOND);
    }

    // Propagate option updates to all active streams (matching Python behavior)
    const updatePromises: Promise<void>[] = [];
    for (const stream of this.streams) {
      updatePromises.push(stream.updateOptions(options));
    }
    await ThrowsPromise.all(updatePromises);
  }
}
