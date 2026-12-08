import { useEffect, useState } from 'react';
import type { GenerationStats } from '../../benchmark/useEvolution';
import styles from './EvolutionChart.module.css';

const DEFAULT_W = 600;
const H = 220;
const PAD = { left: 40, right: 56, top: 12, bottom: 28 };
const pct = (v: number) => `${Math.round(v * 100)}%`;

/**
 * Best and mean fitness per generation (#200), as a share of the maximum
 * score. Two series on one % axis: best is solid, mean dashed (so they
 * differ without colour), both labelled at their line ends. Hover or arrow
 * keys move a crosshair with the generation's values.
 */
export default function EvolutionChart({ history }: { history: GenerationStats[] }) {
  const [hover, setHover] = useState<number | null>(null);
  // Drawn at the element's real width, so text keeps its size on a phone
  // instead of the whole picture being scaled down.
  const [el, setEl] = useState<SVGSVGElement | null>(null);
  const [W, setW] = useState(DEFAULT_W);
  useEffect(() => {
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(([entry]) => {
      const w = Math.round(entry.contentRect.width);
      if (w > 0) setW(Math.max(280, w));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  if (history.length === 0) return null;

  const n = history.length;
  const plotW = W - PAD.left - PAD.right;
  const plotH = H - PAD.top - PAD.bottom;
  const x = (g: number) => PAD.left + (n === 1 ? plotW / 2 : (g / (n - 1)) * plotW);
  const y = (v: number) => PAD.top + (1 - v) * plotH;
  const line = (key: 'best' | 'mean') =>
    history
      .map((h, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(h[key]).toFixed(1)}`)
      .join('');
  const last = history[n - 1];
  // Keep the two end labels from overlapping when the lines end close.
  let bestY = y(last.best);
  let meanY = y(last.mean);
  if (Math.abs(bestY - meanY) < 14) {
    const mid = (bestY + meanY) / 2;
    bestY = mid - 7;
    meanY = mid + 7;
  }
  // Clamped: a new run can shrink the history under a held index.
  const at = hover === null ? null : Math.min(hover, history.length - 1);
  const shown = at === null ? null : history[at];

  const pick = (clientX: number, rect: DOMRect) => {
    const sx = ((clientX - rect.left) / rect.width) * W;
    const g = n === 1 ? 0 : Math.round(((sx - PAD.left) / plotW) * (n - 1));
    setHover(Math.max(0, Math.min(n - 1, g)));
  };

  return (
    <figure className={styles.figure}>
      <svg
        ref={setEl}
        className={styles.svg}
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={`Fitness over ${n} generations: best ${pct(last.best)}, mean ${pct(last.mean)} in the latest`}
        tabIndex={0}
        onPointerMove={(e) => pick(e.clientX, e.currentTarget.getBoundingClientRect())}
        onPointerLeave={() => setHover(null)}
        onBlur={() => setHover(null)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowLeft') setHover((h) => Math.max(0, Math.min(h ?? n, n) - 1));
          if (e.key === 'ArrowRight')
            setHover((h) => Math.min(n - 1, Math.min(h ?? -1, n - 1) + 1));
        }}
      >
        {[0, 0.25, 0.5, 0.75, 1].map((v) => (
          <g key={v}>
            <line className={styles.grid} x1={PAD.left} x2={W - PAD.right} y1={y(v)} y2={y(v)} />
            <text className={styles.tick} x={PAD.left - 6} y={y(v) + 4} textAnchor="end">
              {pct(v)}
            </text>
          </g>
        ))}
        <text className={styles.tick} x={PAD.left} y={H - 8}>
          gen 1
        </text>
        {n > 1 && (
          <text className={styles.tick} x={W - PAD.right} y={H - 8} textAnchor="end">
            gen {n}
          </text>
        )}
        <path className={styles.mean} d={line('mean')} />
        <path className={styles.best} d={line('best')} />
        <text className={styles.endLabel} x={x(n - 1) + 6} y={bestY + 4}>
          best
        </text>
        <text className={styles.endLabel} x={x(n - 1) + 6} y={meanY + 4}>
          mean
        </text>
        {shown && at !== null && (
          <g pointerEvents="none">
            <line
              className={styles.crosshair}
              x1={x(at)}
              x2={x(at)}
              y1={PAD.top}
              y2={H - PAD.bottom}
            />
            <circle className={styles.bestDot} cx={x(at)} cy={y(shown.best)} r={4} />
            <circle className={styles.meanDot} cx={x(at)} cy={y(shown.mean)} r={4} />
          </g>
        )}
      </svg>
      <p className={styles.readout} aria-live="polite">
        {shown
          ? `Generation ${shown.generation + 1}: best ${pct(shown.best)}, mean ${pct(shown.mean)}`
          : ' '}
      </p>
      <details className={styles.table}>
        <summary>Show as a table</summary>
        <table>
          <thead>
            <tr>
              <th>Generation</th>
              <th>Best</th>
              <th>Mean</th>
            </tr>
          </thead>
          <tbody>
            {history.map((h) => (
              <tr key={h.generation}>
                <td>{h.generation + 1}</td>
                <td>{pct(h.best)}</td>
                <td>{pct(h.mean)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </figure>
  );
}
