// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  type APIConnectOptions,
  DEFAULT_API_CONNECT_OPTIONS,
  type _SessionLLMConnectOptions,
  _inheritedAPITimeout,
} from '@livekit/agents';

export const DEFAULT_GATEWAY_URL = 'https://gateway.vlm.run';
const DEFAULT_TIMEOUT_MS = 70_000;

export function connOptionsOrDefault(
  connOptions: APIConnectOptions | undefined,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): APIConnectOptions {
  return !connOptions ||
    connOptions === DEFAULT_API_CONNECT_OPTIONS ||
    (connOptions as _SessionLLMConnectOptions)[_inheritedAPITimeout]
    ? { ...DEFAULT_API_CONNECT_OPTIONS, ...connOptions, timeoutMs }
    : connOptions;
}

export function gatewayURL(baseURL?: string): string {
  let url =
    baseURL ||
    process.env.VLMRUN_GATEWAY_BASE_URL ||
    process.env.VLMRUN_GATEWAY_URL ||
    DEFAULT_GATEWAY_URL;
  url = url.replace(/\/+$/, '');
  return url.replace(/(?:\/v1\/openai|\/openai\/v1|\/v1|\/openai)$/, '');
}

export function openAIBaseURL(baseURL?: string): string {
  return `${gatewayURL(baseURL)}/openai`;
}

export function resolveAPIKey(apiKey?: string): string | undefined {
  return apiKey || process.env.VLMRUN_API_KEY || undefined;
}

export function clientHeaders(apiKey?: string): Record<string, string> {
  return {
    'X-VLMRun-Client': `livekit-agents/${__PACKAGE_VERSION__}`,
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
  };
}
