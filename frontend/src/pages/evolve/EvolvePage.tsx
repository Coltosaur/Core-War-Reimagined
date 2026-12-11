import { useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import alertStyles from '../../components/alert.module.css';
import controls from '../../components/controls.module.css';
import { createUserWarrior, useWarriorLibrary } from '../../warriors/library';
import { RULESET_IDS, RULESET_CORE_SIZE, type RulesetId } from '../battlefield/battleRules';
import { LIMITS, useEvolution } from '../../benchmark/useEvolution';
import EvolutionChart from './EvolutionChart';
import styles from './EvolvePage.module.css';

const RULESET_LABEL: Record<RulesetId, string> = {
  nano: 'Nano',
  tiny: 'Tiny',
  standard: "Standard '94",
  big: 'Big',
};

const clamp = (v: number, { min, max }: { min: number; max: number }) =>
  Math.max(min, Math.min(max, Math.floor(v) || min));

/** The champion's source with a `;name` line, ready to save. */
function named(source: string, name: string): string {
  const body = source
    .split('\n')
    // Bred, not written: drop the parent's name and author.
    .filter((l) => !/^;(name|author)\b/i.test(l.trim()))
    .join('\n');
  return body.startsWith(';redcode')
    ? body.replace(/^(;redcode[^\n]*\n)/, `$1;name ${name}\n`)
    : `;name ${name}\n${body}`;
}

/**
 * Evolve a warrior against a fixed set of opponents (#200), scored by the
 * benchmark in Web Workers. `?from=<id>` starts from a library warrior.
 */
export default function EvolvePage() {
  const library = useWarriorLibrary();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const fromUrl = params.get('from');
  const [chosenFrom, setChosenFrom] = useState<string | null>(null);
  // '' = random warriors. Follows ?from= until the user picks.
  const fromId = chosenFrom ?? (library.some((w) => w.id === fromUrl) ? fromUrl! : '');
  const [ruleset, setRuleset] = useState<RulesetId>('tiny');
  const [population, setPopulation] = useState(30);
  const [generations, setGenerations] = useState(30);
  const [rounds, setRounds] = useState(10);
  const [picked, setPicked] = useState<Set<string>>(
    () => new Set(library.filter((w) => w.isPreset).map((w) => w.id)),
  );
  const [saved, setSaved] = useState<{ source: string; id: string } | null>(null);
  const savedRef = useRef<{ source: string; id: string } | null>(null);
  const { status, history, champion, seed, skipped, start, stop } = useEvolution();
  const busy = status.kind === 'running' || status.kind === 'preparing';
  const opponents = library.filter((w) => picked.has(w.id));

  const toggle = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const run = () => {
    if (opponents.length === 0) return;
    setSaved(null);
    savedRef.current = null;
    void start({
      ruleset,
      opponents,
      rounds: clamp(rounds, LIMITS.rounds),
      population: clamp(population, LIMITS.population),
      generations: clamp(generations, LIMITS.generations),
      from: library.find((w) => w.id === fromId),
    });
  };

  /** Saves the champion once (as a local warrior) and returns its id. */
  const saveChampion = (): string | null => {
    if (!champion) return null;
    // The ref, not state, so a double click can't save twice.
    if (savedRef.current?.source === champion.source) return savedRef.current.id;
    const label = `Evolved ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`;
    const w = createUserWarrior(label, named(champion.source, label));
    savedRef.current = { source: champion.source, id: w.id };
    setSaved(savedRef.current);
    return w.id;
  };

  const go = (path: string) => {
    const id = saveChampion();
    if (id) navigate(`${path}${encodeURIComponent(id)}`);
  };

  return (
    <div className={styles.page}>
      <h1 className={styles.title}>Evolve</h1>
      <p className={styles.hint}>
        Breed warriors against a set of opponents. Each generation is scored by the benchmark (3 per
        win, 1 per tie); the best survive unchanged and the rest are bred from winners of small
        tournaments, with crossover and mutation.
      </p>

      <div className={controls.row}>
        <label className={controls.field}>
          Start from
          <select
            className={controls.select}
            value={fromId}
            disabled={busy}
            onChange={(e) => setChosenFrom(e.target.value)}
          >
            <option value="">Random warriors</option>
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
      </div>
      <div className={controls.row}>
        {(
          [
            ['Population', population, setPopulation, LIMITS.population],
            ['Generations', generations, setGenerations, LIMITS.generations],
            ['Rounds per opponent', rounds, setRounds, LIMITS.rounds],
          ] as const
        ).map(([label, value, set, lim]) => (
          <label key={label} className={controls.field}>
            {label}
            <input
              type="number"
              className={controls.number}
              min={lim.min}
              max={lim.max}
              value={value}
              disabled={busy}
              onChange={(e) => set(Number(e.target.value))}
            />
          </label>
        ))}
      </div>

      <fieldset className={styles.opponents} disabled={busy}>
        <legend>Opponents</legend>
        {library.map((w) => (
          <label key={w.id} className={styles.check}>
            <input type="checkbox" checked={picked.has(w.id)} onChange={() => toggle(w.id)} />
            {w.label}
          </label>
        ))}
      </fieldset>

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
            disabled={opponents.length === 0}
          >
            Evolve
          </button>
        )}
        {seed !== null && <span className={controls.field}>seed {seed}</span>}
      </div>

      {status.kind === 'preparing' && <p className={styles.hint}>Preparing…</p>}
      {status.kind === 'running' && (
        <>
          <p className={styles.hint} role="status">
            Generation {status.generation + 1} of {clamp(generations, LIMITS.generations)}
          </p>
          <progress
            className={styles.progress}
            value={status.jobsDone}
            max={status.jobsTotal}
            aria-label="Generation progress"
          />
        </>
      )}
      {status.kind === 'stopped' && <p className={styles.hint}>Stopped.</p>}
      {status.kind === 'done' && <p className={styles.hint}>Done.</p>}
      {status.kind === 'error' && (
        <p role="alert" className={alertStyles.error}>
          {status.message}
        </p>
      )}
      {skipped.length > 0 && (
        <p className={styles.hint}>Not used (don't fit this ruleset): {skipped.join(', ')}</p>
      )}

      <EvolutionChart history={history} />

      {champion && (
        <section className={styles.champion} aria-label="Champion">
          <h2>
            Champion: {Math.round(champion.fitness * 100)}% (generation {champion.generation + 1})
          </h2>
          <pre className={styles.source}>{champion.source}</pre>
          <div className={controls.row}>
            <button type="button" className={controls.button} onClick={saveChampion}>
              {saved?.source === champion.source ? 'Saved' : 'Save to My Warriors'}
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
    </div>
  );
}
