import { useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import controls from '../../components/controls.module.css';
import { RULESET_CORE_SIZE, RULESET_IDS, type RulesetId } from '../battlefield/battleRules';
import { createUserWarrior, useWarriorLibrary } from '../../warriors/library';
import { useAiEnabled } from '../../ai/useAiEnabled';
import { useAuth } from '../../api/useAuth';
import { useAiGenerate } from '../../ai/useAiGenerate';
import { getApiKey } from '../../ai/settings';
import type { TestOutcome } from '../../ai/agent';
import styles from './GeneratePage.module.css';

const RULESET_LABEL: Record<RulesetId, string> = {
  nano: 'Nano',
  tiny: 'Tiny',
  standard: "Standard '94",
  big: 'Big',
};

const ROUNDS = { min: 1, max: 100, initial: 20 };
const TESTS = { min: 1, max: 10, initial: 5 };

const clamp = (v: number, lo: number, hi: number) =>
  Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : lo;

const pct = (o: Extract<TestOutcome, { ok: true }>) =>
  o.maxScore > 0 ? Math.round((100 * o.score) / o.maxScore) : 0;

/** The highest-scoring test so far; `n` is its index in the transcript. */
type Best = { source: string; outcome: Extract<TestOutcome, { ok: true }>; n: number };

const nameOf = (source: string) => /^\s*;name\s+(.+)$/im.exec(source)?.[1].trim() ?? null;

/**
 * Claude writes, tests and revises a warrior from a description (#201),
 * with the player's own API key. Shown to accounts with AI enabled.
 */
export default function GeneratePage() {
  const aiEnabled = useAiEnabled();
  const owner = useAuth().user?.user_id ?? null;
  if (aiEnabled === undefined) return <main className={styles.page} aria-busy="true" />;
  if (!aiEnabled || !owner) {
    return (
      <main className={styles.page}>
        <h1 className={styles.title}>AI generator</h1>
        <p className={styles.hint}>AI warrior generation isn&apos;t enabled for this account.</p>
      </main>
    );
  }
  // Keyed by account and mounted only while AI is on: logging out (or in
  // as someone else) unmounts it, which stops a run and drops its transcript.
  return <Generator key={owner} owner={owner} />;
}

function Generator({ owner }: { owner: string }) {
  const library = useWarriorLibrary();
  const navigate = useNavigate();
  const { status, events, skipped, start, stop } = useAiGenerate();
  const [request, setRequest] = useState('');
  const [ruleset, setRuleset] = useState<RulesetId>('standard');
  const [rounds, setRounds] = useState(String(ROUNDS.initial));
  const [tests, setTests] = useState(String(TESTS.initial));
  const savedRef = useRef<{ source: string; id: string } | null>(null);
  const [saved, setSaved] = useState<{ source: string; id: string } | null>(null);
  const opponents = useMemo(() => library.filter((w) => w.isPreset), [library]);
  const busy = status.kind === 'running';

  const best = useMemo((): Best | null => {
    let top: Best | null = null;
    for (const [n, e] of events.entries()) {
      if (e.kind === 'test' && e.outcome.ok && (!top || e.outcome.score > top.outcome.score)) {
        top = { source: e.source, outcome: e.outcome, n };
      }
    }
    return top;
  }, [events]);

  const hasKey = getApiKey(owner) !== null;

  const run = () => {
    if (!request.trim()) return;
    savedRef.current = null;
    setSaved(null);
    void start({
      owner,
      request: request.trim(),
      ruleset,
      opponents: opponents.map((w) => ({ id: w.id, label: w.label, source: w.source })),
      rounds: clamp(Number(rounds), ROUNDS.min, ROUNDS.max),
      maxTests: clamp(Number(tests), TESTS.min, TESTS.max),
    });
  };

  /** Saves the best warrior once (as a local warrior) and returns its id. */
  const saveBest = (): string | null => {
    if (!best) return null;
    if (savedRef.current?.source === best.source) return savedRef.current.id;
    const label =
      nameOf(best.source) ??
      `AI warrior ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`;
    const w = createUserWarrior(label, best.source);
    savedRef.current = { source: best.source, id: w.id };
    setSaved(savedRef.current);
    return w.id;
  };

  const go = (path: string) => {
    const id = saveBest();
    if (id) navigate(`${path}${encodeURIComponent(id)}`);
  };

  let testNo = 0;
  return (
    <main className={styles.page}>
      <h1 className={styles.title}>AI generator</h1>
      <p className={styles.hint}>
        Describe a warrior and Claude writes it, tests it against the classic warriors, and revises
        it. It runs on your own Anthropic API key, which you can change in{' '}
        <Link to="/profile">Account Settings</Link>.
      </p>
      {!hasKey && (
        <p className={styles.hint} role="alert">
          Add your Anthropic API key in <Link to="/profile">Account Settings</Link> to start.
        </p>
      )}

      <label className={styles.field}>
        What should the warrior do?
        <textarea
          className={`${controls.input} ${styles.request}`}
          rows={4}
          maxLength={4000}
          value={request}
          disabled={busy}
          placeholder="An aggressive bomber that splits early and survives imps"
          onChange={(e) => setRequest(e.target.value)}
        />
      </label>
      <div className={controls.row}>
        <label className={controls.field}>
          Ruleset
          <select
            className={controls.select}
            value={ruleset}
            disabled={busy}
            onChange={(e) => setRuleset(e.target.value as RulesetId)}
          >
            {RULESET_IDS.map((id) => (
              <option key={id} value={id}>
                {RULESET_LABEL[id]} ({RULESET_CORE_SIZE[id].toLocaleString()})
              </option>
            ))}
          </select>
        </label>
        <label className={controls.field}>
          Rounds per opponent
          <input
            className={controls.number}
            type="number"
            min={ROUNDS.min}
            max={ROUNDS.max}
            value={rounds}
            disabled={busy}
            onChange={(e) => setRounds(e.target.value)}
          />
        </label>
        <label className={controls.field}>
          Tests
          <input
            className={controls.number}
            type="number"
            min={TESTS.min}
            max={TESTS.max}
            value={tests}
            disabled={busy}
            onChange={(e) => setTests(e.target.value)}
          />
        </label>
      </div>
      <div className={controls.row}>
        {busy ? (
          <button type="button" className={controls.button} onClick={stop}>
            Stop
          </button>
        ) : (
          <button
            type="button"
            className={`${controls.button} ${controls.primary}`}
            onClick={run}
            disabled={!hasKey || !request.trim()}
          >
            Generate
          </button>
        )}
      </div>

      {status.kind === 'running' && (
        <p className={styles.hint} role="status">
          {status.testing ? 'Testing a warrior…' : 'Claude is working…'}
        </p>
      )}
      {status.kind === 'stopped' && <p className={styles.hint}>Stopped.</p>}
      {status.kind === 'error' && (
        <p className={styles.error} role="alert">
          {status.message}
        </p>
      )}
      {skipped.length > 0 && (
        <p className={styles.hint}>Not used (don&apos;t fit this ruleset): {skipped.join(', ')}</p>
      )}

      {events.length > 0 && (
        <ol className={styles.transcript} aria-label="Transcript">
          {events.map((e, i) => {
            if (e.kind === 'text') {
              // Plain text, never HTML: the model's output is untrusted.
              return (
                <li key={i} className={styles.say}>
                  {e.text}
                </li>
              );
            }
            testNo++;
            return (
              <li key={i} className={styles.test}>
                <details open={i === best?.n}>
                  <summary>
                    Test {testNo}: {nameOf(e.source) ?? 'unnamed'} —{' '}
                    {e.outcome.ok ? `${pct(e.outcome)}%` : 'failed'}
                    {i === best?.n && ' (best)'}
                  </summary>
                  <pre className={styles.source}>{e.source}</pre>
                  {e.outcome.ok ? (
                    <table className={styles.table}>
                      <thead>
                        <tr>
                          <th scope="col">Opponent</th>
                          <th scope="col">W</th>
                          <th scope="col">T</th>
                          <th scope="col">L</th>
                        </tr>
                      </thead>
                      <tbody>
                        {e.outcome.rows.map((r) => (
                          <tr key={r.label}>
                            <th scope="row">{r.label}</th>
                            <td>{r.wins}</td>
                            <td>{r.ties}</td>
                            <td>{r.losses}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  ) : (
                    <p className={styles.error}>{e.outcome.error}</p>
                  )}
                </details>
              </li>
            );
          })}
        </ol>
      )}

      {best && (
        <section className={styles.best} aria-label="Best warrior">
          <h2>
            Best: {nameOf(best.source) ?? 'unnamed'}, {pct(best.outcome)}%
          </h2>
          <div className={controls.row}>
            <button type="button" className={controls.button} onClick={saveBest}>
              {saved?.source === best.source ? 'Saved' : 'Save to My Warriors'}
            </button>
            <button
              type="button"
              className={controls.button}
              onClick={() => go('/builder?warrior=')}
            >
              Open in Builder &rarr;
            </button>
            <button
              type="button"
              className={controls.button}
              onClick={() => go('/benchmark?warrior=')}
            >
              Benchmark &rarr;
            </button>
          </div>
        </section>
      )}
    </main>
  );
}
