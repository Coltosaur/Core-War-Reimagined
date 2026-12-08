import { describe, expect, it } from 'vitest';
import { addTally, emptyTally, planJobs, scoreOf, workerCount } from './plan';

describe('planJobs', () => {
  it('covers every round of every opponent exactly once', () => {
    const jobs = planJobs([0, 2, 5], 37, { chunk: 10 });
    for (const opp of [0, 2, 5]) {
      const covered = jobs
        .filter((j) => j.opponent === opp)
        .flatMap((j) => Array.from({ length: j.count }, (_, i) => j.start + i));
      expect(covered).toEqual(Array.from({ length: 37 }, (_, i) => i));
    }
    expect(jobs).toHaveLength(3 * 4);
  });

  it('interleaves opponents so every row progresses together', () => {
    expect(planJobs([1, 2], 20, { chunk: 10 }).map((j) => [j.opponent, j.start])).toEqual([
      [1, 0],
      [2, 0],
      [1, 10],
      [2, 10],
    ]);
  });

  it('rejects nonsense sizes', () => {
    expect(() => planJobs([0], 0)).toThrow();
    expect(() => planJobs([0], 5, { chunk: 0 })).toThrow();
  });
});

describe('planJobs with a population', () => {
  it('covers every (warrior, opponent) round exactly once', () => {
    const jobs = planJobs([0, 1], 7, { chunk: 3, warriors: [0, 1, 2] });
    const seen = jobs.flatMap((j) =>
      Array.from({ length: j.count }, (_, i) => `${j.warrior}/${j.opponent}/${j.start + i}`),
    );
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toHaveLength(3 * 2 * 7);
  });
});

describe('tallies', () => {
  it('adds and scores 3/1/0', () => {
    const t = addTally({ wins: 2, ties: 1, losses: 0 }, { wins: 1, ties: 3, losses: 4 });
    expect(t).toEqual({ wins: 3, ties: 4, losses: 4 });
    expect(scoreOf(t)).toBe(13);
    expect(scoreOf(emptyTally())).toBe(0);
  });
});

describe('workerCount', () => {
  it('leaves a core for the UI, never fewer than one, never more than jobs', () => {
    expect(workerCount(8, 100)).toBe(7);
    expect(workerCount(1, 100)).toBe(1);
    expect(workerCount(undefined, 100)).toBe(1);
    expect(workerCount(16, 3)).toBe(3);
  });
});
