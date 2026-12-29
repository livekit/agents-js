// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  AvailabilityRequest,
  type CreateJobTokenRequest,
  CreateJobTokenResponse,
  Job,
  JobAssignment,
  JobJoinTiming,
  JobState,
  JobTermination,
  type MigrateJobRequest,
  JobStatus as ProtoJobStatus,
  RegisterWorkerResponse,
  SensitivityClass,
  ServerInfo,
  ServerMessage,
  type UpdateJobStatus,
  WorkerMessage,
  WorkerPong,
  WorkerStatus,
} from '@livekit/protocol';
import { once } from 'node:events';
import type { AddressInfo, Socket } from 'node:net';
import { setTimeout as delay, setImmediate } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { type JobExecutor, JobStatus } from './ipc/job_executor.js';
import { JobProcExecutor } from './ipc/job_proc_executor.js';
import { ProcPool } from './ipc/proc_pool.js';
import { getWorkerToken } from './job_token.js';
import { Future, rejectOnAbort } from './utils.js';
import {
  AgentServer,
  MissingCredentialsError,
  ServerOptions,
  WorkerPermissions,
} from './worker.js';

vi.mock('./inference/_warmup.js', () => ({
  _getLocalInferenceModule: () => undefined,
}));

describe('AgentServer connection failures', () => {
  it('run rejects when connection retries are exhausted', async () => {
    const server = new AgentServer(
      new ServerOptions({
        agent: 'test-agent.js',
        wsURL: 'ws://127.0.0.1:1',
        apiKey: 'devkey',
        apiSecret: 'devsecret',
        maxRetry: 0,
        numIdleProcesses: 0,
        simulation: true,
      }),
    );

    try {
      await expect(server.run()).rejects.toThrow(/failed to connect/);
    } finally {
      await server.close();
      await server.close();
    }
  });

  it('times out waiting for the registration response', async () => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(wss, 'listening');
    const register = new Future();
    wss.on('connection', (ws) => ws.once('message', () => register.resolve()));

    const server = new AgentServer(
      new ServerOptions({
        agent: 'test-agent.js',
        wsURL: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`,
        apiKey: 'devkey',
        apiSecret: 'devsecret',
        maxRetry: 0,
        numIdleProcesses: 0,
        simulation: true,
      }),
    );
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const failed = expect(server.run()).rejects.toThrow(/failed to connect/);
    try {
      await register.await;
      await vi.advanceTimersByTimeAsync(10000);
      await failed;
    } finally {
      await server.close();
      wss.close();
      vi.useRealTimers();
    }
  });
});

describe('AgentServer registration', () => {
  it('sends the sensitive data permission', async () => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(wss, 'listening');
    const registered = new Future<WorkerMessage>();
    wss.on('connection', (ws) => {
      ws.on('message', (data: Buffer) => {
        const msg = WorkerMessage.fromBinary(new Uint8Array(data));
        if (msg.message.case === 'register') {
          const res = new RegisterWorkerResponse({ workerId: 'AW_test' });
          ws.send(new ServerMessage({ message: { case: 'register', value: res } }).toBinary());
          registered.resolve(msg);
        }
      });
    });

    const permissions = new WorkerPermissions();
    permissions.canReceiveSensitiveData = [SensitivityClass.SC_CALL_INPUT];
    const server = new AgentServer(
      new ServerOptions({
        agent: 'test-agent.js',
        wsURL: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`,
        apiKey: 'devkey',
        apiSecret: 'devsecret',
        numIdleProcesses: 0,
        simulation: true,
        permissions,
      }),
    );
    const run = server.run().catch(() => undefined);
    try {
      const msg = await registered.await;
      expect(msg.message.case).toBe('register');
      if (msg.message.case !== 'register') return;
      expect(msg.message.value.allowedPermissions?.canReceiveSensitiveData).toEqual([
        SensitivityClass.SC_CALL_INPUT,
      ]);
    } finally {
      await server.close();
      await run;
      wss.close();
    }
  });
});

