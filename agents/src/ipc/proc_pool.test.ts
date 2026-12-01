// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { Throws } from '@livekit/throws-transformer/throws';
import { getEventListeners } from 'node:events';
import { availableParallelism } from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import type { RunningJobInfo } from '../job.js';
import { type JobExecutor, JobStatus } from './job_executor.js';
import * as jobProcExecutorModule from './job_proc_executor.js';
import { monotonicUs } from './job_trace.js';
import { ProcPool } from './proc_pool.js';

function createMockExecutor() {
  const executor: JobExecutor = {
    started: true,
    userArguments: {},
    runningJob: undefined,
    status: JobStatus.RUNNING,
    start: vi.fn(async () => {}),
    join: vi.fn(async () => {}),
    initialize: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    launchJob: vi.fn(async () => {}),
  };
  return executor;
}

function createPool(
  numIdleProcesses: number,
  onJobUpdate?: ConstructorParameters<typeof ProcPool>[0]['onJobUpdate'],
): ProcPool {
  return new ProcPool({
    agent: 'agent',
    numIdleProcesses,
    initializeTimeout: 1000,
    closeTimeout: 1000,
    sessionEndTimeout: 300_000,
    memoryWarnMB: 0,
    memoryLimitMB: 0,
    onJobUpdate,
  });
}

/** Flush the microtask queue enough times for an async chain to settle. */
async function flushMicrotasks(ticks = 10): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await Promise.resolve();
  }
}

describe('ProcPool close', () => {
  it('waits for on-demand executors to close', async () => {
    const pool = createPool(0);
    let resolveClose = () => {};
    const executor = createMockExecutor();
    executor.close = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveClose = resolve;
        }),
    );
    pool.executors.push(executor);
    pool.started = true;

    let closed = false;
    const close = pool.close().then(() => {
      closed = true;
    });
    await flushMicrotasks();

    expect(executor.close).toHaveBeenCalledOnce();
    expect(closed).toBe(false);

    resolveClose();
    await close;
    expect(closed).toBe(true);
  });
});

