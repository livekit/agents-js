// SPDX-FileCopyrightText: 2024 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { DestinationStream, Logger } from 'pino';
import { multistream, pino } from 'pino';
import { build as pinoPretty } from 'pino-pretty';
import { type LoggerOptions, log, loggerOptions, setLoggerState } from './log_core.js';
import { type PinoLogObject, emitToOtel } from './telemetry/pino_otel_transport.js';
import { isPIIAttribute } from './telemetry/redaction.js';

const OTEL_ENABLED_KEY = Symbol.for('@livekit/agents:otelEnabled');

type GlobalState = {
  [OTEL_ENABLED_KEY]?: boolean;
};

const globals = globalThis as typeof globalThis & GlobalState;

// LiveKit Cloud injects this into deployed agents. Child processes inherit it.
const deployedRegion = process.env.LIVEKIT_REGION_NAME || undefined;

export { log, loggerOptions, type LoggerOptions };

const CALLSITE_PATTERN = /^\s*at (?:(.*?) \()?(.+?):(\d+):\d+\)?$/;
const PINO_FRAME_PATTERN =
  /[\\/]node_modules[\\/](?:pino|@opentelemetry[\\/]instrumentation-pino)[\\/]/;

function codeAttributes(): Record<string, string | number> {
  try {
    const holder: { stack?: string } = {};
    Error.captureStackTrace(holder, logMixin);
    const frames = holder.stack?.split('\n').slice(1) ?? [];
    for (const frame of frames) {
      const match = CALLSITE_PATTERN.exec(frame);
      if (!match || PINO_FRAME_PATTERN.test(match[2]!)) continue;

      let filePath = match[2]!;
      if (filePath.startsWith('file:')) filePath = fileURLToPath(filePath);
      return {
        'code.file.path': filePath,
        'code.function.name': match[1] || '<anonymous>',
        'code.line.number': Number(match[3]),
      };
    }
  } catch {
    return {};
  }
  return {};
}

/** Add current process context and defaults without replacing a logger's own bindings. */
function logFields(
  logger: Logger,
  defaults: Record<string, unknown> = {},
): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    ...defaults,
    ...(deployedRegion && { region: deployedRegion }),
    // The root logger gains job context after prewarm loggers have already been created.
    ...log().bindings(),
  };
  for (const key of Object.keys(logger.bindings())) {
    delete fields[key];
  }
  return fields;
}

// Pino 8 passes the logger as a third argument, but its types only declare two arguments.
function logMixin(_mergeObject: object, _level: number, logger = log()): Record<string, unknown> {
  return logFields(logger, codeAttributes());
}

const LOG_ALLOW_PII_ENV = 'LIVEKIT_LOG_ALLOW_PII';
const FALSY = new Set(['0', 'false', 'no', 'off']);

function stdoutStream(pretty: boolean): DestinationStream {
  if (pretty) {
    return pinoPretty({
      colorize: true,
      ...(process.platform === 'win32' && process.stdout.isTTY
        ? { destination: process.stdout }
        : {}),
    });
  }
  return process.stdout;
}

/**
 * Wraps a destination stream and strips `lk.pii.*` keys from each
 * newline-delimited JSON log line before forwarding it.  Non-JSON lines
 * (e.g. pretty-print output) are forwarded unchanged.
 */
class PiiRedactingStream extends Writable {
  constructor(private readonly destination: DestinationStream) {
    super();
  }

  _write(chunk: Buffer, _encoding: string, callback: (error?: Error | null) => void): void {
    try {
      const line = chunk.toString();
      const trimmed = line.trim();
      if (trimmed.startsWith('{')) {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        for (const key of Object.keys(parsed)) {
          if (isPIIAttribute(key)) delete parsed[key];
        }
        this.destination.write(JSON.stringify(parsed) + '\n');
        callback();
        return;
      }
    } catch {
      // fall through and forward the original line
    }
    this.destination.write(chunk);
    callback();
  }
}

const createLogger = ({ pretty, level, allowPii }: LoggerOptions): Logger => {
  const logLevel = level || 'info';

  // Resolve whether PII is allowed: explicit option > env var > default (false).
  const envRaw = process.env[LOG_ALLOW_PII_ENV];
  const piiAllowed =
    allowPii !== undefined
      ? allowPii
      : envRaw !== undefined
        ? !FALSY.has(envRaw.trim().toLowerCase())
        : false;

  const stdout = stdoutStream(pretty);
  const streams: { stream: DestinationStream; level: string }[] = [
    {
      stream: piiAllowed ? stdout : new PiiRedactingStream(stdout),
      level: logLevel,
    },
    { stream: new OtelDestination(), level: 'debug' },
  ];

  return pino(
    {
      level: logLevel,
      serializers: { error: pino.stdSerializers.err },
      mixin: pretty ? (_mergeObject, _level, logger = log()) => logFields(logger) : logMixin,
    },
    multistream(streams),
  );
};

/** @internal */
export const initializeLogger = ({ pretty, level, allowPii }: LoggerOptions) => {
  const options = { pretty, level, allowPii };
  setLoggerState(createLogger(options), options);
};

/**
 * Custom Pino destination that parses JSON logs and emits to OTEL.
 * This receives the FULL serialized log including msg, level, time, etc.
 */
class OtelDestination extends Writable {
  _write(chunk: Buffer, _encoding: string, callback: (error?: Error | null) => void): void {
    try {
      if (!globals[OTEL_ENABLED_KEY]) {
        callback();
        return;
      }

      const line = chunk.toString().trim();
      if (line) {
        const logObj = JSON.parse(line) as PinoLogObject;
        emitToOtel(logObj);
      }
    } catch {
      // Ignore parse errors (e.g., non-JSON lines)
    }
    callback();
  }
}

/**
 * Enable OTEL logging for the existing logger streams.
 *
 * @internal
 */
export const enableOtelLogging = () => {
  if (globals[OTEL_ENABLED_KEY] || !loggerOptions()) {
    console.warn('OTEL logging already enabled or logger not initialized');
    return;
  }
  globals[OTEL_ENABLED_KEY] = true;
};
