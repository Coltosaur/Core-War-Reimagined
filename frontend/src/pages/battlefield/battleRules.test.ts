import { describe, expect, it } from 'vitest';
import { MOCK_PRESETS } from '../../test/__mocks__/core-war-engine';
import {
  DEFAULT_RULES,
  RULESET_CORE_SIZE,
  RULESET_MAX_STEPS,
  RULESET_IDS,
  newSeed,
  rulesFromParams,
  writeRulesToParams,
  type BattleRules,
} from './battleRules';

const params = (q: string) => new URLSearchParams(q);

describe('battle rules', () => {
  it('mirrors the engine presets (the mock is pinned to the real wasm)', () => {
    expect([...RULESET_IDS]).toEqual(Object.keys(MOCK_PRESETS));
    for (const id of RULESET_IDS) {
      expect(RULESET_CORE_SIZE[id]).toBe(MOCK_PRESETS[id].coreSize);
      expect(RULESET_MAX_STEPS[id]).toBe(MOCK_PRESETS[id].maxSteps);
    }
  });

  it('defaults to standard with fixed placement', () => {
    expect(rulesFromParams(params(''))).toEqual(DEFAULT_RULES);
  });

  it.each<[string, BattleRules]>([
    ['ruleset=tiny', { ruleset: 'tiny', placement: { kind: 'fixed' } }],
    [
      'ruleset=big&placement=random&seed=42',
      { ruleset: 'big', placement: { kind: 'random', seed: 42 } },
    ],
    [
      'placement=targeted&at=1234',
      { ruleset: 'standard', placement: { kind: 'targeted', offset: 1234 } },
    ],
  ])('reads %s', (q, rules) => {
    expect(rulesFromParams(params(q))).toEqual(rules);
  });

  it('round-trips every kind of rules through the URL', () => {
    const cases: BattleRules[] = [
      DEFAULT_RULES,
      { ruleset: 'nano', placement: { kind: 'random', seed: Number.MAX_SAFE_INTEGER } },
      { ruleset: 'tiny', placement: { kind: 'targeted', offset: 0 } },
    ];
    for (const rules of cases) {
      expect(rulesFromParams(writeRulesToParams(rules, params('')))).toEqual(rules);
    }
  });

  it('keeps defaults and unrelated params out of the way', () => {
    const next = writeRulesToParams(DEFAULT_RULES, params('red=imp&seed=9&placement=random'));
    expect(next.toString()).toBe('red=imp');
  });

  it('falls back per part on malformed values', () => {
    expect(rulesFromParams(params('ruleset=huge')).ruleset).toBe('standard');
    expect(rulesFromParams(params('placement=sideways')).placement).toEqual({ kind: 'fixed' });
    // Bad offset: the middle of this ruleset's core.
    expect(rulesFromParams(params('ruleset=tiny&placement=targeted&at=-3')).placement).toEqual({
      kind: 'targeted',
      offset: 400,
    });
    // Bad or unsafe seed: a fresh valid one.
    for (const seed of ['abc', '-1', '1.5', '9007199254740992']) {
      const p = rulesFromParams(params(`placement=random&seed=${seed}`)).placement;
      expect(p.kind).toBe('random');
      if (p.kind === 'random') expect(Number.isSafeInteger(p.seed) && p.seed >= 0).toBe(true);
    }
  });

  it('makes safe, non-negative seeds', () => {
    for (let i = 0; i < 100; i++) {
      const s = newSeed();
      expect(Number.isSafeInteger(s) && s >= 0).toBe(true);
    }
  });
});