describe('ProcPool warmed process lock handling', () => {
  it('allows the configured number of process initializations to run concurrently', async () => {
    const pool = createPool(4);
    const concurrency = Math.min(availableParallelism(), 4);
    const unlocks = await Promise.all(
      Array.from({ length: concurrency }, () => pool.initMutex.lock()),
    );

    let nextAcquired = false;
    const next = pool.initMutex.lock().then((unlock) => {
      nextAcquired = true;
      return unlock;
    });
    await flushMicrotasks();
    expect(nextAcquired).toBe(false);

    unlocks[0]!();
    const nextUnlock = await next;
    expect(nextAcquired).toBe(true);

    for (const unlock of unlocks.slice(1)) unlock();
    nextUnlock();
  });

  it('releases lock token from the dequeued warmed process entry', async (): Promise<
    Throws<void, Error>
  > => {
    const pool = createPool(1);
    const unlock = vi.fn();
    const executor = createMockExecutor();
    const jobInfo = {
      acceptArguments: { name: 'n', identity: 'i', metadata: '' },
      job: { id: 'job-id' },
      url: 'wss://example.com',
      token: 'token',
      workerId: 'worker-id',
    } as unknown as RunningJobInfo;

    await pool.warmedProcQueue.put({ proc: executor, unlock });
    const before = Date.now();
    await pool.launchJob(jobInfo).waitForLaunch();

    expect(unlock).toHaveBeenCalledTimes(1);
    expect(executor.launchJob).toHaveBeenCalledWith(jobInfo);
    // dispatch timeline: the pool stamps when a process took the job
    expect(jobInfo.launchedAt).toBeGreaterThanOrEqual(before);
    expect(jobInfo.launchedAt).toBeLessThanOrEqual(Date.now());
  });

  it('releases queued lock tokens during close', async () => {
    const pool = createPool(1);
    const unlock = vi.fn();
    const executor = createMockExecutor();

    await pool.warmedProcQueue.put({ proc: executor, unlock });
    pool.started = true;
    await pool.close();

    expect(unlock).toHaveBeenCalledTimes(1);
    expect(executor.close).toHaveBeenCalledTimes(1);
  });

  it('releases both init and proc locks when closed before proc starts', async () => {
    const pool = createPool(1);
    const initUnlock = vi.fn();
    const procUnlock = vi.fn();
    pool.closed = true;
    pool.initMutex.lock = vi.fn(async () => initUnlock);

    await pool.procWatchTask(procUnlock);

    expect(initUnlock).toHaveBeenCalledTimes(1);
    expect(procUnlock).toHaveBeenCalledTimes(1);
  });

  it('releases initMutex after warming so concurrent procWatchTasks can initialise', async (): Promise<
    Throws<void, Error>
  > => {
    // Regression: initMutex must be released after enqueue, not after join().
    // Child procs are one-shot, so holding initMutex through join() serialises
    // the pool to effective concurrency 1 regardless of numIdleProcesses.
    const pool = createPool(1);
    const initUnlock = vi.fn();
    const procUnlock = vi.fn();

    let joinResolve: () => void = () => {};
    const joinPromise = new Promise<void>((resolve) => {
      joinResolve = resolve;
    });
    const mockProc: JobExecutor = {
      ...createMockExecutor(),
      join: vi.fn(() => joinPromise),
    };

    const jobProcExecutorSpy = vi
      .spyOn(jobProcExecutorModule, 'JobProcExecutor')
      .mockImplementation(function MockJobProcExecutor(this: unknown) {
        return mockProc as unknown as jobProcExecutorModule.JobProcExecutor;
      } as unknown as typeof jobProcExecutorModule.JobProcExecutor);

    pool.initMutex.lock = vi.fn(async () => initUnlock);

    try {
      const watchPromise = pool.procWatchTask(procUnlock);
      await flushMicrotasks();

      expect(jobProcExecutorSpy).toHaveBeenCalledWith({
        agent: 'agent',
        inferenceExecutor: undefined,
        initializeTimeout: 1000,
        closeTimeout: 1000,
        memoryWarnMB: 0,
        memoryLimitMB: 0,
        pingInterval: 2500,
        pingTimeout: 60000,
        highPingThreshold: 500,
        onJoinTiming: expect.any(Function),
      });
      expect(mockProc.initialize).toHaveBeenCalledWith({ sessionEndTimeout: 300_000 });
      // initMutex released while proc.join() is still pending.
      expect(initUnlock).toHaveBeenCalledTimes(1);
      expect(pool.warmedProcQueue.items.length).toBe(1);
      expect(mockProc.join).toHaveBeenCalledTimes(1);

      joinResolve();
      await watchPromise;

      // finally block must not double-release.
      expect(initUnlock).toHaveBeenCalledTimes(1);
      expect(procUnlock).not.toHaveBeenCalled();
    } finally {
      jobProcExecutorSpy.mockRestore();
    }
  });

  it('releases initMutex in finally when initialization fails before enqueue', async (): Promise<
    Throws<void, Error>
  > => {
    const pool = createPool(1);
    const initUnlock = vi.fn();
    const procUnlock = vi.fn();

    const mockProc: JobExecutor = {
      ...createMockExecutor(),
      initialize: vi.fn(async () => {
        throw new Error('simulated initialization failure');
      }),
    };

    const jobProcExecutorSpy = vi
      .spyOn(jobProcExecutorModule, 'JobProcExecutor')
      .mockImplementation(function MockJobProcExecutor(this: unknown) {
        return mockProc as unknown as jobProcExecutorModule.JobProcExecutor;
      } as unknown as typeof jobProcExecutorModule.JobProcExecutor);

    pool.initMutex.lock = vi.fn(async () => initUnlock);

    try {
      await pool.procWatchTask(procUnlock);

      expect(initUnlock).toHaveBeenCalledTimes(1);
      expect(procUnlock).toHaveBeenCalledTimes(1);
      expect(pool.warmedProcQueue.items.length).toBe(0);
    } finally {
      jobProcExecutorSpy.mockRestore();
    }
  });
});

