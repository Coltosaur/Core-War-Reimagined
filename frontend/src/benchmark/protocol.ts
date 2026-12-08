/** Messages between the benchmark pool and its workers (#199, #200). */
import type { Job } from './plan';

export type ToWorker =
  /**
   * The ruleset and every source a job can name: `warriors` are the side
   * being scored (one for a benchmark, a population when evolving),
   * `opponents` the fixed set. Sent again to a kept-alive worker to load
   * a new set (e.g. the next generation).
   */
  | { type: 'init'; ruleset: string; warriors: string[]; opponents: string[]; seed: number }
  | { type: 'job'; job: Job };

export type FromWorker =
  | { type: 'ready' }
  | { type: 'result'; job: Job; wins: number; ties: number; losses: number }
  | { type: 'error'; message: string };
