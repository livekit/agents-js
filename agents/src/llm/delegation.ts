// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { LLMMetrics } from '../metrics/base.js';
import type { FunctionCall } from './chat_context.js';

/** One finished response from a delegated model. @internal */
export class _DelegatedResponse {
  readonly delegationId: string | null;
  readonly provider: string;
  readonly model: string;
  readonly startedAt: number;
  endedAt: number;
  responseId?: string;
  responseModel?: string;
  metrics?: LLMMetrics;
  readonly instructions?: string;
  text: string;
  readonly functionCalls: FunctionCall[];
  error?: string;
  final: boolean;

  constructor(params: {
    delegationId: string | null;
    provider: string;
    model: string;
    startedAt: number;
    endedAt: number;
    responseId?: string;
    responseModel?: string;
    metrics?: LLMMetrics;
    instructions?: string;
    text?: string;
    functionCalls?: FunctionCall[];
    error?: string;
    final?: boolean;
  }) {
    this.delegationId = params.delegationId;
    this.provider = params.provider;
    this.model = params.model;
    this.startedAt = params.startedAt;
    this.endedAt = params.endedAt;
    this.responseId = params.responseId;
    this.responseModel = params.responseModel;
    this.metrics = params.metrics;
    this.instructions = params.instructions;
    this.text = params.text ?? '';
    this.functionCalls = params.functionCalls ?? [];
    this.error = params.error;
    this.final = params.final ?? false;
  }
}
