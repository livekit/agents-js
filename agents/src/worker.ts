// SPDX-FileCopyrightText: 2024 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type {
  JobAssignment,
  JobTermination,
  SensitivityClass,
  TrackSource,
} from '@livekit/protocol';
import {
  type AvailabilityRequest,
  type JobJoinTiming,
  JobState,
  JobType,
  MigrateJobRequest,
  ParticipantPermission,
  JobStatus as ProtoJobStatus,
  ServerMessage,
  UpdateJobStatus,
  WorkerMessage,
  WorkerStatus,
} from '@livekit/protocol';
import { type Throws, ThrowsPromise } from '@livekit/throws-transformer/throws';
import type { ParticipantInfo } from 'livekit-server-sdk';
import { AccessToken, RoomServiceClient } from 'livekit-server-sdk';
import { EventEmitter } from 'node:events';
import { availableParallelism } from 'node:os';
import { extname } from 'node:path';
import { WebSocket } from 'ws';
import { APIStatusError } from './_exceptions.js';
import { ATTRIBUTE_AGENT_NAME } from './constants.js';
import { getCpuMonitor } from './cpu.js';
import { HTTPServer } from './http_server.js';
import { _getLocalInferenceModule } from './inference/_warmup.js';
import { EOT_INFERENCE_METHOD } from './inference/eot/runner.js';
import { InferenceRunner } from './inference_runner.js';
import { InferenceProcExecutor } from './ipc/inference_proc_executor.js';
import { type JobExecutor, JobStatus } from './ipc/job_executor.js';
import { monotonicUs } from './ipc/job_trace.js';
import { type JobLaunchHandle, ProcPool } from './ipc/proc_pool.js';
import type { JobAcceptArguments, JobProcess, RunningJobInfo } from './job.js';
import { JobRequest } from './job.js';
import { DEFAULT_SESSION_END_TIMEOUT, validateSessionEndTimeout } from './job_lifecycle.js';
import { CreateJobTokenRequests } from './job_token.js';
import { log } from './log.js';
import {
  type EventLoopMonitor,
  startMonitoring,
  stopMonitoring,
} from './telemetry/loop_monitor.js';
import { Future, rejectOnAbort } from './utils.js';
import { version } from './version.js';

const MAX_RECONNECT_ATTEMPTS = 10;
const ASSIGNMENT_TIMEOUT = 7.5 * 1000;
const UPDATE_STATUS_INTERVAL = 1.5 * 1000;
const UPDATE_LOAD_INTERVAL = 0.5 * 1000;
const WORKER_PING_INTERVAL = 1000;
const WORKER_PONG_TIMEOUT = 2000;
const WORKER_REGISTRATION_TIMEOUT = 10_000;
// number of load samples averaged by the default load function (2.5s window)
const LOAD_AVG_SAMPLES = 5;
const DRAIN_TIMEOUT = 60 * 60 * 1000;
const MAX_QUEUED_MESSAGES = 128;
const PROJECT_TYPE = 'nodejs';
// Mirrors CurrentWorkerProtocol in livekit/protocol. LiveKit Cloud reads this off
// the /worker endpoint to decide whether the SDK supports agent deployments; a
// worker that omits it is treated as legacy and registered without its deployment.
const WORKER_PROTOCOL_VERSION = 1;
// The first agent protocol (ServerInfo.agent_protocol) whose servers handle CreateJobToken. An
// older server closes the worker connection on that message, so token mode needs at least this.
const TOKEN_MODE_AGENT_PROTOCOL = 2;

let localEotRunnerRegistered = false;
/**
 * Register the local audio-EOT inference runner so it runs in the shared
 * inference process. Idempotent and guarded by native-binding availability;
 * a no-op (with a one-time warning) when `@livekit/local-inference` can't be
 * loaded so the worker still starts on unsupported platforms.
 *
 * @internal
 */
export function _maybeRegisterLocalEotRunner(): void {
  if (localEotRunnerRegistered) return;
  localEotRunnerRegistered = true;
  if (InferenceRunner.registeredRunners[EOT_INFERENCE_METHOD]) return;
  if (_getLocalInferenceModule() === undefined) {
    log().warn(
      'local inference binding is unavailable; local audio EOT will use a positive prediction',
    );
    return;
  }
  const ext = extname(import.meta.url); // '.js' (built) or '.ts' (tsx/ts-node)
  InferenceRunner.registerRunner(
    EOT_INFERENCE_METHOD,
    new URL(`./inference/eot/runner${ext}`, import.meta.url).toString(),
  );
}

class Default {
  static loadThreshold(production: boolean): number {
    if (production) {
      return 0.7;
    } else {
      return Infinity;
    }
  }

  static numIdleProcesses(production: boolean): number {
    if (production) {
      return Math.min(availableParallelism(), 4);
    } else {
      return 0;
    }
  }

  static port(production: boolean): number {
    if (production) {
      return 8081;
    } else {
      return 0;
    }
  }
}

