// SPDX-FileCopyrightText: 2025 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { TextStreamReader } from '@livekit/rtc-node';
import {
  type AudioFrame,
  ConnectionState,
  DisconnectReason,
  type FrameProcessor,
  type NoiseCancellationOptions,
  type Participant,
  ParticipantKind,
  type RemoteParticipant,
  type Room,
  RoomEvent,
  TrackPublishOptions,
  TrackSource,
} from '@livekit/rtc-node';
import type { Context } from '@opentelemetry/api';
import type { WritableStreamDefaultWriter } from 'node:stream/web';
import { ATTRIBUTE_PUBLISH_ON_BEHALF, TOPIC_CHAT } from '../../constants.js';
import { type JobContext, getJobContext } from '../../job.js';
import { RealtimeModel } from '../../llm/index.js';
import { log } from '../../log.js';
import { IdentityTransform } from '../../stream/identity_transform.js';
import { participantAttributes, traceTypes, tracer } from '../../telemetry/index.js';
import { DEFAULT_API_CONNECT_OPTIONS } from '../../types.js';
import { Future, IdleTimeoutError, Task, waitForAbort, waitUntilTimeout } from '../../utils.js';
import { type AgentSession } from '../agent_session.js';
import {
  AgentSessionEventTypes,
  type AgentStateChangedEvent,
  type CloseEvent,
  CloseReason,
  type ConversationItemAddedEvent,
  type UserInputTranscribedEvent,
} from '../events.js';
import type { AudioOutput, TextOutput } from '../io.js';
import type { TextInputCallback } from '../remote_session.js';
import {
  TranscriptionSynchronizer,
  defaultTextSyncOptions,
} from '../transcription/synchronizer.js';
import { ParticipantAudioInputStream } from './_input.js';
import {
  ParalellTextOutput,
  ParticipantAudioOutput,
  ParticipantLegacyTranscriptionOutput,
  ParticipantTranscriptionOutput,
} from './_output.js';

export const DEFAULT_TEXT_INPUT_CALLBACK: TextInputCallback = (sess, ev) => {
  sess.interrupt();
  sess.generateReply({ userInput: ev.text });
};

export const DEFAULT_PARTICIPANT_KINDS: ParticipantKind[] = [
  ParticipantKind.CONNECTOR,
  ParticipantKind.SIP,
  ParticipantKind.STANDARD,
];

const CLOSE_ON_DISCONNECT_REASONS: DisconnectReason[] = [
  DisconnectReason.CLIENT_INITIATED,
  DisconnectReason.ROOM_DELETED,
  DisconnectReason.USER_REJECTED,
];

export interface RoomInputOptions {
  audioSampleRate: number;
  audioNumChannels: number;
  /** If not given, default to True. */
  textEnabled: boolean;
  /** If not given, default to True. */
  audioEnabled: boolean;
  /** If not given, default to False. */
  videoEnabled: boolean;
  /** The participant to link to. If not provided, link to the first participant.
    Can be overridden by the `participant` argument of RoomIO constructor or `set_participant`.
  */
  participantIdentity?: string;
  noiseCancellation?: NoiseCancellationOptions | FrameProcessor<AudioFrame>;
  textInputCallback?: TextInputCallback;
  /** Participant kinds accepted for auto subscription. If not provided,
    accept `DEFAULT_PARTICIPANT_KINDS`
  */
  participantKinds?: ParticipantKind[];
  /** Close the AgentSession if the linked participant disconnects with reasons in
    CLIENT_INITIATED, ROOM_DELETED, or USER_REJECTED.
  */
  closeOnDisconnect: boolean;
  /** Delete the room when the AgentSession is closed. Default to false. */
  deleteRoomOnClose: boolean;
}

