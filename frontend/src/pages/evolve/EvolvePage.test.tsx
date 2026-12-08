import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import EvolvePage from './EvolvePage';
import { useEvolution } from '../../benchmark/useEvolution';
import { getWarrior, listWarriors } from '../../warriors/library';

vi.mock('../../benchmark/useEvolution', async (orig) => ({
  ...(await orig<typeof import('../../benchmark/useEvolution')>()),
  useEvolution: vi.fn(),
}));

const navigate = vi.fn();
vi.mock('react-router-dom', async (orig) => ({
  ...(await orig<typeof import('react-router-dom')>()),
  useNavigate: () => navigate,
}));

const base = {
  status: { kind: 'idle' as const },
  history: [],
  champion: null,
  seed: null,
  skipped: [],
  start: vi.fn(() => Promise.resolve()),
  stop: vi.fn(),
};

const renderAt = (url: string) =>
  render(
    <MemoryRouter initialEntries={[url]}>
      <EvolvePage />
    </MemoryRouter>,
  );

beforeEach(() => {
  localStorage.clear();
  navigate.mockClear();
  base.start.mockClear();
  vi.mocked(useEvolution).mockReturnValue(base);
});

describe('EvolvePage', () => {
  it('starts from ?from= and sends the request with clamped numbers', () => {
    renderAt('/evolve?from=preset:dwarf');
    expect(screen.getByLabelText('Start from')).toHaveValue('preset:dwarf');
    fireEvent.change(screen.getByLabelText('Population'), { target: { value: '9999' } });
    fireEvent.click(screen.getByRole('button', { name: 'Evolve' }));
    expect(base.start).toHaveBeenCalledWith(
      expect.objectContaining({
        ruleset: 'tiny',
        population: 200,
        generations: 30,
        rounds: 10,
        from: expect.objectContaining({ id: 'preset:dwarf' }),
      }),
    );
  });

  it('defaults to random warriors and the classics as opponents', () => {
    renderAt('/evolve');
    expect(screen.getByLabelText('Start from')).toHaveValue('');
    fireEvent.click(screen.getByRole('button', { name: 'Evolve' }));
    const sent = base.start.mock.calls[0] as unknown as [
      { opponents: { id: string }[]; from?: unknown },
    ];
    expect(sent[0].from).toBeUndefined();
    expect(sent[0].opponents.every((o) => o.id.startsWith('preset:'))).toBe(true);
  });

  it('saves the champion once, named, and opens it in the Builder', () => {
    vi.mocked(useEvolution).mockReturnValue({
      ...base,
      status: { kind: 'done' },
      champion: {
        source: ';redcode-94\n;name Dwarf\n;author A. K. Dewdney\n        MOV.I $0, $1\n',
        fitness: 0.5,
        generation: 3,
      },
    });
    renderAt('/evolve');
    expect(
      screen.getByRole('heading', { name: 'Champion: 50% (generation 4)' }),
    ).toBeInTheDocument();
    const before = listWarriors().length;
    fireEvent.click(screen.getByRole('button', { name: 'Save to My Warriors' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open in Builder →' }));
    expect(listWarriors()).toHaveLength(before + 1);
    const id = decodeURIComponent(navigate.mock.calls[0][0].split('=')[1]);
    const saved = getWarrior(id)!;
    expect(saved.label).toMatch(/^Evolved /);
    expect(saved.source).toMatch(new RegExp(`^;redcode-94\\n;name ${saved.label}\\n`));
    expect(saved.source).not.toMatch(/Dewdney|;name Dwarf/);
    // A second click reuses the saved copy.
    fireEvent.click(screen.getByRole('button', { name: 'Benchmark →' }));
    expect(listWarriors()).toHaveLength(before + 1);
    expect(screen.getByRole('button', { name: 'Saved' })).toBeInTheDocument();
  });

  it('offers Stop while running', () => {
    vi.mocked(useEvolution).mockReturnValue({
      ...base,
      status: { kind: 'running', generation: 2, jobsDone: 1, jobsTotal: 4 },
    });
    renderAt('/evolve');
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(base.stop).toHaveBeenCalled();
    expect(screen.getByRole('status')).toHaveTextContent('Generation 3 of 30');
  });
});
