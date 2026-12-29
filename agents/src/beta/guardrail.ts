// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { isDeepStrictEqual, types } from 'node:util';
import { DecisionModel as InferenceDecisionModel } from '../inference/decision_model.js';
import { type ChatContext, ChatMessage } from '../llm/chat_context.js';
import {
  type Decision,
  type DecisionModel,
  type DecisionResponse,
  type DecisionResult,
  formatTranscript,
  validateDecisions,
} from '../llm/decisions.js';
import {
  CONFIRM_DUPLICATE_PARAM,
  type FunctionTool,
  type JSONObject,
  type ToolChoice,
  type ToolContext,
} from '../llm/tool_context.js';
import { isZodSchema, parseZodSchema, zodSchemaToJsonSchema } from '../llm/zod-utils.js';
import { log } from '../log.js';
import { SentenceTokenizer } from '../tokenize/blingfire.js';
import { type FlushSentinel, isFlushSentinel } from '../types.js';
import type { AgentSession } from '../voice/agent_session.js';
import {
  AgentSessionEventTypes,
  type ConversationItemAddedEvent,
  type UserInputTranscribedEvent,
} from '../voice/events.js';

/** The point in a turn where a check runs. */
export type GuardrailHook = 'user_turn' | 'agent_sentence' | 'agent_turn';
/** What a check sends to the decision model: the turn alone, or the conversation up to it. */
export type GuardrailInput = 'turn' | 'history';
/** What happens to the reply when a check fails or times out. */
export type GuardrailOnError = 'allow' | 'block';

/** Do not let the reply, or the rest of it, be spoken. */
export class BlockResponse {
  /** Optional replacement spoken in place of the blocked reply. */
  readonly say?: string;

  constructor(options?: string | { say?: string }) {
    this.say = typeof options === 'string' ? options : options?.say;
  }
}

/** Tools to run before the LLM replies: one name, a list of names, or each name's arguments. */
export type DirectToolCalls =
  | string
  | readonly string[]
  | Readonly<Record<string, Readonly<JSONObject>>>;

/** What a `SteerResponse` changes. Set at least one field. */
export interface SteerOptions {
  /** Extra instructions for the LLM. Empty instructions add nothing. */
  instructions?: string;
  /**
   * Tools to run before the LLM replies, without asking the LLM. They run concurrently, are
   * recorded like the LLM's own tool calls, and count as one step towards `maxToolSteps`.
   * The LLM then replies as it does after its own calls: it answers a tool that returns a
   * result, and says nothing when no tool returns one, such as a tool that returns
   * `undefined` or only hands off to another agent. `instructions` don't change that, so
   * without a `toolChoice` a tool has to return something, such as a short confirmation, for
   * the LLM to reply: instructions that go unused are logged as a warning. Not supported
   * with a realtime model.
   */
  toolCalls?: DirectToolCalls;
  /**
   * Name of the one tool the LLM has to call in its first step. The LLM writes the
   * arguments. It gets that step after `toolCalls` whatever they return, unless one of
   * them hands off.
   */
  toolChoice?: string;
}

/**
 * Let the reply go ahead, changed for this turn only.
 *
 * With all three fields, the tools in `toolCalls` run first, then the LLM replies with
 * `instructions` and has to call `toolChoice`. A steered turn never uses a reply that was
 * generated before the end of the turn, so its reply starts later than an unsteered one.
 *
 * A response with nothing in it, such as `new SteerResponse('')`, is ignored with a
 * warning. A tool the active agent doesn't have, or arguments the tool rejects, fail the
 * check: the handler's `onError` decides whether the reply goes ahead unsteered. The
 * arguments of a tool defined with a JSON schema, not a Zod schema, are only checked for the
 * parameters its schema requires.
 *
 * @throws Error if no field is set.
 */
export class SteerResponse {
  /** Extra instructions for the LLM. */
  readonly instructions?: string;
  /** Tools to run before the LLM replies. */
  readonly toolCalls?: DirectToolCalls;
  /** Name of the one tool the LLM has to call in its first step. */
  readonly toolChoice?: string;

  constructor(options: string | SteerOptions) {
    const normalized = typeof options === 'string' ? { instructions: options } : options;
    if (
      normalized.instructions === undefined &&
      !hasDirectToolCalls(normalized.toolCalls) &&
      normalized.toolChoice === undefined
    ) {
      throw new Error('SteerResponse needs instructions, toolCalls or toolChoice');
    }
    this.instructions = normalized.instructions;
    this.toolCalls = normalized.toolCalls;
    this.toolChoice = normalized.toolChoice;
  }

  /** The named tool choice accepted by an LLM request. @internal */
  get _llmToolChoice(): ToolChoice | undefined {
    if (this.toolChoice === undefined) return undefined;
    return { type: 'function', function: { name: this.toolChoice } };
  }

