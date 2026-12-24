// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { Plugin } from '@livekit/agents';
import * as realtime from './realtime/index.js';

export * from './models.js';
export { STT, SpeechStream, type STTOptions, type STTUpdateOptions } from './stt.js';
export * from './tts.js';
export { realtime };

class FishAudioPlugin extends Plugin {
  constructor() {
    super({
      title: 'fishaudio',
      version: __PACKAGE_VERSION__,
      package: __PACKAGE_NAME__,
    });
  }
}

Plugin.registerPlugin(new FishAudioPlugin());
