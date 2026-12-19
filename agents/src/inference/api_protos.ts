// SPDX-FileCopyrightText: 2025 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { z } from 'zod';

export const ttsSessionCreateEventSchema = z.object({
  type: z.literal('session.create'),
  sample_rate: z.string(),
  encoding: z.string(),
  model: z.string().optional(),
  voice: z.string().optional(),
  language: z.string().optional(),
  extra: z.record(z.string(), z.unknown()),
  transcript: z.string().optional(),
});

export const ttsGenerationConfigSchema = z.object({
  voice: z.string().optional(),
  language: z.string().optional(),
  model: z.string().optional(),
});

export const ttsInputTranscriptEventSchema = z.object({
  type: z.literal('input_transcript'),
  transcript: z.string(),
  generation_config: ttsGenerationConfigSchema.optional(),
  extra: z.record(z.string(), z.unknown()).optional(),
});

export const ttsSessionFlushEventSchema = z.object({
  type: z.literal('session.flush'),
});

export const ttsSessionCloseEventSchema = z.object({
  type: z.literal('session.close'),
});

export const ttsSessionCreatedEventSchema = z.object({
  type: z.literal('session.created'),
  session_id: z.string(),
});

export const ttsOutputAudioEventSchema = z.object({
  type: z.literal('output_audio'),
  audio: z.string(),
  session_id: z.string(),
});

export const ttsDoneEventSchema = z.object({
  type: z.literal('done'),
  session_id: z.string(),
});

export const ttsSessionClosedEventSchema = z.object({
  type: z.literal('session.closed'),
  session_id: z.string(),
});

export const ttsFallbackActivatedEventSchema = z.object({
  type: z.literal('fallback_activated'),
  session_id: z.string(),
  fallback_type: z
    .enum(['unknown', 'fallback', 'system_default'])
    .or(z.string().transform(() => 'unknown' as const)),
  provider: z.string(),
  model: z.string(),
  voice: z.string(),
  cause: z
    .enum(['unknown', 'timeout', 'provider_error', 'quota_exceeded'])
    .or(z.string().transform(() => 'unknown' as const)),
});

export const ttsErrorEventSchema = z.object({
  type: z.literal('error'),
  // LiveKit Inference sends `code`, `data` and `retryable`; `message` is kept for older senders.
  code: z
    .union([z.string(), z.number()])
    .transform((c) => String(c))
    .optional(),
  data: z.unknown().optional(),
  message: z.string().optional(),
  // `null` is treated like an absent field
  retryable: z.boolean().nullish(),
  session_id: z.string().optional(),
});

export const ttsWordTimestampSchema = z.object({
  word: z.string(),
  start: z.number(),
  end: z.number(),
});

export const ttsCharTimestampSchema = z.object({
  char: z.string(),
  start: z.number(),
  end: z.number(),
});

export const ttsOutputAlignmentEventSchema = z.object({
  type: z.literal('output_alignment'),
  session_id: z.string().optional(),
  words: z.array(ttsWordTimestampSchema).optional(),
  chars: z.array(ttsCharTimestampSchema).optional(),
});

export const ttsClientEventSchema = z.discriminatedUnion('type', [
  ttsSessionCreateEventSchema,
  ttsInputTranscriptEventSchema,
  ttsSessionFlushEventSchema,
  ttsSessionCloseEventSchema,
]);

export const ttsKnownServerEventSchema = z.discriminatedUnion('type', [
  ttsSessionCreatedEventSchema,
  ttsOutputAudioEventSchema,
  ttsOutputAlignmentEventSchema,
  ttsDoneEventSchema,
  ttsSessionClosedEventSchema,
  ttsFallbackActivatedEventSchema,
  ttsErrorEventSchema,
]);

const knownTtsServerEventTypes = new Set([
  'session.created',
  'output_audio',
  'output_alignment',
  'done',
  'session.closed',
  'fallback_activated',
  'error',
]);

export const ttsUnknownServerEventSchema = z
  .object({
    type: z.string().refine((type) => !knownTtsServerEventTypes.has(type)),
  })
  .passthrough();

export const ttsServerEventSchema = z.union([
  ttsKnownServerEventSchema,
  ttsUnknownServerEventSchema,
]);

export type TtsGenerationConfig = z.infer<typeof ttsGenerationConfigSchema>;
export type TtsSessionCreateEvent = z.infer<typeof ttsSessionCreateEventSchema>;
export type TtsInputTranscriptEvent = z.infer<typeof ttsInputTranscriptEventSchema>;
export type TtsSessionFlushEvent = z.infer<typeof ttsSessionFlushEventSchema>;
export type TtsSessionCloseEvent = z.infer<typeof ttsSessionCloseEventSchema>;
export type TtsSessionCreatedEvent = z.infer<typeof ttsSessionCreatedEventSchema>;
export type TtsOutputAudioEvent = z.infer<typeof ttsOutputAudioEventSchema>;
export type TtsWordTimestamp = z.infer<typeof ttsWordTimestampSchema>;
export type TtsCharTimestamp = z.infer<typeof ttsCharTimestampSchema>;
export type TtsOutputAlignmentEvent = z.infer<typeof ttsOutputAlignmentEventSchema>;
export type TtsDoneEvent = z.infer<typeof ttsDoneEventSchema>;
export type TtsSessionClosedEvent = z.infer<typeof ttsSessionClosedEventSchema>;
export type TtsFallbackActivatedEvent = z.infer<typeof ttsFallbackActivatedEventSchema>;
export type TtsErrorEvent = z.infer<typeof ttsErrorEventSchema>;
export type TtsClientEvent = z.infer<typeof ttsClientEventSchema>;
export type TtsServerEvent = z.infer<typeof ttsServerEventSchema>;

