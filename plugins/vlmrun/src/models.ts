// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { VLMRunChatModels } from '@livekit/agents-plugin-openai';

/** The same list used by the OpenAI plugin's VLM Run chat-completions adapter. @public */
export type ChatModels = VLMRunChatModels;

/** System One decision models on the VLM Run gateway. @public */
export type DecisionModels =
  | 'qwen/qwen3.8-27b'
  | 'qwen/qwen3.5-0.8b'
  | 'google/gemma-4-26b-a4b-it'
  | 'google/diffusiongemma-26b-a4b-it';

/** Editor hints for realtime vision models; any realtime model id is accepted. @public */
export type VisionModels = 'google/gemma4-e2b-it:realtime' | 'vlm-run/live-preview';
