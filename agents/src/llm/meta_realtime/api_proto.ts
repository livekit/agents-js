// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from 'node:crypto';

export const DEFAULT_URL = 'wss://api.meta.ai/v1/voice/realtime';
export const DEFAULT_MODEL = 'muse-realtime-voice-1.0';
export const SAMPLE_RATE = 24000;
export const NUM_CHANNELS = 1;
export const HANDSHAKE_TIMEOUT_MS = 30_000;
export const MAX_INSTRUCTIONS_TOKENS = 16_384;
export const MAX_DELEGATION_INSTRUCTIONS_TOKENS = 4_096;
export const MAX_HISTORY_TOKENS = 8_192;
export const MAX_ITEM_TOKENS = 1_024;
export const ENDPOINTING_DELAYS_MS = [200, 400, 600, 800, 1000] as const;
export const REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export const CLIENT_DELEGATE_TOOL = 'delegate';

export type Voice = string;
export type TurnDetection = 'native_vad' | 'manual_endpointing';
export type DelegationType = 'CLIENT' | 'RESPONSES';
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];
export type HistoryItem = [role: 'user' | 'assistant' | 'developer', text: string];
export type JsonSchema = Record<string, unknown>;

export interface FunctionToolSchema {
  type: 'function';
  name: string;
  description?: string;
  parameters?: JsonSchema;
}

export interface SessionConfig {
  model: string;
  instructions?: string;
  voice?: Voice;
  language?: string;
  turnDetection: TurnDetection;
  createResponse: boolean;
  endpointingDelayMs?: number;
  maxOutputTokens?: number;
  delegation?: DelegationType;
  tools: FunctionToolSchema[];
  webSearch: boolean;
  responsesModel?: string;
  responsesInstructions?: string;
  reasoningEffort?: string;
  preseededHistory: HistoryItem[];
  backendDescription?: string;
  delegationInstructions?: string;
}

export function defaultSessionConfig(options: Partial<SessionConfig> = {}): SessionConfig {
  return {
    model: DEFAULT_MODEL,
    turnDetection: 'native_vad',
    createResponse: true,
    tools: [],
    webSearch: false,
    preseededHistory: [],
    ...options,
  };
}

export function estimateTokens(text: string): number {
  let ascii = 0;
  let characters = 0;
  for (const char of text) {
    characters++;
    if (char.codePointAt(0)! <= 0x7f) ascii++;
  }
  return characters - ascii + Math.ceil(ascii / 3);
}

export function truncateToTokens(text: string, limit: number): string {
  if (estimateTokens(text) <= limit) return text;
  let thirds = 0;
  let index = 0;
  for (const char of text) {
    thirds += char.codePointAt(0)! <= 0x7f ? 1 : 3;
    if (thirds > limit * 3) return text.slice(0, index);
    index += char.length;
  }
  return text;
}

const SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean']);
const MAX_SCHEMA_DEPTH = 7;

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function resolveRef(
  schema: Record<string, unknown>,
  defs: Record<string, unknown>,
  depth: number,
): Record<string, unknown> | undefined {
  const ref = schema.$ref;
  if (typeof ref !== 'string' || depth >= MAX_SCHEMA_DEPTH) return undefined;
  for (const prefix of ['#/$defs/', '#/definitions/']) {
    const target = ref.startsWith(prefix) ? object(defs[ref.slice(prefix.length)]) : undefined;
    if (target) {
      const { $ref: _, ...rest } = schema;
      return { ...target, ...rest };
    }
  }
  return undefined;
}