  /** Direct tool calls normalized in insertion order. @internal */
  _toolCallArguments(): Record<string, JSONObject> {
    if (this.toolCalls === undefined) return {};
    if (typeof this.toolCalls === 'string') return { [this.toolCalls]: {} };
    if (Array.isArray(this.toolCalls)) {
      // fromEntries defines own properties, so a name like `__proto__` stays a tool name
      return Object.fromEntries(
        this.toolCalls.map((name) => {
          if (typeof name !== 'string') throw new TypeError('tool call names must be strings');
          return [name, {}];
        }),
      );
    }
    if (this.toolCalls === null || typeof this.toolCalls !== 'object') {
      throw new TypeError('tool calls must be an object');
    }
    return Object.fromEntries(
      Object.entries(this.toolCalls).map(([name, args]) => {
        if (args === null || typeof args !== 'object' || Array.isArray(args)) {
          throw new TypeError('tool call arguments must be objects');
        }
        return [name, { ...args }];
      }),
    );
  }
}

/** What a check's handler receives: the decision model's results for one input. */
export class GuardrailDecisionEvent {
  /** Identifies the event as a guardrail decision. */
  readonly type = 'guardrail_decision' as const;
  /** The hook of the check that ran. */
  readonly hook: GuardrailHook;
  /** The decision model's response: one result for each decision. */
  readonly response: DecisionResponse;
  /** The text that was checked. It is conversation content: don't log it unredacted. */
  readonly inputText: string;
  /** The reply being checked, for `agent_sentence` and `agent_turn` checks. */
  readonly speechId?: string;
  /** The chat item being checked, for `agent_turn` checks. */
  readonly itemId?: string;

  constructor(options: {
    hook: GuardrailHook;
    response: DecisionResponse;
    inputText: string;
    speechId?: string;
    itemId?: string;
  }) {
    this.hook = options.hook;
    this.response = options.response;
    this.inputText = options.inputText;
    this.speechId = options.speechId;
    this.itemId = options.itemId;
  }

  /** The result for `name`, or `undefined` if that decision has no result. */
  get(name: string): DecisionResult['value'] | undefined;
  /** The result for `name`, or `defaultValue` if that decision has no result. */
  get<T>(name: string, defaultValue: T): DecisionResult['value'] | T;
  get<T>(name: string, defaultValue?: T): DecisionResult['value'] | T | undefined {
    return this.response.results[name]?.value ?? defaultValue;
  }
}

type Verdict = BlockResponse | SteerResponse | undefined;
/** Handles an `onUserTurn` check. It can block the reply, steer it, or let it go ahead. */
export type UserTurnHandler = (
  event: GuardrailDecisionEvent,
) => BlockResponse | SteerResponse | undefined;
/** Handles an `onAgentSentence` check. It can block the reply at the checked sentence. */
export type AgentSentenceHandler = (event: GuardrailDecisionEvent) => BlockResponse | undefined;
/** Handles an `onAgentTurn` check. It can only observe, and it can't return a promise. */
export type AgentTurnHandler = (event: GuardrailDecisionEvent) => undefined;

/** Registered check identity carried by eager state. @internal */
export interface GuardrailCheck {
  hook: GuardrailHook;
  handler: (event: GuardrailDecisionEvent) => unknown;
  decisions: Readonly<Record<string, Decision>>;
  input: GuardrailInput;
  timeout: number;
  onError: GuardrailOnError;
  eager: boolean;
  enabled: boolean;
}

/** An eager decision request transferred from turn collection to reply generation. @internal */
export interface GuardrailEvaluation {
  input: string;
  decisions: Readonly<Record<string, Decision>>;
  promise: Promise<DecisionResponse>;
  controller: AbortController;
  cancel(): void;
  response?: DecisionResponse;
  error?: unknown;
}

/** Options for `DecisionGuardrail.onUserTurn`. */
export interface UserTurnCheckOptions {
  /** Evaluated together in one request. */
  decisions: Readonly<Record<string, Decision>>;
  /** `'turn'` (default) sends the user's turn; `'history'` also sends the conversation before it. */
  input?: GuardrailInput;
  /** Longest the check may delay the reply, in milliseconds. Defaults to the guardrail's. */
  timeout?: number;
  /**
   * `'block'` treats a failed or timed-out check as a `BlockResponse`; `'allow'`
   * (default) lets the reply go ahead. A `SteerResponse` the reply can't apply fails
   * the check too.
   */
  onError?: GuardrailOnError;
  /**
   * Re-evaluate on every final transcript, so the result is usually ready by the end of
   * the turn. Defaults to `true`.
   */
  eager?: boolean;
}

