// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  type APIConnectOptions,
  APIConnectionError,
  DEFAULT_API_CONNECT_OPTIONS,
  Future,
  getJobContext,
  shortuuid,
  stream as streamNs,
  voice,
} from '@livekit/agents';
import { type AudioFrame, AudioResampler, type Room } from '@livekit/rtc-node';
import type { VideoGrant } from 'livekit-server-sdk';
import { AccessToken } from 'livekit-server-sdk';
import { type RawData, WebSocket } from 'ws';
import { LiveAvatarAPI, LiveAvatarException, type VideoQuality } from './api.js';
import { log } from './log.js';

const ATTRIBUTE_PUBLISH_ON_BEHALF = 'lk.publish_on_behalf';
const SAMPLE_RATE = 24000;
const KEEP_ALIVE_INTERVAL_MS = 60_000;
const FIRST_CHUNK_THRESHOLD_MS = 600;
const SUBSEQUENT_CHUNK_THRESHOLD_MS = 1_000;
const AVATAR_AGENT_IDENTITY = 'liveavatar-avatar-agent';
const AVATAR_AGENT_NAME = 'liveavatar-avatar-agent';

/**
 * Options for configuring an AvatarSession.
 *
 * Ref: python livekit-plugins/livekit-plugins-liveavatar/livekit/plugins/liveavatar/avatar.py - 47-58 lines
 */
export interface AvatarSessionOptions {
  /** The LiveAvatar avatar id. Falls back to the `LIVEAVATAR_AVATAR_ID` env var. */
  avatarId?: string;
  /** Override the LiveAvatar API base URL. */
  apiUrl?: string;
  /** LiveAvatar API key. Falls back to the `LIVEAVATAR_API_KEY` env var. */
  apiKey?: string;
  /** When true, use the LiveAvatar sandbox (1 minute connection limit). */
  isSandbox?: boolean;
  /** Avatar video quality. When omitted, the LiveAvatar service decides. */
  videoQuality?: VideoQuality;
  /** Identity for the avatar participant. Defaults to `liveavatar-avatar-agent`. */
  avatarParticipantIdentity?: string;
  /** Display name for the avatar participant. Defaults to `liveavatar-avatar-agent`. */
  avatarParticipantName?: string;
  /** API retry/timeout options. */
  connOptions?: APIConnectOptions;
}

/**
 * Optional LiveKit credentials for {@link AvatarSession.start}; falls back to env vars.
 */
export interface StartOptions {
  livekitUrl?: string;
  livekitApiKey?: string;
  livekitApiSecret?: string;
}

/**
 * A LiveAvatar interactive avatar session.
 *
 * This class manages the connection between a LiveKit agent and a LiveAvatar avatar:
 * it brings up a LiveAvatar streaming session, opens the realtime websocket, captures
 * the agent's audio output, and forwards it (resampled, base64-encoded) to the avatar
 * service. Inbound websocket events drive playback start/finish notifications back into
 * the agent session so the speech handle can complete correctly.
 *
 * @example
 * ```typescript
 * const avatar = new AvatarSession({
 *   avatarId: 'your-avatar-id',
 *   apiKey: process.env.LIVEAVATAR_API_KEY,
 *   videoQuality: 'high',
 * });
 * await avatar.start(agentSession, room);
 * ```
 *
 * Ref: python livekit-plugins/livekit-plugins-liveavatar/livekit/plugins/liveavatar/avatar.py
 */
export class AvatarSession extends voice.AvatarSession {
  private avatarId: string | null;
  private apiUrl?: string;
  private apiKey: string;
  private isSandbox: boolean;
  private videoQuality: VideoQuality | null;
  private avatarParticipantIdentity: string;
  private avatarParticipantName: string;
  private connOptions: APIConnectOptions;

  private api: LiveAvatarAPI;
  private sessionId: string | null = null;
  private sessionToken: string | null = null;
  private wsUrl: string | null = null;

  private audioBuffer?: voice.QueueAudioOutput;
  private msgChannel?: streamNs.StreamChannel<Record<string, unknown>>;
  private msgChannelClosed = false;
  private mainTaskPromise?: Promise<void>;
  private agentSession?: voice.AgentSession;
  private room?: Room;
  private localParticipantIdentity = '';

