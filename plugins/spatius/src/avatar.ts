// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { getJobContext, llm, log, voice } from '@livekit/agents';
import type { Room } from '@livekit/rtc-node';
import {
  type PrismSession,
  SpectrumSession,
  newPrismSession,
  newSpectrumSession,
  prewarm as prewarmSdk,
} from '@spatius/server-sdk';
import { AccessToken, TrackSource } from 'livekit-server-sdk';
import { SpatiusAudioOutput } from './output.js';

const OPUS_SAMPLE_RATES = new Set([8000, 12000, 16000, 24000, 48000]);

/** @public */
export interface AvatarSessionOptions {
  model?: 'prism' | 'spectrum';
  apiKey?: string;
  appId?: string;
  avatarId?: string;
  region?: string;
  consoleEndpointUrl?: string;
  ingressEndpointUrl?: string;
  avatarParticipantIdentity?: string;
  avatarParticipantName?: string;
  /** Worker idle timeout in seconds. Zero disables it. */
  idleTimeoutInS?: number;
  sampleRate?: number;
  audioFormat?: 'ogg_opus' | 'pcm_s16le';
  bitrate?: number;
  opusFrameDuration?: 10 | 20 | 40 | 60;
  opusApplication?: 'audio' | 'voip' | 'restricted_lowdelay';
  extraParams?: Record<string, string>;
}

function endpoints() {
  return {
    region: process.env.SPATIUS_REGION || 'auto',
    consoleEndpointUrl: process.env.SPATIUS_CONSOLE_ENDPOINT,
    ingressEndpointUrl: process.env.SPATIUS_INGRESS_ENDPOINT,
  };
}

/** Warm the worker's region and session token cache before dispatch. @public */
export async function prewarm({
  model = 'prism',
  prefetchSessionToken = true,
}: {
  model?: 'prism' | 'spectrum';
  prefetchSessionToken?: boolean;
} = {}): Promise<void> {
  const appId = process.env.SPATIUS_APP_ID;
  if (!appId) return;
  const apiKey = process.env.SPATIUS_API_KEY;
  await prewarmSdk({
    ...endpoints(),
    model,
    appId,
    apiKey,
    prefetchSessionToken: prefetchSessionToken && !!apiKey,
    timeoutMs: 4000,
  });
}

/** @public */
export interface StartOptions {
  livekitUrl?: string;
  livekitApiKey?: string;
  livekitApiSecret?: string;
}

/**
 * Publish synchronized Spatius audio and motion into the agent's room.
 * Start before AgentSession. Prism is the default; Spectrum also follows user speech
 * and supports per-reply expressions. If Spectrum cannot confirm an interruption
 * within two seconds, the agent shuts down without draining queued speech.
 * @public
 */
export class AvatarSession extends voice.AvatarSession {
  private started = false;
  private closing?: Promise<void>;
  private sdk?: PrismSession | SpectrumSession;
  private audio?: SpatiusAudioOutput;
  private cleanup: (() => void)[] = [];

  private readonly options: AvatarSessionOptions;

  constructor(options: AvatarSessionOptions = {}) {
    super();
    const audioFormat = options.audioFormat ?? process.env.SPATIUS_AUDIO_FORMAT ?? 'ogg_opus';
    if (audioFormat !== 'ogg_opus' && audioFormat !== 'pcm_s16le')
      throw new Error('Unsupported Spatius audio format');
    if (options.model !== undefined && options.model !== 'prism' && options.model !== 'spectrum')
      throw new Error('Unsupported Spatius model');
    if (
      (options.idleTimeoutInS ?? 0) < 0 ||
      (options.bitrate ?? 0) < 0 ||
      (options.sampleRate ?? 24000) <= 0
    )
      throw new Error(
        'Spatius requires a positive sample rate and non-negative bitrate and idle timeout',
      );
    this.options = { ...options, audioFormat, extraParams: { ...options.extraParams } };
  }

  override get provider(): string {
    return 'spatius';
  }
  override get avatarIdentity(): string {
    return this.options.avatarParticipantIdentity ?? 'spatius-avatar-agent';
  }

