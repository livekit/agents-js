// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { expect, it } from 'vitest';
import {
  type AgentSentenceHandler,
  type AgentTurnHandler,
  BlockResponse,
  type UserTurnHandler,
} from './guardrail.js';

it('accepts synchronous handlers and rejects handlers that return a promise', () => {
  const userTurn: UserTurnHandler = () => new BlockResponse();
  const agentSentence: AgentSentenceHandler = () => undefined;
  // an observer that returns nothing needs no `return undefined`
  const agentTurn: AgentTurnHandler = () => {};

  // @ts-expect-error a handler can't return a promise
  const asyncUserTurn: UserTurnHandler = async () => undefined;
  // @ts-expect-error a handler can't return a promise
  const asyncAgentSentence: AgentSentenceHandler = async () => undefined;
  // @ts-expect-error a handler can't return a promise
  const asyncAgentTurn: AgentTurnHandler = async () => {};

  expect([
    userTurn,
    agentSentence,
    agentTurn,
    asyncUserTurn,
    asyncAgentSentence,
    asyncAgentTurn,
  ]).toHaveLength(6);
});