/** Options for `DecisionGuardrail.onAgentSentence`. */
export interface AgentSentenceCheckOptions {
  /** Evaluated together in one request per sentence. */
  decisions: Readonly<Record<string, Decision>>;
  /** `'turn'` (default) sends the reply so far; `'history'` also sends the conversation before it. */
  input?: GuardrailInput;
  /** Longest one sentence may wait, in milliseconds. Defaults to the guardrail's. */
  timeout?: number;
  /**
   * `'block'` treats a failed or timed-out check as a `BlockResponse`; `'allow'`
   * (default) lets the sentence through.
   */
  onError?: GuardrailOnError;
}

/** Options for `DecisionGuardrail.onAgentTurn`. */
export interface AgentTurnCheckOptions {
  /** Evaluated together in one request per message. */
  decisions: Readonly<Record<string, Decision>>;
  /** `'turn'` (default) sends the message; `'history'` sends the conversation ending with it. */
  input?: GuardrailInput;
  /** Longest the evaluation may take, in milliseconds. Defaults to the guardrail's. */
  timeout?: number;
}

/** Options `DecisionGuardrail.updateOptions` can change. Options left out keep their value. */
export interface GuardrailCheckUpdate {
  /** The new decisions, evaluated together in one request. */
  decisions?: Readonly<Record<string, Decision>>;
  /** The new input: the turn alone, or the conversation up to it. */
  input?: GuardrailInput;
  /** The new timeout, in milliseconds. */
  timeout?: number;
  /** `agent_turn` checks don't use it. */
  onError?: GuardrailOnError;
  /** `false` stops running the check until it is enabled again. */
  enabled?: boolean;
}

/**
 * Runs decision-model checks on a session and lets them block or steer replies.
 *
 * A session has at most one guardrail. Register all its checks on it:
 *
 * - `DecisionGuardrail.onUserTurn` runs before the agent replies to a user turn.
 * - `DecisionGuardrail.onAgentSentence` runs on each sentence of the reply before it
 *   is spoken.
 * - `DecisionGuardrail.onAgentTurn` runs on each complete agent message. It can't
 *   change anything.
 *
 * Handlers are synchronous functions: the reply waits for a handler to return, so keep its
 * work short. For async work before a reply, use `Agent.onUserTurnCompleted`.
 *
 * @example
 * ```ts
 * const guardrail = new beta.DecisionGuardrail(session, { model: 'openai/gpt-6-luna-decisions' });
 *
 * guardrail.onUserTurn({
 *   decisions: { abusive: new llm.Probability('The user is abusive or threatening.') },
 * })((event) => {
 *   if (Number(event.get('abusive', 0)) > 0.8) {
 *     return new beta.BlockResponse("I'm going to end the call here.");
 *   }
 *   return undefined;
 * });
 * ```
 */
export class DecisionGuardrail {
  readonly #session: AgentSession;
  readonly #ownsModel: boolean;
  readonly #model: DecisionModel;
  readonly #timeout: number;
  readonly #checks: GuardrailCheck[] = [];
  readonly #tasks = new Set<Promise<unknown>>();
  #closed = false;
  #turnText = '';
  #eager = new Map<GuardrailCheck, GuardrailEvaluation>();
  #warnedRealtimeTurnDetection = false;
  #warnedEmptyTurn = false;

  /**
   * @param session - The session to check.
   * @param options - `model` is the decision model, or an inference model string. `timeout`
   * is the default time a check may hold up the reply, in milliseconds (default `1000`).
   * @throws Error if the session already has a guardrail.
   */
  constructor(session: AgentSession, options: { model: string | DecisionModel; timeout?: number }) {
    this.#session = session;
    if (this.#session._guardrail !== undefined) {
      throw new Error('this session already has a DecisionGuardrail, register the checks on it');
    }
    this.#ownsModel = typeof options.model === 'string';
    this.#model =
      typeof options.model === 'string'
        ? new InferenceDecisionModel({ model: options.model })
        : options.model;
    this.#timeout = options.timeout ?? 1000;
    this.#session.on(AgentSessionEventTypes.UserInputTranscribed, this.#onUserInputTranscribed);
    this.#session.on(AgentSessionEventTypes.ConversationItemAdded, this.#onConversationItemAdded);
    this.#session._guardrail = this;
  }

  /** The decision model that evaluates the checks. */
  get model(): DecisionModel {
    return this.#model;
  }

