// SPDX-FileCopyrightText: 2025 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  type APIConnectOptions,
  APIConnectionError,
  APIStatusError,
  DEFAULT_API_CONNECT_OPTIONS,
  type RoomInputOptions,
  type RoomOutputOptions,
  getJobContext,
  intervalForRetry,
  toSnakeCaseDeep,
  voice,
} from '@livekit/agents';
import type { Room } from '@livekit/rtc-node';
import { TrackKind } from '@livekit/rtc-node';
import type { VideoGrant } from 'livekit-server-sdk';
import { AccessToken } from 'livekit-server-sdk';
import { readFileSync } from 'node:fs';
import { extname } from 'node:path';
import { log } from './log.js';
import { MeetingAudioInput, streamMeetingRelay } from './meeting/audio.js';
import { MeetingChatRelay } from './meeting/chat.js';
import type { JoinMeetingResult } from './meeting/room.js';

const ATTRIBUTE_PUBLISH_ON_BEHALF = 'lk.publish_on_behalf';
const DEFAULT_API_URL = 'https://lemonslice.com/api/liveai/sessions';
const DEFAULT_AUDIO_SAMPLE_RATE = 24000;
const SUPPORTED_AUDIO_SAMPLE_RATES = [16000, 22050, 24000, 44100, 48000];
// New reference images are optimized the first time they're used, which can take just over 10s (the
// shared default). See
// https://lemonslice.com/docs/prompting-guide/avatar-image-tips#how-to-get-the-best-quality-avatars
const DEFAULT_CREATE_SESSION_TIMEOUT_MS = 45_000;
const AVATAR_AGENT_IDENTITY = 'lemonslice-avatar-agent';
const AVATAR_AGENT_NAME = 'lemonslice-avatar-agent';
const MEETING_BROADCAST_IDENTITY = 'lemonslice-meeting-broadcast';

/**
 * Exception thrown when there are errors with the LemonSlice API.
 */
export class LemonSliceException extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LemonSliceException';
  }
}

/**
 * Options for configuring an AvatarSession.
 */
export interface AvatarSessionOptions {
  /**
   * The ID of the LemonSlice agent to add to the session.
   * Exactly one of agentId, agentImageUrl, or agentImage must be provided.
   */
  agentId?: string | null;
  /**
   * The URL of the image to use as the agent's avatar.
   * Exactly one of agentId, agentImageUrl, or agentImage must be provided.
   */
  agentImageUrl?: string | null;
  /**
   * A local image file path or Buffer to upload as the agent's avatar.
   * Exactly one of agentId, agentImageUrl, or agentImage must be provided.
   */
  agentImage?: string | Buffer | null;
  /**
   * MIME type for the agentImage when provided as a Buffer (e.g. 'image/png').
   * Defaults to 'image/png'.
   */
  agentImageMimeType?: string;
  /**
   * A prompt that subtly influences the avatar's movements and expressions while responding.
   */
  agentPrompt?: string | null;
  /**
   * A prompt that subtly influences the avatar's movements and expressions while idle.
   */
  agentIdlePrompt?: string | null;
  /**
   * The idle timeout, in seconds. Defaults to 60 seconds.
   */
  idleTimeout?: number | null;
  /**
   * Sample rate of the audio sent to the avatar.
   * One of 16000, 22050, 24000, 44100 or 48000. Defaults to 24000.
   */
  audioSampleRate?: number;
  /**
   * The LemonSlice model to run the avatar on. Uses the default model when not set.
   */
  model?: string | null;
  /**
   * Additional payload fields to merge into the LemonSlice session creation request.
   */
  extraPayload?: Record<string, unknown> | null;
  /**
   * The LemonSlice API URL. Defaults to https://lemonslice.com/api/liveai/sessions
   * or LEMONSLICE_API_URL environment variable.
   */
  apiUrl?: string;
  /**
   * The LemonSlice API key. Can also be set via LEMONSLICE_API_KEY environment variable.
   */
  apiKey?: string;
  /**
   * The identity of the avatar participant in the room. Defaults to 'lemonslice-avatar-agent'.
   */
  avatarParticipantIdentity?: string;
  /**
   * The name of the avatar participant in the room. Defaults to 'lemonslice-avatar-agent'.
   */
  avatarParticipantName?: string;
  /**
   * Connection options for API requests. The timeout defaults to 45 seconds for creating a
   * session and 10 seconds for other requests.
   */
  connOptions?: APIConnectOptions;
}

