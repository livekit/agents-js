// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { LiveServerContent, UsageMetadata } from '@google/genai';
import { Behavior, FunctionResponseScheduling, ThinkingLevel } from '@google/genai';
import { llm, log } from '@livekit/agents';
import { describe, expect, it, vi } from 'vitest';
import {
  RealtimeModel,
  RealtimeSession,
  goAwayTimeLeftMs,
  replyTurns,
  toClientContentParams,
} from './realtime_api.js';

const compatibleModels = [
  ['gemini-3.8-live', false],
  ['gemini-3.8-live', true],
  ['gemini-3.8-live-extended-thinking', false],
  ['gemini-3.1-flash-live-preview', false],
  ['gemini-4-live', false],
  ['gemini-2.5-flash-native-audio-preview-12-2025', false],
  ['gemini-live-2.5-flash-native-audio', true],
  ['models/gemini-3.8-live', false],
  ['models/gemini-3.8-live', true],
  ['google/gemini-3.8-live', true],
  ['publishers/google/models/gemini-3.8-live', true],
  ['projects/test-project/locations/eu/publishers/google/models/gemini-3.8-live', true],
  ['future-live-model', false],
  ['future-live-model', true],
  ['models/future-live-model', false],
  ['models/future-live-model', true],
  ['other/gemini-3.8-live-extended-thinking', true],
  ['publishers/other/models/gemini-3.8-live-extended-thinking', true],
  [
    'projects/test-project/locations/eu/publishers/other/models/gemini-3.8-live-extended-thinking',
    true,
  ],
] as const;

const mismatchedModels = [
  ['gemini-3.8-live-extended-thinking', true],
  ['gemini-3.1-flash-live-preview', true],
  ['gemini-4-live', true],
  ['gemini-2.5-flash-native-audio-preview-12-2025', true],
  ['gemini-live-2.5-flash-native-audio', false],
  ['models/gemini-3.8-live-extended-thinking', true],
  ['google/gemini-3.8-live-extended-thinking', true],
  ['publishers/google/models/gemini-3.8-live-extended-thinking', true],
  [
    'projects/test-project/locations/eu/publishers/google/models/gemini-3.8-live-extended-thinking',
    true,
  ],
  ['models/gemini-live-2.5-flash-native-audio', false],
  ['google/gemini-live-2.5-flash-native-audio', false],
  ['publishers/google/models/gemini-live-2.5-flash-native-audio', false],
  [
    'projects/test-project/locations/eu/publishers/google/models/gemini-live-2.5-flash-native-audio',
    false,
  ],
] as const;

