// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type OpenAI from 'openai';
import type { Reasoning } from 'openai/resources/shared.js';

/** GPT-Live wire types. Field names follow the service protocol. @public */
export type DelegationTarget = 'responses' | 'client' | 'decisions';
/** How readily the model starts to reply when the caller pauses. @public */
export type SpeechEagerness = 'low' | 'medium' | 'high';
/** Roles accepted in initial session history. @public */
export type InputRole = 'developer' | 'user' | 'assistant';
/** A text message used to seed session history. @public */
export interface InputItem {
  type: 'message';
  role: InputRole;
  content: { type: 'input_text' | 'output_text'; text: string }[];
}
/** Backend Responses API options, using wire field names. @public */
export interface ResponsesConfig {
  model?: string;
  instructions?: string;
  tools?: OpenAI.Responses.Tool[];
  tool_choice?: string | { type: 'function'; name: string };
  parallel_tool_calls?: boolean;
  reasoning?: Reasoning;
  text?: OpenAI.Responses.ResponseTextConfig;
  service_tier?: 'auto' | 'default' | 'flex' | 'priority';
  max_output_tokens?: number;
}
/** Decisions model and question definitions, using the upstream Decisions schema. @public */
export interface DecisionsConfig {
  model?: string;
  questions?: Record<string, unknown>[];
}
/** Evaluate questions when a transcript event occurs. @public */
export interface DecisionsTrigger {
  type: 'decisions';
  event_type: string;
  decisions: DecisionsConfig;
}
/** An upstream decision event, including its answers and usage when present. @public */
export interface DecisionEventEnvelope {
  type: 'decision.event';
  event_id?: string | null;
  event: Record<string, unknown>;
}
/** Request a manual evaluation of the Decisions delegation's questions. @public */
export interface DecisionCreateEvent {
  type: 'decision.create';
  event_id?: string;
}
/** Choose the backend Responses or Decisions model, or application callbacks. @public */
export type Delegation =
  | { type: 'client' }
  | { type: 'responses'; responses: ResponsesConfig }
  | { type: 'decisions'; decisions: DecisionsConfig };
/** Initial voice, audio, context, and delegation configuration. @public */
export interface SessionConfig {
  model: string;
  instructions?: string;
  input?: InputItem[];
  audio?: {
    format?: { type: 'audio/pcm' | 'audio/pcmu' | 'audio/pcma'; rate: number };
    output?: { voice?: string | Record<string, unknown> };
  };
  speech_eagerness?: SpeechEagerness;
  delegation?: Delegation;
  triggers?: DecisionsTrigger[];
}
/** Commands sent to the GPT-Live WebSocket. @public */
export type ClientEvent = { event_id?: string } & (
  | { type: 'session.start'; session: SessionConfig }
  | { type: 'session.update'; session: { delegation: Delegation } }
  | { type: 'session.input_audio.append'; audio: string }
  | {
      type:
        | 'session.input_audio.mute'
        | 'session.input_audio.unmute'
        | 'session.close'
        | 'response.create';
    }
  | {
      type: 'session.instructions.append' | 'session.thinking.append' | 'session.commentary.append';
      /** Required on every append, including when no delegation is being answered. */
      delegation_id: string | null;
      content: string;
    }
  | { type: 'response.item.create'; item: OpenAI.Responses.ResponseInputItem }
  | DecisionCreateEvent
);
/** Backend response token usage, separate from voice session duration. @public */
export interface ResponseUsage {
  input_tokens?: number;
  input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
  output_tokens?: number;
  output_tokens_details?: { reasoning_tokens?: number };
  total_tokens?: number;
}
/** Responses API events nested inside a GPT-Live response.event. @public */
export interface ResponsesEvent {
  type: string;
  response?: {
    id?: string | null;
    model?: string | null;
    usage?: ResponseUsage | null;
    error?: Record<string, unknown> | null;
    incomplete_details?: Record<string, unknown> | null;
  } | null;
  item?: {
    id?: string | null;
    type?: string | null;
    call_id?: string | null;
    name?: string | null;
    arguments?: string | null;
  } | null;
}
/** Provider error details. Messages can contain customer content. @public */
export interface ErrorBody {
  type?: string | null;
  code?: string | null;
  message?: string;
  param?: string | null;
  client_event_id?: string | null;
}
/** Server fields are optional so missing fields do not end a session. @public */
export type ServerEvent =
  | { type: 'session.started'; session?: { id?: string | null } }
  | { type: 'session.output_audio.delta'; delta?: string }
  | {
      type: 'session.output_transcript.delta' | 'session.input_transcript.delta';
      delta?: string;
      start_ms?: number | null;
      end_ms?: number | null;
    }
  | {
      type: 'session.delegation.created';
      delegation?: { id?: string | null; target?: DelegationTarget | null };
    }
  | { type: 'response.event'; delegation_id?: string | null; event?: ResponsesEvent }
  | DecisionEventEnvelope
  | {
      type: 'session.usage.updated';
      usage?: { seconds?: number };
      context_window?: { usage_ratio?: number | null } | null;
    }
  | {
      type: 'session.closed';
      reason?:
        | 'close_requested'
        | 'expired'
        | 'content'
        | 'remote_hangup'
        | 'connection_lost'
        | null;
      usage?: { seconds?: number };
      context_window?: { usage_ratio?: number | null } | null;
    }
  | { type: 'error'; error?: ErrorBody }
  | {
      type: 'session.updated' | 'session.input_audio.muted' | 'session.input_audio.unmuted';
      client_event_id?: string;
    }
  | {
      /** Sent at the estimated context-injection end; does not indicate speech completion. */
      type:
        | 'session.instructions.appended'
        | 'session.thinking.appended'
        | 'session.commentary.appended';
      client_event_id?: string;
    };
