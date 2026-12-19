// SPDX-FileCopyrightText: 2024 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type * as proto from '@livekit/protocol';
import type {
  E2EEOptions,
  LocalParticipant,
  RemoteParticipant,
  RemoteTrackPublication,
  Room,
  RtcConfiguration,
} from '@livekit/rtc-node';
import { ConnectionState, ParticipantKind, RoomEvent, TrackKind } from '@livekit/rtc-node';
import { ThrowsPromise } from '@livekit/throws-transformer/throws';
import type { Context } from '@opentelemetry/api';
import {
  AccessToken,
  RoomServiceClient,
  type VideoGrant,
  claimsToJwtPayload,
} from 'livekit-server-sdk';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdir, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Logger } from 'pino';
import { INFERENCE_PRIORITY_HEADER } from './inference/utils.js';
import type { InferenceExecutor } from './ipc/inference_executor.js';
import { monotonicUs } from './ipc/job_trace.js';
import type { JobTokenClient } from './job_token.js';
import { log } from './log.js';
import { Tagger } from './observability.js';
import { SimulationContext, SimulationMode, parseSimulationDispatch } from './simulation.js';
import {
  discardPreparedCloudTracer,
  participantAttributes,
  prepareCloudTracer,
  setupCloudTracer,
  traceTypes,
  uploadSessionReport,
} from './telemetry/index.js';
import * as rpcTracing from './telemetry/rpc.js';
import { sessionSpan } from './telemetry/session_context.js';
import {
  ATTRIBUTE_REDACTION_ENABLED,
  ATTRIBUTE_SIMULATION_ENABLED,
  ATTRIBUTE_SIMULATION_JOB_ID,
  ATTRIBUTE_SIMULATION_RUN_ID,
  ATTRIBUTE_SIMULATOR,
  ATTRIBUTE_SIMULATOR_DISPATCH,
  recordingEnabled,
} from './types.js';
import { isCloud } from './utils.js';
import type { AgentSession, ResolvedRecordingOptions } from './voice/agent_session.js';
import { AgentsConsole } from './voice/console_io.js';
import type { SessionHost } from './voice/remote_session.js';
import { type SessionReport, createSessionReport, sessionReportToJSON } from './voice/report.js';

/**
 * Base URL for LiveKit Cloud observability (`LIVEKIT_OBSERVABILITY_URL`, else the Cloud job URL).
 * Consumers append their endpoint path, so the override keeps its scheme, port, and any base path.
 * Invalid overrides are logged and ignored.
 */
function observabilityUrl(livekitUrl: string): string | undefined {
  const override = process.env.LIVEKIT_OBSERVABILITY_URL;
  if (override) {
    try {
      new URL(override);
      return override.replace(/\/+$/, '');
    } catch {
      log().warn(
        { hint: 'set LIVEKIT_OBSERVABILITY_URL to a valid URL' },
        'invalid LIVEKIT_OBSERVABILITY_URL, falling back to the job URL',
      );
    }
  }

  try {
    const url = new URL(livekitUrl);
    return url.hostname && isCloud(url) ? `https://${url.hostname}` : undefined;
  } catch {
    return undefined;
  }
}

// AsyncLocalStorage for job context, similar to Python's contextvars
const jobContextStorage = new AsyncLocalStorage<JobContext<unknown>>();

/**
 * Returns the current job context.
 *
 * @param required - If true (default), throws when no context is found. If false, returns undefined.
 * @throws Error if no job context is found and required is true
 */
export function getJobContext<ProcessUserData = Record<string, unknown>>(
  required?: true,
): JobContext<ProcessUserData>;
export function getJobContext<ProcessUserData = Record<string, unknown>>(
  required: false,
): JobContext<ProcessUserData> | undefined;
export function getJobContext<ProcessUserData = Record<string, unknown>>(
  required = true,
): JobContext<ProcessUserData> | undefined {
  const ctx = jobContextStorage.getStore();
  if (!ctx && required) {
    throw new Error('no job context found, are you running this code inside a job entrypoint?');
  }
  return ctx as JobContext<ProcessUserData> | undefined;
}

/**
 * Runs a function within a job context, similar to Python's contextvars.
 * @internal
 */
export function runWithJobContext<T>(context: JobContext, fn: () => T): T {
  return jobContextStorage.run(context as JobContext<unknown>, fn);
}

/**
 * Runs an async function within a job context, similar to Python's contextvars.
 * @internal
 */
