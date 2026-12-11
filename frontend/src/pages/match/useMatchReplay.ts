import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import init, { parseWarrior, type MatchState } from 'core-war-engine';
import { createCoreRenderer, type CoreRenderer } from '../../core/coreRenderer';
import type { MatchStartPayload } from './matchPayloads';
import { replayMatchState } from './replayMatchState';
import { gridGeometry, STANDARD_CORE_SIZE } from '../../core/gridGeometry';

export type { MatchStartPayload } from './matchPayloads';

export type WarriorState = {
  /** The warrior's seat (colour is derived from it). */
  seat: number;
  name: string;
  alive: boolean;
  procs: number;
};

/**
 * Pure pacing function — returns the local replay's target step at a given
 * wall-clock instant given the server's match:start payload. Clamped to
 * [0, steps_taken] to tolerate clock skew before the start time and to stop
 * advancing once the canonical match length is reached.
 */
export function computeTargetStep(
  nowMs: number,
  playbackStartTimeMs: number,
  stepsPerSec: number,
  stepsTaken: number,
): number {
  const elapsedMs = nowMs - playbackStartTimeMs;
  if (elapsedMs <= 0) return 0;
  const target = Math.floor((elapsedMs * stepsPerSec) / 1000);
  return target < stepsTaken ? target : stepsTaken;
}

export function useMatchReplay(payload: MatchStartPayload | null) {
  const [ready, setReady] = useState(false);
  const [currentStep, setCurrentStep] = useState(0);
  const [warriors, setWarriors] = useState<WarriorState[]>([]);
  const [finished, setFinished] = useState(false);
  const [parseError, setParseError] = useState<string | null>(null);

  // A new payload (the viewer logged in again, or a live match handed over
  // to its stored replay) starts from scratch: reset during render, the
  // React-recommended way to derive state from a changed prop.
  const [prevPayload, setPrevPayload] = useState(payload);
  if (payload !== prevPayload) {
    setPrevPayload(payload);
    setReady(false);
    setFinished(false);
    setCurrentStep(0);
    setWarriors([]);
    setParseError(null);
  }

  // A callback ref (state, not a ref object): the grid element can appear
  // after the first render (e.g. a replay that loads once the viewer logs
  // in), and the renderer must mount whenever it does.
  const [gridEl, setGridEl] = useState<HTMLDivElement | null>(null);
  const rendererRef = useRef<CoreRenderer | null>(null);
  const matchRef = useRef<MatchState | null>(null);
  const warriorNamesRef = useRef<string[]>([]);
  const warriorSeatsRef = useRef<number[]>([]);
  const rafRef = useRef(0);
  const frameCountRef = useRef(0);

  // Mount the PixiJS grid renderer on whichever grid element is current.
  // The grid's layout follows the match's core size (standard until a
  // payload says otherwise).
  const coreSize = payload?.core_size ?? STANDARD_CORE_SIZE;
  const geometry = useMemo(() => gridGeometry(coreSize), [coreSize]);

  useEffect(() => {
    if (!gridEl) return;
    const renderer = createCoreRenderer(gridEl, geometry);
    rendererRef.current = renderer;
    // The match may have loaded before the grid existed.
    if (matchRef.current) renderer.update(matchRef.current.coreOwnership());
    return () => {
      renderer.destroy();
      rendererRef.current = null;
    };
  }, [gridEl, geometry]);

  const syncWarriors = useCallback(() => {
    const m = matchRef.current;
    if (!m) return;
    const names = warriorNamesRef.current;
    const next: WarriorState[] = [];
    for (let i = 0; i < m.warriorCount(); i++) {
      next.push({
        seat: warriorSeatsRef.current[i] ?? i,
        name: names[i] ?? `Warrior ${i}`,
        alive: m.warriorIsAlive(i),
        procs: m.warriorProcessCount(i),
      });
    }
    setWarriors(next);
  }, []);

  // Initialize the wasm engine and load the warriors once the payload arrives.
  useEffect(() => {
    if (!payload) return;
    let cancelled = false;

    init().then(() => {
      if (cancelled) return;
      try {
        const match = replayMatchState(payload);
        const names: string[] = [];
        // Engine id = seat, so the engine's winner id is the winning seat.
        for (const player of payload.players) {
          const warrior = parseWarrior(player.warrior_source);
          match.loadWarrior(player.seat, warrior, player.start);
          names.push(warrior.name() ?? player.username);
        }
        matchRef.current = match;
        warriorNamesRef.current = names;
        warriorSeatsRef.current = payload.players.map((p) => p.seat);
        if (rendererRef.current) {
          rendererRef.current.update(match.coreOwnership());
        }
        syncWarriors();
        setReady(true);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        setParseError(`Engine init failed: ${msg}`);
      }
    });

    return () => {
      cancelled = true;
      // The match belongs to this payload: free its wasm memory with it.
      matchRef.current?.free();
      matchRef.current = null;
    };
  }, [payload, syncWarriors]);

  // Drive the paced replay loop.
  useEffect(() => {
    if (!ready || !payload || !gridEl) return;

    function tick() {
      const m = matchRef.current;
      const r = rendererRef.current;
      if (!m || !r || !payload) return;

      const target = computeTargetStep(
        Date.now(),
        payload.playback_start_time_ms,
        payload.steps_per_sec,
        payload.steps_taken,
      );

      const cur = m.steps();
      const delta = target - cur;
      if (delta > 0) {
        m.stepN(delta);
        r.update(m.coreOwnership());
      }

      // Throttle React state updates — once every ~6 frames is plenty for
      // the counter/process-count UI; the grid itself updates every frame.
      frameCountRef.current++;
      if (frameCountRef.current % 6 === 0) {
        setCurrentStep(m.steps());
        syncWarriors();
      }

      if (target >= payload.steps_taken) {
        setCurrentStep(m.steps());
        syncWarriors();
        setFinished(true);
        return;
      }

      rafRef.current = requestAnimationFrame(tick);
    }

    rafRef.current = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(rafRef.current);
    };
  }, [ready, payload, gridEl, syncWarriors]);

  return {
    ready,
    currentStep,
    totalSteps: payload?.steps_taken ?? 0,
    warriors,
    finished,
    parseError,
    gridRef: setGridEl,
    geometry,
  };
}
