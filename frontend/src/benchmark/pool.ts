/**
 * Runs benchmark jobs across a pool of workers (#199). Jobs are handed out
 * one at a time as workers finish, so a slow job never holds up the others.
 *
 * With `keepAlive`, a run that finishes leaves its workers running, so the
 * caller can start the next run on them with a new `init` (evolution sends
 * one per generation, #200) instead of paying for fresh wasm workers. A
 * failed or cancelled run always terminates them.
 */
import { addTally, emptyTally, type Job, type Tally } from './plan';
import type { FromWorker, ToWorker } from './protocol';

/** The part of `Worker` the pool uses (a fake in tests). */
export type WorkerLike = {
  postMessage(message: ToWorker): void;
  terminate(): void;
  onmessage: ((e: MessageEvent<FromWorker>) => void) | null;
  onerror: ((e: ErrorEvent) => void) | null;
};

/** `tallies[warrior][opponent]`, sized by the init's two source lists. */
export type TallyGrid = Tally[][];

export type PoolRun = {
  /** Every (warrior, opponent) tally once every job is done. */
  done: Promise<TallyGrid>;
  /** Stop now: workers are terminated and `done` rejects with CancelledError. */
  cancel(): void;
};

export class CancelledError extends Error {
  constructor() {
    super('Benchmark cancelled');
    this.name = 'CancelledError';
  }
}

export function runPool(opts: {
  workers: WorkerLike[];
  init: Extract<ToWorker, { type: 'init' }>;
  jobs: Job[];
  /** Called after each job with that pairing's running tally. */
  onProgress?: (warrior: number, opponent: number, tally: Tally, jobsDone: number) => void;
  /** Leave the workers running when the run succeeds. */
  keepAlive?: boolean;
}): PoolRun {
  const { workers, init, jobs, onProgress, keepAlive = false } = opts;
  const tallies: TallyGrid = init.warriors.map(() => init.opponents.map(() => emptyTally()));
  let next = 0;
  let finished = 0;
  let settled = false;
  let resolve!: (t: TallyGrid) => void;
  let reject!: (e: Error) => void;
  const done = new Promise<TallyGrid>((res, rej) => {
    resolve = res;
    reject = rej;
  });

  const stop = (terminate: boolean) => {
    settled = true;
    for (const w of workers) {
      w.onmessage = null;
      w.onerror = null;
      if (terminate) w.terminate();
    }
  };
  const fail = (e: Error) => {
    if (settled) return;
    stop(true);
    reject(e);
  };
  const succeed = () => {
    stop(!keepAlive);
    resolve(tallies);
  };
  const feed = (w: WorkerLike) => {
    if (next < jobs.length) w.postMessage({ type: 'job', job: jobs[next++] });
  };

  if (jobs.length === 0) {
    succeed();
    return { done, cancel: () => {} };
  }

  for (const w of workers) {
    w.onerror = (e) => fail(new Error(e.message || 'benchmark worker crashed'));
    w.onmessage = ({ data }) => {
      if (settled) return;
      if (data.type === 'error') return fail(new Error(data.message));
      if (data.type === 'ready') return feed(w);
      const { job, wins, ties, losses } = data;
      const t = addTally(tallies[job.warrior][job.opponent], { wins, ties, losses });
      tallies[job.warrior][job.opponent] = t;
      finished++;
      onProgress?.(job.warrior, job.opponent, t, finished);
      if (finished === jobs.length) {
        succeed();
      } else {
        feed(w);
      }
    };
    w.postMessage(init);
  }

  return { done, cancel: () => fail(new CancelledError()) };
}