/**
 * Options for starting an avatar session.
 */
export interface StartOptions {
  /**
   * LiveKit server URL. Falls back to LIVEKIT_URL environment variable.
   */
  livekitUrl?: string;
  /**
   * LiveKit API key. Falls back to LIVEKIT_API_KEY environment variable.
   */
  livekitApiKey?: string;
  /**
   * LiveKit API secret. Falls back to LIVEKIT_API_SECRET environment variable.
   */
  livekitApiSecret?: string;
}

export interface RoomOptions {
  inputOptions?: Partial<RoomInputOptions>;
  outputOptions?: Partial<RoomOutputOptions>;
}

/**
 * A LemonSlice avatar session.
 *
 * This class manages the connection between a LiveKit agent and a LemonSlice avatar,
 * routing agent audio output to the avatar for visual representation.
 *
 * @example
 * ```typescript
 * // Using an agent ID
 * const avatar = new AvatarSession({
 *   agentId: 'your-agent-id',
 *   apiKey: 'your-lemonslice-api-key',
 * });
 * await avatar.start(agentSession, room);
 *
 * // Using a custom avatar image
 * const avatar = new AvatarSession({
 *   agentImageUrl: 'your-image-url',
 *   apiKey: 'your-lemonslice-api-key',
 * });
 * await avatar.start(agentSession, room);
 * ```
 */
export class AvatarSession extends voice.AvatarSession {
  private agentId: string | null;
  private agentImageUrl: string | null;
  private agentImageBytes: Buffer | null;
  private agentImageMimeType: string;
  private agentPrompt: string | null;
  private agentIdlePrompt: string | null;
  private idleTimeout: number | null;
  private audioSampleRate: number;
  private model: string | null;
  private extraPayload: Record<string, unknown> | null;
  private apiUrl: string;
  private apiKey: string;
  private avatarParticipantIdentity: string;
  private avatarParticipantName: string;
  private connOptions: APIConnectOptions;
  private createSessionTimeoutMs: number;

  private agentSession: voice.AgentSession | null = null;
  private livekitUrl: string | null = null;
  private livekitApiKey: string | null = null;
  private livekitApiSecret: string | null = null;
  private livekitRoom: string | null = null;
  private meetingBotId: string | null = null;
  private meetingAudio: MeetingAudioInput | null = null;
  private meetingChat: MeetingChatRelay | null = null;
  private meetingRelayAbort: AbortController | null = null;
  private meetingRelayTask: Promise<void> | null = null;

  #sessionId: string | null = null;
  #logger = log();

  /**
   * Creates a new AvatarSession.
   *
   * @param options - Configuration options for the avatar session
   * @throws LemonSliceException if invalid agentId or agentImageUrl is provided, or if LemonSlice API key is not set
   */
  constructor(options: AvatarSessionOptions = {}) {
    super();
    this.agentId = options.agentId ?? null;
    this.agentImageUrl = options.agentImageUrl ?? null;

    const sourceCount = [this.agentId, this.agentImageUrl, options.agentImage].filter(
      Boolean,
    ).length;
    if (sourceCount === 0) {
      throw new LemonSliceException('Missing one of agentId, agentImageUrl, or agentImage');
    }
    if (sourceCount > 1) {
      throw new LemonSliceException(
        'Only one of agentId, agentImageUrl, or agentImage can be provided',
      );
    }

    this.agentImageMimeType = 'image/png';
    if (options.agentImage) {
      if (typeof options.agentImage === 'string') {
        this.agentImageMimeType = mimeTypeFromExtension(extname(options.agentImage));
        this.agentImageBytes = readFileSync(options.agentImage);
      } else {
        this.agentImageMimeType = options.agentImageMimeType ?? 'image/png';
        validateMimeType(this.agentImageMimeType);
        this.agentImageBytes = options.agentImage;
      }
    } else {
      this.agentImageBytes = null;
    }

    this.agentPrompt = options.agentPrompt ?? null;
    this.agentIdlePrompt = options.agentIdlePrompt ?? null;
    this.idleTimeout = options.idleTimeout ?? null;
    this.audioSampleRate = options.audioSampleRate ?? DEFAULT_AUDIO_SAMPLE_RATE;
    if (!SUPPORTED_AUDIO_SAMPLE_RATES.includes(this.audioSampleRate)) {
      throw new LemonSliceException(
        `Unsupported audioSampleRate ${this.audioSampleRate}. ` +
          `Supported rates: ${SUPPORTED_AUDIO_SAMPLE_RATES.join(', ')}`,
      );
    }
    this.model = options.model ?? null;
    this.extraPayload = options.extraPayload ?? null;

    this.apiUrl = options.apiUrl || process.env.LEMONSLICE_API_URL || DEFAULT_API_URL;
    this.apiKey = options.apiKey || process.env.LEMONSLICE_API_KEY || '';

    if (!this.apiKey) {
      throw new LemonSliceException(
        'The api_key must be set either by passing apiKey to the client or ' +
          'by setting the LEMONSLICE_API_KEY environment variable',
      );
    }

    this.avatarParticipantIdentity = options.avatarParticipantIdentity || AVATAR_AGENT_IDENTITY;
    this.avatarParticipantName = options.avatarParticipantName || AVATAR_AGENT_NAME;
    this.connOptions = options.connOptions || DEFAULT_API_CONNECT_OPTIONS;
    this.createSessionTimeoutMs =
      options.connOptions?.timeoutMs ?? DEFAULT_CREATE_SESSION_TIMEOUT_MS;
  }

