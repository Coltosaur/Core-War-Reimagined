/**
 * Splitting a benchmark (one warrior against many opponents over many
 * rounds) into worker jobs, and adding their results back up (#199).
 *
 * The engine's rounds are addressed by index (`runRounds(.., start,
 * count)`), so any split adds up to exactly the single-run result.
 */

/** A slice of rounds of one warrior against one opponent: one worker call. */
export type Job = { warrior: number; opponent: number; start: number; count: number };

export type Tally = { wins: number; ties: number; losses: number };

/** Rounds per job: small enough to spread work and report progress often. */
export const DEFAULT_CHUNK = 10;

/**
 * Every (warrior, opponent, round range) job. Ordered round-chunk first, so
 * every row fills in at about the same rate instead of one at a time.
 * `warriors` defaults to the single benchmarked warrior, index 0.
 */
export function planJobs(
  opponents: number[],
  rounds: number,
  { chunk = DEFAULT_CHUNK, warriors = [0] }: { chunk?: number; warriors?: number[] } = {},
): Job[] {
  if (!Number.isInteger(rounds) || rounds < 1) throw new Error(`invalid round count ${rounds}`);
  if (!Number.isInteger(chunk) || chunk < 1) throw new Error(`invalid chunk size ${chunk}`);
  const jobs: Job[] = [];
  for (let start = 0; start < rounds; start += chunk) {
    const count = Math.min(chunk, rounds - start);
    for (const warrior of warriors) {
      for (const opponent of opponents) jobs.push({ warrior, opponent, start, count });
    }
  }
  return jobs;
}

export const emptyTally = (): Tally => ({ wins: 0, ties: 0, losses: 0 });

export function addTally(a: Tally, b: Tally): Tally {
  return { wins: a.wins + b.wins, ties: a.ties + b.ties, losses: a.losses + b.losses };
}

export const roundsOf = (t: Tally) => t.wins + t.ties + t.losses;

/** Standard Core War scoring: 3 per win, 1 per tie. */
export const scoreOf = (t: Tally) => 3 * t.wins + t.ties;

/** Workers to start: all cores but one (left for the UI), at least one. */
export function workerCount(hardwareConcurrency: number | undefined, jobs: number): number {
  const cores = hardwareConcurrency && hardwareConcurrency > 0 ? hardwareConcurrency : 2;
  return Math.max(1, Math.min(cores - 1, jobs));
}
