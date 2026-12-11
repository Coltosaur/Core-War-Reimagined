import { describe, expect, it, vi } from 'vitest';
import { planJobs, type Tally } from './plan';
import { CancelledError, runPool, type WorkerLike } from './pool';
import type { FromWorker, ToWorker } from './protocol';

// A round's outcome as a pure function of (opponent, round), like the
// engine's: so any split must add up to the same totals.
const outcome = (opp: number, round: number, warrior = 0) => (opp * 7 + round * 3 + warrior) % 3; // 0 win, 1 tie, 2 loss

function expected(opp: number, rounds: number, warrior = 0): Tally {
  const t = { wins: 0, ties: 0, losses: 0 };
  for (let r = 0; r < rounds; r++) {
    const o = outcome(opp, r, warrior);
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
  inits = 0;
  jobs: number[] = [];
  constructor(private behaviour: 'ok' | 'fail-on-job' | 'hang' = 'ok') {}
  private reply(m: FromWorker) {
    // Asynchronous, like a real worker.
    setTimeout(() => this.onmessage?.({ data: m } as MessageEvent<FromWorker>), 0);
  }
  postMessage(m: ToWorker) {
    if (m.type === 'init') {
      this.inits++;
      return this.reply({ type: 'ready' });
    }
    if (this.behaviour === 'hang') return;
    if (this.behaviour === 'fail-on-job') return this.reply({ type: 'error', message: 'boom' });
    this.jobs.push(m.job.start);
    const t = { wins: 0, ties: 0, losses: 0 };
    for (let r = m.job.start; r < m.job.start + m.job.count; r++) {
      const o = outcome(m.job.opponent, r, m.job.warrior);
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
  warriors: ['w'],
  opponents: ['a', 'b', 'c'],
  seed: 1,
};

describe('runPool', () => {
  it('splits work across workers and aggregates to the single-run totals', async () => {
    const workers = [new FakeWorker(), new FakeWorker(), new FakeWorker()];
    const jobs = planJobs([0, 1, 2], 47, { chunk: 5 });
    const progress = vi.fn();
    const result = await runPool({ workers, init, jobs, onProgress: progress }).done;
    for (const opp of [0, 1, 2]) expect(result[0][opp]).toEqual(expected(opp, 47));
    expect(progress).toHaveBeenCalledTimes(jobs.length);
    // Every job ran exactly once, and the work was actually shared.
    expect(workers.reduce((n, w) => n + w.jobs.length, 0)).toBe(jobs.length);
    expect(workers.filter((w) => w.jobs.length > 0).length).toBeGreaterThan(1);
    expect(workers.every((w) => w.terminated)).toBe(true);
  });

  it('rejects on a worker error and stops every worker', async () => {
    const workers = [new FakeWorker(), new FakeWorker('fail-on-job')];
    const run = runPool({ workers, init, jobs: planJobs([0, 1], 50, { chunk: 5 }) });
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
    expect(result).toEqual([[0, 0, 0].map(() => ({ wins: 0, ties: 0, losses: 0 }))]);
    expect(w.terminated).toBe(true);
  });

  it('scores every warrior of a population against every opponent', async () => {
    const workers = [new FakeWorker(), new FakeWorker()];
    const pop = { ...init, warriors: ['w0', 'w1', 'w2', 'w3'] };
    const jobs = planJobs([0, 1, 2], 13, { chunk: 4, warriors: [0, 1, 2, 3] });
    const progress = vi.fn();
    const result = await runPool({ workers, init: pop, jobs, onProgress: progress }).done;
    for (const w of [0, 1, 2, 3]) {
      for (const opp of [0, 1, 2]) expect(result[w][opp]).toEqual(expected(opp, 13, w));
    }
    expect(progress).toHaveBeenLastCalledWith(
      expect.any(Number),
      expect.any(Number),
      expect.any(Object),
      jobs.length,
    );
  });

  it('keepAlive leaves the workers for the next run, which re-inits them', async () => {
    const workers = [new FakeWorker(), new FakeWorker()];
    const first = await runPool({ workers, init, jobs: planJobs([0], 10), keepAlive: true }).done;
    expect(first[0][0]).toEqual(expected(0, 10));
    expect(workers.some((w) => w.terminated)).toBe(false);
    const gen2 = { ...init, warriors: ['a', 'b'] };
    const second = await runPool({
      workers,
      init: gen2,
      jobs: planJobs([1], 6, { warriors: [0, 1] }),
      keepAlive: true,
    }).done;
    expect(second[1][1]).toEqual(expected(1, 6, 1));
    expect(workers.every((w) => w.inits === 2)).toBe(true);
    expect(workers.some((w) => w.terminated)).toBe(false);
  });

  it('a failure still terminates kept-alive workers', async () => {
    const workers = [new FakeWorker('fail-on-job')];
    const run = runPool({ workers, init, jobs: planJobs([0], 5), keepAlive: true });
    await expect(run.done).rejects.toThrow('boom');
    expect(workers[0].terminated).toBe(true);
  });
});
