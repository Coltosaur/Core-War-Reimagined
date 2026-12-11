/// <reference lib="webworker" />
// One benchmark worker: its own wasm engine instance, running jobs it is
// sent one at a time (#199). All the battle logic is the engine's
// `runRounds`. A kept-alive worker gets a fresh `init` per generation when
// evolving (#200), so the previous set's wasm objects are freed first:
// they live in wasm memory, which the garbage collector doesn't see.
import init, { MatchConfig, parseWarrior, runRounds, type ParsedWarrior } from 'core-war-engine';
import type { FromWorker, ToWorker } from './protocol';

declare const self: DedicatedWorkerGlobalScope;

type Ctx = {
  config: MatchConfig;
  warriors: ParsedWarrior[];
  opponents: ParsedWarrior[];
  seed: number;
};
let ctx: Ctx | null = null;

const post = (m: FromWorker) => self.postMessage(m);
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

function release(c: Ctx | null) {
  if (!c) return;
  c.config.free();
  for (const w of [...c.warriors, ...c.opponents]) w.free();
}

self.onmessage = async (e: MessageEvent<ToWorker>) => {
  const m = e.data;
  try {
    if (m.type === 'init') {
      await init();
      release(ctx);
      ctx = null;
      ctx = {
        config: MatchConfig.preset(m.ruleset),
        warriors: m.warriors.map((s) => parseWarrior(s)),
        opponents: m.opponents.map((s) => parseWarrior(s)),
        seed: m.seed,
      };
      post({ type: 'ready' });
    } else if (m.type === 'job') {
      if (!ctx) throw new Error('job before init');
      const { warrior, opponent, start, count } = m.job;
      const [wins, ties, losses] = runRounds(
        ctx.config,
        ctx.warriors[warrior],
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