  private audioResampler: AudioResampler | null = null;
  private resamplerInputRate: number | null = null;

  private audioPlaying = false;
  private avatarSpeaking = false;
  private avatarInterrupted = false;
  private playbackPosition = 0;
  private sessionConnectedFuture: Future<void> = new Future();
  private chunkInterrupted = false;
  // True while `forwardAudio` has consumed frames of a segment but not yet its
  // AudioSegmentEnd, i.e. a boundary for the current segment is still ahead.
  private forwardingSegment = false;
  private closing = false;

  #logger = log();

  constructor(options: AvatarSessionOptions = {}) {
    super();
    this.avatarId = options.avatarId ?? process.env.LIVEAVATAR_AVATAR_ID ?? null;
    this.apiUrl = options.apiUrl;
    this.apiKey = options.apiKey ?? process.env.LIVEAVATAR_API_KEY ?? '';
    this.isSandbox = options.isSandbox ?? false;
    this.videoQuality = options.videoQuality ?? null;
    this.avatarParticipantIdentity = options.avatarParticipantIdentity || AVATAR_AGENT_IDENTITY;
    this.avatarParticipantName = options.avatarParticipantName || AVATAR_AGENT_NAME;
    this.connOptions = options.connOptions || DEFAULT_API_CONNECT_OPTIONS;

    this.api = new LiveAvatarAPI({
      apiKey: this.apiKey,
      apiUrl: this.apiUrl,
      connOptions: this.connOptions,
    });
  }

  override get avatarIdentity(): string {
    return this.avatarParticipantIdentity;
  }

  override get provider(): string {
    return 'liveavatar';
  }

  /**
   * Start the avatar session and wire it into the agent session's audio output.
   *
   * Ref: python livekit-plugins/livekit-plugins-liveavatar/livekit/plugins/liveavatar/avatar.py - 89-178 lines
   */
  async start(
    agentSession: voice.AgentSession,
    room: Room,
    options: StartOptions = {},
  ): Promise<void> {
    await super.start(agentSession, room);

    this.agentSession = agentSession;
    this.room = room;

    const livekitUrl = options.livekitUrl || process.env.LIVEKIT_URL;
    const livekitApiKey = options.livekitApiKey || process.env.LIVEKIT_API_KEY;
    const livekitApiSecret = options.livekitApiSecret || process.env.LIVEKIT_API_SECRET;
    // in a job, a missing key and secret are left to createParticipantToken (token mode)
    const jobCtx = getJobContext(false);
    if (!livekitUrl || (!jobCtx && (!livekitApiKey || !livekitApiSecret))) {
      throw new LiveAvatarException(
        'livekit_url, livekit_api_key, and livekit_api_secret must be set',
      );
    }

    if (jobCtx) {
      this.localParticipantIdentity = jobCtx.agent?.identity || '';
      if (!this.localParticipantIdentity && room.localParticipant) {
        this.localParticipantIdentity = room.localParticipant.identity;
      }
    } else {
      if (!room.isConnected || !room.localParticipant) {
        throw new LiveAvatarException('failed to get local participant identity');
      }
      this.localParticipantIdentity = room.localParticipant.identity;
    }
    if (!this.localParticipantIdentity) {
      throw new LiveAvatarException('failed to get local participant identity');
    }

    let livekitToken: string;
    if (jobCtx) {
      livekitToken = await jobCtx.createParticipantToken({
        identity: this.avatarIdentity,
        name: this.avatarParticipantName,
        kind: 'agent',
        grant: {
          roomJoin: true,
          room: room.name,
          canPublish: true,
          canSubscribe: true,
          canPublishData: true,
          canUpdateOwnMetadata: true,
          canSubscribeMetrics: true,
        },
        attributes: { [ATTRIBUTE_PUBLISH_ON_BEHALF]: this.localParticipantIdentity },
        apiKey: livekitApiKey,
        apiSecret: livekitApiSecret,
      });
    } else {
      const at = new AccessToken(livekitApiKey, livekitApiSecret, {
        identity: this.avatarIdentity,
        name: this.avatarParticipantName,
      });
      at.kind = 'agent';
      at.attributes = { [ATTRIBUTE_PUBLISH_ON_BEHALF]: this.localParticipantIdentity };
      at.addGrant({
        roomJoin: true,
        room: room.name,
        canPublish: true,
        canSubscribe: true,
        canPublishData: true,
        canUpdateOwnMetadata: true,
        canSubscribeMetrics: true,
      } as VideoGrant);

      livekitToken = await at.toJwt();
    }

    if (!this.avatarId) {
      throw new LiveAvatarException('avatar_id must be set');
    }

    const sessionConfig = await this.api.createStreamingSession({
      livekitUrl,
      livekitToken,
      roomName: room.name ?? '',
      avatarId: this.avatarId,
      isSandbox: this.isSandbox,
      videoQuality: this.videoQuality,
    });
    this.sessionId = sessionConfig.data.session_id;
    this.sessionToken = sessionConfig.data.session_token;
    this.#logger.info({ sessionId: this.sessionId }, 'LiveAvatar session created');

    if (!this.sessionId || !this.sessionToken) {
      throw new LiveAvatarException('LiveAvatar session creation returned no session id/token');
    }

    const startData = await this.api.startStreamingSession(this.sessionId, this.sessionToken);
    this.wsUrl = startData.data.ws_url;
    this.#logger.info('LiveAvatar streaming session started');

    this.msgChannel = streamNs.createStreamChannel<Record<string, unknown>>();
    agentSession.on(voice.AgentSessionEventTypes.AgentStateChanged, (ev) => {
      if (ev.newState === 'idle') {
        this.sendEvent({ type: 'agent.stop_listening', event_id: shortuuid() });
      }
    });
    agentSession.on(voice.AgentSessionEventTypes.Close, () => {
      this.closeMsgChannel();
    });

    this.audioBuffer = new voice.QueueAudioOutput(SAMPLE_RATE);
    this.audioBuffer.on('clear_buffer', (ev: voice.QueueAudioOutputClearEvent) =>
      this.onClearBuffer(ev),
    );
    agentSession.output.audio = this.audioBuffer;

    // Spawn the main task with an attached error handler so a websocket open or
    // protocol failure does not surface as an unhandled rejection. The main task
    // itself handles its own cleanup in finally.
    this.mainTaskPromise = this.mainTask().catch((e) => {
      this.#logger.warn({ error: String(e) }, 'LiveAvatar main task failed');
    });
  }

