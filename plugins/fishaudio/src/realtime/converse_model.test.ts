// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  APIConnectionError,
  APIStatusError,
  type RealtimeModelError,
  type TimedString,
  llm,
  log,
  voice,
} from '@livekit/agents';
import { AudioFrame } from '@livekit/rtc-node';
import { decode, encode } from '@msgpack/msgpack';
import { EventEmitter } from 'node:events';
import type { ReadableStream } from 'node:stream/web';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ConverseModel,
  type ConverseModelOptions,
  ConverseSession,
  FRAME_BYTES,
  MAX_UNSENT_AUDIO_FRAMES,
  SAMPLE_RATE,
  splitUtf8,
  textRulesPrompt,
} from './converse_model.js';

const QUESTION = 'What time do you open?';
const ANSWER = 'We open at nine. Anything else?';
const HEARD = 'We open at nine.';
const UNHEARD = ' Anything else?';

type Frame = Record<string, unknown> & { type: string };

const response = (
  input: string,
  content: string,
  options: Partial<voice.testing.FakeLLMResponse> = {},
): voice.testing.FakeLLMResponse => ({ input, content, ttft: 0, duration: 0, ...options });

class Harness {
  readonly session: ConverseSession;
  readonly generations: llm.GenerationCreatedEvent[] = [];
  readonly transcripts: llm.InputTranscriptionCompleted[] = [];
  private sent: Frame[] = [];

  constructor(
    responses: voice.testing.FakeLLMResponse[] = [],
    options: Partial<ConverseModelOptions> = {},
  ) {
    const model = new ConverseModel({
      llm: new voice.testing.FakeLLM(responses),
      apiKey: 'test-key',
      ...options,
    });
    this.session = model.session();
    this.session._connected = true;
    this.session._send = (frame) => this.sent.push(frame);
    this.session.on('generation_created', (event) => this.generations.push(event));
    this.session.on('input_audio_transcription_completed', (event) => this.transcripts.push(event));
  }

  frames(): Frame[] {
    return this.sent.splice(0);
  }

  event(type: string, fields: Record<string, unknown> = {}): void {
    this.session._handleEvent({ type, seq: 0, ...fields });
  }

  eager(text = QUESTION, eagerId = 'e1'): void {
    this.event('turn.eager', { eager_id: eagerId, turn_id: 't0', text });
  }

  committed(
    text = QUESTION,
    options: { approvedEagerId?: string | null; turnId?: string; kind?: string } = {},
  ): void {
    this.event('turn.committed', {
      turn_id: options.turnId ?? 't0',
      text,
      kind: options.kind ?? 'turn',
      approved_eager_id: options.approvedEagerId === undefined ? 'e1' : options.approvedEagerId,
    });
  }

  done(replyId: string, heard: string, unheard = '', fields: Record<string, unknown> = {}): void {
    this.event('reply.done', {
      reply_id: replyId,
      heard_text: heard,
      unheard_text: unheard,
      status: 'completed',
      by: null,
      reason: null,
      ...fields,
    });
  }
}

const sessions: ConverseSession[] = [];

function makeHarness(
  responses: voice.testing.FakeLLMResponse[] = [],
  options: Partial<ConverseModelOptions> = {},
): Harness {
  const harness = new Harness(responses, options);
  sessions.push(harness.session);
  return harness;
}

async function settle(ms = 20): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function replyText(frames: Frame[]): string {
  return frames
    .filter((frame) => frame.type === 'reply.text')
    .map((frame) => String(frame.text))
    .join('');
}

async function collect<T>(readable: ReadableStream<T>): Promise<T[]> {
  const reader = readable.getReader();
  const values: T[] = [];
  while (true) {
    const result = await reader.read();
    if (result.done) return values;
    values.push(result.value as T);
  }
}

async function firstMessage(
  generation: llm.GenerationCreatedEvent,
): Promise<llm.MessageGeneration> {
  const result = await generation.messageStream.getReader().read();
  if (result.done) throw new Error('the generation has no message');
  return result.value as llm.MessageGeneration;
}

function silence(ms: number): Uint8Array {
  return new Uint8Array((SAMPLE_RATE * 2 * ms) / 1000);
}

function sound(ms: number): Uint8Array {
  const data = new Uint8Array((SAMPLE_RATE * 2 * ms) / 1000);
  data.fill(16);
  return data;
}

function callerAudio(durationMs: number, sample = 1): AudioFrame {
  const samples = (SAMPLE_RATE * durationMs) / 1000;
  return new AudioFrame(new Int16Array(samples).fill(sample), SAMPLE_RATE, 1, samples);
}

