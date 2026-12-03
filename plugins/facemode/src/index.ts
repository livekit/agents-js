// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { Plugin } from '@livekit/agents';

export * from './api.js';
export * from './avatar.js';
export * from './models.js';

class FaceModePlugin extends Plugin {
  constructor() {
    super({
      title: 'facemode',
      version: __PACKAGE_VERSION__,
      package: __PACKAGE_NAME__,
    });
  }
}

Plugin.registerPlugin(new FaceModePlugin());
