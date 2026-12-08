import { useCallback, useEffect, useRef, useState } from 'react';
import init, { MatchConfig, parseWarrior } from 'core-war-engine';
import type { RulesetId } from '../pages/battlefield/battleRules';
import { newSeed } from '../pages/battlefield/battleRules';
import { emptyTally, planJobs, workerCount, type Tally } from './plan';
import { CancelledError, runPool, type WorkerLike } from './pool';

/** One opponent's line in the results table. */
export type BenchmarkRow = {
  id: string;
  label: string;
  tally: Tally;
  /** Set when this opponent can't be played under the ruleset (not run). */
  error?: string;
};

export type BenchmarkStatus =
  | { kind: 'idle' }
  /** Loading the engine and checking the warriors; workers not started yet. */
  | { kind: 'preparing' }
  | { kind: 'running'; jobsDone: number; jobsTotal: number }
  | { kind: 'done' }
  | { kind: 'cancelled' }
  | { kind: 'error'; message: string };

export type BenchmarkWarrior = { id: string; label: string; source: string };

export type BenchmarkRequest = {
  warrior: BenchmarkWarrior;
  opponents: BenchmarkWarrior[];
  ruleset: RulesetId;
  rounds: number;
};

/** Upper bound on rounds per opponent, to keep a run to a sane length. */
export const MAX_ROUNDS = 1000;

const defaultWorker = (): WorkerLike =>
  new Worker(new URL('./benchmark.worker.ts', import.meta.url), {
    type: 'module',
  }) as unknown as WorkerLike;

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Checks a source can be played under `ruleset` (parses, fits max length),
 * on the main thread, so problems show per row instead of failing workers.
 */
function problemWith(source: string, maxLength: number): string | null {
  try {
    const n = parseWarrior(source).instructionCount();
    return n > maxLength ? `${n} instructions; this ruleset allows ${maxLength}` : null;
  } catch (e) {
    return `doesn't parse: ${messageOf(e)}`;
  }
}

/**
 * Runs a benchmark (#199): the warrior against each opponent for `rounds`
 * rounds, spread over a pool of Web Workers so the page stays responsive.
 */
export function useBenchmark(createWorker: () => WorkerLike = defaultWorker) {
  const [status, setStatus] = useState<BenchmarkStatus>({ kind: 'idle' });
  const [rows, setRows] = useState<BenchmarkRow[]>([]);
  const [seed, setSeed] = useState<number | null>(null);
  const [lastRequest, setLastRequest] = useState<BenchmarkRequest | null>(null);
  const cancelRef = useRef<(() => void) | null>(null);
  // Bumped by every start and by unmount. A run whose id is no longer
  // current stops at its next await and never writes state, so a second
  // click (or leaving the page) during the wasm load can't leave two runs,
  // or an orphaned one, going.
  const runIdRef = useRef(0);

  // Leaving the page stops the workers, and any run still preparing.
  useEffect(
    () => () => {
      runIdRef.current++;
      cancelRef.current?.();
    },
    [],
  );

  const start = useCallback(
    async (req: BenchmarkRequest) => {
      const id = ++runIdRef.current;
      const current = () => runIdRef.current === id;
      cancelRef.current?.();
      cancelRef.current = null;
      const runSeed = newSeed();
      setSeed(runSeed);
      setLastRequest(req);
      setRows([]);
      setStatus({ kind: 'preparing' });

      let run: ReturnType<typeof runPool>;
      let jobsTotal: number;
      try {
        await init();
        if (!current()) return;
        const config = MatchConfig.preset(req.ruleset);
        const maxLength = config.maxLength;
        config.free();

        const own = problemWith(req.warrior.source, maxLength);
        if (own) {
          setStatus({ kind: 'error', message: `${req.warrior.label}: ${own}` });
          return;
        }
        const initial: BenchmarkRow[] = req.opponents.map((o) => {
          const problem = problemWith(o.source, maxLength);
          return {
            id: o.id,
            label: o.label,
            tally: emptyTally(),
            ...(problem ? { error: problem } : {}),
          };
        });
        setRows(initial);
        const playable = initial.flatMap((r, i) => (r.error ? [] : [i]));
        if (playable.length === 0) {
          setStatus({ kind: 'error', message: 'No opponent can be played under this ruleset.' });
          return;
        }

        // Workers only see playable opponents, so a bad one can't fail the
        // run: job opponent k is row playable[k].
        const jobs = planJobs(
          playable.map((_, k) => k),
          req.rounds,
        );
        jobsTotal = jobs.length;
        const workers = Array.from(
          { length: workerCount(navigator.hardwareConcurrency, jobs.length) },
          createWorker,
        );
        run = runPool({
          workers,
          jobs,
          init: {
            type: 'init',
            ruleset: req.ruleset,
            warriors: [req.warrior.source],
            opponents: playable.map((i) => req.opponents[i].source),
            seed: runSeed,
          },
          onProgress: (_warrior, opponent, tally, jobsDone) => {
            if (!current()) return;
            const row = playable[opponent];
            setRows((prev) => prev.map((r, i) => (i === row ? { ...r, tally } : r)));
            setStatus({ kind: 'running', jobsDone, jobsTotal });
          },
        });
      } catch (e) {
        if (current()) setStatus({ kind: 'error', message: messageOf(e) });
        return;
      }
      cancelRef.current = run.cancel;
      setStatus({ kind: 'running', jobsDone: 0, jobsTotal });
      try {
        await run.done;
        if (current()) setStatus({ kind: 'done' });
      } catch (e) {
        if (current()) {
          setStatus(
            e instanceof CancelledError
              ? { kind: 'cancelled' }
              : { kind: 'error', message: messageOf(e) },
          );
        }
      } finally {
        if (cancelRef.current === run.cancel) cancelRef.current = null;
      }
    },
    [createWorker],
  );

  const cancel = useCallback(() => {
    // Cancelling while preparing abandons the run before workers start.
    if (cancelRef.current) cancelRef.current();
    else if (runIdRef.current > 0) {
      runIdRef.current++;
      setStatus((s) => (s.kind === 'preparing' ? { kind: 'cancelled' } : s));
    }
  }, []);

  return { status, rows, seed, lastRequest, start, cancel };
}
