// The engine mock's preset table must match the real engine: tests that
// trust it (battle rulesets, replay sizing) would otherwise pass against
// numbers the app never sees. Loads the real wasm from the wasm-pack output.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MatchConfig as MockConfig, MOCK_PRESETS } from './__mocks__/core-war-engine';

// Vitest runs from frontend/; import.meta.url is a dev-server URL here.
const pkg = resolve(process.cwd(), 'node_modules/core-war-engine');
const real = (await import(
  /* @vite-ignore */ pathToFileURL(resolve(pkg, 'core_war_engine.js')).href
)) as typeof import('core-war-engine') & { initSync: (o: { module: Uint8Array }) => unknown };
real.initSync({ module: readFileSync(resolve(pkg, 'core_war_engine_bg.wasm')) });

describe('core-war-engine mock', () => {
  it('has exactly the engine presets, in order', () => {
    expect(Object.keys(MOCK_PRESETS)).toEqual(real.presetIds());
  });

  it.each(Object.keys(MOCK_PRESETS))('matches the engine values for %s', (id) => {
    const c = real.MatchConfig.preset(id);
    expect({
      label: real.MatchConfig.presetLabel(id),
      coreSize: c.coreSize,
      maxSteps: c.maxSteps,
      maxProcesses: c.maxProcesses,
      maxLength: c.maxLength,
      minDistance: c.minDistance,
    }).toEqual(MOCK_PRESETS[id as keyof typeof MOCK_PRESETS]);
    c.free();
  });

  it('rejects the same too-close explicit placement, with the same message', () => {
    const r = real.MatchConfig.preset('standard');
    r.setExplicitPlacement([0, 50]);
    const m = MockConfig.preset('standard');
    m.setExplicitPlacement([0, 50]);
    let realErr: unknown;
    try {
      r.positions(2);
    } catch (e) {
      realErr = e;
    }
    expect(() => m.positions(2)).toThrow(String(realErr));
    r.free();
  });
});
