// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { Plugin } from '@livekit/agents';

export {
  LangGraphStream,
  LLMAdapter,
  type LangGraphLike,
  type LLMAdapterOptions,
  type StreamMode,
} from './langgraph.js';

class LangChainPlugin extends Plugin {
  constructor() {
    super({
      title: 'langchain',
      version: __PACKAGE_VERSION__,
      package: __PACKAGE_NAME__,
    });
  }
}

Plugin.registerPlugin(new LangChainPlugin());