describe('Google Realtime model API compatibility', () => {
  it.each(compatibleModels)('accepts %s with vertexai=%s', (model, vertexai) => {
    const warn = vi.spyOn(log(), 'warn').mockClear();
    const realtimeModel = new RealtimeModel({
      model,
      vertexai,
      apiKey: 'fake-key',
      project: 'test-project',
      location: 'eu',
    });

    expect(realtimeModel.model).toBe(model);
    expect(realtimeModel.provider).toBe(vertexai ? 'Vertex AI' : 'Gemini');
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it.each(mismatchedModels)('warns for %s with vertexai=%s', (model, vertexai) => {
    const warn = vi.spyOn(log(), 'warn').mockClear();
    const realtimeModel = new RealtimeModel({
      model,
      vertexai,
      apiKey: 'fake-key',
      project: 'test-project',
      location: 'eu',
    });

    expect(realtimeModel.model).toBe(model);
    expect(realtimeModel.provider).toBe(vertexai ? 'Vertex AI' : 'Gemini');
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      { model },
      expect.stringContaining(
        vertexai
          ? 'model may not be available on Vertex AI'
          : 'model may not be available on the Gemini API',
      ),
    );
    warn.mockRestore();
  });

  it.each([false, true])('accepts the shared model from the environment (%s)', (vertexai) => {
    vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', String(vertexai));
    const model = new RealtimeModel({
      model: 'gemini-3.8-live',
      apiKey: 'fake-key',
      project: 'test-project',
      location: 'eu',
    });

    expect(model.provider).toBe(vertexai ? 'Vertex AI' : 'Gemini');
    vi.unstubAllEnvs();
  });
});

describe('Google Realtime API version', () => {
  it.each([
    [{}, undefined, 'v1beta'],
    [{ httpOptions: { timeout: 5000 } }, undefined, 'v1beta'],
    [{ apiVersion: 'v1alpha' }, undefined, 'v1alpha'],
    [{ httpOptions: { apiVersion: 'v1alpha' } }, undefined, 'v1alpha'],
    [{ httpOptions: { apiVersion: 'v1beta' } }, 'v1alpha', 'v1beta'],
    [{}, 'v1alpha', 'v1alpha'],
    [{}, 'beta', 'v1beta'],
    [{ httpOptions: { apiVersion: '' } }, 'v1alpha', 'v1alpha'],
    [{ httpOptions: { apiVersion: '' } }, undefined, 'v1beta'],
    [{ enableAffectiveDialog: true }, undefined, 'v1alpha'],
    [{ vertexai: true, project: 'test-project', location: 'us-central1' }, undefined, 'v1beta1'],
    [{ vertexai: true, project: 'test-project', location: 'us-central1' }, 'v1beta', 'v1beta1'],
    [
      { vertexai: true, project: 'test-project', location: 'us-central1', apiVersion: 'v1' },
      'v1beta',
      'v1',
    ],
  ] as const)(
    'uses a version that serves Live models for options=%o and env=%s',
    async (options, envVersion, expected) => {
      if (envVersion === undefined) {
        vi.stubEnv('GOOGLE_GENAI_API_VERSION', undefined);
      } else {
        vi.stubEnv('GOOGLE_GENAI_API_VERSION', envVersion);
      }
      const closeActiveSession = vi
        .spyOn(
          RealtimeSession.prototype as unknown as { closeActiveSession(): Promise<void> },
          'closeActiveSession',
        )
        .mockReturnValue(new Promise<void>(() => {}));
      const callerHttpOptions = 'httpOptions' in options ? options.httpOptions : undefined;
      const model = new RealtimeModel({
        model: 'gemini-4-live',
        apiKey: 'fake-key',
        ...options,
      });
      const session = model.session();
      closeActiveSession.mockRestore();
      const internals = session as unknown as {
        client: {
          live: {
            apiClient: { clientOptions: { httpOptions: { apiVersion?: string } } };
          };
        };
      };

      expect(internals.client.live.apiClient.clientOptions.httpOptions.apiVersion).toBe(expected);
      if (callerHttpOptions !== undefined) {
        expect(callerHttpOptions).not.toHaveProperty('headers');
      }
      await session.close();
      vi.unstubAllEnvs();
    },
  );
});

describe('Google Realtime thinking configuration', () => {
  it.each(['gemini-3.8-live', 'models/gemini-3.8-live'])(
    'rejects thinkingLevel for %s on the Gemini API',
    (model) => {
      vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', 'true');

      expect(
        () =>
          new RealtimeModel({
            model,
            vertexai: false,
            apiKey: 'fake-key',
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          }),
      ).toThrow(/does not support thinkingLevel on the Gemini API/);
      vi.unstubAllEnvs();
    },
  );

  it.each([
    ['gemini-3.8-live', true],
    ['publishers/google/models/gemini-3.8-live', true],
    ['gemini-3.8-live-extended-thinking', false],
    ['models/gemini-3.8-live-extended-thinking', false],
    ['gemini-3.1-flash-live-preview', false],
  ] as const)('passes thinkingLevel to the connect config for %s', (model, vertexai) => {
    const thinkingConfig = { thinkingLevel: ThinkingLevel.LOW };
    const realtimeModel = new RealtimeModel({
      model,
      vertexai,
      apiKey: 'fake-key',
      project: 'test-project',
      location: 'eu',
      thinkingConfig,
    });
    const session = Object.create(RealtimeSession.prototype) as {
      options: typeof realtimeModel._options;
      _tools: llm.ToolContext;
      buildConnectConfig(): { thinkingConfig?: typeof thinkingConfig };
    };
    session.options = realtimeModel._options;
    session._tools = llm.ToolContext.empty();

    expect(session.buildConnectConfig().thinkingConfig).toBe(thinkingConfig);
  });

  it('allows an empty thinking config for gemini-3.8-live', () => {
    expect(
      () =>
        new RealtimeModel({
          model: 'gemini-3.8-live',
          vertexai: false,
          apiKey: 'fake-key',
          thinkingConfig: {},
        }),
    ).not.toThrow();
  });

  it('allows thinkingLevel with Vertex AI selected from the environment', () => {
    vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', 'true');
    const model = new RealtimeModel({
      model: 'gemini-3.8-live',
      project: 'test-project',
      location: 'eu',
      thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
    });

    expect(model.provider).toBe('Vertex AI');
    vi.unstubAllEnvs();
  });
});

type ToolCallStatus = {
  name: string;
  status: 'pending' | 'continuing' | 'completed' | 'cancelled';
  willContinueSent: boolean;
  createdAt: number;
};

type RealtimeSessionInternals = {
  _chatCtx: llm.ChatContext;
  _realtimeModel: { capabilities: { midSessionChatCtxUpdate: boolean } };
  activeSession?: Record<string, never>;
  options: {
    toolBehavior?: Behavior;
    toolResponseScheduling?: FunctionResponseScheduling;
    vertexai?: boolean;
  };
  currentGeneration?: {
    functionChannel: {
      closed: boolean;
      write: ReturnType<typeof vi.fn>;
    };
  };
  pendingToolCallIds: Set<string>;
  syntheticCallIds: Set<string>;
  toolCallStatuses: Map<string, ToolCallStatus>;
  toolResponseCallIds: WeakMap<Record<string, unknown>, string>;
  sessionLock: { lock(): Promise<() => void> };
  pendingInterruptText: boolean;
  sendClientEvent: ReturnType<typeof vi.fn>;
  markCurrentGenerationDone: ReturnType<typeof vi.fn>;
  getToolResultsForRealtime(
    ctx: llm.ChatContext,
    vertexai: boolean,
  ): { functionResponses: Array<Record<string, unknown>> } | undefined;
  handleToolCall(toolCall: {
    functionCalls?: Array<{
      id?: string;
      name?: string;
      args?: Record<string, unknown>;
    }>;
  }): void;
  updateChatCtx(chatCtx: llm.ChatContext): Promise<void>;
};

const schedulingModes = [
  FunctionResponseScheduling.SILENT,
  FunctionResponseScheduling.WHEN_IDLE,
  FunctionResponseScheduling.INTERRUPT,
];

function createSessionForTest(
  toolResponseScheduling: FunctionResponseScheduling,
): RealtimeSessionInternals {
  const session = Object.create(RealtimeSession.prototype) as RealtimeSessionInternals;
  session.options = {
    toolBehavior: Behavior.NON_BLOCKING,
    toolResponseScheduling,
    vertexai: false,
  };
  session._chatCtx = llm.ChatContext.empty();
  session._realtimeModel = { capabilities: { midSessionChatCtxUpdate: true } };
  session.activeSession = {};
  session.pendingToolCallIds = new Set();
  session.syntheticCallIds = new Set();
  session.toolCallStatuses = new Map();
  session.toolResponseCallIds = new WeakMap();
  session.sessionLock = { lock: async () => () => {} };
  session.pendingInterruptText = false;
  session.sendClientEvent = vi.fn();
  session.markCurrentGenerationDone = vi.fn();
  session.currentGeneration = {
    functionChannel: {
      closed: false,
      write: vi.fn(),
    },
  };
  return session;
}

describe('Google Realtime instruction updates', () => {
  it.each([
    { vertexai: true, expectedRole: 'system' },
    { vertexai: false, expectedRole: 'model' },
  ] as const)(
    'uses role=$expectedRole with vertexai=$vertexai',
    async ({ vertexai, expectedRole }) => {
      const never = new Promise<void>(() => {});
      const closeActiveSession = vi
        .spyOn(
          RealtimeSession.prototype as unknown as { closeActiveSession(): Promise<void> },
          'closeActiveSession',
        )
        .mockReturnValue(never);
      const session = new RealtimeModel({
        vertexai,
        apiKey: 'fake-key',
        project: 'test-project',
        location: 'eu',
      }).session();
      closeActiveSession.mockRestore();
      const internals = session as unknown as {
        activeSession: { close(): Promise<void> };
        sendClientEvent: ReturnType<typeof vi.fn>;
      };
      internals.activeSession = { close: vi.fn(async () => {}) };
      internals.sendClientEvent = vi.fn();

      await session.updateInstructions('replacement instructions');

      expect(internals.sendClientEvent).toHaveBeenCalledWith({
        type: 'content',
        value: {
          turns: [
            {
              parts: [{ text: 'replacement instructions' }],
              role: expectedRole,
            },
          ],
          turnComplete: false,
        },
      });
      await session.close();
    },
  );
});

describe('Gemini 4 Live behavior', () => {
  it.each([
    ['gemini-3.8-live', Behavior.NON_BLOCKING],
    ['gemini-3.8-live-extended-thinking', Behavior.NON_BLOCKING],
    ['gemini-4-live', Behavior.NON_BLOCKING],
    ['gemini-3.1-flash-live-preview', undefined],
    ['gemini-2.5-flash-native-audio-preview-12-2025', undefined],
  ] as const)('uses the expected default tool behavior for %s', (model, expected) => {
    expect(new RealtimeModel({ model, apiKey: 'fake-key' })._options.toolBehavior).toBe(expected);
  });

  it.each([
    ['gemini-3.8-live', false],
    ['gemini-3.1-flash-live-preview', false],
    ['gemini-4-live', false],
    ['gemini-2.5-flash-native-audio-preview-12-2025', true],
  ] as const)('uses a reply placeholder for %s: %s', (model, expected) => {
    expect(replyTurns(model).length > 0).toBe(expected);
  });

  it('updates instructions and tools by context_update on the Gemini API', async () => {
    const closeActiveSession = vi
      .spyOn(
        RealtimeSession.prototype as unknown as { closeActiveSession(): Promise<void> },
        'closeActiveSession',
      )
      .mockReturnValue(new Promise<void>(() => {}));
    const session = new RealtimeModel({
      model: 'gemini-4-live',
      vertexai: false,
      apiKey: 'fake-key',
    }).session();
    closeActiveSession.mockRestore();
    const sendClientEvent = vi.fn();
    const internals = session as unknown as {
      activeSession: Record<string, never>;
      sendClientEvent: typeof sendClientEvent;
    };
    internals.activeSession = {};
    internals.sendClientEvent = sendClientEvent;

    expect(session.realtimeModel.capabilities.midSessionToolsUpdate).toBe(true);
    await session.updateInstructions('replacement instructions');
    await session.updateTools(
      new llm.ToolContext([
        llm.tool({
          name: 'lookup',
          description: 'look something up',
          execute: async () => 'found',
        }),
      ]),
    );

    expect(sendClientEvent).toHaveBeenCalledTimes(2);
    expect(sendClientEvent).toHaveBeenNthCalledWith(1, {
      type: 'context_update',
      value: { systemInstruction: { parts: [{ text: 'replacement instructions' }] } },
    });
    expect(sendClientEvent).toHaveBeenNthCalledWith(2, {
      type: 'context_update',
      value: {
        tools: {
          tools: [
            {
              functionDeclarations: [
                expect.objectContaining({ name: 'lookup', behavior: Behavior.NON_BLOCKING }),
              ],
            },
          ],
        },
      },
    });
    await session.close();
  });
});

describe('Google Realtime non-blocking tool scheduling', () => {
  it.each(schedulingModes)(
    'sends %s on the immediate willContinue response',
    (toolResponseScheduling) => {
      const session = createSessionForTest(toolResponseScheduling);

      session.handleToolCall({
        functionCalls: [
          {
            id: 'call_123',
            name: 'getWeather',
            args: { location: 'Seattle' },
          },
        ],
      });

      expect(session.sendClientEvent).toHaveBeenCalledWith({
        type: 'tool_response',
        value: {
          functionResponses: [
            {
              id: 'call_123',
              name: 'getWeather',
              response: {},
              scheduling: toolResponseScheduling,
              willContinue: true,
            },
          ],
        },
      });
      expect(session.toolCallStatuses.get('call_123')).toMatchObject({
        name: 'getWeather',
        status: 'continuing',
        willContinueSent: true,
      });
      expect(session.pendingToolCallIds.has('call_123')).toBe(true);
    },
  );

  it.each([
    { replyRequired: false, expected: FunctionResponseScheduling.SILENT },
    { replyRequired: true, expected: FunctionResponseScheduling.WHEN_IDLE },
  ])('schedules a final response from replyRequired', ({ replyRequired, expected }) => {
    const session = createSessionForTest(FunctionResponseScheduling.WHEN_IDLE);
    const ctx = llm.ChatContext.empty();
    ctx.insert(
      llm.FunctionCallOutput.create({
        callId: 'call_123',
        name: 'getWeather',
        output: 'sunny',
        isError: false,
        replyRequired,
      }),
    );

    expect(session.getToolResultsForRealtime(ctx, false)?.functionResponses[0]?.scheduling).toBe(
      expected,
    );
  });

  it.each(schedulingModes)(
    'sends %s on the final non-blocking tool response',
    (toolResponseScheduling) => {
      const session = createSessionForTest(toolResponseScheduling);
      session.toolCallStatuses.set('call_123', {
        name: 'getWeather',
        status: 'continuing',
        willContinueSent: true,
        createdAt: Date.now(),
      });

      const ctx = llm.ChatContext.empty();
      ctx.insert(
        llm.FunctionCallOutput.create({
          callId: 'call_123',
          name: 'getWeather',
          output: 'The weather in Seattle is sunny today.',
          isError: false,
        }),
      );

      const result = session.getToolResultsForRealtime(ctx, false);

      expect(result?.functionResponses).toEqual([
        {
          id: 'call_123',
          name: 'getWeather',
          response: { output: 'The weather in Seattle is sunny today.' },
          scheduling: toolResponseScheduling,
          willContinue: false,
        },
      ]);
      expect(session.toolCallStatuses.get('call_123')).toMatchObject({
        status: 'completed',
        willContinueSent: true,
      });
    },
  );

  it.each([false, true])(
    'includes the call id in outbound tool responses with vertexai=%s',
    async (vertexai) => {
      const session = createSessionForTest(FunctionResponseScheduling.WHEN_IDLE);
      session.options.vertexai = vertexai;
      session.options.toolBehavior = Behavior.BLOCKING;

      const ctx = session._chatCtx.copy();
      ctx.insert(
        llm.FunctionCallOutput.create({
          callId: 'call_123',
          name: 'getWeather',
          output: 'The weather in Seattle is sunny today.',
          isError: false,
        }),
      );

      await session.updateChatCtx(ctx);

      expect(session.sendClientEvent).toHaveBeenCalledWith({
        type: 'tool_response',
        value: {
          functionResponses: [
            {
              id: 'call_123',
              name: 'getWeather',
              response: { output: 'The weather in Seattle is sunny today.' },
              ...(vertexai ? {} : { scheduling: FunctionResponseScheduling.WHEN_IDLE }),
            },
          ],
        },
      });
    },
  );

  it.each([false, true])('includes scheduling only with vertexai=%s', (vertexai) => {
    const session = createSessionForTest(FunctionResponseScheduling.WHEN_IDLE);
    session.options.vertexai = vertexai;

    const ctx = llm.ChatContext.empty();
    ctx.insert(
      llm.FunctionCallOutput.create({
        callId: 'call_123',
        name: 'getWeather',
        output: 'The weather in Seattle is sunny today.',
        isError: false,
      }),
    );

    const response = session.getToolResultsForRealtime(ctx, vertexai)?.functionResponses[0];

    expect(response?.scheduling).toBe(vertexai ? undefined : FunctionResponseScheduling.WHEN_IDLE);
  });

  it.each([false, true])('omits synthetic ids with vertexai=%s', (vertexai) => {
    const session = createSessionForTest(FunctionResponseScheduling.WHEN_IDLE);
    session.options.vertexai = vertexai;

    session.handleToolCall({
      functionCalls: [{ name: 'getWeather', args: { location: 'Seattle' } }],
    });

    expect(session.sendClientEvent).toHaveBeenCalledWith({
      type: 'tool_response',
      value: {
        functionResponses: [
          {
            id: undefined,
            name: 'getWeather',
            response: {},
            ...(vertexai ? {} : { scheduling: FunctionResponseScheduling.WHEN_IDLE }),
            willContinue: true,
          },
        ],
      },
    });

    const callId = (
      session.currentGeneration?.functionChannel.write.mock.calls[0]?.[0] as { callId: string }
    ).callId;
    expect(callId).toBeDefined();

    const ctx = llm.ChatContext.empty();
    ctx.insert(
      llm.FunctionCallOutput.create({
        callId,
        name: 'getWeather',
        output: 'The weather in Seattle is sunny today.',
        isError: false,
      }),
    );

    expect(session.getToolResultsForRealtime(ctx, vertexai)?.functionResponses).toEqual([
      {
        id: undefined,
        name: 'getWeather',
        response: { output: 'The weather in Seattle is sunny today.' },
        ...(vertexai ? {} : { scheduling: FunctionResponseScheduling.WHEN_IDLE }),
        willContinue: false,
      },
    ]);
  });
});

describe('Google Realtime Vertex scheduling', () => {
  it('warns when tool response scheduling is configured for Vertex AI', () => {
    const warn = vi.spyOn(log(), 'warn').mockImplementation(() => undefined);

    new RealtimeModel({
      vertexai: true,
      project: 'p',
      location: 'us-central1',
      toolResponseScheduling: FunctionResponseScheduling.SILENT,
    });

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('not supported by Vertex AI'));
    warn.mockRestore();
  });

  it('does not warn for Gemini API scheduling', () => {
    const warn = vi.spyOn(log(), 'warn').mockImplementation(() => undefined);

    new RealtimeModel({ toolResponseScheduling: FunctionResponseScheduling.SILENT });

    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('not supported by Vertex AI'));
    warn.mockRestore();
  });
});