export function runWithJobContextAsync<T>(context: JobContext, fn: () => Promise<T>): Promise<T> {
  return jobContextStorage.run(context as JobContext<unknown>, fn);
}

/** Which tracks, if any, should the agent automatically subscribe to? */
export enum AutoSubscribe {
  SUBSCRIBE_ALL,
  SUBSCRIBE_NONE,
  VIDEO_ONLY,
  AUDIO_ONLY,
}

/** The Python SDK's spelling of the mode, for the `lk.room.auto_subscribe` attribute. */
function autoSubscribeName(mode: AutoSubscribe): string {
  switch (mode) {
    case AutoSubscribe.SUBSCRIBE_ALL:
      return 'subscribe_all';
    case AutoSubscribe.SUBSCRIBE_NONE:
      return 'subscribe_none';
    case AutoSubscribe.VIDEO_ONLY:
      return 'video_only';
    case AutoSubscribe.AUDIO_ONLY:
      return 'audio_only';
  }
}

export type JobAcceptArguments = {
  name: string;
  identity: string;
  metadata: string;
  attributes?: { [key: string]: string };
};

/** Options for {@link JobContext.createParticipantToken}. */
export interface ParticipantTokenOptions {
  identity: string;
  name?: string;
  /** Participant kind, such as `'agent'`. */
  kind?: string;
  attributes?: Record<string, string>;
  /** Defaults to joining the job's room. */
  grant?: VideoGrant;
  /**
   * Lifetime of a token signed here, in seconds or as a string such as `'4h'`; defaults to that
   * of `AccessToken`. Ignored in token mode, where the server sets it.
   */
  ttl?: number | string;
  /** API key to sign with, in place of the worker's. */
  apiKey?: string;
  /** API secret to sign with, in place of the worker's. */
  apiSecret?: string;
}

export type RunningJobInfo = {
  acceptArguments: JobAcceptArguments;
  job: proto.Job;
  url: string;
  token: string;
  workerId: string;
  apiKey?: string;
  apiSecret?: string;
  /**
   * A locally-synthesized job that is not backed by a LiveKit room (e.g. the
   * `console` CLI runner). Room-bound operations (`connect`, `deleteRoom`,
   * recording uploads) become no-ops. Mirrors python `RunningJobInfo.fake_job`.
   */
  fakeJob?: boolean;
  // dispatch timeline, epoch milliseconds; undefined when unknown (simulation, console)
  /** The worker received the availability request. */
  receivedAt?: number;
  /** The request handler accepted the job. */
  acceptedAt?: number;
  /** The server's assignment (room token) arrived. */
  assignedAt?: number;
  /** A process was acquired from the pool and handed the job. */
  launchedAt?: number;
  // the same instants in microseconds on the host's monotonic clock, which the job processes
  // share; reported to the server, where a wall clock step would skew the durations
  receivedMonoUs?: number;
  acceptedMonoUs?: number;
  assignedMonoUs?: number;
  launchedMonoUs?: number;
  /** An idle warmed process took the job; false when the job waited for a new one. */
  launchedWarm?: boolean;
};

