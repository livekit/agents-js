// SPDX-FileCopyrightText: 2025 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { ThrowsPromise } from '@livekit/throws-transformer/throws';
import { once } from 'node:events';
import type { InferenceRunner } from '../inference_runner.js';
import { initializeLogger, log } from '../log.js';
import { Future } from '../utils.js';
import type { IPCMessage } from './message.js';

const ORPHANED_TIMEOUT = 15 * 1000;

(async () => {
  if (process.send) {
    const join = new Future();

    // don't do anything on C-c
    // this is handled in cli, triggering a termination of all child processes at once.
    process.on('SIGINT', () => {
      logger.debug('SIGINT received in inference proc');
    });

    // don't do anything on SIGTERM
    // Render uses SIGTERM in autoscale, this ensures the processes are properly drained if needed
    process.on('SIGTERM', () => {
      logger.debug('SIGTERM received in inference proc');
    });

    await once(process, 'message').then(([msg]: IPCMessage[]) => {
      msg = msg!;
      if (msg.case !== 'initializeRequest') {
        throw new Error('first message must be InitializeRequest');
      }
      initializeLogger(msg.value.loggerOptions);
    });
    const logger = log().child({ pid: process.pid });

    const runners: { [id: string]: InferenceRunner } = await ThrowsPromise.all(
      Object.entries(JSON.parse(process.argv[2]!)).map(async ([k, v]) => {
        return [
          k,
          await import(v as string).then((m) => {
            // Handle both ESM (m.default is the class) and CJS (m.default.default is the class)
            const Runner = typeof m.default === 'function' ? m.default : m.default?.default;
            if (typeof Runner !== 'function') {
              throw new Error(
                `Unable to load inference runner: Missing or invalid default export in ${v}`,
              );
            }
            return new Runner();
          }),
        ];
      }),
    ).then(Object.fromEntries);

    await ThrowsPromise.all(
      Object.entries(runners).map(async ([runner, v]) => {
        logger.child({ runner }).debug('initializing inference runner');
        await v.initialize();
      }),
    );
    logger.debug('all inference runners initialized');
    process.send({ case: 'initializeResponse' });

    const orphanedTimeout = setTimeout(() => {
      logger.warn('inference process orphaned, shutting down');
      process.exit();
    }, ORPHANED_TIMEOUT);

    const handleInferenceRequest = async ({
      method,
      requestId,
      data,
    }: {
      method: string;
      requestId: string;
      data: unknown;
    }) => {
      if (!runners[method]) {
        logger.child({ method }).warn('unknown inference method');
      }

      try {
        const resp = await runners[method]!.run(data);
        process.send!({
          case: 'inferenceResponse',
          value: { requestId, data: resp },
        } satisfies IPCMessage);
      } catch (error) {
        process.send!({
          case: 'inferenceResponse',
          value: { requestId, error: error instanceof Error ? error.message : String(error) },
        } satisfies IPCMessage);
      }
    };

    const messageHandler = (msg: IPCMessage) => {
      switch (msg.case) {
        case 'pingRequest':
          orphanedTimeout.refresh();
          process.send!({
            case: 'pongResponse',
            value: { lastTimestamp: msg.value.timestamp, timestamp: Date.now() },
          });
          break;
        case 'shutdownRequest':
          logger.debug('inference process received shutdown request');
          clearTimeout(orphanedTimeout);
          // Remove our message handler to stop processing new messages
          process.off('message', messageHandler);
          ThrowsPromise.all(Object.values(runners).map((r) => r.close()))
            .then(() => {
              logger.debug('inference runners closed');
              process.send!({ case: 'done' });
              join.resolve();
            })
            .catch((err) => {
              logger.error({ error: err }, 'failed to close inference runners');
            });
          break;
        case 'inferenceRequest':
          handleInferenceRequest(msg.value);
      }
    };

    process.on('message', messageHandler);

    await join.await;

    logger.debug('inference process shutdown');

    return process.exitCode;
  }
})();
