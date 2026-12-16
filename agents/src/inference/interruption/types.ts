// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { AudioFrame } from '@livekit/rtc-node';
import type { Span } from '@opentelemetry/api';
import type { ReadableStream } from 'node:stream/web';

export interface OverlappingSpeechEvent {
  type: 'overlapping_speech';
  detectedAt: number;
  isInterruption: boolean;
  /**
   * True when the overlap ended because the agent finished speaking rather than the user.
   * The user may still be talking, so `isInterruption` (always false here) is inconclusive
   * and must not be treated as a confirmed backchannel verdict.
   */
  agentEnded?: boolean;
  totalDurationInS: number;
  predictionDurationInS: number;
  detectionDelayInS: number;
  overlapStartedAt?: number;
  speechInput?: Int16Array;
  probabilities?: number[];
  probability: number;
  numRequests: number;
}

/**
 * Configuration options for interruption detection.
 */
export interface InterruptionOptions {
  sampleRate: number;
  threshold?: number;
  minFrames: number;
  maxAudioDurationInS: number;
  audioPrefixDurationInS: number;
  detectionIntervalInS: number;
  inferenceTimeout: number;
  minInterruptionDurationInS: number;
  baseUrl: string;
  apiKey: string;
  apiSecret: string;
}

/**
 * API connection options for transport layers.
 */
export interface ApiConnectOptions {
  maxRetries: number;
  retryInterval: number;
  timeout: number;
}

/** The agent started playing audio. */
export interface AgentSpeechStartedEvent {
  type: 'agent-speech-started';
}

/** The agent stopped playing audio. */
export interface AgentSpeechEndedEvent {
  type: 'agent-speech-ended';
}

/** User speech began to overlap agent speech. */
export interface OverlapSpeechStartedEvent {
  type: 'overlap-speech-started';
  /** Duration of the speech segment in milliseconds (matches VADEvent.speechDuration units). */
  speechDuration: number;
  /** Absolute timestamp (ms) when overlap speech started, computed at call-site. */
  startedAt: number;
}

/** User and agent speech stopped overlapping. */
export interface OverlapSpeechEndedEvent {
  type: 'overlap-speech-ended';
  /** Absolute timestamp (ms) when overlap speech ended, used as the non-interruption event timestamp. */
  endedAt: number;
  /** Whether the overlap ended because agent speech ended, not because user speech ended. */
  agentEnded?: boolean;
}

/** @internal Adaptive-detector tracing metadata that is not exposed to custom detectors. */
export interface _TracedOverlapSpeechStartedEvent extends OverlapSpeechStartedEvent {
  userSpeakingSpan: Span;
}

export interface Flush {
  type: 'flush';
}

/** Audio and speech-boundary records supplied to an interruption detector stream. */
export type InterruptionDataFrameType =
  | AudioFrame
  | AgentSpeechStartedEvent
  | AgentSpeechEndedEvent
  | OverlapSpeechStartedEvent
  | OverlapSpeechEndedEvent;

/**
 * A stream of interruption verdicts created by an interruption detector.
 *
 * The session pushes user audio and speech-boundary records and consumes one verdict per overlap.
 */
export interface InterruptionStream {
  pushFrame(frame: InterruptionDataFrameType): void | Promise<void>;
  flush(): void | Promise<void>;
  endInput(): void | Promise<void>;
  close(): void | Promise<void>;
  stream(): ReadableStream<OverlappingSpeechEvent>;
}

// Old names remain internal aliases while callers migrate to the public event names.
export type AgentSpeechStarted = AgentSpeechStartedEvent;
export type AgentSpeechEnded = AgentSpeechEndedEvent;
export type OverlapSpeechStarted = OverlapSpeechStartedEvent;
export type OverlapSpeechEnded = OverlapSpeechEndedEvent;

/**
 * Union type for all stream control signals.
 */
export type InterruptionSentinel =
  | AgentSpeechStartedEvent
  | AgentSpeechEndedEvent
  | OverlapSpeechStartedEvent
  | OverlapSpeechEndedEvent
  | Flush;
