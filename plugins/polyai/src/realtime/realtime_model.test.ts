// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { Task, llm } from '@livekit/agents';
import { type realtime } from '@livekit/agents-plugin-openai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  DEFAULT_BASE_URL,
  DEFAULT_MODEL,
  RealtimeModel,
  RealtimeSession,
} from './realtime_model.js';

const KEY = 'poly-test-key';
const capturedEvents = new WeakMap<TestSession, realtime.ClientEvent[]>();

class TestSession extends RealtimeSession {
  override sendEvent(event: realtime.ClientEvent): void {
    event = this.prepareEvent(event);
    const events = capturedEvents.get(this) ?? [];
    events.push(event);
    capturedEvents.set(this, events);
  }

  queued(): realtime.ClientEvent[] {
    return capturedEvents.get(this)?.splice(0) ?? [];
  }

  sessionUpdate(): realtime.SessionUpdateEvent {
    return this.createSessionUpdateEvent();
  }

  toolsUpdate(tools: llm.ToolContext): realtime.SessionUpdateEvent {
    return this.createToolsUpdateEvent(tools);
  }

  setToolChoice(toolChoice: llm.ToolChoice): void {
    (this.realtimeOptions as { toolChoice?: llm.ToolChoice }).toolChoice = toolChoice;
  }
}

type ModelInternals = {
  _options: {
    apiKey?: string;
    baseURL: string;
    voice: string;
    modalities: string[];
    isAzure: boolean;
    apiVersion?: string;
    toolChoice?: llm.ToolChoice;
  };
};

function options(model: RealtimeModel): ModelInternals['_options'] {
  return (model as unknown as ModelInternals)._options;
}

function session(modelOptions: ConstructorParameters<typeof RealtimeModel>[0] = {}): TestSession {
  return new TestSession(new RealtimeModel({ apiKey: KEY, ...modelOptions }));
}

function tool(name: string, withHoldLine: boolean = false): llm.ToolContextEntry {
  return llm.tool({
    name,
    description: 'Look up an order.',
    parameters: withHoldLine
      ? z.object({ orderNumber: z.string(), holdLine: z.string() })
      : z.object({ orderNumber: z.string() }),
    execute: async () => 'shipped',
  });
}

function toolUpdates(events: realtime.ClientEvent[]): realtime.Tool[][] {
  return events
    .filter(
      (event): event is realtime.SessionUpdateEvent =>
        event.type === 'session.update' && event.session.tools !== undefined,
    )
    .map((event) => event.session.tools ?? []);
}