describe('ProcPool job updates', () => {
  function jobInfo(): RunningJobInfo {
    return {
      acceptArguments: { name: 'n', identity: 'i', metadata: '' },
      job: { id: 'job-id' },
      url: 'wss://example.com',
      token: 'token',
      workerId: 'worker-id',
    } as unknown as RunningJobInfo;
  }

  it('stamps the launch, and reports it and the end of the job', async (): Promise<
    Throws<void, Error>
  > => {
    const onJobUpdate = vi.fn();
    const pool = createPool(1, onJobUpdate);
    const executor = createMockExecutor();
    let exit = () => {};
    executor.join = vi.fn(() => new Promise<void>((resolve) => (exit = resolve)));
    await pool.warmedProcQueue.put({ proc: executor, unlock: vi.fn() });

    const info = jobInfo();
    const before = monotonicUs();
    await pool.launchJob(info).waitForLaunch();

    expect(info.launchedMonoUs).toBeGreaterThanOrEqual(before);
    expect(info.launchedWarm, 'an idle process took the job').toBe(true);
    expect(onJobUpdate).toHaveBeenCalledExactlyOnceWith(executor);

    exit();
    await flushMicrotasks();
    expect(onJobUpdate).toHaveBeenCalledTimes(2);
    expect(onJobUpdate).toHaveBeenLastCalledWith(executor);
  });

  it('marks a job that waited for a new process as not warm', async (): Promise<
    Throws<void, Error>
  > => {
    const pool = createPool(1);
    const info = jobInfo();
    const launch = pool.launchJob(info).waitForLaunch();
    await flushMicrotasks();
    await pool.warmedProcQueue.put({ proc: createMockExecutor(), unlock: vi.fn() });
    await launch;

    expect(info.launchedWarm).toBe(false);
  });
});

