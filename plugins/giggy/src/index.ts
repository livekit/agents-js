// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { Plugin } from '@livekit/agents';

export { TTS, ChunkedStream, type TTSOptions } from './tts.js';

class GiggyPlugin extends Plugin {
  constructor() {
    super({ title: 'giggy', version: __PACKAGE_VERSION__, package: __PACKAGE_NAME__ });
  }
}

Plugin.registerPlugin(new GiggyPlugin());
