import { useEffect } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { useAuth } from '../../api/useAuth';
import alertStyles from '../../components/alert.module.css';
import controls from '../../components/controls.module.css';
import gridStyles from '../../core/CoreGrid.module.css';
import { gridStyle } from '../../core/gridGeometry';
import { warriorText } from '../../core/warriorColors';
import { matchOutcome } from './matchOutcome';
import { useMatchPayload } from './useMatchPayload';
import { useMatchReplay } from './useMatchReplay';
import styles from './MatchViewerPage.module.css';

export default function MatchViewerPage() {
  const { user, loading: authLoading } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const params = useParams<{ matchId: string }>();

  // Live from the lobby's router state, or fetched from the persisted
  // snapshot on a reload / shared link (#176).
  const source = useMatchPayload(
    params.matchId,
    location.state,
    authLoading ? undefined : (user?.user_id ?? null),
  );
  const payload = source.status === 'ready' ? source.payload : null;

  useEffect(() => {
    if (source.status === 'gone') {
      navigate('/lobby', { replace: true });
    }
  }, [source.status, navigate]);

  const { ready, currentStep, totalSteps, warriors, finished, parseError, gridRef, geometry } =
    useMatchReplay(payload);

  if (source.status === 'gone') {
    return (
      <div className={styles.page}>
        <p className={styles.redirect}>No such match — redirecting to lobby…</p>
      </div>
    );
  }

  if (source.status === 'unavailable') {
    return (
      <div className={styles.page}>
        <h1 className={styles.title}>Match {params.matchId?.slice(0, 8)}</h1>
        <p role="alert" className={alertStyles.error}>
          {source.message}
        </p>
        <button className={controls.button} onClick={() => navigate('/lobby')}>
          Back to Lobby
        </button>
      </div>
    );
  }

  const matchIdShort = params.matchId?.slice(0, 8) ?? payload?.match_id.slice(0, 8);
  // Watching someone else's match (#51): no "Play Again".
  const spectating =
    payload !== null && !payload.players.some((p) => p.username === user?.username);
  const outcome = payload
    ? matchOutcome(payload.outcome, payload.winner_seat, payload.players, user?.username)
    : null;

  // The grid stays mounted while the replay loads: the renderer attaches to
  // it on first render.
  return (
    <div className={styles.page}>
      <h1 className={styles.title}>Match {matchIdShort}</h1>
      <p className={styles.versus}>
        {payload?.players.map((p, i) => (
          <span key={p.seat}>
            {i > 0 && ' vs '}
            <strong style={{ color: warriorText(p.seat) }}>{p.username}</strong>
          </span>
        ))}
      </p>

      {parseError && (
        <div role="alert" className={alertStyles.error}>
          {parseError}
        </div>
      )}

      <div className={styles.gridWrap}>
        <div
          ref={gridRef}
          className={`${gridStyles.grid} ${styles.replayGrid}`}
          style={gridStyle(geometry)}
        />

        {!ready && !parseError && (
          <div className={`${styles.overlay} ${styles.loading}`}>
            {payload ? 'Loading engine…' : 'Loading replay…'}
          </div>
        )}

        {finished && outcome && (
          <div className={`${styles.overlay} ${styles.finished}`}>
            <div role="status" className={styles.resultCard}>
              <p className={styles.headline} style={{ color: outcome.color }}>
                {outcome.text}
              </p>
              <p className={styles.steps}>{totalSteps.toLocaleString()} steps</p>
              <div className={controls.row}>
                {!spectating && (
                  <button
                    className={`${controls.button} ${controls.primary}`}
                    onClick={() => navigate('/lobby', { state: { autoQueue: true } })}
                  >
                    Play Again
                  </button>
                )}
                <button
                  className={`${controls.button} ${spectating ? controls.primary : ''}`}
                  onClick={() => navigate('/lobby')}
                >
                  Back to Lobby
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      <div className={styles.status}>
        <span>
          step {currentStep.toLocaleString()} / {totalSteps.toLocaleString()}
        </span>
        {payload && <span>{payload.steps_per_sec.toLocaleString()} steps/sec</span>}
        {source.status === 'ready' && !source.live && <span>replay</span>}
        {spectating && <span>spectating</span>}
      </div>

      <div className={styles.warriors}>
        {warriors.map((w) => (
          <span key={w.seat} style={{ color: warriorText(w.seat) }}>
            {w.name} — {w.alive ? `${w.procs} proc${w.procs === 1 ? '' : 's'}` : 'dead'}
          </span>
        ))}
      </div>
    </div>
  );
}
