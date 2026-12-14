// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { AudioFrame } from '@livekit/rtc-node';
import { ReadableStream } from 'node:stream/web';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ChatContext, type FunctionCall } from '../llm/chat_context.js';
import {
  type Decision,
  DecisionModel,
  DecisionResponse,
  Probability,
  ProbabilityResult,
} from '../llm/decisions.js';
import { type LLMStream } from '../llm/llm.js';
import {
  type GenerationCreatedEvent,
  type RealtimeCapabilities,
  RealtimeModel,
  RealtimeSession,
} from '../llm/realtime.js';
import { type ToolChoice, ToolContext, ToolFlag, handoff, tool } from '../llm/tool_context.js';
import { initializeLogger } from '../log.js';
import { Agent } from '../voice/agent.js';
import { AgentSession } from '../voice/agent_session.js';
import type { EndOfTurnInfo } from '../voice/audio_recognition.js';
import { AgentSessionEventTypes, createUserInputTranscribedEvent } from '../voice/events.js';
import type { SpeechHandle } from '../voice/speech_handle.js';
import { FakeLLM } from '../voice/testing/fake_llm.js';
import { UPDATE_TEMPLATE } from '../voice/tool_executor.js';
import type { TurnHooks } from '../voice/turn_hooks.js';
import { BlockResponse, DecisionGuardrail, SteerResponse } from './guardrail.js';

initializeLogger({ pretty: false, level: 'silent' });

const FLAG = { flag: new Probability('Flag this.') };
const sessions: AgentSession[] = [];

afterEach(async () => {
  await Promise.allSettled(sessions.splice(0).map((session) => session.close()));
});

class KeywordModel extends DecisionModel {
  readonly inputs: string[] = [];
  readonly signals: AbortSignal[] = [];

  constructor(
    private readonly keyword: string,
    private readonly delay = 0,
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
    this.signals.push(abortSignal);
    if (this.delay) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, this.delay);
        abortSignal.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(abortSignal.reason);
        });
      });
    }
    const value = Number(input.toLowerCase().includes(this.keyword));
    return new DecisionResponse({
      results: Object.fromEntries(
        Object.keys(decisions).map((name) => [name, new ProbabilityResult({ value })]),
      ),
    });
  }
}

class RecordingLLM extends FakeLLM {
  readonly calls: Array<{
    lastType?: string;
    systemMessages: string[];
    toolChoice?: ToolChoice;
    text: string;
  }> = [];

  override chat(options: Parameters<FakeLLM['chat']>[0]): LLMStream {
    const last = options.chatCtx.items.at(-1);
    this.calls.push({
      lastType: last?.type === 'message' ? last.role : last?.type,
      systemMessages: options.chatCtx.items.flatMap((item) =>
        item.type === 'message' && item.role === 'system' ? [item.textContent ?? ''] : [],
      ),
      toolChoice: options.toolChoice,
      text:
        last?.type === 'message'
          ? last.textContent ?? ''
          : last?.type === 'function_call_output'
            ? last.output
            : '',
    });
    return super.chat(options);
  }
}

function messageSummary(session: AgentSession): Array<[string, string]> {
  return session.history.items.flatMap((item): Array<[string, string]> => {
    if (item.type === 'message') return [[item.role, item.textContent ?? '']];
    if (item.type === 'function_call') return [['call', `${item.name}(${item.args})`]];
    if (item.type === 'function_call_output') return [['output', item.output]];
    if (item.type === 'agent_handoff' && item.oldAgentId !== undefined) {
      return [['handoff', item.newAgentId]];
    }
    return [];
  });
}

function assistantMessages(session: AgentSession): string[] {
  return session.history.items.flatMap((item) =>
    item.type === 'message' && item.role === 'assistant' ? [item.textContent ?? ''] : [],
  );
}

async function startSession(
  llm: FakeLLM | RealtimeModel,
  agent: Agent = new Agent({ instructions: 'You are a helpful assistant.' }),
  options: ConstructorParameters<typeof AgentSession>[0] = {},
): Promise<AgentSession> {
  const session = new AgentSession({
    ...options,
    llm,
    vad: null,
    turnHandling: { turnDetection: 'manual', ...options.turnHandling },
  });
  sessions.push(session);
  await session.start({ agent });
  return session;
}