beforeEach(() => {
  vi.spyOn(ConverseSession.prototype, '_mainConnectionTask').mockResolvedValue();
});

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((session) => session.close()));
  vi.restoreAllMocks();
});

describe('turns', () => {
  it('writes an eager turn as a held reply', async () => {
    const harness = makeHarness([response(QUESTION, ANSWER)]);
    harness.eager();
    await settle();
    const frames = harness.frames();
    expect(replyText(frames)).toBe(ANSWER);
    expect(frames[0]?.for).toBe('e1');
    expect(frames.slice(1).every((frame) => frame.for === undefined)).toBe(true);
    expect(frames.at(-1)?.last).toBe(true);
    expect(harness.generations).toHaveLength(0);
    expect(harness.transcripts).toHaveLength(0);
  });

  it('hands a committed eager reply to the framework', async () => {
    const harness = makeHarness([response(QUESTION, ANSWER)]);
    harness.eager();
    await settle();
    harness.committed();
    expect(harness.generations).toHaveLength(1);
    expect(harness.generations[0]?.userInitiated).toBe(false);
    expect(harness.transcripts.at(-1)).toMatchObject({ isFinal: true, transcript: QUESTION });
    expect(harness.session.chatCtx.items.at(-1)).toMatchObject({ role: 'user' });
    expect((harness.session.chatCtx.items.at(-1) as llm.ChatMessage).textContent).toBe(QUESTION);
  });

  it('carries the user speech start timestamp', () => {
    const harness = makeHarness([response(QUESTION, ANSWER)]);
    harness.event('turn.speech_started', { turn_id: 't0' });
    const startedAt = harness.session._turnStartedAt.get('t0');
    harness.committed(QUESTION, { approvedEagerId: null });
    expect(harness.transcripts.at(-1)?.turnStartedAt).toBe(startedAt);
    expect(harness.session.chatCtx.items[0]?.createdAt).toBe(startedAt);
    expect(harness.session._turnStartedAt.size).toBe(0);
  });

  it('cancels a held reply when the turn resumes', async () => {
    const harness = makeHarness([response(QUESTION, ANSWER)]);
    harness.eager();
    await settle();
    const replyId = harness.frames()[0]?.reply_id;
    harness.event('turn.resumed', { eager_id: 'e1' });
    expect(harness.frames()).toEqual([{ type: 'reply.cancel', reply_id: replyId }]);
    expect(harness.generations).toHaveLength(0);
  });

  it('starts a new reply when a committed turn does not approve its eager reply', async () => {
    const harness = makeHarness([response(QUESTION, ANSWER)]);
    harness.eager('What time');
    await settle();
    harness.frames();
    harness.committed(QUESTION, { approvedEagerId: null });
    await settle();
    const frames = harness.frames();
    expect(replyText(frames)).toBe(ANSWER);
    expect(frames[0]?.for).toBeUndefined();
    expect(harness.generations).toHaveLength(1);
  });
});