  /** Expression labels for the running Spectrum avatar. */
  get availableEmotions(): readonly string[] {
    return !this.closing && this.audio && this.sdk instanceof SpectrumSession
      ? this.sdk.getAvatarDetail().availableEmotions
      : [];
  }

  /** Select an expression for this handle's next audio segment before its first frame. */
  setReplyExpression(emotion: string, speech: voice.SpeechHandle): void {
    const labels = this.availableEmotions;
    if (!this.audio || !labels.length)
      throw new Error('Start a Spectrum avatar before selecting an expression');
    if (!labels.includes(emotion)) throw new Error(`Choose an emotion from: ${labels.join(', ')}`);
    this.audio.selectExpression(speech, emotion);
  }

  /** Let the LLM choose from this Spectrum avatar's expressions for one reply. */
  expressionTool(): llm.FunctionTool {
    const labels = this.availableEmotions;
    if (!labels.length)
      throw new Error('Start a Spectrum avatar before creating its expression tool');
    return llm.tool({
      name: 'set_reply_expression',
      description:
        'Choose a facial expression before speaking this reply. Skip for the default expression.',
      parameters: {
        type: 'object',
        properties: { emotion: { type: 'string', enum: [...labels] } },
        required: ['emotion'],
        additionalProperties: false,
      },
      execute: async ({ emotion }: { emotion: unknown }, { ctx }) => {
        if (typeof emotion !== 'string') throw new llm.ToolError('Provide one emotion label');
        try {
          this.setReplyExpression(emotion, ctx.speechHandle);
        } catch (error) {
          throw new llm.ToolError((error as Error).message);
        }
        return `Selected ${emotion} for this reply. Continue with the spoken answer.`;
      },
    });
  }