function guard(session: AgentSession, keyword: string, delay = 0): DecisionGuardrail {
  return new DecisionGuardrail(session, { model: new KeywordModel(keyword, delay) });
}

function endOfTurn(transcript: string): EndOfTurnInfo {
  return {
    newTranscript: transcript,
    transcriptConfidence: 1,
    transcriptionDelay: 0,
    endOfUtteranceDelay: 0,
    startedSpeakingAt: undefined,
    stoppedSpeakingAt: undefined,
    backchannelOverAgent: false,
  };
}

async function runSpoken(session: AgentSession, transcript: string): Promise<void> {
  await session._activity!.onEndOfTurn(endOfTurn(transcript));
  await session._activity!._userTurnCompletedTask!.result;
  await vi.waitFor(() => {
    const activity = session._activity;
    expect(activity?._queuedSpeeches.every((speech) => speech.done()) ?? true).toBe(true);
    expect(activity?.currentSpeech?.done() ?? true).toBe(true);
  });
}

interface OrderHarness {
  agent: Agent;
  runs: Array<[string, unknown]>;
}

function orderAgent(options: { ignoredEndCall?: boolean } = {}): OrderHarness {
  const runs: Array<[string, unknown]> = [];
  const billing = new Agent({ id: 'billing_agent', instructions: 'You handle billing.' });
  const tools = {
    lookup_order: tool({
      description: 'Look up an order.',
      parameters: z.object({ orderId: z.number().default(0) }),
      execute: async ({ orderId }) => {
        runs.push(['lookup_order', orderId]);
        return 'shipped';
      },
    }),
    start_refund: tool({
      description: 'Refund an order.',
      parameters: z.object({ amount: z.number() }),
      execute: async ({ amount }) => {
        runs.push(['start_refund', amount]);
        return 'refunded';
      },
    }),
    log_complaint: tool({
      description: 'Record a complaint.',
      execute: async () => void runs.push(['log_complaint', undefined]),
    }),
    track_order: tool({
      description: 'Track an order.',
      execute: async (_args, { ctx }) => {
        await ctx.update('Tracking it down.');
        runs.push(['track_order', undefined]);
        return 'shipped';
      },
    }),
    to_billing: tool({
      description: 'Hand off to billing.',
      execute: async () => {
        runs.push(['to_billing', undefined]);
        return handoff({ agent: billing });
      },
    }),
    end_call: tool({
      description: 'End the call.',
      flags: options.ignoredEndCall ? ToolFlag.IGNORE_ON_ENTER : undefined,
      execute: async () => void runs.push(['end_call', undefined]),
    }),
  };
  return { agent: new Agent({ instructions: 'You handle orders.', tools }), runs };
}

function installSteer(
  session: AgentSession,
  steer: SteerResponse,
  onError: 'allow' | 'block' = 'allow',
): void {
  guard(session, 'order').onUserTurn({ decisions: FLAG, onError })((event) =>
    event.get('flag') ? steer : undefined,
  );
}

function emptyStream<T>(): ReadableStream<T> {
  return new ReadableStream({ start: (controller) => controller.close() });
}

class LocalRealtimeSession extends RealtimeSession {
  private context = ChatContext.empty();
  private toolContext = ToolContext.empty();
  readonly replies: Array<{ instructions?: string; toolChoice?: ToolChoice }> = [];

  get chatCtx(): ChatContext {
    return this.context;
  }
  get tools(): ToolContext {
    return this.toolContext;
  }
  async updateInstructions(_instructions: string): Promise<void> {}
  async updateChatCtx(chatCtx: ChatContext): Promise<void> {
    this.context = chatCtx.copy();
  }
  async updateTools(tools: ToolContext): Promise<void> {
    this.toolContext = tools.copy();
  }
  updateOptions(_options: { toolChoice?: ToolChoice | null }): void {}
  pushAudio(_frame: AudioFrame): void {}
  async generateReply(
    instructions?: string,
    options: { toolChoice?: ToolChoice } = {},
  ): Promise<GenerationCreatedEvent> {
    this.replies.push({ instructions, toolChoice: options.toolChoice });
    return {
      messageStream: emptyStream(),
      functionStream: emptyStream<FunctionCall>(),
      userInitiated: true,
    };
  }
  async commitAudio(): Promise<void> {}
  async clearAudio(): Promise<void> {}
  async interrupt(): Promise<void> {}
  async truncate(): Promise<void> {}
}