export function sanitizeSchema(
  value?: JsonSchema,
  depth = 0,
  inheritedDefs?: Record<string, unknown>,
): JsonSchema {
  let schema: Record<string, unknown> = { ...(value ?? { type: 'object' }) };
  const defs = inheritedDefs ?? {
    ...(object(schema.definitions) ?? {}),
    ...(object(schema.$defs) ?? {}),
  };
  schema = resolveRef(schema, defs, depth) ?? schema;
  if ('anyOf' in schema && !('type' in schema)) {
    const options = Array.isArray(schema.anyOf)
      ? schema.anyOf
          .map(object)
          .filter((v): v is Record<string, unknown> => !!v && v.type !== 'null')
      : [];
    let merged = { ...(options[0] ?? { type: 'string' }) };
    merged = resolveRef(merged, defs, depth) ?? merged;
    if (typeof schema.description === 'string' && merged.description === undefined) {
      merged.description = schema.description;
    }
    schema = merged;
  }
  let schemaType: unknown = schema.type;
  if (Array.isArray(schemaType)) schemaType = schemaType.find((t) => t !== 'null') ?? 'string';
  if (typeof schemaType !== 'string' || !SCHEMA_TYPES.has(schemaType)) {
    schemaType = object(schema.properties) ? 'object' : 'string';
  }
  const out: JsonSchema = { type: schemaType };
  if (typeof schema.description === 'string') out.description = schema.description;
  if (depth < MAX_SCHEMA_DEPTH) {
    const properties = object(schema.properties);
    if (schemaType === 'object' && properties) {
      out.properties = Object.fromEntries(
        Object.entries(properties).map(([key, property]) => [
          key,
          sanitizeSchema(object(property), depth + 1, defs),
        ]),
      );
      if (Array.isArray(schema.required)) {
        const names = new Set(Object.keys(out.properties as object));
        out.required = schema.required.filter((name): name is string =>
          typeof name === 'string' ? names.has(name) : false,
        );
      }
    }
    const items = object(schema.items);
    if (schemaType === 'array' && items) out.items = sanitizeSchema(items, depth + 1, defs);
  }
  let values: unknown[] | undefined = Array.isArray(schema.enum) ? schema.enum : undefined;
  if (!values && 'const' in schema) values = [schema.const];
  values = values?.filter(
    (item) => ['string', 'number', 'boolean'].includes(typeof item) && item !== null,
  );
  if (values?.length) out.enum = values;
  return out;
}

export const DEFAULT_INSTRUCTIONS =
  'You are a helpful, friendly voice assistant. Keep replies brief and natural.';
export const DELEGATION_INSTRUCTIONS_HEADER =
  '## Delegated Backend Capabilities\n\nThe backend can use these tools:\n';
export const GENERIC_BACKEND = "Look up information and take actions on the user's behalf.";

export function sessionInstructions(config: SessionConfig): string {
  let instructions = config.instructions || DEFAULT_INSTRUCTIONS;
  if (config.language) {
    instructions +=
      `\n\nSpeak ${config.language}: respond only in ${config.language}, whatever language ` +
      'the user speaks.';
  }
  return instructions;
}

export function delegationInstructions(config: SessionConfig): string | undefined {
  if (!config.delegation) return undefined;
  if (config.delegationInstructions) return config.delegationInstructions;
  if (config.delegation !== 'CLIENT') return undefined;
  const lines = (config.backendDescription ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const capabilities =
    lines.length > 0 && lines.every((line) => line.startsWith('- '))
      ? lines
      : [`- \`${CLIENT_DELEGATE_TOOL}\`: ${lines.join(' ') || GENERIC_BACKEND}`];
  return DELEGATION_INSTRUCTIONS_HEADER + capabilities.join('\n');
}

export function validateSessionConfig(config: SessionConfig): void {
  if (config.voice !== undefined && !config.voice.trim()) {
    throw new Error('voice must be non-empty');
  }
  if (config.endpointingDelayMs !== undefined) {
    if (config.turnDetection !== 'native_vad') {
      throw new Error('endpointingDelayMs applies to native_vad only');
    }
    if (!(ENDPOINTING_DELAYS_MS as readonly number[]).includes(config.endpointingDelayMs)) {
      throw new Error(`endpointingDelayMs must be one of ${ENDPOINTING_DELAYS_MS.join(', ')}`);
    }
  }
  if (estimateTokens(sessionInstructions(config)) > MAX_INSTRUCTIONS_TOKENS) {
    throw new Error(`instructions are limited to ${MAX_INSTRUCTIONS_TOKENS} tokens`);
  }
  for (const [name, text] of [
    ['delegationInstructions', config.delegationInstructions],
    ['backendDescription', config.backendDescription],
  ] as const) {
    if (text && estimateTokens(text) > MAX_DELEGATION_INSTRUCTIONS_TOKENS) {
      throw new Error(`${name} is limited to ${MAX_DELEGATION_INSTRUCTIONS_TOKENS} tokens`);
    }
  }
  if (
    config.reasoningEffort !== undefined &&
    !(REASONING_EFFORTS as readonly string[]).includes(config.reasoningEffort)
  ) {
    throw new Error(`reasoningEffort must be one of ${REASONING_EFFORTS.join(', ')}`);
  }
}

export function trimHistory(history: HistoryItem[], limit = MAX_HISTORY_TOKENS): HistoryItem[] {
  const kept: HistoryItem[] = [];
  let total = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    const item = history[i]!;
    const tokens = estimateTokens(item[1]);
    if (total + tokens > limit) break;
    kept.push(item);
    total += tokens;
  }
  return kept.reverse();
}