  override get avatarIdentity(): string {
    return this.avatarParticipantIdentity;
  }

  override get provider(): string {
    return 'lemonslice';
  }

  /** The LemonSlice session ID, set after {@link start} completes. */
  get sessionId(): string | null {
    return this.#sessionId;
  }

  /**
   * Starts the avatar session and connects it to the agent.
   *
   * This method:
   * 1. Creates a LiveKit token for the avatar participant
   * 2. Calls the LemonSlice API to start the avatar session
   * 3. Configures the agent's audio output to stream to the avatar
   *
   * @param agentSession - The agent session to connect to the avatar
   * @param room - The LiveKit room where the avatar will join
   * @param options - Optional LiveKit credentials (falls back to environment variables)
   * @throws LemonSliceException if LiveKit credentials are not available or if the avatar session fails to start
   * @returns The session ID of the LemonSlice session
   */
  async start(
    agentSession: voice.AgentSession,
    room: Room,
    options: StartOptions = {},
  ): Promise<string> {
    await super.start(agentSession, room);

    const livekitUrl = options.livekitUrl || process.env.LIVEKIT_URL;
    const livekitApiKey = options.livekitApiKey || process.env.LIVEKIT_API_KEY;
    const livekitApiSecret = options.livekitApiSecret || process.env.LIVEKIT_API_SECRET;

    // in a job, a missing key and secret are left to createParticipantToken (token mode)
    const jobCtx = getJobContext(false);
    if (!livekitUrl || (!jobCtx && (!livekitApiKey || !livekitApiSecret))) {
      throw new LemonSliceException(
        'livekitUrl, livekitApiKey, and livekitApiSecret must be set ' +
          'by arguments or environment variables',
      );
    }

    this.agentSession = agentSession;
    this.livekitUrl = livekitUrl;
    this.livekitApiKey = livekitApiKey ?? null;
    this.livekitApiSecret = livekitApiSecret ?? null;
    this.livekitRoom = room.name ?? null;

    let localParticipantIdentity: string;
    let livekitSessionId: string | undefined;
    if (jobCtx) {
      localParticipantIdentity = jobCtx.agent?.identity || '';
      if (!localParticipantIdentity && room.localParticipant) {
        localParticipantIdentity = room.localParticipant.identity;
      }
      livekitSessionId = jobCtx.job.room?.sid;
    } else {
      if (!room.isConnected || !room.localParticipant) {
        throw new LemonSliceException('failed to get local participant identity');
      }
      localParticipantIdentity = room.localParticipant.identity;
    }

    if (!localParticipantIdentity) {
      throw new LemonSliceException('failed to get local participant identity');
    }

    let livekitToken: string;
    if (jobCtx) {
      livekitToken = await jobCtx.createParticipantToken({
        identity: this.avatarIdentity,
        name: this.avatarParticipantName,
        kind: 'agent',
        grant: { roomJoin: true, room: room.name },
        // allow the avatar agent to publish audio and video on behalf of your local agent
        attributes: { [ATTRIBUTE_PUBLISH_ON_BEHALF]: localParticipantIdentity },
        apiKey: livekitApiKey,
        apiSecret: livekitApiSecret,
      });
    } else {
      const at = new AccessToken(livekitApiKey, livekitApiSecret, {
        identity: this.avatarIdentity,
        name: this.avatarParticipantName,
      });
      at.kind = 'agent';

      at.addGrant({
        roomJoin: true,
        room: room.name,
      } as VideoGrant);

      // allow the avatar agent to publish audio and video on behalf of your local agent
      at.attributes = {
        [ATTRIBUTE_PUBLISH_ON_BEHALF]: localParticipantIdentity,
      };

      livekitToken = await at.toJwt();
    }

    this.#logger.debug('starting avatar session');
    const sessionId = await this.startAgent(livekitUrl, livekitToken, livekitSessionId);
    this.#sessionId = sessionId;

    agentSession.output.audio = new voice.DataStreamAudioOutput({
      room,
      destinationIdentity: this.avatarIdentity,
      sampleRate: this.audioSampleRate,
      waitRemoteTrack: TrackKind.KIND_VIDEO,
      waitPlaybackStart: true,
    });

    return sessionId;
  }

