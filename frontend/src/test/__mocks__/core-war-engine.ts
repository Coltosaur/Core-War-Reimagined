import { vi } from 'vitest';

// Behavior-faithful `parseWarrior` mock. Prior to the #85 sweep, the mock
// returned a successful parse for ANY input, including `''` — which is why
// the "Builder shows EmptyWarrior on fresh load" bug slipped through the
// hook-under-test's own coverage: every test file that used the shared mock
// saw the buggy `runParse('')` path as "ok". Now the mock throws
// EmptyWarrior on empty input the same way the real engine does, so any
// component that accidentally calls `parseWarrior('')` will show up as a
// failing test rather than a silent lie.
//
// If a test wants to override this behavior (e.g. simulate a parse error),
// it can do so via `vi.mocked(parseWarrior).mockImplementation(...)` in a
// `beforeEach`, exactly like useBuilder.test.tsx does today.
const EMPTY_WARRIOR_MESSAGE = 'warrior source has no instructions';

export const parseWarrior = vi.fn((source: string) => {
  if (!source || !source.trim()) throw new Error(EMPTY_WARRIOR_MESSAGE);
  return {
    name: () => 'Test Warrior',
    author: () => 'Test Author',
    instructionCount: () => 1,
    startOffset: () => 0,
    toRedcode: () => source,
    free: () => {},
  };
});

export const engineVersion = vi.fn(() => '0.1.0-mock');

/**
 * The engine's presets, value for value. `engineMock.test.ts` loads the
 * real wasm and fails if these drift from it.
 */
export const MOCK_PRESETS = {
  nano: {
    label: 'Nano',
    coreSize: 80,
    maxSteps: 800,
    maxProcesses: 80,
    maxLength: 5,
    minDistance: 5,
  },
  tiny: {
    label: 'Tiny',
    coreSize: 800,
    maxSteps: 8000,
    maxProcesses: 800,
    maxLength: 20,
    minDistance: 20,
  },
  standard: {
    label: "Standard '94",
    coreSize: 8000,
    maxSteps: 80000,
    maxProcesses: 8000,
    maxLength: 100,
    minDistance: 100,
  },
  big: {
    label: 'Big',
    coreSize: 55440,
    maxSteps: 500000,
    maxProcesses: 10000,
    maxLength: 200,
    minDistance: 200,
  },
} as const;

type PresetId = keyof typeof MOCK_PRESETS;

export const presetIds = vi.fn(() => Object.keys(MOCK_PRESETS));

/**
 * Behaviour-faithful where callers can observe it: preset values, errors on
 * unknown ids, bad seeds and too-close explicit positions. Random placement
 * is deterministic per seed but NOT the engine's SplitMix64 algorithm.
 */
export class MatchConfig {
  private placement:
    { kind: 'fixed' } | { kind: 'random'; seed: number } | { kind: 'explicit'; at: number[] } = {
    kind: 'fixed',
  };
  readonly coreSize: number;
  readonly maxSteps: number;
  readonly maxProcesses: number;
  readonly maxLength: number;
  readonly minDistance: number;

  private constructor(id: PresetId) {
    const p = MOCK_PRESETS[id];
    this.coreSize = p.coreSize;
    this.maxSteps = p.maxSteps;
    this.maxProcesses = p.maxProcesses;
    this.maxLength = p.maxLength;
    this.minDistance = p.minDistance;
  }

  static preset(id: string): MatchConfig {
    if (!(id in MOCK_PRESETS)) throw `unknown ruleset preset: ${id}`;
    return new MatchConfig(id as PresetId);
  }

  static presetLabel(id: string): string | undefined {
    return (MOCK_PRESETS as Record<string, { label: string }>)[id]?.label;
  }

  setFixedPlacement(): void {
    this.placement = { kind: 'fixed' };
  }

  setRandomPlacement(seed: number): void {
    if (!Number.isSafeInteger(seed) || seed < 0) throw `invalid seed ${seed}`;
    this.placement = { kind: 'random', seed };
  }

  setExplicitPlacement(positions: Uint32Array | number[]): void {
    this.placement = { kind: 'explicit', at: Array.from(positions) };
  }

