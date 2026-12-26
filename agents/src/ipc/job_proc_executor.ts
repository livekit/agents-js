// SPDX-FileCopyrightText: 2025 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { JobJoinTiming } from '@livekit/protocol';
import type { ChildProcess } from 'node:child_process';
import { fork } from 'node:child_process';
import { extname } from 'node:path';
import type { RunningJobInfo } from '../job.js';
import type { JobToken } from '../job_token.js';
import { log } from '../log.js';
import { markProcessDone } from '../telemetry/hosted_logs.js';
import type { InferenceExecutor } from './inference_executor.js';
import type { JobExecutor } from './job_executor.js';
import { JobStatus } from './job_executor.js';
import type { IPCMessage } from './message.js';
import { type ProcOpts, SupervisedProc } from './supervised_proc.js';

const currentFileExtension = extname(import.meta.url);

export class JobProcExecutor extends SupervisedProc implements JobExecutor {
  #userArgs?: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  #jobStatus?: JobStatus;
  #runningJob?: RunningJobInfo;
  #agent: string;
  #inferenceExecutor?: InferenceExecutor;
  #inferenceTasks: Promise<void>[] = [];
  #onJoinTiming?: (timing: JobJoinTiming) => void;
  #createJobToken?: (jobId: string, claims: string) => Promise<JobToken>;

  constructor({
    agent,
    inferenceExecutor,
    onJoinTiming,
    createJobToken,
    ...opts
  }: ProcOpts & {
    agent: string;
    inferenceExecutor?: InferenceExecutor;
    onJoinTiming?: (timing: JobJoinTiming) => void;
    /** Asks the server for a token for a job this worker runs (token mode). */
    createJobToken?: (jobId: string, claims: string) => Promise<JobToken>;
  }) {
    super(opts);
    this.#agent = agent;
    this.#inferenceExecutor = inferenceExecutor;
    this.#onJoinTiming = onJoinTiming;
    this.#createJobToken = createJobToken;
  }

  get status(): JobStatus {
    if (this.#jobStatus !== undefined) {
      return this.#jobStatus;
    }
    throw new Error('job status not available');
  }

  get userArguments(): any {
    return this.#userArgs;
  }

  set userArguments(args: any) {
    this.#userArgs = args;
  }

  get runningJob(): RunningJobInfo | undefined {
    return this.#runningJob;
  }

  protected get processKind(): string {
    return 'job';
  }

  createProcess(): ChildProcess {
    const forkUrl = new URL(`./job_proc_lazy_main${currentFileExtension}`, import.meta.url);

    // When running via tsx/ts-node (TypeScript files), we need to inherit the parent's
    // execArgv so the child process can also execute TypeScript with the same loader
    const isTypeScript = currentFileExtension === '.ts';
    const forkOptions = isTypeScript ? { execArgv: process.execArgv } : undefined;

    return fork(forkUrl, [this.#agent], forkOptions);
  }

  async mainTask(proc: ChildProcess) {
    proc.on('exit', () => {
      if (this.#runningJob) {
        markProcessDone(this.#runningJob.job.id);
      }
    });
    proc.on('message', (msg: IPCMessage) => {
      switch (msg.case) {
        case 'inferenceRequest':
          this.#inferenceTasks.push(this.#doInferenceTask(proc, msg.value));
          break;
        case 'joinTiming':
          this.#onJoinTiming?.(JobJoinTiming.fromJson(msg.value));
          break;
        case 'createJobTokenRequest':
          this.#doCreateJobToken(proc, msg.value).catch((error) =>
            this.logger.warn({ error }, 'failed to answer the job token request'),
          );
      }
    });
  }

  async #doCreateJobToken(proc: ChildProcess, req: { requestId: string; claims: string }) {
    let response: IPCMessage;
    try {
      // the token is for the job this process runs, whatever the process asks
      const jobId = this.#runningJob?.job.id;
      if (!jobId || !this.#createJobToken) {
        throw new Error('job tokens are not available: no running job');
      }
      const { token, expiresAt } = await this.#createJobToken(jobId, req.claims);
      response = {
        case: 'createJobTokenResponse',
        value: { requestId: req.requestId, token, expiresAt },
      };
    } catch (error) {
      response = {
        case: 'createJobTokenResponse',
        value: {
          requestId: req.requestId,
          error: error instanceof Error ? error.message : String(error),
        },
      };
    }
    proc.send(response);
  }

  async #doInferenceTask(
    proc: ChildProcess,
    req: { method: string; requestId: string; data: unknown },
  ) {
    if (!this.#inferenceExecutor) {
      this.logger.warn('inference request received but no inference executor');
      proc.send({
        case: 'inferenceResponse',
        value: {
          requestId: req.requestId,
          error: `inference of ${req.method} failed: no inference executor`,
        },
      } satisfies IPCMessage);
      return;
    }

    try {
      const data = await this.#inferenceExecutor.doInference(req.method, req.data);
      proc.send({
        case: 'inferenceResponse',
        value: { requestId: req.requestId, data },
      } satisfies IPCMessage);
    } catch (error) {
      proc.send({
        case: 'inferenceResponse',
        value: {
          requestId: req.requestId,
          error: error instanceof Error ? error.message : String(error),
        },
      } satisfies IPCMessage);
    }
  }

  async join() {
    await super.join();
    // a killed process has no exit code
    if (this.#runningJob) {
      this.#jobStatus = this.proc?.exitCode === 0 ? JobStatus.SUCCESS : JobStatus.FAILED;
    }
  }

  async launchJob(info: RunningJobInfo) {
    if (this.#runningJob) {
      throw Error('process already has a running job');
    }
    if (!this.init.done) {
      throw Error('process not initialized');
    }
    this.#jobStatus = JobStatus.RUNNING;
    this.#runningJob = info;
    this.logger = log().child({
      job_id: info.job.id,
      room: info.job.room?.name,
      room_id: info.job.room?.sid,
      ...(info.job.agentName && { agent_name: info.job.agentName }),
    });

    try {
      await new Promise<void>((resolve, reject) => {
        this.proc!.send({ case: 'startJobRequest', value: { runningJob: info } }, (error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    } catch (error) {
      this.#runningJob = undefined;
      this.#jobStatus = undefined;
      throw error;
    }
  }
}
