// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { log } from '@livekit/agents';

export function filterCacheOptions(model: string, options: Record<string, unknown> = {}) {
  if (model !== 'gpt-5.4' || options.prompt_cache_options === undefined) {
    return options;
  }
  log().warn('Ignoring prompt_cache_options because gpt-5.4 does not support them.');
  const filtered = { ...options };
  delete filtered.prompt_cache_options;
  return filtered;
}