describe('AgentServer drain', () => {
  it.each([0, 3_600_000])(
    'waits for active jobs when the pool has an unstarted process (timeout %i)',
    async (drainTimeout) => {
      const jobFinished = new Future();
      const activeProc: JobExecutor = {
        started: true,
        userArguments: {},
        runningJob: {
          job: new Job({ id: 'active-job' }),
          acceptArguments: { name: 'test', identity: 'test', metadata: '' },
          url: 'ws://localhost',
          token: 'test-token',
          workerId: 'test-worker',
        },
        status: JobStatus.RUNNING,
        start: vi.fn(async () => {}),
        initialize: vi.fn(async () => {}),
        launchJob: vi.fn(async () => {}),
        join: vi.fn(() => jobFinished.await),
        close: vi.fn(async () => {}),
      };
      const unstartedProc = new JobProcExecutor({
        agent: 'test-agent.js',
        initializeTimeout: 1000,
        closeTimeout: 1000,
        memoryWarnMB: 0,
        memoryLimitMB: 0,
        pingInterval: 2500,
        pingTimeout: 60_000,
        highPingThreshold: 500,
      });
      const processes = vi
        .spyOn(ProcPool.prototype, 'processes', 'get')
        .mockReturnValue([activeProc, unstartedProc]);
      const server = new AgentServer(
        new ServerOptions({
          agent: 'test-agent.js',
          wsURL: 'ws://localhost',
          apiKey: 'devkey',
          apiSecret: 'devsecret',
          numIdleProcesses: 0,
          drainTimeout,
          simulation: true,
        }),
      );

      const drain = server.drain();
      try {
        await expect(
          Promise.race([drain.then(() => 'drained'), setImmediate('pending')]),
        ).resolves.toBe('pending');
        expect(activeProc.join).toHaveBeenCalledOnce();
        expect(activeProc.close).not.toHaveBeenCalled();

        jobFinished.resolve();
        await expect(drain).resolves.toBeUndefined();
      } finally {
        jobFinished.resolve();
        await drain.catch(() => undefined);
        processes.mockRestore();
      }
    },
  );

  it('keeps reporting status while draining', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const wss = new WebSocketServer({ port: 0 });
    await once(wss, 'listening');
    const registered = new Future();
    let fullUpdates = 0;
    let onFullUpdate = () => {};
    wss.on('connection', (ws) => {
      ws.on('message', (data: Buffer) => {
        const msg = WorkerMessage.fromBinary(new Uint8Array(data));
        if (msg.message.case === 'register') {
          const res = new RegisterWorkerResponse({ workerId: 'AW_test' });
          ws.send(new ServerMessage({ message: { case: 'register', value: res } }).toBinary());
          registered.resolve();
        } else if (
          msg.message.case === 'updateWorker' &&
          msg.message.value.status === WorkerStatus.WS_FULL
        ) {
          fullUpdates++;
          onFullUpdate();
        }
      });
    });

    const jobFinished = new Future();
    const activeProc: JobExecutor = {
      started: true,
      userArguments: {},
      runningJob: {
        job: new Job({ id: 'AJ_running' }),
        acceptArguments: { name: 'test', identity: 'test', metadata: '' },
        url: 'ws://localhost',
        token: 'test-token',
        workerId: 'AW_test',
      },
      status: JobStatus.RUNNING,
      start: vi.fn(async () => {}),
      initialize: vi.fn(async () => {}),
      launchJob: vi.fn(async () => {}),
      join: vi.fn(() => jobFinished.await),
      close: vi.fn(async () => {}),
    };
    const processes = vi
      .spyOn(ProcPool.prototype, 'processes', 'get')
      .mockReturnValue([activeProc]);
    const server = new AgentServer(
      new ServerOptions({
        agent: 'test-agent.js',
        wsURL: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`,
        apiKey: 'devkey',
        apiSecret: 'devsecret',
        numIdleProcesses: 0,
        simulation: true,
      }),
    );

    // the worker sends status only once it has the register response
    const workerRegistered = once(server.event, 'worker_registered');
    const run = server.run().catch(() => undefined);
    let drain: Promise<void> | undefined;
    try {
      await registered.await;
      await workerRegistered;
      drain = server.drain().catch(() => undefined);
      const ticks = 3;
      const reported = new Promise<void>((resolve) => {
        onFullUpdate = () => fullUpdates > ticks && resolve();
      });
      await vi.advanceTimersByTimeAsync(ticks * 1500);
      await reported;
      expect(fullUpdates).toBeGreaterThan(ticks);
    } finally {
      jobFinished.resolve();
      await drain;
      await server.close();
      await run;
      processes.mockRestore();
      wss.close();
      vi.useRealTimers();
    }
  });
});

describe('AgentServer reconnect', () => {
  it('reconnects when an open socket stops answering pings', async () => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(wss, 'listening');
    const firstSocket = new Future<WebSocket>();
    const firstPing = new Future();
    const unansweredPing = new Future();
    const recoveredPing = new Future();
    const load = new Future<number>();
    let connections = 0;
    wss.on('connection', (ws) => {
      const workerId = `AW_${++connections}`;
      if (connections === 1) firstSocket.resolve(ws);
      let pings = 0;
      ws.on('message', (data: Buffer) => {
        const msg = WorkerMessage.fromBinary(data);
        if (msg.message.case === 'register') {
          const res = new RegisterWorkerResponse({ workerId });
          ws.send(new ServerMessage({ message: { case: 'register', value: res } }).toBinary());
        } else if (msg.message.case === 'ping') {
          if (++pings > 1 && workerId === 'AW_1') {
            unansweredPing.resolve();
            return;
          }
          const res = new WorkerPong({ lastTimestamp: msg.message.value.timestamp });
          ws.send(new ServerMessage({ message: { case: 'pong', value: res } }).toBinary(), () => {
            if (workerId === 'AW_1') firstPing.resolve();
            else recoveredPing.resolve();
          });
        }
      });
    });

    const server = new AgentServer(
      new ServerOptions({
        agent: 'test-agent.js',
        wsURL: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`,
        apiKey: 'devkey',
        apiSecret: 'devsecret',
        loadFunc: () => load.await,
        numIdleProcesses: 0,
        simulation: true,
      }),
    );
    vi.useFakeTimers({
      toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
    });
    const run = server.run().catch(() => undefined);
    const timeout = rejectOnAbort(AbortSignal.timeout(3000));
    try {
      const ws = await Promise.race([firstSocket.await, timeout]);
      await Promise.race([firstPing.await, timeout]);
      await setImmediate();
      await vi.advanceTimersByTimeAsync(1000);
      await Promise.race([unansweredPing.await, timeout]);

      const disconnected = once(ws, 'close');
      await vi.advanceTimersByTimeAsync(1999);
      expect(ws.readyState).toBe(WebSocket.OPEN);
      const reconnected = once(server.event, 'worker_registered');
      await vi.advanceTimersByTimeAsync(1);
      await Promise.race([disconnected, timeout]);
      await vi.advanceTimersByTimeAsync(2000);
      await Promise.race([recoveredPing.await, timeout]);
      const [workerId] = await reconnected;
      expect(workerId).toBe('AW_2');
    } finally {
      const closing = server.close();
      await vi.advanceTimersByTimeAsync(10000);
      await closing;
      await run;
      load.resolve(0);
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      vi.useRealTimers();
    }
  });

  it('reports the jobs it runs, as assigned, after it registers', async () => {
    const wss = new WebSocketServer({ port: 0 });
    await once(wss, 'listening');
    const migrated = new Future<MigrateJobRequest>();
    wss.on('connection', (ws) => {
      ws.on('message', (data: Buffer) => {
        const msg = WorkerMessage.fromBinary(new Uint8Array(data));
        if (msg.message.case === 'register') {
          const res = new RegisterWorkerResponse({ workerId: 'AW_test' });
          ws.send(new ServerMessage({ message: { case: 'register', value: res } }).toBinary());
        } else if (msg.message.case === 'migrateJob') {
          migrated.resolve(msg.message.value);
        }
      });
    });

    // the job as the availability request carried it: the identity is the one
    // the worker accepted it with
    const job = new Job({ id: 'AJ_running', state: new JobState({ workerId: 'AW_test' }) });
    const activeProc: JobExecutor = {
      started: true,
      userArguments: {},
      runningJob: {
        job,
        acceptArguments: { name: 'test', identity: 'agent-identity', metadata: '' },
        url: 'ws://localhost',
        token: 'test-token',
        workerId: 'AW_test',
      },
      status: JobStatus.RUNNING,
      start: vi.fn(async () => {}),
      initialize: vi.fn(async () => {}),
      launchJob: vi.fn(async () => {}),
      join: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    };
    const processes = vi
      .spyOn(ProcPool.prototype, 'processes', 'get')
      .mockReturnValue([activeProc]);
    const server = new AgentServer(
      new ServerOptions({
        agent: 'test-agent.js',
        wsURL: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`,
        apiKey: 'devkey',
        apiSecret: 'devsecret',
        numIdleProcesses: 0,
        simulation: true,
      }),
    );

    const run = server.run().catch(() => undefined);
    try {
      const req = await migrated.await;
      expect(req.jobIds).toEqual(['AJ_running']);
      expect(req.jobs).toHaveLength(1);
      expect(req.jobs[0]!.id).toBe('AJ_running');
      expect(req.jobs[0]!.state?.workerId).toBe('AW_test');
      expect(req.jobs[0]!.state?.participantIdentity).toBe('agent-identity');
      expect(job.state?.participantIdentity, 'the running job is not changed').toBe('');
    } finally {
      await server.close();
      await run;
      processes.mockRestore();
      wss.close();
    }
  });
});

describe('AgentServer job status', () => {
  const runningProc = (): JobExecutor => ({
    started: true,
    userArguments: {},
    runningJob: {
      job: new Job({ id: 'AJ_running' }),
      acceptArguments: { name: 'test', identity: 'agent-identity', metadata: '' },
      url: 'ws://localhost',
      token: 'test-token',
      workerId: 'AW_test',
    },
    status: JobStatus.RUNNING,
    start: vi.fn(async () => {}),
    initialize: vi.fn(async () => {}),
    launchJob: vi.fn(async () => {}),
    join: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  });

  const newServer = (wss: WebSocketServer) =>
    new AgentServer(
      new ServerOptions({
        agent: 'test-agent.js',
        wsURL: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`,
        apiKey: 'devkey',
        apiSecret: 'devsecret',
        numIdleProcesses: 0,
        simulation: true,
      }),
    );

  it.each([
    [JobStatus.FAILED, ProtoJobStatus.JS_FAILED],
    [JobStatus.SUCCESS, ProtoJobStatus.JS_SUCCESS],
  ])('reports a job launched, connected, and ended as %s', async (finalStatus, protoStatus) => {
    const wss = new WebSocketServer({ port: 0 });
    await once(wss, 'listening');
    const registered = new Future();
    const updates: UpdateJobStatus[] = [];
    const allUpdates = new Future();
    wss.on('connection', (ws) => {
      ws.on('message', (data: Buffer) => {
        const msg = WorkerMessage.fromBinary(new Uint8Array(data));
        if (msg.message.case === 'register') {
          const res = new RegisterWorkerResponse({ workerId: 'AW_test' });
          ws.send(new ServerMessage({ message: { case: 'register', value: res } }).toBinary());
          registered.resolve();
        } else if (msg.message.case === 'updateJob') {
          updates.push(msg.message.value);
          if (updates.length === 3) allUpdates.resolve();
        }
      });
    });

    // the pool calls back on launch, on connect and on the end of the job
    const start = vi.spyOn(ProcPool.prototype, 'start').mockImplementation(() => {});
    const proc = runningProc();
    const server = newServer(wss);

    const run = server.run().catch(() => undefined);
    try {
      await registered.await;
      const pool = start.mock.contexts[0] as ProcPool;
      const timing = new JobJoinTiming({ acceptedUs: 7n, connectedUs: 9n });
      pool.onJobUpdate!(proc);
      pool.onJobUpdate!(proc, timing);
      proc.status = finalStatus;
      pool.onJobUpdate!(proc);
      await allUpdates.await;

      expect(updates.map((u) => u.jobId)).toEqual(['AJ_running', 'AJ_running', 'AJ_running']);
      expect(updates.map((u) => u.status)).toEqual([
        ProtoJobStatus.JS_RUNNING,
        ProtoJobStatus.JS_RUNNING,
        protoStatus,
      ]);
      expect(updates.map((u) => u.joinTiming)).toEqual([undefined, timing, undefined]);
    } finally {
      await server.close();
      await run;
      start.mockRestore();
      wss.close();
    }
  });

  it('holds a job update until the connection registers, and drops load updates', async () => {
    const wss = new WebSocketServer({ port: 0 });
    await once(wss, 'listening');
    const seen: string[] = [];
    const respond = new Future<() => void>();
    const updated = new Future();
    const pinged = new Future();
    wss.on('connection', (ws) => {
      ws.on('message', (data: Buffer) => {
        const msg = WorkerMessage.fromBinary(new Uint8Array(data));
        seen.push(msg.message.case!);
        if (msg.message.case === 'register') {
          const res = new RegisterWorkerResponse({ workerId: 'AW_test' });
          respond.resolve(() => {
            seen.push('registered');
            ws.send(new ServerMessage({ message: { case: 'register', value: res } }).toBinary());
          });
        } else if (msg.message.case === 'updateJob') {
          updated.resolve();
        } else if (msg.message.case === 'ping') {
          pinged.resolve();
        }
      });
    });

    const start = vi.spyOn(ProcPool.prototype, 'start').mockImplementation(() => {});
    const server = newServer(wss);

    const run = server.run().catch(() => undefined);
    try {
      const sendRegistered = await respond.await;
      const pool = start.mock.contexts[0] as ProcPool;
      pool.onJobUpdate!(runningProc());
      server.event.emit(
        'worker_msg',
        new WorkerMessage({ message: { case: 'updateWorker', value: { load: 0.5 } } }),
      );
      // a message sent at once would reach the server in this time
      await delay(50);
      sendRegistered();
      await Promise.all([updated.await, pinged.await]);

      expect(seen).toEqual(['register', 'registered', 'updateJob', 'ping']);
    } finally {
      await server.close();
      await run;
      start.mockRestore();
      wss.close();
    }
  });
});

describe('AgentServer job launch termination', () => {
  const executor = (): JobExecutor => ({
    started: true,
    userArguments: {},
    runningJob: undefined,
    status: JobStatus.RUNNING,
    start: vi.fn(async () => {}),
    initialize: vi.fn(async () => {}),
    launchJob: vi.fn(async () => {}),
    join: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  });

  /** Ends a launch that still waits, so a failed assertion cannot leave server.close() waiting. */
  const releaseWaitingLaunches = async (pool: ProcPool | undefined) => {
    if (!pool || pool.closed) return;
    pool.started = true;
    await pool.close();
  };

  it.each([
    ['before the assignment', true],
    ['after the assignment', false],
    ['with the assignment', false],
    ['after the launch', true],
  ] as const)(
    'handles a termination %s without losing or launching the job',
    async (timing, shouldLaunch) => {
      const wss = new WebSocketServer({ port: 0 });
      await once(wss, 'listening');
      const registered = new Future();
      const availabilityAnswered = new Future();
      let ws: WebSocket | undefined;
      const job = new Job({ id: 'AJ_termination' });
      wss.on('connection', (socket) => {
        ws = socket;
        socket.on('message', (data: Buffer) => {
          const msg = WorkerMessage.fromBinary(new Uint8Array(data));
          if (msg.message.case === 'register') {
            socket.send(
              new ServerMessage({
                message: {
                  case: 'register',
                  value: new RegisterWorkerResponse({ workerId: 'AW_test' }),
                },
              }).toBinary(),
            );
            registered.resolve();
          } else if (msg.message.case === 'availability' && msg.message.value.available) {
            availabilityAnswered.resolve();
          }
        });
      });
      const start = vi.spyOn(ProcPool.prototype, 'start').mockImplementation(() => {});
      const server = new AgentServer(
        new ServerOptions({
          agent: 'test-agent.js',
          wsURL: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`,
          apiKey: 'devkey',
          apiSecret: 'devsecret',
          numIdleProcesses: 1,
          simulation: true,
        }),
      );
      const run = server.run().catch(() => undefined);

      try {
        await registered.await;
        const pool = start.mock.contexts[0] as ProcPool;
        const proc = executor();
        pool.executors.push(proc);
        ws!.send(
          new ServerMessage({
            message: { case: 'availability', value: new AvailabilityRequest({ job }) },
          }).toBinary(),
        );
        await availabilityAnswered.await;

        const assignment = new ServerMessage({
          message: {
            case: 'assignment',
            value: new JobAssignment({ job, token: 'test-token' }),
          },
        }).toBinary();
        const termination = new ServerMessage({
          message: { case: 'termination', value: new JobTermination({ jobId: job.id }) },
        }).toBinary();
        const poolLaunch = vi.spyOn(pool, 'launchJob');
        proc.launchJob = vi.fn(async (info) => {
          (proc as { runningJob?: unknown }).runningJob = info;
        });
        if (timing === 'before the assignment') {
          ws!.send(termination);
          await delay(20);
          ws!.send(assignment);
        } else if (timing === 'after the launch') {
          ws!.send(assignment);
        } else if (timing === 'after the assignment') {
          ws!.send(assignment);
          await delay(20);
          ws!.send(termination);
        } else {
          // One TCP write delivers both frames in the same tick, before the availability task
          // hands the resolved assignment to the pool.
          const tcp = (ws as unknown as { _socket: Socket })._socket;
          tcp.cork();
          ws!.send(assignment);
          ws!.send(termination);
          process.nextTick(() => tcp.uncork());
        }
        await delay(20);
        await pool.warmedProcQueue.put({ proc, unlock: vi.fn() });

        if (shouldLaunch) {
          await vi.waitFor(() => expect(proc.launchJob).toHaveBeenCalledOnce());
        } else {
          await delay(20);
          expect(proc.launchJob).not.toHaveBeenCalled();
          expect(pool.warmedProcQueue.items[0]?.proc).toBe(proc);
        }
        if (timing === 'with the assignment') expect(poolLaunch).not.toHaveBeenCalled();
        if (timing === 'after the launch') {
          expect(proc.close).not.toHaveBeenCalled();
          ws!.send(termination);
          await vi.waitFor(() => expect(proc.close).toHaveBeenCalledOnce());
        }
      } finally {
        await server.close();
        await run;
        start.mockRestore();
        wss.close();
      }
    },
  );

  it('launches a job still waiting for a process before it closes the pool', async () => {
    const wss = new WebSocketServer({ port: 0 });
    await once(wss, 'listening');
    const registered = new Future();
    const job = new Job({ id: 'AJ_shutdown' });
    const lateJob = new Job({ id: 'AJ_late' });
    const answers = new Map<string, boolean>();
    let ws: WebSocket | undefined;
    wss.on('connection', (socket) => {
      ws = socket;
      socket.on('message', (data: Buffer) => {
        const msg = WorkerMessage.fromBinary(new Uint8Array(data));
        if (msg.message.case === 'register') {
          socket.send(
            new ServerMessage({
              message: {
                case: 'register',
                value: new RegisterWorkerResponse({ workerId: 'AW_test' }),
              },
            }).toBinary(),
          );
          registered.resolve();
          socket.send(
            new ServerMessage({
              message: { case: 'availability', value: new AvailabilityRequest({ job }) },
            }).toBinary(),
          );
        } else if (msg.message.case === 'availability') {
          answers.set(msg.message.value.jobId, msg.message.value.available);
          if (msg.message.value.available) {
            socket.send(
              new ServerMessage({
                message: {
                  case: 'assignment',
                  value: new JobAssignment({ job, token: 'test-token' }),
                },
              }).toBinary(),
            );
          }
        }
      });
    });
    const start = vi.spyOn(ProcPool.prototype, 'start').mockImplementation(function (
      this: ProcPool,
    ) {
      this.started = true;
    });
    const server = new AgentServer(
      new ServerOptions({
        agent: 'test-agent.js',
        wsURL: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`,
        apiKey: 'devkey',
        apiSecret: 'devsecret',
        numIdleProcesses: 1,
        simulation: true,
      }),
    );
    const run = server.run().catch(() => undefined);

    let pool: ProcPool | undefined;
    try {
      await registered.await;
      pool = start.mock.contexts[0] as ProcPool;
      const poolLaunch = vi.spyOn(pool, 'launchJob');
      await vi.waitFor(() => expect(poolLaunch).toHaveBeenCalledOnce());

      const closed = server.close();
      await delay(20);
      expect(pool.closed).toBe(false);

      // While close() waits for the accepted job, the worker rejects new jobs.
      ws!.send(
        new ServerMessage({
          message: { case: 'availability', value: new AvailabilityRequest({ job: lateJob }) },
        }).toBinary(),
      );
      await vi.waitFor(() => expect(answers.get(lateJob.id)).toBe(false));

      const proc = executor();
      pool.executors.push(proc);
      await pool.warmedProcQueue.put({ proc, unlock: vi.fn() });
      await closed;

      expect(proc.launchJob).toHaveBeenCalledOnce();
      expect(pool.closed).toBe(true);
      expect(proc.close).toHaveBeenCalled();
    } finally {
      await releaseWaitingLaunches(pool);
      await server.close();
      await run;
      start.mockRestore();
      wss.close();
    }
  });

  it('drains a job still waiting for a process: it launches, and drain waits for it', async () => {
    const wss = new WebSocketServer({ port: 0 });
    await once(wss, 'listening');
    const registered = new Future();
    const job = new Job({ id: 'AJ_drain' });
    wss.on('connection', (socket) => {
      socket.on('message', (data: Buffer) => {
        const msg = WorkerMessage.fromBinary(new Uint8Array(data));
        if (msg.message.case === 'register') {
          socket.send(
            new ServerMessage({
              message: {
                case: 'register',
                value: new RegisterWorkerResponse({ workerId: 'AW_test' }),
              },
            }).toBinary(),
          );
          registered.resolve();
          socket.send(
            new ServerMessage({
              message: { case: 'availability', value: new AvailabilityRequest({ job }) },
            }).toBinary(),
          );
        } else if (msg.message.case === 'availability' && msg.message.value.available) {
          socket.send(
            new ServerMessage({
              message: {
                case: 'assignment',
                value: new JobAssignment({ job, token: 'test-token' }),
              },
            }).toBinary(),
          );
        }
      });
    });
    const start = vi.spyOn(ProcPool.prototype, 'start').mockImplementation(function (
      this: ProcPool,
    ) {
      this.started = true;
    });
    const server = new AgentServer(
      new ServerOptions({
        agent: 'test-agent.js',
        wsURL: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`,
        apiKey: 'devkey',
        apiSecret: 'devsecret',
        numIdleProcesses: 1,
        simulation: true,
      }),
    );
    const run = server.run().catch(() => undefined);
    const jobEnded = new Future();

    let pool: ProcPool | undefined;
    try {
      await registered.await;
      pool = start.mock.contexts[0] as ProcPool;
      const poolLaunch = vi.spyOn(pool, 'launchJob');
      await vi.waitFor(() => expect(poolLaunch).toHaveBeenCalledOnce());
      const idle = executor();
      pool.executors.push(idle);

      let drained = false;
      const drain = server.drain().then(() => {
        drained = true;
      });
      await delay(20);
      expect(drained).toBe(false);

      const proc: JobExecutor = { ...executor(), join: vi.fn(() => jobEnded.await) };
      proc.launchJob = vi.fn(async (info) => {
        (proc as { runningJob?: unknown }).runningJob = info;
      });
      pool.executors.push(proc);
      await pool.warmedProcQueue.put({ proc, unlock: vi.fn() });
      await vi.waitFor(() => expect(proc.launchJob).toHaveBeenCalledOnce());
      await delay(20);
      expect(drained).toBe(false);

      jobEnded.resolve();
      await drain;
      expect(idle.close).not.toHaveBeenCalled();
    } finally {
      await releaseWaitingLaunches(pool);
      jobEnded.resolve();
      await server.close();
      await run;
      start.mockRestore();
      wss.close();
    }
  });

  it.each(['close', 'drain'] as const)(
    'waits in %s for a job that a slow requestFunc accepts after it starts',
    async (stop) => {
      const wss = new WebSocketServer({ port: 0 });
      await once(wss, 'listening');
      const registered = new Future();
      const requestStarted = new Future();
      const acceptGate = new Future();
      const job = new Job({ id: 'AJ_slow_accept' });
      wss.on('connection', (socket) => {
        socket.on('message', (data: Buffer) => {
          const msg = WorkerMessage.fromBinary(new Uint8Array(data));
          if (msg.message.case === 'register') {
            socket.send(
              new ServerMessage({
                message: {
                  case: 'register',
                  value: new RegisterWorkerResponse({ workerId: 'AW_test' }),
                },
              }).toBinary(),
            );
            registered.resolve();
            socket.send(
              new ServerMessage({
                message: { case: 'availability', value: new AvailabilityRequest({ job }) },
              }).toBinary(),
            );
          } else if (msg.message.case === 'availability' && msg.message.value.available) {
            socket.send(
              new ServerMessage({
                message: {
                  case: 'assignment',
                  value: new JobAssignment({ job, token: 'test-token' }),
                },
              }).toBinary(),
            );
          }
        });
      });
      const start = vi.spyOn(ProcPool.prototype, 'start').mockImplementation(function (
        this: ProcPool,
      ) {
        this.started = true;
      });
      const server = new AgentServer(
        new ServerOptions({
          agent: 'test-agent.js',
          wsURL: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`,
          apiKey: 'devkey',
          apiSecret: 'devsecret',
          numIdleProcesses: 1,
          simulation: true,
          requestFunc: async (req) => {
            requestStarted.resolve();
            await acceptGate.await;
            await req.accept();
          },
        }),
      );
      const run = server.run().catch(() => undefined);

      let pool: ProcPool | undefined;
      try {
        await registered.await;
        pool = start.mock.contexts[0] as ProcPool;
        await requestStarted.await;

        let stopped = false;
        const stopping = (stop === 'close' ? server.close() : server.drain()).then(() => {
          stopped = true;
        });
        acceptGate.resolve();
        await delay(20);
        expect(stopped).toBe(false);
        expect(pool.closed).toBe(false);

        const proc = executor();
        pool.executors.push(proc);
        await pool.warmedProcQueue.put({ proc, unlock: vi.fn() });
        await stopping;

        expect(proc.launchJob).toHaveBeenCalledOnce();
        expect(pool.closed).toBe(stop === 'close');
      } finally {
        await releaseWaitingLaunches(pool);
        acceptGate.resolve();
        await server.close();
        await run;
        start.mockRestore();
        wss.close();
      }
    },
  );

  it('routes a termination to the executor that took the job after a failed send', async () => {
    const wss = new WebSocketServer({ port: 0 });
    await once(wss, 'listening');
    const registered = new Future();
    let ws: WebSocket | undefined;
    const job = new Job({ id: 'AJ_retry' });
    wss.on('connection', (socket) => {
      ws = socket;
      socket.on('message', (data: Buffer) => {
        const msg = WorkerMessage.fromBinary(new Uint8Array(data));
        if (msg.message.case === 'register') {
          socket.send(
            new ServerMessage({
              message: {
                case: 'register',
                value: new RegisterWorkerResponse({ workerId: 'AW_test' }),
              },
            }).toBinary(),
          );
          registered.resolve();
          socket.send(
            new ServerMessage({
              message: { case: 'availability', value: new AvailabilityRequest({ job }) },
            }).toBinary(),
          );
        } else if (msg.message.case === 'availability' && msg.message.value.available) {
          socket.send(
            new ServerMessage({
              message: {
                case: 'assignment',
                value: new JobAssignment({ job, token: 'test-token' }),
              },
            }).toBinary(),
          );
        }
      });
    });
    const start = vi.spyOn(ProcPool.prototype, 'start').mockImplementation(() => {});
    const server = new AgentServer(
      new ServerOptions({
        agent: 'test-agent.js',
        wsURL: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`,
        apiKey: 'devkey',
        apiSecret: 'devsecret',
        numIdleProcesses: 1,
        simulation: true,
      }),
    );
    const run = server.run().catch(() => undefined);

    let pool: ProcPool | undefined;
    try {
      await registered.await;
      pool = start.mock.contexts[0] as ProcPool;
      const poolLaunch = vi.spyOn(pool, 'launchJob');
      await vi.waitFor(() => expect(poolLaunch).toHaveBeenCalledOnce());

      // The failed executor rolls back its job, as JobProcExecutor does when the send fails.
      const failed = executor();
      failed.launchJob = vi.fn(async () => {
        throw new Error('IPC send failed');
      });
      const replacement = executor();
      replacement.launchJob = vi.fn(async (info) => {
        (replacement as { runningJob?: unknown }).runningJob = info;
      });
      pool.executors.push(failed, replacement);
      await pool.warmedProcQueue.put({ proc: failed, unlock: vi.fn() });
      await pool.warmedProcQueue.put({ proc: replacement, unlock: vi.fn() });
      await vi.waitFor(() => expect(replacement.launchJob).toHaveBeenCalledOnce());
      expect(failed.close).toHaveBeenCalledOnce();
      expect(replacement.close).not.toHaveBeenCalled();

      ws!.send(
        new ServerMessage({
          message: { case: 'termination', value: new JobTermination({ jobId: job.id }) },
        }).toBinary(),
      );
      await vi.waitFor(() => expect(replacement.close).toHaveBeenCalledOnce());
      expect(failed.close).toHaveBeenCalledOnce();
    } finally {
      await releaseWaitingLaunches(pool);
      await server.close();
      await run;
      start.mockRestore();
      wss.close();
    }
  });

  it.each([false, true])('reports terminal status when launch failure=%s', async (launchFailed) => {
    const wss = new WebSocketServer({ port: 0 });
    await once(wss, 'listening');
    const registered = new Future();
    const launched = new Future();
    const updates: UpdateJobStatus[] = [];
    const job = new Job({ id: 'AJ_launch' });
    wss.on('connection', (socket) => {
      socket.on('message', (data: Buffer) => {
        const msg = WorkerMessage.fromBinary(new Uint8Array(data));
        if (msg.message.case === 'register') {
          socket.send(
            new ServerMessage({
              message: {
                case: 'register',
                value: new RegisterWorkerResponse({ workerId: 'AW_test' }),
              },
            }).toBinary(),
          );
          registered.resolve();
          socket.send(
            new ServerMessage({
              message: { case: 'availability', value: new AvailabilityRequest({ job }) },
            }).toBinary(),
          );
        } else if (msg.message.case === 'availability' && msg.message.value.available) {
          socket.send(
            new ServerMessage({
              message: {
                case: 'assignment',
                value: new JobAssignment({ job, token: 'test-token' }),
              },
            }).toBinary(),
          );
        } else if (msg.message.case === 'updateJob') {
          updates.push(msg.message.value);
        }
      });
    });
    const start = vi.spyOn(ProcPool.prototype, 'start').mockImplementation(() => {});
    const launchJob = vi.spyOn(ProcPool.prototype, 'launchJob').mockReturnValue({
      cancel: vi.fn(() => false),
      waitForLaunch: vi.fn(async () => {
        launched.resolve();
        if (launchFailed) throw new Error('launch attempts exhausted');
      }),
    } as unknown as ReturnType<ProcPool['launchJob']>);
    const server = new AgentServer(
      new ServerOptions({
        agent: 'test-agent.js',
        wsURL: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`,
        apiKey: 'devkey',
        apiSecret: 'devsecret',
        simulation: true,
      }),
    );
    const run = server.run().catch(() => undefined);

    try {
      await registered.await;
      await launched.await;
      if (launchFailed) {
        await vi.waitFor(() => expect(updates).toHaveLength(1));
        expect(updates[0]).toMatchObject({ jobId: job.id, status: ProtoJobStatus.JS_FAILED });
      } else {
        await delay(20);
        expect(updates).toEqual([]);
      }
    } finally {
      await server.close();
      await run;
      launchJob.mockRestore();
      start.mockRestore();
      wss.close();
    }
  });
});

describe('AgentServer token mode', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  /**
   * A fake server of this agent protocol: registers the worker and answers its job token requests
   * with `answer`.
   */
  const fakeServer = async (
    answer?: (req: CreateJobTokenRequest) => CreateJobTokenResponse,
    agentProtocol = 2,
  ) => {
    const wss = new WebSocketServer({ port: 0 });
    await once(wss, 'listening');
    const authorization = new Future<string | undefined>();
    const registered = new Future();
    const tokenRequests: CreateJobTokenRequest[] = [];
    let connections = 0;
    wss.on('connection', (ws, req) => {
      connections++;
      authorization.resolve(req.headers.authorization);
      ws.on('message', (data: Buffer) => {
        const msg = WorkerMessage.fromBinary(new Uint8Array(data));
        if (msg.message.case === 'register') {
          const res = new RegisterWorkerResponse({
            workerId: 'AW_test',
            serverInfo: new ServerInfo({ agentProtocol }),
          });
          ws.send(new ServerMessage({ message: { case: 'register', value: res } }).toBinary());
          registered.resolve();
        } else if (msg.message.case === 'createJobToken') {
          tokenRequests.push(msg.message.value);
          if (answer) {
            const res = answer(msg.message.value);
            ws.send(
              new ServerMessage({ message: { case: 'createJobToken', value: res } }).toBinary(),
            );
          }
        }
      });
    });
    return { wss, authorization, registered, tokenRequests, connections: () => connections };
  };

  const newServer = (
    wss: WebSocketServer,
    opts: { apiKey?: string; apiSecret?: string; token?: string } = {},
  ) =>
    new AgentServer(
      new ServerOptions({
        agent: 'test-agent.js',
        wsURL: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`,
        numIdleProcesses: 0,
        simulation: true,
        ...opts,
      }),
    );

  const tokenModeEnv = () => {
    delete process.env.LIVEKIT_API_KEY;
    delete process.env.LIVEKIT_API_SECRET;
    process.env.LIVEKIT_TOKEN = 'worker-token';
  };

  it('registers with LIVEKIT_TOKEN as the bearer, and routes job tokens by request id', async () => {
    tokenModeEnv();
    const { wss, authorization, registered, tokenRequests } = await fakeServer(
      (req) =>
        new CreateJobTokenResponse({
          requestId: req.requestId,
          token: `job-token-for-${req.jobId}`,
          expiresAt: 1_700_000_600n,
        }),
    );
    const start = vi.spyOn(ProcPool.prototype, 'start').mockImplementation(() => {});
    const server = newServer(wss);

    const workerRegistered = once(server.event, 'worker_registered');
    const run = server.run().catch(() => undefined);
    try {
      expect(await authorization.await).toBe('Bearer worker-token');
      await registered.await;
      await workerRegistered;

      const pool = start.mock.contexts[0] as ProcPool;
      await expect(pool.createJobToken!('AJ_1', '{"identity":"a"}')).resolves.toEqual({
        token: 'job-token-for-AJ_1',
        expiresAt: 1_700_000_600_000,
      });
      expect(tokenRequests).toHaveLength(1);
      expect(tokenRequests[0]!.jobId).toBe('AJ_1');
      expect(tokenRequests[0]!.claims).toBe('{"identity":"a"}');
      await expect(server.simulateJob('room')).rejects.toThrow(
        'simulateJob needs an API key and secret',
      );
    } finally {
      await server.close();
      await run;
      start.mockRestore();
      wss.close();
    }
  });

  it('fails up front, without retrying, on a server without token mode', async () => {
    tokenModeEnv();
    const { wss, registered, tokenRequests, connections } = await fakeServer(undefined, 1);
    const start = vi.spyOn(ProcPool.prototype, 'start').mockImplementation(() => {});
    const server = newServer(wss);
    const registeredEvent = vi.fn();
    server.event.on('worker_registered', registeredEvent);

    const run = server.run();
    run.catch(() => undefined); // asserted below
    try {
      await registered.await;
      // a job token asked for now has no connection to go out on
      const pool = start.mock.contexts[0] as ProcPool;
      await expect(pool.createJobToken!('AJ_1', '{}')).rejects.toThrow(
        'the worker is not connected to the LiveKit server',
      );
      await expect(run).rejects.toThrow(
        'the LiveKit server does not support token mode (LIVEKIT_TOKEN): it reports agent ' +
          'protocol 1, and token mode needs 2. Upgrade the server, or run the agent with ' +
          'LIVEKIT_API_KEY and LIVEKIT_API_SECRET',
      );
      expect(connections(), 'no reconnect').toBe(1);
      expect(tokenRequests).toEqual([]);
      expect(registeredEvent).not.toHaveBeenCalled();
    } finally {
      await server.close();
      await run.catch(() => undefined);
      start.mockRestore();
      wss.close();
    }
  });

  it('runs in key mode on a server of agent protocol 1', async () => {
    const { wss, registered } = await fakeServer(undefined, 1);
    const server = newServer(wss, { apiKey: 'devkey', apiSecret: 'devsecret' });
    const registeredEvent = new Future();
    server.event.once('worker_registered', () => registeredEvent.resolve());

    const run = server.run().catch(() => undefined);
    try {
      await registered.await;
      await registeredEvent.await;
      expect(server.id).toBe('AW_test');
    } finally {
      await server.close();
      await run;
      wss.close();
    }
  });

  it('surfaces the server error of a refused job token', async () => {
    tokenModeEnv();
    const { wss, registered } = await fakeServer(
      (req) =>
        new CreateJobTokenResponse({
          requestId: req.requestId,
          error: 'claim not allowed: video.agent',
        }),
    );
    const start = vi.spyOn(ProcPool.prototype, 'start').mockImplementation(() => {});
    const server = newServer(wss);

    const workerRegistered = once(server.event, 'worker_registered');
    const run = server.run().catch(() => undefined);
    try {
      await registered.await;
      await workerRegistered;
      const pool = start.mock.contexts[0] as ProcPool;
      await expect(pool.createJobToken!('AJ_1', '{"video":{"agent":true}}')).rejects.toThrow(
        'the LiveKit server refused CreateJobToken: claim not allowed: video.agent',
      );
    } finally {
      await server.close();
      await run;
      start.mockRestore();
      wss.close();
    }
  });

  it('signs its own token when an API key and secret are set, even with LIVEKIT_TOKEN', async () => {
    process.env.LIVEKIT_TOKEN = 'worker-token';
    const { wss, authorization } = await fakeServer();
    const server = newServer(wss, { apiKey: 'devkey', apiSecret: 'devsecret' });

    const run = server.run().catch(() => undefined);
    try {
      const bearer = (await authorization.await)!.replace('Bearer ', '');
      const claims = JSON.parse(Buffer.from(bearer.split('.')[1]!, 'base64url').toString());
      expect(claims).toMatchObject({ iss: 'devkey', video: { agent: true } });
      expect(process.env.LIVEKIT_TOKEN, 'not exported in key mode').toBe('worker-token');
    } finally {
      await server.close();
      await run;
      wss.close();
    }
  });

  it('reads an explicit token option, and exports it for the job processes', () => {
    delete process.env.LIVEKIT_API_KEY;
    delete process.env.LIVEKIT_API_SECRET;
    delete process.env.LIVEKIT_TOKEN;
    new AgentServer(
      new ServerOptions({ agent: 'test-agent.js', wsURL: 'ws://localhost', token: 'explicit' }),
    );
    expect(process.env.LIVEKIT_TOKEN).toBe('explicit');
  });

  it('keeps the key mode errors without a token', () => {
    delete process.env.LIVEKIT_API_KEY;
    delete process.env.LIVEKIT_API_SECRET;
    delete process.env.LIVEKIT_TOKEN;
    expect(
      () => new AgentServer(new ServerOptions({ agent: 'test-agent.js', wsURL: 'ws://localhost' })),
    ).toThrow(MissingCredentialsError);
    expect(
      () =>
        new AgentServer(
          new ServerOptions({ agent: 'test-agent.js', wsURL: 'ws://localhost', apiKey: 'devkey' }),
        ),
    ).toThrow('API Secret is required');
    // a key without a secret is key mode, even with a token
    process.env.LIVEKIT_TOKEN = 'worker-token';
    expect(
      () =>
        new AgentServer(
          new ServerOptions({ agent: 'test-agent.js', wsURL: 'ws://localhost', apiKey: 'devkey' }),
        ),
    ).toThrow('API Secret is required');
  });

  it('registers with its own token, not the one another server exported', async () => {
    tokenModeEnv();
    const { wss, authorization } = await fakeServer();
    const start = vi.spyOn(ProcPool.prototype, 'start').mockImplementation(() => {});
    const server = newServer(wss, { token: 'first-token' });
    newServer(wss, { token: 'second-token' }); // exports LIVEKIT_TOKEN=second-token

    const run = server.run().catch(() => undefined);
    try {
      expect(await authorization.await).toBe('Bearer first-token');
    } finally {
      await server.close();
      await run;
      start.mockRestore();
      wss.close();
    }
  });

  it('takes a refreshed worker token for the next registration', async () => {
    tokenModeEnv();
    const { wss, authorization } = await fakeServer();
    const start = vi.spyOn(ProcPool.prototype, 'start').mockImplementation(() => {});
    const server = newServer(wss);

    server._updateWorkerToken('refreshed-token');
    expect(getWorkerToken()).toBe('refreshed-token');

    const run = server.run().catch(() => undefined);
    try {
      expect(await authorization.await).toBe('Bearer refreshed-token');
    } finally {
      await server.close();
      await run;
      start.mockRestore();
      wss.close();
    }
  });

  it('ignores a worker token when it runs with an API key and secret', () => {
    delete process.env.LIVEKIT_TOKEN;
    const server = new AgentServer(
      new ServerOptions({
        agent: 'test-agent.js',
        wsURL: 'ws://localhost',
        apiKey: 'devkey',
        apiSecret: 'devsecret',
      }),
    );
    server._updateWorkerToken('worker-token');
    expect(process.env.LIVEKIT_TOKEN).toBeUndefined();
  });

  it('ignores an empty worker token', () => {
    process.env.LIVEKIT_TOKEN = 'worker-token';
    delete process.env.LIVEKIT_API_KEY;
    delete process.env.LIVEKIT_API_SECRET;
    const server = new AgentServer(
      new ServerOptions({ agent: 'test-agent.js', wsURL: 'ws://localhost' }),
    );
    server._updateWorkerToken('');
    expect(getWorkerToken()).toBe('worker-token');
  });
});

describe('ServerOptions sessionEndTimeout', () => {
  it('defaults to five minutes', () => {
    const options = new ServerOptions({ agent: 'test-agent.js' });
    expect(options.sessionEndTimeout).toBe(300_000);
  });

  it('accepts an override', () => {
    const options = new ServerOptions({
      agent: 'test-agent.js',
      sessionEndTimeout: 12_345,
    });
    expect(options.sessionEndTimeout).toBe(12_345);
  });

  it.each([-1, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN])(
    'rejects invalid value %s',
    (sessionEndTimeout) => {
      expect(() => new ServerOptions({ agent: 'test-agent.js', sessionEndTimeout })).toThrow(
        'sessionEndTimeout must be a finite, non-negative number',
      );
    },
  );

  it('rejects values above the Node.js timer limit', () => {
    expect(
      () => new ServerOptions({ agent: 'test-agent.js', sessionEndTimeout: 2_147_483_648 }),
    ).toThrow('sessionEndTimeout must not exceed 2147483647 milliseconds');
  });
});