/** Necessary credentials not provided and not found in an appropriate environment variable. */
export class MissingCredentialsError extends Error {
  constructor(msg?: string) {
    super(msg);
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** Worker did not run as expected. */
export class WorkerError extends Error {
  constructor(msg?: string) {
    super(msg);
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** @internal */
export const defaultInitializeProcessFunc = (_: JobProcess) => _;
const defaultRequestFunc = async (ctx: JobRequest) => {
  await ctx.accept();
};

const cpuMonitor = getCpuMonitor();

/**
 * Samples CPU every UPDATE_LOAD_INTERVAL in the background and averages the last
 * LOAD_AVG_SAMPLES samples, so the load can be read without waiting for a sample.
 */
class DefaultLoadCalc {
  static #instance?: DefaultLoadCalc;
  #samples: number[] = [];
  #stopped = false;

  private constructor() {
    this.#run();
  }

  static get(): DefaultLoadCalc {
    return (DefaultLoadCalc.#instance ??= new DefaultLoadCalc());
  }

  /** Stops sampling. The next get() starts a new sampler. */
  static stop(): void {
    if (DefaultLoadCalc.#instance) DefaultLoadCalc.#instance.#stopped = true;
    DefaultLoadCalc.#instance = undefined;
  }

  async #run(): Promise<void> {
    while (!this.#stopped) {
      try {
        this.#samples.push(await cpuMonitor.cpuPercent(UPDATE_LOAD_INTERVAL));
        if (this.#samples.length > LOAD_AVG_SAMPLES) this.#samples.shift();
      } catch {
        // cpu stats are unreadable; drop old samples so the load does not go stale,
        // and wait before trying again rather than spin
        this.#samples = [];
        await new Promise((resolve) => setTimeout(resolve, UPDATE_LOAD_INTERVAL).unref());
      }
    }
  }

  async load(): Promise<number> {
    // no samples yet, or the last read failed: measure now, so the caller gets a
    // real value or the error
    if (this.#samples.length === 0) return cpuMonitor.cpuPercent(UPDATE_LOAD_INTERVAL);
    return this.#samples.reduce((a, b) => a + b, 0) / this.#samples.length;
  }
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
const defaultCpuLoad = async (_worker: AgentServer): Promise<number> => {
  return DefaultLoadCalc.get().load();
};

/** Participant permissions to pass to every agent spun up by this worker. */
export class WorkerPermissions {
  canPublish: boolean;
  canSubscribe: boolean;
  canPublishData: boolean;
  canUpdateMetadata: boolean;
  canPublishSources: TrackSource[];
  hidden: boolean;
  /** Sensitivity classes of data packets the agent may receive. LiveKit Cloud only. */
  canReceiveSensitiveData: SensitivityClass[];

  constructor(
    canPublish = true,
    canSubscribe = true,
    canPublishData = true,
    canUpdateMetadata = true,
    canPublishSources: TrackSource[] = [],
    hidden = false,
    canReceiveSensitiveData: SensitivityClass[] = [],
  ) {
    this.canPublish = canPublish;
    this.canSubscribe = canSubscribe;
    this.canPublishData = canPublishData;
    this.canUpdateMetadata = canUpdateMetadata;
    this.canPublishSources = canPublishSources;
    this.hidden = hidden;
    this.canReceiveSensitiveData = canReceiveSensitiveData;
  }
}

/**
 * Data class describing worker behaviour.
 *
 * @remarks
 * The Agents framework provides sane worker defaults, and works out-of-the-box with no tweaking
 * necessary. The only mandatory parameter is `agent`, which points to the entry function.
 *
 * This class is mostly useful in conjunction with {@link cli.runApp}.
 */
export class ServerOptions {
  agent: string;
  requestFunc: (job: JobRequest) => Promise<void>;
  loadFunc: (worker: AgentServer) => Promise<number>;
  loadThreshold: number;
  numIdleProcesses: number;
  drainTimeout: number;
  shutdownProcessTimeout: number;
  /**
   * Maximum time to wait for `onSessionEnd`. Defaults to five minutes.
   */
  sessionEndTimeout: number;
  initializeProcessTimeout: number;
  permissions: WorkerPermissions;
  agentName: string;
  agentNameIsEnv: boolean;
  serverType: JobType;
  maxRetry: number;
  wsURL: string;
  apiKey?: string;
  apiSecret?: string;
  /** Token mode: a pre-minted worker token, used in place of `apiKey` and `apiSecret`. */
  token?: string;
  workerToken?: string;
  host: string;
  port: number;
  logLevel: string;
  production: boolean;
  simulation: boolean;
  jobMemoryWarnMB: number;
  jobMemoryLimitMB: number;

  /** @param options - Worker options */
  constructor({
    agent,
    requestFunc = defaultRequestFunc,
    loadFunc = defaultCpuLoad,
    loadThreshold = undefined,
    numIdleProcesses = undefined,
    drainTimeout = DRAIN_TIMEOUT,
    shutdownProcessTimeout = 60 * 1000,
    sessionEndTimeout = DEFAULT_SESSION_END_TIMEOUT,
    initializeProcessTimeout = 10 * 1000,
    permissions = new WorkerPermissions(),
    agentName = '',
    agentNameIsEnv = undefined,
    serverType = JobType.JT_ROOM,
    maxRetry = MAX_RECONNECT_ATTEMPTS,
    wsURL = 'ws://localhost:7880',
    apiKey = undefined,
    apiSecret = undefined,
    token = undefined,
    workerToken = undefined,
    host = '0.0.0.0',
    port = undefined,
    logLevel = 'info',
    production = false,
    simulation = false,
    jobMemoryWarnMB = 1000,
    jobMemoryLimitMB = 0,
  }: {
    /**
     * Path to a file that has {@link Agent} as a default export, dynamically imported later for
     * entrypoint and prewarm functions
     */
    agent: string;
    requestFunc?: (job: JobRequest) => Promise<void>;
    /** Called to determine the current load of the worker. Should return a value between 0 and 1. */
    loadFunc?: (worker: AgentServer) => Promise<number>;
    /** When the load exceeds this threshold, the worker will be marked as unavailable. */
    loadThreshold?: number;
    numIdleProcesses?: number;
    /** Number of milliseconds to wait for current jobs to finish upon shutdown. */
    drainTimeout?: number;
    shutdownProcessTimeout?: number;
    /**
     * Maximum number of milliseconds to wait for `onSessionEnd`.
     */
    sessionEndTimeout?: number;
    initializeProcessTimeout?: number;
    permissions?: WorkerPermissions;
    /**
     * Set agentName to enable explicit dispatch. When explicit dispatch is enabled, jobs will not
     * be dispatched to rooms automatically. Instead, you can either specify the agent(s) to be
     * dispatched in the end-user's token, or use the AgentDispatch.createDispatch API.
     *
     * By default it uses `LIVEKIT_AGENT_NAME` from environment.
     */
    agentName?: string;
    /**
     * Internal flag indicating that `agentName` was resolved from `LIVEKIT_AGENT_NAME`. Forwarded
     * through ServerOptions re-construction (e.g. cli.ts spread) so the env-source signal isn't
     * lost.
     */
    agentNameIsEnv?: boolean;
    serverType?: JobType;
    maxRetry?: number;
    wsURL?: string;
    apiKey?: string;
    apiSecret?: string;
    /**
     * A pre-minted worker token, for an agent that holds no API key or secret. Used only when
     * neither an API key nor an API secret is set. The worker registers with it, uses it for its
     * own calls, and asks the server for each token a job needs.
     *
     * By default it uses `LIVEKIT_TOKEN` from environment.
     */
    token?: string;
    workerToken?: string;
    host?: string;
    port?: number;
    logLevel?: string;
    production?: boolean;
    simulation?: boolean;
    jobMemoryWarnMB?: number;
    jobMemoryLimitMB?: number;
  }) {
    this.agent = agent;
    if (!this.agent) {
      throw new Error('No Agent file was passed to the worker');
    }
    this.requestFunc = requestFunc;
    this.loadFunc = loadFunc;
    this.loadThreshold = simulation ? Infinity : loadThreshold || Default.loadThreshold(production);
    this.numIdleProcesses = numIdleProcesses || Default.numIdleProcesses(production);
    this.drainTimeout = drainTimeout;
    this.shutdownProcessTimeout = shutdownProcessTimeout;
    this.sessionEndTimeout = validateSessionEndTimeout(sessionEndTimeout);
    this.initializeProcessTimeout = initializeProcessTimeout;
    this.permissions = permissions;
    // agentNameIsEnv may be passed explicitly when ServerOptions is re-constructed (e.g.
    // cli.ts spreads an existing ServerOptions instance), so prefer it when defined.
    if (process.env.LIVEKIT_AGENT_NAME_OVERRIDE) {
      // Highest priority: `lk simulate` sets this to force the worker to register
      // under the agent name it dispatches to, overriding any configured agentName.
      this.agentName = process.env.LIVEKIT_AGENT_NAME_OVERRIDE;
      this.agentNameIsEnv = agentNameIsEnv ?? true;
    } else if (agentName) {
      this.agentName = agentName;
      this.agentNameIsEnv = agentNameIsEnv ?? false;
    } else if (process.env.LIVEKIT_AGENT_NAME) {
      this.agentName = process.env.LIVEKIT_AGENT_NAME;
      this.agentNameIsEnv = agentNameIsEnv ?? true;
    } else {
      this.agentName = '';
      this.agentNameIsEnv = agentNameIsEnv ?? false;
    }
    this.serverType = serverType;
    this.maxRetry = maxRetry;
    this.wsURL = wsURL;
    this.apiKey = apiKey;
    this.apiSecret = apiSecret;
    this.token = token;
    this.workerToken = workerToken;
    this.host = host;
    this.port = port || Default.port(production);
    this.logLevel = logLevel;
    this.production = production;
    this.simulation = simulation;
    this.jobMemoryWarnMB = jobMemoryWarnMB;
    this.jobMemoryLimitMB = jobMemoryLimitMB;
  }
}

/**
 * Central orchestrator for all processes and job requests.
 *
 * @remarks
 * For most usecases, Worker should not be initialized or handled directly; you should instead call
 * for its creation through {@link cli.runApp}. This could, however, be useful in situations where
 * you don't have access to a command line, such as a headless program, or one that uses Agents
 * behind a wrapper.
 */
export class AgentServer {
  #opts: ServerOptions;
  #procPool: ProcPool;

  #deployment = process.env.LIVEKIT_AGENT_DEPLOYMENT || '';
  #id = 'unregistered';
  #closed = true;
  #draining = false;
  #connecting = false;
  #tasks: Promise<void>[] = [];
  #pending: { [id: string]: Future<JobAssignment, never> } = {};
  #jobLaunchHandles = new Map<string, JobLaunchHandle>();
  #close = new Future();

  event = new EventEmitter();
  #session: WebSocket | undefined = undefined;
  // the connection that registered; until one does, messages wait in the queue
  #registeredWS: WebSocket | undefined = undefined;
  #msgQueue: WorkerMessage[] = [];
  #httpServer?: HTTPServer;
  #logger = log().child({ version });
  #inferenceExecutor?: InferenceProcExecutor;
  #loopMonitor?: EventLoopMonitor;
  // token mode: no API key or secret, a pre-minted worker token instead
  #tokenMode: boolean;
  // sent now or not at all: a request that waits for a connection could outlive its job
  #jobTokens = new CreateJobTokenRequests((msg) => {
    if (this.#registeredWS?.readyState !== WebSocket.OPEN) return false;
    this.#registeredWS.send(msg.toBinary());
    return true;
  });
  // the server cannot serve this worker: set once, ends the run without retrying
  #fatalError?: WorkerError;

  /* @throws {@link MissingCredentialsError} if URL, API key or API secret are missing */
  constructor(opts: ServerOptions) {
    opts.wsURL = opts.wsURL || process.env.LIVEKIT_URL || '';
    opts.apiKey = opts.apiKey || process.env.LIVEKIT_API_KEY || '';
    opts.apiSecret = opts.apiSecret || process.env.LIVEKIT_API_SECRET || '';
    opts.token = opts.token || process.env.LIVEKIT_TOKEN || '';
    this.#tokenMode = opts.apiKey === '' && opts.apiSecret === '' && opts.token !== '';

    if (opts.wsURL === '')
      throw new MissingCredentialsError(
        'URL is required: Set LIVEKIT_URL, run with --url, or pass wsURL in ServerOptions',
      );
    if (opts.apiKey === '' && !this.#tokenMode)
      throw new MissingCredentialsError(
        'API Key is required: Set LIVEKIT_API_KEY, run with --api-key, or pass apiKey in ServerOptions',
      );
    if (opts.apiSecret === '' && !this.#tokenMode)
      throw new MissingCredentialsError(
        'API Secret is required: Set LIVEKIT_API_SECRET, run with --api-secret, or pass apiSecret in ServerOptions',
      );

    if (this.#tokenMode) {
      // Exported so forked job processes inherit it, as the token mode marker.
      process.env.LIVEKIT_TOKEN = opts.token;
    }

    if (opts.workerToken) {
      // Re-export into the environment so forked subprocesses inherit it (fork()
      // copies process.env by default). The inference-header code in the child reads
      // process.env.LIVEKIT_WORKER_TOKEN — see inference/utils.ts buildMetadataHeaders().
      // Mirrors Python worker.py, which sets os.environ before spawning job procs.
      process.env.LIVEKIT_WORKER_TOKEN = opts.workerToken;

      if (opts.loadFunc !== defaultCpuLoad) {
        this.#logger.warn(
          'custom loadFunc is not supported when deploying to Cloud, using defaults',
        );
        opts.loadFunc = defaultCpuLoad;
      }
      const loadThreshold = Default.loadThreshold(opts.production);
      if (opts.loadThreshold !== loadThreshold) {
        this.#logger.warn(
          'custom loadThreshold is not supported when deploying to Cloud, using defaults',
        );
        opts.loadThreshold = loadThreshold;
      }
    }

    // Register the local audio-EOT runner so it runs in the shared inference
    // process (loaded once per host, ~450 MB) instead of in every job worker.
    // Guarded by binding availability: on a platform where
    // `@livekit/local-inference` can't load, skip registration so the worker
    // still starts (local EOT then degrades to a positive-default prediction).
    _maybeRegisterLocalEotRunner();

    this.#inferenceExecutor = InferenceProcExecutor.createIfNeeded();

    this.#procPool = new ProcPool({
      agent: opts.agent,
      numIdleProcesses: opts.numIdleProcesses,
      initializeTimeout: opts.initializeProcessTimeout,
      closeTimeout: opts.shutdownProcessTimeout,
      sessionEndTimeout: opts.sessionEndTimeout,
      inferenceExecutor: this.#inferenceExecutor,
      memoryWarnMB: opts.jobMemoryWarnMB,
      memoryLimitMB: opts.jobMemoryLimitMB,
      onJobUpdate: (proc, joinTiming) => this.#updateJobStatus(proc, joinTiming),
      createJobToken: (jobId, claims) => this.#jobTokens.request(jobId, claims),
    });

    this.#opts = opts;
    this.event.on('worker_msg', (msg: WorkerMessage) => this.#sendMsg(msg));

    // Simulations run ephemeral workers side by side; a health endpoint on a fixed port would make
    // concurrent runs collide.
    if (!opts.simulation) {
      const healthCheck = () => {
        // Check if inference executor exists and is not alive
        if (this.#inferenceExecutor && !this.#inferenceExecutor.isAlive) {
          return { healthy: false, message: 'inference process not running' };
        }

        // Only healthy when fully connected with an active WebSocket
        if (
          this.#closed ||
          this.#connecting ||
          !this.#session ||
          this.#session.readyState !== WebSocket.OPEN
        ) {
          return { healthy: false, message: 'not connected to livekit' };
        }

        return { healthy: true, message: 'OK' };
      };

      const getWorkerInfo = () => ({
        agent_name: opts.agentName,
        agent_name_is_env: opts.agentNameIsEnv,
        deployment: this.#deployment,
        worker_type: JobType[opts.serverType],
        active_jobs: this.activeJobs.length,
        sdk_version: version,
        project_type: PROJECT_TYPE,
        protocol_version: WORKER_PROTOCOL_VERSION,
      });

      this.#httpServer = new HTTPServer(opts.host, opts.port, healthCheck, getWorkerInfo);
    }
  }

  /** @throws {@link WorkerError} if worker failed to connect or already running */
  async run() {
    if (!this.#closed) {
      throw new WorkerError('worker is already running');
    }

    if (this.#inferenceExecutor) {
      await this.#inferenceExecutor.start();
      await this.#inferenceExecutor.initialize();
    }

    this.#logger.info('starting worker');
    this.#closed = false;
    this.#loopMonitor = startMonitoring({ name: 'worker', emitSpans: false });
    this.#procPool.start();

    const workerWS = async () => {
      let retries = 0;

      while (!this.#closed) {
        this.#connecting = true;
        const url = new URL(this.#opts.wsURL);
        url.protocol = url.protocol.replace('http', 'ws');
        let jwt: string;
        if (this.#tokenMode) {
          // the worker token is the bearer, as is
          jwt = this.#opts.token!;
        } else {
          const token = new AccessToken(this.#opts.apiKey, this.#opts.apiSecret);
          token.addGrant({ agent: true });
          jwt = await token.toJwt();
        }
        const wsUrl = new URL(url + 'agent');
        if (this.#opts.workerToken) {
          wsUrl.searchParams.append('worker_token', this.#opts.workerToken);
        }
        this.#session = new WebSocket(wsUrl, {
          headers: { authorization: 'Bearer ' + jwt },
        });

        try {
          await new ThrowsPromise<unknown, Error>((resolve, reject) => {
            this.#session!.on('open', resolve);
            this.#session!.on('error', (error) => reject(error));
            this.#session!.on('close', (code) => reject(new Error(`WebSocket returned ${code}`)));
          });

          this.#logger.debug('connected to LiveKit server');
          await this.#runWS(this.#session);
        } catch (e: unknown) {
          if (this.#closed) return;
          if (this.#fatalError) throw this.#fatalError;
          if (!this.#connecting) retries = 0;
          if (retries >= this.#opts.maxRetry) {
            throw new WorkerError(
              `failed to connect to LiveKit server (${this.#opts.wsURL}) after ${retries} attempts: ${e}`,
            );
          }

          retries++;
          const delay = Math.min(retries * 2, 10);

          this.#logger.warn(
            {
              error: e,
              retryCount: retries,
              maxRetries: this.#opts.maxRetry,
              retryDelayMs: delay * 1000,
            },
            'failed to connect to LiveKit; retrying',
          );

          await new ThrowsPromise<void, never>((resolve) => setTimeout(resolve, delay * 1000));
        }
      }
    };

    const tasks = [workerWS()];
    if (this.#httpServer) {
      tasks.push(this.#httpServer.run());
    }
    try {
      await ThrowsPromise.all(tasks);
      this.#close.resolve();
    } catch (e) {
      if (!this.#close.done) {
        this.#close.reject(e instanceof Error ? e : new Error(String(e)));
      }
      throw e;
    }
  }

  get id(): string {
    return this.#id;
  }

  get activeJobs(): RunningJobInfo[] {
    return this.#procPool.processes
      .filter((proc) => proc.runningJob)
      .map((proc) => proc.runningJob!);
  }

  /**
   * Replaces the worker token (token mode), given by `lk agent dev` over its dev channel: the
   * next connection registers with it.
   *
   * @internal
   */
  _updateWorkerToken(token: string) {
    if (!this.#tokenMode) {
      this.#logger.warn('ignoring a worker token: the worker runs with an API key and secret');
      return;
    }
    if (!token) {
      this.#logger.warn('ignoring an empty worker token');
      return;
    }
    this.#opts.token = token;
    // jobs use it only as the token mode marker
    process.env.LIVEKIT_TOKEN = token;
  }

  #updateJobStatus(proc: JobExecutor, joinTiming?: JobJoinTiming) {
    const info = proc.runningJob;
    if (!info) return;

    let status = ProtoJobStatus.JS_RUNNING;
    if (proc.status === JobStatus.FAILED) {
      status = ProtoJobStatus.JS_FAILED;
    } else if (proc.status === JobStatus.SUCCESS) {
      status = ProtoJobStatus.JS_SUCCESS;
    }

    this.event.emit(
      'worker_msg',
      new WorkerMessage({
        message: {
          case: 'updateJob',
          value: new UpdateJobStatus({ jobId: info.job.id, status, error: '', joinTiming }),
        },
      }),
    );
  }

  // a reconnected worker reports the jobs it still runs, as they were assigned,
  // so the server tracks them again
  #reportActiveJobs() {
    const jobs = this.activeJobs.map(({ job, acceptArguments }) => {
      const j = job.clone();
      j.state = j.state ?? new JobState();
      j.state.participantIdentity = acceptArguments.identity;
      return j;
    });
    if (jobs.length === 0) return;

    const jobIds = jobs.map((j) => j.id);
    this.event.emit(
      'worker_msg',
      new WorkerMessage({
        message: {
          case: 'migrateJob',
          value: new MigrateJobRequest({ jobIds, jobs }),
        },
      }),
    );
    this.#logger.child({ jobIds }).debug('reported active jobs after registration');
  }

  /** @throws {@link WorkerError} if worker did not drain in time */
  async drain(timeout?: number): Promise<Throws<void, WorkerError | Error>> {
    if (this.#draining) {
      return;
    }

    this.#logger.debug('draining worker');
    this.#draining = true;

    this.event.emit(
      'worker_msg',
      new WorkerMessage({
        message: {
          case: 'updateWorker',
          value: {
            status: WorkerStatus.WS_FULL,
          },
        },
      }),
    );

    const joinJobs = async (): Promise<Throws<void, Error>> => {
      // Let in-flight job requests finish launching their jobs: they accepted before draining.
      await ThrowsPromise.allSettled(this.#tasks);
      // Then wait for the launched jobs to complete, including jobs that launched meanwhile.
      // Track joined executors: an on-demand executor stays listed after its job ends.
      const joined = new Set<JobExecutor>();
      for (;;) {
        const running = this.#procPool.processes.filter(
          (proc) => proc.runningJob && !joined.has(proc),
        );
        if (running.length === 0) return;
        running.forEach((proc) => joined.add(proc));
        await ThrowsPromise.all(running.map((proc) => proc.join()));
      }
    };

    const promises: Promise<Throws<void, Error>>[] = [joinJobs()];

    const timeoutMs = timeout ?? this.#opts.drainTimeout;

    if (timeoutMs) {
      promises.push(
        rejectOnAbort(AbortSignal.timeout(timeoutMs)).catch(() => {
          throw new WorkerError('timed out draining');
        }),
      );
    }
    await ThrowsPromise.race(promises);
  }

  async simulateJob(roomName: string, participantIdentity?: string) {
    if (this.#tokenMode) throw new WorkerError('simulateJob needs an API key and secret');
    const client = new RoomServiceClient(this.#opts.wsURL, this.#opts.apiKey, this.#opts.apiSecret);
    const room = await client.createRoom({ name: roomName });
    let participant: ParticipantInfo | undefined = undefined;
    if (participantIdentity) {
      try {
        // TODO(AJS-269): resolve compatibility issue with node-sdk to remove the forced type casting
        participant = (await client.getParticipant(
          roomName,
          participantIdentity,
        )) as unknown as ParticipantInfo;
      } catch (e) {
        this.#logger.fatal(
          { participantIdentity, roomName },
          'participant was not found in the room',
        );
        throw e;
      }
    }

    this.event.emit(
      'worker_msg',
      new WorkerMessage({
        message: {
          case: 'simulateJob',
          value: {
            type: JobType.JT_PUBLISHER,
            room,
            participant,
          },
        },
      }),
    );
  }

  /** Sends a message on the registered connection, or queues it until a connection registers. */
  #sendMsg(msg: WorkerMessage) {
    if (this.#registeredWS?.readyState === WebSocket.OPEN) {
      this.#registeredWS.send(msg.toBinary());
      return;
    }
    // the next connection sends its own load
    const kind = msg.message.case;
    if (kind === 'updateWorker' || kind === 'ping') return;
    if (this.#msgQueue.length >= MAX_QUEUED_MESSAGES) {
      this.#logger.child({ kind }).warn('worker message queue full, dropping message');
      return;
    }
    this.#msgQueue.push(msg);
  }

  async #runWS(ws: WebSocket) {
    let closingWS = false;
    let heartbeat: NodeJS.Timeout | undefined;
    let pendingPing: { timestamp: bigint; timeout: NodeJS.Timeout } | undefined;

    const sendPing = () => {
      if (pendingPing || ws.readyState !== WebSocket.OPEN) return;
      const timestamp = BigInt(Date.now());
      const timeout = setTimeout(() => {
        this.#logger.warn('worker ping timed out waiting for LiveKit pong');
        ws.terminate();
      }, WORKER_PONG_TIMEOUT);
      pendingPing = { timestamp, timeout };
      ws.send(new WorkerMessage({ message: { case: 'ping', value: { timestamp } } }).toBinary());
    };

    const registerTimeout = setTimeout(() => {
      this.#logger.warn('worker registration timed out');
      ws.terminate();
    }, WORKER_REGISTRATION_TIMEOUT);

    const close = new ThrowsPromise<void, APIStatusError | WorkerError>((resolve, reject) => {
      ws.addEventListener('close', (event) => {
        closingWS = true;
        if (this.#registeredWS === ws) this.#registeredWS = undefined;
        if (this.#fatalError) {
          reject(this.#fatalError);
          return;
        }
        if (!this.#closed) {
          reject(
            new APIStatusError({
              message: 'worker connection closed unexpectedly',
              options: {
                statusCode: event.code || -1,
                body: {
                  code: event.code,
                  reason: event.reason,
                  wasClean: event.wasClean,
                },
              },
            }),
          );
          return;
        }
        resolve();
      });
    });

    ws.addEventListener('error', (event) => {
      this.#logger.error(
        { error: event.error, 'lk.pii.message': event.message },
        'worker WebSocket reported a transport error',
      );
    });

    ws.addEventListener('message', (event) => {
      let data: Uint8Array;
      if (event.data instanceof Uint8Array) {
        data = event.data;
      } else if (event.data instanceof ArrayBuffer) {
        data = new Uint8Array(event.data);
      } else if (Array.isArray(event.data)) {
        data = Buffer.concat(event.data);
      } else {
        let wsData = String(event.data);
        if (wsData.length > 128) {
          wsData = `${wsData.slice(0, 128)}...(+${wsData.length - 128} more)`;
        }
        const type = typeof event.data;
        this.#logger.warn(
          { type, 'lk.pii.ws_data': wsData },
          'received unexpected worker message type',
        );
        return;
      }

      const msg = new ServerMessage();
      msg.fromBinary(data);

      // register is the only valid first message, and it is only valid as the
      // first message
      if (this.#connecting && msg.message.case !== 'register') {
        throw new WorkerError('expected register response as first message');
      }

      switch (msg.message.case) {
        case 'register': {
          clearTimeout(registerTimeout);
          const agentProtocol = msg.message.value.serverInfo?.agentProtocol ?? 0;
          if (this.#tokenMode && agentProtocol < TOKEN_MODE_AGENT_PROTOCOL) {
            // checked before the connection is used: such a server must never get CreateJobToken
            this.#fatalError = new WorkerError(
              `the LiveKit server does not support token mode (LIVEKIT_TOKEN): it reports agent ` +
                `protocol ${agentProtocol}, and token mode needs ${TOKEN_MODE_AGENT_PROTOCOL}. ` +
                'Upgrade the server, or run the agent with LIVEKIT_API_KEY and LIVEKIT_API_SECRET',
            );
            this.#logger.error(
              {
                expectedProtocol: TOKEN_MODE_AGENT_PROTOCOL,
                actualProtocol: agentProtocol,
                hint: 'upgrade LiveKit Server or authenticate with an API key and secret',
              },
              'token-mode worker could not register with the server',
            );
            ws.close();
            return;
          }
          this.#id = msg.message.value.workerId;
          this.#logger
            .child({
              id: this.id,
              agentName: this.#opts.agentName,
              agentNameIsEnv: this.#opts.agentNameIsEnv,
              deployment: this.#deployment,
              server_info: msg.message.value.serverInfo,
            })
            .info('registered worker');
          this.event.emit(
            'worker_registered',
            msg.message.value.workerId,
            msg.message.value.serverInfo,
          );
          this.#connecting = false;
          this.#registeredWS = ws;
          // the server learns the running jobs before their queued updates
          this.#reportActiveJobs();
          for (const queued of this.#msgQueue.splice(0)) ws.send(queued.toBinary());
          if (!heartbeat) {
            sendPing();
            heartbeat = setInterval(sendPing, WORKER_PING_INTERVAL);
          }
          break;
        }
        case 'availability': {
          if (!msg.message.value.job) return;
          // receipt is now, not when the handler gets to run: that delay is dispatch latency
          this.#trackTask(this.#availability(msg.message.value, Date.now(), monotonicUs()));
          break;
        }
        case 'assignment': {
          if (!msg.message.value.job) return;
          const job = msg.message.value.job;
          const pending = this.#pending[job.id];
          if (pending && !pending.done) {
            pending.resolve(msg.message.value);
          } else {
            this.#logger.warn({ jobId: job.id }, 'discarding assignment for an unknown job');
          }
          break;
        }
        case 'createJobToken': {
          if (!this.#jobTokens.handleResponse(msg.message.value)) {
            this.#logger
              .child({ requestId: msg.message.value.requestId })
              .warn('received job token for unknown request');
          }
          break;
        }
        case 'pong': {
          if (pendingPing?.timestamp === msg.message.value.lastTimestamp) {
            clearTimeout(pendingPing.timeout);
            pendingPing = undefined;
          }
          break;
        }
        case 'termination': {
          this.#termination(msg.message.value);
          break;
        }
      }
    });

    // register goes first, ahead of the queue
    ws.send(
      new WorkerMessage({
        message: {
          case: 'register',
          value: {
            type: this.#opts.serverType,
            agentName: this.#opts.agentName,
            deployment: this.#deployment,
            allowedPermissions: new ParticipantPermission({
              canPublish: this.#opts.permissions.canPublish,
              canSubscribe: this.#opts.permissions.canSubscribe,
              canPublishData: this.#opts.permissions.canPublishData,
              canUpdateMetadata: this.#opts.permissions.canUpdateMetadata,
              canReceiveSensitiveData: this.#opts.permissions.canReceiveSensitiveData,
              hidden: this.#opts.permissions.hidden,
              agent: true,
            }),
            version,
          },
        },
      }).toBinary(),
    );

    let currentStatus = WorkerStatus.WS_AVAILABLE;
    const loadMonitor = setInterval(() => {
      if (closingWS) clearInterval(loadMonitor);

      // keep reporting while draining, so the server does not take a silent
      // worker for a dead one
      if (this.#draining) {
        currentStatus = WorkerStatus.WS_FULL;
        this.event.emit(
          'worker_msg',
          new WorkerMessage({
            message: {
              case: 'updateWorker',
              value: {
                load: 1,
                status: WorkerStatus.WS_FULL,
              },
            },
          }),
        );
        return;
      }

      const oldStatus = currentStatus;
      this.#opts
        .loadFunc(this)
        .then((currentLoad: number) => {
          const isFull = currentLoad >= this.#opts.loadThreshold;
          const currentlyAvailable = !isFull;
          currentStatus = currentlyAvailable ? WorkerStatus.WS_AVAILABLE : WorkerStatus.WS_FULL;

          if (oldStatus != currentStatus) {
            const extra = { load: currentLoad, loadThreshold: this.#opts.loadThreshold };
            if (isFull) {
              this.#logger.child(extra).info('worker is at full capacity, marking as unavailable');
            } else {
              this.#logger.child(extra).info('worker is below capacity, marking as available');
            }
          }

          this.event.emit(
            'worker_msg',
            new WorkerMessage({
              message: {
                case: 'updateWorker',
                value: {
                  load: currentLoad,
                  status: currentStatus,
                },
              },
            }),
          );
        })
        .catch((e) => {
          this.#logger.warn({ error: e }, 'failed to measure CPU load');
        });
    }, UPDATE_STATUS_INTERVAL);

    try {
      await close;
    } finally {
      clearTimeout(registerTimeout);
      clearTimeout(pendingPing?.timeout);
      clearInterval(heartbeat);
      // stop the sampler only after the last status tick, as a tick starts it again
      clearInterval(loadMonitor);
      DefaultLoadCalc.stop();
      ws.removeAllListeners();
    }
  }

  async #availability(
    msg: AvailabilityRequest,
    receivedAt: number = Date.now(),
    receivedMonoUs: number = monotonicUs(),
  ) {
    let answered = false;

    const onReject = async () => {
      if (answered) return;
      answered = true;
      this.event.emit(
        'worker_msg',
        new WorkerMessage({
          message: {
            case: 'availability',
            value: {
              jobId: msg.job!.id,
              available: false,
            },
          },
        }),
      );
    };

    const onAccept = async (args: JobAcceptArguments) => {
      if (answered) return;
      answered = true;
      const acceptedAt = Date.now();
      const acceptedMonoUs = monotonicUs();
      const pending = new Future<JobAssignment, never>();
      this.#pending[req.id] = pending;

      this.event.emit(
        'worker_msg',
        new WorkerMessage({
          message: {
            case: 'availability',
            value: {
              jobId: msg.job!.id,
              available: true,
              participantIdentity: args.identity,
              participantName: args.name,
              participantMetadata: args.metadata,
              // Stamp the agent name on the participant (matches the Python SDK).
              // Consumers like `lk agent simulate` find the agent participant by
              // this attribute; without it they never detect the agent joining.
              participantAttributes: {
                ...args.attributes,
                [ATTRIBUTE_AGENT_NAME]: this.#opts.agentName,
              },
            },
          },
        }),
      );

      let timer: NodeJS.Timeout | undefined;
      let asgn: JobAssignment;
      let assignmentStillPending = false;
      try {
        const timeout = new ThrowsPromise<never, Error>((_, reject) => {
          timer = setTimeout(() => reject(new Error('assignment timed out')), ASSIGNMENT_TIMEOUT);
        });
        asgn = await Promise.race([pending.await, timeout]);
      } catch {
        this.#logger.warn(
          { jobId: req.id, timeoutMs: ASSIGNMENT_TIMEOUT },
          'job assignment timed out; skipping the job',
        );
        return;
      } finally {
        if (timer) clearTimeout(timer);
        assignmentStillPending = this.#pending[req.id] === pending;
        if (assignmentStillPending) delete this.#pending[req.id];
      }

      if (!assignmentStillPending) {
        // A termination can remove an assignment after it resolves but before launch.
        return;
      }

      const info: RunningJobInfo = {
        acceptArguments: args,
        job: msg.job!,
        url: asgn.url || this.#opts.wsURL,
        token: asgn.token,
        workerId: this.id,
        apiKey: this.#opts.apiKey,
        apiSecret: this.#opts.apiSecret,
        receivedAt,
        acceptedAt,
        assignedAt: Date.now(),
        receivedMonoUs,
        acceptedMonoUs,
        assignedMonoUs: monotonicUs(),
      };
      try {
        await this.#launchJob(info);
      } catch (e) {
        this.event.emit(
          'worker_msg',
          new WorkerMessage({
            message: {
              case: 'updateJob',
              value: new UpdateJobStatus({ jobId: req.id, status: ProtoJobStatus.JS_FAILED }),
            },
          }),
        );
        this.#logger.child({ requestId: req.id }).error({ error: e }, 'error launching job');
      }
    };

    // JobRequest.accept() does not await the launch. The request task waits for it instead, as
    // Python's does, so close() and drain() cover a launch that a slow requestFunc accepts late.
    let acceptTask: Promise<void> | undefined;
    const req = new JobRequest(msg.job!, onReject, (args) => {
      acceptTask = this.#trackTask(onAccept(args));
      return acceptTask;
    });
    this.#logger
      .child({
        jobId: msg.job?.id,
        room_id: msg.job?.room?.sid,
        resuming: msg.resuming,
        agentName: this.#opts.agentName,
      })
      .info('received job request');

    if (this.#draining || this.#closed) {
      this.#logger
        .child({
          jobId: msg.job?.id,
          room_id: msg.job?.room?.sid,
          resuming: msg.resuming,
          agentName: this.#opts.agentName,
        })
        .info('worker is draining or closing and no longer available, rejecting job');
      await req.reject();
      return;
    }

    const jobRequestTask = async () => {
      try {
        await this.#opts.requestFunc(req);
      } catch (e) {
        this.#logger
          .child({ job: msg.job, resuming: msg.resuming, agentName: this.#opts.agentName })
          .info('jobRequestFunc failed');
        await onReject();
      }
      // #trackTask observes a rejection; this only waits for the launch.
      await acceptTask?.catch(() => undefined);

      if (!answered) {
        this.#logger
          .child({ job: msg.job, resuming: msg.resuming, agentName: this.#opts.agentName })
          .info('no answer was given inside the jobRequestFunc, automatically rejecting the job');
        await onReject();
      }
    };

    this.#trackTask(jobRequestTask());
  }

  async #launchJob(info: RunningJobInfo): Promise<Throws<void, Error>> {
    const handle = this.#procPool.launchJob(info);
    this.#jobLaunchHandles.set(info.job.id, handle);
    try {
      await handle.waitForLaunch();
    } finally {
      if (this.#jobLaunchHandles.get(info.job.id) === handle) {
        this.#jobLaunchHandles.delete(info.job.id);
      }
    }
  }

  #termination(msg: JobTermination) {
    const pending = this.#pending[msg.jobId];
    if (pending?.done) {
      delete this.#pending[msg.jobId];
      return;
    }

    const handle = this.#jobLaunchHandles.get(msg.jobId);
    if (handle?.cancel()) return;

    const proc = this.#procPool.getByJobId(msg.jobId);
    if (proc === null) return;

    this.#trackTask(
      proc.close().catch((e) => this.#logger.error({ error: e }, 'error terminating job')),
    );
  }

  #trackTask(task: Promise<void>): Promise<void> {
    this.#tasks.push(task);
    const remove = () => {
      const index = this.#tasks.indexOf(task);
      if (index !== -1) this.#tasks.splice(index, 1);
    };
    void task.then(remove, (error) => {
      remove();
      // No caller reports these rejections: log them here.
      this.#logger.error({ error }, 'worker task failed');
    });
    return task;
  }

  async close() {
    if (this.#closed) {
      await this.#close.await.catch(() => undefined);
      return;
    }

    this.#logger.debug('shutting down worker');

    this.#closed = true;
    if (this.#loopMonitor) stopMonitoring(this.#loopMonitor);
    this.#loopMonitor = undefined;

    // Let in-flight job requests finish launching their jobs before closing the pool: they
    // accepted before shutdown. The pool then shuts those jobs down.
    await ThrowsPromise.allSettled(this.#tasks);
    await this.#inferenceExecutor?.close();
    await this.#procPool.close();
    await this.#httpServer?.close();

    this.#session?.close();
    await this.#close.await.catch(() => undefined);
  }
}

/**
 * @deprecated Use {@link AgentServer} instead. This alias is provided for backward compatibility.
 */
export const Worker = AgentServer;

/**
 * @deprecated Use {@link ServerOptions} instead. This alias is provided for backward compatibility.
 */
export const WorkerOptions = ServerOptions;
