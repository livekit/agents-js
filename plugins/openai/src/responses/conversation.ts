// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { APIStatusError, delay, llm, log } from '@livekit/agents';
import type OpenAI from 'openai';

type InputItem = OpenAI.Responses.ResponseInputItem;

/** Output sent for a function call the server holds but that never produced a result. */
export const INTERRUPTED_TOOL_OUTPUT =
  'The tool call was interrupted before a result was returned.';

/**
 * Sent as the input of a turn that has no new items (e.g. a `generateReply` with only
 * instructions). The turn's actual guidance stays in the request's `instructions`; this only gives
 * the model something to respond to.
 */
export const REPLY_PROMPT: InputItem = {
  role: 'developer',
  content: 'Respond now, following your instructions.',
};

/** Upper bound on server-reported missing tool outputs patched within a single turn. */
export const MAX_TOOL_OUTPUT_RECOVERIES = 3;

/** How long a turn waits for the previous response to finish before it is sent anyway. */
export const MAX_TURN_WAIT_MS = 10_000;

const MISSING_TOOL_OUTPUT_RE = /No tool output found for function call ([A-Za-z0-9_-]+)/;

/** Extracts the call id from OpenAI's "No tool output found for function call ..." error. */
export function parseMissingToolOutputCallId(message: string | undefined): string | undefined {
  return message?.match(MISSING_TOOL_OUTPUT_RE)?.[1];
}

/**
 * OpenAI rejects a request while another one is running on the same conversation. The lock clears
 * once that response finishes, so the error is worth retrying even though it is a 400.
 */
export function conversationLockedError(
  code: string | null | undefined,
  message: string | undefined,
): APIStatusError | undefined {
  if (code !== 'conversation_locked') return undefined;
  return new APIStatusError({
    message: message ?? 'The OpenAI conversation is locked by another request',
    options: { retryable: true },
  });
}

function normalizeText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Client-side mirror of what an OpenAI Conversation already holds.
 *
 * With the Conversations API the server persists every completed response's input and output
 * items and prepends them to the next request. Re-sending them would duplicate history (and
 * tokens) inside the conversation, so each turn only sends items the server does not have:
 *
 * - System/developer messages are sent through the request's `instructions` field instead of
 *   as input items. They apply to every turn but are never written into the conversation, so
 *   instructions that change between turns or sessions do not pile up server-side.
 * - Function calls and assistant text the model produced are already stored, so their local
 *   copies (created by the agent from the streamed output) are skipped.
 * - A function call the server holds without an output (for example, a tool interrupted by the
 *   user) would make OpenAI reject the request, so a placeholder output is sent for it. If the
 *   real result arrives later, it is sent as a new call/output pair.
 *
 * State only advances when a response completes, which is when OpenAI commits the items. Turns
 * therefore run one at a time: OpenAI locks the conversation while a response is generated, and
 * the next turn's input depends on what that response stored.
 */
export class ConversationState {
  readonly conversationId: string;

  /** Local chat item ids that the server conversation already reflects. */
  #syncedItemIds = new Set<string>();
  /** Call ids of function calls stored in the conversation. */
  #serverCallIds = new Set<string>();
  /** Call ids whose function_call_output is stored in the conversation. */
  #resolvedCallIds = new Set<string>();
  /** Resolved call ids whose stored output is only a placeholder. */
  #placeholderCallIds = new Set<string>();
  /** Assistant text the model produced that is not yet matched to a local chat item. */
  #serverAssistantTexts: string[] = [];
  /** Settles once the most recently queued turn is done. */
  #lastTurn: Promise<void> = Promise.resolve();

  constructor(conversationId: string) {
    this.conversationId = conversationId;
  }

  /**
   * Runs `send` once every earlier turn is done, including interrupted ones: their responses keep
   * generating and are stored in full. Does nothing if `signal` aborts before then.
   */
  async runTurn(
    chatCtx: llm.ChatContext,
    signal: AbortSignal,
    send: (turn: ConversationTurn) => Promise<void>,
  ): Promise<void> {
    const previous = this.#lastTurn;
    let finish = () => {};
    this.#lastTurn = new Promise<void>((resolve) => (finish = resolve));

    if ((await waitForTurn(previous, signal)) === 'timeout') {
      log().warn(
        { conversationId: this.conversationId, waitedMs: MAX_TURN_WAIT_MS },
        'previous OpenAI conversation response is still running; sending the next turn anyway',
      );
    }
    if (signal.aborted) {
      // Turns queued behind this one still have to wait for the one before it.
      void previous.then(finish);
      return;
    }

    try {
      await send(this.beginTurn(chatCtx));
    } finally {
      finish();
    }
  }

