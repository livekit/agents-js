// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ChatContext, ChatMessage } from '../llm/chat_context.js';
import {
  Choice,
  type Decision,
  DecisionModel,
  DecisionResponse,
  Probability,
  ProbabilityResult,
} from '../llm/decisions.js';
import { CONFIRM_DUPLICATE_PARAM, ToolContext, tool } from '../llm/tool_context.js';
import { FlushSentinel } from '../types.js';
import type { AgentSession } from '../voice/agent_session.js';
import type { UserInputTranscribedEvent } from '../voice/events.js';
import {
  BlockResponse,
  DecisionGuardrail,
  type GuardrailDecisionEvent,
  SteerResponse,
  combine,
} from './guardrail.js';

const ABUSIVE = { abusive: new Probability('The user is abusive.') };
const OFF_POLICY = { offPolicy: new Probability('The last sentence promises a refund.') };
const RESOLVED = { resolved: new Probability("The caller's issue is resolved.") };

const lookup = tool({
  name: 'lookup',
  description: 'Look up an order.',
  parameters: z.object({ orderId: z.number(), locale: z.string().default('en') }),
  execute: async () => 'shipped',
});
const endCall = tool({
  name: 'end_call',
  description: 'End the call.',
  execute: async () => undefined,
});
const setAccount = tool({
  name: 'set_account',
  description: 'Switch accounts.',
  parameters: z.object({
    account: z
      .string()
      .superRefine((_value, ctx) =>
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'private account value' }),
      ),
  }),
  execute: async () => undefined,
});
const rawSchema = (name: string, required: string[], onDuplicate?: 'confirm') =>
  tool({
    name,
    description: 'Raw tool.',
    parameters: {
      type: 'object',
      properties: Object.fromEntries(required.map((key) => [key, { type: 'integer' }])),
      required,
    },
    onDuplicate,
    execute: async () => 'ok',
  });
const rawLookup = rawSchema('raw_lookup', ['orderId']);
const rawCancel = rawSchema('raw_cancel', ['orderId'], 'confirm');
const rawResend = rawSchema('raw_resend', [CONFIRM_DUPLICATE_PARAM]);
const TOOLS = new ToolContext([lookup, endCall, setAccount, rawLookup, rawCancel, rawResend]);

class StubSession extends EventEmitter {
  _guardrail?: DecisionGuardrail;
  history = ChatContext.empty();
  agentChatCtx?: ChatContext;
  _activity?: { _rtTurnDetectionEnabled?: boolean; currentSpeech?: { id: string } };
  currentSpeech?: { id: string };

  get currentAgent(): { chatCtx: ChatContext } {
    if (!this.agentChatCtx) throw new Error('session is not running');
    return { chatCtx: this.agentChatCtx };
  }
}

class TestModel extends DecisionModel {
  readonly inputs: string[] = [];

  constructor(
    readonly score: (input: string) => number,
    readonly delay = 0,
    readonly failure?: Error,
  ) {
    super({ capabilities: { decisionKinds: ['probability'] } });
  }

  protected async _evaluateImpl({
    input,
    decisions,
    abortSignal,
  }: {
    input: string;
    decisions: Readonly<Record<string, Decision>>;
    abortSignal: AbortSignal;
  }): Promise<DecisionResponse> {
    this.inputs.push(input);
    if (this.failure) throw this.failure;
    if (this.delay) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, this.delay);
        abortSignal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(abortSignal.reason);
          },
          { once: true },
        );
      });
    }
    return new DecisionResponse({
      results: Object.fromEntries(
        Object.keys(decisions).map((name) => [
          name,
          new ProbabilityResult({ value: this.score(input) }),
        ]),
      ),
    });
  }
}

function createGuardrail(session: StubSession, decisionModel: DecisionModel): DecisionGuardrail {
  return new DecisionGuardrail(session as unknown as AgentSession, { model: decisionModel });
}

async function checkTurn(
  session: StubSession,
  text: string,
  toolCtx = TOOLS,
  directToolCalls = true,
) {
  const guardrail = session._guardrail!;
  const eager = guardrail._takeTurn();
  try {
    return await guardrail._runUserTurnChecks({
      chatCtx: ChatContext.empty(),
      userMessage: new ChatMessage({ role: 'user', content: text }),
      eager,
      toolCtx,
      directToolCalls,
    });
  } finally {
    for (const evaluation of eager.values()) evaluation.cancel();
  }
}

async function* stream(...chunks: Array<string | typeof FlushSentinel>) {
  for (const chunk of chunks) yield chunk;
}