  /**
   * Send this avatar into an external video meeting.
   *
   * Supports Zoom, Google Meet, Microsoft Teams, and Webex. Call after start()
   * and before AgentSession.start().
   */
  async joinMeeting(
    meetingUrl: string,
    {
      botName,
      listenToMeetingChat = true,
    }: {
      botName?: string | null;
      listenToMeetingChat?: boolean;
    } = {},
  ): Promise<JoinMeetingResult> {
    if (!this.#sessionId || this.agentSession === null || !this.livekitUrl) {
      throw new LemonSliceException('call start() before joinMeeting()');
    }
    if (this.meetingBotId !== null) {
      throw new LemonSliceException('already joined a meeting; call leaveMeeting() first');
    }

    const broadcastToken = await this.mintBroadcastToken();
    const result = await this.callJoinMeeting(this.#sessionId, {
      meetingUrl,
      livekitUrl: this.livekitUrl,
      broadcastToken,
      botName,
    });
    this.meetingBotId = result.meetingBotId;

    const meetingAudio = new MeetingAudioInput();
    this.meetingAudio = meetingAudio;
    this.agentSession.input.audio = meetingAudio;

    const relayAbort = new AbortController();
    this.meetingRelayAbort = relayAbort;

    let chatSink: ((payload: string) => void) | undefined;
    if (listenToMeetingChat) {
      const chatRelay = new MeetingChatRelay(this.agentSession, { botName });
      chatRelay.start();
      this.meetingChat = chatRelay;
      chatSink = (payload) => chatRelay.submitJson(payload);
    }

    this.meetingRelayTask = streamMeetingRelay(
      result.websocketUrl,
      (payload) => {
        meetingAudio.submit(payload);
      },
      {
        stop: relayAbort.signal,
        chatSink,
      },
    );