export interface RoomOutputOptions {
  /** If not given, default to True. */
  transcriptionEnabled: boolean;
  /** If not given, default to True. */
  audioEnabled: boolean;
  audioSampleRate: number;
  audioNumChannels: number;
  /** False to disable transcription synchronization with audio output.
    Otherwise, transcription is emitted as quickly as available.
  */
  syncTranscription: boolean;
  /** The name of the audio track to publish. If not provided, default to "roomio_audio".
   */
  audioPublishOptions: TrackPublishOptions;
  /** Maximum queue size in milliseconds for the audio output buffer.
    When TTS generates audio faster than real-time, a larger queue prevents
    early frames from being discarded by the ring buffer.
    Defaults to 200ms, matching Python. Set a larger value if a bursty TTS
    provider needs a larger prebuffer.
  */
  queueSizeMs?: number;
  /** Send the transcription as a JSON dict for each chunk on the `lk.transcription`
    datastream topic, including `start_time`/`end_time` timestamps if the chunk is a
    TimedString. Each JSON object is suffixed with a newline so clients can parse the
    stream line-by-line.
  */
  jsonFormat: boolean;
}

const DEFAULT_ROOM_INPUT_OPTIONS: RoomInputOptions = {
  audioSampleRate: 24000,
  audioNumChannels: 1,
  textEnabled: true,
  audioEnabled: true,
  videoEnabled: false,
  textInputCallback: DEFAULT_TEXT_INPUT_CALLBACK,
  closeOnDisconnect: true,
  deleteRoomOnClose: false,
};

const DEFAULT_ROOM_OUTPUT_OPTIONS: RoomOutputOptions = {
  audioSampleRate: 24000,
  audioNumChannels: 1,
  transcriptionEnabled: true,
  audioEnabled: true,
  syncTranscription: true,
  audioPublishOptions: new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }),
  queueSizeMs: 200,
  jsonFormat: false,
};

export class RoomIO {
  private agentSession: AgentSession;
  private room: Room;
  private inputOptions: RoomInputOptions;
  private outputOptions: RoomOutputOptions;

  private audioInput?: ParticipantAudioInputStream;
  private participantAudioOutput?: ParticipantAudioOutput;
  private externalAudioOutput?: AudioOutput;
  private userTranscriptOutput?: ParalellTextOutput;
  private agentTranscriptOutput?: ParalellTextOutput;
  private transcriptionSynchronizer?: TranscriptionSynchronizer;
  private participantIdentity: string | null = null;
  private textStreamHandlerRegistered = false;

  private participantAvailableFuture: Future<RemoteParticipant> = new Future();
  private roomConnectedFuture: Future<void> = new Future();

  // Use stream API for transcript queue
  private userTranscriptStream = new IdentityTransform<UserInputTranscribedEvent>();
  private userTranscriptWriter: WritableStreamDefaultWriter<UserInputTranscribedEvent>;
  private forwardUserTranscriptTask?: Task<void>;
  private initTask?: Task<void>;
  private readonly fallbackAudioOutputStartTasks = new Set<Task<void>>();
  private participantAudioOutputStarted = false;
  private closing = false;
  private deleteRoomTask?: Task<void>;
  private jobContext?: JobContext;
  // parent for the startup spans (wait_for_participant, wait_for_audio_track,
  // publish_audio_output); never made current, since the tasks started here live on
  private startTraceContext?: Context;

  private logger = log();