describe('heard replies and interruption recovery', () => {
  it('keeps only what was heard from an interrupted reply', async () => {
    const harness = makeHarness([response(QUESTION, ANSWER)]);
    harness.eager();
    await settle();
    const replyId = String(harness.frames()[0]?.reply_id);
    harness.committed();
    const message = await firstMessage(harness.generations[0]!);
    harness.event('reply.started', { reply_id: replyId });
    harness.event('reply.progress', { reply_id: replyId, spoken_chars: 7 });
    harness.event('reply.interrupted', { reply_id: replyId, by: 'caller', heard_text: HEARD });
    harness.done(replyId, HEARD, UNHEARD, { status: 'interrupted', by: 'caller' });
    expect((await collect<string | TimedString>(message.textStream)).join('')).toBe(HEARD);
    const assistant = harness.session.chatCtx.items.at(-1) as llm.ChatMessage;
    expect(assistant.textContent).toBe(HEARD);
    expect(assistant.interrupted).toBe(true);
    expect(assistant.id).toBe(message.messageId);
  });

  it('picks up a reply cut by noise', async () => {
    const harness = makeHarness([response(QUESTION, ANSWER)]);
    harness.eager();
    await settle();
    const replyId = String(harness.frames()[0]?.reply_id);
    harness.committed();
    harness.event('reply.started', { reply_id: replyId });
    harness.done(replyId, HEARD, UNHEARD, { status: 'interrupted', by: 'caller' });
    harness.event('turn.dropped', { reason: 'nonuser' });
    expect(replyText(harness.frames())).toBe(UNHEARD);
    expect(harness.generations).toHaveLength(2);
  });

  it('does not pick a cut reply up after a real turn', async () => {
    const harness = makeHarness([response(QUESTION, ANSWER), response('Stop.', 'Sure.')]);
    harness.eager();
    await settle();
    const replyId = String(harness.frames()[0]?.reply_id);
    harness.committed();
    harness.done(replyId, HEARD, UNHEARD, { status: 'interrupted', by: 'caller' });
    harness.committed('Stop.', { approvedEagerId: null, turnId: 't1' });
    await settle();
    expect(replyText(harness.frames())).toBe('Sure.');
  });

  it('cancels an eager reply when its turn is dropped', async () => {
    const harness = makeHarness([response(QUESTION, ANSWER)]);
    harness.eager();
    await settle();
    const replyId = harness.frames()[0]?.reply_id;
    harness.event('turn.dropped', { reason: 'nonuser' });
    expect(harness.frames()).toEqual([{ type: 'reply.cancel', reply_id: replyId }]);
  });

  it('stops writing the first reply after a second cut', async () => {
    const harness = makeHarness([response(QUESTION, ANSWER, { duration: 30_000 })]);
    harness.committed(QUESTION, { approvedEagerId: null });
    await settle();
    const firstId = String(harness.frames()[0]?.reply_id);
    const first = harness.session._replies.get(firstId)!;
    harness.done(firstId, 'We open', ' at nine.', { status: 'interrupted', by: 'caller' });
    expect(first.llmTask?.done).toBe(false);
    await harness.session.say('One more thing.');
    await settle();
    const secondId = String(harness.frames()[0]?.reply_id);
    harness.done(secondId, 'One more', ' thing.', { status: 'interrupted', by: 'caller' });
    await settle();
    expect(first.llmTask?.cancelled).toBe(true);
    expect(harness.session._cut?.reply.id).toBe(secondId);
  });

  it('stops a resumed writer when a real turn arrives', async () => {
    const harness = makeHarness([
      response(QUESTION, ANSWER, { duration: 2_000 }),
      response('Stop.', 'Sure.'),
    ]);
    harness.eager();
    await settle();
    const firstId = String(harness.frames()[0]?.reply_id);
    const first = harness.session._replies.get(firstId)!;
    harness.committed();
    harness.done(firstId, HEARD, UNHEARD, { status: 'interrupted', by: 'caller' });
    harness.event('turn.dropped', { reason: 'nonuser' });
    const resumedId = harness.frames()[0]?.reply_id;
    harness.committed('Stop.', { approvedEagerId: null, turnId: 't1' });
    await settle(2_100);
    const frames = harness.frames();
    expect(frames[0]).toEqual({ type: 'reply.cancel', reply_id: resumedId });
    expect(replyText(frames)).toBe('Sure.');
    expect(first.llmTask?.cancelled).toBe(true);
  }, 4_000);

  it('continues a cut reply before its text source finishes', async () => {
    const harness = makeHarness();
    let release!: (value: string | undefined) => void;
    async function* writer() {
      yield ANSWER;
      const next = await new Promise<string | undefined>((resolve) => (release = resolve));
      if (next) yield next;
    }
    await harness.session.say(writer());
    await settle();
    const firstId = String(harness.frames()[0]?.reply_id);
    harness.done(firstId, HEARD, UNHEARD, { status: 'interrupted', by: 'caller' });
    harness.event('turn.dropped', { reason: 'nonuser' });
    const resumed = harness.frames();
    const resumedId = resumed[0]?.reply_id;
    expect(replyText(resumed)).toBe(UNHEARD);
    expect(resumed.at(-1)?.last).toBeUndefined();
    release(' We close at five.');
    await settle();
    const rest = harness.frames();
    expect(replyText(rest)).toBe(' We close at five.');
    expect(rest[0]?.reply_id).toBe(resumedId);
  });

  it('cancels a reply that has not spoken when a new turn arrives', async () => {
    const harness = makeHarness([
      response(QUESTION, ANSWER, { ttft: 2_000, duration: 2_000 }),
      response('And on Sunday?', 'Ten on Sunday.'),
    ]);
    harness.committed(QUESTION, { approvedEagerId: null });
    await settle();
    harness.committed('And on Sunday?', { approvedEagerId: null, turnId: 't1' });
    await settle();
    expect(replyText(harness.frames())).toBe('Ten on Sunday.');
  });
});

