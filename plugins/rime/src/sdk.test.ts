// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { RIME_SDK_VERSION, loadRimeSDK } from './sdk.js';

it('loads the SDK on Node.js 22 or later', async () => {
  const sdk = await loadRimeSDK('speech recognition');
  expect(typeof sdk.Rime).toBe('function');
});

it('explains the Node.js requirement before loading the SDK', async () => {
  await expect(loadRimeSDK('Prism realtime', '20.18.0')).rejects.toThrow(
    'Rime Prism realtime requires Node.js 22 or later, but this is 20.18.0',
  );
});

it('names the SDK version from the peer dependency', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  expect(pkg.peerDependencies['@rimelabs/sdk']).toBe(RIME_SDK_VERSION);
  expect(pkg.devDependencies['@rimelabs/sdk']).toBe(RIME_SDK_VERSION);
  expect(pkg.peerDependenciesMeta['@rimelabs/sdk']).toEqual({ optional: true });
  expect(pkg.dependencies['@rimelabs/sdk']).toBeUndefined();
  expect(pkg.engines).toBeUndefined();
});
