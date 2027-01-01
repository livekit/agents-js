// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { AudioFrame } from '@livekit/rtc-node';
import { trace } from '@opentelemetry/api';
import { APIConnectionError, APIError, APIStatusError } from '../_exceptions.js';
import { log } from '../log.js';
import { recordException, traceTypes, tracer } from '../telemetry/index.js';
import { type APIConnectOptions, DEFAULT_API_CONNECT_OPTIONS } from '../types.js';
import type { ChatContext } from './chat_context.js';
import {
  type Decision,
  type DecisionConnectOptions,
  DecisionModel,
  type DecisionModelCallbacks,
  DecisionResponse,
  beforeDecisionAttempt,
  copyDecisions,
  formatTranscript,
  validateDecisions,
} from './decisions.js';

/** Emitted when a decision model becomes unavailable or recovers. */
export interface DecisionAvailabilityChangedEvent {
  model: DecisionModel;
  available: boolean;
}

export type DecisionModelFallbackCallbacks = DecisionModelCallbacks & {
  decision_availability_changed: (event: DecisionAvailabilityChangedEvent) => void;
};

/** Configures the decision model order and retry policy for each model. */
export interface DecisionModelFallbackAdapterOptions {
  /** Models in priority order. Each model must support the decisions sent to the adapter. */
  models: readonly DecisionModel[];
  /** Timeout for each model attempt in milliseconds. Defaults to 1000. */
  attemptTimeoutMs?: number;
  /** Retries on one model before moving to the next. Defaults to 0. */
  maxRetryPerModel?: number;
  /** Delay between retries on one model in milliseconds. Defaults to 500. */
  retryIntervalMs?: number;
}

interface ModelStatus {
  available: boolean;
  recoveringTask?: Promise<void>;
  recoveryController?: AbortController;
}

function name(model: DecisionModel): string {
  return `${model.label()} (${model.model})`;
}

/**
 * Sends a batch of decisions to the next decision model when the current one fails.
 *
 * Models are tried in order. A failed model is skipped until a background copy of a request
 * succeeds on it. A positive provider retry hint defers recovery until the requested time has passed.
 * Partial decision errors are returned without falling back.
 */
export class DecisionModelFallbackAdapter extends DecisionModel<DecisionModelFallbackCallbacks> {
  readonly attemptTimeoutMs: number;
  readonly maxRetryPerModel: number;
  readonly retryIntervalMs: number;

  readonly #models: readonly DecisionModel[];
  private readonly status: ModelStatus[];
  private readonly retryNotBefore = new WeakMap<DecisionModel, number>();
  private readonly logger = log();
  private readonly forwardMetrics: DecisionModelCallbacks['metrics_collected'] = (metrics) =>
    this.emit('metrics_collected', metrics);
  private closed = false;