/** Attempted to add a function callback, but the function already exists. */
export class FunctionExistsError extends Error {
  constructor(msg?: string) {
    super(msg);
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** The job and environment context as seen by the agent, accessible by the entrypoint function. */
export class JobContext<ProcessUserData = Record<string, unknown>> {
  #proc: JobProcess<ProcessUserData>;
  #info: RunningJobInfo;
  #room: Room;
  #onConnect: () => void;
  #onShutdown: (s: string) => void;
  /** @internal */
  shutdownCallbacks: (() => Promise<void>)[] = [];
  #participantEntrypoints: ((
    job: JobContext<ProcessUserData>,
    p: RemoteParticipant,
  ) => Promise<void>)[] = [];
  #participantTasks: {
    [id: string]: {
      callback: (job: JobContext<ProcessUserData>, p: RemoteParticipant) => Promise<void>;
      result: Promise<void>;
    };
  } = {};
  #logger: Logger;
  #inferenceExecutor: InferenceExecutor;
  #tagger = new Tagger();

  /**
   * @internal Token mode: the job holds no API key or secret, and its server API calls get their
   * tokens from here. Injected by the job runner.
   */
  _jobTokens?: JobTokenClient;

  /** @internal */
  _primaryAgentSession?: AgentSession;

  /**
   * @internal Owned by the job rather than the session, so onSimulationEnd can still be asked
   * for after the agent ends the call.
   */
  _sessionHost?: SessionHost;

  /** @internal */
  _sessionDirectory: string;

  /** @internal */
  _redactionEnabled: boolean;

  /** @internal whether initRecording reached the cloud tracer (the job "registered") */
  _recordingInitialized = false;

  /** @internal this job's log file, when LiveKit Cloud collects its logs */
  _hostedOutput?: {
    readonly decided: boolean;
    undecidedChoice?: { logs: boolean; redaction: boolean };
    decide(choice: { logs: boolean; redaction: boolean }): void;
  };

  /** @internal the logs and redaction choice of options that initRecording rejected */
  _rejectedRecording?: { logs: boolean; redaction: boolean };

  /**
   * The trace context carrying the job's root span (`job_entrypoint`), for work that reaches
   * the job from a task whose own context predates it (an RPC dispatched by the SDK, a stall
   * reported by the loop monitor) and has no session to nest under.
   * @internal
   */
  _jobSpanContext?: Context;

  // Lazily built from the job's simulation attributes; undefined when not
  // under a simulation. #simulationResolved guards the one-time parse.
  #simulationCtx?: SimulationContext;
  #simulationResolved = false;
  /** @internal onSimulationEnd callback, injected by the job runner from the
   * agent definition. */
  _simulationEndFnc?: (ctx: SimulationContext) => unknown;

  /** @internal monotonic microseconds of the first connect() call: the end of the entrypoint's
   * own work before it */
  _connectCalledMonoUs = 0;
  /** @internal monotonic microseconds when connect() returned, once the transport connected */
  _connectedMonoUs = 0;

  private connected: boolean = false;

  constructor(
    proc: JobProcess<ProcessUserData>,
    info: RunningJobInfo,
    room: Room,
    onConnect: () => void,
    onShutdown: (s: string) => void,
    inferenceExecutor: InferenceExecutor,
  ) {
    this.#proc = proc;
    this.#info = info;
    this.#room = room;
    this.#onConnect = onConnect;
    this.#onShutdown = onShutdown;
    this.onParticipantConnected = this.onParticipantConnected.bind(this);
    this.#room.on(RoomEvent.ParticipantConnected, this.onParticipantConnected);
    this.onParticipantDisconnected = this.onParticipantDisconnected.bind(this);
    // Registered unconditionally: a simulator participant identifies itself by
    // its lk.simulator attribute, and gating on simulationContext() here would
    // miss user-token runs where no dispatch rides the job.
    this.#room.on(RoomEvent.ParticipantDisconnected, this.onParticipantDisconnected);
    // RPC tracing goes in whenever the room is connected, whether by connect() below, by a
    // session, or by the entrypoint connecting ctx.room itself. On the SDK's event path the job
    // is passed explicitly: there is no AsyncLocalStorage there
    this.#room.on(RoomEvent.ConnectionStateChanged, (state: ConnectionState) => {
      if (state === ConnectionState.CONN_CONNECTED && this.#room.isConnected) {
        rpcTracing.install(this.#room.localParticipant, this as JobContext<unknown> as JobContext);
      }
    });
    // The job process logger already binds job_id (see job_proc_lazy_main);
    // re-binding it here would emit the key twice in every record. Only add
    // it when the root logger has none, as in console mode.
    this.#logger = log().child({
      ...(log().bindings().job_id === undefined ? { job_id: this.#info.job.id } : {}),
      room_name: this.#info.job.room?.name,
    });
    this.#inferenceExecutor = inferenceExecutor;
    this._redactionEnabled = Boolean(info.job.enableRedaction && !this.simulationContext());
    // In console mode, recordings land in a local user-visible directory
    // (mirrors python's AgentsConsole); real jobs use a temp dir.
    const agentsConsole = AgentsConsole.getInstance();
    this._sessionDirectory = agentsConsole.enabled
      ? agentsConsole.sessionDirectory
      : path.join(os.tmpdir(), 'livekit-agents', `job-${this.#info.job.id}`);
  }

  get proc(): JobProcess<ProcessUserData> {
    return this.#proc;
  }

  get job(): proto.Job {
    return this.#info.job;
  }

  /** Returns the {@link SimulationContext} when this job is running under a
   * simulation, or `undefined` for a normal/production session.
   *
   * Resolved once and cached. The framework hands it to `onSimulationEnd`
   * when the run finishes; read it earlier (e.g. from the entrypoint) to
   * reach `scenario.userdata` for seeding mocks. Resolves synchronously from
   * the job's `lk.simulator.dispatch` attribute (a protojson
   * `SimulationDispatch`), available as soon as the job starts. */
  simulationContext(): SimulationContext | undefined {
    if (this.#simulationResolved) {
      return this.#simulationCtx;
    }
    // The simulation attributes ride the agent dispatch and land on the job
    // delivered to the agent.
    this.#simulationResolved = true;
    const raw = this.#info.job.attributes?.[ATTRIBUTE_SIMULATOR_DISPATCH] ?? '';
    if (!raw) {
      return undefined;
    }

    let dispatch;
    try {
      dispatch = parseSimulationDispatch(raw);
    } catch (error) {
      this.#logger.warn({ error }, 'failed to parse the simulation dispatch job attribute');
      return undefined;
    }
    if (!dispatch.simulationRunId) {
      this.#logger.warn('simulation dispatch attribute has no simulation_run_id, ignoring');
      return undefined;
    }

    this.#simulationCtx = new SimulationContext(
      dispatch,
      this as JobContext<unknown> as JobContext,
    );
    return this.#simulationCtx;
  }

  /** Headers this job asserts about itself on every inference request.
   *
   * Merged last by `buildMetadataHeaders`, so what the job asserts about
   * itself outranks what an individual model was configured with. Empty for
   * an ordinary job. */
  get inferenceHeaders(): Record<string, string> {
    const headers: Record<string, string> = {};

    // A text simulation is batch load: a run fans out many jobs at once and nobody
    // is waiting on the answers, so it must not compete with live traffic for
    // gateway capacity, and it must not be able to ask for priority either. Audio
    // simulations are excluded: they run in real time against the audio pipeline,
    // so their latency has to stay representative of production.
    const sim = this.simulationContext();
    if (sim !== undefined && sim.simulationMode === SimulationMode.TEXT) {
      headers[INFERENCE_PRIORITY_HEADER] = 'low';
    }

    return headers;
  }

  get workerId(): string {
    return this.#info.workerId;
  }

  /** @returns The room the agent was called into */
  get room(): Room {
    return this.#room;
  }

  get info(): RunningJobInfo {
    return this.#info;
  }

  /** @returns Whether this job is a locally-synthesized fake job (e.g. console mode). */
  get isFakeJob(): boolean {
    return this.#info.fakeJob ?? false;
  }

  /** @returns The agent's participant if connected to the room, otherwise `undefined` */
  get agent(): LocalParticipant | undefined {
    return this.#room.localParticipant;
  }

  /** The identity of the agent's participant: from the job's token, else from the room. */
  get localParticipantIdentity(): string {
    const payload = this.#info.token.split('.')[1];
    const sub = payload ? JSON.parse(Buffer.from(payload, 'base64url').toString()).sub : undefined;
    return sub || this.#room.localParticipant?.identity || '';
  }

  /** @returns The global inference executor */
  get inferenceExecutor(): InferenceExecutor {
    return this.#inferenceExecutor;
  }

  /**
   * @returns The session directory for storing recordings and session data.
   */
  get sessionDirectory(): string {
    return this._sessionDirectory;
  }

  /** Adds a promise to be awaited when {@link JobContext.shutdown | shutdown} is called. */
  addShutdownCallback(callback: () => Promise<void>) {
    this.shutdownCallbacks.push(callback);
  }

  /**
   * Have the cloud trace pipeline up before the job's first span; whether anything is uploaded
   * is decided in {@link initRecording}, and the job's spans are held until then.
   *
   * @internal
   */
  async _prepareTelemetry(): Promise<void> {
    if (this.isFakeJob) return;
    const observabilityBaseUrl = observabilityUrl(this.#info.url);
    if (!observabilityBaseUrl) return;
    try {
      await prepareCloudTracer({
        roomId: this.job.room?.sid ?? '',
        jobId: this.job.id,
        agentName: this.job.agentName,
        observabilityUrl: observabilityBaseUrl,
      });
    } catch (error) {
      this.#logger.error({ error }, 'failed to prepare the cloud trace pipeline');
    }
  }

  /**
   * Per-job telemetry teardown: a job that never registered still had spans held for it by the
   * gate, which are dropped here.
   *
   * @internal
   */
  _onCleanup(): void {
    if (this._hostedOutput && !this._hostedOutput.decided) {
      this._hostedOutput.decide(
        // no session decided: export, and LiveKit Cloud applies the project setting
        this._rejectedRecording ?? { logs: true, redaction: this._redactionEnabled },
      );
    }
    if (!this._recordingInitialized) {
      discardPreparedCloudTracer(this.job.id);
    }
  }

  async waitForParticipant(identity?: string): Promise<RemoteParticipant> {
    if (!this.#room.isConnected) {
      throw new Error('room is not connected');
    }

    // nests under session_start when the session is starting, else the ambient context
    return sessionSpan(
      'wait_for_participant',
      async (span) => {
        const participant = await this.#waitForParticipant(identity);
        span.setAttributes(participantAttributes(participant));
        return participant;
      },
      {
        attributes: { [traceTypes.ATTR_ROOM_IO_PARTICIPANT_FILTER]: identity !== undefined },
        jobCtx: this as JobContext<unknown> as JobContext,
      },
    );
  }

  async #waitForParticipant(identity?: string): Promise<RemoteParticipant> {
    for (const p of this.#room.remoteParticipants.values()) {
      if ((!identity || p.identity === identity) && p.info.kind != ParticipantKind.AGENT) {
        return p;
      }
    }

    return new ThrowsPromise<RemoteParticipant, Error>((resolve, reject) => {
      const onParticipantConnected = (participant: RemoteParticipant) => {
        if (
          (!identity || participant.identity === identity) &&
          participant.info.kind != ParticipantKind.AGENT
        ) {
          clearHandlers();
          resolve(participant);
        }
      };
      const onDisconnected = () => {
        clearHandlers();
        reject(new Error('Room disconnected while waiting for participant'));
      };

      const clearHandlers = () => {
        this.#room.off(RoomEvent.ParticipantConnected, onParticipantConnected);
        this.#room.off(RoomEvent.Disconnected, onDisconnected);
      };

      this.#room.on(RoomEvent.ParticipantConnected, onParticipantConnected);
      this.#room.on(RoomEvent.Disconnected, onDisconnected);
    });
  }

  /**
   * Connects the agent to the room.
   *
   * @remarks
   * It is recommended to run this command as early in the function as possible, as executing it
   * later may cause noticeable delay between user and agent joins.
   *
   * @see {@link https://github.com/livekit/node-sdks/tree/main/packages/livekit-rtc#readme |
   * @livekit/rtc-node} for more information about the parameters.
   */
  async connect(
    e2ee?: E2EEOptions,
    autoSubscribe: AutoSubscribe = AutoSubscribe.SUBSCRIBE_ALL,
    rtcConfig?: RtcConfiguration,
  ) {
    if (this.connected) {
      return;
    }
    this._connectCalledMonoUs ||= monotonicUs();

    if (this.isFakeJob) {
      this.#logger.debug('job_ctx.connect() is a no-op in console mode');
      this.#onConnect();
      this.connected = true;
      return;
    }

    const opts = {
      e2ee,
      autoSubscribe: autoSubscribe == AutoSubscribe.SUBSCRIBE_ALL,
      rtcConfig,
      dynacast: false,
    };

    // room_connect: under job_entrypoint when called from the entrypoint, under session_start
    // when the session is starting. Never made current: room.connect() spawns the room's event
    // tasks, which live for the whole session.
    await sessionSpan(
      'room_connect',
      async (span) => {
        await this.#room.connect(this.#info.url, this.#info.token, opts);
        this._connectedMonoUs = monotonicUs();
        const local = this.#room.localParticipant;
        span.setAttributes({
          ...(local?.sid ? { [traceTypes.ATTR_PARTICIPANT_ID]: local.sid } : {}),
          ...(local?.identity ? { [traceTypes.ATTR_PARTICIPANT_IDENTITY]: local.identity } : {}),
          [traceTypes.ATTR_ROOM_REMOTE_PARTICIPANT_COUNT]: this.#room.remoteParticipants.size,
        });
      },
      {
        attributes: {
          [traceTypes.ATTR_ROOM_NAME]: this.#info.job.room?.name ?? '',
          [traceTypes.ATTR_ROOM_SID]: this.#info.job.room?.sid ?? '',
          [traceTypes.ATTR_ROOM_AUTO_SUBSCRIBE]: autoSubscribeName(autoSubscribe),
          [traceTypes.ATTR_ROOM_E2EE]: e2ee !== undefined,
        },
        jobCtx: this as JobContext<unknown> as JobContext,
      },
    );
    this.#onConnect();

    this.#room.remoteParticipants.forEach(this.onParticipantConnected);

    if ([AutoSubscribe.AUDIO_ONLY, AutoSubscribe.VIDEO_ONLY].includes(autoSubscribe)) {
      const desiredKind =
        autoSubscribe === AutoSubscribe.AUDIO_ONLY ? TrackKind.KIND_AUDIO : TrackKind.KIND_VIDEO;
      const subscribeIfMatch = (pub: RemoteTrackPublication) => {
        if (pub.kind === desiredKind) {
          pub.setSubscribed(true);
        }
      };

      // Subscribe to tracks already published at connect time.
      this.#room.remoteParticipants.forEach((p) => {
        p.trackPublications.forEach(subscribeIfMatch);
      });

      // Server-side autosubscribe is disabled for AUDIO_ONLY/VIDEO_ONLY, so
      // subscribe to matching tracks published AFTER connect as well (e.g. a
      // participant that unmutes or joins later). Without this, late-published
      // tracks are never subscribed. Mirrors Python's _apply_auto_subscribe_opts.
      this.#room.on(RoomEvent.TrackPublished, subscribeIfMatch);
    }
    this.connected = true;
  }

  /** Deletes the room and disconnects all participants. */
  async deleteRoom(roomName?: string): Promise<void> {
    if (this.isFakeJob) {
      this.#logger.warn('job_ctx.deleteRoom() is not executed in console mode');
      return;
    }

    const targetRoomName = roomName ?? this.#room.name;
    if (!targetRoomName) {
      this.#logger.warn('cannot delete room because room name is missing');
      return;
    }

    try {
      // token mode: the server issues the token for each call
      const client = this._jobTokens
        ? new RoomServiceClient(this.#info.url, undefined, undefined, {
            tokenProvider: this._jobTokens.tokenProvider,
          })
        : new RoomServiceClient(this.#info.url, this.#info.apiKey, this.#info.apiSecret);
      await client.deleteRoom(targetRoomName);
      this.#logger.info({ roomName: targetRoomName }, 'room deleted');
    } catch (error) {
      this.#logger.warn({ error, roomName: targetRoomName }, 'error while deleting room');
    }
  }

  /**
   * Creates a token for another participant to join the room, such as an avatar worker.
   *
   * The token is signed with `apiKey` and `apiSecret` when both are given, else with the worker's
   * credentials. In token mode (no API key or secret), the server creates it through the worker
   * and sets its lifetime.
   */
  async createParticipantToken(options: ParticipantTokenOptions): Promise<string> {
    const { identity, name, kind, attributes, ttl, apiKey, apiSecret } = options;
    const grant = options.grant ?? { roomJoin: true, room: this.#info.job.room?.name };

    if (!(apiKey && apiSecret) && this._jobTokens) {
      const claims = claimsToJwtPayload({ name, kind, attributes, video: grant });
      return this._jobTokens.token(JSON.stringify({ ...claims, identity }));
    }

    const key = apiKey || this.#info.apiKey || process.env.LIVEKIT_API_KEY;
    const secret = apiSecret || this.#info.apiSecret || process.env.LIVEKIT_API_SECRET;
    if (!key || !secret) {
      throw new Error(
        'apiKey and apiSecret are required to create a participant token: pass them, or set ' +
          'LIVEKIT_API_KEY and LIVEKIT_API_SECRET',
      );
    }
    const at = new AccessToken(key, secret, { identity, name, attributes, ttl });
    if (kind) at.kind = kind;
    at.addGrant(grant);
    return at.toJwt();
  }

  makeSessionReport(session?: AgentSession): SessionReport {
    const targetSession = session || this._primaryAgentSession;

    if (!targetSession) {
      throw new Error('Cannot prepare report, no AgentSession was found');
    }

    const recorderIO = targetSession._recorderIO;

    if (recorderIO && recorderIO.recording) {
      throw new Error('Cannot create the AgentSession report, the RecorderIO is still recording');
    }

    return createSessionReport({
      jobId: this.job.id,
      roomId: this.job.room?.sid || '',
      room: this.job.room?.name || '',
      agentName: this.job.agentName,
      options: targetSession.sessionOptions,
      events: targetSession._recordedEvents,
      enableRecording: targetSession._enableRecording,
      chatHistory: targetSession.history.copy(),
      startedAt: targetSession._startedAt,
      audioRecordingPath: recorderIO?.outputPath,
      audioRecordingStartedAt: recorderIO?.recordingStartedAt,
      modelUsage: targetSession._usageCollector.flatten(),
    });
  }

  /**
   * The tagger used to add tags and outcomes to this session.
   *
   * Enable at least one recording option (audio, transcript, traces, or logs)
   * to upload tags and outcomes to LiveKit Cloud at session end.
   */
  get tagger(): Tagger {
    return this.#tagger;
  }

  /** The primary agent session for this job. */
  get primarySession(): AgentSession {
    if (!this._primaryAgentSession) {
      throw new Error('No AgentSession was started for this job');
    }
    return this._primaryAgentSession;
  }

  async _onSessionEnd(): Promise<void> {
    const session = this._primaryAgentSession;
    if (!session) {
      return;
    }

    const recorderIO = session._recorderIO;
    if (recorderIO?.recording) {
      this.#logger.warn('recorder_io is still recording at session end, closing it');
      await recorderIO.close();
    }

    const report = this.makeSessionReport(session);

    // Console recording: dump the session report to a local file (mirrors python).
    const agentsConsole = AgentsConsole.getInstance();
    if (agentsConsole.enabled && agentsConsole.record) {
      try {
        await mkdir(this._sessionDirectory, { recursive: true });
        await writeFile(
          path.join(this._sessionDirectory, 'session_report.json'),
          JSON.stringify(sessionReportToJSON(report), null, 2),
        );
      } catch (error) {
        this.#logger.error({ error }, 'failed to save the session report');
      }
    }

    // Upload session report to LiveKit Cloud if enabled. A fake job (console
    // mode) has no backing cloud URL, so skip the upload entirely.
    if (!this.isFakeJob) {
      const observabilityBaseUrl = observabilityUrl(this.#info.url);

      if (
        (recordingEnabled(report.options.recordingOptions) || report.enableRecording) &&
        observabilityBaseUrl
      ) {
        try {
          await uploadSessionReport({
            agentName: this.job.agentName,
            observabilityUrl: observabilityBaseUrl,
            report,
            tagger: this.#tagger,
            metadata: this._otelMetadata(report.options.recordingOptions),
          });
          this.#logger.info(
            {
              jobId: report.jobId,
              roomId: report.roomId,
            },
            'session report uploaded to LiveKit Cloud',
          );
        } catch (error) {
          this.#logger.error({ error }, 'failed to upload session report');
        }
      }
    }

    this.#logger.debug(
      {
        jobId: report.jobId,
        roomId: report.roomId,
        eventsCount: report.events.length,
      },
      'session ended, report generated',
    );

    // Explicitly clear the recorded events to avoid leaking memory
    session._recordedEvents = [];
  }

  /**
   * Gracefully shuts down the job, and runs all shutdown promises.
   *
   * @param reason - Optional reason for shutdown
   */
  shutdown(reason = 'user requested') {
    this.#onShutdown(reason);
  }

  private onParticipantDisconnected(p: RemoteParticipant): void {
    if (!(ATTRIBUTE_SIMULATOR in (p.attributes ?? {}))) {
      return;
    }
    this.#logger.debug('simulator disconnected, shutting down the job');
    this.shutdown('simulation completed');
  }

  /** @internal */
  onParticipantConnected(p: RemoteParticipant) {
    for (const callback of this.#participantEntrypoints) {
      if (this.#participantTasks[p.identity!]?.callback == callback) {
        this.#logger.warn(
          'a participant has joined before a prior prticipant task matching the same identity has finished:',
          p.identity,
        );
      }
      const result = callback(this, p);
      result.finally(() => {
        if (this.#participantTasks[p.identity!]?.result === result) {
          delete this.#participantTasks[p.identity!];
        }
      });
      this.#participantTasks[p.identity!] = { callback, result };
    }
  }

  /**
   * Adds a promise to be awaited whenever a new participant joins the room.
   *
   * @throws {@link FunctionExistsError} if an entrypoint already exists
   */
  addParticipantEntrypoint(
    callback: (job: JobContext<ProcessUserData>, p: RemoteParticipant) => Promise<void>,
  ) {
    if (this.#participantEntrypoints.includes(callback)) {
      throw new FunctionExistsError('entrypoints cannot be added more than once');
    }

    this.#participantEntrypoints.push(callback);
  }

  async initRecording(options: ResolvedRecordingOptions) {
    return this._initRecording(options);
  }

  /**
   * @param options - what this SDK uploads to LiveKit Cloud
   * @param exportJobLogFile - whether the job's hosted log file is exported; follows
   *   `options.logs` when omitted
   *
   * @internal
   */
  async _initRecording(options: ResolvedRecordingOptions, exportJobLogFile?: boolean) {
    if (this.isFakeJob) {
      return;
    }
    const logs = exportJobLogFile ?? options.logs;

    const redactionEnabled = Boolean(
      options.redaction || (this.job.enableRedaction && !this.simulationContext()),
    );
    if (redactionEnabled && options.audio && !options.transcript) {
      this._rejectedRecording = { logs, redaction: redactionEnabled };
      if (this._hostedOutput) this._hostedOutput.undecidedChoice = this._rejectedRecording;
      throw new Error('audio upload requires transcript upload when redaction is enabled');
    }
    this._hostedOutput?.decide({ logs, redaction: redactionEnabled });
    // never lowered: a later session without redaction must not expose an earlier session's data
    this._redactionEnabled ||= redactionEnabled;

    const observabilityBaseUrl = observabilityUrl(this.#info.url);
    if (!observabilityBaseUrl) {
      return;
    }

    // The cloud tracer handles trace spans and OTel logs; only configure it
    // when at least one of those categories is enabled.
    if (!options.traces && !options.logs) {
      return;
    }

    this.#logger.debug(
      { url: observabilityBaseUrl },
      'configuring session recording (cloud tracer)',
    );
    this._recordingInitialized = true;
    await setupCloudTracer({
      roomId: this.job.room!.sid,
      jobId: this.job.id,
      observabilityUrl: observabilityBaseUrl,
      agentName: this.job.agentName,
      enableTraces: options.traces,
      enableLogs: options.logs,
      metadata: this._otelMetadata(options),
    });
  }

  /** @internal */
  _otelMetadata(options?: ResolvedRecordingOptions): Record<string, boolean | string> | undefined {
    const metadata: Record<string, boolean | string> = {};
    const simulation = this.simulationContext();
    if (simulation) {
      metadata[ATTRIBUTE_SIMULATION_ENABLED] = true;
      if (simulation.simulationRunId) {
        metadata[ATTRIBUTE_SIMULATION_RUN_ID] = simulation.simulationRunId;
      }
      if (simulation.simulationJobId) {
        metadata[ATTRIBUTE_SIMULATION_JOB_ID] = simulation.simulationJobId;
      }
    }
    if (this._redactionEnabled || options?.redaction) {
      metadata[ATTRIBUTE_REDACTION_ENABLED] = true;
    }
    return Object.keys(metadata).length > 0 ? metadata : undefined;
  }
}

