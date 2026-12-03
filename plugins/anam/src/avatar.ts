// SPDX-FileCopyrightText: 2025 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { getJobContext, log, voice } from '@livekit/agents';
import type { Room } from '@livekit/rtc-node';
import { TrackKind } from '@livekit/rtc-node';
import { AccessToken, type VideoGrant } from 'livekit-server-sdk';
import { AnamAPI } from './api.js';
import {
  type APIConnectOptions,
  AnamException,
  type PersonaConfig,
  type SessionOptions,
} from './types.js';

/** @public */
export async function mintAvatarJoinToken({
  roomName,
  avatarIdentity,
  publishOnBehalf,
  apiKey = process.env.LIVEKIT_API_KEY!,
  apiSecret = process.env.LIVEKIT_API_SECRET!,
  ttl = '60s',
}: {
  roomName: string;
  avatarIdentity: string;
  publishOnBehalf: string;
  apiKey?: string;
  apiSecret?: string;
  ttl?: string | number;
}): Promise<string> {
  const at = new AccessToken(apiKey, apiSecret);
  at.identity = avatarIdentity;
  at.name = 'Anam Avatar';
  at.kind = 'agent';
  at.ttl = ttl;
  at.attributes = { 'lk.publish_on_behalf': publishOnBehalf };

  at.addGrant({ roomJoin: true, room: roomName } as VideoGrant);
  return at.toJwt();
}

const AVATAR_IDENTITY = 'anam-avatar-agent';
const _AVATAR_NAME = 'anam-avatar-agent';

/** @public */
export class AvatarSession extends voice.AvatarSession {
  private sessionId?: string;

  constructor(
    private opts: {
      personaConfig: PersonaConfig;
      sessionOptions?: SessionOptions;
      apiUrl?: string;
      apiKey?: string;
      avatarParticipantIdentity?: string;
      avatarParticipantName?: string;
      connOptions?: APIConnectOptions;
    },
  ) {
    super();
  }

  override get avatarIdentity(): string {
    return this.opts.avatarParticipantIdentity ?? AVATAR_IDENTITY;
  }

  override get provider(): string {
    return 'anam';
  }

  async start(
    agentSession: voice.AgentSession,
    room: Room,
    params?: {
      livekitUrl?: string;
      livekitApiKey?: string;
      livekitApiSecret?: string;
    },
  ) {
    await super.start(agentSession, room);

    const logger = log().child({ module: 'AnamAvatar' });
    const apiKey = this.opts.apiKey ?? process.env.ANAM_API_KEY;
    if (!apiKey) throw new AnamException('ANAM_API_KEY is required');

    const apiUrl = this.opts.apiUrl ?? process.env.ANAM_API_URL;
    const livekitUrl = params?.livekitUrl ?? process.env.LIVEKIT_URL;
    const lkKey = params?.livekitApiKey ?? process.env.LIVEKIT_API_KEY;
    const lkSecret = params?.livekitApiSecret ?? process.env.LIVEKIT_API_SECRET;

    // in a job, a missing key and secret are left to createParticipantToken (token mode)
    const jobCtx = getJobContext(false);
    if (!livekitUrl || (!jobCtx && (!lkKey || !lkSecret))) {
      throw new AnamException('LIVEKIT_URL/API_KEY/API_SECRET must be set');
    }

    const localIdentity = (room.localParticipant && room.localParticipant.identity) || 'agent';

    logger.debug(
      {
        personaName: this.opts.personaConfig?.name,
        avatarId: this.opts.personaConfig?.avatarId,
        personaId: this.opts.personaConfig?.personaId,
        apiUrl: apiUrl ?? '(default https://api.anam.ai)',
        livekitUrl,
        avatarParticipantIdentity: this.opts.avatarParticipantIdentity ?? 'anam-avatar-agent',
        publishOnBehalf: localIdentity,
      },
      'starting Anam avatar session',
    );

    const jwt = jobCtx
      ? await jobCtx.createParticipantToken({
          identity: this.avatarIdentity,
          name: 'Anam Avatar',
          kind: 'agent',
          ttl: '60s',
          attributes: { 'lk.publish_on_behalf': localIdentity },
          grant: { roomJoin: true, room: room.name! },
          apiKey: lkKey,
          apiSecret: lkSecret,
        })
      : await mintAvatarJoinToken({
          roomName: room.name!,
          avatarIdentity: this.avatarIdentity,
          publishOnBehalf: localIdentity,
          apiKey: lkKey,
          apiSecret: lkSecret,
        });

    const anam = new AnamAPI(apiKey, apiUrl, this.opts.connOptions);
    logger.debug({ livekitUrl }, 'starting Anam engine session');

    const started = await anam.startSession({
      personaConfig: this.opts.personaConfig,
      livekitUrl,
      livekitToken: jwt,
      sessionOptions: this.opts.sessionOptions,
    });
    this.sessionId = started.sessionId;

    agentSession.output.audio = new voice.DataStreamAudioOutput({
      room,
      destinationIdentity: this.avatarIdentity,
      waitRemoteTrack: TrackKind.KIND_VIDEO,
      // Anam sends lk.playback_started once the avatar actually starts
      // speaking, so turn state follows real playout instead of the first
      // audio frame sent.
      waitPlaybackStart: true,
    });
  }
}
