// SPDX-FileCopyrightText: 2024 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { MultiMutex } from '@livekit/mutex';
import type { JobJoinTiming } from '@livekit/protocol';
import { type Throws, ThrowsPromise } from '@livekit/throws-transformer/throws';
import { getCpuMonitor } from '../cpu.js';
import type { RunningJobInfo } from '../job.js';
import type { JobToken } from '../job_token.js';
import { log } from '../log.js';
import { Queue } from '../utils.js';
import type { InferenceExecutor } from './inference_executor.js';
import type { JobExecutor } from './job_executor.js';
import { JobProcExecutor } from './job_proc_executor.js';
import { monotonicUs } from './job_trace.js';

const MAX_LAUNCH_ATTEMPTS = 3;
const MAX_ACQUIRE_ATTEMPTS = 3;
const MAX_CONCURRENT_INITIALIZATIONS = 4;

const POOL_CLOSED_ERROR = 'process pool closed before the job launched';

type WarmedProc = { proc: JobExecutor; unlock: () => void };
/** What happened to a warmed process that was initializing. */
type InitEvent = 'start' | 'ready' | 'fail';
/** An executor taken for one launch. Warmed executors carry their pool slot until dispatch. */
type AcquiredProc = { proc: JobExecutor; unlock?: () => void };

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

/** Controls a scheduled job launch until an executor takes the job. */
export class JobLaunchHandle {
  readonly jobId: string;
  readonly #controller = new AbortController();
  readonly #launch: Promise<Throws<void, Error>>;
  #waitingForExecutor = true;
  #done = false;

  constructor(pool: ProcPool, info: RunningJobInfo) {
    this.jobId = info.job.id;
    this.#launch = Promise.resolve()
      .then(() => pool.launchJobTask(info, this))
      .finally(() => {
        this.#done = true;
      });
  }

  /** Cancel the launch if it is waiting for an executor. Return whether it was waiting. */
  cancel(): boolean {
    if (this.#done || !this.#waitingForExecutor) return false;
    if (!this.cancelled) {
      this.#controller.abort();
      log().info({ jobId: this.jobId }, 'job terminated while waiting for a process');
    }
    return true;
  }

  /** Whether cancel() prevented the launch. */
  get cancelled(): boolean {
    return this.#controller.signal.aborted;
  }

  /** @internal */
  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  /** @internal */
  setWaitingForExecutor(waiting: boolean): void {
    this.#waitingForExecutor = waiting;
  }

  /**
   * Wait for dispatch or cancellation. Rejects with the launch error if dispatch fails. Check
   * `cancelled` to see whether the launch was cancelled after this resolves.
   */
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
  initMutex = new MultiMutex(
    Math.max(1, Math.min(Math.ceil(getCpuMonitor().cpuCount()), MAX_CONCURRENT_INITIALIZATIONS)),
  );
  procMutex?: MultiMutex;
  // Keep each lock token paired with its warmed process so MultiMutex slots are always released correctly.
  warmedProcQueue = new Queue<WarmedProc>();
  inferenceExecutor?: InferenceExecutor;
  memoryWarnMB: number;
  memoryLimitMB: number;
  onJobUpdate?: (proc: JobExecutor, joinTiming?: JobJoinTiming) => void;
  createJobToken?: (jobId: string, claims: string) => Promise<JobToken>;
  launchHandles = new Set<JobLaunchHandle>();
  #initListeners = new Set<(event: InitEvent, proc: JobExecutor) => void>();
  /** Warmed processes that are initializing. */
  #initializing = new Set<JobExecutor>();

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
    const handle = new JobLaunchHandle(this, info);
    this.launchHandles.add(handle);
    void handle.waitForLaunch().then(
      () => this.launchHandles.delete(handle),
      () => this.launchHandles.delete(handle),
    );
    return handle;
  }