  /**
   * Check each user turn before the agent replies. The handler can return a
   * `BlockResponse` (no reply for this turn) or a `SteerResponse`.
   *
   * Spoken turns and typed ones are checked: `generateReply({ userInput })` and
   * `run({ userInput })` count as a user turn. With a realtime model that detects turns
   * itself, these checks don't run.
   *
   * @returns A function that registers the handler and returns it.
   */
  onUserTurn(options: UserTurnCheckOptions) {
    return <Handler extends UserTurnHandler>(handler: Handler): Handler => {
      this.#addCheck(
        'user_turn',
        handler,
        options,
        options.onError ?? 'allow',
        options.eager ?? true,
      );
      return handler;
    };
  }

  /**
   * Check each sentence of the agent's reply before it is spoken. The handler can return a
   * `BlockResponse` to stop the reply at that sentence.
   *
   * The input is the reply so far, ending with the sentence being checked. Write the
   * decisions about its last sentence.
   *
   * A realtime model's replies are not checked.
   *
   * @returns A function that registers the handler and returns it.
   */
  onAgentSentence(options: AgentSentenceCheckOptions) {
    return <Handler extends AgentSentenceHandler>(handler: Handler): Handler => {
      this.#addCheck('agent_sentence', handler, options, options.onError ?? 'allow', false);
      return handler;
    };
  }

  /**
   * Check each complete agent message, after it was spoken. The handler can only observe.
   *
   * @returns A function that registers the handler and returns it.
   */
  onAgentTurn(options: AgentTurnCheckOptions) {
    return <Handler extends AgentTurnHandler>(handler: Handler): Handler => {
      this.#addCheck('agent_turn', handler, options, 'allow', false);
      return handler;
    };
  }

  /**
   * Change a registered check. It can be called from any handler, including the check's
   * own. A request already sent keeps its `decisions` and `input`; the new ones apply from
   * the next evaluation.
   *
   * @param handler - The function the check was registered with.
   * @throws Error if no check is registered with `handler`.
   */
  updateOptions(handler: (...args: never[]) => unknown, options: GuardrailCheckUpdate): void {
    if (options.decisions !== undefined) this.#validate(options.decisions);
    const checks = this.#checks.filter((check) => check.handler === handler);
    if (checks.length === 0) throw new Error('no guardrail check is registered with this handler');
    for (const check of checks) {
      if (options.decisions !== undefined) check.decisions = { ...options.decisions };
      if (options.input !== undefined) check.input = options.input;
      if (options.timeout !== undefined) check.timeout = options.timeout;
      if (options.onError !== undefined) check.onError = options.onError;
      if (options.enabled !== undefined) check.enabled = options.enabled;
      if (
        options.decisions !== undefined ||
        options.input !== undefined ||
        options.enabled !== undefined
      ) {
        this.#eager.get(check)?.cancel();
        this.#eager.delete(check);
      }
    }
  }

  /** Detach from the session. Waits for the `agent_turn` checks still running. */
  async aclose(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#session.off(AgentSessionEventTypes.UserInputTranscribed, this.#onUserInputTranscribed);
    this.#session.off(AgentSessionEventTypes.ConversationItemAdded, this.#onConversationItemAdded);
    if (this.#session._guardrail === this) this.#session._guardrail = undefined;
    for (const evaluation of this._takeTurn().values()) evaluation.cancel();
    await Promise.allSettled([...this.#tasks]);
    if (this.#ownsModel) await this.#model.aclose();
  }

  /** End the current user turn and transfer ownership of eager evaluations. @internal */
  _takeTurn(): Map<GuardrailCheck, GuardrailEvaluation> {
    const eager = this.#eager;
    this.#eager = new Map();
    this.#turnText = '';
    return eager;
  }

  /** Whether this guardrail has an enabled check for a hook. @internal */
  _hasChecks(hook: GuardrailHook): boolean {
    return this.#checksFor(hook).length > 0;
  }

  /** Run and combine all enabled user-turn checks. @internal */
  async _runUserTurnChecks(options: {
    chatCtx: ChatContext;
    userMessage: ChatMessage;
    eager: Map<GuardrailCheck, GuardrailEvaluation>;
    toolCtx: ToolContext;
    directToolCalls: boolean;
  }): Promise<BlockResponse | SteerResponse | undefined> {
    const checks = this.#checksFor('user_turn');
    if (checks.length === 0) return undefined;
    const transcript = options.userMessage.textContent ?? '';
    if (!transcript.trim()) {
      if (!this.#warnedEmptyTurn) {
        this.#warnedEmptyTurn = true;
        log().warn(
          { hint: "a realtime model's turns need an STT in the session to be checked" },
          'onUserTurn guardrail checks got a turn without text; applying onError',
        );
      }
      return combine(checks.map((check) => this.#failedVerdict(check)));
    }

    const pending = checks.map(async (check) => {
      const evaluateInput = this.#userTurnInput(check, transcript, options.chatCtx);
      const input =
        typeof evaluateInput === 'string' ? evaluateInput : formatTranscript(evaluateInput);
      let evaluation = options.eager.get(check);
      options.eager.delete(check);
      if (
        evaluation &&
        (evaluation.decisions !== check.decisions ||
          evaluation.error !== undefined ||
          Object.keys(evaluation.response?.errors ?? {}).length > 0 ||
          normalizeWhitespace(evaluation.input) !== normalizeWhitespace(input))
      ) {
        evaluation.cancel();
        evaluation = undefined;
      }
      return this.#runCheck(check, evaluateInput, transcript, {
        evaluation,
        validateSteer: (steer) => validateSteer(steer, options.toolCtx, options.directToolCalls),
      });
    });
    return combine(await Promise.all(pending));
  }

  /** Release checked reply text one sentence at a time. @internal */
  async *_gateAgentSentences(
    text: AsyncIterable<string | FlushSentinel>,
    options: {
      chatCtx: ChatContext;
      speechId: string;
      onBlock: (response: BlockResponse) => Promise<void>;
      /** Aborts when the reply is interrupted, so a pending check doesn't hold it up. */
      signal?: AbortSignal;
    },
  ): AsyncGenerator<string | FlushSentinel> {
    const tokenizer = new SentenceTokenizer({ minSentenceLength: 1, retainFormat: true });
    let reply = '';
    type SentenceItem =
      | FlushSentinel
      | {
          sentence: string;
          check?: Promise<BlockResponse | undefined>;
          evaluations?: GuardrailEvaluation[];
        };
    const queue: SentenceItem[] = [];
    let wake: (() => void) | undefined;
    let splitDone = false;
    const enqueue = (item: SentenceItem): void => {
      queue.push(item);
      wake?.();
      wake = undefined;
    };
    const submit = (sentence: string): void => {
      reply += sentence;
      if (!sentence.trim()) {
        enqueue({ sentence });
        return;
      }
      const replySoFar = reply;
      const evaluations: GuardrailEvaluation[] = [];
      const task = Promise.all(
        this.#checksFor('agent_sentence').map((check) => {
          let evaluateInput: string | ChatContext = replySoFar;
          if (check.input === 'history') {
            evaluateInput = options.chatCtx.copy();
            evaluateInput.addMessage({ role: 'assistant', content: replySoFar });
          }
          const evaluation = this.#startEvaluation(evaluateInput, check.decisions);
          evaluations.push(evaluation);
          return this.#runCheck(check, evaluateInput, replySoFar, {
            evaluation,
            speechId: options.speechId,
          });
        }),
      ).then((verdicts) => {
        const verdict = combine(verdicts);
        return verdict instanceof BlockResponse ? verdict : undefined;
      });
      enqueue({ sentence, check: task, evaluations });
    };
    const submitAll = (pending: string): void => {
      const split = tokenizer.tokenize(pending);
      for (const sentence of split.join('') === pending ? split : [pending]) submit(sentence);
    };
    const reader = text instanceof ReadableStream ? text.getReader() : undefined;
    let released = false;
    const iterator = reader
      ? {
          next: () => reader.read(),
          return: async () => {
            // Release, don't cancel: cancelling errors the writable side, and the LLM task
            // then reports a failed generation. A read still pending rejects, see below.
            released = true;
            reader.releaseLock();
            return { done: true as const, value: undefined };
          },
        }
      : text[Symbol.asyncIterator]();
    const splitTask = (async () => {
      let pending = '';
      try {
        while (true) {
          const next = await iterator.next();
          if (next.done) break;
          const chunk = next.value;
          if (isFlushSentinel(chunk)) {
            if (pending) submitAll(pending);
            pending = '';
            enqueue(chunk);
            continue;
          }
          pending += chunk;
          const sentences = tokenizer.tokenize(pending);
          if (sentences.length > 1 && sentences.join('') === pending) {
            let held = 1;
            const prior = sentences.at(-2)!;
            if (
              prior.trimEnd().endsWith('.') &&
              sentences.at(-1)!.trim().split(/\s+/).length <= 1
            ) {
              held = 2;
            }
            for (const sentence of sentences.slice(0, -held)) submit(sentence);
            pending = sentences.slice(-held).join('');
          }
        }
        if (pending) submitAll(pending);
      } catch (error) {
        // releasing the reader rejects the read that was pending
        if (!released) throw error;
      } finally {
        splitDone = true;
        wake?.();
        wake = undefined;
      }
    })();
    const signal = options.signal;
    const aborted = new Promise<typeof ABORTED>((resolve) => {
      if (signal?.aborted) resolve(ABORTED);
      else signal?.addEventListener('abort', () => resolve(ABORTED), { once: true });
    });
    try {
      while (!splitDone || queue.length > 0) {
        if (signal?.aborted) return;
        if (queue.length === 0) {
          await Promise.race([
            new Promise<void>((resolve) => {
              wake = resolve;
            }),
            aborted,
          ]);
          continue;
        }
        const item = queue[0]!;
        if (isFlushSentinel(item)) {
          queue.shift();
          yield item;
          continue;
        }
        const block = await Promise.race([item.check, aborted]);
        // The interrupted reply leaves this sentence in the queue: its check is cancelled below.
        if (block === ABORTED) return;
        queue.shift();
        if (block) {
          await options.onBlock(block);
          return;
        }
        yield item.sentence;
      }
    } finally {
      for (const item of queue) {
        if (!isFlushSentinel(item)) {
          for (const evaluation of item.evaluations ?? []) evaluation.cancel();
          void item.check?.catch(() => undefined);
        }
      }
      if (reader || splitDone) {
        await iterator.return?.();
        await splitTask;
      } else {
        // A generic AsyncIterable may not make a pending next() cancellable. Production text
        // comes from a ReadableStream; don't hold shutdown open for a custom iterator.
        void iterator.return?.();
        void splitTask.catch(() => undefined);
      }
    }
  }

  #addCheck(
    hook: GuardrailHook,
    handler: (event: GuardrailDecisionEvent) => unknown,
    options: {
      decisions: Readonly<Record<string, Decision>>;
      input?: GuardrailInput;
      timeout?: number;
    },
    onError: GuardrailOnError,
    eager: boolean,
  ): void {
    if (types.isAsyncFunction(handler)) {
      throw new TypeError('guardrail handlers must be synchronous functions');
    }
    this.#validate(options.decisions);
    this.#checks.push({
      hook,
      handler,
      decisions: { ...options.decisions },
      input: options.input ?? 'turn',
      timeout: options.timeout ?? this.#timeout,
      onError,
      eager,
      enabled: true,
    });
  }

  #validate(decisions: Readonly<Record<string, Decision>>): void {
    if (Object.keys(decisions).length === 0) {
      throw new Error('a guardrail check needs at least one decision');
    }
    validateDecisions(decisions, this.#model.capabilities);
  }

  #checksFor(hook: GuardrailHook): GuardrailCheck[] {
    return this.#checks.filter((check) => check.enabled && check.hook === hook);
  }

  #userTurnInput(check: GuardrailCheck, text: string, history: ChatContext): string | ChatContext {
    if (check.input === 'turn') return text;
    const context = history.copy();
    context.addMessage({ role: 'user', content: text });
    return context;
  }

  #startEvaluation(
    input: string | ChatContext,
    decisions: Readonly<Record<string, Decision>>,
  ): GuardrailEvaluation {
    const controller = new AbortController();
    const evaluation: GuardrailEvaluation = {
      input: typeof input === 'string' ? input : formatTranscript(input),
      decisions,
      controller,
      cancel: () => controller.abort(new Error('guardrail evaluation cancelled')),
      promise: undefined as unknown as Promise<DecisionResponse>,
    };
    evaluation.promise = Promise.resolve()
      .then(() => this.#model.evaluate({ input, decisions, abortSignal: controller.signal }))
      .then((response) => {
        evaluation.response = response;
        return response;
      })
      .catch((error: unknown) => {
        evaluation.error = error;
        throw error;
      });
    void evaluation.promise.catch(() => undefined);
    return evaluation;
  }

  #failedVerdict(check: GuardrailCheck): Verdict {
    return check.onError === 'block' ? new BlockResponse() : undefined;
  }

  async #runCheck(
    check: GuardrailCheck,
    evaluateInput: string | ChatContext,
    inputText: string,
    options: {
      speechId?: string;
      itemId?: string;
      evaluation?: GuardrailEvaluation;
      validateSteer?: (steer: SteerResponse) => void | Promise<void>;
    } = {},
  ): Promise<Verdict> {
    // Read now: a handler can change the check's options while this check waits.
    const failed = this.#failedVerdict(check);
    const logFields = {
      hook: check.hook,
      handler: check.handler.name || undefined,
      onError: check.onError,
    };
    const evaluation = options.evaluation ?? this.#startEvaluation(evaluateInput, check.decisions);
    const deadline = performance.now() + check.timeout;
    let response: DecisionResponse;
    let timedOut = false;
    try {
      response = await withTimeout(evaluation.promise, check.timeout, () => {
        timedOut = true;
        evaluation.cancel();
      });
    } catch (error) {
      // An evaluation its owner cancelled (a block, an interruption, a newer transcript) did
      // not fail: nobody is waiting for this verdict.
      if (timedOut || !evaluation.controller.signal.aborted) {
        log().warn({ error, ...logFields }, 'guardrail check failed; applying onError');
      }
      return failed;
    }
    if (Object.keys(response.errors).length > 0) {
      log().warn(
        { ...logFields, failedDecisions: Object.keys(response.errors).sort() },
        'guardrail check failed; applying onError',
      );
      return failed;
    }

    const event = new GuardrailDecisionEvent({
      hook: check.hook,
      response,
      inputText,
      speechId: options.speechId,
      itemId: options.itemId,
    });
    let verdict: unknown;
    try {
      verdict = check.handler(event);
    } catch (error) {
      log().warn({ error, ...logFields }, 'guardrail handler failed; applying onError');
      return failed;
    }
    if (types.isPromise(verdict)) {
      // Registration only catches a native async function, not a bound one or a function that
      // returns a promise. Nothing awaits this promise, so its rejection is handled here. The
      // warning below already reports the failed check.
      verdict.catch((error) =>
        log().debug({ error, ...logFields }, 'guardrail handler promise rejected'),
      );
      log().warn(
        logFields,
        'guardrail handler returned a promise, but handlers must be synchronous; applying onError',
      );
      return failed;
    }
    if (verdict === undefined || verdict === null) return undefined;
    if (verdict instanceof BlockResponse && check.hook !== 'agent_turn') return verdict;
    if (verdict instanceof SteerResponse && check.hook === 'user_turn') {
      if (
        !verdict.instructions &&
        !hasDirectToolCalls(verdict.toolCalls) &&
        verdict.toolChoice === undefined
      ) {
        log().warn(
          logFields,
          'guardrail handler returned a SteerResponse with nothing in it; ignoring it',
        );
        return undefined;
      }
      try {
        // A tool's schema can validate asynchronously: the check's timeout covers that too.
        await withTimeout(
          Promise.resolve(options.validateSteer?.(verdict)),
          Math.max(0, deadline - performance.now()),
        );
      } catch (error) {
        log().error(
          { error, ...logFields },
          "guardrail handler returned a SteerResponse the reply can't apply; applying onError",
        );
        return failed;
      }
      return verdict;
    }
    // Only the type is logged: a response can carry text that quotes the conversation.
    log().warn(
      {
        ...logFields,
        resultType: typeof verdict === 'object' ? verdict.constructor?.name : typeof verdict,
      },
      "guardrail handler returned a result its hook doesn't support; applying onError",
    );
    return failed;
  }

  #onUserInputTranscribed = (event: UserInputTranscribedEvent): void => {
    if (this.#closed || !event.isFinal || !event.transcript) return;
    const checks = this.#checksFor('user_turn').filter((check) => check.eager);
    if (checks.length === 0) return;
    if (this.#session._activity?._rtTurnDetectionEnabled) {
      if (!this.#warnedRealtimeTurnDetection) {
        this.#warnedRealtimeTurnDetection = true;
        log().warn("onUserTurn guardrail checks don't run with server-side turn detection");
      }
      return;
    }
    this.#turnText = `${this.#turnText} ${event.transcript}`.trim();
    for (const check of checks) {
      this.#eager.get(check)?.cancel();
      let input: string | ChatContext = this.#turnText;
      if (check.input === 'history') {
        let history: ChatContext;
        try {
          history = this.#session.currentAgent.chatCtx;
        } catch {
          history = this.#session.history;
        }
        input = history.copy();
        input.addMessage({ role: 'user', content: this.#turnText });
      }
      this.#eager.set(check, this.#startEvaluation(input, check.decisions));
    }
  };

  #onConversationItemAdded = (event: ConversationItemAddedEvent): void => {
    if (
      this.#closed ||
      !(event.item instanceof ChatMessage) ||
      event.item.role !== 'assistant' ||
      !event.item.textContent
    ) {
      return;
    }
    const text = event.item.textContent;
    const speechId = this.#session._activity?.currentSpeech?.id;
    for (const check of this.#checksFor('agent_turn')) {
      const input = check.input === 'history' ? this.#session.history.copy() : text;
      const task: Promise<unknown> = this.#runCheck(check, input, text, {
        speechId,
        itemId: event.item.id,
      }).finally(() => this.#tasks.delete(task));
      this.#tasks.add(task);
    }
  };
}

