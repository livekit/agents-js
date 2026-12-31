// SPDX-FileCopyrightText: 2024 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
export {
  CONFIRM_DUPLICATE_PARAM,
  handoff,
  isFunctionTool,
  isProviderTool,
  isTool,
  isToolset,
  ProviderTool,
  sortedToolEntries,
  sortedToolNames,
  tool,
  ToolContext,
  ToolError,
  ToolFlag,
  ToolResult,
  Toolset,
  toToolContext,
  type AgentHandoff,
  type AnonFunctionTool,
  type DuplicateMode,
  type FunctionTool,
  type Tool,
  type ToolCalledEvent,
  type ToolChoice,
  type ToolCompletedEvent,
  type ToolContextEntry,
  type ToolContextLike,
  type ToolOptions,
  type ToolsetContext,
  type ToolsetCreateOptions,
  type ToolType,
} from './tool_context.js';

export { AsyncToolset, type AsyncToolsetCreateOptions } from './async_toolset.js';

export {
  DuplexModel,
  DuplexSession,
  type DuplexAudioFrame,
  type DuplexCapabilities,
  type DuplexOutputTranscriptDelta,
  type DuplexSessionCallbacks,
} from './duplex.js';
export {
  AdaptiveNoiseGate,
  DuplexRealtimeAdapter,
  FixedGate,
  type AdaptiveNoiseGateOptions,
  type AudioGate,
  type AudioGateOptions,
  type DuplexRealtimeAdapterOptions,
} from './duplex_adapter.js';
export type {
  AsyncToolOptions,
  DuplicatePromptArgs,
  ReplyPromptArgs,
  ToolHandlingOptions,
} from '../voice/tool_executor.js';

export {
  AgentHandoffItem,
  AgentConfigUpdate,
  ChatContext,
  ChatMessage,
  Instructions,
  concatInstructions,
  createAudioContent,
  createImageContent,
  FunctionCall,
  FunctionCallOutput,
  type AudioContent,
  type ChatContent,
  type ChatItem,
  type ChatRole,
  type ImageContent,
  type MetricsReport,
} from './chat_context.js';

export type { ProviderFormat } from './provider_format/index.js';
export { convertMidConversationInstructions } from './provider_format/utils.js';

export {
  LLM,
  LLMStream,
  hasResponse,
  type ChatChunk,
  type ChoiceDelta,
  type CollectedResponse,
  type CompletionUsage,
  type LLMCallbacks,
} from './llm.js';

export {
  Choice,
  ChoiceResult,
  DecisionModel,
  DecisionResponse,
  Probability,
  ProbabilityResult,
  Score,
  ScoreResult,
  type Decision,
  type DecisionCapabilities,
  type DecisionKind,
  type DecisionModelCallbacks,
  type DecisionResult,
} from './decisions.js';

export {
  DecisionModelFallbackAdapter,
  type DecisionAvailabilityChangedEvent,
  type DecisionModelFallbackAdapterOptions,
  type DecisionModelFallbackCallbacks,
} from './decision_fallback_adapter.js';

export {
  RealtimeError,
  RealtimeModel,
  RealtimeSession,
  type GenerationCreatedEvent,
  type InputSpeechStartedEvent,
  type InputSpeechStoppedEvent,
  type InputTranscriptionCompleted,
  type MessageGeneration,
  type RealtimeCapabilities,
  type RealtimeModelError,
  type RealtimeSessionOptions,
  type RealtimeSessionReconnectedEvent,
} from './realtime.js';

export {
  RealtimeModelFallbackAdapter,
  type RealtimeAvailabilityChangedEvent,
  type RealtimeModelFallbackAdapterOptions,
} from './realtime_fallback_adapter.js';

export { RemoteChatContext } from './remote_chat_context.js';

export {
  computeChatCtxDiff,
  createToolOptions,
  executeToolCall,
  formatChatHistory,
  oaiParams,
  serializeImage,
  toJsonSchema,
  validateChatContextStructure,
  type ChatContextValidationIssue,
  type ChatContextValidationResult,
  type ChatContextValidationSeverity,
  type FormatChatHistoryOptions,
  type OpenAIFunctionParameters,
  type SerializedImage,
} from './utils.js';

export {
  FallbackAdapter,
  type AvailabilityChangedEvent,
  type FallbackAdapterOptions,
} from './fallback_adapter.js';

export {
  MCPServer,
  MCPServerHTTP,
  MCPServerStdio,
  MCPToolset,
  type MCPHTTPTransportType,
  type MCPServerHTTPOptions,
  type MCPServerOptions,
  type MCPServerStdioOptions,
  type MCPToolCallResult,
  type MCPToolContent,
  type MCPToolDescriptor,
  type MCPToolResultContext,
  type MCPToolResultResolver,
  type MCPToolOptions,
  type MCPToolsetOptions,
} from './mcp.js';
