// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
/**
 * @deprecated `TaskGroup` has moved to the stable `workflows` namespace.
 * Import it as `workflows.TaskGroup`. This `beta` re-export is a temporary
 * compatibility alias and will be removed in a future release.
 */
export { TaskGroup } from './workflows/index.js';
/**
 * @deprecated Import from the stable `workflows` namespace instead (e.g.
 * `workflows.TaskGroupResult`). These `beta` re-exports are temporary
 * compatibility aliases and will be removed in a future release.
 */
export type { TaskCompletedEvent, TaskGroupOptions, TaskGroupResult } from './workflows/index.js';
/**
 * @deprecated `WarmTransferTask` has moved to the stable `workflows` namespace.
 * Import it as `workflows.WarmTransferTask`. This `beta` re-export is a temporary
 * compatibility alias and will be removed in a future release.
 */
export { WarmTransferTask } from './workflows/index.js';
/**
 * @deprecated Import from the stable `workflows` namespace instead (e.g.
 * `workflows.WarmTransferResult`). These `beta` re-exports are temporary
 * compatibility aliases and will be removed in a future release.
 */
export type {
  WarmTransferResult,
  WarmTransferTaskOptions,
  InstructionParts,
} from './workflows/index.js';
export { Instructions } from '../llm/index.js';
/** Beta speech-to-speech translation primitives. */
export * as translation from './translation/index.js';
export { TranslationModel, TranslationSession } from './translation/index.js';
export {
  BlockResponse,
  DecisionGuardrail,
  GuardrailDecisionEvent,
  SteerResponse,
  type AgentSentenceCheckOptions,
  type AgentSentenceHandler,
  type AgentTurnCheckOptions,
  type AgentTurnHandler,
  type DirectToolCalls,
  type SteerOptions,
  type GuardrailCheckUpdate,
  type GuardrailHook,
  type GuardrailInput,
  type GuardrailOnError,
  type UserTurnCheckOptions,
  type UserTurnHandler,
} from './guardrail.js';
export {
  END_CALL_DESCRIPTION,
  createEndCallTool,
  sendDtmfEvents,
  type DtmfEvent,
  type EndCallToolCalledEvent,
  type EndCallToolCompletedEvent,
  type EndCallToolOptions,
} from './tools/index.js';