  override async start(
    agentSession: voice.AgentSession,
    room: Room,
    options: StartOptions = {},
  ): Promise<void> {
    if (this.started || this.closing)
      throw new Error('Create a new Spatius AvatarSession for each session');
    this.started = true;
    const ctx = getJobContext(false);
    const url = options.livekitUrl ?? ctx?.info.url ?? process.env.LIVEKIT_URL;
    const participant = room.localParticipant;
    const agentIdentity = ctx?.localParticipantIdentity || participant?.identity;
    if (!url || !room.name || !participant || !agentIdentity)
      throw new Error('Connect the LiveKit room before starting the Spatius avatar');
    const apiKey = this.options.apiKey ?? process.env.SPATIUS_API_KEY;
    const appId = this.options.appId ?? process.env.SPATIUS_APP_ID;
    const avatarId = this.options.avatarId ?? process.env.SPATIUS_AVATAR_ID;
    if (!apiKey || !appId || !avatarId)
      throw new Error(
        'Set SPATIUS_API_KEY, SPATIUS_APP_ID and SPATIUS_AVATAR_ID or provide them as options',
      );
    const attributes = { 'lk.publish_on_behalf': agentIdentity };
    const tokenOptions = {
      identity: this.avatarIdentity,
      name: this.options.avatarParticipantName ?? this.avatarIdentity,
      ttl: '1h',
      attributes,
    };
    const grant = {
      room: room.name,
      roomJoin: true,
      canPublish: true,
      canPublishData: true,
      canSubscribe: false,
      canPublishSources: [TrackSource.CAMERA, TrackSource.MICROPHONE],
    };
    const key = options.livekitApiKey ?? process.env.LIVEKIT_API_KEY;
    const secret = options.livekitApiSecret ?? process.env.LIVEKIT_API_SECRET;
    let token: string;
    if (ctx) {
      token = await ctx.createParticipantToken({
        ...tokenOptions,
        kind: 'agent',
        grant,
        apiKey: key,
        apiSecret: secret,
      });
    } else {
      const access = new AccessToken(key, secret, tokenOptions);
      access.kind = 'agent';
      access.addGrant(grant);
      token = await access.toJwt();
    }
    if (this.closing) throw new Error('Spatius session closed during startup');
    try {
      await super.start(agentSession, room);
      if (this.closing) throw new Error('Spatius session closed during startup');
      const defaults = endpoints();
      const idleTimeout = this.options.idleTimeoutInS ?? 0;
      const onFailure = () => {
        if (this.closing) return;
        this.onClose();
        if (this.audio) agentSession.shutdown({ drain: false, reason: voice.CloseReason.ERROR });
      };
      // LiveKit resamples TTS frames to the audio output's rate.
      let sampleRate = this.options.sampleRate ?? agentSession.tts?.sampleRate ?? 24000;
      if (
        this.options.sampleRate === undefined &&
        this.options.audioFormat === 'ogg_opus' &&
        !OPUS_SAMPLE_RATES.has(sampleRate)
      ) {
        sampleRate = 24000;
      }
      const shared = {
        apiKey,
        appId,
        avatarId,
        sampleRate,
        region: this.options.region ?? defaults.region,
        consoleEndpointUrl: this.options.consoleEndpointUrl ?? defaults.consoleEndpointUrl,
        ingressEndpointUrl: this.options.ingressEndpointUrl ?? defaults.ingressEndpointUrl,
        extraParams: this.options.extraParams,
        audioFormat: this.options.audioFormat,
        bitrate: this.options.bitrate,
        oggOpusEncoder:
          this.options.audioFormat === 'ogg_opus'
            ? {
                application: this.options.opusApplication ?? ('audio' as const),
                frameDurationMs: this.options.opusFrameDuration ?? (20 as const),
              }
            : undefined,
        onError: (error: Error) => {
          log().warn({ error }, 'Spatius session failed; closing the avatar');
          onFailure();
        },
        onClose: onFailure,
      };
      this.sdk =
        this.options.model === 'spectrum'
          ? newSpectrumSession({
              ...shared,
              transport: { type: 'livekit', url, token, agentIdentity, idleTimeout },
            })
          : newPrismSession({
              ...shared,
              livekitEgress: {
                url,
                apiToken: token,
                roomName: room.name,
                publisherId: this.avatarIdentity,
                idleTimeout,
                extraAttributes: { ...attributes, livekit_agent_identity: agentIdentity },
              },
            });
      agentSession.on(voice.AgentSessionEventTypes.Close, this.onClose);
      this.cleanup.push(() => agentSession.off(voice.AgentSessionEventTypes.Close, this.onClose));
      await this.sdk.init();
      if (this.closing) throw new Error('Spatius session closed during startup');
      await this.sdk.start();
      if (this.closing) throw new Error('Spatius session closed during startup');
      this.audio = new SpatiusAudioOutput(
        shared.sampleRate,
        this.sdk,
        this.avatarIdentity,
        onFailure,
        agentSession,
      );
      participant.registerRpcMethod('lk.playback_started', this.audio.playbackStarted);
      this.cleanup.push(() => participant.unregisterRpcMethod('lk.playback_started'));
      participant.registerRpcMethod('lk.playback_finished', this.audio.playbackFinished);
      this.cleanup.push(() => participant.unregisterRpcMethod('lk.playback_finished'));
      if (this.sdk instanceof SpectrumSession) {
        const audio = this.audio;
        agentSession.on(voice.AgentSessionEventTypes.UserStateChanged, audio.userStateChanged);
        this.cleanup.push(() =>
          agentSession.off(voice.AgentSessionEventTypes.UserStateChanged, audio.userStateChanged),
        );
        if (agentSession.userState === 'speaking') audio.speechChanged(true);
      }
      agentSession.output.audio = this.audio;
      this.cleanup.push(() => {
        if (agentSession.output.audio === this.audio) agentSession.output.audio = null;
      });
    } catch (error) {
      await this.aclose();
      throw error;
    }
  }

  private onClose = (): void => {
    void this.aclose().catch((error) => log().warn({ error }, 'Spatius session cleanup failed'));
  };

  override aclose(): Promise<void> {
    return (this.closing ??= Promise.resolve().then(async () => {
      this.audio?.close();
      for (const remove of this.cleanup.splice(0)) {
        try {
          remove();
        } catch (error) {
          log().warn({ error }, 'failed to detach Spatius session handler');
        }
      }
      try {
        await this.sdk?.close();
      } finally {
        await super.aclose();
      }
    }));
  }
}