  beginTurn(chatCtx: llm.ChatContext): ConversationTurn {
    const instructions: string[] = [];
    const items: llm.ChatItem[] = [];
    const seenItemIds: string[] = [];
    const matchedTextIndices = new Set<number>();
    const localCalls = new Map<string, llm.FunctionCall>();

    for (const item of chatCtx.items) {
      if (item.type === 'function_call') localCalls.set(item.callId, item);
    }

    for (const item of chatCtx.items) {
      if (item.type === 'message' && (item.role === 'system' || item.role === 'developer')) {
        const text = item.rawTextContent;
        if (text) instructions.push(text);
        continue;
      }

      // OpenAI rejects an output whose call is in neither the input nor the conversation.
      if (
        item.type === 'function_call_output' &&
        !localCalls.has(item.callId) &&
        !this.#serverCallIds.has(item.callId)
      ) {
        continue;
      }

      seenItemIds.push(item.id);
      if (this.#syncedItemIds.has(item.id)) continue;

      if (item.type === 'function_call' && this.#serverCallIds.has(item.callId)) continue;
      if (item.type === 'function_call_output' && this.#resolvedCallIds.has(item.callId)) {
        if (this.#placeholderCallIds.has(item.callId) && !llm.isRunningToolPlaceholder(item)) {
          items.push(...lateToolResult(item, localCalls.get(item.callId)));
        }
        continue;
      }
      if (item.type === 'message' && item.role === 'assistant') {
        const textIndex = this.#matchServerText(item, matchedTextIndices);
        if (textIndex !== undefined) {
          matchedTextIndices.add(textIndex);
          continue;
        }
      }

      items.push(item);
    }

    return new ConversationTurn(this, {
      instructions: instructions.length > 0 ? instructions.join('\n\n') : undefined,
      items,
      seenItemIds,
      matchedTextIndices,
    });
  }

  unresolvedServerCallIds(): string[] {
    return [...this.#serverCallIds].filter((callId) => !this.#resolvedCallIds.has(callId));
  }

  /** @internal */
  _commit(update: {
    seenItemIds: string[];
    matchedTextIndices: Set<number>;
    callIds: string[];
    resolvedCallIds: string[];
    placeholderCallIds: string[];
    outputText: string;
  }): void {
    for (const id of update.seenItemIds) this.#syncedItemIds.add(id);
    for (const callId of update.callIds) this.#serverCallIds.add(callId);
    for (const callId of update.resolvedCallIds) this.#resolvedCallIds.add(callId);
    for (const callId of update.placeholderCallIds) {
      this.#resolvedCallIds.add(callId);
      this.#placeholderCallIds.add(callId);
    }

    this.#serverAssistantTexts = this.#serverAssistantTexts.filter(
      (_, index) => !update.matchedTextIndices.has(index),
    );
    const outputText = normalizeText(update.outputText);
    if (outputText) this.#serverAssistantTexts.push(outputText);
  }

  /**
   * Finds stored model output that a local assistant message was created from. The local copy
   * can be shorter than the stored one when playback was interrupted and the agent truncated the
   * message to what was actually spoken.
   */
  #matchServerText(item: llm.ChatMessage, exclude: Set<number>): number | undefined {
    const text = normalizeText(item.rawTextContent ?? '');
    if (!text) return undefined;

    const index = this.#serverAssistantTexts.findIndex(
      (serverText, i) => !exclude.has(i) && serverText.startsWith(text),
    );
    return index === -1 ? undefined : index;
  }
}

/** The items one request sends to a conversation, plus what it learned from the response. */
export class ConversationTurn {
  /** System/developer messages, to be sent as the request's `instructions`. */
  readonly instructions: string | undefined;

  #state: ConversationState;
  #items: llm.ChatItem[];
  #seenItemIds: string[];
  #matchedTextIndices: Set<number>;
  #recoveredCallIds: string[] = [];
  /** Calls the last built input answered with a placeholder. */
  #placeholderCallIds: string[] = [];
  #outputCallIds: string[] = [];
  #outputText = '';
  #committed = false;

  constructor(
    state: ConversationState,
    {
      instructions,
      items,
      seenItemIds,
      matchedTextIndices,
    }: {
      instructions: string | undefined;
      items: llm.ChatItem[];
      seenItemIds: string[];
      matchedTextIndices: Set<number>;
    },
  ) {
    this.#state = state;
    this.instructions = instructions;
    this.#items = items;
    this.#seenItemIds = seenItemIds;
    this.#matchedTextIndices = matchedTextIndices;
  }

  get conversationId(): string {
    return this.#state.conversationId;
  }

  /** Adds the conversation and this turn's instructions to the caller's request options. */
  withConversation(options: Record<string, unknown>): Record<string, unknown> {
    const instructions = [options.instructions, this.instructions].filter(Boolean).join('\n\n');
    return {
      ...options,
      conversation: this.conversationId,
      ...(instructions ? { instructions } : {}),
    };
  }

