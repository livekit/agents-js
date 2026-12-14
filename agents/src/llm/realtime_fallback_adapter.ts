// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { Mutex } from '@livekit/mutex';
import type { AudioFrame } from '@livekit/rtc-node';
import { EventEmitter } from 'events';
import { Task } from '../utils.js';
import type { AgentSession } from '../voice/agent_session.js';
import type { ChatContext } from './chat_context.js';
import { DuplexModel } from './duplex.js';
import { DuplexRealtimeAdapter } from './duplex_adapter.js';
import {
  type GenerationCreatedEvent,
  type RealtimeCapabilities,
  RealtimeModel,
  type RealtimeModelError,
  RealtimeSession,
  type RealtimeSessionOptions,
  type RealtimeSessionReconnectedEvent,
} from './realtime.js';
import type { ToolChoice, ToolContext } from './tool_context.js';

/** Event emitted on the adapter when a realtime model's availability changes. */
export interface RealtimeAvailabilityChangedEvent {
  realtimeModel: RealtimeModel;
  available: boolean;
}

/** Options for creating a {@link RealtimeModelFallbackAdapter}. */
export interface RealtimeModelFallbackAdapterOptions {
  /**
   * Ordered realtime models; the first is the primary, the rest are fallbacks. All of them must
   * agree on the `audioOutput`, `turnDetection` and `supportsOverlappingSpeech` capabilities.
   * A `DuplexModel` (such as GPT-Live) is wrapped in a `DuplexRealtimeAdapter`, as `AgentSession`
   * does, so full-duplex models can fall back to each other.
   */
  models: Array<RealtimeModel | DuplexModel>;
  /**
   * Milliseconds a failed model stays unavailable before it can be preferred again.
   * Defaults to 10000.
   */
  cooldown?: number;
  /** Re-issue the reply on the new session if one was in progress during a swap. Defaults to true. */
  regenerateOnSwap?: boolean;
}

type BooleanCapability = {
  [K in keyof RealtimeCapabilities]-?: RealtimeCapabilities[K] extends boolean | undefined
    ? K
    : never;
}[keyof RealtimeCapabilities];

/** Pipeline-shaping capabilities that must match across models (fixed when the activity starts). */
const HARD_CAPABILITIES = [
  'audioOutput',
  'turnDetection',
  'supportsOverlappingSpeech',
] as const satisfies readonly BooleanCapability[];

/**
 * Capabilities exposed on the adapter as the conservative AND across models; the active model's
 * exact value is available per session through {@link RealtimeFallbackSession.capabilities}.
 */
/**
 * How long a swap waits for the old session to close before bringing up the next one. The wait
 * lets a transcript the old child flushes on close reach the replayed chat context; past it the
 * close finishes in the background, since a provider can take seconds to close gracefully
 * (GPT-Live waits up to 5 s for `session.close`) and the caller would hear that as dead air.
 */
const SWAP_CLOSE_WAIT_MS = 500;

const SOFT_CAPABILITIES = [
  'messageTruncation',
  'userTranscription',
  'manualFunctionCalls',
  'autoToolReplyGeneration',
  'midSessionChatCtxUpdate',
  'midSessionInstructionsUpdate',
  'midSessionToolsUpdate',
  'perResponseToolChoice',
  'canDisableTurnDetection',
] as const satisfies readonly BooleanCapability[];

/** Child events re-emitted on the wrapper session, whether or not anyone listens yet. */
const FORWARDED_EVENTS = [
  'input_speech_started',
  'input_speech_stopped',
  'input_audio_transcription_completed',
  'generation_created',
  'session_reconnected',
  'metrics_collected',
  'remote_item_added',
] as const;

/** Events never proxied as provider-specific extras. */
const NOT_EXTRA = new Set<string | symbol>([
  ...FORWARDED_EVENTS,
  'error',
  'newListener',
  'removeListener',
]);