type ServerContentSessionInternals = {
  _realtimeModel: { capabilities: { audioOutput: boolean } };
  options: { outputAudioTranscription?: Record<string, never> };
  earlyCompletionPending: boolean;
  currentGeneration: {
    outputText: string;
    textChannel: { write: ReturnType<typeof vi.fn> };
  };
  handleServerContent(serverContent: LiveServerContent): void;
};

function createServerContentSession({
  audioOutput,
  outputAudioTranscription,
}: {
  audioOutput: boolean;
  outputAudioTranscription?: Record<string, never>;
}): ServerContentSessionInternals {
  const session = Object.create(RealtimeSession.prototype) as ServerContentSessionInternals;
  session._realtimeModel = { capabilities: { audioOutput } };
  session.options = { outputAudioTranscription };
  session.earlyCompletionPending = false;
  session.currentGeneration = {
    outputText: '',
    textChannel: { write: vi.fn() },
  };
  return session;
}

describe('Google Realtime model text parts', () => {
  const modelTextTurn: LiveServerContent = {
    modelTurn: { parts: [{ text: 'call:getWeather{location:Seattle' }] },
    outputTranscription: { text: 'Let me check.' },
  };

  it('keeps unspoken model text out of the transcript in an audio session', () => {
    const session = createServerContentSession({
      audioOutput: true,
      outputAudioTranscription: {},
    });

    session.handleServerContent(modelTextTurn);

    expect(session.currentGeneration.textChannel.write.mock.calls).toEqual([['Let me check.']]);
    expect(session.currentGeneration.outputText).toBe('Let me check.');
  });

  it('forwards model text when the session runs in text modality', () => {
    const session = createServerContentSession({
      audioOutput: false,
      outputAudioTranscription: {},
    });

    session.handleServerContent({ modelTurn: { parts: [{ text: 'Hello there.' }] } });

    expect(session.currentGeneration.textChannel.write.mock.calls).toEqual([['Hello there.']]);
    expect(session.currentGeneration.outputText).toBe('Hello there.');
  });

  it('forwards model text when output transcription is disabled', () => {
    const session = createServerContentSession({ audioOutput: true });

    session.handleServerContent({ modelTurn: { parts: [{ text: 'Hello there.' }] } });

    expect(session.currentGeneration.textChannel.write.mock.calls).toEqual([['Hello there.']]);
    expect(session.currentGeneration.outputText).toBe('Hello there.');
  });
});

