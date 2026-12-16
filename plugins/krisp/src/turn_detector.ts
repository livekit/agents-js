// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { type LanguageCode, inference } from '@livekit/agents';
import type { ChatContext } from '@livekit/agents';
import type { AudioFrame } from '@livekit/rtc-node';
import {
  FrameChunker,
  KrispLicenseSdkManager,
  SessionPair,
  frameSamples,
  resolveLicenseKey,
  resolveModelPath,
} from './_sdk.js';
import { log } from './log.js';

const DEFAULT_PREDICTION_TIMEOUT = 1000;
const DEFAULT_MAX_PREDICTION_DELAY = 800;

/** @public */
export interface KrispTurnDetectorOptions {
  modelPath?: string;
  vadModelPath?: string;
  licenseKey?: string;
  unlikelyThreshold?: number;
  vadThreshold?: number;
  frameDurationMs?: number;
  predictionTimeout?: number;
  maxPredictionDelay?: number;
}

interface ResolvedOptions {
  modelPath: string;
  vadModelPath: string;
  licenseKey: string;
  unlikelyThreshold: number;
  vadThreshold: number;
  frameDurationMs: number;
  predictionTimeout: number;
  maxPredictionDelay: number;
}

/** Streaming end-of-turn detector backed by Krisp VIVA Turn Taking. */
/** @public */
export class TurnDetector extends inference.TurnDetector {
  private readonly krispOptions: ResolvedOptions;

  constructor(options: KrispTurnDetectorOptions = {}) {
    const predictionTimeout = options.predictionTimeout ?? DEFAULT_PREDICTION_TIMEOUT;
    const maxPredictionDelay = options.maxPredictionDelay ?? DEFAULT_MAX_PREDICTION_DELAY;
    if (maxPredictionDelay >= predictionTimeout) {
      throw new Error('maxPredictionDelay must be below predictionTimeout');
    }
    const unlikelyThreshold = options.unlikelyThreshold ?? 0.5;
    // The concrete superclass supplies the target framework's streaming detector identity and
    // threshold container. Its cloud/local transport is never constructed by this subclass.
    super({ version: 'v1-mini', unlikelyThreshold, localFallback: false });
    this.krispOptions = {
      modelPath: resolveModelPath(options.modelPath, 'KRISP_VIVA_TT_MODEL_PATH', 'TT'),
      vadModelPath: resolveModelPath(options.vadModelPath, 'KRISP_VIVA_VAD_MODEL_PATH', 'VAD'),
      licenseKey: resolveLicenseKey(options.licenseKey),
      unlikelyThreshold,
      vadThreshold: options.vadThreshold ?? 0.5,
      frameDurationMs: options.frameDurationMs ?? 20,
      predictionTimeout,
      maxPredictionDelay,
    };
  }

  override get model(): inference.TurnDetectorModel {
    return 'krisp-viva-tt';
  }

  override get provider(): string {
    return 'krisp';
  }

  override async unlikelyThreshold(_language: LanguageCode | undefined): Promise<number> {
    return this.krispOptions.unlikelyThreshold;
  }

  override async backchannelThreshold(_language: LanguageCode | undefined): Promise<undefined> {
    return undefined;
  }

  override async supportsLanguage(_language: LanguageCode | undefined): Promise<boolean> {
    return true;
  }

  override stream(): TurnDetectorStream {
    const transport = new _KrispTurnTransport(this.krispOptions);
    const stream = new TurnDetectorStream({
      detector: this,
      opts: this._opts,
      transport,
      predictionTimeout: this.krispOptions.predictionTimeout,
    });
    this._streams.add(stream);
    return stream;
  }
}

/** @public */
export class TurnDetectorStream extends inference.TurnDetectorStreamImpl {
  private readonly detector: TurnDetector;
  private readonly timeout: number;

  /** @internal */
  constructor(args: {
    detector: TurnDetector;
    opts: ConstructorParameters<typeof inference.TurnDetectorStreamImpl>[0]['opts'];
    transport: _KrispTurnTransport;
    predictionTimeout: number;
  }) {
    super({
      detector: args.detector,
      opts: args.opts,
      cloudOpts: undefined,
      model: 'krisp-viva-tt',
      localFallback: false,
      transport: args.transport,
    });
    this.detector = args.detector;
    this.timeout = args.predictionTimeout;
  }

  override get predictionTimeout(): number {
    return this.timeout;
  }