/** Combine concurrently-produced verdicts in registration order. @internal */
export function combine(verdicts: readonly Verdict[]): Verdict {
  const block = verdicts.find((verdict) => verdict instanceof BlockResponse);
  if (block) return block;
  const steers = verdicts.filter(
    (verdict): verdict is SteerResponse => verdict instanceof SteerResponse,
  );
  if (steers.length <= 1) return steers[0];
  // A Map, not an object: a tool can be named like an Object.prototype member.
  const toolCalls = new Map<string, JSONObject>();
  let toolChoice: string | undefined;
  for (const steer of steers) {
    for (const [name, args] of Object.entries(steer._toolCallArguments())) {
      if (!toolCalls.has(name)) {
        toolCalls.set(name, args);
      } else if (!isDeepStrictEqual(toolCalls.get(name), args)) {
        log().warn(
          { tool: name },
          'guardrail handlers called the same tool with different arguments; keeping the first',
        );
      }
    }
    if (toolChoice === undefined) {
      toolChoice = steer.toolChoice;
    } else if (steer.toolChoice !== undefined && steer.toolChoice !== toolChoice) {
      log().warn(
        { toolChoice, ignoredToolChoice: steer.toolChoice },
        'guardrail handlers set different tool choices; keeping the first',
      );
    }
  }
  return new SteerResponse({
    instructions:
      steers
        .map((steer) => steer.instructions)
        .filter(Boolean)
        .join('\n') || undefined,
    toolCalls: toolCalls.size > 0 ? Object.fromEntries(toolCalls) : undefined,
    toolChoice,
  });
}