type GenerateReplySessionInternals = {
  _realtimeModel: { capabilities: { midSessionChatCtxUpdate: boolean } };
  options: {
    model: string;
    realtimeInputConfig: { automaticActivityDetection: { disabled: boolean } };
  };
  inUserActivity: boolean;
  pendingToolCallIds: Set<string>;
  pendingGenerationFut?: { resolve(event: llm.GenerationCreatedEvent): void };
  sendClientEvent: ReturnType<typeof vi.fn>;
  generateReply(instructions?: string): Promise<llm.GenerationCreatedEvent>;
};

function createManualActivitySession({
  inUserActivity,
}: {
  inUserActivity: boolean;
}): GenerateReplySessionInternals {
  const session = Object.create(RealtimeSession.prototype) as GenerateReplySessionInternals;
  session._realtimeModel = { capabilities: { midSessionChatCtxUpdate: true } };
  session.options = {
    model: 'gemini-3.8-live',
    realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
  };
  session.inUserActivity = inUserActivity;
  session.pendingToolCallIds = new Set();
  session.sendClientEvent = vi.fn();
  return session;
}

async function requestReply(
  session: GenerateReplySessionInternals,
  instructions?: string,
): Promise<void> {
  const reply = session.generateReply(instructions);
  session.pendingGenerationFut?.resolve({} as llm.GenerationCreatedEvent);
  await reply;
}