export class JobProcess<UserData = Record<string, unknown>> {
  #pid = process.pid;
  userData = {} as UserData;

  get pid(): number {
    return this.#pid;
  }
}

/**
 * A request sent by the server to spawn a new agent job.
 *
 * @remarks
 * For most applications, this is best left to the default, which simply accepts the job and
 * handles the logic inside the entrypoint function. This class is useful for vetting which
 * requests should fill idle processes and which should be outright rejected.
 */
export class JobRequest {
  #job: proto.Job;
  #onReject: () => Promise<void>;
  #onAccept: (args: JobAcceptArguments) => Promise<void>;

  /** @internal */
  constructor(
    job: proto.Job,
    onReject: () => Promise<void>,
    onAccept: (args: JobAcceptArguments) => Promise<void>,
  ) {
    this.#job = job;
    this.#onReject = onReject;
    this.#onAccept = onAccept;
  }

  /** @returns The ID of the job, set by the LiveKit server */
  get id(): string {
    return this.#job.id;
  }

  /** @see {@link https://www.npmjs.com/package/@livekit/protocol | @livekit/protocol} */
  get job(): proto.Job {
    return this.#job;
  }

  /** @see {@link https://www.npmjs.com/package/@livekit/protocol | @livekit/protocol} */
  get room(): proto.Room | undefined {
    return this.#job.room;
  }

  /** @see {@link https://www.npmjs.com/package/@livekit/protocol | @livekit/protocol} */
  get publisher(): proto.ParticipantInfo | undefined {
    return this.#job.participant;
  }

  /** @returns The agent's name, as set in {@link WorkerOptions} */
  get agentName(): string {
    return this.#job.agentName;
  }

  /** Rejects the job. */
  async reject() {
    await this.#onReject();
  }

  /** Accepts the job, launching it on an idle child process. */
  async accept(name = '', identity = '', metadata = '', attributes?: { [key: string]: string }) {
    if (identity === '') identity = 'agent-' + this.id;

    this.#onAccept({ name, identity, metadata, attributes });
  }
}
