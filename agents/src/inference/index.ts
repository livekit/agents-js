// SPDX-FileCopyrightText: 2025 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import * as duplex from './duplex.js';
import * as eot from './eot/index.js';
import * as llm from './llm.js';
import * as realtime from './realtime.js';
import * as stt from './stt.js';
import * as tts from './tts.js';

export { eot };

export { DecisionModel, type DecisionModelOptions, type DecisionModels } from './decision_model.js';

export {
  TurnDetector,
  TurnDetectorStreamImpl,
  LOCAL_LANGUAGES,
  CloudTransport,
  LocalTransport,
  ThresholdOptions,
  type TurnDetectorOptions,
  type CloudTransportOptions,
  type ThresholdOverride,
  type TurnDetectorModel,
  type TurnDetectorVersion,
} from './eot/index.js';

export { VAD, type VADOptions, type VADModels } from './vad.js';

export {
  AdaptiveInterruptionDetector,
  InterruptionDetector,
  type AdaptiveInterruptionDetectorOptions,
  type InterruptionCallbacks,
} from './interruption/interruption_detector.js';
export { InterruptionDetectionError } from './interruption/errors.js';
export {
  type AgentSpeechEndedEvent,
  type AgentSpeechStartedEvent,
  type InterruptionDataFrameType,
  type InterruptionStream,
  type OverlapSpeechEndedEvent,
  type OverlapSpeechStartedEvent,
  type OverlappingSpeechEvent,
} from './interruption/types.js';

export {
  AvatarSession,
  parseAvatarModel,
  type AvatarModel,
  type AvatarSessionOptions,
  type AvatarSessionStartOptions,
  type LemonSliceOptions,
} from './avatar.js';

export {
  LLM,
  LLMStream,
  type ChatCompletionOptions,
  type GatewayOptions,
  type InferenceLLMOptions,
  type LLMModels,
  type XAIModels,
  type ZAIModels,
  llmFromModelString,
} from './llm.js';

export { type InferenceClass } from './utils.js';

export {
  RealtimeModel,
  RealtimeSession,
  isRealtimeModel,
  type OpenAIRealtimeModels,
  type RealtimeModelOptions,
  type RealtimeModels,
  type XAIRealtimeModels,
} from './realtime.js';

export {
  DuplexModel,
  DuplexSession,
  isDuplexModel,
  type DuplexModelOptions,
  type DuplexModels,
  type DuplexOptions,
  type DecisionsOptions,
  type DecisionsTrigger,
  type DecisionEventEnvelope,
  type OpenAIDuplexOptions,
  type OpenAIResponsesOptions,
} from './duplex.js';

export {
  normalizeSTTFallback,
  parseSTTModelString,
  STT,
  type DeepgramFluxModels,
  type DeepgramFluxOptions,
  type InworldSTTModels,
  type InworldSTTOptions,
  type STTFallbackModel,
  type STTFallbackModelType,
  type STTLanguages,
  type STTModels,
  type ModelWithLanguage as STTModelString,
  type STTOptions,
  type XaiSTTModels,
  type XaiOptions as XaiSTTOptions,
} from './stt.js';

export {
  normalizeTTSFallback,
  parseTTSModelString,
  TTS,
  type FallbackActivatedEvent,
  type GoogleTTSModels,
  type GoogleTTSOptions,
  type TTSFallbackModel,
  type TTSFallbackModelType,
  type TTSModels,
  type ModelWithVoice as TTSModelString,
  type TTSOptions,
  type XaiTTSModels,
  type XaiTTSOptions,
} from './tts.js';

export { duplex, llm, realtime, stt, tts };