describe('Google Realtime reply after a manual user activity', () => {
  it('ends an open user activity without requesting a second reply', async () => {
    const session = createManualActivitySession({ inUserActivity: true });

    await requestReply(session);

    expect(session.sendClientEvent.mock.calls).toEqual([
      [{ type: 'realtime_input', value: { activityEnd: {} } }],
    ]);
    expect(session.inUserActivity).toBe(false);
  });

  it('still sends instructions after ending an open user activity', async () => {
    const session = createManualActivitySession({ inUserActivity: true });

    await requestReply(session, 'Answer in one sentence.');

    expect(session.sendClientEvent.mock.calls).toEqual([
      [{ type: 'realtime_input', value: { activityEnd: {} } }],
      [
        {
          type: 'content',
          value: {
            turns: replyTurns('gemini-3.8-live', 'Answer in one sentence.'),
            turnComplete: true,
          },
        },
      ],
    ]);
  });

  it('requests a reply when a blocking tool call holds back the activity end', async () => {
    const closeActiveSession = vi
      .spyOn(
        RealtimeSession.prototype as unknown as { closeActiveSession(): Promise<void> },
        'closeActiveSession',
      )
      .mockReturnValue(new Promise<void>(() => {}));
    const session = new RealtimeModel({
      model: 'gemini-3.8-live',
      apiKey: 'fake-key',
      toolBehavior: Behavior.BLOCKING,
      realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
    }).session();
    closeActiveSession.mockRestore();
    const liveSession = {
      close: vi.fn(async () => {}),
      sendClientContent: vi.fn(),
      sendRealtimeInput: vi.fn(),
      sendToolResponse: vi.fn(),
    };
    const internals = session as unknown as {
      activeSession: typeof liveSession;
      currentGeneration: { functionChannel: { closed: boolean; write: ReturnType<typeof vi.fn> } };
      markCurrentGenerationDone: ReturnType<typeof vi.fn>;
      messageChannel: { put(event: unknown): void };
      sessionShouldClose: { set(): void };
      pendingGenerationFut?: { resolve(event: llm.GenerationCreatedEvent): void };
      handleToolCall(toolCall: { functionCalls: Array<{ id: string; name: string }> }): void;
      sendTask(session: typeof liveSession, controller: AbortController): Promise<void>;
    };
    internals.activeSession = liveSession;
    internals.currentGeneration = { functionChannel: { closed: false, write: vi.fn() } };
    internals.markCurrentGenerationDone = vi.fn();

    const sendTask = internals.sendTask(liveSession, new AbortController());

    // The user starts speaking, then a tool call from the previous reply arrives.
    session.startUserActivity();
    await vi.waitFor(() => expect(liveSession.sendRealtimeInput).toHaveBeenCalled());
    internals.handleToolCall({ functionCalls: [{ id: 'call_123', name: 'getWeather' }] });

    const reply = session.generateReply();
    await vi.waitFor(() => expect(liveSession.sendClientContent).toHaveBeenCalled());

    expect(liveSession.sendRealtimeInput.mock.calls).toEqual([[{ activityStart: {} }]]);
    expect(liveSession.sendClientContent.mock.calls).toEqual([[{ turnComplete: true }]]);

    internals.pendingGenerationFut?.resolve({} as llm.GenerationCreatedEvent);
    await reply;
    internals.sessionShouldClose.set();
    internals.messageChannel.put({ type: 'content', value: { turnComplete: true } });
    await sendTask;
    await session.close();
  });

  it('requests a reply with turnComplete when no user activity is open', async () => {
    const session = createManualActivitySession({ inUserActivity: false });

    await requestReply(session);

    expect(session.sendClientEvent.mock.calls).toEqual([
      [{ type: 'content', value: { turns: [], turnComplete: true } }],
    ]);
  });
});

