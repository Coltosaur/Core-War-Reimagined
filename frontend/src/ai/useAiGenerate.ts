import { useCallback, useEffect, useRef, useState } from 'react';
import Anthropic from '@anthropic-ai/sdk';
import init, { MatchConfig, parseWarrior } from 'core-war-engine';
import { defaultWorker, type BenchmarkWarrior } from '../benchmark/useBenchmark';
import { messageOf, problemWith } from '../benchmark/fit';
import { planJobs, scoreOf, workerCount } from '../benchmark/plan';
import { CancelledError, runPool, type WorkerLike } from '../benchmark/pool';
import { newSeed, type RulesetId } from '../pages/battlefield/battleRules';
import {
  agentErrorMessage,
  runAgent,
  type AgentEvent,
  type MessagesClient,
  type TestOutcome,
} from './agent';
import { getApiKey, getModel } from './settings';

export type GenerateRequest = {
  /** The account whose stored key is used. */
  owner: string;
  request: string;
  ruleset: RulesetId;
  opponents: BenchmarkWarrior[];
  rounds: number;
  maxTests: number;
};

export type GenerateStatus =
  | { kind: 'idle' }
  | { kind: 'running'; testing: boolean }
  | { kind: 'done' }
  | { kind: 'stopped' }
  | { kind: 'error'; message: string };

/** The SDK in the browser, with the player's own key (#201). */
export const defaultClient = (apiKey: string): MessagesClient =>
  new Anthropic({ apiKey, dangerouslyAllowBrowser: true }).beta.messages;

const RULESET_NAME: Record<RulesetId, string> = {
  nano: 'Nano',
  tiny: 'Tiny',
  standard: "Standard '94",
  big: 'Big',
};

function describeContext(
  ruleset: RulesetId,
  c: MatchConfig,
  opponents: BenchmarkWarrior[],
  rounds: number,
): string {
  const opp = opponents.map((o) => `--- ${o.label} ---\n${o.source.trim()}`).join('\n\n');
  return [
    `Ruleset: ${RULESET_NAME[ruleset]}. Core size ${c.coreSize}, at most ${c.maxLength} instructions, at most ${c.maxProcesses} processes per warrior, ${c.maxSteps} steps per round (then a tie), warriors at least ${c.minDistance} cells apart.`,
    `Scoring: ${rounds} rounds against each opponent, each at a different seeded random placement, with the first move alternating. 3 points per win, 1 per tie. Every test uses the same placements, so scores are comparable.`,
    `Opponents:\n\n${opp}`,
  ].join('\n\n');
}

/**
 * Has Claude write, test and revise a warrior (#201). The key comes from
 * this browser's storage and goes only to api.anthropic.com; test_warrior
 * runs on the benchmark workers (#199).
 */
export function useAiGenerate(
  createWorker: () => WorkerLike = defaultWorker,
  createClient: (apiKey: string) => MessagesClient = defaultClient,
) {
  const [status, setStatus] = useState<GenerateStatus>({ kind: 'idle' });
  const [events, setEvents] = useState<AgentEvent[]>([]);
  const [skipped, setSkipped] = useState<string[]>([]);
  const runIdRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const poolCancelRef = useRef<(() => void) | null>(null);

  const stop = useCallback(() => {
    runIdRef.current++;
    abortRef.current?.abort();
    poolCancelRef.current?.();
    setStatus((s) => (s.kind === 'running' ? { kind: 'stopped' } : s));
  }, []);

  useEffect(() => stop, [stop]);

  const start = useCallback(
    async (req: GenerateRequest) => {
      stop();
      const id = ++runIdRef.current;
      const current = () => runIdRef.current === id;
      const ac = new AbortController();
      abortRef.current = ac;
      setEvents([]);
      setSkipped([]);

      const apiKey = getApiKey(req.owner);
      if (!apiKey) {
        setStatus({
          kind: 'error',
          message: 'Add your Anthropic API key in Account Settings first.',
        });
        return;
      }
      setStatus({ kind: 'running', testing: false });

      let config: MatchConfig | null = null;
      try {
        await init();
        if (!current()) return;
        config = MatchConfig.preset(req.ruleset);
        const maxLength = config.maxLength;
        const playable = req.opponents.filter((o) => problemWith(o.source, maxLength) === null);
        setSkipped(req.opponents.filter((o) => !playable.includes(o)).map((o) => o.label));
        if (playable.length === 0) {
          setStatus({ kind: 'error', message: 'None of the opponents fit this ruleset.' });
          return;
        }
        const seed = newSeed();
        const maxScore = 3 * req.rounds * playable.length;

        const test = async (source: string): Promise<TestOutcome> => {
          let instructions: number;
          try {
            const w = parseWarrior(source);
            instructions = w.instructionCount();
            w.free();
          } catch (e) {
            return { ok: false, error: `Parse error: ${messageOf(e)}` };
          }
          if (instructions > maxLength) {
            return {
              ok: false,
              error: `${instructions} instructions; this ruleset allows at most ${maxLength}.`,
            };
          }
          const jobs = planJobs(
            playable.map((_, i) => i),
            req.rounds,
          );
          const workers = Array.from(
            { length: workerCount(navigator.hardwareConcurrency, jobs.length) },
            createWorker,
          );
          const run = runPool({
            workers,
            jobs,
            init: {
              type: 'init',
              ruleset: req.ruleset,
              warriors: [source],
              opponents: playable.map((o) => o.source),
              seed,
            },
          });
          poolCancelRef.current = run.cancel;
          if (current()) setStatus({ kind: 'running', testing: true });
          try {
            const [tallies] = await run.done;
            const rows = playable.map((o, i) => ({ label: o.label, ...tallies[i] }));
            return {
              ok: true,
              instructions,
              rows,
              score: tallies.reduce((s, t) => s + scoreOf(t), 0),
              maxScore,
            };
          } catch (e) {
            if (e instanceof CancelledError) throw e;
            return { ok: false, error: `The benchmark failed: ${agentErrorMessage(e)}` };
          } finally {
            if (poolCancelRef.current === run.cancel) poolCancelRef.current = null;
            if (current()) setStatus({ kind: 'running', testing: false });
          }
        };

        await runAgent({
          client: createClient(apiKey),
          model: getModel(),
          brief: {
            request: req.request,
            context: describeContext(req.ruleset, config, playable, req.rounds),
            maxTests: req.maxTests,
          },
          test,
          signal: ac.signal,
          onEvent: (e) => {
            if (current()) setEvents((list) => [...list, e]);
          },
        });
        if (current()) setStatus({ kind: 'done' });
      } catch (e) {
        if (!current() || ac.signal.aborted || e instanceof CancelledError) return;
        setStatus({ kind: 'error', message: agentErrorMessage(e) });
      } finally {
        config?.free();
      }
    },
    [stop, createWorker, createClient],
  );

  return { status, events, skipped, start, stop };
}
