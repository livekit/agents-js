// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { checkSource } from './checkExceptionLogging.js';

describe('exception logging check', () => {
  it.each([
    'logger.error(`failed: ${failure}`)',
    'logger.warn("failed: %s", failure)',
    'logger.error("failed: " + failure.message)',
    'const message = String(failure); logger.error(message)',
    'const { message } = failure; logger.error(message)',
    'console.error("failed:", failure)',
    'logger.error(failure)',
    'logger.error(failure, "failed")',
  ])('rejects exception details in %s', (statement) => {
    expect(checkSource(`try { operation(); } catch (failure) { ${statement}; }`)).not.toEqual([]);
  });

  it('checks promise rejections, error callbacks, and typed parameters', () => {
    expect(checkSource('task.catch(reason => logger.error(`${reason}`))')).not.toEqual([]);
    expect(checkSource('socket.on("error", problem => logger.error(problem.message))')).not.toEqual(
      [],
    );
    expect(checkSource('function failed(reason: Error) { logger.error(`${reason}`) }')).not.toEqual(
      [],
    );
  });

  it('allows structured exceptions and safe metadata in messages', () => {
    expect(
      checkSource('task.catch(error => logger.error({ error }, `failed, retry ${attempt}`))'),
    ).toEqual([]);
    expect(checkSource('task.catch(error => logger.error({ error }, "failed"))')).toEqual([]);
  });
});

describe('exception log fields', () => {
  it.each(['ATTR_LK_ERROR', 'ATTR_LK_ERRORS'])('allows redactable fields named by %s', (key) => {
    expect(
      checkSource(`task.catch(error => logger.error({ [${key}]: String(error) }, "failed"))`),
    ).toEqual([]);
  });

  it('checks error messages returned by provider factories', () => {
    expect(
      checkSource('const error = errorFromFrame(frame); logger.error(error.message)'),
    ).not.toEqual([]);
    expect(
      checkSource('const failure = new Error("secret"); logger.error(failure.message)'),
    ).not.toEqual([]);
    expect(checkSource('logger.error(`status: ${status.message}`)')).toEqual([]);
  });

  it('does not confuse a message property name with a caught error binding', () => {
    expect(checkSource('task.catch(error => logger.error({ error }, messages.error))')).toEqual([]);
  });
});

it('allows diagnostic codes and fixed strings', () => {
  expect(
    checkSource(
      'task.catch(error => logger.error({ errorMessage: "invalid options", code: error.code, error }, "failed"))',
    ),
  ).toEqual([]);
  expect(checkSource('function status(error: string) { logger.info(error); }')).toEqual([]);
});

it('allows named structured attributes when exception text is marked for redaction', () => {
  expect(
    checkSource(
      'task.catch(error => { const fields = { error }; logger.error(fields, "failed"); })',
    ),
  ).toEqual([]);
});

it.each([
  'logger.error({ details: String(error) }, "failed")',
  'logger.error({ errorMessage: error.message }, "failed")',
  'logger.error({ detail: error["message"] }, "failed")',
  'logger.error({ detail: error.toString() }, "failed")',
  'logger.error({ ...(error instanceof Error ? { detail: error.message } : {}) }, "failed")',
  'const fields = { detail: error.message }; logger.error(fields, "failed")',
  'const diagnostic = error.message; logger.error({ errorMessage: diagnostic }, "failed")',
  'const { message: detail } = error; logger.error({ detail }, "failed")',
  'const diagnostic = String(error); logger.error({ details: diagnostic }, "failed")',
])('rejects unredacted exception fields in %s', (statement) => {
  expect(checkSource(`task.catch(error => { ${statement}; })`)).not.toEqual([]);
});