class LocalRealtimeModel extends RealtimeModel {
  readonly activeSession = new LocalRealtimeSession(this);

  constructor() {
    const capabilities: RealtimeCapabilities = {
      messageTruncation: false,
      turnDetection: false,
      userTranscription: false,
      autoToolReplyGeneration: false,
      audioOutput: false,
      manualFunctionCalls: false,
      midSessionChatCtxUpdate: true,
      midSessionInstructionsUpdate: true,
      midSessionToolsUpdate: true,
      perResponseToolChoice: true,
    };
    super(capabilities);
  }
  get model(): string {
    return 'local-realtime';
  }
  session(): RealtimeSession {
    return this.activeSession;
  }
  async close(): Promise<void> {}
}

describe('DecisionGuardrail AgentSession integration', () => {
  it('blocks spoken and typed turns and says the replacement without generating a reply', async () => {
    for (const spoken of [true, false]) {
      const llm = new RecordingLLM([{ input: 'you idiot', content: 'Never generated.' }]);
      const session = await startSession(llm);
      guard(session, 'idiot').onUserTurn({ decisions: FLAG })((event) =>
        event.get('flag') ? new BlockResponse('Please keep it civil.') : undefined,
      );

      if (spoken) await runSpoken(session, 'you idiot');
      else await session.run({ userInput: 'you idiot' }).wait();

      expect(assistantMessages(session)).toEqual(['Please keep it civil.']);
      expect(llm.calls).toEqual([]);
      await session.close();
    }
  });

  it('checks an empty typed turn only when the session has user-turn checks', async () => {
    const llm = new RecordingLLM([]);
    const session = await startSession(llm);
    await session.generateReply({ userInput: '' }).waitForPlayout();
    expect(llm.calls).toHaveLength(1);
    expect(messageSummary(session).filter(([role]) => role === 'user')).toEqual([]);

    guard(session, 'never').onUserTurn({ decisions: FLAG, onError: 'block' })(() => undefined);
    await session.generateReply({ userInput: '' }).waitForPlayout();
    expect(llm.calls).toHaveLength(1);
    await session.close();
  });

  it('steers spoken and typed replies with one-turn instructions', async () => {
    for (const spoken of [true, false]) {
      const llm = new RecordingLLM([{ input: 'my order is broken', content: 'Unsteered.' }]);
      const session = await startSession(llm);
      installSteer(session, new SteerResponse('Stay calm.'));

      if (spoken) await runSpoken(session, 'my order is broken');
      else await session.run({ userInput: 'my order is broken' }).wait();

      expect(llm.calls).toHaveLength(1);
      expect(llm.calls[0]?.systemMessages).toContain('Stay calm.');
      await session.close();
    }
  });

  it('keeps allowed sentences, speaks the replacement, and includes both in run results', async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const session = await startSession(
        new FakeLLM([
          {
            input: 'can I get my money back',
            content: 'Thanks for asking. You will get a full refund today. Too late.',
          },
        ]),
      );
      guard(session, 'refund').onAgentSentence({ decisions: FLAG })((event) =>
        event.get('flag') ? new BlockResponse('Let me check with a colleague.') : undefined,
      );
      const result = await session.run({ userInput: 'can I get my money back' }).wait();
      const said = result.events.flatMap((event) =>
        event.type === 'message' && event.item.role === 'assistant'
          ? [(event.item.textContent ?? '').trim()]
          : [],
      );
      expect(said).toEqual(['Thanks for asking.', 'Let me check with a colleague.']);
      await session.close();
    }
  });

  it('says the replacement when a sentence is blocked while the LLM is still streaming', async () => {
    const session = await startSession(
      new FakeLLM([
        {
          input: 'can I get my money back',
          content: 'Thanks for asking. You will get a full refund today. Too late.',
          duration: 300,
        },
      ]),
    );
    guard(session, 'refund').onAgentSentence({ decisions: FLAG })((event) =>
      event.get('flag') ? new BlockResponse('Let me check with a colleague.') : undefined,
    );
    await session.run({ userInput: 'can I get my money back' }).wait();
    expect(assistantMessages(session)).toEqual([
      'Thanks for asking.',
      'Let me check with a colleague.',
    ]);
  });

  it('runs a direct call to a Zod tool that confirms duplicates', async () => {
    const runs: unknown[] = [];
    const cancel = tool({
      description: 'Cancel an order.',
      parameters: z.object({ orderId: z.number() }),
      onDuplicate: 'confirm',
      execute: async ({ orderId }) => {
        runs.push(orderId);
        return 'cancelled';
      },
    });
    const llm = new RecordingLLM([{ input: '"cancelled"', content: 'It is cancelled.' }]);
    const session = await startSession(
      llm,
      new Agent({ instructions: 'You handle orders.', tools: { cancel } }),
    );
    installSteer(session, new SteerResponse({ toolCalls: { cancel: { orderId: 7 } } }), 'block');
    await session.run({ userInput: 'cancel my order' }).wait();
    expect(runs).toEqual([7]);
    expect(assistantMessages(session)).toEqual(['It is cancelled.']);
  });

  it('runs agent-turn checks after each committed assistant reply', async () => {
    const session = await startSession(
      new FakeLLM([{ input: 'hello', content: 'Sorry for the wait, how can I help?' }]),
    );
    const seen: string[] = [];
    guard(session, 'sorry').onAgentTurn({ decisions: FLAG })(
      (event) => void seen.push(event.inputText),
    );
    await session.run({ userInput: 'hello' }).wait();
    await vi.waitFor(() => expect(seen).toEqual(['Sorry for the wait, how can I help?']));
  });

  it('clearUserTurn cancels and clears eager transcript state', async () => {
    const session = await startSession(new FakeLLM());
    const model = new KeywordModel('idiot', 100);
    const rail = new DecisionGuardrail(session, { model });
    rail.onUserTurn({ decisions: FLAG })(() => undefined);
    const emit = (transcript: string) =>
      session.emit(
        AgentSessionEventTypes.UserInputTranscribed,
        createUserInputTranscribedEvent({ transcript, isFinal: true }),
      );
    emit('discard this');
    await vi.waitFor(() => expect(model.inputs).toEqual(['discard this']));
    session.clearUserTurn();
    expect(model.signals[0]?.aborted).toBe(true);
    emit('new turn');
    await vi.waitFor(() => expect(model.inputs).toEqual(['discard this', 'new turn']));
  });

  it('keeps a blocked realtime typed turn local and sends steering to a realtime reply', async () => {
    const blockedModel = new LocalRealtimeModel();
    const blocked = await startSession(blockedModel);
    guard(blocked, 'idiot').onUserTurn({ decisions: FLAG })(() => new BlockResponse());
    await blocked.generateReply({ userInput: 'you idiot' }).waitForPlayout();
    expect(blockedModel.activeSession.replies).toEqual([]);
    expect(blockedModel.activeSession.chatCtx.items).toEqual([]);
    expect(messageSummary(blocked)).toEqual([['user', 'you idiot']]);
    await blocked.close();

    const steeredModel = new LocalRealtimeModel();
    const { agent } = orderAgent();
    const steered = await startSession(steeredModel, agent);
    installSteer(
      steered,
      new SteerResponse({ instructions: 'Be brief.', toolChoice: 'lookup_order' }),
    );
    await steered.generateReply({ userInput: 'where is my order' }).waitForPlayout();
    expect(steeredModel.activeSession.replies).toEqual([
      {
        instructions: 'Be brief.',
        toolChoice: { type: 'function', function: { name: 'lookup_order' } },
      },
    ]);
  });

  it('runs direct tool calls in declaration order before the LLM reply', async () => {
    const llm = new RecordingLLM([{ input: '"shipped"', content: 'It shipped.' }]);
    const harness = orderAgent();
    const session = await startSession(llm, harness.agent);
    installSteer(
      session,
      new SteerResponse({
        toolCalls: { log_complaint: {}, lookup_order: { orderId: 7 } },
      }),
    );
    await session.run({ userInput: 'where is my order' }).wait();

    expect(harness.runs).toEqual([
      ['log_complaint', undefined],
      ['lookup_order', 7],
    ]);
    expect(messageSummary(session).slice(0, 5)).toEqual([
      ['user', 'where is my order'],
      ['call', 'log_complaint({})'],
      ['call', 'lookup_order({"orderId":7})'],
      ['output', ''],
      ['output', '"shipped"'],
    ]);
    expect(assistantMessages(session)).toEqual(['It shipped.']);
    expect(llm.calls).toHaveLength(1);
  });

  it('applies a forced tool choice only to the first LLM step after direct calls', async () => {
    const llm = new RecordingLLM([
      {
        input: '"shipped"',
        toolCalls: [{ name: 'start_refund', args: { amount: 5 } }],
      },
      { input: '"refunded"', content: 'You will get 5 dollars back.' },
    ]);
    const harness = orderAgent();
    const session = await startSession(llm, harness.agent);
    installSteer(
      session,
      new SteerResponse({ toolCalls: 'lookup_order', toolChoice: 'start_refund' }),
    );
    await session.run({ userInput: 'refund my order' }).wait();

    expect(harness.runs).toEqual([
      ['lookup_order', 0],
      ['start_refund', 5],
    ]);
    expect(llm.calls.map((call) => call.toolChoice)).toEqual([
      { type: 'function', function: { name: 'start_refund' } },
      'auto',
    ]);
    expect(assistantMessages(session)).toEqual(['You will get 5 dollars back.']);
  });

  it('makes no LLM request after a direct call with no result', async () => {
    const llm = new RecordingLLM([{ input: 'this order is a mess', content: 'Unsteered.' }]);
    const harness = orderAgent();
    const session = await startSession(llm, harness.agent);
    installSteer(session, new SteerResponse({ toolCalls: 'log_complaint' }));
    await session.run({ userInput: 'this order is a mess' }).wait();

    expect(harness.runs).toEqual([['log_complaint', undefined]]);
    expect(llm.calls).toEqual([]);
    expect(assistantMessages(session)).toEqual([]);
  });

  it('counts direct calls as a tool step and disables tools after max steps', async () => {
    const llm = new RecordingLLM([
      { input: '"shipped"', toolCalls: [{ name: 'start_refund', args: { amount: 5 } }] },
      { input: '"refunded"', content: 'Done.' },
    ]);
    const harness = orderAgent();
    const session = await startSession(llm, harness.agent, { maxToolSteps: 1 });
    installSteer(session, new SteerResponse({ toolCalls: 'lookup_order' }));
    await session.run({ userInput: 'refund my order' }).wait();
    expect(harness.runs).toEqual([
      ['lookup_order', 0],
      ['start_refund', 5],
    ]);
    expect(llm.calls.map((call) => call.toolChoice)).toEqual(['auto', 'none']);
  });

  it('lets a forced choice outrank a direct tool progress report', async () => {
    const report = JSON.stringify(
      UPDATE_TEMPLATE.replace('{functionName}', 'track_order').replace(
        '{message}',
        'Tracking it down.',
      ),
    );
    const llm = new RecordingLLM([
      {
        input: report,
        toolCalls: [{ name: 'start_refund', args: { amount: 5 } }],
      },
      { input: '"refunded"', content: 'Done.' },
    ]);
    const harness = orderAgent();
    const session = await startSession(llm, harness.agent);
    installSteer(
      session,
      new SteerResponse({ toolCalls: 'track_order', toolChoice: 'start_refund' }),
    );
    await session.run({ userInput: 'refund my order' }).wait();
    await vi.waitFor(() => expect(llm.calls.length).toBeGreaterThan(0));
    expect(llm.calls.map((call) => call.toolChoice)).toContainEqual({
      type: 'function',
      function: { name: 'start_refund' },
    });
    expect(harness.runs).toContainEqual(['start_refund', 5]);
  });

  it('hands off from a direct call without an LLM reply', async () => {
    const llm = new RecordingLLM();
    const harness = orderAgent();
    const session = await startSession(llm, harness.agent);
    installSteer(session, new SteerResponse({ toolCalls: 'to_billing' }));
    await session.run({ userInput: 'I was charged twice for my order' }).wait();
    expect(harness.runs).toEqual([['to_billing', undefined]]);
    expect(llm.calls).toEqual([]);
    expect(session.currentAgent.id).toBe('billing_agent');
    expect(messageSummary(session).at(-1)).toEqual(['handoff', 'billing_agent']);
  });

  it.each([
    ['missing direct call', new SteerResponse({ toolCalls: ['lookup_order', 'missing'] })],
    ['missing forced choice', new SteerResponse({ toolChoice: 'missing' })],
  ])('follows onError for a %s', async (_label, steer) => {
    for (const onError of ['allow', 'block'] as const) {
      const llm = new RecordingLLM([{ input: 'where is my order', content: 'Unsteered.' }]);
      const harness = orderAgent();
      const session = await startSession(llm, harness.agent);
      installSteer(session, steer, onError);
      await session.run({ userInput: 'where is my order' }).wait();
      expect(harness.runs).toEqual([]);
      expect(assistantMessages(session)).toEqual(onError === 'allow' ? ['Unsteered.'] : []);
      await session.close();
    }
  });

  it('rejects a tool hidden from an onEnter reply before executing it', async () => {
    class GreetingAgent extends Agent {
      readonly greeted: Promise<void>;
      private resolveGreeted!: () => void;

      constructor(tools: ToolContext) {
        super({ instructions: 'Greeting.', tools });
        this.greeted = new Promise((resolve) => (this.resolveGreeted = resolve));
      }
      override async onEnter(): Promise<void> {
        await this.session.generateReply({ userInput: 'where is my order' });
        this.resolveGreeted();
      }
    }

    const harness = orderAgent({ ignoredEndCall: true });
    const agent = new GreetingAgent(harness.agent.toolCtx);
    const llm = new RecordingLLM([{ input: 'where is my order', content: 'Unsteered.' }]);
    const session = new AgentSession({ llm, vad: null, turnHandling: { turnDetection: 'manual' } });
    sessions.push(session);
    installSteer(session, new SteerResponse({ toolCalls: 'end_call' }), 'allow');
    await session.start({ agent });
    await agent.greeted;
    expect(harness.runs).toEqual([]);
    expect(assistantMessages(session)).toEqual(['Unsteered.']);
  });

  it('checks a spoken steer against the tools the turn hooks add', async () => {
    const pressed: string[] = [];
    const pressKey = tool({
      name: 'press_key',
      description: 'Press a key on the phone keypad.',
      parameters: z.object({ key: z.string() }),
      execute: async ({ key }) => {
        pressed.push(key);
        return 'pressed';
      },
    });
    const llm = new RecordingLLM([{ input: '"pressed"', content: 'Pressed it.' }]);
    const session = await startSession(llm, orderAgent().agent);
    // turn hooks that give the reply one more tool, as AMD's do for an IVR
    const hooks: TurnHooks = {
      replyInstructions: undefined,
      gatesReplies: true,
      onUserTurnCommitted: () => hooks,
      onUserTurnCompleted: () => {},
      onReplyGeneration: (tools) => new ToolContext([...tools.tools, pressKey]),
      shouldReply: async () => true,
      onAgentTurnCommitted: () => {},
    };
    session._turnHooks = hooks;
    installSteer(session, new SteerResponse({ toolCalls: { press_key: { key: '1' } } }), 'block');
    await runSpoken(session, 'press one for your order');

    // the steer is checked against the tools the reply has, as a typed turn's is
    expect(pressed).toEqual(['1']);
    expect(assistantMessages(session)).toEqual(['Pressed it.']);
  });

  it('does not send direct calls to realtime models', async () => {
    const model = new LocalRealtimeModel();
    const harness = orderAgent();
    const session = await startSession(model, harness.agent);
    installSteer(session, new SteerResponse({ toolCalls: 'lookup_order' }), 'block');
    await session.generateReply({ userInput: 'where is my order' }).waitForPlayout();
    expect(harness.runs).toEqual([]);
    expect(model.activeSession.replies).toEqual([]);
  });

  it('applies steering instead of an unsteered reply when preemptive generation is enabled', async () => {
    const llm = new RecordingLLM([{ input: 'where is my order', content: 'Unsteered.' }]);
    const harness = orderAgent();
    const session = await startSession(llm, harness.agent, {
      turnHandling: { preemptiveGeneration: { enabled: true } },
    });
    installSteer(session, new SteerResponse({ toolChoice: 'lookup_order' }), 'allow');
    session._activity!.onPreemptiveGeneration({
      newTranscript: 'where is my order',
      transcriptConfidence: 1,
      startedSpeakingAt: Date.now(),
    });
    await vi.waitFor(() => expect(llm.calls).toHaveLength(1));
    await runSpoken(session, 'where is my order');
    expect(llm.calls.map((call) => call.toolChoice)).toEqual([
      undefined,
      { type: 'function', function: { name: 'lookup_order' } },
    ]);
  });

  it('asks for a forced tool choice after direct calls that return nothing', async () => {
    const llm = new RecordingLLM([
      // log_complaint returns nothing, which on its own asks for no reply
      { input: '', toolCalls: [{ name: 'start_refund', args: { amount: 5 } }] },
      { input: '"refunded"', content: 'You will get 5 dollars back.' },
    ]);
    const harness = orderAgent();
    const session = await startSession(llm, harness.agent);
    installSteer(
      session,
      new SteerResponse({ toolCalls: 'log_complaint', toolChoice: 'start_refund' }),
    );
    await session.run({ userInput: 'refund my order' }).wait();

    expect(harness.runs).toEqual([
      ['log_complaint', undefined],
      ['start_refund', 5],
    ]);
    expect(llm.calls[0]?.toolChoice).toEqual({
      type: 'function',
      function: { name: 'start_refund' },
    });
  });

  it("runs direct calls when the agent's LLM may not call tools", async () => {
    const llm = new RecordingLLM([{ input: '"shipped"', content: 'It shipped.' }]);
    const harness = orderAgent();
    const session = await startSession(llm, harness.agent);
    session._activity!.updateOptions({ toolChoice: 'none' });
    installSteer(session, new SteerResponse({ toolCalls: 'lookup_order' }));
    await session.run({ userInput: 'where is my order' }).wait();

    // the agent's tool choice limits its LLM, not the calls the handler asked for
    expect(harness.runs).toEqual([['lookup_order', 0]]);
    expect(llm.calls.map((call) => call.toolChoice)).toEqual(['none']);
    expect(assistantMessages(session)).toEqual(['It shipped.']);
  });

  it("makes no LLM request for the agent's tool choice after a direct call with no result", async () => {
    const llm = new RecordingLLM([{ input: 'this order is a mess', content: 'Unsteered.' }]);
    const harness = orderAgent();
    const session = await startSession(llm, harness.agent);
    session._activity!.updateOptions({ toolChoice: 'required' });
    installSteer(session, new SteerResponse({ toolCalls: 'log_complaint' }));
    await session.run({ userInput: 'this order is a mess' }).wait();

    // the agent's 'required' is for a step the LLM gets: it isn't a reason to give it one
    expect(harness.runs).toEqual([['log_complaint', undefined]]);
    expect(llm.calls).toEqual([]);
  });

  it.each([
    // the instructions are for a reply that no tool asked for
    ['unused instructions', { instructions: 'Apologize.', toolCalls: 'log_complaint' }, true],
    // a handoff leaves the reply to the next agent, so the LLM never gets the tool
    ['a handoff', { toolCalls: 'to_billing', toolChoice: 'start_refund' }, true],
    ['no instructions', { toolCalls: 'log_complaint' }, false],
    ['empty instructions', { instructions: '', toolCalls: 'log_complaint' }, false],
    ['a tool result', { instructions: 'Apologize.', toolCalls: 'lookup_order' }, false],
  ] as const)('warns about a steer the reply never uses: %s', async (_label, steer, warned) => {
    const llm = new RecordingLLM([{ input: '"shipped"', content: 'It shipped.' }]);
    const harness = orderAgent();
    const session = await startSession(llm, harness.agent);
    const warn = vi.spyOn(
      (session._activity as unknown as { logger: { warn: (...args: unknown[]) => void } }).logger,
      'warn',
    );
    try {
      installSteer(session, new SteerResponse(steer));
      await session.run({ userInput: 'this order is a mess' }).wait();
      const warnings = warn.mock.calls.filter(
        ([, message]) =>
          typeof message === 'string' &&
          message.startsWith('no reply was generated after the direct tool calls'),
      );
      expect(warnings).toHaveLength(warned ? 1 : 0);
      if (warned) expect(warnings[0]?.[0]).toMatchObject({ tools: [steer.toolCalls] });
    } finally {
      warn.mockRestore();
    }
  });

  it('adds no system message for a steer with empty instructions', async () => {
    for (const spoken of [true, false]) {
      const llm = new RecordingLLM([
        { input: 'refund my order', toolCalls: [{ name: 'start_refund', args: { amount: 5 } }] },
        { input: '"refunded"', content: 'Done.' },
      ]);
      const harness = orderAgent();
      const session = await startSession(llm, harness.agent);
      // such as instructions built from data that turned out empty
      installSteer(session, new SteerResponse({ instructions: '', toolChoice: 'start_refund' }));

      if (spoken) await runSpoken(session, 'refund my order');
      else await session.run({ userInput: 'refund my order' }).wait();

      // the LLM's request ends with the user's turn, not with an empty system message
      expect(llm.calls[0]).toMatchObject({
        lastType: 'user',
        toolChoice: { type: 'function', function: { name: 'start_refund' } },
      });
      expect(llm.calls.flatMap((call) => call.systemMessages)).not.toContain('');
      expect(harness.runs).toEqual([['start_refund', 5]]);
      await session.close();
    }
  });

  it('says no replacement for a typed turn that was interrupted during its check', async () => {
    const llm = new RecordingLLM([{ input: 'you idiot', content: 'Never generated.' }]);
    const session = await startSession(llm);
    const model = new KeywordModel('idiot', 100);
    let handled = false;
    new DecisionGuardrail(session, { model }).onUserTurn({ decisions: FLAG })((event) => {
      handled = true;
      return event.get('flag') ? new BlockResponse('Please keep it civil.') : undefined;
    });
    const handle = session.generateReply({ userInput: 'you idiot' });
    // the check is still evaluating
    await vi.waitFor(() => expect(model.inputs).toHaveLength(1));
    handle.interrupt();
    await vi.waitFor(() => expect(handled).toBe(true));
    await handle.waitForPlayout();
    await new Promise((resolve) => setTimeout(resolve, 50));

    // the turn stays in the history, but nothing is said to a user who cut in
    expect(messageSummary(session)).toEqual([['user', 'you idiot']]);
    expect(llm.calls).toEqual([]);
  });

  it('cancels a pending preemptive reply when the spoken turn is blocked', async () => {
    const llm = new RecordingLLM([{ input: 'you idiot', content: 'Never said.', duration: 200 }]);
    const session = await startSession(llm, undefined, {
      turnHandling: { preemptiveGeneration: { enabled: true } },
    });
    guard(session, 'idiot').onUserTurn({ decisions: FLAG })((event) =>
      event.get('flag') ? new BlockResponse() : undefined,
    );
    session._activity!.onPreemptiveGeneration({
      newTranscript: 'you idiot',
      transcriptConfidence: 1,
      startedSpeakingAt: Date.now(),
    });
    await vi.waitFor(() => expect(llm.calls).toHaveLength(1));
    const preemptive = (
      session._activity as unknown as { _preemptiveGeneration?: { speechHandle: SpeechHandle } }
    )._preemptiveGeneration!.speechHandle;
    await runSpoken(session, 'you idiot');

    expect(preemptive.interrupted).toBe(true);
    expect(assistantMessages(session)).toEqual([]);
  });
});
