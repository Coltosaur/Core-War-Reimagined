import { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { roundSeed } from 'core-war-engine';
import alertStyles from '../../components/alert.module.css';
import controls from '../../components/controls.module.css';
import { useWarriorLibrary } from '../../warriors/library';
import { RULESET_IDS, RULESET_CORE_SIZE, type RulesetId } from '../battlefield/battleRules';
import { roundsOf, scoreOf } from '../../benchmark/plan';
import { MAX_ROUNDS, useBenchmark } from '../../benchmark/useBenchmark';
import styles from './BenchmarkPage.module.css';

const RULESET_LABEL: Record<RulesetId, string> = {
  nano: 'Nano',
  tiny: 'Tiny',
  standard: "Standard '94",
  big: 'Big',
};

/**
 * Benchmark a warrior against many opponents over many rounds (#199), in
 * Web Workers so the page stays responsive. `?warrior=<id>` preselects.
 */
export default function BenchmarkPage() {
  const library = useWarriorLibrary();
  const [params] = useSearchParams();
  const fromUrl = params.get('warrior');
  // Until the user picks, follow ?warrior= — it may arrive with the server
  // sync after first render — falling back to the first warrior.
  const [chosenId, setChosenId] = useState<string | null>(null);
  const warriorId = chosenId ?? library.find((w) => w.id === fromUrl)?.id ?? library[0]?.id ?? '';
  const [ruleset, setRuleset] = useState<RulesetId>('standard');
  const [rounds, setRounds] = useState(50);
  // Classics on by default; your own warriors opt-in.
  const [picked, setPicked] = useState<Set<string>>(
    () => new Set(library.filter((w) => w.isPreset).map((w) => w.id)),
  );
  const { status, rows, seed, lastRequest, start, cancel } = useBenchmark();
  const running = status.kind === 'running' || status.kind === 'preparing';

  const warrior = library.find((w) => w.id === warriorId);
  const opponents = library.filter((w) => picked.has(w.id));

  const toggle = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const run = () => {
    if (!warrior || opponents.length === 0) return;
    void start({
      warrior,
      opponents,
      ruleset,
      rounds: Math.max(1, Math.min(MAX_ROUNDS, Math.floor(rounds) || 1)),
    });
  };

  const total = useMemo(() => {
    const played = rows.filter((r) => !r.error);
    const score = played.reduce((n, r) => n + scoreOf(r.tally), 0);
    const roundsPlayed = played.reduce((n, r) => n + roundsOf(r.tally), 0);
    return { score, max: 3 * roundsPlayed };
  }, [rows]);

  // Round 0 is the run's first round: the benchmarked warrior moves first,
  // so it is red, at the round's seeded placement.
  // Only while both warriors still have the source that was benchmarked:
  // the Battle page loads by id, so an edited (or deleted) warrior would
  // replay a different battle.
  const watchUrl = (opponentId: string) => {
    if (!lastRequest || seed === null) return null;
    const unchanged = (w: { id: string; source: string } | undefined) =>
      !!w && library.find((l) => l.id === w.id)?.source === w.source;
    const opponent = lastRequest.opponents.find((o) => o.id === opponentId);
    if (!unchanged(lastRequest.warrior) || !unchanged(opponent)) return null;
    const q = new URLSearchParams({
      red: lastRequest.warrior.id,
      green: opponentId,
      placement: 'random',
      seed: String(roundSeed(seed, 0)),
    });
    if (lastRequest.ruleset !== 'standard') q.set('ruleset', lastRequest.ruleset);
    return `/battle?${q}`;
  };

  return (
    <div className={styles.page}>
      <h1 className={styles.title}>Benchmark</h1>
      <p className={styles.hint}>
        Play one warrior against many opponents over many rounds, each round at a different seeded
        placement. Scoring is 3 per win and 1 per tie. To breed a warrior that scores well against a
        set of opponents, try <Link to="/evolve">Evolve</Link>.
      </p>

      <div className={controls.row}>
        <label className={controls.field}>
          Warrior
          <select
            className={controls.select}
            value={warriorId}
            disabled={running}
            onChange={(e) => setChosenId(e.target.value)}
          >
            {library.map((w) => (
              <option key={w.id} value={w.id}>
                {w.label}
              </option>
            ))}
          </select>
        </label>
        <label className={controls.field}>
          Ruleset
          <select
            className={controls.select}
            value={ruleset}
            disabled={running}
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
          Rounds
          <input
            type="number"
            className={controls.number}
            min={1}
            max={MAX_ROUNDS}
            value={rounds}
            disabled={running}
            onChange={(e) => setRounds(Number(e.target.value))}
          />
        </label>
      </div>

      <fieldset className={styles.opponents} disabled={running}>
        <legend>Opponents</legend>
        {library.map((w) => (
          <label key={w.id} className={styles.check}>
            <input type="checkbox" checked={picked.has(w.id)} onChange={() => toggle(w.id)} />
            {w.label}
          </label>
        ))}
      </fieldset>

      <div className={controls.row}>
        {running ? (
          <button type="button" className={controls.button} onClick={cancel}>
            Cancel
          </button>
        ) : (
          <button
            type="button"
            className={`${controls.button} ${controls.primary}`}
            onClick={run}
            disabled={!warrior || opponents.length === 0}
          >
            Run benchmark
          </button>
        )}
        {seed !== null && <span className={controls.field}>seed {seed}</span>}
      </div>

      {status.kind === 'preparing' && <p className={styles.hint}>Preparing…</p>}
      {status.kind === 'running' && (
        <progress
          className={styles.progress}
          value={status.jobsDone}
          max={status.jobsTotal}
          aria-label="Benchmark progress"
        />
      )}
      {status.kind === 'error' && (
        <p role="alert" className={alertStyles.error}>
          {status.message}
        </p>
      )}
      {status.kind === 'cancelled' && <p className={styles.hint}>Cancelled.</p>}

      {rows.length > 0 && (
        <>
          <p className={styles.summary} role="status">
            Score {total.score.toLocaleString()} of {total.max.toLocaleString()}
            {total.max > 0 && ` (${Math.round((100 * total.score) / total.max)}%)`}
            {status.kind === 'done' ? '' : '…'}
          </p>
          <table className={styles.table}>
            <thead>
              <tr>
                <th className={styles.name}>Opponent</th>
                <th>W</th>
                <th>T</th>
                <th>L</th>
                <th>Score</th>
                <th aria-label="Watch" />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const url = watchUrl(r.id);
                return (
                  <tr key={r.id}>
                    <td className={styles.name}>{r.label}</td>
                    {r.error ? (
                      <td colSpan={5} className={styles.rowError}>
                        Not played: {r.error}
                      </td>
                    ) : (
                      <>
                        <td>{r.tally.wins}</td>
                        <td>{r.tally.ties}</td>
                        <td>{r.tally.losses}</td>
                        <td>{scoreOf(r.tally)}</td>
                        <td>
                          {url && (
                            <Link to={url} aria-label={`Watch round 1 against ${r.label}`}>
                              Watch
                            </Link>
                          )}
                        </td>
                      </>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      )}
    </div>
  );
}