// ============================================================================
// STT Schemas
// ============================================================================

// Word-level timing data
export const sttWordSchema = z.object({
  word: z.string().optional().default(''),
  start: z.number().optional().default(0),
  end: z.number().optional().default(0),
  confidence: z.number().optional().default(0.0),
  speaker_id: z.string().nullable().optional(),
  extra: z.unknown().nullable().optional(),
});

const sttWordsSchema = z.preprocess((words) => words ?? [], z.array(sttWordSchema));

// Interim transcript event
export const sttInterimTranscriptEventSchema = z.object({
  type: z.literal('interim_transcript'),
  session_id: z.string().optional(),
  transcript: z.string().optional().default(''),
  language: z.string().optional().default(''),
  start: z.number().optional().default(0),
  duration: z.number().optional().default(0),
  confidence: z.number().optional().default(1.0),
  words: sttWordsSchema,
  speaker_id: z.string().nullable().optional(),
  extra: z.unknown().nullable().optional(),
});

// Final transcript event
export const sttFinalTranscriptEventSchema = z.object({
  type: z.literal('final_transcript'),
  session_id: z.string().optional(),
  transcript: z.string().optional().default(''),
  language: z.string().optional().default(''),
  start: z.number().optional().default(0),
  duration: z.number().optional().default(0),
  confidence: z.number().optional().default(1.0),
  words: sttWordsSchema,
  speaker_id: z.string().nullable().optional(),
  extra: z.unknown().nullable().optional(),
});

// Preflight transcript event (Deepgram Flux turn-detection: EagerEndOfTurn, TurnResumed, StartOfTurn)
export const sttPreflightTranscriptEventSchema = sttInterimTranscriptEventSchema.extend({
  type: z.literal('preflight_transcript'),
});

// Speech onset event reported by providers with server-side detection
export const sttStartOfSpeechEventSchema = z.object({
  type: z.literal('start_of_speech'),
});

// Session created event
export const sttSessionCreatedEventSchema = z.object({
  type: z.literal('session.created'),
  session_id: z.string().optional(),
});

// Session finalized event
export const sttSessionFinalizedEventSchema = z.object({
  type: z.literal('session.finalized'),
});

// Session closed event
export const sttSessionClosedEventSchema = z.object({
  type: z.literal('session.closed'),
});

// Error event
export const sttErrorEventSchema = z
  .object({
    type: z.literal('error'),
    message: z.string().optional(),
    code: z.number().optional(),
    // false for a refusal the gateway repeats on every attempt; absent leaves
    // retrying to the client
    retryable: z.boolean().optional(),
  })
  .passthrough();

// Discriminated union for well-known STT server events
export const sttKnownServerEventSchema = z.discriminatedUnion('type', [
  sttSessionCreatedEventSchema,
  sttSessionFinalizedEventSchema,
  sttSessionClosedEventSchema,
  sttInterimTranscriptEventSchema,
  sttFinalTranscriptEventSchema,
  sttPreflightTranscriptEventSchema,
  sttStartOfSpeechEventSchema,
  sttErrorEventSchema,
]);

const knownSttServerEventTypes = new Set([
  'session.created',
  'session.finalized',
  'session.closed',
  'interim_transcript',
  'final_transcript',
  'preflight_transcript',
  'start_of_speech',
  'error',
]);

export const sttUnknownServerEventSchema = z
  .object({
    type: z.string().refine((type) => !knownSttServerEventTypes.has(type)),
  })
  .passthrough();

export const sttServerEventSchema = z.union([
  sttKnownServerEventSchema,
  sttUnknownServerEventSchema,
]);

// Type exports for STT
export type SttWord = z.infer<typeof sttWordSchema>;
export type SttInterimTranscriptEvent = z.infer<typeof sttInterimTranscriptEventSchema>;
export type SttFinalTranscriptEvent = z.infer<typeof sttFinalTranscriptEventSchema>;
export type SttPreflightTranscriptEvent = z.infer<typeof sttPreflightTranscriptEventSchema>;
export type SttStartOfSpeechEvent = z.infer<typeof sttStartOfSpeechEventSchema>;
export type SttTranscriptEvent =
  | SttInterimTranscriptEvent
  | SttFinalTranscriptEvent
  | SttPreflightTranscriptEvent;
export type SttSessionCreatedEvent = z.infer<typeof sttSessionCreatedEventSchema>;
export type SttSessionFinalizedEvent = z.infer<typeof sttSessionFinalizedEventSchema>;
export type SttSessionClosedEvent = z.infer<typeof sttSessionClosedEventSchema>;
export type SttErrorEvent = z.infer<typeof sttErrorEventSchema>;
export type SttKnownServerEvent = z.infer<typeof sttKnownServerEventSchema>;
export type SttUnknownServerEvent = z.infer<typeof sttUnknownServerEventSchema>;
export type SttServerEvent = z.infer<typeof sttServerEventSchema>;
