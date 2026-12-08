/// <reference lib="webworker" />
// One benchmark worker: its own wasm engine instance, running jobs it is
// sent one at a time (#199). All the battle logic is the engine's
// `runRounds`, the same code the native MCP server will use.
import init, { MatchConfig, parseWarrior, runRounds, type ParsedWarrior } from 'core-war-engine';
import type { FromWorker, ToWorker } from './protocol';

declare const self: DedicatedWorkerGlobalScope;

let ctx: {
  config: MatchConfig;
  warrior: ParsedWarrior;
  opponents: ParsedWarrior[];
  seed: number;
} | null = null;

const post = (m: FromWorker) => self.postMessage(m);
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

self.onmessage = async (e: MessageEvent<ToWorker>) => {
  const m = e.data;
  try {
    if (m.type === 'init') {
      await init();
      ctx = {
        config: MatchConfig.preset(m.ruleset),
        warrior: parseWarrior(m.warrior),
        opponents: m.opponents.map((s) => parseWarrior(s)),
        seed: m.seed,
      };
      post({ type: 'ready' });
    } else if (m.type === 'job') {
      if (!ctx) throw new Error('job before init');
      const { opponent, start, count } = m.job;
      const [wins, ties, losses] = runRounds(
        ctx.config,
        ctx.warrior,
        ctx.opponents[opponent],
        ctx.seed,
        start,
        count,
      );
      post({ type: 'result', job: m.job, wins, ties, losses });
    }
  } catch (err) {
    post({ type: 'error', message: message(err) });
  }
};
