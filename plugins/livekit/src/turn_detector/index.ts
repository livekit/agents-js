// SPDX-FileCopyrightText: 2024 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { InferenceRunner } from '@livekit/agents';
import { extname } from 'node:path';
import { INFERENCE_METHOD_EN } from './english.js';
import { INFERENCE_METHOD_MULTILINGUAL } from './multilingual.js';

console.warn(
  'the text-based LiveKit turn detector is deprecated; use the audio EOT detector from @livekit/agents inference',
);

export { EOUModel } from './base.js';
export { EnglishModel } from './english.js';
export { MultilingualModel } from './multilingual.js';
export { getUnicodeCategory, normalizeText } from './utils.js';

const currentFileExtension = extname(import.meta.url);

InferenceRunner.registerRunner(
  INFERENCE_METHOD_EN,
  new URL(`./english${currentFileExtension}`, import.meta.url).toString(),
);

InferenceRunner.registerRunner(
  INFERENCE_METHOD_MULTILINGUAL,
  new URL(`./multilingual${currentFileExtension}`, import.meta.url).toString(),
);
