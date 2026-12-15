// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { type InterruptionMetrics, inference, stream } from '@livekit/agents';
import { AudioFrame } from '@livekit/rtc-node';
import type { ReadableStream } from 'node:stream/web';
import {
  FrameChunker,
  KrispLicenseSdkManager,
  SessionPair,
  frameSamples,
  resolveLicenseKey,
  resolveModelPath,
} from './_sdk.js';
import { log } from './log.js';

/** @public */
export interface KrispInterruptionDetectorOptions {
  modelPath?: string;
  vadModelPath?: string;
  licenseKey?: string;
  threshold?: number;
  vadThreshold?: number;
  frameDurationMs?: number;
}

/** Classifies overlapping user speech with Krisp VIVA Interruption Prediction. */
/** @public */
export class InterruptionDetector extends inference.InterruptionDetector {
  private readonly options: Required<KrispInterruptionDetectorOptions>;

  constructor(options: KrispInterruptionDetectorOptions = {}) {
    super();
    this.options = {
      modelPath: resolveModelPath(options.modelPath, 'KRISP_VIVA_IP_MODEL_PATH', 'IP'),
      vadModelPath: resolveModelPath(options.vadModelPath, 'KRISP_VIVA_VAD_MODEL_PATH', 'VAD'),
      licenseKey: resolveLicenseKey(options.licenseKey),
      threshold: options.threshold ?? 0.5,
      vadThreshold: options.vadThreshold ?? 0.5,
      frameDurationMs: options.frameDurationMs ?? 20,
    };
  }

  get model(): string {
    return 'krisp-viva-ip';
  }

  get provider(): string {
    return 'krisp';
  }

  get label(): string {
    return 'krisp.InterruptionDetector';
  }

  override stream(): InterruptionDetectorStream {
    return new InterruptionDetectorStream(this, this.options);
  }
}

/** @public */
export class InterruptionDetectorStream implements inference.InterruptionStream {
  private readonly detector: InterruptionDetector;
  private readonly options: Required<KrispInterruptionDetectorOptions>;
  private readonly chunker: FrameChunker;
  private readonly silence: Float32Array;
  private readonly input = stream.createStreamChannel<inference.InterruptionDataFrameType>();
  private readonly output = stream.createStreamChannel<inference.OverlappingSpeechEvent>();
  private readonly eventStream: ReadableStream<inference.OverlappingSpeechEvent>;
  private readonly task: Promise<void>;
  private pair: SessionPair | null = null;
  private botSpeaking = false;
  private overlapStartedAt: number | undefined;
  private lastProbability = 0;
  private predictionDuration = 0;
  private closed = false;

  /** @internal */
  constructor(detector: InterruptionDetector, options: Required<KrispInterruptionDetectorOptions>) {
    this.detector = detector;
    this.options = options;
    const samples = frameSamples(options.frameDurationMs);
    this.chunker = new FrameChunker(samples);
    this.silence = new Float32Array(samples);
    this.eventStream = this.output.stream();
    this.task = Promise.resolve().then(() => this.run());
  }

  pushFrame(frame: inference.InterruptionDataFrameType): Promise<void> {
    if (this.closed) throw new Error('krisp.InterruptionDetectorStream input ended');
    return this.input.write(frame);
  }

  flush(): void {}

  async endInput(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.input.close();
  }

  async close(): Promise<void> {
    await this.endInput();
    await this.task;
  }

  stream(): ReadableStream<inference.OverlappingSpeechEvent> {
    return this.eventStream;
  }

