// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0

// Lowest tier these accept is "none"; all other supported models default to "minimal" unless
// listed in REASONING_EFFORT_LOW_MODELS.
export const REASONING_EFFORT_NONE_MODELS: ReadonlySet<string> = new Set([
  'gpt-6.1-terra',
  'gpt-6-luna',
  'gpt-6-sol',
  'gpt-5.6',
  'gpt-5.6-luna',
  'gpt-5.6-sol',
  'gpt-5.6-terra',
  'gpt-5.5',
  'gpt-5.4',
  'gpt-5.4-mini',
  'gpt-5.4-nano',
  'gpt-5.2',
  'gpt-5.1',
]);

// Lowest tier these accept is "low": they reject both "none" and "minimal".
export const REASONING_EFFORT_LOW_MODELS: ReadonlySet<string> = new Set([
  'gpt-6-astra',
  'gpt-6.1-sol',
  'gpt-6.3-astra',
  'gpt-6.2-astra',
  'gpt-6.2-sol',
]);

// These models reject every reasoning effort except "none" when function tools are attached to
// /v1/chat/completions.
export const REASONING_EFFORT_TOOL_REQUIRES_NONE_MODELS: ReadonlySet<string> = new Set([
  'gpt-6.1-terra',
  'gpt-6-luna',
  'gpt-6-sol',
  'gpt-5.6',
  'gpt-5.6-luna',
  'gpt-5.6-sol',
  'gpt-5.6-terra',
  'gpt-5.5',
]);

// These models only support function tools through the Responses API.
export const TOOLS_REQUIRE_RESPONSES_API_MODELS: ReadonlySet<string> = new Set([
  'gpt-6-astra',
  'gpt-6.1-sol',
  'gpt-6.3-astra',
  'gpt-6.2-astra',
  'gpt-6.2-sol',
]);