function hasDirectToolCalls(toolCalls: DirectToolCalls | undefined): boolean {
  if (toolCalls === undefined) return false;
  if (typeof toolCalls === 'string') return toolCalls.length > 0;
  return Object.keys(toolCalls).length > 0;
}

async function validateSteer(
  steer: SteerResponse,
  toolCtx: ToolContext,
  directToolCalls: boolean,
): Promise<void> {
  let calls: Record<string, JSONObject>;
  try {
    calls = steer._toolCallArguments();
  } catch {
    throw new Error(
      'toolCalls has to be a tool name, a list of names, or a mapping of each name to its arguments',
    );
  }
  if (Object.keys(calls).length > 0 && !directToolCalls) {
    throw new Error('toolCalls is not supported with a realtime model');
  }
  for (const name of [
    ...Object.keys(calls),
    ...(steer.toolChoice !== undefined ? [steer.toolChoice] : []),
  ]) {
    if (!toolCtx.getFunctionTool(name)) {
      throw new Error(
        `the active agent has no function tool \`${name}\`, available tools: ${Object.keys(toolCtx.functionTools).join(', ')}`,
      );
    }
  }
  for (const [name, args] of Object.entries(calls)) {
    let cloned: JSONObject;
    try {
      const json = JSON.stringify(args);
      if (json === undefined) throw new TypeError();
      cloned = JSON.parse(json) as JSONObject;
      if (!isDeepStrictEqual(args, cloned)) throw new TypeError();
    } catch {
      throw new Error(`the arguments for tool \`${name}\` are not JSON`);
    }
    await validateToolArguments(toolCtx.getFunctionTool(name)!, cloned);
  }
}