export function responsesTools(config: SessionConfig): Array<Record<string, unknown>> {
  const tools: Array<Record<string, unknown>> = config.tools.map((fn) => {
    const tool: Record<string, unknown> = { type: 'function', name: fn.name };
    if (fn.description) tool.description = fn.description;
    const parameters = sanitizeSchema(fn.parameters);
    const properties = object(parameters.properties);
    if ((properties && Object.keys(properties).length) || parameters.type !== 'object') {
      tool.parameters = parameters;
    }
    return tool;
  });
  if (config.webSearch) tools.push({ type: 'web_search' });
  return tools;
}

export function buildHandshake(
  config: SessionConfig,
  accessToken: string,
): Record<string, unknown> {
  validateSessionConfig(config);
  const vad: Record<string, unknown> = { type: config.turnDetection };
  if (config.turnDetection === 'native_vad' && config.endpointingDelayMs !== undefined) {
    vad.endpointing_delay_ms = config.endpointingDelayMs;
  }
  const format = { type: 'audio/pcm', rate: SAMPLE_RATE };
  const output: Record<string, unknown> = { format };
  if (config.voice) output.voice = config.voice;
  const session: Record<string, unknown> = {
    audio: {
      input: {
        format,
        turn_detection: { create_response: config.createResponse, vad_settings: vad },
      },
      output,
    },
    instructions: sessionInstructions(config),
  };
  const delegationText = delegationInstructions(config);
  if (delegationText !== undefined) {
    if (estimateTokens(delegationText) > MAX_DELEGATION_INSTRUCTIONS_TOKENS) {
      throw new Error(
        `delegation instructions are limited to ${MAX_DELEGATION_INSTRUCTIONS_TOKENS} tokens`,
      );
    }
    session.delegation_instructions = delegationText;
  }
  if (config.maxOutputTokens !== undefined) session.max_output_tokens = config.maxOutputTokens;
  if (config.delegation) {
    const delegation: Record<string, unknown> = { type: config.delegation };
    if (config.delegation === 'RESPONSES') {
      const responses: Record<string, unknown> = {};
      if (config.responsesModel) responses.model = config.responsesModel;
      if (config.responsesInstructions) responses.instructions = config.responsesInstructions;
      const tools = responsesTools(config);
      if (tools.length) responses.tools = tools;
      if (config.reasoningEffort) responses.reasoning = { effort: config.reasoningEffort };
      if (Object.keys(responses).length) delegation.responses = responses;
    }
    session.delegation = delegation;
  }
  const history = trimHistory(config.preseededHistory);
  if (history.length) session.preseeded_history = history.map(([role, text]) => ({ role, text }));
  return { model: config.model, session, authorization: { access_token: accessToken } };
}

export interface ClientEvent {
  event_id: string;
  type: string;
  message: Record<string, unknown> & { type: string };
}

function chunk(type: string, payload: Record<string, unknown> = {}): ClientEvent {
  return {
    event_id: `evt_${randomBytes(8).toString('hex')}`,
    type,
    message: { type, ...payload },
  };
}

export const encode = (event: ClientEvent | Record<string, unknown>): string =>
  JSON.stringify(event);
export const buildAudioAppend = (pcm16: Uint8Array): ClientEvent =>
  chunk('input_audio_buffer.append', { audio: Buffer.from(pcm16).toString('base64') });
