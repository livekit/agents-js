// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { type APIConnectOptions, DEFAULT_API_CONNECT_OPTIONS } from '@livekit/agents';

const inheritedAPITimeout = Symbol.for('livekit.agents.inheritedAPITimeout');

export const DEFAULT_GATEWAY_URL = 'https://gateway.vlm.run';
export const DEFAULT_CONN_OPTIONS: APIConnectOptions = {
  ...DEFAULT_API_CONNECT_OPTIONS,
  timeoutMs: 70_000,
};

export function connOptionsOrDefault(connOptions: APIConnectOptions): APIConnectOptions {
  return connOptions === DEFAULT_API_CONNECT_OPTIONS ||
    (connOptions as APIConnectOptions & { [inheritedAPITimeout]?: true })[inheritedAPITimeout]
    ? { ...connOptions, timeoutMs: DEFAULT_CONN_OPTIONS.timeoutMs }
    : connOptions;
}

export function gatewayURL(baseURL?: string): string {
  let url =
    baseURL ||
    process.env.VLMRUN_GATEWAY_BASE_URL ||
    process.env.VLMRUN_GATEWAY_URL ||
    DEFAULT_GATEWAY_URL;
  url = url.replace(/\/+$/, '');
  if (url.endsWith('/v1')) url = url.slice(0, -3);
  if (url.endsWith('/openai')) url = url.slice(0, -7);
  return url;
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