  constructor({
    agentSession,
    room,
    participant = null,
    inputOptions,
    outputOptions,
  }: {
    agentSession: AgentSession;
    room: Room;
    participant?: RemoteParticipant | string | null;
    inputOptions?: Partial<RoomInputOptions>;
    outputOptions?: Partial<RoomOutputOptions>;
  }) {
    this.agentSession = agentSession;
    this.room = room;
    this.inputOptions = { ...DEFAULT_ROOM_INPUT_OPTIONS, ...inputOptions };
    this.outputOptions = { ...DEFAULT_ROOM_OUTPUT_OPTIONS, ...outputOptions };
    this.userTranscriptWriter = this.userTranscriptStream.writable.getWriter();
    this.jobContext = getJobContext(false);

    this.participantIdentity = participant
      ? typeof participant === 'string'
        ? participant
        : participant.identity
      : this.inputOptions.participantIdentity ?? null;
  }
  private async init(signal: AbortSignal): Promise<void> {
    await Promise.race([this.roomConnectedFuture.await, waitForAbort(signal)]);
    if (signal.aborted) {
      return;
    }

    for (const participant of this.room.remoteParticipants.values()) {
      this.onParticipantConnected(participant);
    }
    if (signal.aborted) {
      return;
    }

    const participant = await tracer.detachedSpan(
      async (span) => {
        const found = await Promise.race([
          this.participantAvailableFuture.await,
          waitForAbort(signal),
        ]);
        if (found) span.setAttributes(participantAttributes(found));
        return found;
      },
      {
        name: 'wait_for_participant',
        context: this.startTraceContext,
        attributes: {
          [traceTypes.ATTR_ROOM_IO_PARTICIPANT_FILTER]: this.participantIdentity !== null,
        },
      },
    );

    if (!participant) {
      return;
    }

    // the initial track wait belongs to the startup bar; later participant switches don't
    this.audioInput?.setTraceContext(this.startTraceContext);
    try {
      this.setParticipant(participant.identity);
    } finally {
      this.audioInput?.setTraceContext(undefined);
    }

    // init agent outputs
    this.updateTranscriptionOutput({
      output: this.agentTranscriptOutput,
      participant: this.room.localParticipant?.identity ?? null,
    });

    if (this.participantAudioOutput && !this.participantAudioOutputStarted) {
      this.participantAudioOutputStarted = true;
      await this.participantAudioOutput.start(signal, this.startTraceContext);
    }
    this.startTraceContext = undefined;
  }

  private async startFallbackAudioOutput(
    output: ParticipantAudioOutput,
    signal: AbortSignal,
  ): Promise<void> {
    let failed = false;
    try {
      if (!this.room.isConnected) {
        await Promise.race([this.roomConnectedFuture.await, waitForAbort(signal)]);
      }
      if (signal.aborted || this.closing || this.agentSession._closing) {
        failed = true;
        return;
      }
      await output.start(signal);
    } catch (error) {
      failed = true;
      if (!signal.aborted && !this.closing) {
        this.logger.error({ error }, 'failed to publish fallback participant audio output');
      }
    } finally {
      if (failed) {
        if (this.participantAudioOutput === output) {
          this.participantAudioOutput = undefined;
          this.participantAudioOutputStarted = false;
        }
        await output.close().catch(() => undefined);
      }
    }
  }

  private onConnectionStateChanged = (state: ConnectionState) => {
    this.logger.debug({ state }, 'connection state changed');
    this.agentSession._addSessionEvent?.('connection_state_changed', {
      [traceTypes.ATTR_CONNECTION_STATE]: ConnectionState[state] ?? String(state),
    });
    if (
      state === ConnectionState.CONN_CONNECTED &&
      this.room.isConnected &&
      !this.roomConnectedFuture.done
    ) {
      this.roomConnectedFuture.resolve();
    }
  };

  private onParticipantConnected = (participant: RemoteParticipant) => {
    if (this.participantAvailableFuture.done) {
      return;
    }

    if (this.participantIdentity) {
      if (participant.identity !== this.participantIdentity) {
        return;
      }
    } else if (
      // otherwise, skip participants that are marked as publishing for this agent
      participant.attributes?.[ATTRIBUTE_PUBLISH_ON_BEHALF] === this.room.localParticipant?.identity
    ) {
      return;
    }

    const acceptedKinds = this.inputOptions.participantKinds ?? DEFAULT_PARTICIPANT_KINDS;
    if (participant.info.kind !== undefined && !acceptedKinds.includes(participant.info.kind)) {
      return;
    }

    this.participantAvailableFuture.resolve(participant);
    this.agentSession._onRoomIOParticipantLinked(participant);
  };

