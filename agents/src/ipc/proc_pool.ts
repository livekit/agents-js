// SPDX-FileCopyrightText: 2024 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { MultiMutex, Mutex } from '@livekit/mutex';
import type { JobJoinTiming } from '@livekit/protocol';
import { type Throws, ThrowsPromise } from '@livekit/throws-transformer/throws';
import type { RunningJobInfo } from '../job.js';
import type { JobToken } from '../job_token.js';
import { Queue } from '../utils.js';
import type { InferenceExecutor } from './inference_executor.js';
import type { JobExecutor } from './job_executor.js';
import { JobProcExecutor } from './job_proc_executor.js';
import { monotonicUs } from './job_trace.js';

const MAX_LAUNCH_ATTEMPTS = 3;

type ProcPoolOptions = {
  agent: string;
  numIdleProcesses: number;
  initializeTimeout: number;
  closeTimeout: number;
  sessionEndTimeout: number;
  inferenceExecutor?: InferenceExecutor;
  memoryWarnMB: number;
  memoryLimitMB: number;
  /** A job was launched, connected (with its join instants) or ended: report its status. */
  onJobUpdate?: (proc: JobExecutor, joinTiming?: JobJoinTiming) => void;
  /** Asks the server for a token for a running job (token mode). */
  createJobToken?: (jobId: string, claims: string) => Promise<JobToken>;
};

export class JobLaunchHandle {
  readonly #controller = new AbortController();
  readonly #launch: Promise<Throws<void, Error>>;
  #waitingForExecutor = true;
  #done = false;

  constructor(
    pool: ProcPool,
    readonly jobId: string,
    info: RunningJobInfo,
  ) {
    this.#launch = Promise.resolve()
      .then(() => pool.launchJobTask(info, this))
      .finally(() => {
        this.#done = true;
      });
  }

