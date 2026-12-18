// SPDX-FileCopyrightText: 2024 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0

export type MetricsMetadata = {
  /** The provider name (e.g., 'openai', 'anthropic'). */
  modelProvider?: string;
  /** The model name (e.g., 'gpt-4o', 'claude-3-5-sonnet'). */
  modelName?: string;
};

export type AgentMetrics =
  | STTMetrics
  | LLMMetrics
  | DecisionMetrics
  | TTSMetrics
  | VADMetrics
  | EOUMetrics
  | EOTInferenceMetrics
  | RealtimeModelMetrics
  | InterruptionMetrics
  | AvatarMetrics;

export type DecisionMetrics = {
  type: 'decision_metrics';
  label: string;
  requestId: string;
  timestamp: number;
  /** Duration of the request in milliseconds. */
  durationMs: number;
  inputTokens?: number;
  outputTokens?: number;
  metadata?: MetricsMetadata;
};

export type LLMMetrics = {
  type: 'llm_metrics';
  label: string;
  requestId: string;
  timestamp: number;
  /** Duration of the request in milliseconds. */
  durationMs: number;
  /** Time to first token in milliseconds. */
  ttftMs: number;
  cancelled: boolean;
  completionTokens: number;
  promptTokens: number;
  promptCachedTokens: number;
  /** Tokens used to write to the prompt cache. Not all providers report this. */
  cacheCreationTokens?: number;
  /**
   * The number of completion tokens spent on hidden reasoning.
   *
   * Already counted in `completionTokens`; do not add it to totals. Not all providers break
   * reasoning out separately, and it is 0 when they don't.
   */
  reasoningTokens?: number;
  totalTokens: number;
  tokensPerSecond: number;
  speechId?: string;
  /** Metadata for model provider and name tracking. */
  metadata?: MetricsMetadata;
};

export type STTMetrics = {
  type: 'stt_metrics';
  label: string;
  requestId: string;
  timestamp: number;
  /**
   * The request duration in milliseconds, 0.0 if the STT is streaming.
   */
  durationMs: number;
  /**
   * The duration of the pushed audio in milliseconds.
   */
  audioDurationMs: number;
  /** Input audio tokens (for token-based billing). */
  inputTokens?: number;
  /** Output text tokens (for token-based billing). */
  outputTokens?: number;
  /**
   * Whether the STT is streaming (e.g using websocket).
   */
  streamed: boolean;
  /** Metadata for model provider and name tracking. */
  metadata?: MetricsMetadata;
};

export type TTSMetrics = {
  type: 'tts_metrics';
  label: string;
  requestId: string;
  timestamp: number;
  /** Time to first byte in milliseconds. */
  ttfbMs: number;
  /** Total synthesis duration in milliseconds. */
  durationMs: number;
  /** Generated audio duration in milliseconds. */
  audioDurationMs: number;
  cancelled: boolean;
  /** Number of characters synthesized (for character-based billing). */
  charactersCount: number;
  /** Input text tokens (for token-based billing, e.g., OpenAI TTS). */
  inputTokens?: number;
  /** Output audio tokens (for token-based billing, e.g., OpenAI TTS). */
  outputTokens?: number;
  streamed: boolean;
  segmentId?: string;
  speechId?: string;
  /** Metadata for model provider and name tracking. */
  metadata?: MetricsMetadata;
  /**
   * Set when the synthesis was a TTS `FallbackAdapter` recovery check (a short test synthesis
   * sent to an unavailable TTS), not part of any speech.
   */
  recovery?: boolean;
};

export type VADMetrics = {
  type: 'vad_metrics';
  label: string;
  timestamp: number;
  idleTimeMs: number;
  inferenceDurationTotalMs: number;
  inferenceCount: number;
};

export type EOUMetrics = {
  type: 'eou_metrics';
  timestamp: number;
  /**
   * Amount of time between the end of speech from VAD and the decision to end the user's turn.
   * Set to 0.0 if the end of speech was not detected.
   */
  endOfUtteranceDelayMs: number;
  /**
   * Time taken to obtain the transcript after the end of the user's speech.
   * Set to 0.0 if the end of speech was not detected.
   */
  transcriptionDelayMs: number;
  /**
   * Time taken to invoke the user's `Agent.onUserTurnCompleted` callback.
   */
  onUserTurnCompletedDelayMs: number;
  /**
   * The time the user stopped speaking.
   */
  lastSpeakingTimeMs: number;
  /**
   * The ID of the speech handle.
   */
  speechId?: string;
};