  /** @internal */
  async launchJobTask(info: RunningJobInfo, handle: JobLaunchHandle): Promise<Throws<void, Error>> {
    let lastError: Error | undefined;
    let lastFailedStep: 'acquire' | 'dispatch' = 'dispatch';
    for (let attempt = 0; attempt < MAX_LAUNCH_ATTEMPTS; attempt++) {
      if (handle.cancelled) return;
      if (this.closed) throw new Error(POOL_CLOSED_ERROR);
      const warm = this.procMutex !== undefined && this.warmedProcQueue.items.length > 0;
      let acquired: AcquiredProc | undefined;
      handle.setWaitingForExecutor(true);
      try {
        acquired = this.procMutex
          ? await this.#takeWarmedProc(handle)
          : await this.#startProc(handle);
      } catch (error) {
        if (handle.cancelled) return;
        if (this.closed) throw new Error(POOL_CLOSED_ERROR);
        // Warm initialization failures end the launch here; they do not use dispatch attempts.
        if (this.procMutex) throw error;
        lastError = error instanceof Error ? error : new Error(String(error));
        lastFailedStep = 'acquire';
        if (attempt < MAX_LAUNCH_ATTEMPTS - 1) {
          log().warn(
            { jobId: info.job.id, attempt: attempt + 1, error },
            'process failed to initialize, retrying',
          );
        }
        continue;
      } finally {
        handle.setWaitingForExecutor(false);
      }

      // cancel() accepts until the finally above, so check after it, then dispatch in this turn.
      if (!acquired || handle.cancelled || this.closed) {
        if (acquired) await this.#release(acquired);
        if (handle.cancelled) return;
        throw new Error(POOL_CLOSED_ERROR);
      }
      const { proc } = acquired;
      acquired.unlock?.();

      try {
        info.launchedAt = Date.now();
        info.launchedMonoUs = monotonicUs();
        info.launchedWarm = warm;
        await proc.launchJob(info);
        this.onJobUpdate?.(proc);
        void proc.join().then(() => {
          // Warmed processes have a watcher. On-demand processes finish here.
          if (!this.procMutex) this.#removeExecutor(proc);
          this.onJobUpdate?.(proc);
        });
        return;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        lastFailedStep = 'dispatch';
        this.trackTask(
          proc
            .close()
            .catch(() => undefined)
            .finally(() => {
              // procWatchTask owns removal of warmed executors.
              if (!this.procMutex) this.#removeExecutor(proc);
            }),
        );
        if (attempt < MAX_LAUNCH_ATTEMPTS - 1) {
          log().warn(
            { jobId: info.job.id, attempt: attempt + 1, error },
            'failed to launch job on process, retrying with a new process',
          );
        }
      }
    }

    log().error(
      { jobId: info.job.id, failedStep: lastFailedStep, maxAttempts: MAX_LAUNCH_ATTEMPTS },
      'failed to start job after exhausting retries',
    );
    throw lastError ?? new Error(`failed to launch job ${info.job.id}`);
  }

