// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0

/** @public */
export type TTSModels = 's1' | 's2-pro' | 's2.1-pro' | 's3-pro' | 'drama-3';

/** Fish Audio realtime speech-to-text models. @public */
export type STTModels = 'transcribe-stream-1' | 'transcribe-stream-2';

/** How Fish Audio detects the end of a user turn. @public */
export type TurnDetectionMode = 'auto' | 'vad' | 'manual';

/** @public */
export type LatencyMode = 'normal' | 'balanced' | 'low';

/**
 * MP3 bitrate request value in kbps.
 *
 * The JS plugin currently requests PCM output, so this value does not change
 * the emitted audio format or PCM bandwidth.
 * @public
 */
export type MP3Bitrate = 64 | 128 | 192;

/**
 * Opus bitrate request value in bps. `-1000` selects Fish Audio's automatic
 * bitrate. The JS plugin currently requests PCM output, so this value does not
 * change the emitted audio format or PCM bandwidth.
 * @public
 */
export type OpusBitrate = -1000 | 24000 | 32000 | 48000 | 64000;

/** @public */
export type RealtimeModels = 'realtime-1-mini';

/** Controls what paces realtime reply audio. @public */
export type RealtimeClock = 'wall' | 'input';