function mergeCapabilities(models: RealtimeModel[]): RealtimeCapabilities {
  const first = models[0]!.capabilities;
  for (const model of models.slice(1)) {
    for (const name of HARD_CAPABILITIES) {
      const a = first[name] ?? false;
      const b = model.capabilities[name] ?? false;
      if (a !== b) {
        throw new Error(
          `all realtime models must agree on \`${name}\` to be used in a ` +
            `RealtimeModelFallbackAdapter, got ${a} and ${b}`,
        );
      }
    }
  }

  const merged = {} as RealtimeCapabilities;
  for (const name of HARD_CAPABILITIES) merged[name] = first[name] ?? false;
  for (const name of SOFT_CAPABILITIES) {
    merged[name] = models.every((model) => model.capabilities[name] ?? false);
  }
  return merged;
}

/**
 * Falls back between realtime models (or restarts one) while preserving the chat context,
 * instructions, tools and every handler bound to the session.
 *
 * A non-recoverable error from the active model marks it unavailable for `cooldown` ms and
 * moves the session to the next available model; the error is surfaced as recoverable while a
 * fallback remains, so `AgentSession` keeps running.
 *
 * @example
 * ```typescript
 * const model = new llm.RealtimeModelFallbackAdapter({
 *   models: [new openai.realtime.RealtimeModel(), new google.realtime.RealtimeModel()],
 *   cooldown: 10_000,
 * });
 * ```
 */
export class RealtimeModelFallbackAdapter extends RealtimeModel {
  /** Ordered models; the first is the primary. */
  readonly models: RealtimeModel[];
  /** Milliseconds a failed model stays unavailable before it can be preferred again. */
  readonly cooldown: number;
  /** Whether an in-progress reply is re-issued on the new session after a swap. */
  readonly regenerateOnSwap: boolean;

  /**
   * The model currently serving sessions (the primary until a swap); `model` and `provider`
   * report it.
   * @internal
   */
  _activeInstance: RealtimeModel;

  #sessions = new Set<RealtimeFallbackSession>();

  #emitter = new EventEmitter();

  constructor(options: RealtimeModelFallbackAdapterOptions) {
    if (!options.models || options.models.length < 1) {
      throw new Error('at least one RealtimeModel instance must be provided.');
    }
    const models = options.models.map((model) =>
      model instanceof DuplexModel ? new DuplexRealtimeAdapter(model) : model,
    );
    super(mergeCapabilities(models));
    this.models = models;
    this.cooldown = options.cooldown ?? 10_000;
    this.regenerateOnSwap = options.regenerateOnSwap ?? true;
    this._activeInstance = models[0]!;
  }

  /** The model of the instance currently serving sessions, matching `FallbackAdapter`. */
  get model(): string {
    return this._activeInstance.model;
  }

  /** The provider of the instance currently serving sessions. */
  override get provider(): string {
    return this._activeInstance.provider;
  }

  override label(): string {
    return 'RealtimeModelFallbackAdapter';
  }

  /** Create a session that starts on the primary model and swaps its child session internally. */
  session(options: RealtimeSessionOptions = {}): RealtimeSession {
    const session = new RealtimeFallbackSession(this, options);
    this.#sessions.add(session);
    return session;
  }

  /** @internal */
  _removeSession(session: RealtimeSession): void {
    this.#sessions.delete(session as RealtimeFallbackSession);
  }

