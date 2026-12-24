// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { defineConfig } from 'tsup';
import defaults from '../../tsup.config';

export default defineConfig({ ...defaults, entry: ['src/index.ts', 'src/tts.ts'] });
