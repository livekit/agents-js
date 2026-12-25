// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0

/** Default base URL for the ICOSIA ICO-1 REST API. @public */
export const DEFAULT_BASE_URL = 'https://api.icosia.ai';

/** Target PCM sample rate in Hz expected by ICOSIA ICO-1. @public */
export const ICOSIA_SAMPLE_RATE = 24_000;

/** Target audio channel count (mono) expected by ICOSIA ICO-1. @public */
export const ICOSIA_NUM_CHANNELS = 1;

/** Bytes per 16-bit PCM sample. @public */
export const ICOSIA_SAMPLE_WIDTH_BYTES = 2;

/** Default LiveKit participant identity for the ICOSIA avatar. @public */
export const DEFAULT_AVATAR_IDENTITY = 'ico-avatar';

/** Default LiveKit participant display name for the ICOSIA avatar. @public */
export const DEFAULT_AVATAR_NAME = 'ICOSIA Avatar';

/** Video quality tier for an ICOSIA session. @public */
export type SessionQuality = '720p' | '1080p';

/** Rendering pipeline profile for an ICOSIA session. @public */
export type SessionProfile = 'interactive_stream' | 'buffered_timeline';

/** Behavior when the avatar is not actively speaking. @public */
export type IdleMode = 'silent_listen' | 'script_loop';

/** Output video aspect ratio. @public */
export type AspectRatio = '9:16' | '16:9' | '1:1' | '3:4' | '4:3';

/** Conversational reaction/listening states supported by ICO-1. @public */
export type ConversationalState =
  | 'listening'
  | 'thinking'
  | 'warm'
  | 'empathetic'
  | 'excited'
  | 'calm'
  | 'idle';

/** Speech interruption mode. @public */
export type InterruptMode = 'hard' | 'soft';

/** Camera motion constraint mode. @public */
export type CameraMode = 'locked' | 'free';

/** Expression intensity level. @public */
export type Intensity = 'normal' | 'subtle';

/** Width and height tuple in pixels. @public */
export type Dimensions = [width: number, height: number];

/** Metadata for an ICOSIA avatar resource returned by `GET /v1/avatars`. @public */
export interface AvatarInfo {
  id?: string;
  status?: string;
  [key: string]: unknown;
}

/** Session metadata returned by `POST /v1/sessions` and `GET /v1/sessions/{id}`. @public */
export interface SessionInfo {
  id: string;
  state: string;
  quality: string;
  avatar: string | null;
  streamToken: string | null;
  raw: Record<string, unknown>;
}

/** Session readiness details emitted by the `session.ready` WebSocket event. @public */
export interface SessionReadyInfo {
  avatar: string;
  resolution: Dimensions;
  output: Dimensions;
  fps: number;
  cutInsert: boolean;
  raw: Record<string, unknown>;
}

/** Lifecycle receipt for a realtime control command. @public */
export interface CommandReceipt {
  id: string;
  accepted: Record<string, unknown>;
  onAir?: Record<string, unknown>;
  done?: Record<string, unknown>;
}

/** @internal */
export function parseDimensions(
  value: unknown,
  defaultValue: Dimensions = [720, 1280],
): Dimensions {
  if (typeof value === 'string' && value.toLowerCase().includes('x')) {
    const [wRaw, hRaw] = value.toLowerCase().split('x', 2);
    const w = Number.parseInt(wRaw?.trim() ?? '', 10);
    const h = Number.parseInt(hRaw?.trim() ?? '', 10);
    if (Number.isFinite(w) && Number.isFinite(h)) {
      return [w, h];
    }
    return defaultValue;
  }
  if (Array.isArray(value) && value.length >= 2) {
    const w = Number(value[0]);
    const h = Number(value[1]);
    if (Number.isFinite(w) && Number.isFinite(h)) {
      return [Math.trunc(w), Math.trunc(h)];
    }
  }
  return defaultValue;
}

/** @internal */
export function parseSessionInfo(data: Record<string, unknown>): SessionInfo {
  return {
    id: data.id !== undefined && data.id !== null ? String(data.id) : '',
    state: data.state !== undefined && data.state !== null ? String(data.state) : '',
    quality: data.quality !== undefined && data.quality !== null ? String(data.quality) : '720p',
    avatar: typeof data.avatar === 'string' ? data.avatar : null,
    streamToken: typeof data.stream_token === 'string' ? data.stream_token : null,
    raw: data,
  };
}

/** @internal */
export function parseSessionReadyInfo(data: Record<string, unknown>): SessionReadyInfo {
  const resolution = parseDimensions(data.resolution, [720, 1280]);
  const output = parseDimensions(data.output, resolution);
  const fpsRaw = Number(data.fps);
  return {
    avatar: data.avatar !== undefined && data.avatar !== null ? String(data.avatar) : '',
    resolution,
    output,
    fps: Number.isFinite(fpsRaw) && fpsRaw > 0 ? Math.trunc(fpsRaw) : 25,
    cutInsert: data.cut_insert !== undefined ? Boolean(data.cut_insert) : true,
    raw: data,
  };
}
