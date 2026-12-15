// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { KrispModule } from '@krisp/viva-node-sdk';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KrispLicenseSdkManager } from './_sdk.js';
import { KrispLicenseAuthProvider, LiveKitCloudAuthProvider } from './auth.js';
import { KrispVivaFilter, _resolveAuthProvider } from './viva_filter.js';

const dirs: string[] = [];

function model(): string {
  const dir = mkdtempSync(join(tmpdir(), 'krisp-test-'));
  dirs.push(dir);
  const path = join(dir, 'model.kef');
  writeFileSync(path, '');
  return path;
}

function installFakeSdk(): void {
  const mod = {
    enums: {
      SamplingRate: { Sr16000Hz: 16000 },
      FrameDuration: { Fd10ms: 10 },
    },
    globalInit: () => {},
    globalDestroy: () => {},
    VadFloat: { create: () => ({ process: () => 0 }) },
    TtFloat: { create: () => ({ process: () => 0 }) },
    IpFloat: { create: () => ({ process: () => 0 }) },
    NcInt16: { create: () => ({ process: (frame: Buffer) => frame, destroy: () => {} }) },
  } as KrispModule;
  KrispLicenseSdkManager._setModuleLoader(() => mod);
}

afterEach(() => {
  KrispLicenseSdkManager._resetForTest();
  delete process.env.KRISP_VIVA_FILTER_MODEL_PATH;
  delete process.env.KRISP_VIVA_SDK_LICENSE_KEY;
  vi.unstubAllGlobals();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('Krisp VIVA filter', () => {
  it('keeps cloud auth when only the shared SDK key is set', () => {
    process.env.KRISP_VIVA_SDK_LICENSE_KEY = 'api-key';
    expect(_resolveAuthProvider()).toBeInstanceOf(LiveKitCloudAuthProvider);
  });

  it('license auth accepts a regular build without a key', () => {
    const provider = new KrispLicenseAuthProvider({ modelPath: model() });
    expect(provider.licenseKey).toBe('');
  });

  it('routes a model-only environment through a regular SDK build', () => {
    installFakeSdk();
    process.env.KRISP_VIVA_FILTER_MODEL_PATH = model();
    const filter = new KrispVivaFilter();
    try {
      expect(filter.noiseSuppressionLevel).toBe(100);
    } finally {
      filter.close();
    }
  });

  it('propagates the environment key with the environment model', () => {
    process.env.KRISP_VIVA_FILTER_MODEL_PATH = model();
    process.env.KRISP_VIVA_SDK_LICENSE_KEY = 'api-key';
    const provider = _resolveAuthProvider();
    expect(provider).toBeInstanceOf(KrispLicenseAuthProvider);
    expect((provider as KrispLicenseAuthProvider).licenseKey).toBe('api-key');
  });

  it('defaults both public factories to Krisp suppression level 100', async () => {
    installFakeSdk();
    vi.stubGlobal('__PACKAGE_NAME__', '@livekit/agents-plugin-krisp');
    vi.stubGlobal('__PACKAGE_VERSION__', '0.0.0-test');
    const { voiceIsolation, voiceIsolationTelephony } = await import('./index.js');
    const authProvider = new KrispLicenseAuthProvider({ modelPath: model() });
    const filters = [voiceIsolation({ authProvider }), voiceIsolationTelephony({ authProvider })];
    try {
      expect(filters.map((filter) => filter.noiseSuppressionLevel)).toEqual([100, 100]);
    } finally {
      for (const filter of filters) filter.close();
    }
  });

  it('defaults to 100 and preserves fractional suppression levels', () => {
    installFakeSdk();
    const filter = new KrispVivaFilter({
      authProvider: new KrispLicenseAuthProvider({ modelPath: model() }),
    });
    expect(filter.noiseSuppressionLevel).toBe(100);
    filter.setNoiseSuppressionLevel(62.5);
    expect(filter.noiseSuppressionLevel).toBe(62.5);
    filter.setNoiseSuppressionLevel(150);
    expect(filter.noiseSuppressionLevel).toBe(100);
    filter.setNoiseSuppressionLevel(-5);
    expect(filter.noiseSuppressionLevel).toBe(0);
    filter.close();
  });
});