describe('tools and context', () => {
  it('does not run a tool call written after a cut', async () => {
    const harness = makeHarness([response(QUESTION, ANSWER), response('Stop.', 'Sure.')]);
    harness.eager();
    await settle();
    const replyId = String(harness.frames()[0]?.reply_id);
    const reply = harness.session._replies.get(replyId)!;
    harness.committed();
    harness.done(replyId, HEARD, UNHEARD, { status: 'interrupted', by: 'caller' });
    const call = llm.FunctionCall.create({ callId: 'c1', name: 'book', args: '{}' });
    const onToolCall = harness.session as unknown as {
      _onToolCall(reply: unknown, call: llm.FunctionCall): void;
    };
    onToolCall._onToolCall(reply, call);
    harness.committed('Stop.', { approvedEagerId: null, turnId: 't1' });
    await settle();
    expect(harness.session.chatCtx.items.every((item) => item.type !== 'function_call')).toBe(true);
  });

  it('waits to expose an eager tool call until the turn commits', async () => {
    const harness = makeHarness([
      response(QUESTION, '', { toolCalls: [{ name: 'add_item', args: { item: 'tea' } }] }),
    ]);
    harness.eager();
    await settle();
    expect(harness.generations).toHaveLength(0);
    harness.committed();
    const calls = await collect<llm.FunctionCall>(harness.generations[0]!.functionStream);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.name).toBe('add_item');
    expect(harness.session.chatCtx.items.at(-1)?.type).toBe('function_call');
  });

  it('never runs the tool call of a resumed eager turn', async () => {
    const harness = makeHarness([
      response(QUESTION, '', { toolCalls: [{ name: 'add_item', args: {} }] }),
    ]);
    harness.eager();
    await settle();
    harness.event('turn.resumed', { eager_id: 'e1' });
    expect(harness.generations).toHaveLength(0);
    expect(harness.session.chatCtx.items).toHaveLength(0);
  });

  it('places spoken words before their tool call in history', async () => {
    const harness = makeHarness([
      response(QUESTION, 'Let me check.', { toolCalls: [{ name: 'weather', args: {} }] }),
    ]);
    harness.committed(QUESTION, { approvedEagerId: null });
    await settle();
    const frames = harness.frames();
    const replyId = String(frames[0]?.reply_id);
    expect(frames.filter((frame) => frame.flush)).toHaveLength(1);
    harness.event('reply.started', { reply_id: replyId });
    harness.session._onAudio(sound(100));
    harness.done(replyId, 'Let me check.');
    expect(harness.session.chatCtx.items.map((item) => item.type)).toEqual([
      'message',
      'message',
      'function_call',
    ]);
  });

  it('cancels a speculative reply when the context changes', async () => {
    const harness = makeHarness([response(QUESTION, 'Written without the tool result.')]);
    harness.eager();
    await settle();
    const heldId = harness.frames()[0]?.reply_id;
    const context = llm.ChatContext.empty();
    context.addMessage({ role: 'assistant', content: 'It is twelve degrees.' });
    await harness.session.updateChatCtx(context);
    expect(harness.frames()).toContainEqual({ type: 'reply.cancel', reply_id: heldId });
  });

  it('generates a reply to a tool result', async () => {
    const harness = makeHarness([response('12 degrees', 'It is twelve degrees.')]);
    const context = llm.ChatContext.empty();
    context.addMessage({ role: 'user', content: 'Weather?' });
    context.items.push(llm.FunctionCall.create({ callId: 'c1', name: 'weather', args: '{}' }));
    context.items.push(
      llm.FunctionCallOutput.create({
        callId: 'c1',
        name: 'weather',
        output: '12 degrees',
        isError: false,
      }),
    );
    await harness.session.updateChatCtx(context);
    const generation = await harness.session.generateReply();
    await settle();
    expect(generation.userInitiated).toBe(true);
    expect(replyText(harness.frames())).toBe('It is twelve degrees.');
  });
});