  private async run(): Promise<void> {
    try {
      this.pair = new SessionPair({
        kind: 'ip',
        licenseKey: this.options.licenseKey,
        modelPath: this.options.modelPath,
        vadModelPath: this.options.vadModelPath,
        vadThreshold: this.options.vadThreshold,
        frameDurationMs: this.options.frameDurationMs,
      });
    } catch (error) {
      log().error({ error }, 'failed to start Krisp IP');
      this.fail(error);
      await this.drainInput();
      await this.output.close();
      return;
    }

    try {
      const reader = this.input.stream().getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (this.closed) break;
          await this.processInput(value);
        }
      } finally {
        reader.releaseLock();
      }
    } catch (error) {
      log().error({ error }, 'Krisp IP processing failed');
      this.fail(error);
      await this.drainInput();
    } finally {
      this.chunker.close();
      try {
        this.pair?.close();
      } catch (error) {
        log().error({ error }, 'failed to close Krisp IP sessions');
      }
      this.pair = null;
      await this.output.close();
    }
  }

  private async processInput(item: inference.InterruptionDataFrameType): Promise<void> {
    if (!(item instanceof AudioFrame)) {
      if (item.type === 'agent-speech-started' || item.type === 'agent-speech-ended') {
        const wasSpeaking = this.botSpeaking;
        this.botSpeaking = item.type === 'agent-speech-started';
        this.overlapStartedAt = undefined;
        this.lastProbability = 0;
        if (this.botSpeaking && !wasSpeaking) {
          this.chunker.reset();
        } else if (wasSpeaking && !this.botSpeaking) {
          this.pair!.process(this.silence, false);
        }
      } else if (item.type === 'overlap-speech-started') {
        if (this.botSpeaking) {
          this.overlapStartedAt = item.startedAt;
          this.lastProbability = 0;
          this.predictionDuration = 0;
        }
      } else if (this.overlapStartedAt !== undefined) {
        await this.emitVerdict(false, item.endedAt, item.agentEnded ?? false);
      }
      return;
    }

    if (!this.botSpeaking) return;
    const frames = this.chunker.push(item);
    if (frames.length === 0) return;
    if (KrispLicenseSdkManager.licenseError !== null) {
      throw new Error(`Krisp license check failed (${KrispLicenseSdkManager.licenseError})`);
    }
    const started = performance.now();
    const probabilities = frames.map((frame) => this.pair!.process(frame, true)[1]);
    this.predictionDuration = performance.now() - started;
    for (const probability of probabilities) {
      this.lastProbability = probability;
      if (this.overlapStartedAt !== undefined && probability >= this.options.threshold) {
        await this.emitVerdict(true);
      }
    }
  }

  private async emitVerdict(
    isInterruption: boolean,
    detectedAt = Date.now(),
    agentEnded = false,
  ): Promise<void> {
    const overlapStartedAt = this.overlapStartedAt;
    this.overlapStartedAt = undefined;
    const event: inference.OverlappingSpeechEvent = {
      type: 'overlapping_speech',
      detectedAt,
      isInterruption,
      agentEnded,
      totalDurationInS: this.predictionDuration / 1000,
      predictionDurationInS: this.predictionDuration / 1000,
      detectionDelayInS:
        overlapStartedAt === undefined ? 0 : (detectedAt - overlapStartedAt) / 1000,
      overlapStartedAt,
      probability: this.lastProbability,
      numRequests: 1,
    };
    await this.output.write(event);
    this.detector.emit('overlapping_speech', event);
    const metrics: InterruptionMetrics = {
      type: 'interruption_metrics',
      timestamp: Date.now(),
      totalDuration: this.predictionDuration,
      predictionDuration: this.predictionDuration,
      detectionDelay: event.detectionDelayInS * 1000,
      numInterruptions: isInterruption ? 1 : 0,
      numBackchannels: !isInterruption && !agentEnded ? 1 : 0,
      numRequests: 1,
      metadata: { modelName: this.detector.model, modelProvider: this.detector.provider },
    };
    this.detector.emit('metrics_collected', metrics);
  }

  private fail(error: unknown): void {
    const cause = error instanceof Error ? error : new Error(String(error));
    this.detector.emitError(
      new inference.InterruptionDetectionError(
        cause.message,
        Date.now(),
        this.detector.label,
        false,
      ),
    );
  }

  private async drainInput(): Promise<void> {
    const reader = this.input.stream().getReader();
    try {
      while (!(await reader.read()).done) {}
    } finally {
      reader.releaseLock();
    }
  }
}
