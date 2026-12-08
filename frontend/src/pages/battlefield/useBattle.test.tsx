import { act, render, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MatchConfig, MatchState } from 'core-war-engine';
import { useBattle } from './useBattle';

// Issue #149: the RAF loop must be cancelled explicitly on unmount, and the
// inspector refresh must not run a side effect inside a state updater.

// The real renderer is PixiJS on a canvas, which jsdom can't run.
vi.mock('../../core/coreRenderer', () => ({
  createCoreRenderer: () => ({ update: vi.fn(), destroy: vi.fn() }),
}));

type Battle = ReturnType<typeof useBattle>;

// Renders the hook with its grid ref attached to a real element, so the
// renderer effect runs the way it does on the page.
function renderBattle(url = '/battle') {
  const current: { battle: Battle | null; search: string } = { battle: null, search: '' };
  function Harness() {
    const battle = useBattle();
    current.battle = battle;
    current.search = useLocation().search;
    return <div ref={battle.gridRef} />;
  }
  const view = render(
    <MemoryRouter initialEntries={[url]}>
      <Harness />
    </MemoryRouter>,
  );
  const battle = () => {
    if (!current.battle) throw new Error('hook not rendered');
    return current.battle;
  };
  const search = () => new URLSearchParams(current.search);
  return { ...view, battle, search };
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('useBattle', () => {
  it('cancels the pending animation frame when unmounted mid-battle', async () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(42);
    const cancel = vi.spyOn(window, 'cancelAnimationFrame');
    const { battle, unmount } = renderBattle();
    await waitFor(() => expect(battle().ready).toBe(true));

    act(() => battle().play());
    expect(raf).toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalledWith(42);

    unmount();
    expect(cancel).toHaveBeenCalledWith(42);
  });

  it('refreshes the selected cell as the battle steps', async () => {
    // Make a cell's contents depend on how far the battle has run.
    vi.spyOn(MatchState.prototype, 'cellAValue').mockImplementation(function (this: MatchState) {
      return this.steps();
    });
    const { battle } = renderBattle();
    await waitFor(() => expect(battle().ready).toBe(true));

    act(() => battle().selectCell(7));
    expect(battle().cellInfo).toMatchObject({ addr: 7, aValue: 0 });

    act(() => battle().stepOnce());
    expect(battle().cellInfo).toMatchObject({ addr: 7, aValue: 1 });
    act(() => battle().stepMany());
    expect(battle().cellInfo).toMatchObject({ addr: 7, aValue: 101 });
  });

  it('keeps a cleared selection cleared on later steps', async () => {
    const { battle } = renderBattle();
    await waitFor(() => expect(battle().ready).toBe(true));

    act(() => battle().selectCell(3));
    act(() => battle().clearCell());
    act(() => battle().stepOnce());
    expect(battle().selectedCell).toBeNull();
    expect(battle().cellInfo).toBeNull();
  });

  it('reset clears the selection, and it stays cleared on later steps', async () => {
    const { battle } = renderBattle();
    await waitFor(() => expect(battle().ready).toBe(true));

    act(() => battle().selectCell(3));
    act(() => battle().reset());
    expect(battle().selectedCell).toBeNull();
    act(() => battle().stepOnce());
    expect(battle().cellInfo).toBeNull();
  });

  describe('rulesets and placement (#197)', () => {
    it('defaults to standard, fixed placement, with nothing extra in the URL', async () => {
      const { battle, search } = renderBattle();
      await waitFor(() => expect(battle().ready).toBe(true));
      expect(battle().rules).toEqual({ ruleset: 'standard', placement: { kind: 'fixed' } });
      expect(battle().maxSteps).toBe(80000);
      expect(battle().geometry.coreSize).toBe(8000);
      expect(search().has('ruleset')).toBe(false);
      expect(search().has('seed')).toBe(false);
    });

    it('switches ruleset: limits, grid and URL follow', async () => {
      const { battle, search } = renderBattle();
      await waitFor(() => expect(battle().ready).toBe(true));
      act(() => battle().setRules({ ruleset: 'tiny', placement: { kind: 'fixed' } }));
      expect(battle().maxSteps).toBe(8000);
      expect([battle().geometry.cols, battle().geometry.rows]).toEqual([32, 25]);
      expect(search().get('ruleset')).toBe('tiny');
    });

    it('reproduces a shared random-placement link with the same seed', async () => {
      const setRandom = vi.spyOn(MatchConfig.prototype, 'setRandomPlacement');
      const { battle } = renderBattle('/battle?ruleset=big&placement=random&seed=42');
      await waitFor(() => expect(battle().ready).toBe(true));
      expect(battle().rules).toEqual({ ruleset: 'big', placement: { kind: 'random', seed: 42 } });
      expect(setRandom).toHaveBeenCalledWith(42);
      expect(battle().parseError).toBeNull();
    });

    it('reroll picks a new seed and writes it to the URL', async () => {
      const { battle, search } = renderBattle('/battle?placement=random&seed=42');
      await waitFor(() => expect(battle().ready).toBe(true));
      act(() => battle().reroll());
      const p = battle().rules.placement;
      expect(p.kind).toBe('random');
      if (p.kind !== 'random') return;
      expect(p.seed).not.toBe(42);
      expect(search().get('seed')).toBe(String(p.seed));
    });

    it('shows the engine’s error for a too-close targeted placement, and will not play', async () => {
      const raf = vi.spyOn(window, 'requestAnimationFrame');
      const { battle } = renderBattle();
      await waitFor(() => expect(battle().ready).toBe(true));
      act(() =>
        battle().setRules({ ruleset: 'standard', placement: { kind: 'targeted', offset: 50 } }),
      );
      expect(battle().parseError).toMatch(/closer than the minimum distance 100/);
      act(() => battle().play());
      expect(raf).not.toHaveBeenCalled();

      // A legal offset recovers.
      act(() =>
        battle().setRules({ ruleset: 'standard', placement: { kind: 'targeted', offset: 1234 } }),
      );
      expect(battle().parseError).toBeNull();
    });

    it('knows the step limit before the engine loads and when a battle cannot start', async () => {
      const { battle } = renderBattle('/battle?ruleset=nano');
      expect(battle().maxSteps).toBe(800);
      await waitFor(() => expect(battle().ready).toBe(true));
      act(() => battle().setRules({ ruleset: 'tiny', placement: { kind: 'targeted', offset: 1 } }));
      expect(battle().parseError).not.toBeNull();
      expect(battle().maxSteps).toBe(8000);
    });

    it('a failed load clears the old battle: selection, warriors, step count', async () => {
      const { parseWarrior } = await import('core-war-engine');
      const { battle } = renderBattle();
      await waitFor(() => expect(battle().ready).toBe(true));
      act(() => battle().selectCell(5));
      act(() => battle().stepMany());
      vi.mocked(parseWarrior).mockImplementationOnce(() => {
        throw new Error('bad source');
      });
      act(() => battle().reset());
      expect(battle().parseError).toMatch(/bad source/);
      expect(battle().selectedCell).toBeNull();
      expect(battle().warriors).toEqual([]);
      expect(battle().stepCount).toBe(0);
    });

    it('frees the previous battle when a new one loads', async () => {
      const free = vi.spyOn(MatchState.prototype, 'free');
      const { battle } = renderBattle();
      await waitFor(() => expect(battle().ready).toBe(true));
      act(() => battle().reset());
      expect(free).toHaveBeenCalledTimes(1);
    });
  });
});
