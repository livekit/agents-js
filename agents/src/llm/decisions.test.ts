// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { AudioFrame } from '@livekit/rtc-node';
import { SpanStatusCode } from '@opentelemetry/api';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { describe, expect, it, vi } from 'vitest';
import { APIConnectionError, APIStatusError, APITimeoutError } from '../_exceptions.js';
import type { DecisionMetrics } from '../metrics/base.js';
import { setTracerProvider, tracer } from '../telemetry/index.js';
import type { APIConnectOptions } from '../types.js';
import {
  AgentConfigUpdate,
  AgentHandoffItem,
  ChatContext,
  ChatMessage,
  FunctionCall,
  FunctionCallOutput,
  Instructions,
  createImageContent,
} from './chat_context.js';
import { DecisionModelFallbackAdapter } from './decision_fallback_adapter.js';
import {
  Choice,
  ChoiceResult,
  type Decision,
  type DecisionCapabilities,
  type DecisionKind,
  DecisionModel,
  DecisionResponse,
  type DecisionResult,
  Probability,
  ProbabilityResult,
  Score,
  ScoreResult,
  formatTranscript,
} from './decisions.js';

const QUESTIONS: Record<string, Decision> = {
  human: new Probability('The caller wants a human.'),
  intent: new Choice('Intent?', { booking: 'Reservation', other: 'Other' }),
  frustration: new Score('Frustration?', ['Calm', 'Annoyed', 'Angry']),
};

function validResults(): Record<string, DecisionResult> {
  return {
    human: new ProbabilityResult({ value: 0.9 }),
    intent: new ChoiceResult({
      value: 'booking',
      probabilities: { booking: 0.8, other: 0.2 },
    }),
    frustration: new ScoreResult({
      value: 1.4,
      probabilities: { 0: 0.1, 1: 0.4, 2: 0.5 },
      levels: ['Calm', 'Annoyed', 'Angry'],
    }),
  };
}

class StaticModel extends DecisionModel {
  readonly outcomes: Array<DecisionResponse | Error>;
  readonly requests: Array<[string, Readonly<Record<string, Decision>>]> = [];
  readonly requestHeaders: Readonly<Record<string, string>>[] = [];

  constructor(...outcomes: Array<DecisionResponse | Error>);
  constructor(outcomes: Array<DecisionResponse | Error>, kinds: DecisionKind[]);
  constructor(
    outcomesOrFirst: Array<DecisionResponse | Error> | DecisionResponse | Error = [],
    ...rest: Array<DecisionResponse | Error | DecisionKind[]>
  ) {
    const hasKinds = Array.isArray(rest.at(-1));
    const kinds: DecisionKind[] = hasKinds
      ? (rest.pop() as DecisionKind[])
      : ['probability', 'choice', 'score'];
    super({ capabilities: { decisionKinds: kinds } });
    this.outcomes = Array.isArray(outcomesOrFirst)
      ? outcomesOrFirst
      : [outcomesOrFirst, ...(rest as Array<DecisionResponse | Error>)];
  }

  get model(): string {
    return 'configured-model';
  }

  get provider(): string {
    return 'test-provider';
  }

  protected async _evaluateImpl({
    input,
    decisions,
    extraHeaders,
  }: {
    input: string;
    decisions: Readonly<Record<string, Decision>>;
    connOptions: APIConnectOptions;
    abortSignal: AbortSignal;
    extraHeaders: Readonly<Record<string, string>>;
  }): Promise<DecisionResponse> {
    this.requests.push([input, decisions]);
    this.requestHeaders.push({ ...extraHeaders });
    const outcome = this.outcomes.shift();
    if (outcome instanceof Error) throw outcome;
    if (!outcome) throw new Error('no queued outcome');
    return structuredClone(outcome);
  }
}

class HangingModel extends StaticModel {
  protected async _evaluateImpl({
    input,
    decisions,
    abortSignal,
  }: {
    input: string;
    decisions: Readonly<Record<string, Decision>>;
    connOptions: APIConnectOptions;
    abortSignal: AbortSignal;
  }): Promise<DecisionResponse> {
    this.requests.push([input, decisions]);
    return new Promise((_, reject) => {
      abortSignal.addEventListener('abort', () => reject(abortSignal.reason), { once: true });
    });
  }
}

async function evaluate(
  model: DecisionModel,
  options: {
    input?: string | ChatContext;
    decisions?: Readonly<Record<string, Decision>>;
    audio?: AudioFrame | readonly AudioFrame[] | null;
    connOptions?: APIConnectOptions;
    abortSignal?: AbortSignal;
    extraHeaders?: Readonly<Record<string, string>>;
  } = {},
): Promise<DecisionResponse> {
  return model.evaluate({
    input: options.input ?? 'The caller asked for a table.',
    decisions: options.decisions ?? QUESTIONS,
    audio: options.audio,
    connOptions: options.connOptions,
    abortSignal: options.abortSignal,
    extraHeaders: options.extraHeaders,
  });
}

