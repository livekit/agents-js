// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { Plugin } from '@livekit/agents';

export { DecisionModel, type DecisionModelOptions } from './decision_model.js';
export { LLM, type ImageEncodeOptions, type LLMOptions } from './llm.js';
export type { ChatModels, DecisionModels, VisionModels } from './models.js';
export type { VLMRunChatModels } from '@livekit/agents-plugin-openai';

class VLMRunPlugin extends Plugin {
  constructor() {
    super({
      title: 'vlmrun',
      version: __PACKAGE_VERSION__,
      package: __PACKAGE_NAME__,
    });
  }
}

Plugin.registerPlugin(new VLMRunPlugin());