describe('asides and audio', () => {
  it('does not answer an aside by default', async () => {
    const harness = makeHarness([response(QUESTION, ANSWER), response('Is it far?', 'Not far.')]);
    harness.eager();
    await settle();
    const replyId = String(harness.frames()[0]?.reply_id);
    harness.committed();
    harness.event('reply.started', { reply_id: replyId });
    harness.session._onAudio(sound(40));
    harness.committed('Is it far?', { approvedEagerId: null, turnId: 't1', kind: 'aside' });
    harness.done(replyId, ANSWER);
    await settle();
    expect(harness.frames()).toHaveLength(0);
    expect(harness.generations).toHaveLength(1);
  });

  it('answers an aside after the reply when configured', async () => {
    const harness = makeHarness([response(QUESTION, ANSWER), response('Is it far?', 'Not far.')], {
      answerAsides: true,
    });
    harness.eager();
    await settle();
    const replyId = String(harness.frames()[0]?.reply_id);
    harness.committed();
    harness.event('reply.started', { reply_id: replyId });
    harness.session._onAudio(sound(40));
    harness.committed('Is it far?', { approvedEagerId: null, turnId: 't1', kind: 'aside' });
    harness.done(replyId, ANSWER);
    await settle(200);
    expect(replyText(harness.frames())).toBe('Not far.');
    expect(harness.transcripts.at(-1)?.transcript).toBe('Is it far?');
  });

  it('ignores a backchannel over a reply', async () => {
    const harness = makeHarness([response(QUESTION, ANSWER)]);
    harness.eager();
    await settle();
    const replyId = String(harness.frames()[0]?.reply_id);
    harness.committed();
    harness.event('reply.started', { reply_id: replyId });
    harness.event('turn.backchannel', { text: 'Mm-hmm.' });
    harness.committed('Mm-hmm.', { approvedEagerId: null, turnId: 't1', kind: 'aside' });
    harness.done(replyId, ANSWER);
    await settle();
    expect(harness.frames()).toHaveLength(0);
    expect(harness.generations).toHaveLength(1);
  });

  it('ends reply audio shortly after its speech', async () => {
    const harness = makeHarness([response(QUESTION, ANSWER)]);
    harness.eager();
    await settle();
    const replyId = String(harness.frames()[0]?.reply_id);
    harness.committed();
    const message = await firstMessage(harness.generations[0]!);
    harness.session._onAudio(silence(40));
    harness.event('reply.started', { reply_id: replyId });
    harness.session._onAudio(sound(40));
    harness.session._onAudio(silence(40));
    harness.session._onAudio(sound(40));
    for (let index = 0; index < 10; index++) harness.session._onAudio(silence(100));
    harness.done(replyId, ANSWER);
    const durations = (await collect<AudioFrame>(message.audioStream)).map(
      (frame) => (frame.samplesPerChannel / frame.sampleRate) * 1000,
    );
    expect(durations).toEqual([200, 40, 40, 40, 100, 100, 100]);
  });

  it('does not play voice sound before a pending reply after it', async () => {
    const harness = makeHarness([response('Greet.', 'Hi.', { ttft: 100, duration: 100 })]);
    const context = llm.ChatContext.empty();
    context.addMessage({ role: 'user', content: 'Greet.' });
    await harness.session.updateChatCtx(context);
    await harness.session.generateReply();
    harness.session._onAudio(sound(40));
    expect(harness.generations).toHaveLength(1);
  });

  it('plays voice sound between replies as an audio-only generation', async () => {
    const harness = makeHarness();
    harness.session._onAudio(silence(100));
    expect(harness.generations).toHaveLength(0);
    harness.session._onAudio(sound(40));
    expect(harness.generations).toHaveLength(1);
    const message = await firstMessage(harness.generations[0]!);
    expect(await message.modalities).toEqual(['audio']);
    for (let index = 0; index < 10; index++) harness.session._onAudio(silence(40));
    expect((await collect<AudioFrame>(message.audioStream)).length).toBeGreaterThan(0);
    expect(await collect<string | TimedString>(message.textStream)).toEqual([]);
  });

  it('cancels an exposed reply and drops its remaining audio', async () => {
    const harness = makeHarness([response(QUESTION, ANSWER)]);
    harness.eager();
    await settle();
    const replyId = String(harness.frames()[0]?.reply_id);
    harness.committed();
    harness.event('reply.started', { reply_id: replyId });
    await harness.session.interrupt();
    expect(harness.frames()).toEqual([{ type: 'reply.cancel', reply_id: replyId }]);
    harness.session._onAudio(sound(40));
    expect(harness.generations).toHaveLength(1);
  });

  it('resamples pushed audio to the session rate', () => {
    const harness = makeHarness();
    const frame = new AudioFrame(new Int16Array(4_800), 48_000, 1, 4_800);
    harness.session.pushAudio(frame);
    harness.session.pushAudio(frame);
    const bufferedMs = (harness.session._inputBuffer.length / 2 / SAMPLE_RATE) * 1000;
    expect(bufferedMs).toBeGreaterThanOrEqual(150);
    expect(bufferedMs).toBeLessThanOrEqual(200);
  });

  it('bounds caller audio buffering and clears it when a session starts', () => {
    const harness = makeHarness();
    for (let index = 0; index < 20; index++) harness.session.pushAudio(callerAudio(100));
    expect((harness.session._inputBuffer.length / 2 / SAMPLE_RATE) * 1000).toBe(300);
    harness.event('session.started', { session_id: 's1', limits: {}, text_rules: {} });
    expect(harness.session._inputBuffer).toHaveLength(0);
  });

  it('catches up caller audio that arrived late', () => {
    const harness = makeHarness();
    const zero = Buffer.alloc(FRAME_BYTES);
    for (let index = 0; index < 3; index++) {
      expect(harness.session._takeCallerAudio()).toEqual([zero]);
    }
    harness.session.pushAudio(callerAudio(60));
    let sent = 0;
    for (let index = 0; index < 100; index++) {
      harness.session.pushAudio(callerAudio(20));
      sent += harness.session._takeCallerAudio().length;
    }
    expect(sent).toBe(102);
    expect(harness.session._inputBuffer).toHaveLength(FRAME_BYTES);
  });

  it('sends caller audio delivered in large frames without gaps', () => {
    const harness = makeHarness();
    const zero = Buffer.alloc(FRAME_BYTES);
    let gaps = 0;
    for (let tick = 0; tick < 500; tick++) {
      if (tick % 5 === 0 || tick % 5 === 3) harness.session.pushAudio(callerAudio(50));
      for (const frame of harness.session._takeCallerAudio()) {
        if (frame.equals(zero) && tick >= 5) gaps++;
      }
    }
    expect(gaps).toBe(0);
    expect(harness.session._inputBuffer.length).toBeLessThanOrEqual(3 * FRAME_BYTES);
  });

  it('stops a resumed reply writer when Fish stops it early', async () => {
    const harness = makeHarness();
    async function* writer() {
      yield ANSWER;
      await new Promise(() => {});
    }
    await harness.session.say(writer());
    await settle();
    const firstId = String(harness.frames()[0]?.reply_id);
    const first = harness.session._replies.get(firstId)!;
    harness.done(firstId, HEARD, UNHEARD, { status: 'interrupted', by: 'caller' });
    harness.event('turn.dropped', { reason: 'nonuser' });
    const resumedId = String(harness.frames()[0]?.reply_id);
    harness.done(resumedId, ' Anything', ' else?', { status: 'partial' });
    await settle();
    expect(harness.frames()).toHaveLength(0);
    expect(first.llmTask?.cancelled).toBe(true);
  });

  it('warns that committing audio has no effect', async () => {
    const warn = vi.spyOn(log(), 'warn');
    await makeHarness().session.commitAudio();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('commitUserTurn() has no effect'));
  });
});