  /**
   * Builds the request input. Unlike `ChatContext.toProviderFormat`, a function call output is
   * kept even when its call is not part of this input, because the call lives server-side.
   */
  async toInput(): Promise<InputItem[]> {
    const outputCallIds = new Set(
      this.#items
        .filter((item): item is llm.FunctionCallOutput => item.type === 'function_call_output')
        .map((item) => item.callId),
    );
    const needsOutput = (callId: string) =>
      !outputCallIds.has(callId) && !this.#recoveredCallIds.includes(callId);

    const input: InputItem[] = [];
    this.#placeholderCallIds = [];
    const pushPlaceholder = (callId: string) => {
      this.#placeholderCallIds.push(callId);
      input.push(interruptedToolOutput(callId));
    };

    // Calls stored by a previous response that never got an output must be answered before
    // anything else, or the server rejects the request.
    for (const callId of this.#state.unresolvedServerCallIds()) {
      if (needsOutput(callId)) pushPlaceholder(callId);
    }
    for (const callId of this.#recoveredCallIds) {
      pushPlaceholder(callId);
    }

    for (const item of this.#items) {
      if (item.type === 'message') {
        const converted = (await new llm.ChatContext([item]).toProviderFormat(
          'openai.responses',
        )) as InputItem[];
        input.push(...converted);
      } else if (item.type === 'function_call') {
        input.push({
          type: 'function_call',
          call_id: item.callId,
          name: item.name,
          arguments: item.args,
        });
        if (needsOutput(item.callId)) pushPlaceholder(item.callId);
      } else if (item.type === 'function_call_output') {
        input.push({ type: 'function_call_output', call_id: item.callId, output: item.output });
      }
      // Other item types (e.g. agent handoffs) are local bookkeeping with no Responses form.
    }

    if (input.length === 0) input.push(REPLY_PROMPT);
    return input;
  }

  /**
   * Answers a call the server reported as missing an output (e.g. one left by a previous agent
   * process). Returns false when the call was already patched or the recovery budget is spent,
   * meaning the request should fail instead of retrying.
   */
  recoverMissingToolOutput(callId: string): boolean {
    if (this.#recoveredCallIds.includes(callId)) return false;
    if (this.#recoveredCallIds.length >= MAX_TOOL_OUTPUT_RECOVERIES) return false;
    this.#recoveredCallIds.push(callId);
    return true;
  }

  /** Clears output recorded by a previous attempt of this turn. */
  resetOutput(): void {
    this.#outputCallIds = [];
    this.#outputText = '';
  }

  recordFunctionCall(callId: string): void {
    this.#outputCallIds.push(callId);
  }

  recordText(delta: string): void {
    this.#outputText += delta;
  }

  /** Marks the turn's input and output as stored by the server. Call on `response.completed`. */
  commit(): void {
    if (this.#committed) return;
    this.#committed = true;

    const sentCallIds = this.#items
      .filter((item): item is llm.FunctionCall => item.type === 'function_call')
      .map((item) => item.callId);
    const outputs = this.#items.filter(
      (item): item is llm.FunctionCallOutput => item.type === 'function_call_output',
    );
    const runningCallIds = outputs.filter(llm.isRunningToolPlaceholder).map((item) => item.callId);

    this.#state._commit({
      seenItemIds: this.#seenItemIds,
      matchedTextIndices: this.#matchedTextIndices,
      callIds: [...sentCallIds, ...this.#outputCallIds],
      resolvedCallIds: outputs.map((item) => item.callId),
      placeholderCallIds: [...this.#placeholderCallIds, ...runningCallIds],
      outputText: this.#outputText,
    });
  }
}

async function waitForTurn(
  turn: Promise<void>,
  signal: AbortSignal,
): Promise<'done' | 'aborted' | 'timeout'> {
  const settled = new AbortController();
  const timer = delay(MAX_TURN_WAIT_MS, { signal: AbortSignal.any([signal, settled.signal]) });
  try {
    return await Promise.race([
      turn.then(() => 'done' as const),
      timer.then(
        () => 'timeout' as const,
        () => 'aborted' as const,
      ),
    ]);
  } finally {
    settled.abort();
  }
}

function interruptedToolOutput(callId: string): InputItem {
  return { type: 'function_call_output', call_id: callId, output: INTERRUPTED_TOOL_OUTPUT };
}

/**
 * Re-keys a tool result that arrived after its call was answered with a placeholder. The server
 * already holds an output for the original call id, so the result goes out under a new one.
 */
function lateToolResult(
  output: llm.FunctionCallOutput,
  call: llm.FunctionCall | undefined,
): [llm.FunctionCall, llm.FunctionCallOutput] {
  const callId = `${output.callId}_late`;
  const name = call?.name || output.name || 'unknown_tool';
  return [
    llm.FunctionCall.create({ callId, name, args: call?.args || '{}' }),
    llm.FunctionCallOutput.create({
      callId,
      name,
      output: output.output,
      isError: output.isError,
    }),
  ];
}