  constructor({
    models,
    attemptTimeoutMs = 1000,
    maxRetryPerModel = 0,
    retryIntervalMs = 500,
  }: DecisionModelFallbackAdapterOptions) {
    if (models.length === 0) throw new Error('at least one decision model must be provided');
    if (
      models.some((model) => !(model.capabilities.inputModalities ?? ['text']).includes('text'))
    ) {
      throw new Error('every decision model must take text input');
    }

    const kinds = models[0]!.capabilities.decisionKinds.filter((kind) =>
      models.slice(1).every((model) => model.capabilities.decisionKinds.includes(kind)),
    );
    if (kinds.length === 0) throw new Error('the decision models share no decision kind');
    super({ capabilities: { decisionKinds: kinds } });

    this.#models = Object.freeze([...models]);
    this.attemptTimeoutMs = attemptTimeoutMs;
    this.maxRetryPerModel = maxRetryPerModel;
    this.retryIntervalMs = retryIntervalMs;
    this.status = this.#models.map(() => ({ available: true }));

    for (const model of new Set(this.#models)) {
      model.on('metrics_collected', this.forwardMetrics);
    }
  }

  /** Models in the configured fallback order. */
  get models(): readonly DecisionModel[] {
    return this.#models;
  }

  private nextInstance(): DecisionModel {
    const index = this.status.findIndex(
      (status, index) => status.available && !this.isCoolingDown(this.#models[index]!),
    );
    if (index >= 0) return this.#models[index]!;
    return this.#models.find((model) => !this.isCoolingDown(model)) ?? this.#models[0]!;
  }

  override get model(): string {
    return this.nextInstance().model;
  }

  override get provider(): string {
    return this.nextInstance().provider;
  }

  override async evaluate({
    input,
    decisions,
    audio,
    connOptions = DEFAULT_API_CONNECT_OPTIONS,
    abortSignal,
    extraHeaders,
  }: {
    input?: string | ChatContext;
    decisions: Readonly<Record<string, Decision>>;
    audio?: AudioFrame | readonly AudioFrame[] | null;
    connOptions?: APIConnectOptions;
    abortSignal?: AbortSignal;
    extraHeaders?: Readonly<Record<string, string>>;
  }): Promise<DecisionResponse> {
    const headers = extraHeaders ? Object.fromEntries(new Headers(extraHeaders)) : {};
    return tracer.startActiveSpan(
      async (span) => {
        try {
          const definitions = copyDecisions(decisions);
          validateDecisions(definitions, this.capabilities);
          if (audio != null) throw new Error('decision model does not support audio input');
          if (input === undefined) throw new Error('decision input is required without audio');
          if (Object.keys(definitions).length === 0) {
            return new DecisionResponse({
              results: {},
              model: this.model,
              provider: this.provider,
            });
          }

          const text = typeof input === 'string' ? input : formatTranscript(input);
          const childOptions = {
            ...connOptions,
            maxRetry: this.maxRetryPerModel,
            timeoutMs: this.attemptTimeoutMs,
            retryIntervalMs: this.retryIntervalMs,
          };
          return await this.evaluateImpl(text, definitions, childOptions, abortSignal, headers);
        } catch (error) {
          if (!abortSignal?.aborted || error !== abortSignal.reason) {
            recordException(span, error instanceof Error ? error : new Error(String(error)));
          }
          throw error;
        }
      },
      { name: 'decision_fallback_adapter' },
    );
  }

  protected override _evaluateImpl(): Promise<DecisionResponse> {
    throw new Error('DecisionModelFallbackAdapter.evaluate must be used');
  }

  private async evaluateImpl(
    input: string,
    decisions: Readonly<Record<string, Decision>>,
    connOptions: DecisionConnectOptions,
    abortSignal: AbortSignal | undefined,
    extraHeaders: Readonly<Record<string, string>>,
  ): Promise<DecisionResponse> {
    const started = performance.now();
    const allFailed = this.status.every(
      (status, index) => !status.available || this.isCoolingDown(this.#models[index]!),
    );
    if (allFailed) this.logger.error('all decision models are unavailable');

    for (let index = 0; index < this.#models.length; index++) {
      abortSignal?.throwIfAborted();
      connOptions[beforeDecisionAttempt]?.();
      const model = this.#models[index]!;
      const status = this.status[index]!;
      if (this.isCoolingDown(model)) continue;
      const modelOptions: DecisionConnectOptions = {
        ...connOptions,
        [beforeDecisionAttempt]: () => {
          connOptions[beforeDecisionAttempt]?.();
          if (this.isCoolingDown(model)) {
            throw new APIError('decision model is waiting to retry', { retryable: false });
          }
        },
      };
      if (status.available || allFailed) {
        let response: DecisionResponse | undefined;
        try {
          response = await model.evaluate({
            input,
            decisions,
            connOptions: modelOptions,
            abortSignal,
            extraHeaders,
          });
        } catch (error) {
          if (abortSignal?.aborted) throw abortSignal.reason;
          connOptions[beforeDecisionAttempt]?.();
          this.deferRecovery(model, error);
          if (error instanceof APIError) {
            this.logger.warn({ model: name(model), error }, 'failed, switching decision model');
          } else {
            this.logger.error(
              { model: name(model), error },
              'unexpected error, switching decision model',
            );
          }
          this.setAvailable(model, status, false);
        }
        if (response) {
          if (!this.isCoolingDown(model)) this.setAvailable(model, status, true);
          trace.getActiveSpan()?.setAttributes({
            [traceTypes.ATTR_FALLBACK_LABEL]: model.label(),
            [traceTypes.ATTR_FALLBACK_INDEX]: index,
          });
          return response;
        }
      }
      this.tryRecovery(model, status, input, decisions, modelOptions, extraHeaders);
    }

    const names = this.#models.map(name);
    throw new APIConnectionError({
      message: `all decision models failed (${JSON.stringify(names)}) after ${(
        (performance.now() - started) /
        1000
      ).toFixed(2)} seconds`,
    });
  }

  private isCoolingDown(model: DecisionModel): boolean {
    return (this.retryNotBefore.get(model) ?? 0) > performance.now();
  }

  private deferRecovery(model: DecisionModel, error: unknown): void {
    if (!(error instanceof APIStatusError) || !error.retryable) return;
    const retryAfterMs = error.retryAfterMs;
    if (retryAfterMs === undefined || retryAfterMs <= 0) return;
    const retryAt = performance.now() + retryAfterMs;
    this.retryNotBefore.set(model, Math.max(retryAt, this.retryNotBefore.get(model) ?? 0));
  }

  private setAvailable(model: DecisionModel, status: ModelStatus, available: boolean): void {
    if (status.available === available) return;
    status.available = available;
    const event = { model, available };
    // Use the listener wrappers so once() still removes its listener before invocation.
    for (const listener of this.rawListeners('decision_availability_changed')) {
      try {
        listener.call(this, event);
      } catch (error) {
        if (error instanceof TypeError) throw error;
        this.logger.error({ error }, 'decision availability listener failed');
      }
    }
  }

  private tryRecovery(
    model: DecisionModel,
    status: ModelStatus,
    input: string,
    decisions: Readonly<Record<string, Decision>>,
    connOptions: APIConnectOptions,
    extraHeaders: Readonly<Record<string, string>>,
  ): void {
    if (this.closed || status.recoveringTask || this.isCoolingDown(model)) return;
    const controller = new AbortController();
    status.recoveryController = controller;
    status.recoveringTask = Promise.resolve()
      .then(() =>
        tracer.startActiveSpan(
          async () => {
            if (controller.signal.aborted || this.isCoolingDown(model)) return;
            try {
              await model.evaluate({
                input,
                decisions,
                connOptions,
                abortSignal: controller.signal,
                extraHeaders,
              });
              if (!this.closed && !this.isCoolingDown(model)) {
                this.logger.info({ model: name(model) }, 'decision model recovered');
                this.setAvailable(model, status, true);
              }
            } catch (error) {
              if (!controller.signal.aborted) {
                this.deferRecovery(model, error);
                this.logger.debug({ model: name(model), error }, 'decision model recovery failed');
              }
            }
          },
          {
            name: 'decision_fallback_adapter.recovery',
            attributes: { [traceTypes.ATTR_FALLBACK_RECOVERY]: true },
          },
        ),
      )
      .finally(() => {
        status.recoveringTask = undefined;
        status.recoveryController = undefined;
      });
  }

  override async aclose(): Promise<void> {
    this.closed = true;
    for (const status of this.status) status.recoveryController?.abort();
    await Promise.allSettled(this.status.flatMap((status) => status.recoveringTask ?? []));
    for (const model of new Set(this.#models)) {
      model.off('metrics_collected', this.forwardMetrics);
    }
  }
}