describe('ProcPool job launch handles', () => {
  it('cancels a launch before its task starts', async (): Promise<Throws<void, Error>> => {
    const pool = createPool(1);
    const executor = createMockExecutor();
    const unlock = vi.fn();
    await pool.warmedProcQueue.put({ proc: executor, unlock });
    pool.executors.push(executor);
    const info = {
      acceptArguments: { name: 'n', identity: 'i', metadata: '' },
      job: { id: 'job-id' },
      url: 'wss://example.com',
      token: 'token',
      workerId: 'worker-id',
    } as unknown as RunningJobInfo;

    const handle = pool.launchJob(info);
    expect(handle.cancel()).toBe(true);
    await handle.waitForLaunch();

    expect(executor.launchJob).not.toHaveBeenCalled();
    expect(pool.warmedProcQueue.items).toEqual([{ proc: executor, unlock }]);
    expect(handle.cancel()).toBe(false);
  });

  it('rejects after all on-demand process initialization attempts fail', async (): Promise<
    Throws<void, Error>
  > => {
    const pool = createPool(0);
    const executor = createMockExecutor();
    executor.initialize = vi.fn(async () => {
      throw new Error('simulated initialization failure');
    });
    const constructor = vi
      .spyOn(jobProcExecutorModule, 'JobProcExecutor')
      .mockImplementation(function MockJobProcExecutor(this: unknown) {
        return executor as unknown as jobProcExecutorModule.JobProcExecutor;
      } as unknown as typeof jobProcExecutorModule.JobProcExecutor);
    const info = {
      acceptArguments: { name: 'n', identity: 'i', metadata: '' },
      job: { id: 'job-id' },
      url: 'wss://example.com',
      token: 'token',
      workerId: 'worker-id',
    } as unknown as RunningJobInfo;

    try {
      await expect(pool.launchJob(info).waitForLaunch()).rejects.toThrow(
        'simulated initialization failure',
      );
      expect(constructor).toHaveBeenCalledTimes(3);
      expect(pool.executors).toEqual([]);
    } finally {
      constructor.mockRestore();
    }
  });

  it('cancels while waiting for a replacement after a failed launch', async (): Promise<
    Throws<void, Error>
  > => {
    const pool = createPool(1);
    const failed = createMockExecutor();
    failed.launchJob = vi.fn(async () => {
      throw new Error('IPC send failed');
    });
    const ready = createMockExecutor();
    pool.executors.push(failed, ready);
    await pool.warmedProcQueue.put({ proc: failed, unlock: vi.fn() });
    const info = {
      acceptArguments: { name: 'n', identity: 'i', metadata: '' },
      job: { id: 'job-id' },
      url: 'wss://example.com',
      token: 'token',
      workerId: 'worker-id',
    } as unknown as RunningJobInfo;

    const handle = pool.launchJob(info);
    await vi.waitFor(() => expect(failed.close).toHaveBeenCalledOnce());
    expect(handle.cancel()).toBe(true);
    await handle.waitForLaunch();
    await pool.warmedProcQueue.put({ proc: ready, unlock: vi.fn() });

    expect(failed.launchJob).toHaveBeenCalledOnce();
    expect(ready.launchJob).not.toHaveBeenCalled();
  });

  it('closes an on-demand executor cancelled during initialization', async (): Promise<
    Throws<void, Error>
  > => {
    const pool = createPool(0);
    const proc = createMockExecutor();
    let finishInitialize = () => {};
    proc.initialize = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishInitialize = resolve;
        }),
    );
    const constructor = vi
      .spyOn(jobProcExecutorModule, 'JobProcExecutor')
      .mockImplementation(function MockJobProcExecutor(this: unknown) {
        return proc as unknown as jobProcExecutorModule.JobProcExecutor;
      } as unknown as typeof jobProcExecutorModule.JobProcExecutor);
    const info = {
      acceptArguments: { name: 'n', identity: 'i', metadata: '' },
      job: { id: 'job-id' },
      url: 'wss://example.com',
      token: 'token',
      workerId: 'worker-id',
    } as unknown as RunningJobInfo;

    try {
      const handle = pool.launchJob(info);
      await vi.waitFor(() => expect(proc.initialize).toHaveBeenCalledOnce());
      expect(handle.cancel()).toBe(true);
      finishInitialize();
      await handle.waitForLaunch();

      expect(proc.close).toHaveBeenCalledOnce();
      expect(pool.executors).toEqual([]);
    } finally {
      constructor.mockRestore();
    }
  });

  it('removes its abort listener once an on-demand process is ready', async (): Promise<
    Throws<void, Error>
  > => {
    const pool = createPool(0);
    const proc = createMockExecutor();
    const constructor = vi
      .spyOn(jobProcExecutorModule, 'JobProcExecutor')
      .mockImplementation(function MockJobProcExecutor(this: unknown) {
        return proc as unknown as jobProcExecutorModule.JobProcExecutor;
      } as unknown as typeof jobProcExecutorModule.JobProcExecutor);
    const any = AbortSignal.any.bind(AbortSignal);
    const signals: AbortSignal[] = [];
    const anySpy = vi.spyOn(AbortSignal, 'any').mockImplementation((sources) => {
      const signal = any(sources);
      signals.push(signal);
      return signal;
    });
    const info = {
      acceptArguments: { name: 'n', identity: 'i', metadata: '' },
      job: { id: 'job-id' },
      url: 'wss://example.com',
      token: 'token',
      workerId: 'worker-id',
    } as unknown as RunningJobInfo;

    try {
      await pool.launchJob(info).waitForLaunch();

      expect(proc.launchJob).toHaveBeenCalledOnce();
      expect(signals).toHaveLength(1);
      expect(getEventListeners(signals[0]!, 'abort')).toEqual([]);
    } finally {
      anySpy.mockRestore();
      constructor.mockRestore();
    }
  });

  it('fails launches still waiting on the queue when the pool closes', async (): Promise<
    Throws<void, Error>
  > => {
    const pool = createPool(1);
    pool.started = true;
    const info = {
      acceptArguments: { name: 'n', identity: 'i', metadata: '' },
      job: { id: 'job-id' },
      url: 'wss://example.com',
      token: 'token',
      workerId: 'worker-id',
    } as unknown as RunningJobInfo;
    const handle = pool.launchJob(info);
    await flushMicrotasks();

    await pool.close();
    await expect(handle.waitForLaunch()).rejects.toThrow(
      'process pool closed before the job launched',
    );

    expect(handle.cancelled).toBe(false);
    expect(pool.launchHandles.size).toBe(0);
  });

  it.each([1, 0])(
    'never dispatches a launch that cancel() accepted, with numIdleProcesses=%i',
    async (numIdleProcesses): Promise<Throws<void, Error>> => {
      const info = {
        acceptArguments: { name: 'n', identity: 'i', metadata: '' },
        job: { id: 'job-id' },
        url: 'wss://example.com',
        token: 'token',
        workerId: 'worker-id',
      } as unknown as RunningJobInfo;
      const procs: JobExecutor[] = [];
      const constructor = vi
        .spyOn(jobProcExecutorModule, 'JobProcExecutor')
        .mockImplementation(function MockJobProcExecutor(this: unknown) {
          return procs.at(-1) as unknown as jobProcExecutorModule.JobProcExecutor;
        } as unknown as typeof jobProcExecutorModule.JobProcExecutor);

      try {
        // Cancel at each microtask offset across the acquisition, including the handoff to dispatch.
        for (let ticks = 0; ticks < 16; ticks++) {
          const pool = createPool(numIdleProcesses);
          const proc = createMockExecutor();
          procs.push(proc);
          if (numIdleProcesses > 0) {
            pool.executors.push(proc);
            await pool.warmedProcQueue.put({ proc, unlock: vi.fn() });
          }

          const handle = pool.launchJob(info);
          await flushMicrotasks(ticks);
          const accepted = handle.cancel();
          await handle.waitForLaunch();

          expect(proc.launchJob).toHaveBeenCalledTimes(accepted ? 0 : 1);
        }
      } finally {
        constructor.mockRestore();
      }
    },
  );

  it.each([false, true])(
    'handles cancellation racing a ready executor that exited=%s',
    async (exited): Promise<Throws<void, Error>> => {
      const pool = createPool(1);
      const proc = createMockExecutor();
      const unlock = vi.fn();
      pool.executors.push(proc);
      await pool.warmedProcQueue.put({ proc, unlock });
      const get = pool.warmedProcQueue.get.bind(pool.warmedProcQueue);
      const handleRef: { current?: ReturnType<ProcPool['launchJob']> } = {};
      vi.spyOn(pool.warmedProcQueue, 'get').mockImplementation(async (options) => {
        const entry = await get(options);
        if (exited) pool.executors.splice(pool.executors.indexOf(proc), 1);
        handleRef.current!.cancel();
        return entry;
      });
      const info = {
        acceptArguments: { name: 'n', identity: 'i', metadata: '' },
        job: { id: 'job-id' },
        url: 'wss://example.com',
        token: 'token',
        workerId: 'worker-id',
      } as unknown as RunningJobInfo;

      const handle = pool.launchJob(info);
      handleRef.current = handle;
      await handle.waitForLaunch();

      expect(proc.launchJob).not.toHaveBeenCalled();
      if (exited) {
        expect(pool.warmedProcQueue.items).toEqual([]);
        expect(unlock).toHaveBeenCalledOnce();
      } else {
        expect(pool.warmedProcQueue.items).toEqual([{ proc, unlock }]);
        expect(unlock).not.toHaveBeenCalled();
      }
    },
  );

  it.each([
    [3, false],
    [2, true],
  ])(
    'after %i warmed process initialization failures, launches the job=%s',
    async (failures, launches): Promise<Throws<void, Error>> => {
      const pool = createPool(1);
      const failing = (): JobExecutor => ({
        ...createMockExecutor(),
        initialize: vi.fn(async () => {
          throw new Error('simulated initialization failure');
        }),
      });
      const ready: JobExecutor = {
        ...createMockExecutor(),
        join: vi.fn(() => new Promise(() => {})),
      };
      const executors = [...Array.from({ length: failures }, failing), ready];
      const constructor = vi
        .spyOn(jobProcExecutorModule, 'JobProcExecutor')
        .mockImplementation(function MockJobProcExecutor(this: unknown) {
          return executors.shift() as unknown as jobProcExecutorModule.JobProcExecutor;
        } as unknown as typeof jobProcExecutorModule.JobProcExecutor);
      const info = {
        acceptArguments: { name: 'n', identity: 'i', metadata: '' },
        job: { id: 'job-id' },
        url: 'wss://example.com',
        token: 'token',
        workerId: 'worker-id',
      } as unknown as RunningJobInfo;

      try {
        const handle = pool.launchJob(info);
        await flushMicrotasks();
        for (let i = 0; i < failures; i++) await pool.procWatchTask(vi.fn());

        if (launches) {
          void pool.procWatchTask(vi.fn());
          await handle.waitForLaunch();
          expect(ready.launchJob).toHaveBeenCalledWith(info);
        } else {
          await expect(handle.waitForLaunch()).rejects.toThrow(
            'no process became available after 3 attempts',
          );
          expect(constructor).toHaveBeenCalledTimes(3);
        }
      } finally {
        constructor.mockRestore();
      }
    },
  );
});
