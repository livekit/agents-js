// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { ConnectionState, RoomEvent } from '@livekit/rtc-node';
import type { Room } from '@livekit/rtc-node';
import { AccessToken, TokenVerifier } from 'livekit-server-sdk';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InferenceExecutor } from './ipc/inference_executor.js';
import { JobContext, type JobProcess, type RunningJobInfo } from './job.js';
import { JobTokenClient } from './job_token.js';
import { log, loggerOptions } from './log.js';
import { setLoggerState } from './log_core.js';
import { SimulationContext, parseSimulationDispatch } from './simulation.js';
import * as rpcTracing from './telemetry/rpc.js';

const { deleteRoomMock, roomServiceClientMock, setupCloudTracerMock } = vi.hoisted(() => ({
  deleteRoomMock: vi.fn(async () => {}),
  roomServiceClientMock: vi.fn(function RoomServiceClient() {
    return { deleteRoom: deleteRoomMock };
  }),
  setupCloudTracerMock: vi.fn(async () => {}),
}));

vi.mock('livekit-server-sdk', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  RoomServiceClient: roomServiceClientMock,
}));

vi.mock('./telemetry/index.js', () => ({
  setupCloudTracer: setupCloudTracerMock,
  uploadSessionReport: vi.fn(async () => {}),
}));

beforeEach(() => {
  vi.clearAllMocks();
});

function createJobContext(infoOverrides: Partial<RunningJobInfo> = {}) {
  const room = {
    name: 'connected-room',
    on: vi.fn(),
    off: vi.fn(),
    isConnected: false,
    remoteParticipants: new Map(),
  };

  return new JobContext(
    {} as unknown as JobProcess,
    {
      acceptArguments: {
        name: 'agent',
        identity: 'agent',
        metadata: '',
      },
      job: {
        id: 'job-id',
        room: { name: 'assigned-room' },
      },
      url: 'wss://example.livekit.cloud',
      token: 'token',
      workerId: 'worker-id',
      ...infoOverrides,
    } as unknown as RunningJobInfo,
    room as unknown as Room,
    vi.fn(),
    vi.fn(),
    {} as unknown as InferenceExecutor,
  );
}

describe('JobContext logger bindings', () => {
  it('binds job and room fields once, in snake_case only', async () => {
    const lines: string[] = [];
    const onChild = vi.fn();
    // The job process root logger already carries the snake_case fields bound
    // when the job starts; JobContext must not re-add them in camelCase.
    const root = pino(
      { level: 'debug', onChild },
      { write: (line: string) => lines.push(line) },
    ).child({ job_id: 'job-id', room_id: 'RM_1', agent_name: 'agent' });
    onChild.mockClear();
    const previousLogger = log();
    const options = loggerOptions()!;
    setLoggerState(root, options);
    try {
      const ctx = createJobContext({
        job: {
          id: 'job-id',
          agentName: 'agent',
          room: { sid: 'RM_1', name: 'assigned-room' },
        },
      } as unknown as Partial<RunningJobInfo>);

      expect(onChild).toHaveBeenCalledOnce();
      expect(onChild.mock.calls[0]![0].bindings()).toEqual({
        job_id: 'job-id',
        room_id: 'RM_1',
        agent_name: 'agent',
        room_name: 'assigned-room',
      });

      // a log line through the JobContext logger, with no per-call fields
      await ctx.deleteRoom('');
      expect(lines).toHaveLength(1);
      const record = JSON.parse(lines[0]!);
      expect(record).toMatchObject({
        job_id: 'job-id',
        room_id: 'RM_1',
        agent_name: 'agent',
        room_name: 'assigned-room',
        msg: 'cannot delete room because room name is missing',
      });
      for (const key of ['jobID', 'jobId', 'roomId', 'agentName', 'roomName']) {
        expect(record).not.toHaveProperty(key);
      }
      for (const key of ['job_id', 'room_id', 'agent_name', 'room_name']) {
        expect(lines[0]!.match(new RegExp(`"${key}"`, 'g'))).toHaveLength(1);
      }
    } finally {
      setLoggerState(previousLogger, options);
    }
  });

  it('adds job_id when the root logger has none, as in console mode', async () => {
    const lines: string[] = [];
    const root = pino({ level: 'debug' }, { write: (line: string) => lines.push(line) });
    const previousLogger = log();
    const options = loggerOptions()!;
    setLoggerState(root, options);
    try {
      const ctx = createJobContext();
      await ctx.deleteRoom('');
      expect(lines).toHaveLength(1);
      const record = JSON.parse(lines[0]!);
      expect(record).toMatchObject({ job_id: 'job-id', room_name: 'assigned-room' });
      expect(record).not.toHaveProperty('jobId');
      expect(record).not.toHaveProperty('roomName');
      expect(lines[0]!.match(/"job_id"/g)).toHaveLength(1);
    } finally {
      setLoggerState(previousLogger, options);
    }
  });
});

