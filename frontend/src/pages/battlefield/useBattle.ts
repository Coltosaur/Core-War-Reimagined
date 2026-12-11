import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import init, { parseWarrior, MatchConfig, MatchState, type ParsedWarrior } from 'core-war-engine';
import { createCoreRenderer, type CoreRenderer } from '../../core/coreRenderer';
import { formatCellTooltip } from '../../core/redcodeFormat';
import { cellAddressAtPixel, gridGeometry } from '../../core/gridGeometry';
import { LEGACY_SEAT_URL_PARAMS, SEAT_URL_PARAM } from '../../core/warriorColors';
import { useWarriorLibrary, type Warrior } from '../../warriors/library';
import { ONGOING } from './battleResult';
import {
  RULESET_CORE_SIZE,
  RULESET_MAX_STEPS,
  newSeed,
  rulesFromParams,
  writeRulesToParams,
  type BattleRules,
} from './battleRules';
import type { CellInfo } from './InspectorPanel';

/** Warriors per sandbox battle. */
const SEATS = 2;

function readCellFromMatch(match: MatchState, addr: number): CellInfo {
  return {
    addr,
    opcode: match.cellOpcode(addr),
    modifier: match.cellModifier(addr),
    aMode: match.cellAMode(addr),
    aValue: match.cellAValue(addr),
    bMode: match.cellBMode(addr),
    bValue: match.cellBValue(addr),
    owner: match.cellOwner(addr),
  };
}

function pickInitial(library: Warrior[], queryId: string | null, fallbackIdx: number): string {
  if (queryId && library.some((w) => w.id === queryId)) return queryId;
  return library[fallbackIdx]?.id ?? library[0]?.id ?? '';
}

