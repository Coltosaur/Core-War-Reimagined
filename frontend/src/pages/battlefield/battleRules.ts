/**
 * What a sandbox battle is played under (#197): an engine ruleset preset and
 * a placement mode. Kept in the URL so a link reproduces the exact battle.
 */

/** The engine's preset ids, in display order (pinned by engineMock.test). */
export const RULESET_IDS = ['nano', 'tiny', 'standard', 'big'] as const;
export type RulesetId = (typeof RULESET_IDS)[number];

/** Core size per preset, needed before the engine has loaded (grid layout). */
export const RULESET_CORE_SIZE: Record<RulesetId, number> = {
  nano: 80,
  tiny: 800,
  standard: 8000,
  big: 55440,
};

/** Step limit per preset (a draw if reached). */
export const RULESET_MAX_STEPS: Record<RulesetId, number> = {
  nano: 800,
  tiny: 8000,
  standard: 80000,
  big: 500000,
};

export type Placement =
  /** Warriors evenly spaced from 0 (0 and coreSize / 2). */
  | { kind: 'fixed' }
  /** pMARS-style random placement from a seed; same seed, same battle. */
  | { kind: 'random'; seed: number }
  /** Warrior 1 at 0, warrior 2 at `offset`; the engine checks min distance. */
  | { kind: 'targeted'; offset: number };

export type BattleRules = { ruleset: RulesetId; placement: Placement };

export const DEFAULT_RULES: BattleRules = { ruleset: 'standard', placement: { kind: 'fixed' } };

const PARAM = { ruleset: 'ruleset', placement: 'placement', seed: 'seed', offset: 'at' } as const;

function nonNegativeInt(raw: string | null): number | null {
  if (raw === null || !/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * Reads the rules from a URL. Anything missing or malformed falls back to
 * the default for that part, so a hand-edited link still opens a battle.
 */
export function rulesFromParams(params: URLSearchParams): BattleRules {
  const rawRuleset = params.get(PARAM.ruleset);
  const ruleset = (RULESET_IDS as readonly string[]).includes(rawRuleset ?? '')
    ? (rawRuleset as RulesetId)
    : DEFAULT_RULES.ruleset;

  let placement: Placement = { kind: 'fixed' };
  const kind = params.get(PARAM.placement);
  if (kind === 'random') {
    const seed = nonNegativeInt(params.get(PARAM.seed));
    placement = { kind: 'random', seed: seed ?? newSeed() };
  } else if (kind === 'targeted') {
    const offset = nonNegativeInt(params.get(PARAM.offset));
    placement = {
      kind: 'targeted',
      offset: offset ?? Math.floor(RULESET_CORE_SIZE[ruleset] / 2),
    };
  }
  return { ruleset, placement };
}

/** Returns `params` with the rules written in (and stale rule keys removed). */
export function writeRulesToParams(rules: BattleRules, params: URLSearchParams): URLSearchParams {
  const next = new URLSearchParams(params);
  for (const key of Object.values(PARAM)) next.delete(key);
  // Defaults stay out of the URL so plain links stay plain.
  if (rules.ruleset !== DEFAULT_RULES.ruleset) next.set(PARAM.ruleset, rules.ruleset);
  const p = rules.placement;
  if (p.kind === 'random') {
    next.set(PARAM.placement, 'random');
    next.set(PARAM.seed, String(p.seed));
  } else if (p.kind === 'targeted') {
    next.set(PARAM.placement, 'targeted');
    next.set(PARAM.offset, String(p.offset));
  }
  return next;
}

/** A fresh random-placement seed: a non-negative safe integer. */
export function newSeed(): number {
  return Math.floor(Math.random() * Number.MAX_SAFE_INTEGER);
}