  /**
   * Bring up a fresh underlying session for every open session, preserving chat context and
   * bound handlers.
   *
   * Pass `switchModel: true` to use the next available model instead of the current one.
   */
  async restartSession(options: { switchModel?: boolean } = {}): Promise<void> {
    for (const session of [...this.#sessions]) {
      await session.restart({ switchModel: options.switchModel ?? false });
    }
  }

  async close(): Promise<void> {
    for (const model of this.models) {
      await model.close();
    }
  }

  on(
    event: 'realtime_availability_changed',
    listener: (ev: RealtimeAvailabilityChangedEvent) => void,
  ): this {
    this.#emitter.on(event, listener);
    return this;
  }

  once(
    event: 'realtime_availability_changed',
    listener: (ev: RealtimeAvailabilityChangedEvent) => void,
  ): this {
    this.#emitter.once(event, listener);
    return this;
  }

  off(
    event: 'realtime_availability_changed',
    listener: (ev: RealtimeAvailabilityChangedEvent) => void,
  ): this {
    this.#emitter.off(event, listener);
    return this;
  }

  /** @internal */
  _emitAvailabilityChanged(realtimeModel: RealtimeModel, available: boolean): void {
    const ev: RealtimeAvailabilityChangedEvent = { realtimeModel, available };
    this.#emitter.emit('realtime_availability_changed', ev);
  }
}

/**
 * Bound once by `AgentActivity`; swaps the inner child session internally.
 * @internal
 */
export class RealtimeFallbackSession extends RealtimeSession {
  /**
   * Bound by `AgentActivity`; used to read the agent state and to drive interrupt and
   * generateReply on a swap.
   * @internal
   */
  _agentSession?: AgentSession;

  /** The in-flight automatic swap started by a child error, if any. @internal */
  _swapTask?: Task<void>;

  private readonly adapter: RealtimeModelFallbackAdapter;
  private readonly turnDetectionDisabled: boolean;

  // replayed onto each new child
  private instructions?: string;
  private toolCtx?: ToolContext;
  private toolChoice?: ToolChoice | null;
  // an explicit `undefined` resets the provider to `auto`, so it is replayed too
  private hasToolChoice = false;

  private readonly forwarders = new Map<string, (...args: unknown[]) => void>();
  private readonly extraForwarders = new Map<string | symbol, (...args: unknown[]) => void>();

  private readonly available: boolean[];
  private readonly cooldownDeadline: number[];

  private readonly swapLock = new Mutex();
  private swapping = false;
  private closed = false;
  private readonly closedChildren = new WeakSet<RealtimeSession>();
  // old children still closing in the background after a swap
  private readonly pendingCloses = new Set<Promise<void>>();
  // fatal errors a child reported while a swap was still bringing it up
  private readonly startupFailures = new WeakMap<RealtimeSession, Error>();

  private active: RealtimeSession;
  private activeIndex = 0;
  private activeBound = false;

  private readonly onChildErrorBound = (ev: RealtimeModelError) => this.onChildError(ev);

  constructor(adapter: RealtimeModelFallbackAdapter, options: RealtimeSessionOptions = {}) {
    super(adapter);
    this.adapter = adapter;
    this.turnDetectionDisabled = options.turnDetectionDisabled ?? false;
    this.instructions = options.instructions;
    this.toolCtx = options.tools;

    for (const event of FORWARDED_EVENTS) {
      this.forwarders.set(event, (...args: unknown[]) => this.emit(event, ...args));
    }

    // proxy provider-specific events (e.g. `openai_server_event_received`) on first subscription
    // so their handlers survive a swap
    this.on('newListener', (event: string | symbol) => this.ensureExtraForwarder(event));

    this.available = adapter.models.map(() => true);
    this.cooldownDeadline = adapter.models.map(() => 0);

    this.active = adapter.models[0]!.session({ ...options });
    // a fresh session always starts on the primary, even after an earlier failover
    adapter._activeInstance = adapter.models[0]!;
    this.bind(this.active);
  }

  /** @internal */
  get _active(): RealtimeSession {
    return this.active;
  }

  /** @internal */
  get _activeIndex(): number {
    return this.activeIndex;
  }

  /** The active model's capabilities, so per-turn consumers see the model actually in use. */
  override get capabilities(): RealtimeCapabilities {
    return this.active.realtimeModel.capabilities;
  }

  get chatCtx(): ChatContext {
    return this.active.chatCtx;
  }

  get tools(): ToolContext {
    return this.active.tools;
  }

