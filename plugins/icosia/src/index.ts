// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { Plugin } from '@livekit/agents';

export { IcosiaAPIClient } from './api.js';
export type {
  CreateSessionOptions,
  IcosiaAPIClientOptions,
  WaitForSessionSlotOptions,
} from './api.js';
export { Pcm24kMonoResampler, downmixInt16ToMono } from './audio.js';
export { AvatarSession, IcosiaAudioOutput } from './avatar.js';
export type {
  AvatarSessionOptions,
  IcosiaAudioOutputOptions,
  InterruptOptions,
  PerformOptions,
  SetPoseOptions,
  SetStateOptions,
  ShowcaseProductOptions,
  StartOptions,
} from './avatar.js';
export { IcosiaAPIError, IcosiaCommandError, IcosiaError } from './errors.js';
export type {
  AvatarError,
  AvatarErrorReason,
  IcosiaAPIErrorOptions,
  IcosiaCommandErrorOptions,
  IcosiaErrorOptions,
} from './errors.js';
export { IcosiaRealtimeController } from './realtime.js';
export type {
  ConnectOptions,
  IcosiaRealtimeControllerOptions,
  OpenAudioClipOptions,
  OpenAudioClipResult,
  SendCommandOptions,
  StartAvatarOptions,
  WaitLevel,
} from './realtime.js';
export {
  DEFAULT_AVATAR_IDENTITY,
  DEFAULT_AVATAR_NAME,
  DEFAULT_BASE_URL,
  ICOSIA_NUM_CHANNELS,
  ICOSIA_SAMPLE_RATE,
  ICOSIA_SAMPLE_WIDTH_BYTES,
} from './types.js';
export type {
  AspectRatio,
  AvatarInfo,
  CameraMode,
  CommandReceipt,
  ConversationalState,
  Dimensions,
  IdleMode,
  Intensity,
  InterruptMode,
  SessionInfo,
  SessionProfile,
  SessionQuality,
  SessionReadyInfo,
} from './types.js';

class IcosiaPlugin extends Plugin {
  constructor() {
    super({
      title: 'icosia',
      version: __PACKAGE_VERSION__,
      package: '@livekit/agents-plugin-icosia',
    });
  }
}

Plugin.registerPlugin(new IcosiaPlugin());
