// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0

/** Chat-capable vision-language models on the VLM Run gateway. @public */
export type ChatModels =
  | 'qwen/qwen3.8-27b'
  | 'qwen/qwen3.5-0.8b'
  | 'google/gemma-4-26b-a4b-it'
  | 'google/diffusiongemma-26b-a4b-it'
  | 'google/gemini-3.5-flash-lite'
  | 'google/gemini-3.7-flash'
  | 'google/gemini-3.8-flash'
  | 'google/gemini-4-argon'
  | 'google/gemini-4-carbon'
  | 'google/gemini-robotics-er-2-preview'
  | 'moonshotai/kimi-k3'
  | 'minimax/minimax-m3'
  | 'meta/muse-glimmer-30b'
  | 'meta/muse-spark-1.2';

/** System One decision models on the VLM Run gateway. @public */
export type DecisionModels =
  | 'qwen/qwen3.8-27b'
  | 'qwen/qwen3.5-0.8b'
  | 'google/gemma-4-26b-a4b-it'
  | 'google/diffusiongemma-26b-a4b-it';

const TEMPERATURE_TOP_P = new Set(['temperature', 'topP']);

export const SUPPORTED_SAMPLING: Readonly<Record<string, ReadonlySet<string>>> = {
  'qwen/qwen3.8-27b': TEMPERATURE_TOP_P,
  'qwen/qwen3.5-0.8b': TEMPERATURE_TOP_P,
  'google/gemma-4-26b-a4b-it': TEMPERATURE_TOP_P,
  'google/diffusiongemma-26b-a4b-it': new Set(['topP']),
  'google/gemini-3.5-flash-lite': TEMPERATURE_TOP_P,
  'google/gemini-3.7-flash': TEMPERATURE_TOP_P,
  'google/gemini-3.8-flash': TEMPERATURE_TOP_P,
  'google/gemini-4-argon': TEMPERATURE_TOP_P,
  'google/gemini-4-carbon': TEMPERATURE_TOP_P,
  'google/gemini-robotics-er-2-preview': TEMPERATURE_TOP_P,
  'moonshotai/kimi-k3': TEMPERATURE_TOP_P,
  'minimax/minimax-m3': TEMPERATURE_TOP_P,
  'meta/muse-glimmer-30b': TEMPERATURE_TOP_P,
  'meta/muse-spark-1.2': TEMPERATURE_TOP_P,
};