export const buildCommit = (): ClientEvent => chunk('input_audio_buffer.commit');
export const buildResponseCreate = (): ClientEvent => chunk('response.create');
export const buildResponseCancel = (responseId?: string): ClientEvent =>
  chunk('response.cancel', responseId ? { response_id: responseId } : {});
export const clampItemText = (text: string): string => truncateToTokens(text, MAX_ITEM_TOKENS);

export const CONTINUE_INSTRUCTION = 'Respond now, continuing the conversation naturally.';
export const UNHEARD_RESULTS_HEARD_INSTRUCTION =
  "The user has now heard the results they missed earlier. Don't repeat them unless asked.";
export const START_INSTRUCTION =
  'This is the start of a new conversation, and nothing has been said yet. ' +
  "Greet the user briefly. Don't refer to anything earlier.";

export function replyNudge(lastItemRole?: string): string | undefined {
  return lastItemRole === undefined
    ? START_INSTRUCTION
    : lastItemRole === 'assistant'
      ? CONTINUE_INSTRUCTION
      : undefined;
}

export const buildDeveloperInstruction = (text: string): ClientEvent =>
  chunk('conversation.item.create', {
    item: {
      type: 'instruction',
      role: 'developer',
      content: [{ type: 'input_text', text: clampItemText(text) }],
    },
  });
export const buildDelegationOutput = (delegationId: string, text: string): ClientEvent =>
  chunk('conversation.item.create', {
    item: {
      type: 'commentary',
      role: 'delegation_output',
      delegation_id: delegationId,
      content: [{ type: 'input_text', text: clampItemText(text) }],
    },
  });
export const buildDelegationToolOutput = (callId: string, output: string): ClientEvent =>
  chunk('delegation.item.create', {
    item: {
      type: 'function_call_output',
      call_id: callId,
      output: { type: 'text', value: output },
    },
  });
export const buildDelegationResponseCreate = (): ClientEvent => chunk('delegation.response.create');

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
}
const emptyUsage = (): Usage => ({
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
  cachedTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
});

export type ServerEvent =
  | { kind: 'sessionStarted'; responsesModel?: string }
  | { kind: 'speechStarted'; itemId?: string }
  | { kind: 'speechStopped'; itemId?: string }
  | { kind: 'inputTranscript'; itemId?: string; text: string; final: boolean }
  | { kind: 'inputTranscriptFailed'; itemId?: string }
  | { kind: 'itemAdded'; role?: string; itemId?: string }
  | { kind: 'itemDeleted'; itemId?: string }
  | { kind: 'responseStarted'; responseId: string }
  | { kind: 'audioDelta'; responseId?: string; audio: Uint8Array }
  | { kind: 'outputTranscriptDelta'; responseId?: string; delta: string }
  | {
      kind: 'responseDone';
      responseId?: string;
      status: string;
      error?: string;
      usage: Usage;
      reason?: string;
    }
  | { kind: 'delegationCreated'; delegationId: string }
  | {
      kind: 'delegationToolCall';
      delegationId: string;
      callId: string;
      name: string;
      arguments: string;
    }
  | {
      kind: 'delegationDone';
      delegationId: string;
      status: string;
      error?: string;
      usage?: Usage;
    }
  | { kind: 'safetyViolation'; violationType: string }
  | {
      kind: 'error';
      type: string;
      message: string;
      code?: string;
      eventId?: string;
      param?: string;
    }
  | { kind: 'unknown'; type?: string };

const optString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length ? value : undefined;
const string = (value: unknown): string => (typeof value === 'string' ? value : '');
const count = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;
function usage(value: unknown): Usage {
  const data = object(value);
  if (!data) return emptyUsage();
  const input = object(data.input_tokens_details) ?? {};
  const output = object(data.output_tokens_details) ?? {};
  return {
    inputTokens: count(data.input_tokens),
    outputTokens: count(data.output_tokens),
    totalTokens: count(data.total_tokens),
    cachedTokens: count(input.cached_tokens),
    cacheWriteTokens: count(input.cache_write_tokens),
    reasoningTokens: count(output.reasoning_tokens),
  };
}
const errorMessage = (value: unknown): string | undefined => optString(object(value)?.message);

