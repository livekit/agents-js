// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { type Reasoning, defaultReasoningEffort } from '../models.js';

export function resolveResponsesOptions(
  opts: { model: string; reasoning?: Reasoning | null },
  extraKwargs: Record<string, unknown> = {},
) {
  const { model: override, ...modelOptions } = extraKwargs;
  const model = typeof override === 'string' ? override : opts.model;
  if (opts.reasoning !== undefined) {
    modelOptions.reasoning = opts.reasoning;
  } else if (modelOptions.reasoning === undefined) {
    const effort = defaultReasoningEffort(model);
    if (effort !== undefined) modelOptions.reasoning = { effort };
  }
  return { model, modelOptions };
}