type UsageMetadataSessionInternals = {
  currentGeneration: {
    responseId: string;
    _createdTimestamp: number;
    _firstTokenTimestamp?: number;
    _completedTimestamp?: number;
    _done: boolean;
  };
  emit: ReturnType<typeof vi.fn>;
  handleUsageMetadata(usage: UsageMetadata): void;
};

function createUsageSession(): UsageMetadataSessionInternals {
  const session = Object.create(RealtimeSession.prototype) as UsageMetadataSessionInternals;
  const createdTimestamp = Date.now() - 1000;
  session.currentGeneration = {
    responseId: 'resp_1',
    _createdTimestamp: createdTimestamp,
    _firstTokenTimestamp: createdTimestamp + 100,
    _completedTimestamp: createdTimestamp + 1000,
    _done: true,
  };
  session.emit = vi.fn();
  return session;
}

describe('Google Realtime usage metadata', () => {
  it('reports thoughtsTokenCount as reasoningTokens', () => {
    const session = createUsageSession();

    session.handleUsageMetadata({
      promptTokenCount: 397,
      responseTokenCount: 49,
      thoughtsTokenCount: 26,
      totalTokenCount: 446,
    });

    expect(session.emit).toHaveBeenCalledWith(
      'metrics_collected',
      expect.objectContaining({
        inputTokens: 397,
        outputTokens: 49,
        reasoningTokens: 26,
        totalTokens: 446,
      }),
    );
  });

  it('keeps a reported zero distinguishable from an omitted count', () => {
    const reported = createUsageSession();
    reported.handleUsageMetadata({ responseTokenCount: 10, thoughtsTokenCount: 0 });
    expect(reported.emit.mock.calls[0]![1]).toHaveProperty('reasoningTokens', 0);

    const omitted = createUsageSession();
    omitted.handleUsageMetadata({ responseTokenCount: 10 });
    expect(omitted.emit.mock.calls[0]![1].reasoningTokens).toBeUndefined();
  });
});