describe('say, options, and context updates', () => {
  it('speaks say text exactly as given', async () => {
    const harness = makeHarness();
    const generation = await harness.session.say('Please hold.');
    await settle();
    expect(generation.userInitiated).toBe(true);
    const frames = harness.frames();
    expect(replyText(frames)).toBe('Please hold.');
    expect(frames.at(-1)?.last).toBe(true);
  });

  it('finishes say when its text source fails', async () => {
    const harness = makeHarness();
    const errors: RealtimeModelError[] = [];
    harness.session.on('error', (error) => errors.push(error));
    async function* text() {
      yield 'Please ';
      throw new Error('the text source broke');
    }
    await harness.session.say(text());
    await settle();
    const frames = harness.frames();
    expect(replyText(frames)).toBe('Please ');
    expect(frames.at(-1)?.last).toBe(true);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.recoverable).toBe(true);
  });

  it('follows per-reply instructions', async () => {
    const harness = makeHarness([response('instructions:Greet the user.', 'Hello there.')]);
    await harness.session.updateInstructions('You are a baker.');
    await harness.session.generateReply('\ninstructions:Greet the user.');
    await settle();
    expect(replyText(harness.frames())).toBe('Hello there.');
  });

  it('keeps newly added items missing from a stale framework update', async () => {
    const harness = makeHarness([response(QUESTION, ANSWER)]);
    harness.eager();
    await settle();
    const replyId = String(harness.frames()[0]?.reply_id);
    harness.committed();
    harness.done(replyId, ANSWER);
    const stale = llm.ChatContext.empty();
    stale.items.push(harness.session.chatCtx.items[0]!);
    await harness.session.updateChatCtx(stale);
    expect(harness.session.chatCtx.items.map((item) => (item as llm.ChatMessage).role)).toEqual([
      'user',
      'assistant',
    ]);
    await harness.session.updateChatCtx(harness.session.chatCtx);
    await harness.session.updateChatCtx(stale);
    expect(harness.session.chatCtx.items).toHaveLength(1);
  });

  it('keeps system messages in context updates', async () => {
    const harness = makeHarness();
    const context = llm.ChatContext.empty();
    context.addMessage({ role: 'system', content: 'The caller is a returning customer.' });
    await harness.session.updateChatCtx(context);
    expect((harness.session.chatCtx.items[0] as llm.ChatMessage).role).toBe('system');
  });

  it('drops unacknowledged turns when a new agent replaces the conversation', async () => {
    const harness = makeHarness([response(QUESTION, ANSWER)]);
    harness.eager();
    await settle();
    const replyId = String(harness.frames()[0]?.reply_id);
    harness.committed();
    harness.done(replyId, ANSWER);
    await harness.session._updateSession(undefined, llm.ChatContext.empty());
    expect(harness.session.chatCtx.items).toHaveLength(0);
  });

  it('replaces the conversation without keeping recent old items', async () => {
    const harness = makeHarness([response(QUESTION, ANSWER)]);
    harness.eager();
    await settle();
    const replyId = String(harness.frames()[0]?.reply_id);
    harness.committed();
    harness.done(replyId, ANSWER);
    await harness.session.updateChatCtx(harness.session.chatCtx);
    const fresh = llm.ChatContext.empty();
    fresh.addMessage({ role: 'assistant', content: 'You are through to billing.' });
    await harness.session.updateChatCtx(fresh);
    expect(harness.session.chatCtx.items).toHaveLength(1);
    expect((harness.session.chatCtx.items[0] as llm.ChatMessage).textContent).toBe(
      'You are through to billing.',
    );
  });

  it('allows a summary to drop expired turns', async () => {
    const harness = makeHarness();
    const old = llm.ChatMessage.create({
      role: 'user',
      content: QUESTION,
      createdAt: Date.now() - 10_000,
    });
    harness.session._chatCtx.insert(old);
    harness.session._unackedItems.set(old.id, Date.now() - 10_000);
    const summary = llm.ChatContext.empty();
    summary.addMessage({ role: 'assistant', content: 'They asked about opening hours.' });
    await harness.session.updateChatCtx(summary);
    expect(harness.session.chatCtx.items).toHaveLength(1);
    expect((harness.session.chatCtx.items[0] as llm.ChatMessage).textContent).toBe(
      'They asked about opening hours.',
    );
  });

  it('builds the session start frame', () => {
    const harness = makeHarness([], { voice: 'voice-id', ownSpeech: 'quiet', eagerTurns: false });
    expect(harness.session._sessionStartFrame()).toMatchObject({
      type: 'session.start',
      voice: { reference_id: 'voice-id' },
      audio: { sample_rate: SAMPLE_RATE },
      turns: { eager: false, speech_started: true },
      own_speech: 'quiet',
    });
    expect(harness.session._sessionStartFrame().backchannel).toBeUndefined();
  });

  it('carries backchannel strength in the start frame', () => {
    expect(makeHarness([], { backchannelStrength: 2 }).session._sessionStartFrame()).toMatchObject({
      backchannel: { strength: 2 },
    });
  });

  it('carries language in the start frame', () => {
    expect(makeHarness([], { language: 'de' }).session._sessionStartFrame().language).toBe('de');
  });

  it('leaves language to Fish Audio when unset', () => {
    expect(makeHarness().session._sessionStartFrame().language).toBeUndefined();
  });

  it('queues a reply written before session start and sends it after start', async () => {
    const harness = makeHarness();
    harness.session._connected = false;
    const sent: Frame[] = [];
    harness.session._send = ConverseSession.prototype._send.bind(harness.session);
    await harness.session.say('Hello.');
    await settle();
    expect(harness.session._pendingFrames.length).toBeGreaterThan(0);
    harness.session._send = (frame) => sent.push(frame);
    harness.event('session.started', { session_id: 's1', limits: {}, text_rules: {} });
    expect(replyText(sent)).toBe('Hello.');
  });
});

