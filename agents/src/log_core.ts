// SPDX-FileCopyrightText: 2024 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { Logger } from 'pino';

/** @internal */
export type LoggerOptions = {
  pretty: boolean;
  level?: string;
  /**
   * When `false` (the default), `lk.pii.*` fields are stripped from every log
   * line written to stdout so that user transcripts and tool-call arguments never
   * reach the container log sink in self-hosted deployments.
   *
   * Set to `true`, or set the `LIVEKIT_LOG_ALLOW_PII` environment variable to a
   * truthy value (`1`, `true`, `yes`, `on`), to let the raw fields through.
   */
  allowPii?: boolean;
};

// Use Symbol.for() + globalThis to create process-wide singletons.
// This avoids the "dual package hazard". Symbol.for() returns the same Symbol
// across all module instances, and globalThis is shared process-wide.
const LOGGER_KEY = Symbol.for('@livekit/agents:logger');
const LOGGER_OPTIONS_KEY = Symbol.for('@livekit/agents:loggerOptions');

type GlobalState = {
  [LOGGER_KEY]?: Logger;
  [LOGGER_OPTIONS_KEY]?: LoggerOptions;
};

const globals = globalThis as typeof globalThis & GlobalState;

/** @internal */
export const loggerOptions = (): LoggerOptions | undefined => globals[LOGGER_OPTIONS_KEY];

/** @internal */
export const log = (): Logger => {
  const logger = globals[LOGGER_KEY];
  if (!logger) {
    throw new TypeError('logger not initialized. did you forget to run initializeLogger()?');
  }
  return logger;
};

/**
 * Like {@link log}, but returns undefined before initializeLogger() has run.
 * For best-effort logging from code that may run outside a worker.
 */
export const tryLog = (): Logger | undefined => globals[LOGGER_KEY];

/** @internal */
export const setLoggerState = (logger: Logger, options: LoggerOptions): void => {
  globals[LOGGER_OPTIONS_KEY] = options;
  globals[LOGGER_KEY] = logger;
};