describe('PolyAI realtime model', () => {
  beforeEach(() => {
    vi.spyOn(Task, 'from').mockReturnValue({
      cancel: vi.fn(),
      done: true,
      result: Promise.resolve(undefined),
    } as unknown as Task<void>);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('requires an API key', () => {
    vi.stubEnv('POLY_API_KEY', '');
    expect(() => new RealtimeModel()).toThrow('POLY_API_KEY');
  });

  it('uses PolyAI defaults', () => {
    vi.stubEnv('POLY_API_KEY', KEY);
    const model = new RealtimeModel();
    expect(options(model)).toMatchObject({
      apiKey: KEY,
      baseURL: DEFAULT_BASE_URL,
      modalities: ['audio'],
    });
    expect(model.model).toBe(DEFAULT_MODEL);
    expect(model.provider).toBe('PolyAI');
    expect(model.capabilities.perResponseToolChoice).toBe(false);
  });

  it('reads a regional URL from the environment', () => {
    vi.stubEnv('POLY_API_KEY', KEY);
    vi.stubEnv('DIALOG_REALTIME_URL', 'wss://api.us.poly.ai/v1/realtime');
    expect(options(new RealtimeModel()).baseURL).toBe('wss://api.us.poly.ai/v1/realtime');
  });

  it('rejects interrupt_response false', () => {
    expect(
      () =>
        new RealtimeModel({
          apiKey: KEY,
          turnDetection: { type: 'server_vad', interrupt_response: false },
        }),
    ).toThrow('interruptResponse=false');
  });

  it('carries PolyAI session fields', () => {
    const target = session({
      knowledge: [
        { name: 'Hours', content: '9 to 5' },
        { name: 'Returns', content: '30 days', actions: 'Offer a label.' },
      ],
      responseLanguage: 'es',
      firstMessage: 'Hello, this is Ivy.',
    });
    const body = target.queued()[0] as realtime.SessionUpdateEvent;
    expect(body.type).toBe('session.update');
    expect(body.session).toMatchObject({
      model: DEFAULT_MODEL,
      poly_knowledge: [
        { name: 'Hours', content: '9 to 5' },
        { name: 'Returns', content: '30 days', actions: 'Offer a label.' },
      ],
      poly_response_language: 'es',
      poly_first_assistant_message: 'Hello, this is Ivy.',
    });
  });

  it('leaves voice unset by default', () => {
    const defaultUpdate = session().queued()[0] as realtime.SessionUpdateEvent;
    expect(defaultUpdate.session.audio?.output).not.toHaveProperty('voice');
  });

  it('sends voice when given', () => {
    const voiceUpdate = session({ voice: 'cartesia-voice-id' }).queued()[0] as
      | realtime.SessionUpdateEvent
      | undefined;
    expect(voiceUpdate?.session.audio?.output?.voice).toBe('cartesia-voice-id');
  });

  it('adds poly_speech and poly_spoken to tools', () => {
    const target = session({
      toolSpeech: { log_call: 'none' },
      spokenArguments: { look_up_order: 'holdLine' },
    });
    const event = target.toolsUpdate(
      new llm.ToolContext([tool('look_up_order', true), tool('log_call')]),
    );
    const tools = Object.fromEntries(
      (event.session.tools ?? []).map((entry) => [entry.name, entry]),
    );
    expect(tools.look_up_order).toMatchObject({
      parameters: { properties: { holdLine: { poly_spoken: true } } },
    });
    expect(tools.look_up_order).not.toHaveProperty('poly_speech');
    expect(tools.log_call).toMatchObject({ poly_speech: 'none' });
  });

  it('drops per-reply tools and tool choice', async () => {
    const target = session();
    target.queued();
    const abort = new AbortController();
    const reply = target.generateReply('Be brief.', {
      signal: abort.signal,
      toolChoice: 'none',
      tools: new llm.ToolContext([tool('look_up_order')]),
    });
    const event = target.queued()[0] as realtime.ResponseCreateEvent;
    expect(event.response).toMatchObject({ instructions: 'Be brief.' });
    expect(event.response).not.toHaveProperty('tool_choice');
    expect(event.response).not.toHaveProperty('tools');
    abort.abort();
    await expect(reply).rejects.toThrow('aborted');
  });

  it('rejects a tool configured for both speech options', () => {
    expect(
      () =>
        new RealtimeModel({
          apiKey: KEY,
          toolSpeech: { look_up_order: 'required' },
          spokenArguments: { look_up_order: 'holdLine' },
        }),
    ).toThrow('look_up_order');
  });

  it('does not switch to Azure from the OpenAI environment', () => {
    vi.stubEnv('OPENAI_API_VERSION', '2025-04-01-preview');
    const model = new RealtimeModel({ apiKey: KEY });
    expect(options(model).isAzure).toBe(false);
    expect(options(model).apiVersion).toBeUndefined();
    expect(session().sessionUpdate().session.type).toBe('realtime');
  });

  it('sends the first message only in the first update', () => {
    const target = session({ firstMessage: 'Hello.', responseLanguage: 'es' });
    const first = target.queued()[0] as realtime.SessionUpdateEvent;
    const reconnect = target.sessionUpdate();
    expect(first.session).toMatchObject({ poly_first_assistant_message: 'Hello.' });
    expect(reconnect.session).not.toHaveProperty('poly_first_assistant_message');
    expect(reconnect.session).toMatchObject({ poly_response_language: 'es' });
  });

  it('includes PolyAI fields in the first update from the real constructor', () => {
    const target = session({ firstMessage: 'Hello, this is Ivy.' });
    const first = target.queued()[0] as realtime.SessionUpdateEvent;
    expect(first.session).toMatchObject({
      poly_first_assistant_message: 'Hello, this is Ivy.',
    });
    expect(first.session.audio?.output).not.toHaveProperty('voice');
    expect(target.sessionUpdate().session).not.toHaveProperty('poly_first_assistant_message');
  });

  it('never includes a rejected tool choice in a full session update', () => {
    const target = session();
    target.setToolChoice('none');
    expect([undefined, 'auto']).toContain(target.sessionUpdate().session.tool_choice);
  });

  it('hides tools for none until the choice changes', async () => {
    const target = session();
    target.queued();
    await target.updateTools(new llm.ToolContext([tool('look_up_order')]));
    target.queued();

    target.updateOptions({ toolChoice: 'none' });
    target.updateOptions({ toolChoice: 'none' });
    target.updateOptions({ toolChoice: 'auto' });
    target.updateOptions({ toolChoice: 'required' });

    const updates = toolUpdates(target.queued());
    expect(updates.map((tools) => tools.map((entry) => entry.name))).toEqual([
      [],
      ['look_up_order'],
    ]);
  });

  it('restores tools after the tool-call limit follow-up', async () => {
    const target = session();
    target.queued();
    await target.updateTools(new llm.ToolContext([tool('look_up_order')]));
    target.queued();

    target.updateOptions({ toolChoice: 'none' });
    target.updateOptions({ toolChoice: undefined });

    expect(toolUpdates(target.queued()).map((tools) => tools.map((entry) => entry.name))).toEqual([
      [],
      ['look_up_order'],
    ]);
  });

  it('keeps a voice set on the session for reconnects', () => {
    const target = session();
    target.queued();
    target.updateOptions({ voice: 'cartesia-voice-id' });
    expect(target.sessionUpdate().session.audio?.output?.voice).toBe('cartesia-voice-id');
  });

  it('passes a voice set on the model to new sessions', () => {
    const model = new RealtimeModel({ apiKey: KEY });
    model.updateOptions({ voice: 'cartesia-voice-id' });
    const target = new TestSession(model);
    const first = target.queued()[0] as realtime.SessionUpdateEvent;
    expect(first.session.audio?.output?.voice).toBe('cartesia-voice-id');
  });

  it('keeps per-reply tools hidden while tool choice is none', async () => {
    const target = session();
    target.queued();
    await target.updateTools(new llm.ToolContext([tool('look_up_order')]));
    target.queued();

    target.updateOptions({ toolChoice: 'none' });
    await target.updateTools(new llm.ToolContext([tool('look_up_order'), tool('cancel_order')]));
    target.updateOptions({ toolChoice: null });
    await target.updateTools(new llm.ToolContext([tool('look_up_order')]));

    expect(toolUpdates(target.queued()).map((tools) => tools.map((entry) => entry.name))).toEqual([
      [],
      [],
      ['look_up_order', 'cancel_order'],
      ['look_up_order'],
    ]);
  });

  it('restores hidden tools for any non-none choice', async () => {
    const target = session();
    target.queued();
    await target.updateTools(new llm.ToolContext([tool('look_up_order')]));
    target.queued();

    target.updateOptions({ toolChoice: 'none' });
    target.updateOptions({ toolChoice: 'required' });

    expect(toolUpdates(target.queued()).map((tools) => tools.map((entry) => entry.name))).toEqual([
      [],
      ['look_up_order'],
    ]);
  });

  it('hides tools again after reconnecting', async () => {
    const target = session();
    target.queued();
    await target.updateTools(new llm.ToolContext([tool('look_up_order')]));
    target.queued();

    target.emit('session_reconnected', {});
    expect(toolUpdates(target.queued())).toEqual([]);

    target.updateOptions({ toolChoice: 'none' });
    target.emit('session_reconnected', {});
    expect(toolUpdates(target.queued()).map((tools) => tools.map((entry) => entry.name))).toEqual([
      [],
      [],
    ]);
  });
});
