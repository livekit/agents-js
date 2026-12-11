// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0

/**
 * Krisp VIVA noise reduction audio filter for LiveKit Agents.
 *
 * Exposes {@link KrispVivaFilter}, a thin facade that forwards to
 * one of two underlying FrameProcessor implementations:
 *
 * - The closed-source `@livekit/plugins-krisp-viva-internal` backend (default;
 *   authenticates via the LiveKit Cloud-managed JWT the agent framework hands to
 *   FrameProcessors through `onCredentialsUpdated`).
 * - A local license-mode wrapper around `@krisp/viva-node-sdk` (selected when the
 *   user passes a {@link KrispLicenseAuthProvider}).
 */
import type * as KrispInternal from '@livekit/plugins-krisp-viva-internal';
import type {
  AudioFrame,
  FrameProcessorCredentials,
  FrameProcessorStreamInfo,
} from '@livekit/rtc-node';
import { FrameProcessor } from '@livekit/rtc-node';
import { createRequire } from 'node:module';
import { adoptLocalAudioFrame } from './_frame_identity.js';
import { KrispLicenseFrameProcessor } from './_krisp.js';
import {
  type AuthProvider,
  KrispLicenseAuthProvider,
  LIVEKIT_CLOUD_KIND,
  LiveKitCloudAuthProvider,
} from './auth.js';
import { log } from './log.js';

const require = createRequire(import.meta.url);

/**
 * Structural type for the backend FrameProcessors the facade forwards to.
 *
 * Both backends are `FrameProcessor<AudioFrame>` implementations that additionally
 * expose a runtime-settable noise suppression level (not part of the base
 * FrameProcessor interface).
 */
interface KrispBackend extends FrameProcessor<AudioFrame> {
  readonly noiseSuppressionLevel: number;
  setNoiseSuppressionLevel(value: number): void;
}

/**
 * Options for {@link KrispVivaFilter}.
 * @public
 */
export interface KrispVivaFilterOptions {
  /**
   * Authentication backend. When omitted, it is resolved from the environment:
   * the Krisp license path ({@link KrispLicenseAuthProvider}) is used when both
   * `KRISP_VIVA_SDK_LICENSE_KEY` and `KRISP_VIVA_FILTER_MODEL_PATH` are set;
   * otherwise it falls back to LiveKit Cloud auth ({@link LiveKitCloudAuthProvider}).
   */
  authProvider: AuthProvider;
  /** Noise suppression strength, 0..=100 where 100 is maximum suppression. Default 75. */
  noiseSuppressionLevel: number;
}

const DEFAULT_FRAME_DURATION_MS = 10;

/**
 * Pick the auth backend when the caller did not pass one explicitly. Uses the
 * Krisp license path when both `KRISP_VIVA_SDK_LICENSE_KEY` and
 * `KRISP_VIVA_FILTER_MODEL_PATH` are set (the user is responsible for having the
 * proprietary `@krisp/viva-node-sdk` installed); otherwise falls back to LiveKit
 * Cloud auth.
 */
function resolveAuthProvider(explicit?: AuthProvider): AuthProvider {
  if (explicit) {
    return explicit;
  }
  if (process.env.KRISP_VIVA_SDK_LICENSE_KEY && process.env.KRISP_VIVA_FILTER_MODEL_PATH) {
    log().debug('using Krisp license authentication');
    return new KrispLicenseAuthProvider();
  }
  log().debug('using LiveKit Cloud authentication for Krisp');
  return new LiveKitCloudAuthProvider();
}

function buildBackend(
  mode: KrispInternal.VivaMode,
  provider: AuthProvider,
  noiseSuppressionLevel: number,
): KrispBackend {
  if (provider.kind === LIVEKIT_CLOUD_KIND) {
    let mod: typeof KrispInternal;
    try {
      mod = require('@livekit/plugins-krisp-viva-internal');
    } catch {
      throw new Error(
        '@livekit/plugins-krisp-viva-internal is missing — this package is bundled ' +
          'with @livekit/agents-plugin-krisp, so this likely means a broken install. ' +
          'Reinstall the plugin, or pass a KrispLicenseAuthProvider if you have a Krisp ' +
          'license key + .kef model.',
      );
    }
    return new mod.KrispVivaFilterFrameProcessor({
      mode,
      noiseSuppressionLevel,
      frameDurationMs: DEFAULT_FRAME_DURATION_MS,
    });
  }

  // KrispLicenseAuthProvider
  return new KrispLicenseFrameProcessor({
    modelPath: provider.modelPath,
    noiseSuppressionLevel,
    frameDurationMs: DEFAULT_FRAME_DURATION_MS,
  });
}

/**
 * FrameProcessor for Krisp noise reduction.
 *
 * Thin facade over two backend FrameProcessor implementations: the LiveKit
 * Cloud-bundled package and a local wrapper around the public
 * `@krisp/viva-node-sdk`. When no `authProvider` is given, the backend is
 * resolved from the environment (see {@link KrispVivaFilterOptions.authProvider}).
 *
 * @example
 * ```ts
 * import * as krisp from '@livekit/agents-plugin-krisp';
 *
 * // Auto-resolves: Krisp license path if both KRISP_VIVA_SDK_LICENSE_KEY and
 * // KRISP_VIVA_FILTER_MODEL_PATH are set, else LiveKit Cloud auth.
 * const processor = krisp.voiceIsolation();
 *
 * // Or pin a backend explicitly.
 * const processor = krisp.voiceIsolation({
 *   authProvider: krisp.auth.krispLicense(),
 * });
 *
 * await session.start({
 *   agent,
 *   room: ctx.room,
 *   inputOptions: { noiseCancellation: processor },
 * });
 * ```
 *
 * @public
 */
export class KrispVivaFilter extends FrameProcessor<AudioFrame> {
  private readonly inner: KrispBackend;

  constructor(
    opts: Partial<KrispVivaFilterOptions> = {},
    mode: KrispInternal.VivaMode = 'voiceIsolation',
  ) {
    super();
    const provider = resolveAuthProvider(opts.authProvider);
    this.inner = buildBackend(mode, provider, opts.noiseSuppressionLevel ?? 75);
  }

  isEnabled(): boolean {
    return this.inner.isEnabled();
  }

  setEnabled(enabled: boolean): void {
    this.inner.setEnabled(enabled);
  }

  get noiseSuppressionLevel(): number {
    return this.inner.noiseSuppressionLevel;
  }

  /** Adjust the noise suppression level (0-100) at runtime. */
  setNoiseSuppressionLevel(value: number): void {
    this.inner.setNoiseSuppressionLevel(value);
  }

  override onStreamInfoUpdated(info: FrameProcessorStreamInfo): void {
    this.inner.onStreamInfoUpdated(info);
  }

  override onCredentialsUpdated(credentials: FrameProcessorCredentials): void {
    this.inner.onCredentialsUpdated(credentials);
  }

  process(frame: AudioFrame): AudioFrame {
    return adoptLocalAudioFrame(this.inner.process(frame));
  }

  close(): void {
    this.inner.close();
  }
}