export const IGNORED_EVENTS = new Set([
  'input_audio_buffer.committed',
  'response.output_item.added',
  'response.output_item.done',
  'response.content_part.added',
  'response.content_part.done',
  'response.output_audio.done',
  'response.output_audio_transcript.done',
  'delegation.item.created',
]);

export function parseServerMessage(raw: unknown): ServerEvent {
  if (typeof raw !== 'string') return { kind: 'unknown' };
  let data: Record<string, unknown> | undefined;
  try {
    data = object(JSON.parse(raw));
  } catch {
    return { kind: 'unknown' };
  }
  if (!data) return { kind: 'unknown' };
  const message = object(data.message) ?? {};
  const type = optString(data.type) ?? optString(message.type);
  switch (type) {
    case 'session.created': {
      const responses = object(object(object(message.session)?.delegation)?.responses);
      return { kind: 'sessionStarted', responsesModel: optString(responses?.model) };
    }
    case 'input_audio_buffer.speech_started':
      return { kind: 'speechStarted', itemId: optString(message.item_id) };
    case 'input_audio_buffer.speech_stopped':
      return { kind: 'speechStopped', itemId: optString(message.item_id) };
    case 'conversation.item.input_audio_transcription.delta':
      return {
        kind: 'inputTranscript',
        itemId: optString(message.item_id),
        text: string(message.delta),
        final: false,
      };
    case 'conversation.item.input_audio_transcription.completed':
      return {
        kind: 'inputTranscript',
        itemId: optString(message.item_id),
        text: string(message.transcript),
        final: true,
      };
    case 'conversation.item.input_audio_transcription.failed':
      return { kind: 'inputTranscriptFailed', itemId: optString(message.item_id) };
    case 'conversation.item.added':
    case 'conversation.item.done': {
      const item = object(message.item) ?? {};
      return { kind: 'itemAdded', role: optString(item.role), itemId: optString(item.id) };
    }
    case 'conversation.item.deleted':
      return { kind: 'itemDeleted', itemId: optString(message.item_id) };
    case 'response.created':
      return { kind: 'responseStarted', responseId: string(object(message.response)?.id) };
    case 'response.output_audio.delta': {
      let audio = new Uint8Array();
      try {
        audio = Buffer.from(string(message.delta), 'base64');
      } catch {}
      return { kind: 'audioDelta', responseId: optString(message.response_id), audio };
    }
    case 'response.output_audio_transcript.delta':
      return {
        kind: 'outputTranscriptDelta',
        responseId: optString(message.response_id),
        delta: string(message.delta),
      };
    case 'response.done': {
      const response = object(message.response) ?? {};
      const details = object(response.status_details) ?? {};
      return {
        kind: 'responseDone',
        responseId: optString(response.id),
        status: optString(response.status) ?? optString(details.type) ?? 'completed',
        error: errorMessage(details.error),
        usage: usage(response.usage),
        reason: optString(details.reason),
      };
    }
    case 'conversation.delegation.created':
      return { kind: 'delegationCreated', delegationId: string(message.delegation_id) };
    case 'delegation.tool_call': {
      const args = message.arguments ?? '{}';
      return {
        kind: 'delegationToolCall',
        delegationId: string(message.delegation_id),
        callId: string(message.call_id),
        name: string(message.name),
        arguments: typeof args === 'string' ? args : JSON.stringify(args),
      };
    }
    case 'delegation.response.done':
      return {
        kind: 'delegationDone',
        delegationId: string(message.delegation_id),
        status: optString(message.status) ?? 'completed',
        error: errorMessage(message.error),
        usage: object(message.usage) ? usage(message.usage) : undefined,
      };
    case 'safety_violation':
      return { kind: 'safetyViolation', violationType: string(message.violation_type) };
    case 'error': {
      const error = object(message.error) ?? {};
      return {
        kind: 'error',
        type: optString(error.type) ?? 'server_error',
        message: string(error.message),
        code: optString(error.code),
        eventId: optString(error.event_id),
        param: optString(error.param),
      };
    }
    default:
      return { kind: 'unknown', type };
  }
}