describe('model validation and helpers', () => {
  it('rejects out-of-range backchannel strength', () => {
    expect(
      () =>
        new ConverseModel({
          llm: new voice.testing.FakeLLM(),
          apiKey: 'test',
          backchannelStrength: 11,
        }),
    ).toThrow('backchannelStrength');
  });

  it('rejects out-of-range playback delay', () => {
    expect(
      () =>
        new ConverseModel({
          llm: new voice.testing.FakeLLM(),
          apiKey: 'test',
          playbackDelay: 2_001,
        }),
    ).toThrow('playbackDelay');
  });

  it('is named after Live 3', () => {
    expect(new ConverseModel({ llm: new voice.testing.FakeLLM(), apiKey: 'test' }).model).toBe(
      'live-3',
    );
  });

  it('splits UTF-8 without crossing the byte limit', () => {
    const pieces = splitUtf8('héllo wörld', 4);
    expect(pieces.join('')).toBe('héllo wörld');
    expect(pieces.every((piece) => Buffer.byteLength(piece) <= 4)).toBe(true);
  });

  it('turns Fish Audio text rules into a prompt', () => {
    const prompt = textRulesPrompt({ numbers: 'spoken', ack_in_t: false, avoid: ['colon'] });
    expect(prompt).toContain('spoken words');
    expect(prompt).toContain('acknowledgement');
    expect(prompt).toContain('colon');
    expect(prompt).not.toContain('semicolons');
  });
});