export type RealtimeModelMetricsCachedTokenDetails = {
  audioTokens: number;
  textTokens: number;
  imageTokens: number;
};

export type RealtimeModelMetricsInputTokenDetails = {
  audioTokens: number;
  textTokens: number;
  imageTokens: number;
  cachedTokens: number;
  cachedTokensDetails?: RealtimeModelMetricsCachedTokenDetails;
};

export type RealtimeModelMetricsOutputTokenDetails = {
  textTokens: number;
  audioTokens: number;
  imageTokens: number;
};

export type RealtimeModelMetrics = {
  type: 'realtime_model_metrics';
  label: string;
  requestId: string;
  /**
   * The timestamp of the response creation.
   */
  timestamp: number;
  /**
   * The duration of the response from created to done in milliseconds.
   */
  durationMs: number;
  /**
   * The duration of the session connection in milliseconds (for session-based billing like xAI).
   */
  sessionDurationMs?: number;
  /** Time to acquire the realtime connection, in milliseconds. */
  acquireTimeMs?: number;
  /** Whether an existing realtime connection was reused. */
  connectionReused?: boolean;
  /**
   * Time to first audio token in milliseconds. -1 if no audio token was sent.
   */
  ttftMs: number;
  /**
   * Whether the request was cancelled.
   */
  cancelled: boolean;
  /**
   * The number of input tokens used in the Response, including text and audio tokens.
   */
  inputTokens: number;
  /**
   * The number of output tokens sent in the Response, including text and audio tokens.
   */
  outputTokens: number;
  /**
   * The number of output tokens spent on hidden reasoning, as reported by the provider
   * (e.g. Gemini Live's `thoughtsTokenCount`).
   *
   * Already counted in `outputTokens`; do not add it to totals. Left `undefined` when the
   * provider did not report it, so a reported zero stays distinguishable from a missing field.
   */
  reasoningTokens?: number;
  /**
   * The total number of tokens in the Response.
   */
  totalTokens: number;
  /**
   * The number of tokens per second.
   */
  tokensPerSecond: number;
  /**
   * Details about the input tokens used in the Response.
   */
  inputTokenDetails: RealtimeModelMetricsInputTokenDetails;
  /**
   * Details about the output tokens used in the Response.
   */
  outputTokenDetails: RealtimeModelMetricsOutputTokenDetails;
  /** Metadata for model provider and name tracking. */
  metadata?: MetricsMetadata;
};

/**
 * Per-prediction telemetry for the audio EOT (end-of-turn) detector. Emitted
 * by transports on each cloud or local prediction so we can track detection
 * latency and inference time per call.
 */
export type EOTInferenceMetrics = {
  type: 'eot_inference_metrics';
  timestamp: number;
  /** Latest RTT time taken to perform inference, in milliseconds. */
  totalDuration: number;
  /** Latest time taken by the model side, in milliseconds. */
  predictionDuration: number;
  /** Latest total time from audio-frame creation to prediction receive, in milliseconds. */
  detectionDelay: number;
  /** Number of prediction requests served (incremental). */
  numRequests: number;
  metadata?: MetricsMetadata;
};

export type InterruptionMetrics = {
  type: 'interruption_metrics';
  timestamp: number;
  /** Latest RTT time taken to perform inference, in milliseconds. */
  totalDuration: number;
  /** Latest time taken by the model side, in milliseconds. */
  predictionDuration: number;
  /** Latest total time from onset of speech to final prediction, in milliseconds. */
  detectionDelay: number;
  /** Number of interruptions detected (incremental). */
  numInterruptions: number;
  /** Number of backchannels detected (incremental). */
  numBackchannels: number;
  /** Number of requests sent to the model (incremental). */
  numRequests: number;
  metadata?: MetricsMetadata;
};

export type AvatarMetrics = {
  type: 'avatar_metrics';
  timestamp: number;
  /** Delay between forwarding the first audio frame to the avatar and playback start. */
  playbackLatencyMs?: number;
  /** Time when the avatar session was started. */
  sessionStartedAt?: number;
  /** Time when the avatar participant joined and published a video track. */
  avatarJoinedAt?: number;
  metadata?: MetricsMetadata;
};
