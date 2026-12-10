// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0

/** @public */
export type TTSModels = 's1' | 's2-pro' | 's2.1-pro' | 'drama-3';

/** @public */
export type LatencyMode = 'normal' | 'balanced' | 'low';

/** Languages the agent can speak in a Converse (Duplex API) conversation. @public */
export type ConverseLanguages = 'en' | 'zh' | 'ja' | 'es' | 'pt' | 'fr' | 'de' | 'ko';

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
