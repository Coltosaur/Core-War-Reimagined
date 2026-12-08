import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseWarrior } from 'core-war-engine';
import type { FromWorker, ToWorker } from './protocol';
import type { WorkerLike } from './pool';
import { useBenchmark, type BenchmarkWarrior } from './useBenchmark';

/** Wins every round against a source containing "weak", ties otherwise. */
class FakeWorker implements WorkerLike {
  static all: FakeWorker[] = [];
  onmessage: ((e: MessageEvent<FromWorker>) => void) | null = null;
  onerror: ((e: ErrorEvent) => void) | null = null;
  terminated = false;
  opponents: string[] = [];
  hang = false;
  constructor() {
    FakeWorker.all.push(this);
  }
  private reply(m: FromWorker) {
    setTimeout(() => this.onmessage?.({ data: m } as MessageEvent<FromWorker>), 0);
  }
  postMessage(m: ToWorker) {
    if (m.type === 'init') {
      this.opponents = m.opponents;
      return this.reply({ type: 'ready' });
    }
    if (this.hang) return;
    const weak = this.opponents[m.job.opponent].includes('weak');
    const n = m.job.count;
    this.reply({ type: 'result', job: m.job, wins: weak ? n : 0, ties: weak ? 0 : n, losses: 0 });
  }
  terminate() {
    this.terminated = true;
  }
}

const w = (id: string, source = `MOV 0, 1 ; ${id}`): BenchmarkWarrior => ({
  id,
  label: id,
  source,
});

beforeEach(() => {
  FakeWorker.all = [];
  vi.mocked(parseWarrior).mockClear();
});

describe('useBenchmark', () => {
  it('runs every opponent and totals each row', async () => {
    const { result } = renderHook(() => useBenchmark(() => new FakeWorker()));
    await act(() =>
      result.current.start({
        warrior: w('me'),
        opponents: [w('a', 'weak'), w('b')],
        ruleset: 'tiny',
        rounds: 25,
      }),
    );
    expect(result.current.status).toEqual({ kind: 'done' });
    expect(result.current.rows.map((r) => [r.id, r.tally])).toEqual([
      ['a', { wins: 25, ties: 0, losses: 0 }],
      ['b', { wins: 0, ties: 25, losses: 0 }],
    ]);
    expect(result.current.seed).toEqual(expect.any(Number));
    expect(FakeWorker.all.every((x) => x.terminated)).toBe(true);
  });

  it('skips opponents that cannot be played, without sending them to workers', async () => {
    const tooLong = { instructionCount: () => 50 } as unknown as ReturnType<typeof parseWarrior>;
    const real = vi.mocked(parseWarrior).getMockImplementation()!;
    vi.mocked(parseWarrior).mockImplementation((src: string) =>
      src.includes('LONG') ? tooLong : real(src),
    );
    const { result } = renderHook(() => useBenchmark(() => new FakeWorker()));
    await act(() =>
      result.current.start({
        warrior: w('me'),
        opponents: [w('long', 'LONG'), w('empty', '   '), w('ok', 'weak')],
        ruleset: 'tiny',
        rounds: 10,
      }),
    );
    const [long, empty, ok] = result.current.rows;
    expect(long.error).toMatch(/50 instructions; this ruleset allows 20/);
    expect(empty.error).toMatch(/doesn't parse/);
    // The playable opponent's results land on its own row.
    expect(ok).toMatchObject({ id: 'ok', tally: { wins: 10, ties: 0, losses: 0 } });
    expect(ok.error).toBeUndefined();
    expect(FakeWorker.all.every((x) => x.opponents.length === 1 && x.opponents[0] === 'weak')).toBe(
      true,
    );
  });

  it('refuses a warrior that does not fit the ruleset', async () => {
    const { result } = renderHook(() => useBenchmark(() => new FakeWorker()));
    await act(() =>
      result.current.start({
        warrior: w('me', ' '),
        opponents: [w('a')],
        ruleset: 'tiny',
        rounds: 5,
      }),
    );
    expect(result.current.status).toMatchObject({
      kind: 'error',
      message: expect.stringMatching(/^me:/),
    });
    expect(FakeWorker.all).toHaveLength(0);
  });

  it('cancel stops the workers', async () => {
    const { result } = renderHook(() =>
      useBenchmark(() => {
        const f = new FakeWorker();
        f.hang = true;
        return f;
      }),
    );
    let running!: Promise<void>;
    act(() => {
      running = result.current.start({
        warrior: w('me'),
        opponents: [w('a')],
        ruleset: 'tiny',
        rounds: 5,
      });
    });
    await waitFor(() => expect(result.current.status.kind).toBe('running'));
    act(() => result.current.cancel());
    await act(() => running);
    expect(result.current.status).toEqual({ kind: 'cancelled' });
    expect(FakeWorker.all.every((x) => x.terminated)).toBe(true);
  });

  it('unmounting mid-run stops the workers', async () => {
    const { result, unmount } = renderHook(() =>
      useBenchmark(() => {
        const f = new FakeWorker();
        f.hang = true;
        return f;
      }),
    );
    act(() => {
      void result.current.start({
        warrior: w('me'),
        opponents: [w('a')],
        ruleset: 'tiny',
        rounds: 5,
      });
    });
    await waitFor(() => expect(result.current.status.kind).toBe('running'));
    unmount();
    expect(FakeWorker.all.every((x) => x.terminated)).toBe(true);
  });
});