  /**
   * Stop the avatar session, drain queues, and close the websocket.
   */
  async aclose(): Promise<void> {
    this.closing = true;
    this.closeMsgChannel();
    if (this.audioBuffer) {
      await this.audioBuffer.aclose();
    }
    if (this.mainTaskPromise) {
      try {
        await this.mainTaskPromise;
      } catch {
        // logged in mainTask
      }
    }
    await super.aclose();
  }

  /**
   * Send an event over the websocket message queue.
   *
   * Ref: python livekit-plugins/livekit-plugins-liveavatar/livekit/plugins/liveavatar/avatar.py - 207-209 lines
   */
  sendEvent(msg: Record<string, unknown>): void {
    if (!this.msgChannel || this.msgChannelClosed) return;
    void this.msgChannel.write(msg).catch(() => {
      // channel closed — drop the event
    });
  }

  private closeMsgChannel(): void {
    if (this.msgChannel && !this.msgChannelClosed) {
      this.msgChannelClosed = true;
      void this.msgChannel.close().catch(() => {
        // ignore double-close
      });
    }
  }

  /**
   * Ref: python livekit-plugins/livekit-plugins-liveavatar/livekit/plugins/liveavatar/avatar.py - 180-196 lines
   *
   * A segment owes exactly one `notifyPlaybackFinished`, and `wasCapturing`
   * alone does not tell us whether one is outstanding. The two flags each
   * cover one half of the window:
   *
   * 1. `wasCapturing` (set synchronously inside `QueueAudioOutput.clearBuffer`)
   *    covers an interrupt landing between `super.captureFrame` incrementing
   *    `playbackSegmentsCount` and `forwardAudio` consuming the frame. There
   *    `audioPlaying` is still false, and skipping the notify would leak the
   *    count and deadlock `waitForPlayout`.
   * 2. `audioPlaying` covers the common barge-in: `forwardAudio` ships the
   *    whole segment to LiveAvatar faster than real time, so `flush` clears
   *    `wasCapturing` seconds before the avatar stops talking. Gating on
   *    `wasCapturing` alone would return early here and never send
   *    `agent.interrupt`, letting the avatar talk over the user.
   *
   * `chunkInterrupted` is only set while the interrupted segment's
   * AudioSegmentEnd is still ahead of `forwardAudio`: either `wasCapturing`
   * (the clear writes it) or `forwardingSegment` (a `flush` already wrote it
   * but `forwardAudio` has not consumed it, so a residual chunk may still be
   * pending). Otherwise it would carry over and discard the first frame of
   * the *next* segment.
   */
  private onClearBuffer(ev: voice.QueueAudioOutputClearEvent): void {
    const wasPlaying = this.audioPlaying;
    this.audioPlaying = false;
    if (!ev.wasCapturing && !wasPlaying) {
      return;
    }
    if (ev.wasCapturing || this.forwardingSegment) {
      this.chunkInterrupted = true;
    }
    if (this.audioBuffer) {
      this.audioBuffer.notifyPlaybackFinished(this.playbackPosition, true);
      if (this.avatarSpeaking) {
        this.sendEvent({ type: 'agent.interrupt', event_id: shortuuid() });
      }
      this.playbackPosition = 0;
    }
  }

