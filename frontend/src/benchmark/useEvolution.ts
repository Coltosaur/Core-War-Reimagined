import { useCallback, useEffect, useRef, useState } from 'react';
import init, { MatchConfig, evolveInitial, evolveNext, roundSeed } from 'core-war-engine';
import type { RulesetId } from '../pages/battlefield/battleRules';
import { newSeed } from '../pages/battlefield/battleRules';
import { messageOf, problemWith } from './fit';
import { planJobs, scoreOf, workerCount } from './plan';
import { CancelledError, runPool, type WorkerLike } from './pool';
import { defaultWorker, type BenchmarkWarrior } from './useBenchmark';

/** Evolution knobs the engine takes (#200); fixed for now. */
export const EVOLVE_PARAMS = { elite: 2, tournament: 3, mutationRate: 0.1, crossoverRate: 0.6 };

export const LIMITS = {
  population: { min: 4, max: 200 },
  generations: { min: 1, max: 500 },
  rounds: { min: 1, max: 100 },
};

export type EvolutionRequest = {
  ruleset: RulesetId;
  opponents: BenchmarkWarrior[];
  /** Rounds against each opponent per fitness evaluation. */
  rounds: number;
  population: number;
  generations: number;
  /** Start from this warrior (plus mutants) instead of random warriors. */
  from?: BenchmarkWarrior;
};

/** One generation's fitness, as a share (0..1) of the maximum score. */
export type GenerationStats = { generation: number; best: number; mean: number };

export type Champion = { source: string; fitness: number; generation: number };

export type EvolutionStatus =
  | { kind: 'idle' }
  | { kind: 'preparing' }
  | { kind: 'running'; generation: number; jobsDone: number; jobsTotal: number }
  | { kind: 'done' }
  /** Stopped by the user; the history and champion so far are kept. */
  | { kind: 'stopped' }
  | { kind: 'error'; message: string };

/**
 * Evolves warriors in the browser (#200): each generation is scored by the
 * benchmark worker pool against a fixed opponent set, then bred by the
 * engine (`evolveNext`: elitism + tournament selection + crossover +
 * mutation). The benchmark seed is fixed for the run, so a warrior's
 * fitness never changes and survivors aren't re-scored.
 */
/**
 * Breeding seeds, drawn from the run seed's stream far past any benchmark
 * round index (rounds <= 100), so breeding and placement never share a
 * random stream. `generation` -1 seeds the initial population.
 */
function breedSeed(runSeed: number, generation: number): number {
  return roundSeed(runSeed, 1_000_001 + generation);
}

export function useEvolution(createWorker: () => WorkerLike = defaultWorker) {
  const [status, setStatus] = useState<EvolutionStatus>({ kind: 'idle' });
  const [history, setHistory] = useState<GenerationStats[]>([]);
  const [champion, setChampion] = useState<Champion | null>(null);
  const [seed, setSeed] = useState<number | null>(null);
  const [skipped, setSkipped] = useState<string[]>([]);
  const cancelRef = useRef<(() => void) | null>(null);
  // Same pattern as useBenchmark: a run whose id is stale stops at its next
  // await and writes nothing.
  const runIdRef = useRef(0);

  const stop = useCallback(() => {
    runIdRef.current++;
    cancelRef.current?.();
    cancelRef.current = null;
    // A run stopped while loading returns without touching state, so the
    // status moves here.
    setStatus((s) => (s.kind === 'running' || s.kind === 'preparing' ? { kind: 'stopped' } : s));
  }, []);

  useEffect(() => stop, [stop]);

  const start = useCallback(
    async (req: EvolutionRequest) => {
      stop();
      const id = runIdRef.current;
      const current = () => runIdRef.current === id;
      const runSeed = newSeed();
      setSeed(runSeed);
      setHistory([]);
      setChampion(null);
      setSkipped([]);
      setStatus({ kind: 'preparing' });

      let workers: WorkerLike[] = [];
      let config: MatchConfig | null = null;
      try {
        await init();
        if (!current()) return;
        config = MatchConfig.preset(req.ruleset);
        const maxLength = config.maxLength;
        const playable = req.opponents.filter((o) => !problemWith(o.source, maxLength));
        setSkipped(req.opponents.filter((o) => !playable.includes(o)).map((o) => o.label));
        if (playable.length === 0) {
          setStatus({ kind: 'error', message: 'No opponent can be played under this ruleset.' });
          return;
        }
        if (req.from) {
          const bad = problemWith(req.from.source, Number.MAX_SAFE_INTEGER);
          if (bad) {
            setStatus({ kind: 'error', message: `${req.from.label}: ${bad}` });
            return;
          }
        }

        const opponents = playable.map((o) => o.source);
        const maxScore = 3 * req.rounds * opponents.length;
        const fitness = new Map<string, number>();
        workers = Array.from(
          { length: workerCount(navigator.hardwareConcurrency, req.population * opponents.length) },
          createWorker,
        );
        let pop = evolveInitial(config, req.population, breedSeed(runSeed, -1), req.from?.source);

        for (let g = 0; g < req.generations; g++) {
          const unscored = [...new Set(pop.filter((s) => !fitness.has(s)))];
          if (unscored.length > 0) {
            const jobs = planJobs(
              opponents.map((_, i) => i),
              req.rounds,
              { chunk: req.rounds, warriors: unscored.map((_, i) => i) },
            );
            setStatus({ kind: 'running', generation: g, jobsDone: 0, jobsTotal: jobs.length });
            const run = runPool({
              workers,
              jobs,
              keepAlive: true,
              init: {
                type: 'init',
                ruleset: req.ruleset,
                warriors: unscored,
                opponents,
                seed: runSeed,
              },
              onProgress: (_w, _o, _t, jobsDone) => {
                if (current()) {
                  setStatus({ kind: 'running', generation: g, jobsDone, jobsTotal: jobs.length });
                }
              },
            });
            cancelRef.current = run.cancel;
            const grid = await run.done;
            cancelRef.current = null;
            if (!current()) return;
            unscored.forEach((s, i) => {
              fitness.set(s, grid[i].reduce((n, t) => n + scoreOf(t), 0) / maxScore);
            });
          }

          const scores = pop.map((s) => fitness.get(s)!);
          let bestAt = 0;
          scores.forEach((f, i) => {
            if (f > scores[bestAt]) bestAt = i;
          });
          const best = scores[bestAt];
          const mean = scores.reduce((a, b) => a + b, 0) / scores.length;
          setHistory((h) => [...h, { generation: g, best, mean }]);
          // Read now: the updater may run after `pop` is reassigned below.
          const bestSource = pop[bestAt];
          setChampion((c) =>
            c && c.fitness >= best ? c : { source: bestSource, fitness: best, generation: g },
          );
          if (g < req.generations - 1) {
            pop = evolveNext(
              config,
              pop,
              Float64Array.from(scores),
              breedSeed(runSeed, g),
              EVOLVE_PARAMS.elite,
              EVOLVE_PARAMS.tournament,
              EVOLVE_PARAMS.mutationRate,
              EVOLVE_PARAMS.crossoverRate,
            );
          }
        }
        if (current()) setStatus({ kind: 'done' });
      } catch (e) {
        if (!(e instanceof CancelledError) && current()) {
          setStatus({ kind: 'error', message: messageOf(e) });
        }
      } finally {
        for (const w of workers) w.terminate();
        config?.free();
      }
    },
    [createWorker, stop],
  );

  return { status, history, champion, seed, skipped, start, stop };
}