export function useBattle() {
  const library = useWarriorLibrary();
  const [searchParams, setSearchParams] = useSearchParams();

  const [ready, setReady] = useState(false);
  const [running, setRunning] = useState(false);
  const [stepCount, setStepCount] = useState(0);
  const [resultCode, setResultCode] = useState(ONGOING);
  const [resultWinner, setResultWinner] = useState(-1);
  const [stepsPerFrame, setStepsPerFrame] = useState(50);
  // One warrior id per seat. Each seat's URL param is named after its
  // colour (`red`, `green`); legacy names (`blue`) are still read.
  const [warriorIds, setWarriorIds] = useState<string[]>(() =>
    Array.from({ length: SEATS }, (_, seat) => {
      const names = [SEAT_URL_PARAM[seat], ...(LEGACY_SEAT_URL_PARAMS[seat] ?? [])];
      const fromUrl = names.map((n) => searchParams.get(n)).find((v) => v !== null) ?? null;
      return pickInitial(library, fromUrl, seat);
    }),
  );
  // The ruleset and placement (#197), from the URL so links reproduce a
  // battle exactly.
  const [rules, setRulesState] = useState<BattleRules>(() => rulesFromParams(searchParams));
  // Known before the engine loads, and right even when a battle can't start.
  const maxSteps = RULESET_MAX_STEPS[rules.ruleset];
  const geometry = useMemo(() => gridGeometry(RULESET_CORE_SIZE[rules.ruleset]), [rules.ruleset]);
  // The pointer handlers read it through a ref so they stay stable.
  const geometryRef = useRef(geometry);
  useEffect(() => {
    geometryRef.current = geometry;
  }, [geometry]);
  const [warriors, setWarriors] = useState<{ name: string; alive: boolean; procs: number }[]>([]);
  const [processes, setProcesses] = useState<
    { warriorIdx: number; name: string; alive: boolean; pcs: number[] }[]
  >([]);
  const [selectedCell, setSelectedCell] = useState<number | null>(null);
  const [cellInfo, setCellInfo] = useState<CellInfo | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);

  const gridRef = useRef<HTMLDivElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const hoveredAddrRef = useRef(-1);
  // Mirrors `selectedCell` so the RAF loop can refresh the inspector without
  // reading state through an updater. Written only via `setSelection`.
  const selectedCellRef = useRef<number | null>(null);
  const rendererRef = useRef<CoreRenderer | null>(null);
  const matchRef = useRef<MatchState | null>(null);
  const warriorNamesRef = useRef<string[]>([]);
  const rafRef = useRef(0);
  const frameCountRef = useRef(0);
  const spfRef = useRef(stepsPerFrame);
  const readyRef = useRef(false);

  useEffect(() => {
    const next = writeRulesToParams(rules, searchParams);
    warriorIds.forEach((id, seat) => {
      next.set(SEAT_URL_PARAM[seat], id);
      for (const legacy of LEGACY_SEAT_URL_PARAMS[seat] ?? []) next.delete(legacy);
    });
    if (next.toString() !== searchParams.toString()) {
      setSearchParams(next, { replace: true });
    }
  }, [warriorIds, rules, searchParams, setSearchParams]);

  const libraryById = useMemo(() => {
    const map = new Map<string, Warrior>();
    library.forEach((w) => map.set(w.id, w));
    return map;
  }, [library]);

  const presets = useMemo(() => library.filter((w) => w.isPreset), [library]);
  const userWarriors = useMemo(() => library.filter((w) => !w.isPreset), [library]);

  const handleGridMouseMove = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    const m = matchRef.current;
    const tip = tooltipRef.current;
    if (!m || !tip) return;

    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const addr = cellAddressAtPixel(geometryRef.current, x, y, rect.width, rect.height);

    if (addr < 0) {
      tip.style.display = 'none';
      hoveredAddrRef.current = -1;
      return;
    }

    hoveredAddrRef.current = addr;
    tip.textContent = formatCellTooltip(m, addr);
    tip.style.display = 'block';

    const tipX = Math.min(x + 12, rect.width - tip.offsetWidth - 4);
    const tipY = y > 40 ? y - 32 : y + 20;
    tip.style.left = `${tipX}px`;
    tip.style.top = `${tipY}px`;
  }, []);

  const handleGridMouseLeave = useCallback(() => {
    hoveredAddrRef.current = -1;
    const tip = tooltipRef.current;
    if (tip) tip.style.display = 'none';
  }, []);

  // The one place the inspector selection changes, so the ref and the
  // state can't drift apart.
  const setSelection = useCallback((addr: number | null) => {
    selectedCellRef.current = addr;
    setSelectedCell(addr);
    const m = matchRef.current;
    setCellInfo(addr !== null && m ? readCellFromMatch(m, addr) : null);
  }, []);

  const handleGridClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      const rect = e.currentTarget.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const addr = cellAddressAtPixel(geometryRef.current, x, y, rect.width, rect.height);
      if (addr >= 0) setSelection(addr);
    },
    [setSelection],
  );

  // A new core size needs a new grid layout, so the renderer follows the
  // geometry; it repaints whatever battle is already loaded.
  useEffect(() => {
    if (!gridRef.current) return;
    const renderer = createCoreRenderer(gridRef.current, geometry);
    rendererRef.current = renderer;
    // A hovered address belongs to the old layout (and may not exist in a
    // smaller core): drop it until the pointer moves again.
    hoveredAddrRef.current = -1;
    if (tooltipRef.current) tooltipRef.current.style.display = 'none';
    if (matchRef.current) renderer.update(matchRef.current.coreOwnership());
    return () => {
      renderer.destroy();
      rendererRef.current = null;
    };
  }, [geometry]);

  // Stop a running battle when the page unmounts. Deliberately its own
  // effect: the loop must not rely on the renderer cleanup above nulling
  // `rendererRef` to notice it should stop.
  useEffect(() => () => cancelAnimationFrame(rafRef.current), []);

  const loadBattle = useCallback(
    (ids: string[], battleRules: BattleRules) => {
      if (!readyRef.current) return;

      cancelAnimationFrame(rafRef.current);
      setRunning(false);
      // Whatever happens next, the previous battle is over: free it, and
      // let nothing run against it.
      matchRef.current?.free();
      matchRef.current = null;

      // Every way a load can fail ends here: the previous battle is gone,
      // so nothing on screen may still look like a playable battle.
      const fail = (message: string) => {
        setParseError(message);
        rendererRef.current?.update(new Uint8Array(RULESET_CORE_SIZE[battleRules.ruleset]));
        setWarriors([]);
        setProcesses([]);
        setStepCount(0);
        setResultCode(ONGOING);
        setResultWinner(-1);
        setSelection(null);
      };

      const picked = ids.map((id) => libraryById.get(id));
      if (picked.some((w) => !w)) {
        fail('Selected warrior not found in library.');
        return;
      }
      const chosen = picked as Warrior[];

      let parsed: ParsedWarrior[];
      try {
        parsed = chosen.map((w) => parseWarrior(w.source));
      } catch (e) {
        fail(`Parse error: ${e instanceof Error ? e.message : String(e)}`);
        return;
      }
      // The engine builds the ruleset, resolves placement (checking the
      // minimum distance) and enforces the length limit; its messages are
      // shown as they are.
      let config: MatchConfig | null = null;
      let match: MatchState;
      try {
        config = MatchConfig.preset(battleRules.ruleset);
        const p = battleRules.placement;
        if (p.kind === 'random') config.setRandomPlacement(p.seed);
        if (p.kind === 'targeted') config.setExplicitPlacement([0, p.offset]);
        const positions = config.positions(parsed.length);
        match = MatchState.withConfig(config);
        try {
          // Engine id = seat, so the engine's winner id is the winning seat.
          parsed.forEach((w, seat) => match.loadWarrior(seat, w, positions[seat]));
        } catch (e) {
          match.free();
          throw e;
        }
      } catch (e) {
        fail(`Can't start this battle: ${e instanceof Error ? e.message : String(e)}`);
        return;
      } finally {
        config?.free();
      }
      setParseError(null);
      matchRef.current = match;
      warriorNamesRef.current = parsed.map((w, seat) => w.name() ?? chosen[seat].label);

      if (rendererRef.current) {
        rendererRef.current.update(match.coreOwnership());
      }

      setStepCount(0);
      setResultCode(ONGOING);
      setResultWinner(-1);
      const names = warriorNamesRef.current;
      setWarriors(names.map((name) => ({ name, alive: true, procs: 1 })));
      setProcesses(
        names.map((name, seat) => ({
          warriorIdx: seat,
          name,
          alive: true,
          pcs: Array.from(match.warriorProcessPcs(seat)),
        })),
      );
    },
    [libraryById, setSelection],
  );

  useEffect(() => {
    let cancelled = false;
    init().then(() => {
      if (cancelled) return;
      readyRef.current = true;
      setReady(true);
      loadBattle(warriorIds, rules);
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const syncUiState = useCallback(() => {
    const m = matchRef.current;
    if (!m) return;
    setStepCount(m.steps());
    const code = m.resultCode();
    setResultCode(code);
    setResultWinner(m.resultWinnerId());
    const ws: { name: string; alive: boolean; procs: number }[] = [];
    const ps: { warriorIdx: number; name: string; alive: boolean; pcs: number[] }[] = [];
    const names = warriorNamesRef.current;
    for (let i = 0; i < m.warriorCount(); i++) {
      const alive = m.warriorIsAlive(i);
      const name = names[i] ?? `Warrior ${m.warriorId(i)}`;
      ws.push({ name, alive, procs: m.warriorProcessCount(i) });
      const pcsArray = alive ? Array.from(m.warriorProcessPcs(i)) : [];
      ps.push({ warriorIdx: i, name, alive, pcs: pcsArray });
    }
    setWarriors(ws);
    setProcesses(ps);
    const selected = selectedCellRef.current;
    if (selected !== null) setCellInfo(readCellFromMatch(m, selected));
  }, []);

  const tickRef = useRef<() => void>(() => {});
  useEffect(() => {
    tickRef.current = () => {
      const m = matchRef.current;
      const r = rendererRef.current;
      if (!m || !r) return;

      m.stepN(spfRef.current);
      r.update(m.coreOwnership());

      if (hoveredAddrRef.current >= 0 && tooltipRef.current) {
        tooltipRef.current.textContent = formatCellTooltip(m, hoveredAddrRef.current);
      }

      frameCountRef.current++;
      if (frameCountRef.current % 6 === 0) {
        syncUiState();
      }

      if (m.resultCode() === ONGOING) {
        rafRef.current = requestAnimationFrame(() => tickRef.current());
      } else {
        syncUiState();
        setRunning(false);
      }
    };
  }, [syncUiState]);

  const play = useCallback(() => {
    if (!matchRef.current) return;
    if (matchRef.current.resultCode() !== ONGOING) return;
    setRunning(true);
    frameCountRef.current = 0;
    rafRef.current = requestAnimationFrame(() => tickRef.current());
  }, []);

  const pause = useCallback(() => {
    cancelAnimationFrame(rafRef.current);
    setRunning(false);
    syncUiState();
  }, [syncUiState]);

  const stepOnce = useCallback(() => {
    const m = matchRef.current;
    const r = rendererRef.current;
    if (!m || !r || m.resultCode() !== ONGOING) return;
    m.stepN(1);
    r.update(m.coreOwnership());
    syncUiState();
  }, [syncUiState]);

  const stepMany = useCallback(() => {
    const m = matchRef.current;
    const r = rendererRef.current;
    if (!m || !r || m.resultCode() !== ONGOING) return;
    m.stepN(100);
    r.update(m.coreOwnership());
    syncUiState();
  }, [syncUiState]);

  const reset = useCallback(() => {
    cancelAnimationFrame(rafRef.current);
    setRunning(false);
    setSelection(null);
    loadBattle(warriorIds, rules);
  }, [loadBattle, warriorIds, rules, setSelection]);

  const handlePickChange = useCallback(
    (seat: number, id: string) => {
      const next = warriorIds.map((current, i) => (i === seat ? id : current));
      setWarriorIds(next);
      cancelAnimationFrame(rafRef.current);
      setRunning(false);
      loadBattle(next, rules);
    },
    [loadBattle, warriorIds, rules],
  );

  /** Switch ruleset or placement; the battle restarts under the new rules. */
  const setRules = useCallback(
    (next: BattleRules) => {
      setRulesState(next);
      // A selected address may not exist in a smaller core.
      setSelection(null);
      loadBattle(warriorIds, next);
    },
    [loadBattle, warriorIds, setSelection],
  );

  /** Random placement with a fresh seed. */
  const reroll = useCallback(
    () => setRules({ ...rules, placement: { kind: 'random', seed: newSeed() } }),
    [rules, setRules],
  );

  const selectCell = useCallback((addr: number) => setSelection(addr), [setSelection]);

  const clearCell = useCallback(() => setSelection(null), [setSelection]);

  return {
    ready,
    running,
    stepCount,
    resultCode,
    resultWinner,
    stepsPerFrame,
    setStepsPerFrame,
    spfRef,
    warriorIds,
    warriors,
    processes,
    selectedCell,
    cellInfo,
    parseError,
    presets,
    userWarriors,
    gridRef,
    geometry,
    rules,
    setRules,
    reroll,
    maxSteps,
    tooltipRef,
    play,
    pause,
    stepOnce,
    stepMany,
    reset,
    handlePickChange,
    handleGridMouseMove,
    handleGridMouseLeave,
    handleGridClick,
    selectCell,
    clearCell,
  };
}