  /**
   * Resample frame to {@link SAMPLE_RATE} mono. Mirrors the lazy resampler swap
   * in the Python plugin: when the input rate changes we discard the old resampler.
   *
   * Ref: python livekit-plugins/livekit-plugins-liveavatar/livekit/plugins/liveavatar/avatar.py - 198-216 lines
   */
  private *resampleAudio(frame: AudioFrame): IterableIterator<AudioFrame> {
    if (this.audioResampler && this.resamplerInputRate !== frame.sampleRate) {
      this.audioResampler.close();
      this.audioResampler = null;
      this.resamplerInputRate = null;
    }
    if (!this.audioResampler && (frame.sampleRate !== SAMPLE_RATE || frame.channels !== 1)) {
      this.audioResampler = new AudioResampler(frame.sampleRate, SAMPLE_RATE, 1);
      this.resamplerInputRate = frame.sampleRate;
    }
    if (this.audioResampler) {
      yield* this.audioResampler.push(frame);
    } else {
      yield frame;
    }
  }

  /**
   * Main task: opens the websocket and runs forward/send/recv/keep-alive loops.
   *
   * Ref: python livekit-plugins/livekit-plugins-liveavatar/livekit/plugins/liveavatar/avatar.py - 218-308 lines
   */
  private async mainTask(): Promise<void> {
    if (!this.wsUrl) {
      throw new LiveAvatarException('ws_url not set');
    }

    let ws: WebSocket | null = null;
    let resetKeepAlive = () => {};
    const closingResolver = new Future<void>();

    try {
      // Open the websocket inside the guarded section so DNS/TLS/network failures
      // are routed through the same cleanup path as runtime errors.
      const wsRef = new WebSocket(this.wsUrl);
      await new Promise<void>((resolve, reject) => {
        wsRef.once('open', resolve);
        wsRef.once('error', reject);
      });
      ws = wsRef;

      const forwardAudio = async (): Promise<void> => {
        if (!this.audioBuffer) return;
        await this.sessionConnectedFuture.await;

        let chunkBuf: Uint8Array[] = [];
        let chunkDurationMs = 0;
        let isFirstChunk = true;
        // True between an interrupt and the next AudioSegmentEnd: drops any
        // frames that were already queued from the interrupted segment so
        // they don't bleed into the next segment's first chunk.
        let interruptDraining = false;

        const flushChunk = () => {
          if (chunkBuf.length === 0) return;
          const total = chunkBuf.reduce((acc, c) => acc + c.length, 0);
          const merged = new Uint8Array(total);
          let offset = 0;
          for (const c of chunkBuf) {
            merged.set(c, offset);
            offset += c.length;
          }
          const encoded = Buffer.from(merged).toString('base64');
          this.sendEvent({ type: 'agent.speak', event_id: shortuuid(), audio: encoded });
          this.playbackPosition += chunkDurationMs / 1000;
          chunkBuf = [];
          chunkDurationMs = 0;
          isFirstChunk = false;
        };

        const discardChunk = () => {
          chunkBuf = [];
          chunkDurationMs = 0;
          isFirstChunk = true;
        };

        const reader = this.audioBuffer.stream().getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (this.chunkInterrupted) {
              this.chunkInterrupted = false;
              discardChunk();
              interruptDraining = true;
            }

            if (value instanceof voice.AudioSegmentEnd) {
              // The interrupted segment has fully drained; resume normal
              // operation for the next segment.
              interruptDraining = false;
              this.forwardingSegment = false;
              flushChunk();
              this.sendEvent({ type: 'agent.speak_end', event_id: shortuuid() });
              this.sendEvent({ type: 'agent.start_listening', event_id: shortuuid() });
              isFirstChunk = true;
              continue;
            }

            if (interruptDraining) {
              // Drop any frame from the interrupted segment that was already
              // sitting in the channel; they would otherwise leak into the
              // next segment's audio.
              continue;
            }

            this.forwardingSegment = true;
            if (!this.audioPlaying) {
              this.audioPlaying = true;
            }
            for (const resampled of this.resampleAudio(value)) {
              chunkBuf.push(new Uint8Array(resampled.data.buffer));
              const frameDurationMs = (resampled.samplesPerChannel / resampled.sampleRate) * 1000;
              chunkDurationMs += frameDurationMs;
              const thresholdMs = isFirstChunk
                ? FIRST_CHUNK_THRESHOLD_MS
                : SUBSEQUENT_CHUNK_THRESHOLD_MS;
              if (chunkDurationMs >= thresholdMs) {
                flushChunk();
              }
            }
          }
        } finally {
          reader.releaseLock();
        }
      };