  override async unlikelyThreshold(language: LanguageCode | undefined): Promise<number> {
    return this.detector.unlikelyThreshold(language);
  }

  override async backchannelThreshold(language: LanguageCode | undefined): Promise<undefined> {
    return this.detector.backchannelThreshold(language);
  }

  override async supportsLanguage(language: LanguageCode | undefined): Promise<boolean> {
    return this.detector.supportsLanguage(language);
  }

  protected override async _run(): Promise<void> {
    try {
      await this._raceWithSwap(this._transport.run());
    } catch (error) {
      if (this._closing) return;
      log().error({ error }, 'Krisp turn detector stream failed; disabling detection');
      this._emitDefaultForInflight();
      await this._disableDetection();
    }
  }
}

interface PendingPrediction {
  requestId: string;
  armedFrame: number;
  requestedAt: number;
}

/** @internal */
export class _KrispTurnTransport {
  private stream: TurnDetectorStream | undefined;
  private pair: SessionPair | null = null;
  private readonly chunker: FrameChunker;
  private readonly options: ResolvedOptions;
  private readonly abortController = new AbortController();
  private pending: PendingPrediction | undefined;
  private resetNext = false;
  private resultReady = false;
  private lastProbability = 0;
  private frameIndex = 0;
  private readonly budgetFrames: number;

  constructor(options: ResolvedOptions) {
    this.options = options;
    this.chunker = new FrameChunker(frameSamples(options.frameDurationMs));
    this.budgetFrames = Math.round(options.maxPredictionDelay / options.frameDurationMs);
  }

  attach(stream: TurnDetectorStream): void {
    this.stream = stream;
  }

  async run(): Promise<void> {
    try {
      this.pair = new SessionPair({
        kind: 'tt',
        licenseKey: this.options.licenseKey,
        modelPath: this.options.modelPath,
        vadModelPath: this.options.vadModelPath,
        vadThreshold: this.options.vadThreshold,
        frameDurationMs: this.options.frameDurationMs,
      });
      await this.stream!._drainAudioChannel(this.abortController.signal);
    } finally {
      this.closePair();
    }
  }

  runInference(requestId: string, _chatCtx?: ChatContext): void {
    this.pending = { requestId, armedFrame: this.frameIndex, requestedAt: Date.now() };
    if (this.resultReady && this.lastProbability >= this.options.unlikelyThreshold) {
      this.resolve(this.lastProbability);
    }
  }

  async pushFrame(frame: AudioFrame): Promise<void> {
    if (KrispLicenseSdkManager.licenseError !== null) {
      throw new Error(`Krisp license check failed (${KrispLicenseSdkManager.licenseError})`);
    }
    const chunks = this.chunker.push(frame);
    for (let i = 0; i < chunks.length; i++) {
      const [voice, probability] = this.pair!.process(chunks[i]!, this.resetNext && i === 0);
      this.onFrame(voice, probability);
    }
    if (chunks.length > 0) this.resetNext = false;
  }

  onStartOfTurn(_elapsed: number): void {}

  async flush(): Promise<void> {
    this.pending = undefined;
    this.chunker.reset();
    this.resetNext = true;
    this.resultReady = false;
    this.lastProbability = 0;
  }

  detach(): void {
    this.abortController.abort();
    this.closePair();
  }

  private onFrame(voice: boolean, probability: number): void {
    const index = this.frameIndex++;
    if (voice) {
      this.resultReady = false;
    } else {
      if (!this.resultReady && probability > 0) this.resultReady = true;
      this.lastProbability = probability;
    }

    if (this.pending === undefined) return;
    if (this.resultReady && probability >= this.options.unlikelyThreshold) {
      this.resolve(probability);
    } else if (index - this.pending.armedFrame + 1 >= this.budgetFrames) {
      this.resolve(this.resultReady ? this.lastProbability : 0);
    }
  }

  private resolve(probability: number): void {
    const pending = this.pending;
    this.pending = undefined;
    if (pending === undefined) return;
    this.stream!._resolvePrediction(pending.requestId, probability, {
      detectionDelay: Date.now() - pending.requestedAt,
    });
  }

  private closePair(): void {
    this.chunker.close();
    try {
      this.pair?.close();
    } catch (error) {
      log().error({ error }, 'failed to close Krisp TT sessions');
    } finally {
      this.pair = null;
    }
  }
}