  cancel(): boolean {
    if (this.#done || !this.#waitingForExecutor) return false;
    this.#controller.abort();
    return true;
  }

  get cancelled(): boolean {
    return this.#controller.signal.aborted;
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  setWaitingForExecutor(waiting: boolean): void {
    this.#waitingForExecutor = waiting;
  }

  async waitForLaunch(): Promise<Throws<void, Error>> {
    await this.#launch;
  }
}

export class ProcPool {
  agent: string;
  initializeTimeout: number;
  closeTimeout: number;
  sessionEndTimeout: number;
  executors: JobExecutor[] = [];
  tasks: Promise<void>[] = [];
  started = false;
  closed = false;
  controller = new AbortController();
  initMutex = new Mutex();
  procMutex?: MultiMutex;
  // Keep each lock token paired with its warmed process so MultiMutex slots are always released correctly.
  warmedProcQueue = new Queue<{ proc: JobExecutor; unlock: () => void }>();
  inferenceExecutor?: InferenceExecutor;
  memoryWarnMB: number;
  memoryLimitMB: number;
  onJobUpdate?: (proc: JobExecutor, joinTiming?: JobJoinTiming) => void;
  createJobToken?: (jobId: string, claims: string) => Promise<JobToken>;
  launchHandles = new Set<JobLaunchHandle>();

  constructor({
    agent,
    numIdleProcesses,
    initializeTimeout,
    closeTimeout,
    sessionEndTimeout,
    inferenceExecutor,
    memoryWarnMB,
    memoryLimitMB,
    onJobUpdate,
    createJobToken,
  }: ProcPoolOptions) {
    this.agent = agent;
    if (numIdleProcesses > 0) {
      this.procMutex = new MultiMutex(numIdleProcesses);
    }
    this.initializeTimeout = initializeTimeout;
    this.closeTimeout = closeTimeout;
    this.sessionEndTimeout = sessionEndTimeout;
    this.inferenceExecutor = inferenceExecutor;
    this.memoryWarnMB = memoryWarnMB;
    this.memoryLimitMB = memoryLimitMB;
    this.onJobUpdate = onJobUpdate;
    this.createJobToken = createJobToken;
  }

  get processes(): JobExecutor[] {
    return this.executors;
  }

  getByJobId(id: string): JobExecutor | null {
    return this.executors.find((x) => x.runningJob && x.runningJob.job.id === id) || null;
  }

  trackTask(task: Promise<void>): void {
    this.tasks.push(task);
    const remove = () => {
      const index = this.tasks.indexOf(task);
      if (index !== -1) this.tasks.splice(index, 1);
    };
    void task.then(remove, remove);
  }

  launchJob(info: RunningJobInfo): JobLaunchHandle {
    const handle = new JobLaunchHandle(this, info.job.id, info);
    this.launchHandles.add(handle);
    void handle.waitForLaunch().then(
      () => this.launchHandles.delete(handle),
      () => this.launchHandles.delete(handle),
    );
    return handle;
  }

  async launchJobTask(info: RunningJobInfo, handle: JobLaunchHandle): Promise<Throws<void, Error>> {
    if (handle.cancelled) return;

    let lastError: Error | undefined;
    for (let attempt = 0; attempt < MAX_LAUNCH_ATTEMPTS; attempt++) {
      if (handle.cancelled || this.closed) return;
      let proc: JobExecutor | undefined;
      let unlock: (() => void) | undefined;
      let warm = false;
      handle.setWaitingForExecutor(true);
      try {
        if (this.procMutex) {
          warm = this.warmedProcQueue.items.length > 0;
          const entry = await this.warmedProcQueue.get({ signal: handle.signal });
          proc = entry.proc;
          unlock = entry.unlock;
        } else {
          const created = new JobProcExecutor({
            agent: this.agent,
            inferenceExecutor: this.inferenceExecutor,
            initializeTimeout: this.initializeTimeout,
            closeTimeout: this.closeTimeout,
            memoryWarnMB: this.memoryWarnMB,
            memoryLimitMB: this.memoryLimitMB,
            pingInterval: 2500,
            pingTimeout: 60000,
            highPingThreshold: 500,
            onJoinTiming: (timing) => this.onJobUpdate?.(created, timing),
            createJobToken: this.createJobToken,
          });
          proc = created;
          this.executors.push(proc);
          const initialization = (async (): Promise<Throws<void, Error>> => {
            await proc!.start();
            await proc!.initialize({ sessionEndTimeout: this.sessionEndTimeout });
          })();
          const cancelled = new Promise<void>((resolve) => {
            if (handle.cancelled) resolve();
            else handle.signal.addEventListener('abort', () => resolve(), { once: true });
          });
          await Promise.race([initialization, cancelled]);
          if (handle.cancelled) {
            const cleanup = initialization
              .catch(() => undefined)
              .then(() => proc!.close().catch(() => undefined))
              .finally(() => {
                const index = this.executors.indexOf(proc!);
                if (index !== -1) this.executors.splice(index, 1);
              });
            this.trackTask(cleanup);
            return;
          }
        }
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        if (proc && !this.procMutex) {
          await proc.close().catch(() => undefined);
          const index = this.executors.indexOf(proc);
          if (index !== -1) this.executors.splice(index, 1);
        }
        if (handle.cancelled || this.closed) return;
        continue;
      } finally {
        handle.setWaitingForExecutor(false);
      }

      if (handle.cancelled || this.closed) {
        if (!this.closed && unlock && proc && this.executors.includes(proc)) {
          await this.warmedProcQueue.put({ proc, unlock });
        } else {
          unlock?.();
        }
        if (!unlock && proc) {
          await proc.close().catch(() => undefined);
          const index = this.executors.indexOf(proc);
          if (index !== -1) this.executors.splice(index, 1);
        }
        return;
      }
      if (!proc) continue;

      unlock?.();
      try {
        info.launchedAt = Date.now();
        info.launchedMonoUs = monotonicUs();
        info.launchedWarm = warm;
        await proc.launchJob(info);
        this.onJobUpdate?.(proc);
        void proc.join().then(() => this.onJobUpdate?.(proc));
        return;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        // Termination must reach the replacement while this failed executor closes.
        handle.setWaitingForExecutor(true);
        const closeTask = proc
          .close()
          .catch(() => undefined)
          .finally(() => {
            if (!this.procMutex) {
              const index = this.executors.indexOf(proc);
              if (index !== -1) this.executors.splice(index, 1);
            }
          });
        this.trackTask(closeTask);
        if (handle.cancelled || this.closed) return;
      }
    }

    throw lastError ?? new Error(`failed to launch job ${info.job.id}`);
  }

  async procWatchTask(procUnlock: () => void) {
    const proc: JobProcExecutor = new JobProcExecutor({
      agent: this.agent,
      inferenceExecutor: this.inferenceExecutor,
      initializeTimeout: this.initializeTimeout,
      closeTimeout: this.closeTimeout,
      memoryWarnMB: this.memoryWarnMB,
      memoryLimitMB: this.memoryLimitMB,
      pingInterval: 2500,
      pingTimeout: 60000,
      highPingThreshold: 500,
      onJoinTiming: (timing) => this.onJobUpdate?.(proc, timing),
      createJobToken: this.createJobToken,
    });

    try {
      this.executors.push(proc);

      const unlock = await this.initMutex.lock();
      let initReleased = false;
      let procUnlockTransferred = false;
      try {
        if (this.closed) {
          return;
        }

        await proc.start();
        try {
          await proc.initialize({ sessionEndTimeout: this.sessionEndTimeout });
          await this.warmedProcQueue.put({ proc, unlock: procUnlock });
          procUnlockTransferred = true;
          // Release initMutex after enqueue — holding it through join() serialises
          // the pool to concurrency 1 since child procs are one-shot.
          unlock();
          initReleased = true;
        } catch {
          // Initialization failed before enqueue, so release the acquired slot immediately.
        }

        await proc.join();
      } finally {
        if (!initReleased) {
          unlock();
        }
        if (!procUnlockTransferred) {
          procUnlock();
        }
      }
    } finally {
      const procIndex = this.executors.indexOf(proc);
      if (procIndex !== -1) {
        this.executors.splice(procIndex, 1);
      } else {
        throw new Error(`proc ${proc} not found in executors`);
      }
    }
  }

  start() {
    if (this.started) {
      return;
    }

    this.started = true;
    this.run(this.controller.signal);
  }

  async run(signal: AbortSignal) {
    if (this.procMutex) {
      while (!signal.aborted) {
        const procUnlock = await this.procMutex.lock();
        const task = this.procWatchTask(procUnlock);
        this.trackTask(task);
      }
    }
  }

  async close() {
    if (!this.started) {
      return;
    }
    this.closed = true;
    const launches = [...this.launchHandles];
    launches.forEach((handle) => handle.cancel());
    this.controller.abort();
    const executors = new Set(this.executors);
    this.warmedProcQueue.items.forEach((e) => {
      e.unlock();
      executors.add(e.proc);
    });
    const closeTasks = [...executors].map((executor) => executor.close());
    await ThrowsPromise.allSettled([
      ...closeTasks,
      ...this.tasks,
      ...launches.map((handle) => handle.waitForLaunch()),
    ]);
  }
}