      const sendTask = async (): Promise<void> => {
        if (!this.msgChannel) return;
        const reader = this.msgChannel.stream().getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            try {
              wsRef.send(JSON.stringify(value));
              resetKeepAlive();
            } catch (e) {
              this.#logger.warn({ error: String(e) }, 'failed to send LiveAvatar event');
              break;
            }
          }
        } finally {
          reader.releaseLock();
          try {
            wsRef.close();
          } catch {
            // ignore
          }
          this.closing = true;
          closingResolver.resolve();
        }
      };

      const recvTask = async (): Promise<void> => {
        const queue: RawData[] = [];
        let waiter: ((m: RawData) => void) | null = null;

        wsRef.on('message', (data: RawData) => {
          if (waiter) {
            const w = waiter;
            waiter = null;
            w(data);
          } else {
            queue.push(data);
          }
        });
        const closedFuture = new Future<void>();
        wsRef.on('close', () => closedFuture.resolve());
        wsRef.on('error', () => closedFuture.resolve());

        const nextMessage = (): Promise<RawData | null> =>
          new Promise((resolve) => {
            if (queue.length > 0) {
              resolve(queue.shift()!);
              return;
            }
            waiter = (m: RawData) => resolve(m);
            void closedFuture.await.then(() => {
              if (waiter) {
                waiter = null;
                resolve(null);
              }
            });
          });

        while (true) {
          const msg = await nextMessage();
          if (msg === null) {
            if (this.closing) return;
            if (this.isSandbox) {
              this.#logger.warn('The LiveAvatar Sandbox connection surpassed the 1 minute limit');
              return;
            }
            throw new APIConnectionError({
              message: 'LiveAvatar connection closed unexpectedly.',
            });
          }
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(msg.toString()) as Record<string, unknown>;
          } catch {
            continue;
          }
          this.handleServerEvent(parsed);
        }
      };

      const keepAliveTask = async (): Promise<void> => {
        await this.sessionConnectedFuture.await;
        let timer: NodeJS.Timeout | null = null;
        const tick = () => {
          if (this.closing) return;
          this.sendEvent({ type: 'session.keep_alive', event_id: shortuuid() });
          timer = setTimeout(tick, KEEP_ALIVE_INTERVAL_MS);
        };
        timer = setTimeout(tick, KEEP_ALIVE_INTERVAL_MS);
        resetKeepAlive = () => {
          if (timer) clearTimeout(timer);
          if (!this.closing) {
            timer = setTimeout(tick, KEEP_ALIVE_INTERVAL_MS);
          }
        };
        await closingResolver.await;
        if (timer) clearTimeout(timer);
      };

      await Promise.race([forwardAudio(), sendTask(), recvTask(), keepAliveTask()]);
    } catch (e) {
      this.#logger.warn({ error: String(e) }, 'LiveAvatar main task error');
    } finally {
      this.closing = true;
      closingResolver.resolve();

      try {
        if (this.sessionId && this.sessionToken) {
          const data = await this.api.stopStreamingSession(this.sessionId, this.sessionToken);
          // Mirrors python livekit-plugins-liveavatar/.../avatar.py - 304 line
          if (data.code <= 200) {
            this.#logger.info({ sessionId: this.sessionId }, 'LiveAvatar session stopped');
          }
        }
      } catch (e) {
        this.#logger.warn({ error: String(e) }, 'Failed to stop LiveAvatar session');
      }

      if (this.audioBuffer) {
        await this.audioBuffer.aclose();
      }
      if (this.audioResampler) {
        try {
          this.audioResampler.close();
        } catch {
          // ignore
        }
        this.audioResampler = null;
      }
      if (ws) {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
    }
  }

  private handleServerEvent(event: Record<string, unknown>): void {
    const eventType = event.type;
    switch (eventType) {
      case 'session.state_updated':
        this.#logger.debug({ state: event.state }, 'LiveAvatar session state');
        if (event.state === 'connected' && !this.sessionConnectedFuture.done) {
          this.sessionConnectedFuture.resolve();
        }
        break;
      case 'agent.speak_interrupted':
        this.handleAgentSpeakInterrupted();
        break;
      case 'agent.speak_ended':
        this.handleAgentSpeakEnded();
        break;
      case 'agent.speak_started':
        this.handleAgentSpeakStarted();
        break;
      case 'agent.state_updated':
        this.handleAgentStateUpdated(event);
        break;
      case 'agent.audio_buffer_cleared':
        this.handleAgentSpeakInterrupted();
        break;
      case 'agent.audio_buffer_appended':
        // One ack per speak chunk, too frequent to log.
        break;
      case 'agent.audio_buffer_committed':
        // Command acknowledgement; playback follows speak_* / agent.state_updated.
        this.#logger.debug({ type: eventType }, `LiveAvatar ${eventType}`);
        break;
      case 'error':
        this.#logger.error({ 'lk.pii.error': event.error ?? event }, 'LiveAvatar error');
        break;
      case 'warning':
        this.#logger.warn({ 'lk.pii.warning': event.warning ?? event }, 'LiveAvatar warning');
        break;
      default:
        this.#logger.debug({ type: eventType }, 'Unhandled LiveAvatar event');
    }
  }

  private handleAgentStateUpdated(event: Record<string, unknown>): void {
    const newState = event.new_state ?? event.state;
    this.#logger.debug({ previousState: event.previous_state, newState }, 'LiveAvatar agent state');
    if (newState === 'talking') {
      this.handleAgentSpeakStarted();
    } else if ((newState === 'idle' || newState === 'listening') && this.avatarSpeaking) {
      this.handleAgentSpeakEnded();
    }
  }

  /**
   * Ref: python livekit-plugins/livekit-plugins-liveavatar/livekit/plugins/liveavatar/avatar.py - 310-311 lines
   */
  private handleAgentSpeakInterrupted(): void {
    this.avatarInterrupted = true;
  }

  /**
   * Ref: python livekit-plugins/livekit-plugins-liveavatar/livekit/plugins/liveavatar/avatar.py - 313-322 lines
   */
  private handleAgentSpeakEnded(): void {
    if (!this.avatarSpeaking && !this.audioPlaying) {
      return;
    }
    this.avatarSpeaking = false;
    if (!this.avatarInterrupted && this.audioBuffer) {
      this.audioBuffer.notifyPlaybackFinished(this.playbackPosition, false);
      this.playbackPosition = 0;
      this.audioPlaying = false;
    }
  }

  /**
   * Ref: python livekit-plugins/livekit-plugins-liveavatar/livekit/plugins/liveavatar/avatar.py - 324-327 lines
   */
  private handleAgentSpeakStarted(): void {
    const alreadySpeaking = this.avatarSpeaking;
    this.avatarSpeaking = true;
    if (!alreadySpeaking) {
      // only a new turn clears the latch; a redundant start would otherwise let
      // a second notifyPlaybackFinished through
      this.avatarInterrupted = false;
      this.audioBuffer?.notifyPlaybackStarted();
    }
  }
}