async function validateToolArguments(tool: FunctionTool, args: JSONObject): Promise<void> {
  if (tool.onDuplicate === 'confirm' && !Object.hasOwn(args, CONFIRM_DUPLICATE_PARAM)) {
    // This mode adds a required parameter that only the LLM answers. A direct call is sent
    // with it unset, see performDirectToolCalls.
    args = { ...args, [CONFIRM_DUPLICATE_PARAM]: null };
  }
  if (isZodSchema(tool.parameters)) {
    const properties = zodSchemaToJsonSchema(tool.parameters).properties ?? {};
    const unknown = Object.keys(args)
      .filter((name) => !Object.hasOwn(properties, name))
      .sort();
    if (unknown.length > 0) {
      throw new Error(
        `invalid arguments for tool \`${tool.name}\`: unknown parameters ${unknown.join(', ')}`,
      );
    }
    const result = await parseZodSchema(tool.parameters, args);
    if (!result.success) {
      const issues = (result.error as { issues?: Array<{ path?: PropertyKey[] }> }).issues ?? [];
      const names = issues
        .map((issue) => String(issue.path?.[0] ?? 'arguments'))
        .filter((name, index, all) => all.indexOf(name) === index)
        .sort();
      throw new Error(`invalid arguments for tool \`${tool.name}\`: ${names.join(', ')}`);
    }
    return;
  }
  const schema = tool.parameters as Record<string, unknown>;
  const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
  const missing = required.filter((name) => !Object.hasOwn(args, name)).sort();
  if (missing.length > 0) {
    throw new Error(
      `invalid arguments for tool \`${tool.name}\`: missing parameters ${missing.join(', ')}`,
    );
  }
}

const ABORTED = Symbol('aborted');

function normalizeWhitespace(text: string): string {
  return text.trim().split(/\s+/).join(' ');
}

function withTimeout<T>(
  promise: PromiseLike<T>,
  timeout: number,
  onTimeout?: () => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    // setTimeout fires after 1 ms for a delay that doesn't fit in 32 bits, such as Infinity
    const timer = setTimeout(
      () => {
        onTimeout?.();
        reject(new Error('guardrail check timed out'));
      },
      Math.min(timeout, 2 ** 31 - 1),
    );
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