  positions(warriors: number): Uint32Array {
    const p = this.placement;
    if (p.kind === 'fixed') {
      return Uint32Array.from({ length: warriors }, (_, i) =>
        Math.floor((i * this.coreSize) / warriors),
      );
    }
    if (p.kind === 'random') {
      const span = this.coreSize - 2 * this.minDistance + 1;
      return Uint32Array.from([0, this.minDistance + (p.seed % span)]);
    }
    for (const a of p.at) {
      if (a >= this.coreSize) throw `position ${a} is outside the core of ${this.coreSize}`;
    }
    for (let i = 0; i < p.at.length; i++) {
      for (let j = i + 1; j < p.at.length; j++) {
        const d = Math.abs(p.at[i] - p.at[j]);
        if (Math.min(d, this.coreSize - d) < this.minDistance) {
          throw `positions ${p.at[i]} and ${p.at[j]} are closer than the minimum distance ${this.minDistance}`;
        }
      }
    }
    return Uint32Array.from(p.at);
  }

  free(): void {}
}

export class MatchState {
  private _coreSize: number;
  private _step = 0;

  static withConfig(config: MatchConfig): MatchState {
    return new MatchState(config.coreSize, config.maxSteps);
  }

  constructor(coreSize: number, _maxSteps: number) {
    this._coreSize = coreSize;
    void _maxSteps;
  }

  loadWarrior(): void {}
  step(): void {
    this._step++;
  }
  stepN(n: number): void {
    this._step += n;
  }
  steps(): number {
    return this._step;
  }
  resultCode(): number {
    return 0;
  }
  resultWinnerId(): number {
    return -1;
  }
  coreOwnership(): Uint8Array {
    return new Uint8Array(this._coreSize);
  }
  cellOpcode(): number {
    return 0;
  }
  cellModifier(): number {
    return 0;
  }
  cellAMode(): number {
    return 0;
  }
  cellAValue(): number {
    return 0;
  }
  cellBMode(): number {
    return 0;
  }
  cellBValue(): number {
    return 0;
  }
  cellOwner(): number {
    return 0;
  }
  warriorCount(): number {
    return 2;
  }
  warriorId(i: number): number {
    return i;
  }
  warriorIsAlive(): boolean {
    return true;
  }
  warriorProcessCount(): number {
    return 1;
  }
  warriorProcessPcs(): Uint32Array {
    return new Uint32Array([0]);
  }
  free(): void {}
}

/** Benchmark rounds: all ties by default; tests override with mockImplementation. */
export const runRounds = vi.fn(
  (_c: MatchConfig, _a: unknown, _b: unknown, _seed: number, _start: number, count: number) => {
    void [_c, _a, _b, _seed, _start];
    return new Uint32Array([0, count, 0]);
  },
);

/** Deterministic stand-in (not the engine's SplitMix64 stream). */
export const roundSeed = vi.fn((seed: number, round: number) => (seed + round * 7919) % 2 ** 53);

export const roundAFirst = vi.fn((round: number) => round % 2 === 0);

/**
 * Evolution stand-ins (#200), deterministic but NOT the engine's operators:
 * the initial population is `MOV 0, i`, and a generation replaces the
 * (last) worst warrior with the best one's source + "'" (a distinct
 * "child").
 */
export const evolveInitial = vi.fn(
  (_c: MatchConfig, size: number, _seed: number, from?: string): string[] => {
    void [_c, _seed];
    return Array.from({ length: size }, (_, i) => (i === 0 && from ? from : `MOV 0, ${i}`));
  },
);

export const evolveNext = vi.fn(
  (_c: MatchConfig, sources: string[], fitness: Float64Array | number[]): string[] => {
    void _c;
    const f = Array.from(fitness);
    const best = f.indexOf(Math.max(...f));
    const worst = f.lastIndexOf(Math.min(...f));
    return sources.map((s, i) => (i === worst && worst !== best ? `${sources[best]}'` : s));
  },
);

export type ParsedWarrior = ReturnType<typeof parseWarrior>;

const init = vi.fn(() => Promise.resolve());
export default init;
