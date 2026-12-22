// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { Plugin } from '@livekit/agents';

export * as realtime from './realtime/index.js';
export {
  type KnowledgeTopic,
  RealtimeModel,
  type RealtimeModelOptions,
  RealtimeSession,
  type ToolSpeech,
} from './realtime/realtime_model.js';

class PolyAIPlugin extends Plugin {
  constructor() {
    super({
      title: 'polyai',
      version: __PACKAGE_VERSION__,
      package: __PACKAGE_NAME__,
    });
  }
}

Plugin.registerPlugin(new PolyAIPlugin());
