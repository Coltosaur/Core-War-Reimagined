import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { listLiveMatches, type LiveMatch } from '../../api/matches';
import { warriorText } from '../../core/warriorColors';
import styles from './LiveMatchList.module.css';

/** How often the list refreshes. Matches last seconds to a minute. */
export const LIVE_POLL_MS = 5_000;

/**
 * Rated matches playing right now, each a link into the viewer as a
 * spectator (#51). Renders nothing when there are none, or when the list
 * can't be fetched (it is an extra, not something to show an error for).
 */
export default function LiveMatchList() {
  const [matches, setMatches] = useState<LiveMatch[]>([]);

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      listLiveMatches()
        .then((m) => {
          if (!cancelled) setMatches(m);
        })
        .catch(() => {
          if (!cancelled) setMatches([]);
        });
    };
    load();
    const timer = setInterval(load, LIVE_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  if (matches.length === 0) return null;

  return (
    <section className={styles.live} aria-labelledby="live-matches">
      <h2 id="live-matches" className={styles.heading}>
        Live now
      </h2>
      <ul className={styles.list}>
        {matches.map((m) => (
          <li key={m.match_id} className={styles.item}>
            <span className={styles.players}>
              {m.players.map((p, i) => (
                <span key={p.seat}>
                  {i > 0 && ' vs '}
                  <span style={{ color: warriorText(p.seat) }}>{p.username}</span>
                </span>
              ))}
            </span>
            <Link
              to={`/match/${m.match_id}`}
              className={styles.watch}
              aria-label={`Watch ${m.players.map((p) => p.username).join(' vs ')}`}
            >
              Watch
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
