/** Messages between the benchmark pool and its workers (#199). */
import type { Job } from './plan';

export type ToWorker =
  /** Sent once: the ruleset and every warrior's source (index = opponent). */
  | { type: 'init'; ruleset: string; warrior: string; opponents: string[]; seed: number }
  | { type: 'job'; job: Job };

export type FromWorker =
  | { type: 'ready' }
  | { type: 'result'; job: Job; wins: number; ties: number; losses: number }
  | { type: 'error'; message: string };
