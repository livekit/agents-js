// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { ProviderTool } from '../tool_context.js';

/** Let Muse's RESPONSES delegation backend answer from the web. */
export class WebSearch extends ProviderTool {
  constructor() {
    super({ id: 'meta_web_search' });
  }
}