  private ensureExtraForwarder(event: string | symbol): void {
    if (NOT_EXTRA.has(event) || this.extraForwarders.has(event)) return;
    const forwarder = (...args: unknown[]) => this.emit(event, ...args);
    this.extraForwarders.set(event, forwarder);
    if (this.activeBound) this.active.on(event, forwarder);
  }

  private bind(child: RealtimeSession): void {
    for (const [event, forwarder] of this.forwarders) child.on(event, forwarder);
    for (const [event, forwarder] of this.extraForwarders) child.on(event, forwarder);
    child.on('error', this.onChildErrorBound);
    this.activeBound = true;
  }

  private unbind(child: RealtimeSession): void {
    this.activeBound = false;
    for (const [event, forwarder] of this.forwarders) child.off(event, forwarder);
    for (const [event, forwarder] of this.extraForwarders) child.off(event, forwarder);
    child.off('error', this.onChildErrorBound);
  }

  private async closeChild(child: RealtimeSession): Promise<void> {
    if (this.closedChildren.has(child)) return;
    this.closedChildren.add(child);
    this.unbind(child);
    // a child can report usage and flush a pending user transcript as it closes
    const metricsForwarder = this.forwarders.get('metrics_collected')!;
    const transcriptForwarder = this.forwarders.get('input_audio_transcription_completed')!;
    child.on('metrics_collected', metricsForwarder);
    child.on('input_audio_transcription_completed', transcriptForwarder);
    // the child's error listener is gone; swallow late errors instead of crashing on emit
    const ignoreError = () => {};
    child.on('error', ignoreError);
    try {
      await child.close();
    } finally {
      child.off('metrics_collected', metricsForwarder);
      child.off('input_audio_transcription_completed', transcriptForwarder);
      child.off('error', ignoreError);
    }
  }