describe('JobContext.deleteRoom', () => {
  it('deletes the connected room by default using the job URL and credentials', async () => {
    const ctx = createJobContext({
      apiKey: 'api-key',
      apiSecret: 'api-secret',
    });

    await ctx.deleteRoom();

    expect(roomServiceClientMock).toHaveBeenCalledWith(
      'wss://example.livekit.cloud',
      'api-key',
      'api-secret',
    );
    expect(deleteRoomMock).toHaveBeenCalledWith('connected-room');
  });

  it('falls back to environment credentials when job credentials are absent', async () => {
    const ctx = createJobContext();

    await ctx.deleteRoom();

    expect(roomServiceClientMock).toHaveBeenCalledWith(
      'wss://example.livekit.cloud',
      undefined,
      undefined,
    );
    expect(deleteRoomMock).toHaveBeenCalledWith('connected-room');
  });

  it('deletes the provided room name when specified', async () => {
    const ctx = createJobContext();

    await ctx.deleteRoom('other-room');

    expect(deleteRoomMock).toHaveBeenCalledWith('other-room');
  });
});

describe('JobContext.createParticipantToken', () => {
  const secret = 'secret'.repeat(6);
  const avatar = {
    identity: 'avatar',
    name: 'Avatar',
    kind: 'agent',
    attributes: { 'lk.publish_on_behalf': 'agent' },
  };

  function decode(token: string) {
    return JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString());
  }

  it("signs with the worker's credentials, for the job's room by default", async () => {
    const ctx = createJobContext({ apiKey: 'devkey', apiSecret: secret });

    const token = await ctx.createParticipantToken(avatar);
    const short = await ctx.createParticipantToken({ identity: 'avatar', ttl: '5m' });

    const claims = await new TokenVerifier('devkey', secret).verify(token);
    expect(claims).toMatchObject({
      iss: 'devkey',
      sub: 'avatar',
      name: 'Avatar',
      kind: 'agent',
      attributes: { 'lk.publish_on_behalf': 'agent' },
      video: { roomJoin: true, room: 'assigned-room' },
    });
    expect(claims.exp! - claims.nbf!).toBe(6 * 3600); // the AccessToken default
    const shortClaims = decode(short);
    expect(shortClaims.exp - shortClaims.nbf).toBe(300);
  });

  it('gets the token from CreateJobToken in token mode', async () => {
    const createJobToken = vi.fn(async () => ({ token: 'job-token', expiresAt: Date.now() + 1e6 }));
    const ctx = createJobContext();
    ctx._jobTokens = new JobTokenClient(createJobToken);

    const token = await ctx.createParticipantToken({
      ...avatar,
      grant: { roomJoin: true, room: 'assigned-room', canSubscribe: false },
      ttl: '4h', // the server sets the lifetime
    });

    expect(token).toBe('job-token');
    expect(JSON.parse(createJobToken.mock.calls[0]![0])).toEqual({
      identity: 'avatar',
      name: 'Avatar',
      kind: 'agent',
      attributes: { 'lk.publish_on_behalf': 'agent' },
      video: { roomJoin: true, room: 'assigned-room', canSubscribe: false },
    });
  });

  it('signs with a given key and secret in token mode', async () => {
    const createJobToken = vi.fn();
    const ctx = createJobContext();
    ctx._jobTokens = new JobTokenClient(createJobToken);

    const token = await ctx.createParticipantToken({
      identity: 'avatar',
      apiKey: 'otherkey',
      apiSecret: secret,
    });

    expect(decode(token).iss).toBe('otherkey');
    expect(createJobToken).not.toHaveBeenCalled();
  });

  it('throws without credentials outside token mode', async () => {
    vi.stubEnv('LIVEKIT_API_KEY', '');
    vi.stubEnv('LIVEKIT_API_SECRET', '');
    try {
      await expect(
        createJobContext().createParticipantToken({ identity: 'avatar' }),
      ).rejects.toThrow('apiKey and apiSecret are required');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('JobContext.localParticipantIdentity', () => {
  it("is the identity in the job's token", async () => {
    const token = await new AccessToken('devkey', 'secret'.repeat(6), {
      identity: 'agent-AJ_1',
    }).toJwt();
    expect(createJobContext({ token }).localParticipantIdentity).toBe('agent-AJ_1');
  });

  it("falls back to the room's local participant", () => {
    const ctx = createJobContext({ token: '' });
    Object.assign(ctx.room, { localParticipant: { identity: 'local' } });
    expect(ctx.localParticipantIdentity).toBe('local');
  });
});

describe('JobContext fake job (console mode)', () => {
  function createFakeJobContext() {
    const onConnect = vi.fn();
    const room = {
      name: 'console-room',
      on: vi.fn(),
      off: vi.fn(),
      isConnected: false,
      remoteParticipants: new Map(),
      connect: vi.fn(async () => {}),
    };

    const ctx = new JobContext(
      {} as unknown as JobProcess,
      {
        acceptArguments: { name: '', identity: 'console', metadata: '' },
        job: { id: 'console-job', room: { name: 'console-room' } },
        url: '',
        token: '',
        workerId: 'console',
        fakeJob: true,
      } as unknown as RunningJobInfo,
      room as unknown as Room,
      onConnect,
      vi.fn(),
      {} as unknown as InferenceExecutor,
    );

    return { ctx, onConnect, room };
  }

  it('reports isFakeJob', () => {
    expect(createFakeJobContext().ctx.isFakeJob).toBe(true);
    expect(createJobContext().isFakeJob).toBe(false);
  });

  it('connect() is an idempotent no-op that does not touch the room', async () => {
    const { ctx, onConnect, room } = createFakeJobContext();

    await ctx.connect();
    expect(onConnect).toHaveBeenCalledTimes(1);
    expect(room.connect).not.toHaveBeenCalled();

    await ctx.connect();
    expect(onConnect).toHaveBeenCalledTimes(1);
  });

  it('deleteRoom() is a no-op', async () => {
    const { ctx } = createFakeJobContext();

    await ctx.deleteRoom();

    expect(roomServiceClientMock).not.toHaveBeenCalled();
    expect(deleteRoomMock).not.toHaveBeenCalled();
  });

  it('initRecording() is a no-op and does not parse the empty URL', async () => {
    const { ctx } = createFakeJobContext();
    await expect(ctx.initRecording()).resolves.toBeUndefined();
  });
});

function createJobContextWithRoom(
  infoOverrides: Partial<RunningJobInfo> = {},
  jobOverrides: Record<string, unknown> = {},
) {
  const handlers = new Map<string, (...args: unknown[]) => void>();
  const room = {
    name: 'connected-room',
    on: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
      handlers.set(event, cb);
      return room;
    }),
    off: vi.fn(),
    isConnected: false,
    remoteParticipants: new Map(),
  };

  const onShutdown = vi.fn();
  const ctx = new JobContext(
    {} as unknown as JobProcess,
    {
      acceptArguments: { name: 'agent', identity: 'agent', metadata: '' },
      job: { id: 'job-id', room: { name: 'assigned-room' }, attributes: {}, ...jobOverrides },
      url: 'wss://example.livekit.cloud',
      token: 'token',
      workerId: 'worker-id',
      ...infoOverrides,
    } as unknown as RunningJobInfo,
    room as unknown as Room,
    vi.fn(),
    onShutdown,
    {} as unknown as InferenceExecutor,
  );
  return { ctx, handlers, onShutdown };
}

describe('JobContext.simulationContext', () => {
  const dispatch = JSON.stringify({
    simulationRunId: 'SR_1',
    scenario: { label: 's', userdata: '{"k":1}' },
    mode: 'SIMULATION_MODE_TEXT',
  });

  it('resolves a SimulationContext from the dispatch job attribute', () => {
    const { ctx } = createJobContextWithRoom(
      {},
      { attributes: { 'lk.simulator.dispatch': dispatch } },
    );
    const sim = ctx.simulationContext();
    expect(sim).toBeDefined();
    expect(sim!.scenario.label).toBe('s');
    expect(sim!.jobContext).toBe(ctx);
    // cached: same instance on re-read
    expect(ctx.simulationContext()).toBe(sim);
  });

  it('returns undefined without the attribute', () => {
    const { ctx } = createJobContextWithRoom();
    expect(ctx.simulationContext()).toBeUndefined();
  });

  it('returns undefined (and does not throw) on malformed dispatch JSON', () => {
    const { ctx } = createJobContextWithRoom(
      {},
      { attributes: { 'lk.simulator.dispatch': '{nope' } },
    );
    expect(ctx.simulationContext()).toBeUndefined();
    expect(ctx.simulationContext()).toBeUndefined(); // stays cached
  });

  it('returns undefined when the dispatch has no simulation_run_id', () => {
    const { ctx } = createJobContextWithRoom(
      {},
      { attributes: { 'lk.simulator.dispatch': '{"scenario":{}}' } },
    );
    expect(ctx.simulationContext()).toBeUndefined();
  });
});

describe('JobContext.inferenceHeaders', () => {
  const dispatch = (mode: string) =>
    JSON.stringify({ simulationRunId: 'SR_1', scenario: { label: 's' }, mode });

  it('forces low inference priority under a text simulation', () => {
    const { ctx } = createJobContextWithRoom(
      {},
      { attributes: { 'lk.simulator.dispatch': dispatch('SIMULATION_MODE_TEXT') } },
    );
    expect(ctx.inferenceHeaders).toEqual({ 'X-LiveKit-Inference-Priority': 'low' });
  });

  it('leaves audio simulations at their configured priority', () => {
    const { ctx } = createJobContextWithRoom(
      {},
      { attributes: { 'lk.simulator.dispatch': dispatch('SIMULATION_MODE_AUDIO') } },
    );
    expect(ctx.inferenceHeaders).toEqual({});
  });

  it('is empty for an ordinary job', () => {
    const { ctx } = createJobContextWithRoom();
    expect(ctx.inferenceHeaders).toEqual({});
  });
});

describe('simulator participant lifecycle', () => {
  it('shuts the job down when a participant with lk.simulator disconnects', () => {
    const { handlers, onShutdown } = createJobContextWithRoom();
    const cb = handlers.get(RoomEvent.ParticipantDisconnected);
    expect(cb).toBeDefined();
    cb!({ identity: 'sim', attributes: { 'lk.simulator': 'true' } });
    expect(onShutdown).toHaveBeenCalledWith('simulation completed');
  });

  it('ignores non-simulator participants', () => {
    const { handlers, onShutdown } = createJobContextWithRoom();
    handlers.get(RoomEvent.ParticipantDisconnected)!({ identity: 'user', attributes: {} });
    expect(onShutdown).not.toHaveBeenCalled();
  });
});

describe('JobContext telemetry metadata', () => {
  it('includes redaction when the project enables it', () => {
    const { ctx } = createJobContextWithRoom({}, { enableRedaction: true });

    expect(ctx._otelMetadata()).toEqual({ 'lk.redaction.enabled': true });
  });

  it('includes redaction when the recording option enables it', () => {
    const ctx = createJobContext();

    expect(
      ctx._otelMetadata({
        audio: false,
        traces: true,
        logs: false,
        transcript: false,
        redaction: true,
      }),
    ).toEqual({ 'lk.redaction.enabled': true });
  });

  it.each([false, true])(
    'includes simulation identity and session redaction when redaction is %s',
    (redaction) => {
      const ctx = createJobContext({
        job: {
          id: 'job-id',
          room: { name: 'assigned-room' },
          attributes: {
            'lk.simulator.dispatch': JSON.stringify({
              simulationRunId: 'run_abc',
              jobId: 'job_def',
            }),
          },
        },
      } as unknown as Partial<RunningJobInfo>);

      expect(
        ctx._otelMetadata({
          audio: false,
          traces: false,
          logs: false,
          transcript: false,
          redaction,
          inputDelta: false,
        }),
      ).toEqual({
        'lk.simulation.enabled': true,
        'lk.simulation.run_id': 'run_abc',
        'lk.simulation.job_id': 'job_def',
        ...(redaction ? { 'lk.redaction.enabled': true } : {}),
      });
    },
  );

  it('omits blank simulation ids', () => {
    const ctx = createJobContext();
    const simulation = new SimulationContext(parseSimulationDispatch('{}'), ctx);
    vi.spyOn(ctx, 'simulationContext').mockReturnValue(simulation);

    expect(ctx._otelMetadata()).toEqual({ 'lk.simulation.enabled': true });
  });
});

describe('JobContext recording redaction', () => {
  const cases = [
    { simulation: false, projectRedaction: false, sessionRedaction: false },
    { simulation: false, projectRedaction: false, sessionRedaction: true },
    { simulation: false, projectRedaction: true, sessionRedaction: false },
    { simulation: false, projectRedaction: true, sessionRedaction: true },
    { simulation: true, projectRedaction: false, sessionRedaction: false },
    { simulation: true, projectRedaction: false, sessionRedaction: true },
    { simulation: true, projectRedaction: true, sessionRedaction: false },
    { simulation: true, projectRedaction: true, sessionRedaction: true },
  ];

  it.each(cases)(
    'resolves redaction for simulation=$simulation project=$projectRedaction session=$sessionRedaction',
    async ({ simulation, projectRedaction, sessionRedaction }) => {
      const attributes = simulation
        ? {
            'lk.simulator.dispatch': JSON.stringify({
              simulationRunId: 'run_abc',
              jobId: 'job_def',
            }),
          }
        : {};
      const { ctx } = createJobContextWithRoom(
        {},
        { enableRedaction: projectRedaction, attributes },
      );

      await ctx.initRecording({
        audio: false,
        traces: false,
        logs: false,
        transcript: false,
        redaction: sessionRedaction,
        inputDelta: false,
      });

      expect(ctx._redactionEnabled).toBe(sessionRedaction || (projectRedaction && !simulation));
    },
  );

  it.each(cases)(
    'validates audio for simulation=$simulation project=$projectRedaction session=$sessionRedaction',
    async ({ simulation, projectRedaction, sessionRedaction }) => {
      const attributes = simulation
        ? { 'lk.simulator.dispatch': JSON.stringify({ simulationRunId: 'run_abc' }) }
        : {};
      const { ctx } = createJobContextWithRoom(
        {},
        { enableRedaction: projectRedaction, attributes },
      );
      const result = ctx.initRecording({
        audio: true,
        traces: false,
        logs: false,
        transcript: false,
        redaction: sessionRedaction,
        inputDelta: false,
      });

      if (sessionRedaction || (projectRedaction && !simulation)) {
        await expect(result).rejects.toThrow(
          'audio upload requires transcript upload when redaction is enabled',
        );
      } else {
        await expect(result).resolves.toBeUndefined();
      }
    },
  );
});

describe('JobContext observability URL', () => {
  const tracesOn = {
    audio: false,
    traces: true,
    logs: false,
    transcript: false,
    redaction: false,
  } as const;

  let prevObservabilityUrl: string | undefined;

  beforeEach(() => {
    prevObservabilityUrl = process.env.LIVEKIT_OBSERVABILITY_URL;
    delete process.env.LIVEKIT_OBSERVABILITY_URL;
  });

  afterEach(() => {
    if (prevObservabilityUrl === undefined) {
      delete process.env.LIVEKIT_OBSERVABILITY_URL;
    } else {
      process.env.LIVEKIT_OBSERVABILITY_URL = prevObservabilityUrl;
    }
  });

  it('configures the cloud tracer with the LiveKit Cloud URL', async () => {
    const ctx = createJobContext();
    await ctx.initRecording(tracesOn);
    expect(setupCloudTracerMock).toHaveBeenCalledWith(
      expect.objectContaining({ observabilityUrl: 'https://example.livekit.cloud' }),
    );
  });

  it('skips the cloud tracer on a self-hosted URL', async () => {
    const ctx = createJobContext({ url: 'wss://selfhosted.example.com' });
    await ctx.initRecording(tracesOn);
    expect(setupCloudTracerMock).not.toHaveBeenCalled();
  });

  it('uses LIVEKIT_OBSERVABILITY_URL on a self-hosted URL', async () => {
    process.env.LIVEKIT_OBSERVABILITY_URL = 'https://obs.example.com:8443';
    const ctx = createJobContext({ url: 'wss://selfhosted.example.com' });
    await ctx.initRecording(tracesOn);
    expect(setupCloudTracerMock).toHaveBeenCalledWith(
      expect.objectContaining({ observabilityUrl: 'https://obs.example.com:8443' }),
    );
  });

  it('preserves a plaintext scheme on LIVEKIT_OBSERVABILITY_URL', async () => {
    process.env.LIVEKIT_OBSERVABILITY_URL = 'http://collector.internal';
    const ctx = createJobContext({ url: 'wss://selfhosted.example.com' });
    await ctx.initRecording(tracesOn);
    expect(setupCloudTracerMock).toHaveBeenCalledWith(
      expect.objectContaining({ observabilityUrl: 'http://collector.internal' }),
    );
  });

  it('strips a trailing slash so endpoint paths do not double up', async () => {
    process.env.LIVEKIT_OBSERVABILITY_URL = 'https://obs.example.com/';
    const ctx = createJobContext({ url: 'wss://selfhosted.example.com' });
    await ctx.initRecording(tracesOn);
    expect(setupCloudTracerMock).toHaveBeenCalledWith(
      expect.objectContaining({ observabilityUrl: 'https://obs.example.com' }),
    );
  });

  it('prefers LIVEKIT_OBSERVABILITY_URL over the job Cloud URL', async () => {
    process.env.LIVEKIT_OBSERVABILITY_URL = 'https://override.example.com';
    const ctx = createJobContext();
    await ctx.initRecording(tracesOn);
    expect(setupCloudTracerMock).toHaveBeenCalledWith(
      expect.objectContaining({ observabilityUrl: 'https://override.example.com' }),
    );
  });

  it('falls back to the Cloud URL when LIVEKIT_OBSERVABILITY_URL is not a valid URL', async () => {
    process.env.LIVEKIT_OBSERVABILITY_URL = 'not a url';
    const warn = vi.spyOn(log(), 'warn').mockImplementation(() => undefined);
    const ctx = createJobContext();
    await ctx.initRecording(tracesOn);
    expect(warn).toHaveBeenCalledWith(
      { hint: 'set LIVEKIT_OBSERVABILITY_URL to a valid URL' },
      'invalid LIVEKIT_OBSERVABILITY_URL, falling back to the job URL',
    );
    expect(setupCloudTracerMock).toHaveBeenCalledWith(
      expect.objectContaining({ observabilityUrl: 'https://example.livekit.cloud' }),
    );
  });

  it('does not enable the cloud tracer on a self-hosted URL when LIVEKIT_OBSERVABILITY_URL is invalid', async () => {
    process.env.LIVEKIT_OBSERVABILITY_URL = 'not a url';
    const ctx = createJobContext({ url: 'wss://selfhosted.example.com' });
    await ctx.initRecording(tracesOn);
    expect(setupCloudTracerMock).not.toHaveBeenCalled();
  });
});

describe('JobContext rpc tracing', () => {
  it('installs rpc tracing whenever its room connects, however it was connected', () => {
    // the entrypoint may connect ctx.room itself, with no session and no ctx.connect(): the
    // job listens to its room, so the hook is there as long as the room is connected
    const install = vi
      .spyOn(rpcTracing, 'install')
      .mockReturnValue({} as unknown as ReturnType<typeof rpcTracing.install>);
    try {
      const ctx = createJobContext();
      const room = ctx.room as unknown as {
        on: ReturnType<typeof vi.fn>;
        isConnected: boolean;
        localParticipant?: unknown;
      };
      const onConnectionState = room.on.mock.calls.find(
        ([event]) => event === RoomEvent.ConnectionStateChanged,
      )?.[1] as ((state: ConnectionState) => void) | undefined;
      expect(onConnectionState).toBeDefined();

      onConnectionState!(ConnectionState.CONN_DISCONNECTED);
      expect(install).not.toHaveBeenCalled();

      room.isConnected = true;
      room.localParticipant = { identity: 'agent' };
      onConnectionState!(ConnectionState.CONN_CONNECTED);
      expect(install).toHaveBeenCalledWith(room.localParticipant, ctx);

      onConnectionState!(ConnectionState.CONN_CONNECTED); // a reconnect installs again
      expect(install).toHaveBeenCalledTimes(2);
    } finally {
      install.mockRestore();
    }
  });
});

describe('JobContext hosted log decision', () => {
  const options = {
    audio: false,
    traces: false,
    logs: false,
    transcript: true,
    redaction: true,
  };

  function withOutput(enableRedaction = false, enableRecording = false) {
    const { ctx } = createJobContextWithRoom({}, { enableRedaction, enableRecording });
    const decide = vi.fn();
    const output = { decided: false, decide };
    ctx._hostedOutput = output as unknown as NonNullable<JobContext['_hostedOutput']>;
    decide.mockImplementation(() => {
      output.decided = true;
    });
    return { ctx, decide };
  }

  it('decides from the session options', async () => {
    const { ctx, decide } = withOutput();
    await ctx.initRecording(options);
    expect(decide).toHaveBeenCalledWith({ logs: false, redaction: true });
  });

  it('exports the job file when the project recording is off', async () => {
    const { ctx, decide } = withOutput();
    await ctx._initRecording({ ...options, redaction: false }, true);
    expect(decide).toHaveBeenCalledWith({ logs: true, redaction: false });
  });

  it('lets a valid retry decide after rejected options', async () => {
    const { ctx, decide } = withOutput();
    await expect(
      ctx.initRecording({ ...options, audio: true, transcript: false }),
    ).rejects.toThrow();
    expect(decide).not.toHaveBeenCalled();
    await ctx.initRecording({ ...options, logs: true });
    expect(decide).toHaveBeenCalledWith({ logs: true, redaction: true });
  });

  it('uses the rejected options at cleanup when no call succeeded', async () => {
    const { ctx, decide } = withOutput();
    await expect(
      ctx.initRecording({ ...options, audio: true, transcript: false }),
    ).rejects.toThrow();
    ctx._recordingInitialized = true;
    ctx._onCleanup();
    expect(decide).toHaveBeenCalledWith({ logs: false, redaction: true });
  });

  it('keeps redaction on when a later session does not ask for it', async () => {
    const { ctx } = withOutput();
    await ctx.initRecording(options);
    expect(ctx._redactionEnabled).toBe(true);
    await ctx.initRecording({ ...options, redaction: false });
    expect(ctx._redactionEnabled).toBe(true);
  });

  it('keeps the rejected options for a process that ends before a decision', async () => {
    const { ctx } = withOutput();
    await expect(
      ctx.initRecording({ ...options, audio: true, transcript: false }),
    ).rejects.toThrow();
    expect(ctx._hostedOutput?.undecidedChoice).toEqual({ logs: false, redaction: true });
  });

  it('does not redact a simulation for project redaction alone', async () => {
    const dispatch = JSON.stringify({ simulationRunId: 'SR_1', simulationRunJobId: 'SRJ_1' });
    const { ctx } = createJobContextWithRoom(
      {},
      { enableRedaction: true, attributes: { 'lk.simulator.dispatch': dispatch } },
    );
    expect(ctx.simulationContext()).toBeDefined();
    const decide = vi.fn();
    ctx._hostedOutput = { decided: false, decide } as unknown as NonNullable<
      JobContext['_hostedOutput']
    >;
    await ctx.initRecording({ ...options, redaction: false });
    expect(decide).toHaveBeenCalledWith({ logs: false, redaction: false });
  });

  it.each([true, false])(
    'exports the job file at cleanup when no session decided (project recording %s)',
    (recording) => {
      const { ctx, decide } = withOutput(true, recording);
      ctx._recordingInitialized = true;
      ctx._onCleanup();
      expect(decide).toHaveBeenCalledWith({ logs: true, redaction: true });
    },
  );
});
