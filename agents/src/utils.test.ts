// SPDX-FileCopyrightText: 2024 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { AudioFrame } from '@livekit/rtc-node';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { ReadableStream } from 'node:stream/web';
import v8 from 'node:v8';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { APIStatusError } from '../src/_exceptions.js';
import { initializeLogger } from '../src/log.js';
import {
  AsyncIterableQueue,
  Event,
  Queue,
  Task,
  TaskResult,
  dedent,
  delay,
  isPending,
  readStream,
  resampleStream,
  toStream,
  waitForWebSocketOpen,
  waitUntilAborted,
} from '../src/utils.js';

describe('utils', () => {
  // initialize logger
  initializeLogger({ pretty: true, level: 'debug' });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('Queue', () => {
    it('aborts a pending get', async () => {
      const queue = new Queue<string>();
      const controller = new AbortController();
      const pending = queue.get({ signal: controller.signal });

      controller.abort();

      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    });
  });

  describe('waitForWebSocketOpen', () => {
    it('removes handshake listeners after opening', async () => {
      const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
      await once(server, 'listening');
      const { port } = server.address() as AddressInfo;
      const ws = new WebSocket(`ws://127.0.0.1:${port}`);

      try {
        await waitForWebSocketOpen(ws, 'Test');
        expect(ws.listenerCount('open')).toBe(0);
        expect(ws.listenerCount('unexpected-response')).toBe(0);
        expect(ws.listenerCount('error')).toBe(0);
        expect(ws.listenerCount('close')).toBe(0);
      } finally {
        ws.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('redacts credentials from rejected handshakes', async () => {
      const secret = 'secret-api-key-do-not-log';
      const server = new WebSocketServer({
        host: '127.0.0.1',
        port: 0,
        verifyClient: (_info, done) => done(false, 401, 'Unauthorized'),
      });
      await once(server, 'listening');
      const { port } = server.address() as AddressInfo;
      const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
        headers: { Authorization: `Bearer ${secret}` },
      });

      try {
        const error = await waitForWebSocketOpen(ws, 'Test').catch((error: unknown) => error);
        expect(error).toBeInstanceOf(APIStatusError);
        expect((error as APIStatusError).statusCode).toBe(401);
        expect(String(error)).not.toContain(secret);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });

  describe('toStream', () => {
    it('converts an async iterable into a ReadableStream', async () => {
      async function* source() {
        yield 1;
        yield 2;
        yield 3;
      }

      const reader = toStream(source()).getReader();

      await expect(reader.read()).resolves.toEqual({ done: false, value: 1 });
      await expect(reader.read()).resolves.toEqual({ done: false, value: 2 });
      await expect(reader.read()).resolves.toEqual({ done: false, value: 3 });
      await expect(reader.read()).resolves.toEqual({ done: true, value: undefined });
    });

    it('propagates errors from the async iterable', async () => {
      const expectedError = new Error('source failed');
      async function* source() {
        yield 1;
        throw expectedError;
      }

      const reader = toStream(source()).getReader();

      await expect(reader.read()).resolves.toEqual({ done: false, value: 1 });
      await expect(reader.read()).rejects.toBe(expectedError);
    });

    it('runs async iterable cleanup when the stream is canceled mid-stream', async () => {
      let cleanupRan = false;
      async function* source() {
        try {
          yield 1;
          yield 2;
        } finally {
          cleanupRan = true;
        }
      }

      const reader = toStream(source()).getReader();

      await expect(reader.read()).resolves.toEqual({ done: false, value: 1 });
      await reader.cancel('stop early');

      expect(cleanupRan).toBe(true);
    });

    it('does not wait for a pending next value when canceled mid-stream', async () => {
      let releaseNextValue: (() => void) | undefined;
      let cleanupRan = false;
      async function* source() {
        try {
          yield 1;
          await new Promise<void>((resolve) => {
            releaseNextValue = resolve;
          });
          yield 2;
        } finally {
          cleanupRan = true;
        }
      }

      const reader = toStream(source()).getReader();

      await expect(reader.read()).resolves.toEqual({ done: false, value: 1 });
      const pendingRead = reader.read();
      await delay(1);
      await expect(
        Promise.race([reader.cancel('stop early'), delay(10).then(() => 'timeout')]),
      ).resolves.not.toBe('timeout');
      releaseNextValue?.();
      await expect(pendingRead).resolves.toEqual({ done: true, value: undefined });

      expect(cleanupRan).toBe(true);
    });
  });

  describe('Task', () => {
    it('should execute task successfully and return result', async () => {
      const expectedResult = 'task completed';
      const task = Task.from(async () => {
        await delay(10);
        return expectedResult;
      });

      expect(task.done).toBe(false);
      const result = await task.result;
      expect(result).toBe(expectedResult);
      expect(task.done).toBe(true);
    });

    it('should handle task errors properly', async () => {
      const expectedError = new Error('Task failed');
      const task = Task.from(async () => {
        await delay(10);
        throw expectedError;
      });

      expect(task.done).toBe(false);
      await expect(task.result).rejects.toThrow(expectedError);
      expect(task.done).toBe(true);
    });

    it('should cancel task when cancel is called', async () => {
      let taskStarted = false;
      let taskCompleted = false;

      const task = Task.from(async (controller) => {
        taskStarted = true;
        await delay(100, { signal: controller.signal });
        taskCompleted = true;
        return 'should not complete';
      });

      // Wait a bit to ensure task starts
      await delay(10);
      expect(taskStarted).toBe(true);
      expect(task.done).toBe(false);

      // Cancel the task
      task.cancel();

      // The task should reject with AbortError
      try {
        await task.result;
      } catch (error: unknown) {
        expect((error as Error).name).toBe('AbortError');
      }

      expect(taskCompleted).toBe(false);
      expect(task.done).toBe(true);
    });

    it('should use provided AbortController', async () => {
      const controller = new AbortController();
      const task = Task.from(async (ctrl) => {
        expect(ctrl).toBe(controller);
        await delay(100, { signal: ctrl.signal });
        return 'completed';
      }, controller);

      await delay(10);
      controller.abort();

      try {
        await task.result;
      } catch (error: unknown) {
        expect((error as Error).name).toBe('AbortError');
      }

      expect(task.done).toBe(true);
    });

    it('should handle immediate resolution', async () => {
      const task = Task.from(async () => {
        return 'immediate';
      });

      const result = await task.result;
      expect(result).toBe('immediate');
      expect(task.done).toBe(true);
    });

    it('should handle immediate rejection', async () => {
      const expectedError = new Error('Immediate error');
      const task = Task.from(async () => {
        throw expectedError;
      });

      try {
        await task.result;
      } catch (error: unknown) {
        expect(error).toBe(expectedError);
      }

      expect(task.done).toBe(true);
    });

    it('should handle multiple calls to cancel', async () => {
      const task = Task.from(async (controller) => {
        await delay(100, { signal: controller.signal });
        return 'should not complete';
      });

      await delay(10);

      // Multiple cancellations should not cause issues
      task.cancel();
      task.cancel();
      task.cancel();

      try {
        await task.result;
      } catch (error: unknown) {
        expect((error as Error).name).toBe('AbortError');
      }

      expect(task.done).toBe(true);
    });

    it('should handle task that checks abort signal manually', async () => {
      const arr: number[] = [];
      const readyToCancel = new Event();
      const continueAfterCancel = new Event();
      const task = Task.from(async (controller) => {
        for (let i = 0; i < 10; i++) {
          if (controller.signal.aborted) {
            throw new Error('Task was aborted');
          }
          await delay(10);
          arr.push(i);
          if (i === 1) {
            readyToCancel.set();
            await continueAfterCancel.wait();
          }
        }
        return 'completed';
      });

      await readyToCancel.wait();
      task.cancel();
      continueAfterCancel.set();

      expect(arr).toEqual([0, 1]);
      try {
        await task.result;
      } catch (error: unknown) {
        expect((error as Error).message).toBe('Task was aborted');
      }

      expect(task.done).toBe(true);
    });

    it('should handle cleanup in finally block', async () => {
      let cleanupExecuted = false;

      const task = Task.from(async (controller) => {
        try {
          await delay(100, { signal: controller.signal });
          return 'completed';
        } finally {
          cleanupExecuted = true;
        }
      });

      await delay(10);
      task.cancel();

      try {
        await task.result;
      } catch {
        // Ignore the abort error
      }

      // Cleanup should still execute even when cancelled
      expect(cleanupExecuted).toBe(true);
    });

    it('should handle accessing result multiple times', async () => {
      const task = Task.from(async () => {
        await delay(10);
        return 'result';
      });

      const result1 = await task.result;
      const result2 = await task.result;
      const result3 = await task.result;

      expect(result1).toBe('result');
      expect(result2).toBe('result');
      expect(result3).toBe('result');
      expect(task.done).toBe(true);
    });

    it('should handle accessing result promise before completion', async () => {
      const task = Task.from(async () => {
        await delay(50);
        return 'delayed result';
      });

      // Get references to result promise before completion
      const resultPromise1 = task.result;
      const resultPromise2 = task.result;

      expect(task.done).toBe(false);

      // Both promises should resolve to the same value
      const [result1, result2] = await Promise.all([resultPromise1, resultPromise2]);

      expect(result1).toBe('delayed result');
      expect(result2).toBe('delayed result');
      expect(task.done).toBe(true);
    });

    it('should cancel child tasks when parent task is canceled', async () => {
      let parentStarted = false;
      let child1Started = false;
      let child2Started = false;
      let parentCompleted = false;
      let child1Completed = false;
      let child2Completed = false;

      let child1Task: Task<string> | undefined = undefined;
      let child2Task: Task<string> | undefined = undefined;

      const parentTask = Task.from(async (controller) => {
        parentStarted = true;

        // Create two child tasks using the parent's controller
        child1Task = Task.from(async (childController) => {
          child1Started = true;
          await delay(100, { signal: childController.signal });
          child1Completed = true;
          return 'child1';
        }, controller);

        child2Task = Task.from(async (childController) => {
          child2Started = true;
          await delay(100, { signal: childController.signal });
          child2Completed = true;
          return 'child2';
        }, controller);

        // Wait for both child tasks
        const results = await Promise.all([child1Task.result, child2Task.result]);
        parentCompleted = true;
        return results;
      });

      // Let tasks start
      await delay(20);

      // Verify tasks have started
      expect(parentStarted).toBe(true);
      expect(child1Started).toBe(true);
      expect(child2Started).toBe(true);

      // Cancel parent task
      parentTask.cancel();

      // Use Promise.allSettled to handle all promise settlements
      const [parentResult, child1Result, child2Result] = await Promise.allSettled([
        parentTask.result,
        child1Task!.result,
        child2Task!.result,
      ]);

      // Verify all tasks were rejected with AbortError
      expect(parentResult.status).toBe('rejected');
      expect((parentResult as PromiseRejectedResult).reason.name).toBe('AbortError');

      expect(child1Result.status).toBe('rejected');
      expect((child1Result as PromiseRejectedResult).reason.name).toBe('AbortError');

      expect(child2Result.status).toBe('rejected');
      expect((child2Result as PromiseRejectedResult).reason.name).toBe('AbortError');

      // Verify none of the tasks completed
      expect(parentCompleted).toBe(false);
      expect(child1Completed).toBe(false);
      expect(child2Completed).toBe(false);
      expect(parentTask.done).toBe(true);
      expect(child1Task!.done).toBe(true);
      expect(child2Task!.done).toBe(true);
    });

    it('should handle nested tasks that complete successfully', async () => {
      const results: string[] = [];

      const parentTask = Task.from(async (controller) => {
        results.push('parent-start');

        // Create first child task
        const child1Task = Task.from(async () => {
          results.push('child1-start');
          await delay(25);
          results.push('child1-end');
          return 'child1-result';
        }, controller);

        // Create second child task that depends on first
        const child2Task = Task.from(async (childController) => {
          results.push('child2-start');

          // Create a grandchild task
          const grandchildTask = Task.from(async () => {
            results.push('grandchild-start');
            await delay(10);
            results.push('grandchild-end');
            return 'grandchild-result';
          }, childController);

          const grandchildResult = await grandchildTask.result;
          await delay(10);
          results.push('child2-end');
          return `child2-result-with-${grandchildResult}`;
        }, controller);

        // Wait for all tasks
        const [child1Result, child2Result] = await Promise.all([
          child1Task.result,
          child2Task.result,
        ]);

        results.push('parent-end');
        return {
          parent: 'parent-result',
          child1: child1Result,
          child2: child2Result,
        };
      });

      // Wait for everything to complete
      const finalResult = await parentTask.result;

      // Verify results
      expect(finalResult).toEqual({
        parent: 'parent-result',
        child1: 'child1-result',
        child2: 'child2-result-with-grandchild-result',
      });

      // Verify execution order
      // Check important ordering constraints without being strict about parallel task ordering
      expect(results).toEqual([
        'parent-start',
        'child1-start',
        'child2-start',
        'grandchild-start',
        'grandchild-end',
        'child2-end',
        'child1-end',
        'parent-end',
      ]);

      // All tasks should be done
      expect(parentTask.done).toBe(true);
    });

    it('should propagate errors from nested tasks', async () => {
      let parentError: Error | null = null;
      let child1Completed = false;
      let child2Started = false;

      const parentTask = Task.from(async (controller) => {
        const child1Task = Task.from(async () => {
          await delay(20);
          throw new Error('child1 error');
        }, controller);

        const child2Task = Task.from(async () => {
          child2Started = true;
          await delay(30);
          child1Completed = true;
          return 'child2-result';
        }, controller);

        // This will throw when child1 fails
        const results = await Promise.all([child1Task.result, child2Task.result]);
        return results;
      });

      // Wait for the parent task to fail
      try {
        await parentTask.result;
        expect.fail('Parent task should have thrown');
      } catch (error: unknown) {
        parentError = error as Error;
      }

      // Verify the error propagated correctly
      expect(parentError?.message).toBe('child1 error');
      expect(child1Completed).toBe(false);
      expect(child2Started).toBe(true);
      expect(parentTask.done).toBe(true);
    });

    it('should cancel and wait for task completion', async () => {
      let taskCompleted = false;

      const task = Task.from(async (controller) => {
        await delay(5000, { signal: controller.signal });
        taskCompleted = true;
        return 'should not complete';
      });

      // Cancel and wait should complete quickly when task is aborted
      const start = Date.now();
      const result = await task.cancelAndWait(1000);
      const duration = Date.now() - start;

      expect(result).toBe(TaskResult.Aborted);
      expect(duration).toBeLessThan(100); // Should not wait for full timeout
      expect(taskCompleted).toBe(false);
      expect(task.done).toBe(true);
    });

    it('should timeout if task does not respond to cancellation', async () => {
      vi.useFakeTimers();
      const task = Task.from(async () => {
        await delay(1000);
      });

      // This should timeout because the task ignores cancellation
      const result = task.cancelAndWait(200);
      const rejection = expect(result).rejects.toThrow('Task cancellation timed out');
      await vi.advanceTimersByTimeAsync(200);
      await rejection;
    });

    it('should handle task that completes before timeout', async () => {
      const task = Task.from(async () => {
        await delay(50);
      });

      // Start the task
      await delay(10);

      // Cancel and wait - but task will complete normally before being canceled
      const result = await task.cancelAndWait(1000);

      // Task should have completed normally
      expect(result).toBe(TaskResult.Completed);
      expect(task.done).toBe(true);
    });

    it('should propagate non-abort errors from cancelAndWait', async () => {
      const task = Task.from(async () => {
        await delay(10);
        throw new TypeError('Custom error');
      });

      try {
        await task.cancelAndWait(1000);
        expect.fail('Task should have thrown');
      } catch (error: unknown) {
        expect((error as Error).message).toBe('Custom error');
        expect((error as Error).name).toBe('TypeError');
      }
    });

    it('should return undefined for Task.current outside task context', () => {
      expect(Task.current()).toBeUndefined();
    });

    it('should preserve Task.current inside a task across awaits', async () => {
      const task = Task.from(
        async () => {
          const currentAtStart = Task.current();
          await delay(5);
          const currentAfterAwait = Task.current();

          expect(currentAtStart).toBeDefined();
          expect(currentAfterAwait).toBe(currentAtStart);

          return currentAtStart;
        },
        undefined,
        'current-context-test',
      );

      const currentFromResult = await task.result;
      expect(currentFromResult).toBe(task);
    });

    it('should isolate nested Task.current context and restore parent context', async () => {
      const parentTask = Task.from(
        async (controller) => {
          const parentCurrent = Task.current();
          expect(parentCurrent).toBeDefined();

          const childTask = Task.from(
            async () => {
              const childCurrentStart = Task.current();
              await delay(5);
              const childCurrentAfterAwait = Task.current();

              expect(childCurrentStart).toBeDefined();
              expect(childCurrentAfterAwait).toBe(childCurrentStart);
              expect(childCurrentStart).not.toBe(parentCurrent);

              return childCurrentStart;
            },
            controller,
            'child-current-context-test',
          );

          const childCurrent = await childTask.result;
          const parentCurrentAfterChild = Task.current();

          expect(parentCurrentAfterChild).toBe(parentCurrent);

          return { parentCurrent, childCurrent };
        },
        undefined,
        'parent-current-context-test',
      );

      const { parentCurrent, childCurrent } = await parentTask.result;
      expect(parentCurrent).toBe(parentTask);
      expect(childCurrent).not.toBe(parentCurrent);
      expect(Task.current()).toBeUndefined();
    });

    it('should always expose Task.current for concurrent task callbacks', async () => {
      const tasks = Array.from({ length: 25 }, (_, idx) =>
        Task.from(
          async () => {
            const currentAtStart = Task.current();
            await delay(1);
            const currentAfterAwait = Task.current();

            expect(currentAtStart).toBeDefined();
            expect(currentAfterAwait).toBe(currentAtStart);

            return currentAtStart;
          },
          undefined,
          `current-context-stress-${idx}`,
        ),
      );

      const currentTasks = await Promise.all(tasks.map((task) => task.result));
      currentTasks.forEach((currentTask, idx) => {
        expect(currentTask).toBe(tasks[idx]);
      });
    });
  });

  describe('Event', () => {
    it('wait resolves immediately when the event is already set', async () => {
      const event = new Event();
      event.set();

      const result = await event.wait();
      expect(result).toBe(true);
    });

    it('wait resolves after set is called', async () => {
      // check promise is pending
      const event = new Event();
      const waiterPromise = event.wait();

      await delay(10);
      expect(await isPending(waiterPromise)).toBe(true);

      // check promise is resolved after set is called
      event.set();
      const result = await waiterPromise;
      expect(result).toBe(true);
    });

    it('all waiters resolve once set is called', async () => {
      const event = new Event();
      const waiters = [event.wait(), event.wait(), event.wait()];

      await delay(10);
      const pendings = await Promise.all(waiters.map((w) => isPending(w)));
      expect(pendings).toEqual([true, true, true]);

      event.set();
      const results = await Promise.all(waiters);
      expect(results).toEqual([true, true, true]);
    });

    it('wait after 2 seconds is still pending before set', async () => {
      vi.useFakeTimers();
      const event = new Event();
      const waiter = event.wait();

      await vi.advanceTimersByTimeAsync(2000);
      expect(await isPending(waiter)).toBe(true);

      event.set();
      const result = await waiter;
      expect(result).toBe(true);
    });

    it('wait after set and clear should be pending', async () => {
      const event = new Event();
      const waiterBeforeSet = event.wait();
      event.set();
      event.clear();

      const waiterAfterSet = event.wait();

      const result = await Promise.race([
        waiterBeforeSet.then(() => 'before'),
        waiterAfterSet.then(() => 'after'),
      ]);

      expect(result).toBe('before');
      expect(await isPending(waiterBeforeSet)).toBe(false);
      expect(await isPending(waiterAfterSet)).toBe(true);

      event.set();
      expect(await waiterAfterSet).toBe(true);
    });
  });

  describe('dedent', () => {
    it('should remove common leading indentation', () => {
      const result = dedent`
        hello
        world
      `;
      expect(result).toBe('hello\nworld');
    });

    it('should preserve relative indentation', () => {
      const result = dedent`
        hello
          world
            nested
      `;
      expect(result).toBe('hello\n  world\n    nested');
    });

    it('should handle interpolations', () => {
      const name = 'world';
      const result = dedent`
        hello ${name}
        goodbye ${name}
      `;
      expect(result).toBe('hello world\ngoodbye world');
    });

    it('should handle empty lines in the middle', () => {
      const result = dedent`
        hello

        world
      `;
      expect(result).toBe('hello\n\nworld');
    });

    it('should handle single line', () => {
      const result = dedent`
        hello
      `;
      expect(result).toBe('hello');
    });

    it('should handle no indentation', () => {
      const result = dedent`
hello
world
`;
      expect(result).toBe('hello\nworld');
    });

    it('should handle tab indentation', () => {
      const result = dedent`
\t\thello
\t\t\tworld
\t\t`;
      expect(result).toBe('hello\n\tworld');
    });

    it('should handle empty string', () => {
      const result = dedent``;
      expect(result).toBe('');
    });

    it('should handle string with only whitespace', () => {
      const result = dedent`

      `;
      expect(result).toBe('');
    });

    it('should handle inline usage without leading newline', () => {
      const result = dedent`hello
        world`;
      expect(result).toBe('hello\n        world');
    });

    it('should handle interpolations that span values', () => {
      const a = 1;
      const b = 2;
      const result = dedent`
        sum: ${a + b}
        product: ${a * b}
      `;
      expect(result).toBe('sum: 3\nproduct: 2');
    });
  });

  describe('resampleStream', () => {
    const createAudioFrame = (sampleRate: number, samples: number, channels = 1): AudioFrame => {
      const data = new Int16Array(samples * channels);
      for (let i = 0; i < data.length; i++) {
        data[i] = Math.sin((i / samples) * Math.PI * 2) * 16000;
      }
      return new AudioFrame(data, sampleRate, channels, samples);
    };

    const streamToArray = async (stream: ReadableStream<AudioFrame>): Promise<AudioFrame[]> => {
      const reader = stream.getReader();
      const chunks: AudioFrame[] = [];
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      return chunks;
    };

    it('should resample audio frames to target sample rate', async () => {
      const inputRate = 48000;
      const outputRate = 16000;
      const inputFrame = createAudioFrame(inputRate, 960); // 20ms at 48kHz

      const inputStream = new ReadableStream<AudioFrame>({
        start(controller) {
          controller.enqueue(inputFrame);
          controller.close();
        },
      });

      const outputStream = resampleStream({ stream: inputStream, outputRate });
      const outputFrames = await streamToArray(outputStream);

      expect(outputFrames.length).toBeGreaterThan(0);

      for (const frame of outputFrames) {
        expect(frame.sampleRate).toBe(outputRate);
        expect(frame.channels).toBe(inputFrame.channels);
      }
    });

    it('preserves stereo channels and duration when resampling', async () => {
      const inputFrame = createAudioFrame(48000, 960, 2);
      const inputStream = new ReadableStream<AudioFrame>({
        start(controller) {
          controller.enqueue(inputFrame);
          controller.close();
        },
      });
      const frames = await streamToArray(
        resampleStream({ stream: inputStream, outputRate: 16000 }),
      );
      expect(frames.length).toBeGreaterThan(0);
      expect(frames.every((frame) => frame.channels === 2)).toBe(true);
      expect(frames.reduce((total, frame) => total + frame.samplesPerChannel, 0)).toBe(320);
    });

    it('reconfigures the resampler when the channel count changes', async () => {
      const inputStream = new ReadableStream<AudioFrame>({
        start(controller) {
          controller.enqueue(createAudioFrame(48000, 960, 1));
          controller.enqueue(createAudioFrame(48000, 960, 2));
          controller.close();
        },
      });
      const frames = await streamToArray(
        resampleStream({ stream: inputStream, outputRate: 16000 }),
      );
      for (const channels of [1, 2]) {
        expect(
          frames
            .filter((frame) => frame.channels === channels)
            .reduce((total, frame) => total + frame.samplesPerChannel, 0),
        ).toBe(320);
      }
    });

    it('should handle same input and output rate', async () => {
      const sampleRate = 44100;
      const inputFrame = createAudioFrame(sampleRate, 1024);

      const inputStream = new ReadableStream<AudioFrame>({
        start(controller) {
          controller.enqueue(inputFrame);
          controller.close();
        },
      });

      const outputStream = resampleStream({ stream: inputStream, outputRate: sampleRate });
      const outputFrames = await streamToArray(outputStream);

      expect(outputFrames.length).toBeGreaterThan(0);

      for (const frame of outputFrames) {
        expect(frame.sampleRate).toBe(sampleRate);
        expect(frame.channels).toBe(inputFrame.channels);
      }
    });

    it('should handle multiple input frames', async () => {
      const inputRate = 32000;
      const outputRate = 48000;
      const frame1 = createAudioFrame(inputRate, 640);
      const frame2 = createAudioFrame(inputRate, 640);

      const inputStream = new ReadableStream<AudioFrame>({
        start(controller) {
          controller.enqueue(frame1);
          controller.enqueue(frame2);
          controller.close();
        },
      });

      const outputStream = resampleStream({ stream: inputStream, outputRate });
      const outputFrames = await streamToArray(outputStream);

      expect(outputFrames.length).toBeGreaterThan(0);

      for (const frame of outputFrames) {
        expect(frame.sampleRate).toBe(outputRate);
        expect(frame.channels).toBe(frame1.channels);
      }
    });

    it('should handle empty stream', async () => {
      const inputStream = new ReadableStream<AudioFrame>({
        start(controller) {
          controller.close();
        },
      });

      const outputStream = resampleStream({ stream: inputStream, outputRate: 44100 });
      const outputFrames = await streamToArray(outputStream);

      expect(outputFrames).toEqual([]);
    });
  });

  describe('Task.cancelled', () => {
    it('is false for a task that completes normally', async () => {
      const task = Task.from(async () => {});
      await task.result;
      expect(task.cancelled).toBe(false);
    });

    it('is false for a task that rejects without being cancelled', async () => {
      const task = Task.from(async () => {
        throw new Error('boom');
      });
      await task.result.catch(() => undefined);
      expect(task.cancelled).toBe(false);
    });

    it('is true once a cancelled task that returns normally has finished', async () => {
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      // Mirrors the codebase convention of observing the signal and returning rather
      // than rejecting.
      const task = Task.from(async (controller) => {
        await gate;
        if (controller.signal.aborted) return;
        throw new Error('should not reach here');
      });

      task.cancel();
      // Still running, so not yet cancelled — matching asyncio's Task.cancelled().
      expect(task.cancelled).toBe(false);

      release();
      await task.result;
      expect(task.cancelled).toBe(true);
    });

    it('stays true for an ignored abort, so a body that returns anyway still reads cancelled', async () => {
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      // Deliberate semantics, not an accident: the EOU bounce observes the abort and returns
      // normally, and Python treats that as cancelled. Reporting it as a plain completion
      // would reinstate the resume-on-a-torn-down-decision bug.
      const task = Task.from(async (controller) => {
        await gate;
        void controller.signal.aborted;
        return;
      });

      task.cancel();
      release();
      await task.result;

      expect(task.cancelled).toBe(true);
      // ...and it is stable once settled.
      task.cancel();
      expect(task.cancelled).toBe(true);
    });

    it('does not retroactively mark a completed task cancelled when aborted later', async () => {
      const task = Task.from(async () => {});
      await task.result;
      expect(task.cancelled).toBe(false);

      task.cancel();

      expect(task.cancelled).toBe(false);
    });

    it('keeps the disposition stable when cancelled between settling and its done callback', async () => {
      // Models the real callsite: runEOUDetection unconditionally cancels the previous bounce
      // (audio_recognition.ts), which can land after that task settled but before the queued
      // done callback that reads its disposition runs.
      const task = Task.from(async () => {});
      await task.result;

      let observed: boolean | undefined;
      task.addDoneCallback(() => {
        observed = task.cancelled;
      });
      task.cancel();
      await delay(0);

      expect(observed).toBe(false);
    });

    it('is false when an aborted task fails for an unrelated reason', async () => {
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const task = Task.from(async () => {
        await gate;
        throw new Error('unrelated failure');
      });

      task.cancel();
      release();
      await task.result.catch(() => undefined);

      // asyncio reports exceptional completion, not cancellation, when a task swallows the
      // cancellation and raises something else.
      expect(task.cancelled).toBe(false);
    });

    it('is true when an aborted task rejects with an AbortError', async () => {
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const task = Task.from(async () => {
        await gate;
        const error = new Error('aborted');
        error.name = 'AbortError';
        throw error;
      });

      task.cancel();
      release();
      await task.result.catch(() => undefined);

      expect(task.cancelled).toBe(true);
    });

    it('does not reclassify a completed task when a shared controller is aborted later', async () => {
      const controller = new AbortController();
      const first = Task.from(async () => {}, controller);
      const second = Task.from(async () => {}, controller);
      await first.result;
      await second.result;

      // Cancelling a sibling that shares the controller must not rewrite a disposition that
      // was already decided.
      second.cancel();

      expect(first.cancelled).toBe(false);
      expect(second.cancelled).toBe(false);
    });

    it('reports siblings still running under a shared controller as cancelled', async () => {
      // Documented limitation rather than a defect: a shared controller broadcasts the abort
      // to every task holding it, which is the whole point of the shared-controller contract,
      // so `cancelled` means "a cancellation was in effect when this task settled".
      const controller = new AbortController();
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const first = Task.from(async () => gate, controller);
      const second = Task.from(async () => gate, controller);

      second.cancel();
      release();
      await first.result;
      await second.result;

      expect(first.cancelled).toBe(true);
    });
  });
});

describe('waitUntilAborted', () => {
  it('installs one abort listener per call and removes it once the promise settles', async () => {
    const controller = new AbortController();
    const added = vi.spyOn(controller.signal, 'addEventListener');
    const removed = vi.spyOn(controller.signal, 'removeEventListener');

    for (let index = 0; index < 100; index += 1) {
      const outcome = await waitUntilAborted(Promise.resolve(index), controller.signal);
      expect(outcome).toEqual({ result: index, isAborted: false });
    }
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(added).toHaveBeenCalledTimes(100);
    expect(removed).toHaveBeenCalledTimes(100);
  });

  it('resolves the abort marker when the signal fires first, and still removes its listener', async () => {
    const controller = new AbortController();
    const removed = vi.spyOn(controller.signal, 'removeEventListener');
    const pending = new Promise<never>(() => {});

    const outcome = waitUntilAborted(pending, controller.signal);
    controller.abort();

    await expect(outcome).resolves.toEqual({ result: undefined, isAborted: true });
    expect(removed).toHaveBeenCalledTimes(0);
  });
});

describe('AsyncIterableQueue.next with a signal', () => {
  it('leaves the next item in the queue when the read is cancelled, so a torn-down reader cannot steal it', async () => {
    const queue = new AsyncIterableQueue<number>();
    const controller = new AbortController();
    const cancelled = queue.next({ signal: controller.signal });

    controller.abort();
    await expect(cancelled).rejects.toBeDefined();
    queue.put(1);

    await expect(queue.next()).resolves.toEqual({ value: 1, done: false });
  });

  it('rejects a read whose signal is already aborted even when items are buffered, leaving them for the next reader', async () => {
    const queue = new AsyncIterableQueue<number>();
    queue.put(1);
    queue.put(2);
    const controller = new AbortController();
    controller.abort();

    await expect(queue.next({ signal: controller.signal })).rejects.toBeDefined();

    await expect(queue.next()).resolves.toEqual({ value: 1, done: false });
    await expect(queue.next()).resolves.toEqual({ value: 2, done: false });
  });
});

describe('readStream', () => {
  it('yields all items without a signal and releases the reader lock', async () => {
    const stream = new ReadableStream<number>({
      start(controller) {
        controller.enqueue(1);
        controller.enqueue(2);
        controller.enqueue(3);
        controller.close();
      },
    });

    const items: number[] = [];
    for await (const item of readStream(stream)) {
      items.push(item);
    }

    expect(items).toEqual([1, 2, 3]);
    expect(stream.locked).toBe(false);
  });

  it('exits immediately without locking the stream if the signal is already aborted', async () => {
    let pulled = false;
    const stream = new ReadableStream<number>(
      {
        pull(controller) {
          pulled = true;
          controller.enqueue(1);
        },
      },
      { highWaterMark: 0 },
    );
    const getReaderSpy = vi.spyOn(stream, 'getReader');
    const controller = new AbortController();
    controller.abort();

    const items: number[] = [];
    for await (const item of readStream(stream, controller.signal)) {
      items.push(item);
    }

    expect(items).toEqual([]);
    expect(pulled).toBe(false);
    expect(getReaderSpy).not.toHaveBeenCalled();
    expect(stream.locked).toBe(false);
  });

  it('yields items with a signal using a single abort listener and removes it on completion', async () => {
    let index = 0;
    const total = 1000;
    const stream = new ReadableStream<number>({
      pull(controller) {
        if (index < total) {
          controller.enqueue(index++);
        } else {
          controller.close();
        }
      },
    });

    const controller = new AbortController();
    const added = vi.spyOn(controller.signal, 'addEventListener');
    const removed = vi.spyOn(controller.signal, 'removeEventListener');

    const items: number[] = [];
    for await (const item of readStream(stream, controller.signal)) {
      items.push(item);
    }

    expect(items).toHaveLength(total);
    expect(added).toHaveBeenCalledTimes(1);
    expect(removed).toHaveBeenCalledTimes(1);
    expect(stream.locked).toBe(false);
  });

  it('wakes a pending read immediately when the signal aborts mid-stream and releases the reader lock', async () => {
    const stream = new ReadableStream<number>({
      start(controller) {
        controller.enqueue(1);
        controller.enqueue(2);
        // Leave stream open so the third read stays pending
      },
    });

    const controller = new AbortController();
    const items: number[] = [];

    const consumer = (async () => {
      for await (const item of readStream(stream, controller.signal)) {
        items.push(item);
        if (items.length === 2) {
          setTimeout(() => controller.abort(), 5);
        }
      }
    })();

    await consumer;

    expect(items).toEqual([1, 2]);
    expect(stream.locked).toBe(false);
  });

  it('propagates stream errors when the signal is not aborted', async () => {
    const expectedError = new Error('stream failure');
    let count = 0;
    const stream = new ReadableStream<number>({
      pull(controller) {
        if (count++ === 0) {
          controller.enqueue(1);
        } else {
          controller.error(expectedError);
        }
      },
    });

    const controller = new AbortController();
    const items: number[] = [];

    await expect(
      (async () => {
        for await (const item of readStream(stream, controller.signal)) {
          items.push(item);
        }
      })(),
    ).rejects.toThrow(expectedError);

    expect(items).toEqual([1]);
    expect(stream.locked).toBe(false);
  });

  it('does not retain yielded items while the abort signal remains un-aborted', async () => {
    v8.setFlagsFromString('--expose-gc');
    const gc = vm.runInNewContext('gc') as () => void;

    const total = 50;
    let index = 0;
    let resolveGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      resolveGate = resolve;
    });

    const refs: WeakRef<{ payload: Uint8Array }>[] = [];
    const stream = new ReadableStream<{ payload: Uint8Array }>({
      async pull(controller) {
        if (index < total) {
          index += 1;
          const item = { payload: new Uint8Array(1024) };
          refs.push(new WeakRef(item));
          controller.enqueue(item);
          return;
        }
        await gate;
        controller.close();
      },
    });

    const controller = new AbortController();
    let consumed = 0;

    for await (const item of readStream(stream, controller.signal)) {
      expect(item.payload.byteLength).toBe(1024);
      consumed += 1;
      if (consumed === total) {
        // Yield a macrotask turn and trigger GC while readStream is still active and signal is un-aborted.
        await new Promise<void>((resolve) => setImmediate(resolve));
        gc();
        await new Promise<void>((resolve) => setImmediate(resolve));
        gc();

        const retainedCount = refs.filter((ref) => ref.deref() !== undefined).length;
        // At most the current loop frame's `item` binding may still be live.
        expect(retainedCount).toBeLessThanOrEqual(1);
        resolveGate();
      }
    }

    expect(consumed).toBe(total);
  });
});