  /**
   * Close `child`, but wait at most {@link SWAP_CLOSE_WAIT_MS}; the rest of the close runs in
   * the background and is awaited by {@link RealtimeFallbackSession.close}.
   */
  private async closeChildBounded(child: RealtimeSession): Promise<void> {
    const closing = this.closeChild(child).catch((error: unknown) => {
      this.logger.debug({ error }, 'failed to close the old realtime session');
    });
    this.pendingCloses.add(closing);
    void closing.finally(() => this.pendingCloses.delete(closing));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = await Promise.race([
      closing.then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), SWAP_CLOSE_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
    if (timedOut) {
      this.logger.debug(
        { waitMs: SWAP_CLOSE_WAIT_MS },
        'old realtime session still closing, continuing the swap',
      );
    }
  }

  private emitError(ev: RealtimeModelError): void {
    if (this.listenerCount('error') === 0) {
      // EventEmitter throws on an unhandled 'error'; nothing is bound outside an AgentSession
      this.logger.warn(
        { label: ev.label, recoverable: ev.recoverable },
        'realtime fallback error with no listener',
      );
      return;
    }
    this.emit('error', ev);
  }

  private setAvailable(index: number, available: boolean): void {
    if (this.available[index] === available) return;
    this.available[index] = available;
    if (!available) {
      this.cooldownDeadline[index] = Date.now() + this.adapter.cooldown;
    }
    this.adapter._emitAvailabilityChanged(this.adapter.models[index]!, available);
  }

  /**
   * Re-enables models whose cooldown expired, then returns the first available one (primary
   * first) that isn't in `exclude`.
   */
  private nextAvailableIndex(exclude: ReadonlySet<number> = new Set()): number | undefined {
    const now = Date.now();
    this.cooldownDeadline.forEach((deadline, i) => {
      if (!this.available[i] && deadline <= now) this.setAvailable(i, true);
    });
    for (let i = 0; i < this.adapter.models.length; i++) {
      if (!exclude.has(i) && this.available[i]) return i;
    }
    return undefined;
  }

  private isAgentSpeaking(): boolean {
    const state = this._agentSession?.agentState;
    return state === 'speaking' || state === 'thinking';
  }

  private onChildError(error: RealtimeModelError): void {
    if (error.recoverable) {
      // the plugin's own reconnect handles it
      this.emitError(error);
      return;
    }

    const failedIndex = this.activeIndex;
    this.setAvailable(failedIndex, false);
    if (this.swapping) {
      // the swap bringing this child up sees the failure and moves on to the next model
      this.startupFailures.set(this.active, error.error);
      this.emitError({ ...error, recoverable: true });
      return;
    }

    const target = this.nextAvailableIndex(new Set([failedIndex]));
    if (target === undefined || this.closed) {
      this.emitError(error);
      return;
    }

    // downgrade to recoverable so AgentSession isn't torn down while a fallback remains
    this.emitError({ ...error, recoverable: true });
    if (this._swapTask === undefined || this._swapTask.done) {
      // capture the speaking state now; the dead generation may flip it before the swap runs
      const wasSpeaking = this.isAgentSpeaking();
      this._swapTask = Task.from(
        (controller) => this.swap(target, wasSpeaking, new Set([failedIndex]), controller.signal),
        undefined,
        'RealtimeFallbackSession.swap',
      );
    }
  }

  /** Restart the underlying session, optionally on the next available model. @internal */
  async restart(options: { switchModel: boolean }): Promise<void> {
    let target = this.activeIndex;
    if (options.switchModel) {
      target = this.nextAvailableIndex(new Set([this.activeIndex])) ?? this.activeIndex;
    }
    await this.swap(target, this.isAgentSpeaking(), new Set());
  }

  /**
   * Replace the active child with a fresh session on `targetIndex`. If the agent was replying,
   * the reply is interrupted first (committing what the user heard to the agent chat context)
   * and re-issued on the new session afterwards. Models in `failed` and every model tried in this
   * swap are skipped, so a zero cooldown can't bring a failed model straight back.
   */
  private async swap(
    targetIndex: number,
    wasSpeaking: boolean,
    failed: ReadonlySet<number>,
    signal?: AbortSignal,
  ) {
    const unlock = await this.swapLock.lock();
    try {
      if (this.closed || signal?.aborted) return;

      // interrupt through AgentSession so the heard content is committed; best-effort
      const agentSession = this._agentSession;
      if (agentSession) {
        try {
          await agentSession.interrupt({ force: true }).await;
        } catch (error) {
          this.logger.debug({ error }, 'failed to interrupt the agent before swap');
        }
      }

      let failure: Error | undefined;
      this.swapping = true;
      try {
        await this.closeChildBounded(this.active);
        if (signal?.aborted || this.closed) return;

        // snapshot after the close, so a transcript the old child flushed is replayed too
        let chatCtx: ChatContext = this.active.chatCtx;
        if (agentSession) {
          try {
            chatCtx = agentSession.currentAgent.chatCtx;
          } catch (error) {
            this.logger.debug({ error }, 'no current agent, replaying the child chat context');
          }
        }

        // cascade past models that fail to start
        const tried = new Set(failed);
        tried.add(targetIndex);
        failure = await this.bringUp(targetIndex, chatCtx);
        while (failure !== undefined && !signal?.aborted && !this.closed) {
          const next = this.nextAvailableIndex(tried);
          if (next === undefined) break;
          tried.add(next);
          failure = await this.bringUp(next, chatCtx);
        }
      } finally {
        this.swapping = false;
      }

      if (signal?.aborted || this.closed) return;

      if (failure !== undefined) {
        this.emitError({
          type: 'realtime_model_error',
          timestamp: Date.now(),
          label: this.adapter.label(),
          error: failure,
          recoverable: false,
        });
        return;
      }

      const reconnected: RealtimeSessionReconnectedEvent = {};
      this.emit('session_reconnected', reconnected);

      // AMD rejects direct replies; its next turn decides instead
      const current = this._agentSession;
      if (
        wasSpeaking &&
        this.adapter.regenerateOnSwap &&
        current !== undefined &&
        !current._turnHooks?.gatesReplies
      ) {
        try {
          current.generateReply();
        } catch (error) {
          this.logger.warn({ error }, 'failed to regenerate the reply after swap');
        }
      }
    } finally {
      unlock();
    }
  }

  /** Bring up a fresh child on `index`; on failure clean it up, cool it down, and return the error. */
  private async bringUp(index: number, chatCtx: ChatContext): Promise<Error | undefined> {
    try {
      const child = this.adapter.models[index]!.session({
        turnDetectionDisabled: this.turnDetectionDisabled,
        instructions: this.instructions,
        chatCtx,
        tools: this.toolCtx,
      });
      this.active = child;
      this.activeIndex = index;
      this.bind(child);
      await child._updateSession(this.instructions, chatCtx, this.toolCtx);
      if (this.hasToolChoice) child.updateOptions({ toolChoice: this.toolChoice });
      const startupFailure = this.startupFailures.get(child);
      if (startupFailure !== undefined) throw startupFailure;
      this.adapter._activeInstance = this.adapter.models[index]!;
      return undefined;
    } catch (error) {
      this.logger.error(
        { error, model: this.adapter.models[index]!.label() },
        'failed to start realtime model on swap, trying next',
      );
      try {
        await this.closeChild(this.active);
      } catch {
        // already failing over
      }
      this.setAvailable(index, false);
      return error instanceof Error ? error : new Error(String(error));
    }
  }

  /** Hands the batch to the active child, so providers that reset on a batch update (Phonic) do. */
  override async _updateSession(
    instructions?: string,
    chatCtx?: ChatContext,
    tools?: ToolContext,
  ): Promise<void> {
    if (instructions !== undefined) this.instructions = instructions;
    if (tools !== undefined) this.toolCtx = tools;
    // the swap replays the agent chat context itself
    await this.active._updateSession(instructions, this.swapping ? undefined : chatCtx, tools);
  }

  async updateInstructions(instructions: string): Promise<void> {
    this.instructions = instructions;
    await this.active.updateInstructions(instructions);
  }

  async updateChatCtx(chatCtx: ChatContext): Promise<void> {
    // the swap replays the agent chat context itself
    if (this.swapping) return;
    await this.active.updateChatCtx(chatCtx);
  }

  async updateTools(tools: ToolContext): Promise<void> {
    this.toolCtx = tools;
    await this.active.updateTools(tools);
  }

  updateOptions(options: { toolChoice?: ToolChoice | null }): void {
    if ('toolChoice' in options) {
      this.toolChoice = options.toolChoice;
      this.hasToolChoice = true;
    }
    this.active.updateOptions(options);
  }

  pushAudio(frame: AudioFrame): void {
    // dropped during a swap; replaying it would lag the model behind realtime
    if (this.swapping) return;
    this.active.pushAudio(frame);
  }

  generateReply(
    instructions?: string,
    options?: { signal?: AbortSignal; toolChoice?: ToolChoice; tools?: ToolContext },
  ): Promise<GenerationCreatedEvent> {
    return this.active.generateReply(instructions, options);
  }

  commitAudio(): Promise<void> {
    return this.active.commitAudio();
  }

  clearAudio(): Promise<void> {
    return this.active.clearAudio();
  }

  interrupt(): Promise<void> {
    return this.active.interrupt();
  }

  truncate(options: {
    messageId: string;
    audioEndMs: number;
    modalities?: ('text' | 'audio')[];
    audioTranscript?: string;
  }): Promise<void> {
    return this.active.truncate(options);
  }

  override startUserActivity(): void {
    this.active.startUserActivity();
  }

  override async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.adapter._removeSession(this);
    // cancel an in-flight swap first, else its fresh child would leak past close
    if (this._swapTask !== undefined && !this._swapTask.done) {
      try {
        await this._swapTask.cancelAndWait();
      } catch (error) {
        this.logger.debug({ error }, 'realtime fallback swap failed while closing');
      }
    }
    try {
      await this.closeChild(this.active);
      await Promise.all(this.pendingCloses);
    } finally {
      await super.close();
    }
  }
}
