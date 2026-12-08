import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import init, { evolveInitial, evolveNext } from 'core-war-engine';
import type { FromWorker, ToWorker } from './protocol';
import type { WorkerLike } from './pool';
import { useEvolution, type EvolutionRequest } from './useEvolution';

/**
 * Scores a warrior by how many "'" its source has (the mock's evolveNext
 * appends one per "child"): wins that many rounds, ties the rest.
 */
class FakeWorker implements WorkerLike {
  static all: FakeWorker[] = [];
  static scored: string[] = [];
  /** Never answer jobs for bred children (generation 2 on). */
  static hangChildren = false;
  onmessage: ((e: MessageEvent<FromWorker>) => void) | null = null;
  onerror: ((e: ErrorEvent) => void) | null = null;
  terminated = false;
  warriors: string[] = [];
  hang = false;
  constructor() {
    FakeWorker.all.push(this);
  }
  private reply(m: FromWorker) {
    setTimeout(() => this.onmessage?.({ data: m } as MessageEvent<FromWorker>), 0);
  }
  postMessage(m: ToWorker) {
    if (m.type === 'init') {
      this.warriors = m.warriors;
      return this.reply({ type: 'ready' });
    }
    const src = this.warriors[m.job.warrior];
    if (this.hang || (FakeWorker.hangChildren && src.includes("'"))) return;
    FakeWorker.scored.push(src);
    const wins = Math.min(m.job.count, (src.match(/'/g) ?? []).length);
    this.reply({ type: 'result', job: m.job, wins, ties: m.job.count - wins, losses: 0 });
  }
  terminate() {
    this.terminated = true;
  }
}

const opp = (id: string) => ({ id, label: id, source: `MOV 0, 1 ; ${id}` });
const req = (over: Partial<EvolutionRequest> = {}): EvolutionRequest => ({
  ruleset: 'tiny',
  opponents: [opp('a'), opp('b')],
  rounds: 3,
  population: 4,
  generations: 3,
  ...over,
});

beforeEach(() => {
  FakeWorker.all = [];
  FakeWorker.scored = [];
  FakeWorker.hangChildren = false;
  vi.mocked(evolveInitial).mockClear();
  vi.mocked(evolveNext).mockClear();
});

describe('useEvolution', () => {
  it('runs every generation, records best/mean, and keeps the champion', async () => {
    const { result } = renderHook(() => useEvolution(() => new FakeWorker()));
    await act(() => result.current.start(req()));
    expect(result.current.status).toEqual({ kind: 'done' });
    const h = result.current.history;
    expect(h.map((g) => g.generation)).toEqual([0, 1, 2]);
    // Max score: 3 rounds x 2 opponents x 3 points. Gen 0 is all ties.
    expect(h[0]).toEqual({ generation: 0, best: 6 / 18, mean: 6 / 18 });
    expect(h[2].best).toBeGreaterThan(h[0].best);
    expect(result.current.champion?.source).toMatch(/''$/);
    // Bred twice (not after the last generation), each with that
    // generation's fitness.
    expect(evolveNext).toHaveBeenCalledTimes(2);
    // Workers are reused across generations and terminated at the end.
    expect(FakeWorker.all.every((w) => w.terminated)).toBe(true);
  });

  it('scores each distinct warrior once per run (survivors keep their fitness)', async () => {
    const { result } = renderHook(() => useEvolution(() => new FakeWorker()));
    await act(() => result.current.start(req({ generations: 4 })));
    // Every distinct source was scored against each opponent exactly once.
    const perSource = new Map<string, number>();
    for (const s of FakeWorker.scored) perSource.set(s, (perSource.get(s) ?? 0) + 1);
    expect([...perSource.values()].every((n) => n === 2)).toBe(true);
  });

  it('the champion is the warrior that earned the score, even when breeding reorders', async () => {
    // Fitness = number of "'" (see FakeWorker). Breeding reorders, as the
    // engine does (elites first), and improves nothing, so generation 0's
    // champion is kept and must be the source that scored it.
    vi.mocked(evolveInitial).mockReturnValueOnce(['A', "B'", "C''", 'D']);
    vi.mocked(evolveNext).mockImplementationOnce((_c, s: string[]) => [s[1], s[2], s[0], s[3]]);
    const { result } = renderHook(() => useEvolution(() => new FakeWorker()));
    await act(() => result.current.start(req({ population: 4, generations: 2 })));
    expect(result.current.champion).toMatchObject({ source: "C''", generation: 0 });
  });

  it('starts from a warrior when given one', async () => {
    const { result } = renderHook(() => useEvolution(() => new FakeWorker()));
    await act(() =>
      result.current.start(req({ from: { id: 'x', label: 'X', source: 'JMP 0' }, generations: 1 })),
    );
    expect(vi.mocked(evolveInitial).mock.calls[0][3]).toBe('JMP 0');
  });

  it('refuses when no opponent fits the ruleset', async () => {
    const { result } = renderHook(() => useEvolution(() => new FakeWorker()));
    await act(() =>
      result.current.start(req({ opponents: [{ id: 'e', label: 'E', source: ' ' }] })),
    );
    expect(result.current.status).toMatchObject({ kind: 'error' });
    expect(result.current.skipped).toEqual(['E']);
    expect(FakeWorker.all).toHaveLength(0);
  });

  it('Stop keeps the generations so far and terminates the workers', async () => {
    FakeWorker.hangChildren = true;
    const { result } = renderHook(() => useEvolution(() => new FakeWorker()));
    let running!: Promise<void>;
    act(() => {
      running = result.current.start(req({ generations: 10 }));
    });
    await waitFor(() => expect(result.current.status).toMatchObject({ generation: 1 }));
    act(() => result.current.stop());
    await act(() => running);
    expect(result.current.status).toEqual({ kind: 'stopped' });
    expect(result.current.history).toHaveLength(1);
    expect(result.current.champion).not.toBeNull();
    expect(FakeWorker.all.every((w) => w.terminated)).toBe(true);
  });

  it('Stop while the engine loads ends the run before any worker starts', async () => {
    let release!: () => void;
    vi.mocked(init).mockImplementationOnce(
      () => new Promise<void>((r) => (release = r)) as unknown as ReturnType<typeof init>,
    );
    const { result } = renderHook(() => useEvolution(() => new FakeWorker()));
    let running!: Promise<void>;
    act(() => {
      running = result.current.start(req());
    });
    expect(result.current.status).toEqual({ kind: 'preparing' });
    act(() => result.current.stop());
    expect(result.current.status).toEqual({ kind: 'stopped' });
    release();
    await act(() => running);
    expect(FakeWorker.all).toHaveLength(0);
  });

  it('a worker failure is shown and every worker is terminated', async () => {
    const { result } = renderHook(() =>
      useEvolution(() => {
        const f = new FakeWorker();
        f.postMessage = (m) => {
          if (m.type === 'init')
            return f.onmessage?.({ data: { type: 'ready' } } as MessageEvent<FromWorker>);
          f.onmessage?.({
            data: { type: 'error', message: 'wasm trap' },
          } as MessageEvent<FromWorker>);
        };
        return f;
      }),
    );
    await act(() => result.current.start(req()));
    expect(result.current.status).toEqual({ kind: 'error', message: 'wasm trap' });
    expect(FakeWorker.all.every((w) => w.terminated)).toBe(true);
  });
});