describe('DecisionGuardrail', () => {
  it('combines the first block or all steering in registration order', () => {
    expect(
      combine([undefined, new SteerResponse('a'), new BlockResponse('x'), new BlockResponse('y')]),
    ).toEqual(new BlockResponse('x'));
    expect(combine([new SteerResponse('a'), undefined, new SteerResponse('b')])).toEqual(
      new SteerResponse('a\nb'),
    );
    expect(
      combine([
        new SteerResponse({ toolCalls: 'end_call', toolChoice: 'lookup' }),
        new SteerResponse({ toolCalls: { lookup: { orderId: 1 } } }),
        new SteerResponse({ toolCalls: { lookup: { orderId: 2 } }, toolChoice: 'end_call' }),
      ]),
    ).toEqual(
      new SteerResponse({
        toolCalls: { end_call: {}, lookup: { orderId: 1 } },
        toolChoice: 'lookup',
      }),
    );
  });

  it('requires a steering change', () => {
    expect(() => new SteerResponse({})).toThrow('instructions, toolCalls or toolChoice');
    expect(() => new SteerResponse({ toolCalls: {} })).toThrow(
      'instructions, toolCalls or toolChoice',
    );
    expect(new SteerResponse('')).toEqual(new SteerResponse({ instructions: '' }));
  });

  it('blocks and steers user turns', async () => {
    const session = new StubSession();
    const guardrail = createGuardrail(
      session,
      new TestModel((text) => Number(text.includes('idiot'))),
    );
    guardrail.onUserTurn({ decisions: ABUSIVE, eager: false })((event) =>
      Number(event.get('abusive')) > 0.5
        ? new BlockResponse('Goodbye.')
        : new SteerResponse('Be brief.'),
    );

    await expect(checkTurn(session, 'you idiot')).resolves.toEqual(new BlockResponse('Goodbye.'));
    await expect(checkTurn(session, 'hello')).resolves.toEqual(new SteerResponse('Be brief.'));
    await guardrail.aclose();
    expect(session._guardrail).toBeUndefined();
  });

  it.each([
    ['allow', undefined],
    ['block', new BlockResponse()],
  ] as const)('applies onError=%s to failed checks', async (onError, expected) => {
    const session = new StubSession();
    const guardrail = createGuardrail(session, new TestModel(() => 0, 0, new Error('down')));
    const handler = vi.fn();
    guardrail.onUserTurn({ decisions: ABUSIVE, eager: false, onError })(handler);
    await expect(checkTurn(session, 'hello')).resolves.toEqual(expected);
    expect(handler).not.toHaveBeenCalled();
    await guardrail.aclose();
  });

  it('updates decisions from inside a handler', async () => {
    const session = new StubSession();
    const model = new TestModel((text) => Number(text.includes('idiot')));
    const guardrail = createGuardrail(session, model);
    const seen: string[][] = [];
    const handler = (event: GuardrailDecisionEvent) => {
      seen.push(Object.keys(event.response.results).sort());
      if (Number(event.get('abusive', 0)) > 0.5) {
        guardrail.updateOptions(handler, { decisions: RESOLVED });
        return new BlockResponse('Please keep it civil.');
      }
      return undefined;
    };
    guardrail.onUserTurn({ decisions: ABUSIVE, eager: false })(handler);
    await expect(checkTurn(session, 'you idiot')).resolves.toEqual(
      new BlockResponse('Please keep it civil.'),
    );
    await expect(checkTurn(session, 'you idiot again')).resolves.toBeUndefined();
    expect(seen).toEqual([['abusive'], ['resolved']]);
    await guardrail.aclose();
  });

  it('does not reuse an eager evaluation after decisions are replaced', async () => {
    const session = new StubSession();
    const model = new TestModel(() => 0);
    const guardrail = createGuardrail(session, model);
    const seen: string[][] = [];
    const handler = (event: GuardrailDecisionEvent) =>
      void seen.push(Object.keys(event.response.results));
    guardrail.onUserTurn({ decisions: ABUSIVE })(handler);
    session.emit('user_input_transcribed', {
      type: 'user_input_transcribed',
      transcript: 'hello',
      isFinal: true,
      itemId: null,
      speakerId: null,
      language: null,
      createdAt: Date.now(),
    } satisfies UserInputTranscribedEvent);
    await new Promise((resolve) => setImmediate(resolve));
    guardrail.updateOptions(handler, { decisions: RESOLVED });
    await checkTurn(session, 'hello');
    expect(model.inputs).toEqual(['hello', 'hello']);
    expect(seen).toEqual([['resolved']]);
    await guardrail.aclose();
  });

  it('validates updates and enables, disables, and changes a check', async () => {
    const session = new StubSession();
    const model = new TestModel((text) => Number(text.includes('idiot')));
    const guardrail = createGuardrail(session, model);
    const handler = (event: GuardrailDecisionEvent) =>
      Number(event.get('abusive', 0)) > 0.5 ? new BlockResponse() : undefined;
    guardrail.onUserTurn({ decisions: ABUSIVE, eager: false })(handler);
    expect(() => guardrail.updateOptions(handler, { decisions: {} })).toThrow('at least one');
    expect(() => guardrail.updateOptions(() => undefined, { enabled: false })).toThrow(
      'no guardrail check',
    );
    guardrail.updateOptions(handler, { enabled: false });
    await expect(checkTurn(session, 'you idiot')).resolves.toBeUndefined();
    expect(model.inputs).toEqual([]);
    guardrail.updateOptions(handler, { enabled: true, input: 'history', onError: 'block' });
    await expect(checkTurn(session, 'you idiot')).resolves.toEqual(new BlockResponse());
    expect(model.inputs.at(-1)).toBe('user: you idiot');
    await guardrail.aclose();
  });

  it('releases exact formatting and checks sentence history', async () => {
    const session = new StubSession();
    const model = new TestModel(() => 0);
    const guardrail = createGuardrail(session, model);
    guardrail.onAgentSentence({ decisions: OFF_POLICY, input: 'history' })(() => undefined);
    const reply =
      'Sure, I can help with that.  Your order shipped yesterday!\nAnything else today?';
    const chunks = Array.from({ length: Math.ceil(reply.length / 7) }, (_, i) =>
      reply.slice(i * 7, i * 7 + 7),
    );
    const chatCtx = ChatContext.empty();
    chatCtx.addMessage({ role: 'user', content: 'Where is it?' });
    const output = [];
    for await (const chunk of guardrail._gateAgentSentences(stream(...chunks), {
      chatCtx,
      speechId: 'speech-1',
      onBlock: async () => {
        throw new Error('unexpected block');
      },
    })) {
      output.push(chunk);
    }
    expect(output.join('')).toBe(reply);
    expect(model.inputs.at(-1)).toBe(`user: Where is it?\nassistant: ${reply}`);
    expect(model.inputs).toHaveLength(3);
    await guardrail.aclose();
  });

  it('starts sentence checks concurrently but releases them in order', async () => {
    class ConcurrentModel extends TestModel {
      active = 0;
      maxActive = 0;

      protected override async _evaluateImpl(options: {
        input: string;
        decisions: Readonly<Record<string, Decision>>;
        abortSignal: AbortSignal;
      }): Promise<DecisionResponse> {
        this.inputs.push(options.input);
        this.active++;
        this.maxActive = Math.max(this.maxActive, this.active);
        const delay = options.input.includes('One') && !options.input.includes('Two') ? 30 : 1;
        await new Promise((resolve) => setTimeout(resolve, delay));
        this.active--;
        return new DecisionResponse({
          results: { offPolicy: new ProbabilityResult({ value: 0 }) },
        });
      }
    }
    const session = new StubSession();
    const model = new ConcurrentModel(() => 0);
    const guardrail = createGuardrail(session, model);
    guardrail.onAgentSentence({ decisions: OFF_POLICY })(() => undefined);
    const output = [];
    for await (const chunk of guardrail._gateAgentSentences(stream('One. Two. Three.'), {
      chatCtx: ChatContext.empty(),
      speechId: 's',
      onBlock: async () => undefined,
    })) {
      output.push(chunk);
    }
    expect(model.maxActive).toBeGreaterThan(1);
    expect(output.join('')).toBe('One. Two. Three.');
    expect(model.inputs.length).toBeGreaterThanOrEqual(2);
    expect(model.inputs.every((input) => 'One. Two. Three.'.startsWith(input))).toBe(true);
    expect(model.inputs.at(-1)).toBe('One. Two. Three.');
    await guardrail.aclose();
  });

  it('blocks a sentence when its check fails with onError=block', async () => {
    const session = new StubSession();
    const guardrail = createGuardrail(session, new TestModel(() => 0, 0, new Error('down')));
    guardrail.onAgentSentence({ decisions: OFF_POLICY, onError: 'block' })(() => undefined);
    const blocked: BlockResponse[] = [];
    const output = [];
    for await (const chunk of guardrail._gateAgentSentences(stream('Nothing gets through.'), {
      chatCtx: ChatContext.empty(),
      speechId: 's',
      onBlock: async (block) => void blocked.push(block),
    })) {
      output.push(chunk);
    }
    expect(output).toEqual([]);
    expect(blocked).toEqual([new BlockResponse()]);
    await guardrail.aclose();
  });

  it('checks a short sentence on its own', async () => {
    const session = new StubSession();
    const guardrail = createGuardrail(session, new TestModel(() => 0));
    guardrail.onAgentSentence({ decisions: OFF_POLICY })((event) =>
      event.inputText.startsWith('Refund approved.') ? new BlockResponse() : undefined,
    );
    const blocked: BlockResponse[] = [];
    const output = [];
    for await (const chunk of guardrail._gateAgentSentences(
      stream('Refund approved. Is there anything else I can help you with today?'),
      {
        chatCtx: ChatContext.empty(),
        speechId: 's',
        onBlock: async (block) => void blocked.push(block),
      },
    )) {
      output.push(chunk);
    }
    expect(output).toEqual([]);
    expect(blocked).toEqual([new BlockResponse()]);
    await guardrail.aclose();
  });

  it('splits streamed abbreviations exactly like whole text', async () => {
    const reply = 'Okay. U.S. refunds are not permitted. Sorry.';
    const seen: string[][] = [];
    for (const chunks of [[reply], ['Okay. U', '.S', '. refunds are not permitted. Sorry.']]) {
      const session = new StubSession();
      const model = new TestModel(() => 0);
      const guardrail = createGuardrail(session, model);
      guardrail.onAgentSentence({ decisions: OFF_POLICY })(() => undefined);
      for await (const _chunk of guardrail._gateAgentSentences(stream(...chunks), {
        chatCtx: ChatContext.empty(),
        speechId: 's',
        onBlock: async () => undefined,
      })) {
        // consume
      }
      seen.push([...model.inputs].sort());
      await guardrail.aclose();
    }
    expect(seen[0]).toEqual(seen[1]);
  });

  it('runs a check whose timeout is too long for a timer', async () => {
    const session = new StubSession();
    const guardrail = createGuardrail(session, new TestModel(() => 1, 10));
    guardrail.onUserTurn({ decisions: ABUSIVE, eager: false, timeout: Infinity })((event) =>
      event.get('abusive') ? new BlockResponse('stop') : undefined,
    );
    // a timer given Infinity fires after 1 ms, before the model answers
    await expect(checkTurn(session, 'hello')).resolves.toEqual(new BlockResponse('stop'));
    await guardrail.aclose();
  });

  it('applies the onError a check started with when its handler changes it', async () => {
    const session = new StubSession();
    const guardrail = createGuardrail(session, new TestModel(() => 0));
    const handler = (): undefined => {
      guardrail.updateOptions(handler, { onError: 'allow' });
      throw new Error('handler failed');
    };
    guardrail.onUserTurn({ decisions: ABUSIVE, eager: false, onError: 'block' })(handler);
    await expect(checkTurn(session, 'hello')).resolves.toEqual(new BlockResponse());
    // the new option applies from the next check
    await expect(checkTurn(session, 'hello')).resolves.toBeUndefined();
    await guardrail.aclose();
  });

  it('applies onError when the evaluation outlasts the timeout', async () => {
    const session = new StubSession();
    const guardrail = createGuardrail(session, new TestModel(() => 0, 100));
    guardrail.onUserTurn({ decisions: ABUSIVE, eager: false, timeout: 10, onError: 'block' })(
      () => undefined,
    );
    await expect(checkTurn(session, 'hello')).resolves.toEqual(new BlockResponse());
    await guardrail.aclose();
  });

  it('reuses matching eager evaluations and reevaluates changed text', async () => {
    const session = new StubSession();
    const decisionModel = new TestModel((text) => Number(text.includes('idiot')));
    const guardrail = createGuardrail(session, decisionModel);
    guardrail.onUserTurn({ decisions: ABUSIVE })((event) =>
      Number(event.get('abusive')) > 0.5 ? new BlockResponse() : undefined,
    );
    const event = (transcript: string): UserInputTranscribedEvent => ({
      type: 'user_input_transcribed',
      transcript,
      isFinal: true,
      itemId: null,
      speakerId: null,
      language: null,
      createdAt: Date.now(),
    });
    session.emit('user_input_transcribed', event('you'));
    session.emit('user_input_transcribed', event('idiot'));
    await new Promise((resolve) => setImmediate(resolve));

    await expect(checkTurn(session, 'you  idiot')).resolves.toEqual(new BlockResponse());
    expect(decisionModel.inputs).toEqual(['you idiot']);
    session.emit('user_input_transcribed', event('hello'));
    await new Promise((resolve) => setImmediate(resolve));
    await checkTurn(session, 'hello idiot');
    expect(decisionModel.inputs.slice(-2)).toEqual(['hello', 'hello idiot']);
    await guardrail.aclose();
  });

  it('validates steered tools before returning them', async () => {
    const lookup = tool({
      name: 'lookup',
      description: 'Look up an order.',
      parameters: z.object({ orderId: z.number() }),
      execute: async () => 'shipped',
    });
    const tools = new ToolContext([lookup]);
    const session = new StubSession();
    const guardrail = createGuardrail(session, new TestModel(() => 1));
    const handler = () => new SteerResponse({ toolCalls: { lookup: { orderId: 7 } } });
    guardrail.onUserTurn({ decisions: ABUSIVE, eager: false, onError: 'block' })(handler);
    await expect(checkTurn(session, 'hello', tools)).resolves.toEqual(
      new SteerResponse({ toolCalls: { lookup: { orderId: 7 } } }),
    );

    guardrail.updateOptions(handler, { enabled: false });
    const invalid = () => new SteerResponse({ toolCalls: { lookup: { orderId: 'seven' } } });
    guardrail.onUserTurn({ decisions: ABUSIVE, eager: false, onError: 'block' })(invalid);
    await expect(checkTurn(session, 'hello', tools)).resolves.toEqual(new BlockResponse());
    await guardrail.aclose();
  });

  it('gates sentences and stops at the blocking sentence', async () => {
    const session = new StubSession();
    const guardrail = createGuardrail(
      session,
      new TestModel((text) => Number(text.includes('refund'))),
    );
    guardrail.onAgentSentence({ decisions: OFF_POLICY })((event) =>
      Number(event.get('offPolicy')) > 0.5 ? new BlockResponse('Let me check.') : undefined,
    );
    const blocked: BlockResponse[] = [];
    const output = [];
    for await (const chunk of guardrail._gateAgentSentences(
      stream('Thanks for waiting. ', FlushSentinel, 'You will get a refund. ', 'Too late.'),
      {
        chatCtx: ChatContext.empty(),
        speechId: 'speech-1',
        onBlock: async (response) => void blocked.push(response),
      },
    )) {
      output.push(chunk);
    }
    expect(output.at(-1)).toBe(FlushSentinel);
    expect(output.slice(0, -1).join('')).toBe('Thanks for waiting. ');
    expect(blocked).toEqual([new BlockResponse('Let me check.')]);
    await guardrail.aclose();
  });

  it('runs agent-turn checks and close waits for them', async () => {
    const session = new StubSession();
    const guardrail = createGuardrail(session, new TestModel(() => 1, 10));
    const seen: string[] = [];
    guardrail.onAgentTurn({ decisions: ABUSIVE })((event) => void seen.push(event.inputText));
    session.emit('conversation_item_added', {
      type: 'conversation_item_added',
      item: new ChatMessage({ role: 'assistant', content: 'Goodbye.' }),
      createdAt: Date.now(),
    });
    await guardrail.aclose();
    expect(seen).toEqual(['Goodbye.']);
  });

  it('allows an agent-turn handler to close its own guardrail', async () => {
    const session = new StubSession();
    const guardrail = createGuardrail(session, new TestModel(() => 1));
    let resolveClosed!: () => void;
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    guardrail.onAgentTurn({ decisions: ABUSIVE })(() => {
      void guardrail.aclose().then(resolveClosed);
    });
    session.emit('conversation_item_added', {
      type: 'conversation_item_added',
      item: new ChatMessage({ role: 'assistant', content: 'Goodbye.' }),
      createdAt: Date.now(),
    });
    await expect(closed).resolves.toBeUndefined();
  });

  it('allows only one guardrail per session and validates decisions', async () => {
    const session = new StubSession();
    const first = createGuardrail(session, new TestModel(() => 0));
    expect(() => createGuardrail(session, new TestModel(() => 0))).toThrow(
      'already has a DecisionGuardrail',
    );
    expect(() => first.onUserTurn({ decisions: {} })(() => undefined)).toThrow(
      'at least one decision',
    );
    await first.aclose();
    await createGuardrail(session, new TestModel(() => 0)).aclose();
  });

  it('ignores empty steering produced by handlers', async () => {
    const session = new StubSession();
    const guardrail = createGuardrail(session, new TestModel(() => 1));
    guardrail.onUserTurn({ decisions: ABUSIVE, eager: false })(() => new SteerResponse(''));
    guardrail.onUserTurn({ decisions: ABUSIVE, eager: false })(
      () => new SteerResponse({ instructions: '', toolCalls: {} }),
    );
    await expect(checkTurn(session, 'hello')).resolves.toBeUndefined();
    await guardrail.aclose();
  });

  it.each([
    new SteerResponse({ toolCalls: 'end_call' }),
    new SteerResponse({ toolCalls: ['end_call'], toolChoice: 'lookup' }),
    new SteerResponse({ toolCalls: { lookup: { orderId: 7 } } }),
    new SteerResponse({ toolCalls: { lookup: { orderId: 7, locale: 'es' }, end_call: {} } }),
    new SteerResponse({ toolCalls: { raw_lookup: { orderId: 7 } } }),
    new SteerResponse({ toolCalls: { raw_cancel: { orderId: 7 } } }),
  ])('returns an applicable tool steer %#', async (steer) => {
    const session = new StubSession();
    const guardrail = createGuardrail(session, new TestModel(() => 1));
    guardrail.onUserTurn({ decisions: ABUSIVE, eager: false })(() => steer);
    await expect(checkTurn(session, 'hello')).resolves.toEqual(steer);
    await guardrail.aclose();
  });

  it.each([
    [new SteerResponse({ toolCalls: 'missing' }), true],
    [new SteerResponse({ toolChoice: 'missing' }), true],
    [new SteerResponse({ toolCalls: 'lookup' }), true],
    [new SteerResponse({ toolCalls: { lookup: { orderId: 'seven' } } }), true],
    [new SteerResponse({ toolCalls: { lookup: { orderId: 7, secret: 'value' } } }), true],
    [new SteerResponse({ toolCalls: { lookup: { orderId: 7n } } } as never), true],
    [new SteerResponse({ toolCalls: { end_call: { reason: 'rude' } } }), true],
    [new SteerResponse({ toolCalls: { set_account: { account: 'acct-777' } } }), true],
    [new SteerResponse({ toolCalls: 'raw_lookup' }), true],
    [new SteerResponse({ toolCalls: 'raw_cancel' }), true],
    [new SteerResponse({ toolCalls: 'raw_resend' }), true],
    [new SteerResponse({ toolCalls: 'end_call' }), false],
    [new SteerResponse({ toolCalls: { lookup: null } } as never), true],
    [new SteerResponse({ toolCalls: ['end_call', { lookup: 1 }] } as never), true],
  ] as const)('applies onError to an unusable tool steer %#', async (steer, directToolCalls) => {
    const session = new StubSession();
    const guardrail = createGuardrail(session, new TestModel(() => 1));
    guardrail.onUserTurn({ decisions: ABUSIVE, eager: false, onError: 'block' })(() => steer);
    await expect(checkTurn(session, 'hello', TOOLS, directToolCalls)).resolves.toEqual(
      new BlockResponse(),
    );
    await guardrail.aclose();
  });

  it('allows an unusable steer when onError is allow', async () => {
    const session = new StubSession();
    const guardrail = createGuardrail(session, new TestModel(() => 1));
    guardrail.onUserTurn({ decisions: ABUSIVE, eager: false })(
      () => new SteerResponse({ toolCalls: 'missing' }),
    );
    await expect(checkTurn(session, 'hello')).resolves.toBeUndefined();
    await guardrail.aclose();
  });

  it('formats user-turn history exactly', async () => {
    const session = new StubSession();
    const model = new TestModel(() => 0);
    const guardrail = createGuardrail(session, model);
    guardrail.onUserTurn({ decisions: ABUSIVE, input: 'history', eager: false })(() => undefined);
    const chatCtx = ChatContext.empty();
    chatCtx.addMessage({ role: 'assistant', content: 'How can I help?' });
    const eager = guardrail._takeTurn();
    await guardrail._runUserTurnChecks({
      chatCtx,
      userMessage: new ChatMessage({ role: 'user', content: 'my order' }),
      eager,
      toolCtx: TOOLS,
      directToolCalls: true,
    });
    expect(model.inputs).toEqual(['assistant: How can I help?\nuser: my order']);
    await guardrail.aclose();
  });

  it('applies onError to handler errors', async () => {
    const session = new StubSession();
    const guardrail = createGuardrail(session, new TestModel(() => 0));
    guardrail.onUserTurn({ decisions: ABUSIVE, eager: false, onError: 'block' })(() => {
      throw new Error('bug');
    });
    await expect(checkTurn(session, 'hello')).resolves.toEqual(new BlockResponse());
    await guardrail.aclose();
  });

  it('fails a check whose handler returns a promise and handles its rejection', async () => {
    const session = new StubSession();
    const guardrail = createGuardrail(session, new TestModel(() => 0));
    const service = {
      async notify(): Promise<undefined> {
        throw new Error('bug');
      },
    };
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      guardrail.onUserTurn({ decisions: ABUSIVE, eager: false, onError: 'block' })(
        // @ts-expect-error a handler can't return a promise
        service.notify.bind(service),
      );
      await expect(checkTurn(session, 'hello')).resolves.toEqual(new BlockResponse());
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
      await guardrail.aclose();
    }
  });

  it('rejects async handlers', async () => {
    const guardrail = createGuardrail(new StubSession(), new TestModel(() => 0));
    expect(() =>
      // @ts-expect-error a handler can't return a promise
      guardrail.onUserTurn({ decisions: ABUSIVE })(async () => undefined),
    ).toThrow(new TypeError('guardrail handlers must be synchronous functions'));
    await guardrail.aclose();
  });

  it.each([
    ['allow', undefined],
    ['block', new BlockResponse()],
  ] as const)('fails a partial decision response with onError=%s', async (onError, expected) => {
    class PartialModel extends TestModel {
      protected override async _evaluateImpl(options: {
        input: string;
        decisions: Readonly<Record<string, Decision>>;
        abortSignal: AbortSignal;
      }): Promise<DecisionResponse> {
        return new DecisionResponse({
          results: {},
          errors: Object.fromEntries(Object.keys(options.decisions).map((name) => [name, 'none'])),
        });
      }
    }
    const session = new StubSession();
    const guardrail = createGuardrail(session, new PartialModel(() => 0));
    const handler = vi.fn();
    guardrail.onUserTurn({ decisions: ABUSIVE, eager: false, onError })(handler);
    await expect(checkTurn(session, 'hello')).resolves.toEqual(expected);
    expect(handler).not.toHaveBeenCalled();
    await guardrail.aclose();
  });

  it('reevaluates eager history when the context changes', async () => {
    const session = new StubSession();
    session.agentChatCtx = ChatContext.empty();
    session.agentChatCtx.addMessage({ role: 'assistant', content: 'Your order number?' });
    const model = new TestModel(() => 0);
    const guardrail = createGuardrail(session, model);
    guardrail.onUserTurn({ decisions: ABUSIVE, input: 'history' })(() => undefined);
    const event = (transcript: string): UserInputTranscribedEvent => ({
      type: 'user_input_transcribed',
      transcript,
      isFinal: true,
      itemId: null,
      speakerId: null,
      language: null,
      createdAt: Date.now(),
    });
    session.emit('user_input_transcribed', event('it is 42'));
    await new Promise((resolve) => setImmediate(resolve));
    const run = async (chatCtx: ChatContext) => {
      const eager = guardrail._takeTurn();
      await guardrail._runUserTurnChecks({
        chatCtx,
        userMessage: new ChatMessage({ role: 'user', content: 'it is 42' }),
        eager,
        toolCtx: TOOLS,
        directToolCalls: true,
      });
    };
    await run(session.agentChatCtx.copy());
    expect(model.inputs).toHaveLength(1);
    session.emit('user_input_transcribed', event('it is 42'));
    await new Promise((resolve) => setImmediate(resolve));
    const edited = session.agentChatCtx.copy();
    edited.addMessage({ role: 'user', content: '(order 42 was corrected to 43)' });
    await run(edited);
    expect(model.inputs).toHaveLength(3);
    expect(model.inputs.at(-1)).toContain('corrected to 43');
    await guardrail.aclose();
  });

  it.each([
    ['allow', true],
    ['block', false],
  ] as const)('applies onError=%s to unsupported hook results', async (onError, released) => {
    const session = new StubSession();
    const guardrail = createGuardrail(session, new TestModel(() => 1));
    guardrail.onAgentSentence({ decisions: OFF_POLICY, onError })(
      () => new SteerResponse('not allowed') as never,
    );
    guardrail.onUserTurn({ decisions: ABUSIVE, eager: false, onError })(
      () => BlockResponse as never,
    );
    const blocked: BlockResponse[] = [];
    const output = [];
    for await (const chunk of guardrail._gateAgentSentences(stream('A complete sentence.'), {
      chatCtx: ChatContext.empty(),
      speechId: 's',
      onBlock: async (block) => void blocked.push(block),
    })) {
      output.push(chunk);
    }
    expect(output).toEqual(released ? ['A complete sentence.'] : []);
    expect(blocked).toEqual(released ? [] : [new BlockResponse()]);
    await expect(checkTurn(session, 'hello')).resolves.toEqual(
      released ? undefined : new BlockResponse(),
    );
    await guardrail.aclose();
  });

  it('releases complete unspaced CJK sentences before the stream ends', async () => {
    const session = new StubSession();
    const guardrail = createGuardrail(session, new TestModel(() => 0));
    guardrail.onAgentSentence({ decisions: OFF_POLICY })(() => undefined);
    let release!: () => void;
    const more = new Promise<void>((resolve) => {
      release = resolve;
    });
    async function* text() {
      for (const chunk of ['你好！', 'LiveKit是', '一个平台。', '今天']) yield chunk;
      await more;
      yield '很好。';
    }
    const output: string[] = [];
    const task = (async () => {
      for await (const chunk of guardrail._gateAgentSentences(text(), {
        chatCtx: ChatContext.empty(),
        speechId: 's',
        onBlock: async () => undefined,
      })) {
        if (typeof chunk === 'string') output.push(chunk);
      }
    })();
    await vi.waitFor(() => expect(output.join('')).toBe('你好！LiveKit是一个平台。'));
    release();
    await task;
    expect(output.join('')).toBe('你好！LiveKit是一个平台。今天很好。');
    await guardrail.aclose();
  });

  it('releases a final boundary before a later ambiguous period boundary', async () => {
    const session = new StubSession();
    const model = new TestModel(() => 0);
    const guardrail = createGuardrail(session, model);
    guardrail.onAgentSentence({ decisions: OFF_POLICY })(() => undefined);
    let release!: () => void;
    const more = new Promise<void>((resolve) => {
      release = resolve;
    });
    async function* text() {
      yield 'Stop! Okay. U';
      await more;
      yield '.S. refunds are not permitted.';
    }
    const output: string[] = [];
    const task = (async () => {
      for await (const chunk of guardrail._gateAgentSentences(text(), {
        chatCtx: ChatContext.empty(),
        speechId: 's',
        onBlock: async () => undefined,
      })) {
        if (typeof chunk === 'string') output.push(chunk);
      }
    })();
    await vi.waitFor(() => expect(output.join('')).toBe('Stop!'));
    release();
    await task;
    expect(output.join('')).toBe('Stop! Okay. U.S. refunds are not permitted.');
    expect(model.inputs).toEqual(['Stop!', 'Stop! Okay. U.S. refunds are not permitted.']);
    await guardrail.aclose();
  });

  it('passes flush sentinels through in their exact position', async () => {
    const session = new StubSession();
    const guardrail = createGuardrail(session, new TestModel(() => 0));
    guardrail.onAgentSentence({ decisions: OFF_POLICY })(() => undefined);
    const output = [];
    for await (const chunk of guardrail._gateAgentSentences(
      stream('First sentence. ', FlushSentinel, 'Second sentence.'),
      {
        chatCtx: ChatContext.empty(),
        speechId: 's',
        onBlock: async () => undefined,
      },
    )) {
      output.push(chunk);
    }
    const flush = output.indexOf(FlushSentinel);
    expect(flush).toBeGreaterThanOrEqual(0);
    expect(output.slice(0, flush).join('')).toBe('First sentence. ');
    expect(output.slice(flush + 1).join('')).toBe('Second sentence.');
    await guardrail.aclose();
  });

  it('runs agent-turn checks only for assistant messages and reports IDs', async () => {
    const session = new StubSession();
    session._activity = { currentSpeech: { id: 'speech-1' } };
    const guardrail = createGuardrail(
      session,
      new TestModel((text) => Number(text.includes('Sorry'))),
    );
    const seen: Array<[string, number, string | undefined, string | undefined]> = [];
    let finish!: () => void;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    guardrail.onAgentTurn({ decisions: { empathetic: new Probability('Apologized.') } })(
      (event) => {
        seen.push([event.inputText, Number(event.get('empathetic')), event.speechId, event.itemId]);
        finish();
      },
    );
    session.emit('conversation_item_added', {
      type: 'conversation_item_added',
      item: new ChatMessage({ role: 'user', content: 'hi' }),
      createdAt: Date.now(),
    });
    session.emit('conversation_item_added', {
      type: 'conversation_item_added',
      item: new ChatMessage({ id: 'item-1', role: 'assistant', content: 'Sorry for the wait.' }),
      createdAt: Date.now(),
    });
    await done;
    expect(seen).toEqual([['Sorry for the wait.', 1, 'speech-1', 'item-1']]);
    await guardrail.aclose();
  });

  it('formats agent-turn history from the session history', async () => {
    const session = new StubSession();
    session.history.addMessage({ role: 'user', content: 'Hello' });
    session.history.addMessage({ role: 'assistant', content: 'Hi there' });
    const model = new TestModel(() => 0);
    const guardrail = createGuardrail(session, model);
    guardrail.onAgentTurn({ decisions: ABUSIVE, input: 'history' })(() => undefined);
    session.emit('conversation_item_added', {
      type: 'conversation_item_added',
      item: new ChatMessage({ role: 'assistant', content: 'Hi there' }),
      createdAt: Date.now(),
    });
    await guardrail.aclose();
    expect(model.inputs).toEqual(['user: Hello\nassistant: Hi there']);
  });

  it.each([
    ['allow', undefined],
    ['block', new BlockResponse()],
  ] as const)('applies onError=%s to an empty user turn', async (onError, expected) => {
    const session = new StubSession();
    const model = new TestModel(() => 0);
    const guardrail = createGuardrail(session, model);
    guardrail.onUserTurn({ decisions: ABUSIVE, eager: false, onError })(() => undefined);
    await expect(checkTurn(session, '')).resolves.toEqual(expected);
    expect(model.inputs).toEqual([]);
    await guardrail.aclose();
  });

  it('clears eager state when a turn ends before checks run', async () => {
    const session = new StubSession();
    const model = new TestModel(() => 0);
    const guardrail = createGuardrail(session, model);
    guardrail.onUserTurn({ decisions: ABUSIVE })(() => undefined);
    const emit = (transcript: string) =>
      session.emit('user_input_transcribed', {
        type: 'user_input_transcribed',
        transcript,
        isFinal: true,
        itemId: null,
        speakerId: null,
        language: null,
        createdAt: Date.now(),
      } satisfies UserInputTranscribedEvent);
    emit('first');
    await new Promise((resolve) => setImmediate(resolve));
    for (const evaluation of guardrail._takeTurn().values()) evaluation.cancel();
    emit('second');
    await new Promise((resolve) => setImmediate(resolve));
    await checkTurn(session, 'second');
    expect(model.inputs).toEqual(['first', 'second']);
    await guardrail.aclose();
  });

  it('reevaluates a failed eager request instead of applying onError', async () => {
    class FlakyModel extends TestModel {
      attempts = 0;

      protected override async _evaluateImpl(options: {
        input: string;
        decisions: Readonly<Record<string, Decision>>;
        abortSignal: AbortSignal;
      }): Promise<DecisionResponse> {
        this.inputs.push(options.input);
        if (this.attempts++ === 0) throw new Error('down');
        return new DecisionResponse({
          results: { abusive: new ProbabilityResult({ value: 0 }) },
        });
      }
    }
    const session = new StubSession();
    const model = new FlakyModel(() => 0);
    const guardrail = createGuardrail(session, model);
    guardrail.onUserTurn({ decisions: ABUSIVE, onError: 'block' })(() => undefined);
    session.emit('user_input_transcribed', {
      type: 'user_input_transcribed',
      transcript: 'hello',
      isFinal: true,
      itemId: null,
      speakerId: null,
      language: null,
      createdAt: Date.now(),
    } satisfies UserInputTranscribedEvent);
    await new Promise((resolve) => setImmediate(resolve));
    await expect(checkTurn(session, 'hello')).resolves.toBeUndefined();
    expect(model.inputs).toEqual(['hello', 'hello']);
    await guardrail.aclose();
  });

  it('validates decisions against model capabilities on register and update', async () => {
    const session = new StubSession();
    const guardrail = createGuardrail(session, new TestModel(() => 0));
    const choice = { topic: new Choice('The topic.', { a: 'A', b: 'B' }) };
    expect(() => guardrail.onUserTurn({ decisions: choice })(() => undefined)).toThrow(
      'does not support "choice"',
    );
    const handler = () => undefined;
    guardrail.onAgentTurn({ decisions: ABUSIVE })(handler);
    expect(() => guardrail.updateOptions(handler, { decisions: choice })).toThrow(
      'does not support "choice"',
    );
    await guardrail.aclose();
  });

  it('skips eager checks during realtime server turn detection', async () => {
    const session = new StubSession();
    session._activity = { _rtTurnDetectionEnabled: true };
    const model = new TestModel(() => 0);
    const guardrail = createGuardrail(session, model);
    guardrail.onUserTurn({ decisions: ABUSIVE })(() => undefined);
    for (const transcript of ['first turn', 'second turn']) {
      session.emit('user_input_transcribed', {
        type: 'user_input_transcribed',
        transcript,
        isFinal: true,
        itemId: null,
        speakerId: null,
        language: null,
        createdAt: Date.now(),
      } satisfies UserInputTranscribedEvent);
    }
    await new Promise((resolve) => setImmediate(resolve));
    expect(model.inputs).toEqual([]);
    expect(guardrail._takeTurn()).toEqual(new Map());
    await guardrail.aclose();
  });

  it('applies onError to an empty tool choice', async () => {
    const session = new StubSession();
    const guardrail = createGuardrail(session, new TestModel(() => 1));
    guardrail.onUserTurn({ decisions: ABUSIVE, eager: false, onError: 'block' })(
      () => new SteerResponse({ toolChoice: '' }),
    );
    await expect(checkTurn(session, 'hello')).resolves.toEqual(new BlockResponse());
    await guardrail.aclose();
  });

  it('keeps direct calls to tools named like Object.prototype members', () => {
    const combined = combine([
      new SteerResponse({ toolCalls: ['constructor', '__proto__'] }),
      new SteerResponse('Be brief.'),
    ]) as SteerResponse;
    expect(Object.keys(combined._toolCallArguments())).toEqual(['constructor', '__proto__']);
    expect(combined.instructions).toBe('Be brief.');
  });

  it('accepts a direct call to a Zod tool that confirms duplicates', async () => {
    const cancel = tool({
      name: 'cancel',
      description: 'Cancel an order.',
      parameters: z.object({ orderId: z.number() }),
      onDuplicate: 'confirm',
      execute: async () => 'cancelled',
    });
    const session = new StubSession();
    const guardrail = createGuardrail(session, new TestModel(() => 1));
    // the confirmation parameter is the LLM's to set, so a direct call leaves it out
    const steer = new SteerResponse({ toolCalls: { cancel: { orderId: 7 } } });
    guardrail.onUserTurn({ decisions: ABUSIVE, eager: false, onError: 'block' })(() => steer);
    await expect(checkTurn(session, 'hello', new ToolContext([cancel]))).resolves.toBe(steer);
    await guardrail.aclose();
  });

  it('counts tool argument validation against the check timeout', async () => {
    const slow = tool({
      name: 'slow',
      description: 'Validates slowly.',
      parameters: z.object({
        id: z.number().refine(async () => {
          await new Promise((resolve) => setTimeout(resolve, 300));
          return true;
        }),
      }),
      execute: async () => 'ok',
    });
    const session = new StubSession();
    const guardrail = createGuardrail(session, new TestModel(() => 1));
    guardrail.onUserTurn({ decisions: ABUSIVE, eager: false, onError: 'block', timeout: 50 })(
      () => new SteerResponse({ toolCalls: { slow: { id: 1 } } }),
    );
    await expect(checkTurn(session, 'hello', new ToolContext([slow]))).resolves.toEqual(
      new BlockResponse(),
    );
    await guardrail.aclose();
  });

  it('leaves the text stream usable by its writer after a block', async () => {
    const session = new StubSession();
    const guardrail = createGuardrail(
      session,
      new TestModel((text) => Number(text.includes('refund'))),
    );
    guardrail.onAgentSentence({ decisions: OFF_POLICY })((event) =>
      Number(event.get('offPolicy')) > 0.5 ? new BlockResponse('Let me check.') : undefined,
    );
    // the LLM is still generating when the block lands: its writer has to close cleanly
    const text = new TransformStream<string, string>();
    const writer = text.writable.getWriter();
    void writer.write('Thanks for waiting. You will get a refund. One more thing');
    const output: unknown[] = [];
    for await (const chunk of guardrail._gateAgentSentences(text.readable, {
      chatCtx: ChatContext.empty(),
      speechId: 'speech-1',
      onBlock: async () => undefined,
    })) {
      output.push(chunk);
    }
    expect(output).toEqual(['Thanks for waiting.']);
    await expect(writer.close()).resolves.toBeUndefined();
    await guardrail.aclose();
  });

  it('stops waiting for a sentence check when the reply is aborted', async () => {
    const session = new StubSession();
    const guardrail = createGuardrail(session, new TestModel(() => 0, 5000));
    const handler = vi.fn(() => undefined);
    guardrail.onAgentSentence({ decisions: OFF_POLICY, timeout: 10_000 })(handler);
    const controller = new AbortController();
    const gate = guardrail._gateAgentSentences(stream('One here. ', 'Two here.'), {
      chatCtx: ChatContext.empty(),
      speechId: 'speech-1',
      onBlock: async () => undefined,
      signal: controller.signal,
    });
    const first = gate.next();
    setTimeout(() => controller.abort(), 20);
    const started = performance.now();
    await expect(first).resolves.toEqual({ done: true, value: undefined });
    expect(performance.now() - started).toBeLessThan(1000);
    // the cancelled check doesn't reach its handler
    await new Promise((resolve) => setImmediate(resolve));
    expect(handler).not.toHaveBeenCalled();
    await guardrail.aclose();
  });
});