describe('connection recovery', () => {
  it('does not pile caller audio up behind a stalled connection', async () => {
    class StalledWebSocket extends EventEmitter {
      sent: Frame[] = [];

      send(data: Uint8Array, callback: (error?: Error) => void): void {
        const frame = decode(data) as Frame;
        if (frame.type === 'audio') return;
        this.sent.push(frame);
        callback();
        queueMicrotask(() =>
          this.emit(
            'message',
            encode({ type: 'session.started', session_id: 's1', limits: {}, text_rules: {} }),
          ),
        );
      }

      close(): void {
        this.emit('close', 1000);
      }
    }

    const harness = makeHarness();
    vi.restoreAllMocks();
    const socket = new StalledWebSocket();
    harness.session._connectWebSocket = async () => socket as never;
    const controller = new AbortController();
    const running = harness.session._runConnection(controller.signal);
    await settle(400);
    expect(harness.session._unsentAudioFrames).toBe(MAX_UNSENT_AUDIO_FRAMES);
    controller.abort();
    await expect(running).rejects.toThrow();
  });

  it('survives any number of stable dropped connections', async () => {
    const harness = makeHarness([], {
      connOptions: { maxRetry: 2, retryIntervalMs: 1, timeoutMs: 100 },
    });
    vi.restoreAllMocks();
    const controller = new AbortController();
    let connections = 0;
    const errors: RealtimeModelError[] = [];
    const reconnects: object[] = [];
    harness.session.on('error', (event) => errors.push(event));
    harness.session.on('session_reconnected', (event) => reconnects.push(event));
    harness.session._runConnection = async () => {
      connections++;
      harness.event('session.started', { session_id: `s${connections}` });
      harness.session._sessionStartedAt = Date.now() - 6_000;
      if (connections > 5) controller.abort();
      throw new APIConnectionError({ message: 'Fish Audio closed the session' });
    };
    await harness.session._mainConnectionTask(controller.signal);
    expect(connections).toBeGreaterThan(4);
    expect(errors.every((error) => error.recoverable)).toBe(true);
    expect(reconnects).toHaveLength(connections - 1);
  });

  it('does not retry a session that ends immediately forever', async () => {
    const harness = makeHarness([], {
      connOptions: { maxRetry: 2, retryIntervalMs: 1, timeoutMs: 100 },
    });
    vi.restoreAllMocks();
    let connections = 0;
    const errors: RealtimeModelError[] = [];
    harness.session.on('error', (event) => errors.push(event));
    harness.session._runConnection = async () => {
      connections++;
      harness.event('session.started', { session_id: `s${connections}` });
      harness.event('error', {
        code: 'internal',
        message: 'boom',
        recoverable: false,
      });
      throw new APIConnectionError({ message: 'Fish Audio closed the session' });
    };
    await harness.session._mainConnectionTask(new AbortController().signal);
    expect(connections).toBe(3);
    expect(errors.at(-1)?.recoverable).toBe(false);
    await expect(harness.session.say('Still there?')).rejects.toThrow(llm.RealtimeError);
  });

  it('fails permanently when Fish Audio refuses the session', async () => {
    const harness = makeHarness([], {
      connOptions: { maxRetry: 2, retryIntervalMs: 1, timeoutMs: 100 },
    });
    vi.restoreAllMocks();
    const errors: RealtimeModelError[] = [];
    harness.session.on('error', (event) => errors.push(event));
    harness.session._runConnection = async () => {
      throw new APIStatusError({
        message: 'Fish Audio refused the session',
        options: { statusCode: 4400, retryable: false },
      });
    };
    const connection = harness.session._mainConnectionTask(new AbortController().signal);
    const greeting = harness.session.say('Hello.');
    await connection;
    expect(errors).toHaveLength(1);
    expect(errors[0]?.recoverable).toBe(false);
    await expect(harness.session.say('Still there?')).rejects.toThrow(llm.RealtimeError);
    const messages = await collect((await greeting).messageStream);
    expect(messages).toHaveLength(1);
    expect(await collect(messages[0]!.textStream)).toEqual([]);
    expect(await collect(messages[0]!.audioStream)).toEqual([]);
  });
});