    return result;
  }

  /** Leave the external meeting and stop the audio and chat relay. */
  async leaveMeeting(): Promise<void> {
    const meetingBotId = this.meetingBotId;
    const sessionId = this.#sessionId;
    if (!meetingBotId || !sessionId) {
      return;
    }
    this.meetingBotId = null;

    // Stop local meeting activity first: the remote leave call below retries
    // with backoff and must not keep audio/chat relays running meanwhile.
    const relayAbort = this.meetingRelayAbort;
    this.meetingRelayAbort = null;
    relayAbort?.abort();

    const relayTask = this.meetingRelayTask;
    this.meetingRelayTask = null;
    if (relayTask !== null) {
      await relayTask.catch(() => undefined);
    }

    const meetingChat = this.meetingChat;
    this.meetingChat = null;
    if (meetingChat !== null) {
      await meetingChat.aclose();
    }

    const meetingAudio = this.meetingAudio;
    this.meetingAudio = null;
    if (meetingAudio !== null) {
      if (this.agentSession?.input.audio === meetingAudio) {
        this.agentSession.input.audio = null;
      }
      await meetingAudio.close().catch(() => undefined);
    }

    try {
      await this.callLeaveMeeting(sessionId, meetingBotId);
    } catch (error) {
      this.#logger.warn({ error }, 'failed to leave meeting via LemonSlice API');
    }
  }

  /**
   * Return room I/O options for AgentSession.start().
   *
   * When joinMeeting() has been called, disables LiveKit room audio input and output.
   * Meeting audio is fed directly into STT instead.
   */
  roomOptions(options: RoomOptions = {}): RoomOptions {
    if (this.meetingBotId !== null) {
      return {
        inputOptions: { ...options.inputOptions, audioEnabled: false, closeOnDisconnect: false },
        outputOptions: { ...options.outputOptions, audioEnabled: false },
      };
    }
    return options;
  }

  override async aclose(): Promise<void> {
    try {
      await this.leaveMeeting();
    } finally {
      await super.aclose();
    }
  }

  private async startAgent(
    livekitUrl: string,
    livekitToken: string,
    livekitSessionId?: string,
  ): Promise<string> {
    for (let i = 0; i <= this.connOptions.maxRetry; i++) {
      try {
        const properties: Record<string, string> = {
          livekit_url: livekitUrl,
          livekit_token: livekitToken,
        };
        if (livekitSessionId) {
          properties.livekit_session_id = livekitSessionId;
        }

        const payload: Record<string, unknown> = {
          transport_type: 'livekit',
          properties,
        };

        if (this.agentId) {
          payload.agent_id = this.agentId;
        }

        if (this.agentImageUrl) {
          payload.agent_image_url = this.agentImageUrl;
        }

        if (this.agentPrompt) {
          payload.agent_prompt = this.agentPrompt;
        }

        if (this.agentIdlePrompt) {
          payload.agent_idle_prompt = this.agentIdlePrompt;
        }

        if (this.idleTimeout !== null) {
          payload.idle_timeout = this.idleTimeout;
        }

        payload.audio_sample_rate = this.audioSampleRate;

        if (this.model) {
          payload.model = this.model;
        }

        if (this.extraPayload) {
          const extra = toSnakeCaseDeep(this.extraPayload) as Record<string, unknown>;
          if ('audio_sample_rate' in extra) {
            this.#logger.warn(
              'extraPayload.audioSampleRate is ignored. Use the audioSampleRate option instead',
            );
            delete extra.audio_sample_rate;
          }
          Object.assign(payload, extra);
        }

        const headers: Record<string, string> = {
          'X-API-Key': this.apiKey,
        };
        let body: BodyInit;

        if (this.agentImageBytes) {
          const formData = new FormData();
          formData.append('payload', JSON.stringify(payload));
          formData.append(
            'image',
            new Blob([new Uint8Array(this.agentImageBytes)], { type: this.agentImageMimeType }),
            `image${extensionFromMimeType(this.agentImageMimeType)}`,
          );
          body = formData;
        } else {
          headers['Content-Type'] = 'application/json';
          body = JSON.stringify(payload);
        }

        const response = await fetch(this.apiUrl, {
          method: 'POST',
          headers,
          body,
          signal: AbortSignal.timeout(this.createSessionTimeoutMs),
        });

        if (!response.ok) {
          const text = await response.text();
          throw new APIStatusError({
            message: 'Server returned an error',
            options: { statusCode: response.status, body: { error: text } },
          });
        }
        const data = (await response.json()) as { session_id: string };
        return data.session_id;
      } catch (e) {
        if (e instanceof APIStatusError && !e.retryable) {
          throw e;
        }
        if (e instanceof APIConnectionError) {
          this.#logger.warn({ error: e }, 'failed to call lemonslice api');
        } else {
          this.#logger.error(
            {
              error: e,
              ...(e instanceof APIStatusError
                ? { statusCode: e.statusCode, retryable: e.retryable }
                : {}),
            },
            'failed to call lemonslice api',
          );
        }

        if (i <= this.connOptions.maxRetry - 1) {
          await new Promise((resolve) =>
            setTimeout(resolve, intervalForRetry(this.connOptions, i)),
          );
        }
      }
    }

    throw new APIConnectionError({
      message: 'Failed to start LemonSlice Avatar Session after all retries',
    });
  }

  private async callJoinMeeting(
    sessionId: string,
    {
      meetingUrl,
      livekitUrl,
      broadcastToken,
      botName,
    }: {
      meetingUrl: string;
      livekitUrl: string;
      broadcastToken: string;
      botName?: string | null;
    },
  ): Promise<JoinMeetingResult> {
    const payload: Record<string, unknown> = {
      session_id: sessionId,
      meeting_url: meetingUrl,
      livekit_url: livekitUrl,
      broadcast_token: broadcastToken,
    };
    if (botName?.trim()) {
      payload.bot_name = botName.trim();
    }

    const url = `${this.apiUrl.replace(/\/$/, '')}/${sessionId}/join-meeting`;
    const data = await this.postMeeting(url, payload);
    const websocketUrl = data.websocket_url;
    const meetingBotId = data.meeting_bot_id;
    if (typeof websocketUrl !== 'string' || !websocketUrl) {
      throw new LemonSliceException('join-meeting response missing websocket_url');
    }
    if (typeof meetingBotId !== 'string' || !meetingBotId) {
      throw new LemonSliceException('join-meeting response missing meeting_bot_id');
    }
    return { websocketUrl, meetingBotId };
  }

  private async callLeaveMeeting(sessionId: string, meetingBotId: string): Promise<void> {
    const url = `${this.apiUrl.replace(/\/$/, '')}/${sessionId}/leave-meeting`;
    await this.postMeeting(url, { meeting_bot_id: meetingBotId });
  }

  private async postMeeting(
    url: string,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    for (let i = 0; i <= this.connOptions.maxRetry; i++) {
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-API-Key': this.apiKey,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(this.connOptions.timeoutMs),
        });

        if (!response.ok) {
          const text = await response.text();
          throw new APIStatusError({
            message: 'Server returned an error',
            options: { statusCode: response.status, body: { error: text } },
          });
        }

        return (await response.json()) as Record<string, unknown>;
      } catch (e) {
        if (e instanceof APIStatusError && !e.retryable) {
          throw e;
        }
        if (e instanceof APIConnectionError) {
          this.#logger.warn({ error: e }, 'failed to call lemonslice api');
        } else {
          this.#logger.error(
            {
              error: e,
              ...(e instanceof APIStatusError
                ? { statusCode: e.statusCode, retryable: e.retryable }
                : {}),
            },
            'failed to call lemonslice api',
          );
        }

        if (i <= this.connOptions.maxRetry - 1) {
          await new Promise((resolve) =>
            setTimeout(resolve, intervalForRetry(this.connOptions, i)),
          );
        }
      }
    }

    throw new APIConnectionError({
      message: 'Failed to call LemonSlice API after all retries',
    });
  }

  private async mintBroadcastToken(): Promise<string> {
    if (!this.livekitRoom) {
      throw new LemonSliceException('call start() before joinMeeting()');
    }

    const grant = {
      roomJoin: true,
      room: this.livekitRoom,
      canSubscribe: true,
      canPublish: false,
      canPublishData: false,
    };
    const jobCtx = getJobContext(false);
    if (jobCtx) {
      return jobCtx.createParticipantToken({
        identity: MEETING_BROADCAST_IDENTITY,
        name: MEETING_BROADCAST_IDENTITY,
        ttl: '4h',
        grant,
        apiKey: this.livekitApiKey ?? undefined,
        apiSecret: this.livekitApiSecret ?? undefined,
      });
    }

    const at = new AccessToken(
      this.livekitApiKey ?? undefined,
      this.livekitApiSecret ?? undefined,
      {
        identity: MEETING_BROADCAST_IDENTITY,
        name: MEETING_BROADCAST_IDENTITY,
        ttl: '4h',
      },
    );

    at.addGrant(grant as VideoGrant);

    return at.toJwt();
  }
}

const MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

const SUPPORTED_MIME_TYPES = new Set(Object.values(MIME_TYPES));

function mimeTypeFromExtension(ext: string): string {
  const mime = MIME_TYPES[ext.toLowerCase()];
  if (!mime) {
    throw new LemonSliceException(
      `Unsupported image extension '${ext}'. Supported: ${Object.keys(MIME_TYPES).join(', ')}`,
    );
  }
  return mime;
}

function validateMimeType(mime: string): void {
  if (!SUPPORTED_MIME_TYPES.has(mime)) {
    throw new LemonSliceException(
      `Unsupported MIME type '${mime}'. Supported: ${[...SUPPORTED_MIME_TYPES].join(', ')}`,
    );
  }
}

function extensionFromMimeType(mime: string): string {
  for (const [ext, type] of Object.entries(MIME_TYPES)) {
    if (type === mime) return ext;
  }
  return '.png';
}
