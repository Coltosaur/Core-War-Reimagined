import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { roundSeed } from 'core-war-engine';
import BenchmarkPage from './BenchmarkPage';
import { useBenchmark } from '../../benchmark/useBenchmark';

vi.mock('../../benchmark/useBenchmark', async (orig) => ({
  ...(await orig<typeof import('../../benchmark/useBenchmark')>()),
  useBenchmark: vi.fn(),
}));

const idle = {
  status: { kind: 'idle' as const },
  rows: [],
  seed: null,
  lastRequest: null,
  start: vi.fn(),
  cancel: vi.fn(),
};

const renderAt = (url: string) =>
  render(
    <MemoryRouter initialEntries={[url]}>
      <BenchmarkPage />
    </MemoryRouter>,
  );

beforeEach(() => vi.mocked(useBenchmark).mockReturnValue(idle));

describe('BenchmarkPage', () => {
  it('preselects ?warrior= and ticks every classic as an opponent', () => {
    renderAt('/benchmark?warrior=preset:dwarf');
    expect(screen.getByLabelText('Warrior')).toHaveValue('preset:dwarf');
    const boxes = screen.getAllByRole('checkbox');
    expect(boxes.length).toBeGreaterThan(1);
    expect(boxes.every((b) => (b as HTMLInputElement).checked)).toBe(true);
    expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeEnabled();
  });

  it('shows rows, the total, and a Watch link that replays round 1', () => {
    vi.mocked(useBenchmark).mockReturnValue({
      ...idle,
      status: { kind: 'done' },
      seed: 99,
      lastRequest: {
        warrior: { id: 'preset:dwarf', label: 'Dwarf', source: 'x' },
        opponents: [],
        ruleset: 'tiny',
        rounds: 10,
      },
      rows: [
        { id: 'preset:imp', label: 'Imp', tally: { wins: 4, ties: 6, losses: 0 } },
        { id: 'u:big', label: 'Big', tally: { wins: 0, ties: 0, losses: 0 }, error: 'too long' },
      ],
    });
    renderAt('/benchmark');
    expect(screen.getByRole('status')).toHaveTextContent('Score 18 of 30 (60%)');
    expect(screen.getByText('Not played: too long')).toBeInTheDocument();
    const href = screen
      .getByRole('link', { name: 'Watch round 1 against Imp' })
      .getAttribute('href')!;
    const q = new URLSearchParams(href.split('?')[1]);
    expect(Object.fromEntries(q)).toEqual({
      red: 'preset:dwarf',
      green: 'preset:imp',
      placement: 'random',
      seed: String(roundSeed(99, 0)),
      ruleset: 'tiny',
    });
  });

  it('offers Cancel while running', () => {
    vi.mocked(useBenchmark).mockReturnValue({
      ...idle,
      status: { kind: 'running', jobsDone: 1, jobsTotal: 4 },
    });
    renderAt('/benchmark');
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
    expect(screen.getByLabelText('Benchmark progress')).toHaveAttribute('value', '1');
  });
});
