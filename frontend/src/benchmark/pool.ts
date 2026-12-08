/**
 * Runs benchmark jobs across a pool of workers (#199). Jobs are handed out
 * one at a time as workers finish, so a slow job never holds up the others.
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

export type PoolRun = {
  /** Tallies per opponent index once every job is done. */
  done: Promise<Map<number, Tally>>;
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
  /** Called after each job with that opponent's running tally. */
  onProgress?: (opponent: number, tally: Tally, jobsDone: number) => void;
}): PoolRun {
  const { workers, init, jobs, onProgress } = opts;
  const tallies = new Map<number, Tally>();
  for (const j of jobs) tallies.set(j.opponent, emptyTally());
  let next = 0;
  let finished = 0;
  let settled = false;
  let resolve!: (t: Map<number, Tally>) => void;
  let reject!: (e: Error) => void;
  const done = new Promise<Map<number, Tally>>((res, rej) => {
    resolve = res;
    reject = rej;
  });

  const stop = () => {
    settled = true;
    for (const w of workers) {
      w.onmessage = null;
      w.onerror = null;
      w.terminate();
    }
  };
  const fail = (e: Error) => {
    if (settled) return;
    stop();
    reject(e);
  };
  const feed = (w: WorkerLike) => {
    if (next < jobs.length) w.postMessage({ type: 'job', job: jobs[next++] });
  };

  if (jobs.length === 0) {
    stop();
    resolve(tallies);
    return { done, cancel: () => {} };
  }

  for (const w of workers) {
    w.onerror = (e) => fail(new Error(e.message || 'benchmark worker crashed'));
    w.onmessage = ({ data }) => {
      if (settled) return;
      if (data.type === 'error') return fail(new Error(data.message));
      if (data.type === 'ready') return feed(w);
      const { job, wins, ties, losses } = data;
      const t = addTally(tallies.get(job.opponent) ?? emptyTally(), { wins, ties, losses });
      tallies.set(job.opponent, t);
      finished++;
      onProgress?.(job.opponent, t, finished);
      if (finished === jobs.length) {
        stop();
        resolve(tallies);
      } else {
        feed(w);
      }
    };
    w.postMessage(init);
  }

  return { done, cancel: () => fail(new CancelledError()) };
}