describe('DecisionModel', () => {
  it('rejects invalid headers before a provider attempt', async () => {
    const model = new StaticModel();
    await expect(
      evaluate(model, { extraHeaders: { 'invalid name': 'value' } }),
    ).rejects.toBeInstanceOf(TypeError);
    expect(model.requests).toHaveLength(0);
  });

  class AudioModel extends StaticModel {
    readonly audioRequests: Array<[string, AudioFrame]> = [];

    constructor(...outcomes: Array<DecisionResponse | Error>) {
      super(...outcomes);
      this.capabilities.inputModalities = ['text', 'audio'];
    }

    protected override async _evaluateImpl(
      options: Parameters<StaticModel['_evaluateImpl']>[0] & { audio?: AudioFrame },
    ): Promise<DecisionResponse> {
      if (options.audio !== undefined) this.audioRequests.push([options.input, options.audio]);
      return super._evaluateImpl(options);
    }
  }

  const audioFrames = (count: number): AudioFrame[] =>
    Array.from({ length: count }, () => new AudioFrame(new Int16Array(1_600), 16_000, 1, 1_600));

  it('defaults to text for getter-backed capabilities', async () => {
    class TextCapabilities implements DecisionCapabilities {
      get decisionKinds(): DecisionKind[] {
        return ['probability', 'choice', 'score'];
      }
    }

    class GetterModel extends DecisionModel {
      constructor() {
        super({ capabilities: new TextCapabilities() });
      }

      protected override async _evaluateImpl(): Promise<DecisionResponse> {
        return new DecisionResponse({ results: validResults() });
      }
    }

    const model = new GetterModel();
    const response = await evaluate(model);
    expect(Object.keys(response.results)).toEqual(Object.keys(QUESTIONS));
    await expect(evaluate(model, { audio: audioFrames(1) })).rejects.toThrow(
      'does not support audio',
    );
  });

  it('requires audio for an audio-only model', async () => {
    const model = new StaticModel(new DecisionResponse({ results: validResults() }));
    model.capabilities.inputModalities = ['audio'];
    await expect(model.evaluate({ decisions: QUESTIONS })).rejects.toThrow('requires audio');
    expect(model.requests).toEqual([]);
  });

  it('rejects audio before a provider request when unsupported', async () => {
    const model = new StaticModel(new DecisionResponse({ results: validResults() }));
    await expect(evaluate(model, { audio: audioFrames(1) })).rejects.toThrow(
      'does not support audio',
    );
    expect(model.requests).toEqual([]);
  });

  it.each([false, true])(
    'combines audio and passes it to the provider (frozen %s)',
    async (frozen) => {
      const model = new AudioModel(new DecisionResponse({ results: validResults() }));
      const frames = audioFrames(3);
      frames.forEach((frame, index) => {
        frame.data.fill(index + 1);
        frame.userdata.index = index;
      });
      frames[0]!.userdata.recording = 'support-call';
      await evaluate(model, {
        input: 'A support call.',
        audio: frozen ? Object.freeze(frames) : frames,
      });
      const [input, audio] = model.audioRequests[0]!;
      expect(input).toBe('A support call.');
      expect(audio.samplesPerChannel).toBe(4_800);
      expect(audio.data).toEqual(
        new Int16Array([...frames[0]!.data, ...frames[1]!.data, ...frames[2]!.data]),
      );
      expect(audio.userdata).toEqual({ index: 2, recording: 'support-call' });
    },
  );

  it('does not pass audio to an audio-capable model for a text request', async () => {
    const model = new AudioModel(new DecisionResponse({ results: validResults() }));
    await evaluate(model);
    expect(model.audioRequests).toEqual([]);
  });

  it('passes a single audio frame through regardless of its prototype', async () => {
    const model = new AudioModel(new DecisionResponse({ results: validResults() }));
    const frame = AudioFrame.create(16_000, 1, 16_000);
    const foreignPrototype = Object.create(
      null,
      Object.getOwnPropertyDescriptors(AudioFrame.prototype),
    );
    Object.setPrototypeOf(frame, foreignPrototype);
    expect(frame).not.toBeInstanceOf(AudioFrame);

    await evaluate(model, { audio: frame });
    expect(model.audioRequests[0]?.[1]).toBe(frame);
  });

  it('keeps text-only overrides compatible', async () => {
    class LegacyTextModel extends StaticModel {
      override readonly capabilities: DecisionCapabilities = {
        decisionKinds: ['probability', 'choice', 'score'],
      };

      protected override _evaluateImpl(options: {
        input: string;
        decisions: Readonly<Record<string, Decision>>;
        connOptions: APIConnectOptions;
        abortSignal: AbortSignal;
      }): Promise<DecisionResponse> {
        return super._evaluateImpl({ ...options, extraHeaders: {} });
      }
    }
    const response = await evaluate(
      new LegacyTextModel(new DecisionResponse({ results: validResults() })),
    );
    expect(Object.keys(response.results)).toEqual(Object.keys(QUESTIONS));
  });

  it('rejects an empty audio list', async () => {
    const model = new AudioModel();
    await expect(evaluate(model, { audio: [] })).rejects.toThrow('buffer is empty');
  });

  it('rejects mixed sample rates before calling the provider', async () => {
    const model = new AudioModel();
    const audio = [AudioFrame.create(16_000, 1, 1_600), AudioFrame.create(48_000, 1, 4_800)];
    await expect(evaluate(model, { audio })).rejects.toThrow('sample rate mismatch');
    expect(model.requests).toEqual([]);
  });

  it('requires input without audio', async () => {
    const model = new StaticModel(new DecisionResponse({ results: validResults() }));
    await expect(model.evaluate({ decisions: QUESTIONS })).rejects.toThrow('input is required');
    expect(model.requests).toEqual([]);
  });

  it('reports results, usage, and identity once', async () => {
    const model = new StaticModel(
      new DecisionResponse({
        results: validResults(),
        model: 'resolved-model',
        requestId: 'request-1',
        inputTokens: 50,
        outputTokens: 5,
      }),
    );
    const collected: DecisionMetrics[] = [];
    model.on('metrics_collected', (metrics) => collected.push(metrics));
    const response = await evaluate(model);

    expect(Object.keys(response.results)).toEqual(Object.keys(QUESTIONS));
    expect(response.errors).toEqual({});
    expect([response.model, response.provider]).toEqual(['resolved-model', 'test-provider']);
    const [, definitions] = model.requests[0]!;
    expect(definitions).toEqual(QUESTIONS);
    const [metrics] = collected;
    expect(metrics?.type).toBe('decision_metrics');
    expect([metrics?.inputTokens, metrics?.outputTokens]).toEqual([50, 5]);
    expect(metrics?.requestId).toBe('request-1');
    expect(metrics?.metadata?.modelName).toBe('resolved-model');
    expect(metrics?.metadata?.modelProvider).toBe('test-provider');
  });

  it('falls back to the configured model identity', async () => {
    const response = await evaluate(
      new StaticModel(new DecisionResponse({ results: validResults() })),
    );
    expect([response.model, response.provider]).toEqual(['configured-model', 'test-provider']);
  });

  it('copies definitions before passing them to the provider', async () => {
    const model = new StaticModel(new DecisionResponse({ results: validResults() }));
    await evaluate(model);
    const [, definitions] = model.requests[0]!;
    expect(definitions).not.toBe(QUESTIONS);
    expect((definitions?.intent as Choice).options).not.toBe((QUESTIONS.intent as Choice).options);
  });

  it.each<[string, DecisionResult, string]>([
    ['human', new ChoiceResult({ value: 'booking' }), 'wrong result kind'],
    ['intent', new ChoiceResult({ value: 'invented' }), 'unknown choice'],
    [
      'intent',
      new ChoiceResult({ value: 'booking', probabilities: { booking: 1 } }),
      'choice distribution does not match options',
    ],
    [
      'intent',
      new ChoiceResult({ value: 'other', probabilities: { booking: 0.8, other: 0.2 } }),
      'choice is not a most probable option',
    ],
    [
      'frustration',
      new ScoreResult({
        value: 1,
        probabilities: { 0: 0.5, 1: 0.5 },
        levels: ['Calm', 'Annoyed'],
      }),
      'score distribution does not match levels',
    ],
    [
      'frustration',
      new ScoreResult({
        value: 2.5,
        probabilities: { 0: 0, 1: 0, 2: 1 },
        levels: ['Calm', 'Annoyed', 'Angry'],
      }),
      'score is outside the defined scale',
    ],
  ])('reports an invalid %s answer without dropping the batch', async (name, result, error) => {
    const results = validResults();
    results[name] = result;
    const response = await evaluate(new StaticModel(new DecisionResponse({ results })));
    expect(response.errors).toEqual({ [name]: error });
    expect(Object.keys(response.results).sort()).toEqual(
      Object.keys(QUESTIONS)
        .filter((key) => key !== name)
        .sort(),
    );
  });

  it('reports missing answers per decision', async () => {
    const results = validResults();
    delete results.human;
    delete results.intent;
    const response = await evaluate(
      new StaticModel(new DecisionResponse({ results, errors: { intent: 'provider refused' } })),
    );
    expect(response.errors).toEqual({
      human: 'missing decision answer',
      intent: 'provider refused',
    });
    expect(Object.keys(response.results)).toEqual(['frustration']);
  });

  it('does not enforce provider rounding', async () => {
    const results = validResults();
    results.intent = new ChoiceResult({
      value: 'booking',
      probabilities: { booking: 0.9, other: 0.3 },
    });
    results.frustration = new ScoreResult({
      value: 0.2,
      probabilities: { 0: 0.1, 1: 0.4, 2: 0.5 },
      levels: ['Calm', 'Annoyed', 'Angry'],
    });
    const response = await evaluate(new StaticModel(new DecisionResponse({ results })));
    expect(response.errors).toEqual({});
    expect(Object.keys(response.results)).toEqual(Object.keys(QUESTIONS));
  });

  it.each(['unknown decisions', 'both a result and an error'])(
    'raises for malformed responses containing %s after reporting usage',
    async (failure) => {
      const response = new DecisionResponse({
        results: validResults(),
        inputTokens: 50,
        outputTokens: 5,
      });
      if (failure === 'unknown decisions') {
        response.results.extra = new ProbabilityResult({ value: 0.5 });
      } else {
        response.errors.human = 'invalid answer';
      }
      const model = new StaticModel(response);
      const collected: DecisionMetrics[] = [];
      model.on('metrics_collected', (metrics) => collected.push(metrics));
      await expect(evaluate(model)).rejects.toThrow(failure);
      expect([collected[0]?.inputTokens, collected[0]?.outputTokens]).toEqual([50, 5]);
    },
  );

  it('obeys connection options for retryable errors', async () => {
    const model = new StaticModel(
      new APIStatusError({ message: 'unavailable', options: { statusCode: 503 } }),
      new DecisionResponse({ results: validResults() }),
    );
    const extraHeaders = { 'x-trace-id': 'first' };
    const pending = evaluate(model, {
      connOptions: { maxRetry: 1, retryIntervalMs: 0, timeoutMs: 1000 },
      extraHeaders,
    });
    extraHeaders['x-trace-id'] = 'later';
    const response = await pending;
    expect(model.requestHeaders).toEqual([{ 'x-trace-id': 'first' }, { 'x-trace-id': 'first' }]);
    expect(model.requests).toHaveLength(2);
    expect(response.errors).toEqual({});
  });

  it('retries retryable errors thrown synchronously by the provider', async () => {
    class SyncThrowModel extends StaticModel {
      protected _evaluateImpl(options: {
        input: string;
        decisions: Readonly<Record<string, Decision>>;
        connOptions: APIConnectOptions;
        abortSignal: AbortSignal;
      }): Promise<DecisionResponse> {
        if (this.requests.length === 0) {
          this.requests.push([options.input, options.decisions]);
          throw new APIConnectionError({ message: 'connect failed' });
        }
        return super._evaluateImpl(options);
      }
    }
    const model = new SyncThrowModel(new DecisionResponse({ results: validResults() }));
    const response = await evaluate(model, {
      connOptions: { maxRetry: 1, retryIntervalMs: 0, timeoutMs: 1000 },
    });
    expect(model.requests).toHaveLength(2);
    expect(response.errors).toEqual({});
  });

  it('does not retry non-retryable errors', async () => {
    const model = new StaticModel(
      new APIStatusError({ message: 'unauthorized', options: { statusCode: 401 } }),
    );
    await expect(
      evaluate(model, { connOptions: { maxRetry: 2, retryIntervalMs: 0, timeoutMs: 1000 } }),
    ).rejects.toBeInstanceOf(APIStatusError);
    expect(model.requests).toHaveLength(1);
  });

  it.each([0, 1])(
    'preserves retry count and cause on timeout with maxRetry=%i',
    async (maxRetry) => {
      const model = new HangingModel();
      const collected: DecisionMetrics[] = [];
      model.on('metrics_collected', (metrics) => collected.push(metrics));
      let error: unknown;
      try {
        await evaluate(model, {
          decisions: { check: new Probability('True?') },
          connOptions: { maxRetry, retryIntervalMs: 0, timeoutMs: 10 },
        });
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(APITimeoutError);
      expect((error as Error).cause).toBeInstanceOf(Error);
      expect(((error as Error).cause as Error).message).toBe('decision request timed out');
      expect(model.requests).toHaveLength(maxRetry + 1);
      expect(collected).toEqual([]);
    },
  );

  it('reports invalid result probabilities per decision', async () => {
    const results = validResults();
    (results.human as ProbabilityResult).value = 1.2;
    const model = new StaticModel(new DecisionResponse({ results }));
    const response = await evaluate(model);
    expect(response.errors).toEqual({ human: 'invalid probability' });
    expect(Object.keys(response.results).sort()).toEqual(['frustration', 'intent']);
  });

  it('times out when the provider ignores the abort signal', async () => {
    class IgnoringAbortModel extends StaticModel {
      protected async _evaluateImpl({
        input,
        decisions,
      }: {
        input: string;
        decisions: Readonly<Record<string, Decision>>;
        connOptions: APIConnectOptions;
        abortSignal: AbortSignal;
      }): Promise<DecisionResponse> {
        this.requests.push([input, decisions]);
        return new Promise(() => {});
      }
    }
    const model = new IgnoringAbortModel();
    await expect(
      evaluate(model, {
        decisions: { check: new Probability('True?') },
        connOptions: { maxRetry: 1, retryIntervalMs: 0, timeoutMs: 10 },
      }),
    ).rejects.toBeInstanceOf(APITimeoutError);
    expect(model.requests).toHaveLength(2);
  });

  it('cancels the in-flight request when the caller aborts', async () => {
    const model = new HangingModel();
    const controller = new AbortController();
    const reason = new Error('turn changed');
    const pending = evaluate(model, {
      decisions: { check: new Probability('True?') },
      connOptions: { maxRetry: 2, retryIntervalMs: 0, timeoutMs: 1000 },
      abortSignal: controller.signal,
    });
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(model.requests).toHaveLength(1);
  });

  it('cancels a pending retry when the caller aborts', async () => {
    const controller = new AbortController();
    const reason = new Error('turn changed');
    const model = new StaticModel(
      new APIStatusError({ message: 'unavailable', options: { statusCode: 503 } }),
      new DecisionResponse({ results: validResults() }),
    );
    const pending = evaluate(model, {
      connOptions: { maxRetry: 1, retryIntervalMs: 10_000, timeoutMs: 1000 },
      abortSignal: controller.signal,
    });
    while (model.requests.length === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(model.requests).toHaveLength(1);
  });

  it('treats null choice probabilities as unavailable', async () => {
    const results = validResults();
    results.intent = new ChoiceResult({ value: 'booking', probabilities: null });
    const response = await evaluate(new StaticModel(new DecisionResponse({ results })));
    expect(response.errors).toEqual({});

    const raw = validResults();
    (raw.intent as { probabilities: unknown }).probabilities = null;
    const rawResponse = await evaluate(new StaticModel(new DecisionResponse({ results: raw })));
    expect(rawResponse.errors).toEqual({});
  });

  it('rejects decisions of an unknown kind before the provider request', async () => {
    const model = new StaticModel();
    await expect(
      evaluate(model, { decisions: { check: { prompt: 'True?' } as unknown as Decision } }),
    ).rejects.toThrow('unknown kind');
    expect(model.requests).toEqual([]);
  });

  it('keeps the class of copied definitions', async () => {
    class TaggedChoice extends Choice {
      readonly tag = 'custom';

      rename(): void {
        this.options.booking = 'Updated';
      }
    }
    const intent = new TaggedChoice('Intent?', { booking: 'R', other: 'O' });
    Object.defineProperty(intent, 'category', { value: 'travel', enumerable: false });
    Object.freeze(intent);
    const model = new StaticModel(new DecisionResponse({ results: validResults() }));
    await evaluate(model, { decisions: { ...QUESTIONS, intent } });
    const copied = model.requests[0]?.[1].intent as TaggedChoice;
    expect(copied).toBeInstanceOf(TaggedChoice);
    expect(copied.tag).toBe('custom');
    expect((copied as unknown as { category: string }).category).toBe('travel');
    copied.rename();
    expect(copied.options.booking).toBe('Updated');
    expect(intent.options.booking).toBe('R');
  });

  it('skips the provider for an empty batch', async () => {
    const model = new StaticModel();
    const response = await evaluate(model, { decisions: {} });
    expect(response.results).toEqual({});
    expect(model.requests).toEqual([]);
  });

  it('fails before the provider request for an unsupported kind', async () => {
    const model = new StaticModel([], ['probability']);
    await expect(evaluate(model)).rejects.toThrow('does not support');
    expect(model.requests).toEqual([]);
  });

  it.each<[Decision, string]>([
    [new Probability('  '), 'non-empty prompt'],
    [new Choice('Intent?', { only: 'One option' }), 'at least two named'],
    [new Score('Level?', ['Only']), 'at least two described'],
  ])('fails before the provider request for invalid definitions', async (definition, error) => {
    const model = new StaticModel();
    await expect(evaluate(model, { decisions: { check: definition } })).rejects.toThrow(error);
    expect(model.requests).toEqual([]);
  });

  it.each([-0.1, 1.1, Number.NaN, Number.POSITIVE_INFINITY])(
    'requires finite bounded probabilities (%s)',
    (value) => {
      expect(() => new ProbabilityResult({ value })).toThrow();
    },
  );

  it('sends string input as-is', async () => {
    const model = new StaticModel(new DecisionResponse({ results: validResults() }));
    await evaluate(model, { input: '  Caller: I want a refund.\n' });
    expect(model.requests[0]?.[0]).toBe('  Caller: I want a refund.\n');
  });

  it('sends chat context input as a transcript', async () => {
    const context = ChatContext.empty();
    context.addMessage({ role: 'user', content: 'Book a table, please.' });
    context.addMessage({ role: 'assistant', content: 'For how many?' });
    const model = new StaticModel(new DecisionResponse({ results: validResults() }));
    await evaluate(model, { input: context });
    expect(model.requests[0]?.[0]).toBe('user: Book a table, please.\nassistant: For how many?');
  });
});

function conversation(): ChatContext {
  return new ChatContext([
    new ChatMessage({ role: 'system', content: ['Answer only in Spanish.'] }),
    new ChatMessage({ role: 'developer', content: ['Internal instructions.'] }),
    new AgentConfigUpdate({ instructions: 'More internal instructions.' }),
    new ChatMessage({
      role: 'user',
      content: ['Book a table.', createImageContent({ image: 'https://example.com/image.png' })],
    }),
    new FunctionCall({ callId: 'call-1', name: 'book', args: '{"party_size": 2}' }),
    new FunctionCallOutput({
      callId: 'call-1',
      name: 'book',
      output: 'No tables',
      isError: true,
    }),
    new AgentHandoffItem({ oldAgentId: 'booking', newAgentId: 'receptionist' }),
    new ChatMessage({
      role: 'assistant',
      content: ['<expr value="warm"/>I can offer seven.'],
      interrupted: true,
    }),
  ]);
}

describe('formatTranscript', () => {
  it('keeps only user and assistant text by default', () => {
    expect(formatTranscript(conversation())).toBe(
      'user: Book a table.\nassistant: I can offer seven.',
    );
  });

  it('includes context events when requested', () => {
    expect(formatTranscript(conversation(), { includeContextEvents: true })).toBe(
      'user: Book a table.\n' +
        '[function call: book({"party_size": 2})]\n' +
        '[function error: No tables]\n' +
        '[agent handoff: booking -> receptionist]\n' +
        'assistant: I can offer seven. [interrupted]',
    );
  });

  it('omits instructions embedded in user and assistant messages', () => {
    const chatCtx = new ChatContext([
      new ChatMessage({
        role: 'user',
        content: [new Instructions({ audio: 'Speak slowly.' }), 'Book a table.'],
      }),
      new ChatMessage({ role: 'user', content: [new Instructions({ audio: 'Hidden.' })] }),
      new ChatMessage({
        role: 'assistant',
        content: ['<expr value="warm"/>I can', new Instructions({ audio: 'Upsell.' }), 'offer it.'],
      }),
    ]);

    expect(formatTranscript(chatCtx)).toBe('user: Book a table.\nassistant: I can\noffer it.');
    expect(formatTranscript(chatCtx, { includeContextEvents: true })).toBe(
      'user: Book a table.\nassistant: I can\noffer it.',
    );
  });
});

const CHECK: Record<string, Decision> = { check: new Probability('True?') };

class SwitchModel extends DecisionModel {
  readonly requests: Array<[string, Readonly<Record<string, Decision>>]> = [];
  readonly requestHeaders: Readonly<Record<string, string>>[] = [];

  constructor(
    readonly name: string,
    public failure?: Error | 'hang',
    kinds: DecisionKind[] = ['probability', 'choice', 'score'],
  ) {
    super({ capabilities: { decisionKinds: kinds } });
  }

  override get model(): string {
    return this.name;
  }

  override get provider(): string {
    return 'test-provider';
  }

  protected override async _evaluateImpl({
    input,
    decisions,
    abortSignal,
    extraHeaders,
  }: {
    input: string;
    decisions: Readonly<Record<string, Decision>>;
    connOptions: APIConnectOptions;
    abortSignal: AbortSignal;
    extraHeaders: Readonly<Record<string, string>>;
  }): Promise<DecisionResponse> {
    this.requests.push([input, decisions]);
    this.requestHeaders.push({ ...extraHeaders });
    if (this.failure === 'hang') {
      return new Promise((_, reject) => {
        abortSignal.addEventListener('abort', () => reject(abortSignal.reason), { once: true });
      });
    }
    if (this.failure) throw this.failure;
    return new DecisionResponse({
      results: Object.fromEntries(
        Object.keys(decisions).map((name) => [name, new ProbabilityResult({ value: 0.9 })]),
      ),
    });
  }
}

function fallback(
  models: DecisionModel[],
  options: Omit<ConstructorParameters<typeof DecisionModelFallbackAdapter>[0], 'models'> = {},
): [DecisionModelFallbackAdapter, Array<[string, boolean]>] {
  const adapter = new DecisionModelFallbackAdapter({ models, ...options });
  const events: Array<[string, boolean]> = [];
  adapter.on('decision_availability_changed', (event) => {
    events.push([event.model.model, event.available]);
  });
  return [adapter, events];
}

describe('DecisionModelFallbackAdapter', () => {
  it('keeps providers available when caller headers are invalid', async () => {
    const primary = new SwitchModel('primary');
    const backup = new SwitchModel('backup');
    const [adapter, events] = fallback([primary, backup]);

    try {
      await expect(
        evaluate(adapter, { decisions: CHECK, extraHeaders: { 'invalid name': 'value' } }),
      ).rejects.toBeInstanceOf(TypeError);
      expect(events).toEqual([]);
      expect(primary.requests).toHaveLength(0);
      expect(backup.requests).toHaveLength(0);
    } finally {
      await adapter.aclose();
    }
  });

  it('uses the original headers for fallback and recovery', async () => {
    const primary = new SwitchModel('primary', new APIConnectionError({ message: 'down' }));
    const backup = new SwitchModel('backup');
    const [adapter] = fallback([primary, backup]);
    const extraHeaders = { 'x-trace-id': 'first' };
    adapter.once('decision_availability_changed', () => {
      extraHeaders['x-trace-id'] = 'later';
    });

    try {
      expect((await evaluate(adapter, { decisions: CHECK, extraHeaders })).model).toBe('backup');
      expect(backup.requestHeaders).toEqual([{ 'x-trace-id': 'first' }]);
      expect(primary.requestHeaders).toEqual([
        { 'x-trace-id': 'first' },
        { 'x-trace-id': 'first' },
      ]);
    } finally {
      await adapter.aclose();
    }
  });

  it.each([
    { seconds: 60, maxRetryPerModel: 0 },
    { seconds: 61, maxRetryPerModel: 1 },
  ])(
    'uses the backup until a $seconds-second provider retry hint expires',
    async ({ seconds, maxRetryPerModel }) => {
      const now = vi.spyOn(performance, 'now').mockReturnValue(0);
      const primary = new SwitchModel(
        'primary',
        new APIStatusError({ options: { statusCode: 429, retryAfter: String(seconds) } }),
      );
      const [adapter, events] = fallback([primary, new SwitchModel('secondary')], {
        maxRetryPerModel,
      });

      try {
        expect((await evaluate(adapter, { decisions: CHECK })).model).toBe('secondary');
        expect(primary.requests).toHaveLength(1);

        primary.failure = undefined;
        now.mockReturnValue(seconds * 1000 - 1);
        expect((await evaluate(adapter, { decisions: CHECK })).model).toBe('secondary');
        expect(primary.requests).toHaveLength(1);

        now.mockReturnValue(seconds * 1000);
        expect((await evaluate(adapter, { decisions: CHECK })).model).toBe('secondary');
        await vi.waitFor(() =>
          expect(events).toEqual([
            ['primary', false],
            ['primary', true],
          ]),
        );
        expect(primary.requests).toHaveLength(2);
        expect((await evaluate(adapter, { decisions: CHECK })).model).toBe('primary');
      } finally {
        await adapter.aclose();
        now.mockRestore();
      }
    },
  );

  it('keeps waiting for a long retry hint when every model is unavailable', async () => {
    const primary = new SwitchModel(
      'primary',
      new APIStatusError({ options: { statusCode: 429, retryAfter: '61' } }),
    );
    const [adapter] = fallback([primary]);
    try {
      await expect(evaluate(adapter, { decisions: CHECK })).rejects.toThrow(
        'all decision models failed',
      );
      await expect(evaluate(adapter, { decisions: CHECK })).rejects.toThrow(
        'all decision models failed',
      );
      expect(primary.requests).toHaveLength(1);
    } finally {
      await adapter.aclose();
    }
  });

  it('skips a retry that was already waiting when the model gets a long hint', async () => {
    vi.useFakeTimers();
    const primary = new SwitchModel(
      'primary',
      new APIStatusError({ options: { statusCode: 429, retryAfter: '2' } }),
    );
    const [adapter] = fallback([primary, new SwitchModel('secondary')], { maxRetryPerModel: 1 });
    try {
      const waiting = evaluate(adapter, { decisions: CHECK });
      await vi.advanceTimersByTimeAsync(0);
      expect(primary.requests).toHaveLength(1);

      primary.failure = new APIStatusError({ options: { statusCode: 429, retryAfter: '61' } });
      expect((await evaluate(adapter, { decisions: CHECK })).model).toBe('secondary');

      primary.failure = undefined;
      await vi.advanceTimersByTimeAsync(2000);
      expect((await waiting).model).toBe('secondary');
      expect(primary.requests).toHaveLength(2);
    } finally {
      await adapter.aclose();
      vi.useRealTimers();
    }
  });

  it('returns an in-flight success without announcing recovery during cooldown', async () => {
    const primary = new SwitchModel('primary');
    const pending = Promise.withResolvers<DecisionResponse>();
    vi.spyOn(primary, 'evaluate')
      .mockReturnValueOnce(pending.promise)
      .mockRejectedValueOnce(
        new APIStatusError({ options: { statusCode: 429, retryAfter: '61' } }),
      );
    const [adapter, events] = fallback([primary, new SwitchModel('secondary')]);

    try {
      const inFlight = evaluate(adapter, { decisions: CHECK });
      expect((await evaluate(adapter, { decisions: CHECK })).model).toBe('secondary');

      const response = new DecisionResponse({
        model: 'primary',
        results: { check: new ProbabilityResult({ value: 0.9 }) },
      });
      pending.resolve(response);
      expect(await inFlight).toBe(response);
      expect(events).toEqual([['primary', false]]);
      expect(adapter.model).toBe('secondary');
    } finally {
      await adapter.aclose();
    }
  });

  it('uses the next eligible model for metadata when all are unavailable', async () => {
    const primary = new SwitchModel(
      'primary',
      new APIStatusError({ options: { statusCode: 429, retryAfter: '61' } }),
    );
    const secondary = new SwitchModel('secondary', new APIConnectionError({ message: 'down' }));
    const [adapter] = fallback([primary, secondary]);

    try {
      await expect(evaluate(adapter, { decisions: CHECK })).rejects.toThrow(
        'all decision models failed',
      );
      expect((await evaluate(adapter, { decisions: {} })).model).toBe('secondary');
    } finally {
      await adapter.aclose();
    }
  });

  it('checks recovery after a zero hint and respects the positive hint it receives', async () => {
    const primary = new SwitchModel('primary');
    const requests = vi
      .spyOn(primary, 'evaluate')
      .mockRejectedValueOnce(new APIStatusError({ options: { statusCode: 429, retryAfter: '0' } }))
      .mockRejectedValueOnce(new APIStatusError({ options: { statusCode: 429, retryAfter: '2' } }));
    const [adapter] = fallback([primary, new SwitchModel('secondary')]);

    try {
      expect((await evaluate(adapter, { decisions: CHECK })).model).toBe('secondary');
      expect(requests).toHaveBeenCalledTimes(2);
      expect((await evaluate(adapter, { decisions: CHECK })).model).toBe('secondary');
      expect(requests).toHaveBeenCalledTimes(2);
    } finally {
      await adapter.aclose();
    }
  });

  it('skips a failed model until it answers again', async () => {
    const primary = new SwitchModel('primary', new APIConnectionError({ message: 'down' }));
    const [adapter, events] = fallback([primary, new SwitchModel('secondary')], {
      retryIntervalMs: 1,
    });

    expect((await evaluate(adapter, { decisions: CHECK })).model).toBe('secondary');
    expect(events).toEqual([['primary', false]]);
    expect(adapter.model).toBe('secondary');

    await new Promise((resolve) => setTimeout(resolve, 10));
    primary.failure = undefined;
    expect((await evaluate(adapter, { decisions: CHECK })).model).toBe('secondary');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(events).toEqual([
      ['primary', false],
      ['primary', true],
    ]);
    expect((await evaluate(adapter, { decisions: CHECK })).model).toBe('primary');
    await adapter.aclose();
  });

  it('checks recovery again after a model throws synchronously', async () => {
    const primary = new SwitchModel('primary');
    const evaluatePrimary = primary.evaluate.bind(primary);
    const down = new APIConnectionError({ message: 'down' });
    const requests = vi
      .spyOn(primary, 'evaluate')
      .mockImplementationOnce(() => {
        throw down;
      })
      .mockImplementationOnce(() => {
        throw down;
      })
      .mockImplementation(evaluatePrimary);
    const [adapter, events] = fallback([primary, new SwitchModel('secondary')]);

    expect((await evaluate(adapter, { decisions: CHECK })).model).toBe('secondary');
    expect(requests).toHaveBeenCalledTimes(2);
    expect(events).toEqual([['primary', false]]);
    expect((await evaluate(adapter, { decisions: CHECK })).model).toBe('secondary');
    await vi.waitFor(() =>
      expect(events).toEqual([
        ['primary', false],
        ['primary', true],
      ]),
    );
    expect((await evaluate(adapter, { decisions: CHECK })).model).toBe('primary');
    await adapter.aclose();
  });

  it.each([
    new APIStatusError({ message: 'unauthorized', options: { statusCode: 401 } }),
    new Error('boom'),
  ])('moves on after any request failure', async (failure) => {
    const [adapter, events] = fallback([
      new SwitchModel('primary', failure),
      new SwitchModel('secondary'),
    ]);
    expect((await evaluate(adapter, { decisions: CHECK })).model).toBe('secondary');
    expect(events).toEqual([['primary', false]]);
    await adapter.aclose();
  });

  it('continues notifying listeners and trying models after a listener throws', async () => {
    const primary = new SwitchModel('primary', new Error('primary failed'));
    const backup = new SwitchModel('backup', new Error('backup failed'));
    const adapter = new DecisionModelFallbackAdapter({
      models: [primary, backup, new SwitchModel('healthy')],
    });
    const failedOnce = vi.fn(() => {
      throw new Error('availability listener failed');
    });
    const observed = vi.fn();
    adapter.once('decision_availability_changed', failedOnce);
    adapter.on('decision_availability_changed', observed);

    try {
      expect((await evaluate(adapter, { decisions: CHECK })).model).toBe('healthy');
      expect(failedOnce).toHaveBeenCalledTimes(1);
      expect(observed.mock.calls).toEqual([
        [{ model: primary, available: false }],
        [{ model: backup, available: false }],
      ]);
    } finally {
      await adapter.aclose();
    }
  });

  it('propagates TypeError from an availability listener before trying the backup', async () => {
    const backup = new SwitchModel('backup');
    const [adapter] = fallback([new SwitchModel('primary', new Error('down')), backup]);
    const error = new TypeError('invalid availability listener');
    adapter.on('decision_availability_changed', () => {
      throw error;
    });

    try {
      await expect(evaluate(adapter, { decisions: CHECK })).rejects.toBe(error);
      expect(backup.requests).toEqual([]);
    } finally {
      await adapter.aclose();
    }
  });

  it('records total failure on the adapter span and leaves cancellation unset', async () => {
    const originalProvider = tracer.getProvider();
    const exporter = new InMemorySpanExporter();
    const provider = new NodeTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    setTracerProvider(provider, { allowPii: true });
    const [adapter] = fallback([new SwitchModel('primary', new Error('down'))]);
    try {
      await expect(evaluate(adapter, { decisions: CHECK })).rejects.toBeInstanceOf(
        APIConnectionError,
      );
      const abortSignal = AbortSignal.abort(new Error('caller cancelled'));
      await expect(evaluate(adapter, { decisions: CHECK, abortSignal })).rejects.toBe(
        abortSignal.reason,
      );
      const spans = exporter
        .getFinishedSpans()
        .filter((span) => span.name === 'decision_fallback_adapter');
      expect(spans.map((span) => span.status.code)).toEqual([
        SpanStatusCode.ERROR,
        SpanStatusCode.UNSET,
      ]);
      expect(spans[0]?.events.map((event) => event.name)).toContain('exception');
      expect(spans[1]?.events).toEqual([]);
    } finally {
      await adapter.aclose();
      setTracerProvider(originalProvider);
      await provider.shutdown();
    }
  });

  it.each([
    [1000, {}],
    [50, { attemptTimeoutMs: 50 }],
  ] as const)('applies its own %i ms timeout to each model', async (expectedTimeout, options) => {
    const [adapter] = fallback(
      [new SwitchModel('primary', 'hang'), new SwitchModel('secondary')],
      options,
    );
    const started = performance.now();
    const response = await evaluate(adapter, {
      decisions: CHECK,
      connOptions: { maxRetry: 3, retryIntervalMs: 0, timeoutMs: 10_000 },
    });
    expect(response.model).toBe('secondary');
    expect(performance.now() - started).toBeGreaterThanOrEqual(expectedTimeout - 10);
    await adapter.aclose();
  });

  it('does not mark a model unavailable when the caller deadline wins', async () => {
    const secondary = new SwitchModel('secondary');
    const [adapter, events] = fallback([new SwitchModel('primary', 'hang'), secondary], {
      attemptTimeoutMs: 1000,
    });
    const controller = new AbortController();
    const reason = new Error('caller deadline');
    setTimeout(() => controller.abort(reason), 20);
    await expect(
      evaluate(adapter, { decisions: CHECK, abortSignal: controller.signal }),
    ).rejects.toBe(reason);
    expect(events).toEqual([]);
    expect(secondary.requests).toEqual([]);
  });

  it('starts no background check after close', async () => {
    const primary = new SwitchModel('primary', 'hang');
    const [adapter] = fallback([primary, new SwitchModel('secondary')], {
      attemptTimeoutMs: 50,
    });
    const request = evaluate(adapter, { decisions: CHECK });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await adapter.aclose();
    expect((await request).model).toBe('secondary');
    await new Promise((resolve) => setTimeout(resolve, 75));
    expect(primary.requests).toHaveLength(1);
  });

  it('cancels an in-flight recovery check on close', async () => {
    const primary = new SwitchModel('primary', 'hang');
    const requests = vi
      .spyOn(primary, 'evaluate')
      .mockRejectedValueOnce(new APIConnectionError({ message: 'down' }));
    const [adapter, events] = fallback([primary, new SwitchModel('secondary')]);

    expect((await evaluate(adapter, { decisions: CHECK })).model).toBe('secondary');
    expect(requests).toHaveBeenCalledTimes(2);
    const recoverySignal = requests.mock.calls[1]?.[0].abortSignal;
    expect(recoverySignal?.aborted).toBe(false);

    await adapter.aclose();
    expect(recoverySignal?.aborted).toBe(true);
    expect(events).toEqual([['primary', false]]);
  });

  it('retries every model once all are unavailable', async () => {
    const down = new APIConnectionError({ message: 'down' });
    const secondary = new SwitchModel('secondary', down);
    const [adapter, events] = fallback([new SwitchModel('primary', down), secondary]);

    await expect(evaluate(adapter, { decisions: CHECK })).rejects.toThrow(/primary.*secondary/);
    await new Promise((resolve) => setTimeout(resolve, 10));
    secondary.failure = undefined;
    expect((await evaluate(adapter, { decisions: CHECK })).model).toBe('secondary');
    expect(events).toEqual([
      ['primary', false],
      ['secondary', false],
      ['secondary', true],
    ]);
    await adapter.aclose();
  });

  it('returns partial errors from the answering model', async () => {
    const results = validResults();
    delete results.intent;
    const secondary = new SwitchModel('secondary');
    const [adapter, events] = fallback([
      new StaticModel(new DecisionResponse({ results, errors: { intent: 'declined' } })),
      secondary,
    ]);
    const response = await evaluate(adapter);
    expect(response.errors).toEqual({ intent: 'declined' });
    expect(secondary.requests).toEqual([]);
    expect(events).toEqual([]);
  });

  it('reports usage once per request', async () => {
    const [adapter] = fallback([new SwitchModel('primary'), new SwitchModel('secondary')]);
    const collected: DecisionMetrics[] = [];
    adapter.on('metrics_collected', (metrics) => collected.push(metrics));
    await evaluate(adapter, { decisions: CHECK });
    expect(collected).toHaveLength(1);
    expect(collected[0]?.metadata?.modelName).toBe('primary');
  });

  it('forwards metrics once per model instance and unsubscribes on close', async () => {
    const primary = new SwitchModel('primary');
    const [adapter] = fallback([primary, primary]);
    const collected = vi.fn();
    adapter.on('metrics_collected', collected);

    await evaluate(adapter, { decisions: CHECK });
    expect(collected).toHaveBeenCalledTimes(1);

    await adapter.aclose();
    await evaluate(primary, { decisions: CHECK });
    expect(collected).toHaveBeenCalledTimes(1);
  });

  it('keeps the configured model order when callers mutate the input array', async () => {
    const primary = new SwitchModel('primary');
    const secondary = new SwitchModel('secondary');
    const models = [primary, secondary];
    const [adapter] = fallback(models);
    models.reverse();

    expect(adapter.models).toEqual([primary, secondary]);
    expect(() => Array.prototype.pop.call(adapter.models)).toThrow(TypeError);
    expect(Reflect.set(adapter, 'models', [secondary])).toBe(false);
    expect((await evaluate(adapter, { decisions: CHECK })).model).toBe('primary');
    expect(primary.listenerCount('metrics_collected')).toBe(1);
    await adapter.aclose();
    expect(primary.listenerCount('metrics_collected')).toBe(0);
  });

  it('does not bring a model back for an empty batch', async () => {
    const primary = new SwitchModel('primary', new APIConnectionError({ message: 'down' }));
    const [adapter, events] = fallback([primary, new SwitchModel('secondary')]);
    await evaluate(adapter, { decisions: CHECK });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const response = await evaluate(adapter, { decisions: {} });
    expect(response).toBeInstanceOf(DecisionResponse);
    expect(response).toMatchObject({ results: {}, errors: {}, model: 'secondary' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(events).toEqual([['primary', false]]);
    await adapter.aclose();
  });

  it('supports only the kinds every model supports', async () => {
    const primary = new SwitchModel('primary', undefined, ['probability', 'choice']);
    const [adapter, events] = fallback([
      primary,
      new SwitchModel('secondary', undefined, ['score', 'probability']),
    ]);
    expect(adapter.capabilities.decisionKinds).toEqual(['probability']);
    await expect(evaluate(adapter, { decisions: { intent: QUESTIONS.intent! } })).rejects.toThrow(
      'does not support "choice"',
    );
    expect(primary.requests).toEqual([]);
    expect(events).toEqual([]);
  });

  it('requires models with a shared kind', () => {
    expect(() => new DecisionModelFallbackAdapter({ models: [] })).toThrow(
      'at least one decision model',
    );
    expect(
      () =>
        new DecisionModelFallbackAdapter({
          models: [
            new SwitchModel('a', undefined, ['choice']),
            new SwitchModel('b', undefined, ['score']),
          ],
        }),
    ).toThrow('share no decision kind');

    const audioOnly = new SwitchModel('audio', undefined, ['choice']);
    audioOnly.capabilities.inputModalities = ['audio'];
    expect(
      () =>
        new DecisionModelFallbackAdapter({
          models: [new SwitchModel('text', undefined, ['choice']), audioOnly],
        }),
    ).toThrow('take text input');
  });
});
