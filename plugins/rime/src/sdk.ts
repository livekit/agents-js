// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type * as r from '@rimelabs/sdk';

/** Keep in sync with the `@rimelabs/sdk` peer dependency in package.json. */
export const RIME_SDK_VERSION = '0.1.0-alpha.28';

const MISSING_SDK = /Cannot find (?:package|module) '@rimelabs\/sdk'/;

/** The optional SDK is missing or cannot run here. Its message is safe to show to users. */
export class RimeSDKLoadError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RimeSDKLoadError';
  }
}

/**
 * Loads the optional Rime SDK used by speech recognition and Prism realtime. TTS does not use it,
 * so TTS keeps working without the SDK and on Node.js versions older than 22.
 */
export async function loadRimeSDK(
  feature: string,
  nodeVersion = process.versions.node,
): Promise<typeof r> {
  if (Number(nodeVersion.split('.')[0]) < 22)
    throw new RimeSDKLoadError(
      `Rime ${feature} requires Node.js 22 or later, but this is ${nodeVersion}`,
    );
  try {
    // Native import remains asynchronous in the CommonJS build. The SDK has no require export.
    return await import('@rimelabs/sdk');
  } catch (error) {
    if (error instanceof Error && MISSING_SDK.test(error.message))
      throw new RimeSDKLoadError(
        `Rime ${feature} requires the optional @rimelabs/sdk package. ` +
          `Install @rimelabs/sdk@${RIME_SDK_VERSION}.`,
        { cause: error },
      );
    throw error;
  }
}