  /** Take a warmed process, or return undefined if cancellation or pool close ends the wait. */
  async #takeWarmedProc(handle: JobLaunchHandle): Promise<Throws<AcquiredProc | undefined, Error>> {
    const exhausted = new AbortController();
    let attempts = 0;
    // An attempt fails when every initialization in the current round fails, as in Python's
    // _acquire_proc. A round is the set in flight when it begins, or the next ones to start if
    // none is. Replacements that start later join the next round, so a crash loop cannot keep a
    // round open forever. Unlike Python, a round with a ready process never counts, even if
    // another launch takes that process.
    let round = new Set(this.#initializing);
    let collecting = round.size === 0;
    const onInit = (event: InitEvent, proc: JobExecutor) => {
      if (exhausted.signal.aborted) return;
      if (event === 'start') {
        if (collecting) round.add(proc);
        return;
      }
      if (!round.delete(proc)) return;
      collecting = false;
      if (event === 'ready') {
        // The next round is the processes that start next: the ones in flight belonged to this one.
        round = new Set();
        collecting = true;
        return;
      }
      if (round.size > 0) return;
      attempts++;
      if (attempts >= MAX_ACQUIRE_ATTEMPTS) {
        log().error(
          { jobId: handle.jobId, maxAttempts: MAX_ACQUIRE_ATTEMPTS },
          'failed to acquire process for job after exhausting retries',
        );
        exhausted.abort(
          new Error(`no process became available after ${MAX_ACQUIRE_ATTEMPTS} attempts`),
        );
        return;
      }
      log().warn(
        { jobId: handle.jobId, attempt: attempts },
        'all in-flight spawns failed to initialize, retrying',
      );
      round = new Set(this.#initializing);
      collecting = round.size === 0;
    };

    this.#initListeners.add(onInit);
    try {
      return await this.warmedProcQueue.get({
        signal: AbortSignal.any([handle.signal, this.controller.signal, exhausted.signal]),
      });
    } catch (error) {
      if (handle.cancelled || this.closed) return undefined;
      throw exhausted.signal.aborted ? (exhausted.signal.reason as Error) : error;
    } finally {
      this.#initListeners.delete(onInit);
    }
  }

  /** Start a process for one job, or return undefined if cancellation or pool close comes first. */
  async #startProc(handle: JobLaunchHandle): Promise<Throws<AcquiredProc | undefined, Error>> {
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
    this.executors.push(proc);

    const initialization = (async (): Promise<Throws<void, Error>> => {
      await proc.start();
      await proc.initialize({ sessionEndTimeout: this.sessionEndTimeout });
    })();
    const stop = AbortSignal.any([handle.signal, this.controller.signal]);
    let onStop = () => {};
    const stopped = new Promise<void>((resolve) => {
      onStop = resolve;
      if (stop.aborted) resolve();
      else stop.addEventListener('abort', onStop, { once: true });
    });
    try {
      await Promise.race([initialization, stopped]);
    } catch (error) {
      await proc.close().catch(() => undefined);
      this.#removeExecutor(proc);
      throw error;
    } finally {
      // The pool controller outlives this launch: a listener left on the combined signal keeps
      // it alive until the pool closes.
      stop.removeEventListener('abort', onStop);
    }

    if (stop.aborted) {
      this.trackTask(
        initialization
          .catch(() => undefined)
          .then(() => proc.close().catch(() => undefined))
          .finally(() => this.#removeExecutor(proc)),
      );
      return undefined;
    }
    return { proc };
  }

  /** Return an executor that a cancelled or closed launch took but did not use. */
  async #release({ proc, unlock }: AcquiredProc): Promise<void> {
    if (!unlock) {
      this.trackTask(
        proc
          .close()
          .catch(() => undefined)
          .finally(() => this.#removeExecutor(proc)),
      );
    } else if (!this.closed && this.executors.includes(proc)) {
      // A cancel() can land between the queue handing over this executor and the dispatch
      // check. Put the executor back for the next launch.
      await this.warmedProcQueue.put({ proc, unlock });
    } else {
      // The executor exited in the meantime, or close() already closes every executor.
      unlock();
    }
  }

  #removeExecutor(proc: JobExecutor): void {
    const index = this.executors.indexOf(proc);
    if (index !== -1) this.executors.splice(index, 1);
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

        this.#initializing.add(proc);
        this.#initListeners.forEach((listener) => listener('start', proc));
        let initializing = true;
        try {
          await proc.start();
          await proc.initialize({ sessionEndTimeout: this.sessionEndTimeout });
          this.#initializing.delete(proc);
          initializing = false;
          this.#initListeners.forEach((listener) => listener('ready', proc));
          await this.warmedProcQueue.put({ proc, unlock: procUnlock });
          procUnlockTransferred = true;
          // Release the init slot after enqueue: child processes are one-shot, so holding it
          // through join() would keep the slot for the whole job.
          unlock();
          initReleased = true;
        } catch {
          if (initializing) {
            this.#initializing.delete(proc);
            if (!this.closed) this.#initListeners.forEach((listener) => listener('fail', proc));
          }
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
    // Ends launches still waiting for an executor: they fail with POOL_CLOSED_ERROR.
    const launches = [...this.launchHandles];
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
