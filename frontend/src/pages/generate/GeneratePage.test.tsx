import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import GeneratePage from './GeneratePage';
import { useAiEnabled } from '../../ai/useAiEnabled';
import { useAiGenerate } from '../../ai/useAiGenerate';
import { setApiKey } from '../../ai/settings';
import { getWarrior, listWarriors } from '../../warriors/library';
import { useAuth } from '../../api/useAuth';
import { authState } from '../../test/helpers/mockAuth';

vi.mock('../../ai/useAiEnabled', () => ({ useAiEnabled: vi.fn() }));
vi.mock('../../api/useAuth', () => ({ useAuth: vi.fn() }));
vi.mock('../../ai/useAiGenerate', async (orig) => ({
  ...(await orig<typeof import('../../ai/useAiGenerate')>()),
  useAiGenerate: vi.fn(),
}));
const navigate = vi.fn();
vi.mock('react-router-dom', async (orig) => ({
  ...(await orig<typeof import('react-router-dom')>()),
  useNavigate: () => navigate,
}));

const base = {
  status: { kind: 'idle' as const },
  events: [],
  skipped: [],
  start: vi.fn(() => Promise.resolve()),
  stop: vi.fn(),
};
const outcome = (score: number) => ({
  ok: true as const,
  instructions: 2,
  rows: [{ label: 'Imp', wins: 1, ties: 0, losses: 0 }],
  score,
  maxScore: 30,
});

const renderPage = () =>
  render(
    <MemoryRouter>
      <GeneratePage />
    </MemoryRouter>,
  );

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  navigate.mockClear();
  base.start.mockClear();
  vi.mocked(useAiEnabled).mockReturnValue(true);
  vi.mocked(useAuth).mockReturnValue(authState({ user: { user_id: 'u1', username: 'red' } }));
  vi.mocked(useAiGenerate).mockReturnValue(base);
});

describe('GeneratePage', () => {
  it('is hidden from accounts without AI', () => {
    vi.mocked(useAiEnabled).mockReturnValue(false);
    renderPage();
    expect(screen.getByText(/isn't enabled for this account/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Generate' })).toBeNull();
  });

  it('logging out removes the generator (and with it any run)', () => {
    setApiKey('sk-ant-k', false, 'u1');
    const view = renderPage();
    expect(screen.getByRole('button', { name: 'Generate' })).toBeInTheDocument();
    vi.mocked(useAuth).mockReturnValue(authState({ user: null }));
    vi.mocked(useAiEnabled).mockReturnValue(false);
    view.rerender(
      <MemoryRouter>
        <GeneratePage />
      </MemoryRouter>,
    );
    expect(screen.queryByRole('button', { name: 'Generate' })).toBeNull();
  });

  it("doesn't count another account's key", () => {
    setApiKey('sk-ant-k', false, 'u2');
    renderPage();
    expect(screen.getByRole('alert')).toHaveTextContent(/Add your Anthropic API key/);
  });

  it('asks for a key first', () => {
    renderPage();
    expect(screen.getByRole('alert')).toHaveTextContent(/Add your Anthropic API key/);
    fireEvent.change(screen.getByLabelText('What should the warrior do?'), {
      target: { value: 'a paper' },
    });
    expect(screen.getByRole('button', { name: 'Generate' })).toBeDisabled();
  });

  it('sends the request with the classics as opponents', () => {
    setApiKey('sk-ant-k', false, 'u1');
    renderPage();
    fireEvent.change(screen.getByLabelText('What should the warrior do?'), {
      target: { value: '  a paper  ' },
    });
    fireEvent.change(screen.getByLabelText('Tests'), { target: { value: '99' } });
    fireEvent.click(screen.getByRole('button', { name: 'Generate' }));
    const [sent] = base.start.mock.calls[0] as unknown as [
      {
        owner: string;
        request: string;
        maxTests: number;
        ruleset: string;
        opponents: { id: string }[];
      },
    ];
    expect(sent).toMatchObject({
      owner: 'u1',
      request: 'a paper',
      maxTests: 10,
      ruleset: 'standard',
    });
    expect(sent.opponents.length).toBeGreaterThan(0);
    expect(sent.opponents.every((o) => o.id.startsWith('preset:'))).toBe(true);
  });

  it('shows the transcript as text and saves the best tested warrior once', () => {
    setApiKey('sk-ant-k', false, 'u1');
    vi.mocked(useAiGenerate).mockReturnValue({
      ...base,
      status: { kind: 'done' },
      events: [
        { kind: 'text', text: '<b>not html</b>' },
        { kind: 'test', source: ';name Low\nJMP 0', outcome: outcome(3) },
        { kind: 'test', source: ';name High\nSPL 0', outcome: outcome(21) },
        { kind: 'test', source: 'BAD', outcome: { ok: false, error: 'Parse error' } },
      ],
    } as unknown as ReturnType<typeof useAiGenerate>);
    renderPage();
    expect(screen.getByText('<b>not html</b>')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Best: High, 70%' })).toBeInTheDocument();

    const before = listWarriors().length;
    fireEvent.click(screen.getByRole('button', { name: 'Save to My Warriors' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open in Builder →' }));
    expect(listWarriors()).toHaveLength(before + 1);
    const id = decodeURIComponent(navigate.mock.calls[0][0].split('=')[1]);
    expect(getWarrior(id)).toMatchObject({ label: 'High', source: ';name High\nSPL 0' });
  });

  it('offers Stop while running', () => {
    setApiKey('sk-ant-k', false, 'u1');
    vi.mocked(useAiGenerate).mockReturnValue({
      ...base,
      status: { kind: 'running', testing: true },
    });
    renderPage();
    expect(screen.getByRole('status')).toHaveTextContent('Testing a warrior');
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(base.stop).toHaveBeenCalled();
  });
});