describe('Google Realtime client content params', () => {
  it('omits an empty turns array so the SDK sends a bare turnComplete', () => {
    // generateReply() sends no turns on models that take no placeholder user
    // turn; the SDK throws on `turns: []`, which killed the send task.
    expect(toClientContentParams({ turns: [], turnComplete: true })).toEqual({
      turnComplete: true,
    });
    expect(toClientContentParams({ turnComplete: true })).toEqual({ turnComplete: true });
  });

  it('passes non-empty turns through and defaults turnComplete to true', () => {
    const turns = [{ role: 'user', parts: [{ text: 'hi' }] }];
    expect(toClientContentParams({ turns })).toEqual({ turns, turnComplete: true });
    expect(toClientContentParams({ turns, turnComplete: false })).toEqual({
      turns,
      turnComplete: false,
    });
  });
});

describe('Google Realtime goAway', () => {
  it('parses the Duration string the server sends', () => {
    expect(goAwayTimeLeftMs('300s')).toBe(300_000);
    expect(goAwayTimeLeftMs('0.5s')).toBe(500);
    expect(goAwayTimeLeftMs(undefined)).toBe(0);
    expect(goAwayTimeLeftMs('soon')).toBe(0);
  });
});

describe('Google Realtime reply instructions', () => {
  // Without the placeholder, a trailing model turn is continued rather than answered, and
  // an unwrapped user turn is later recalled as something the user said.
  it.each([
    ['gemini-3.8-live', [['user', '<instructions>\nGreet the guest.\n</instructions>']]],
    [
      'gemini-3.1-flash-live-preview',
      [['user', '<instructions>\nGreet the guest.\n</instructions>']],
    ],
    ['gemini-4-live', [['user', '<instructions>\nGreet the guest.\n</instructions>']]],
    [
      'gemini-2.5-flash-native-audio-preview-12-2025',
      [
        ['model', 'Greet the guest.'],
        ['user', '.'],
      ],
    ],
  ])('%s', (model, expected) => {
    const turns = replyTurns(model, 'Greet the guest.');
    expect(turns.map((t) => [t.role, t.parts?.[0]?.text])).toEqual(expected);
  });

  it('sends no instruction turn when none are given', () => {
    expect(replyTurns('gemini-3.8-live')).toEqual([]);
    expect(replyTurns('gemini-2.5-flash-native-audio-preview-12-2025')).toEqual([
      { parts: [{ text: '.' }], role: 'user' },
    ]);
  });
});