  private onParticipantDisconnected = (participant: RemoteParticipant) => {
    if (participant.identity !== this.participantIdentity) {
      return;
    }
    this.agentSession._addSessionEvent?.('participant_disconnected', {
      ...(participantAttributes(participant) as Record<string, string>),
      [traceTypes.ATTR_DISCONNECT_REASON]:
        DisconnectReason[participant.disconnectReason ?? DisconnectReason.UNKNOWN_REASON] ??
        'UNKNOWN_REASON',
    });
    this.participantAvailableFuture = new Future<RemoteParticipant>();
    if (
      this.inputOptions.closeOnDisconnect &&
      participant.disconnectReason &&
      CLOSE_ON_DISCONNECT_REASONS.includes(participant.disconnectReason)
    ) {
      this.logger.info(
        {
          participantIdentity: participant.identity,
          reason: DisconnectReason[participant.disconnectReason],
          hint: 'set closeOnDisconnect to false to keep the session open',
        },
        'closing AgentSession because the participant disconnected',
      );
      this.agentSession._closeSoon({
        reason: CloseReason.PARTICIPANT_DISCONNECTED,
      });
    }
  };

  private onUserInputTranscribed = (ev: UserInputTranscribedEvent) => {
    this.userTranscriptWriter.write(ev).catch((error) => {
      this.logger.error({ error }, 'failed to write transcript event to stream');
    });
  };

  private onConversationItemAdded = (ev: ConversationItemAddedEvent) => {
    if (ev.item.type !== 'agent_handoff' || !this.transcriptionSynchronizer) {
      return;
    }
    const sessionLlm = this.agentSession.currentAgent?.llm ?? this.agentSession.llm;
    const nativeTranscriptSync =
      sessionLlm instanceof RealtimeModel && !!sessionLlm.capabilities.nativeTranscriptSync;
    this.transcriptionSynchronizer.enabled = !nativeTranscriptSync;
  };

  private onAgentSessionClose = (ev: CloseEvent) => {
    if (!this.inputOptions.deleteRoomOnClose || this.deleteRoomTask) {
      return;
    }

    let jobContext = this.jobContext;
    if (!jobContext) {
      jobContext = getJobContext(false);
    }
    if (!jobContext) {
      return;
    }
    if (jobContext.simulationContext() && jobContext.room === this.room) {
      // the simulator asks for onSimulationEnd over this room after the session closes; the
      // job deletes it only once that wait is over
      const roomName = this.room.name;
      const jobCtx = jobContext;
      jobCtx.addShutdownCallback(async () => {
        await jobCtx.deleteRoom(roomName);
      });
      jobCtx.shutdown(String(ev.reason));
      return;
    }
    this.logger.info(
      { roomName: this.room.name, hint: 'set deleteRoomOnClose to false to keep the room' },
      'deleting room as AgentSession closes',
    );

    const deleteRoomTask = Task.from(async () => {
      await jobContext.deleteRoom(this.room.name);
    });

    this.deleteRoomTask = deleteRoomTask;
    deleteRoomTask.addDoneCallback(() => {
      if (this.deleteRoomTask === deleteRoomTask) {
        this.deleteRoomTask = undefined;
      }
    });
  };

  private onAgentStateChanged = (ev: AgentStateChangedEvent) => {
    if (this.room.isConnected && this.room.localParticipant) {
      this.room.localParticipant
        .setAttributes({
          [`lk.agent.state`]: ev.newState,
        })
        .catch((error) => {
          this.logger.error({ error }, 'failed to update agent state attributes');
        });
    }
  };

  private onUserTextInput = (reader: TextStreamReader, participantInfo: { identity: string }) => {
    if (this.participantIdentity && participantInfo.identity !== this.participantIdentity) {
      return;
    }

    const participant = this.room.remoteParticipants.get(participantInfo.identity);
    if (!participant) {
      this.logger.warn('participant not found, ignoring text input');
      return;
    }

    const readText = async () => {
      const text = await reader.readAll();

      const textInputResult = this.inputOptions.textInputCallback!(this.agentSession, {
        text,
        info: reader.info,
        participantIdentity: participantInfo.identity,
      });

      // check if callback is a Promise
      if (textInputResult instanceof Promise) {
        await textInputResult;
      }
    };

    readText().catch((error) => {
      this.logger.error({ error }, 'error reading text input');
    });
  };

