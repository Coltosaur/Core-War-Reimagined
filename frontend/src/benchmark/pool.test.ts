import { describe, expect, it, vi } from 'vitest';
import { planJobs, type Tally } from './plan';
import { CancelledError, runPool, type WorkerLike } from './pool';
import type { FromWorker, ToWorker } from './protocol';

// A round's outcome as a pure function of (opponent, round), like the
// engine's: so any split must add up to the same totals.
const outcome = (opp: number, round: number) => (opp * 7 + round * 3) % 3; // 0 win, 1 tie, 2 loss

function expected(opp: number, rounds: number): Tally {
  const t = { wins: 0, ties: 0, losses: 0 };
  for (let r = 0; r < rounds; r++) {
    const o = outcome(opp, r);
    if (o === 0) t.wins++;
    else if (o === 1) t.ties++;
    else t.losses++;
  }
  return t;
}

class FakeWorker implements WorkerLike {
  onmessage: ((e: MessageEvent<FromWorker>) => void) | null = null;
  onerror: ((e: ErrorEvent) => void) | null = null;
  terminated = false;
  jobs: number[] = [];
  constructor(private behaviour: 'ok' | 'fail-on-job' | 'hang' = 'ok') {}
  private reply(m: FromWorker) {
    // Asynchronous, like a real worker.
    setTimeout(() => this.onmessage?.({ data: m } as MessageEvent<FromWorker>), 0);
  }
  postMessage(m: ToWorker) {
    if (m.type === 'init') return this.reply({ type: 'ready' });
    if (this.behaviour === 'hang') return;
    if (this.behaviour === 'fail-on-job') return this.reply({ type: 'error', message: 'boom' });
    this.jobs.push(m.job.start);
    const t = { wins: 0, ties: 0, losses: 0 };
    for (let r = m.job.start; r < m.job.start + m.job.count; r++) {
      const o = outcome(m.job.opponent, r);
      if (o === 0) t.wins++;
      else if (o === 1) t.ties++;
      else t.losses++;
    }
    this.reply({ type: 'result', job: m.job, ...t });
  }
  terminate() {
    this.terminated = true;
  }
}

const init: Extract<ToWorker, { type: 'init' }> = {
  type: 'init',
  ruleset: 'tiny',
  warrior: 'w',
  opponents: ['a', 'b', 'c'],
  seed: 1,
};

describe('runPool', () => {
  it('splits work across workers and aggregates to the single-run totals', async () => {
    const workers = [new FakeWorker(), new FakeWorker(), new FakeWorker()];
    const jobs = planJobs([0, 1, 2], 47, 5);
    const progress = vi.fn();
    const result = await runPool({ workers, init, jobs, onProgress: progress }).done;
    for (const opp of [0, 1, 2]) expect(result.get(opp)).toEqual(expected(opp, 47));
    expect(progress).toHaveBeenCalledTimes(jobs.length);
    // Every job ran exactly once, and the work was actually shared.
    expect(workers.reduce((n, w) => n + w.jobs.length, 0)).toBe(jobs.length);
    expect(workers.filter((w) => w.jobs.length > 0).length).toBeGreaterThan(1);
    expect(workers.every((w) => w.terminated)).toBe(true);
  });

  it('rejects on a worker error and stops every worker', async () => {
    const workers = [new FakeWorker(), new FakeWorker('fail-on-job')];
    const run = runPool({ workers, init, jobs: planJobs([0, 1], 50, 5) });
    await expect(run.done).rejects.toThrow('boom');
    expect(workers.every((w) => w.terminated)).toBe(true);
  });

  it('cancel terminates the workers and rejects with CancelledError', async () => {
    const workers = [new FakeWorker('hang'), new FakeWorker('hang')];
    const run = runPool({ workers, init, jobs: planJobs([0], 10) });
    run.cancel();
    await expect(run.done).rejects.toBeInstanceOf(CancelledError);
    expect(workers.every((w) => w.terminated)).toBe(true);
  });

  it('resolves immediately with no jobs', async () => {
    const w = new FakeWorker();
    const result = await runPool({ workers: [w], init, jobs: [] }).done;
    expect(result.size).toBe(0);
    expect(w.terminated).toBe(true);
  });
});