  private async forwardUserTranscript(signal: AbortSignal): Promise<void> {
    const reader = this.userTranscriptStream.readable.getReader();
    try {
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;

        const event = value;
        // IMPORTANT: need to await here to avoid race condition
        await this.userTranscriptOutput?.captureText(event.transcript);
        if (event.isFinal) {
          this.userTranscriptOutput?.flush();
        }
      }
    } catch (error) {
      this.logger.error({ error }, 'error processing transcript stream');
    }
  }

  private createTranscriptionOutput(options: {
    isDeltaStream: boolean;
    participant: Participant | string | null;
  }) {
    // markup only ever reaches these sinks once expressive has injected its guide; until
    // then they publish the agent's text verbatim
    const expressiveEnabled = () => this.agentSession._expressiveEverActive;
    return new ParalellTextOutput([
      new ParticipantLegacyTranscriptionOutput(
        this.room,
        options.isDeltaStream,
        options.participant,
        { expressiveEnabled },
      ),
      new ParticipantTranscriptionOutput(this.room, options.isDeltaStream, options.participant, {
        jsonFormat: this.outputOptions.jsonFormat,
        expressiveEnabled,
      }),
    ]);
  }

  private updateTranscriptionOutput({
    output,
    participant,
  }: {
    output?: ParalellTextOutput;
    participant: string | null;
  }) {
    if (!output) {
      return;
    }

    for (const sink of output._sinks) {
      if (
        sink instanceof ParticipantLegacyTranscriptionOutput ||
        sink instanceof ParticipantTranscriptionOutput
      ) {
        sink.setParticipant(participant);
      }
    }
  }

  get audioOutput(): AudioOutput | undefined {
    if (!this.transcriptionSynchronizer) {
      return this.participantAudioOutput ?? this.externalAudioOutput;
    }

    return this.transcriptionSynchronizer.audioOutput;
  }

  get transcriptionOutput(): TextOutput | undefined {
    if (!this.transcriptionSynchronizer) {
      return this.agentTranscriptOutput;
    }

    return this.transcriptionSynchronizer.textOutput;
  }

  get isParticipantAvailable(): boolean {
    return this.participantAvailableFuture.done;
  }

  get rtcRoom(): Room {
    return this.room;
  }

  /** @internal Resolves once room I/O links a participant. */
  _waitForLinkedParticipant(): Promise<RemoteParticipant> {
    return this.participantAvailableFuture.await;
  }

  /**
   * Ensures a RoomIO-owned participant audio output exists and starts publishing using
   * this RoomIO's output options. Returns `undefined` when audio output is disabled or
   * when RoomIO / AgentSession is closing.
   * @internal
   */
  _ensureParticipantAudioOutput(): AudioOutput | undefined {
    if (this.closing || this.agentSession._closing || !this.outputOptions.audioEnabled) {
      return undefined;
    }

    if (this.participantAudioOutput) {
      return this.participantAudioOutput;
    }

    const output = new ParticipantAudioOutput(this.room, {
      sampleRate: this.outputOptions.audioSampleRate,
      numChannels: this.outputOptions.audioNumChannels,
      trackPublishOptions: this.outputOptions.audioPublishOptions,
      queueSizeMs: this.outputOptions.queueSizeMs,
    });
    this.participantAudioOutput = output;
    this.participantAudioOutputStarted = true;
    const startTask = Task.from((controller) =>
      this.startFallbackAudioOutput(output, controller.signal),
    );
    this.fallbackAudioOutputStartTasks.add(startTask);
    startTask.addDoneCallback(() => {
      this.fallbackAudioOutputStartTasks.delete(startTask);
    });
    return output;
  }

  get linkedParticipant(): RemoteParticipant | undefined {
    if (!this.isParticipantAvailable) {
      return undefined;
    }

    return this.participantAvailableFuture.result;
  }

  get localParticipant(): Participant | undefined {
    return this.room.localParticipant ?? undefined;
  }

  /** Switch to a different participant */
  setParticipant(participantIdentity: string | null) {
    this.logger.debug({ participantIdentity }, 'setting participant');
    if (participantIdentity === null) {
      this.unsetParticipant();
      return;
    }

    if (this.participantIdentity !== participantIdentity) {
      this.participantAvailableFuture = new Future<RemoteParticipant>();

      // check if new participant is already connected
      for (const participant of this.room.remoteParticipants.values()) {
        if (participant.identity === participantIdentity) {
          this.participantAvailableFuture.resolve(participant);
          break;
        }
      }
    }

    // update participant identity and handlers
    this.participantIdentity = participantIdentity;
    this.audioInput?.setParticipant(participantIdentity);
    this.updateTranscriptionOutput({
      output: this.userTranscriptOutput,
      participant: participantIdentity,
    });
  }

  unsetParticipant() {
    this.participantIdentity = null;
    this.participantAvailableFuture = new Future<RemoteParticipant>();
    this.audioInput?.setParticipant(null);
    this.updateTranscriptionOutput({
      output: this.userTranscriptOutput,
      participant: null,
    });
  }

  /**
   * `traceContext` is the parent for the startup spans (`wait_for_participant`,
   * `wait_for_audio_track`, `publish_audio_output`); it is never made current here, since the
   * tasks started below live for the whole session.
   */
  start(traceContext?: Context) {
    this.startTraceContext = traceContext;
    // -- create inputs --

    if (this.inputOptions.textEnabled) {
      try {
        this.room.registerTextStreamHandler(TOPIC_CHAT, this.onUserTextInput);
        this.textStreamHandlerRegistered = true;
      } catch (error) {
        if (this.inputOptions.textEnabled) {
          this.logger.warn(
            { topic: TOPIC_CHAT },
            'text stream handler already exists; skipping registration',
          );
        }
      }
    }

    // if the user pre-set an input, keep it instead of creating (and later attaching) our own
    const externalAudioInput = this.agentSession.input.audio ?? undefined;
    if (this.inputOptions.audioEnabled && !externalAudioInput) {
      this.audioInput = new ParticipantAudioInputStream({
        room: this.room,
        sampleRate: this.inputOptions.audioSampleRate,
        numChannels: this.inputOptions.audioNumChannels,
        noiseCancellation: this.inputOptions.noiseCancellation,
      });
      // a later participant switch waits for its track under the session, not the startup bar
      this.audioInput.setDefaultTraceContext(this.agentSession.rootSpanContext);
    }

    // -- create outputs --
    this.externalAudioOutput = this.agentSession.output.audio ?? undefined;
    if (this.outputOptions.audioEnabled && !this.externalAudioOutput) {
      this.participantAudioOutput = new ParticipantAudioOutput(this.room, {
        sampleRate: this.outputOptions.audioSampleRate,
        numChannels: this.outputOptions.audioNumChannels,
        trackPublishOptions: this.outputOptions.audioPublishOptions,
        queueSizeMs: this.outputOptions.queueSizeMs,
      });
    }
    // if the user pre-set a transcription output, keep it: skip the room transcription
    // outputs and the transcript synchronizer entirely (matches the python implementation,
    // where a pre-set output disables RoomIO's text output)
    const externalTranscriptionOutput = this.agentSession.output.transcription ?? undefined;
    if (this.outputOptions.transcriptionEnabled && !externalTranscriptionOutput) {
      this.userTranscriptOutput = this.createTranscriptionOutput({
        isDeltaStream: false,
        participant: this.participantIdentity,
      });
      // Start the transcript forwarding
      this.forwardUserTranscriptTask = Task.from((controller) =>
        this.forwardUserTranscript(controller.signal),
      );
      this.agentTranscriptOutput = this.createTranscriptionOutput({
        isDeltaStream: true,
        participant: null,
      });

      const audioOutput = this.participantAudioOutput ?? this.externalAudioOutput;
      if (this.outputOptions.syncTranscription && audioOutput) {
        const sessionLlm = this.agentSession.currentAgent?.llm ?? this.agentSession.llm;
        const nativeTranscriptSync =
          sessionLlm instanceof RealtimeModel && !!sessionLlm.capabilities.nativeTranscriptSync;
        this.transcriptionSynchronizer = new TranscriptionSynchronizer(
          audioOutput,
          this.agentTranscriptOutput,
          {
            ...defaultTextSyncOptions,
            enabled: !nativeTranscriptSync,
            expressiveEnabled: () => this.agentSession._expressiveEverActive,
          },
        );
      }
    }

    // -- set the room event handlers --
    this.room.on(RoomEvent.ParticipantConnected, this.onParticipantConnected);
    this.room.on(RoomEvent.ConnectionStateChanged, this.onConnectionStateChanged);
    this.room.on(RoomEvent.ParticipantDisconnected, this.onParticipantDisconnected);
    if (this.room.isConnected) {
      this.onConnectionStateChanged(ConnectionState.CONN_CONNECTED);
    }

    this.initTask = Task.from((controller) => this.init(controller.signal));

    // attach the agent to the session
    if (this.audioInput) {
      this.agentSession.input.audio = this.audioInput;
    }
    if (this.audioOutput) {
      this.agentSession.output.audio = this.audioOutput;
    }
    if (this.transcriptionOutput) {
      this.agentSession.output.transcription = this.transcriptionOutput;
    }

    this.agentSession.on(AgentSessionEventTypes.AgentStateChanged, this.onAgentStateChanged);
    this.agentSession.on(AgentSessionEventTypes.UserInputTranscribed, this.onUserInputTranscribed);
    this.agentSession.on(AgentSessionEventTypes.Close, this.onAgentSessionClose);
    this.agentSession.on(
      AgentSessionEventTypes.ConversationItemAdded,
      this.onConversationItemAdded,
    );
  }

  async close() {
    this.closing = true;
    this.room.off(RoomEvent.ParticipantConnected, this.onParticipantConnected);
    this.room.off(RoomEvent.ConnectionStateChanged, this.onConnectionStateChanged);
    this.room.off(RoomEvent.ParticipantDisconnected, this.onParticipantDisconnected);
    this.agentSession.off(AgentSessionEventTypes.UserInputTranscribed, this.onUserInputTranscribed);
    this.agentSession.off(AgentSessionEventTypes.AgentStateChanged, this.onAgentStateChanged);
    this.agentSession.off(AgentSessionEventTypes.Close, this.onAgentSessionClose);
    this.agentSession.off(
      AgentSessionEventTypes.ConversationItemAdded,
      this.onConversationItemAdded,
    );

    if (this.textStreamHandlerRegistered) {
      this.room.unregisterTextStreamHandler(TOPIC_CHAT);
      this.textStreamHandlerRegistered = false;
    }

    await this.initTask?.cancelAndWait();
    await Promise.allSettled(
      Array.from(this.fallbackAudioOutputStartTasks, (task) => task.cancelAndWait()),
    );

    // Close stream FIRST so reader.read() in forwardUserTranscript can exit.
    // Writer may already be closed or errored if a concurrent write failed
    // during session teardown (e.g. speech interruption race). Safe to ignore.
    try {
      await this.userTranscriptWriter.close();
    } catch (e) {
      this.logger.debug({ error: e }, 'userTranscriptWriter already closed or errored');
    }
    await this.forwardUserTranscriptTask?.cancelAndWait();

    await this.audioInput?.close();
    await this.participantAudioOutput?.close();
    await this.transcriptionSynchronizer?.close();

    if (this.deleteRoomTask) {
      try {
        await waitUntilTimeout(this.deleteRoomTask.result, DEFAULT_API_CONNECT_OPTIONS.timeoutMs);
      } catch (error) {
        if (!(error instanceof IdleTimeoutError)) {
          throw error;
        }
        this.logger.warn({ roomName: this.room.name }, 'automatic room deletion timed out');
      }
    }
  }
}
