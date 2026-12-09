import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import MatchViewerPage from './MatchViewerPage';
import * as useAuthModule from '../../api/useAuth';
import * as replayModule from './useMatchReplay';
import type { MatchStartPayload } from './matchPayloads';
import { authState } from '../../test/helpers/mockAuth';
import { gridGeometry } from '../../core/gridGeometry';
import * as matchesApi from '../../api/matches';
import { ApiError, SessionExpiredError } from '../../api/errors';

vi.mock('../../api/useAuth');
vi.mock('./useMatchReplay');
vi.mock('../../api/matches');

const mockUseAuth = vi.mocked(useAuthModule.useAuth);
const mockUseMatchReplay = vi.mocked(replayModule.useMatchReplay);
const mockGetMatchReplay = vi.mocked(matchesApi.getMatchReplay);

// Still playing when the tests run, so router state counts as live.
const LIVE_START = Date.now() + 60_000;

const payload: MatchStartPayload = {
  match_id: 'abcdef12-3456-7890-abcd-ef1234567890',
  players: [
    { seat: 0, username: 'vale', warrior_source: 'MOV 0, 1', start: 0 },
    { seat: 1, username: 'orion', warrior_source: 'MOV 0, 1', start: 4000 },
  ],
  core_size: 8000,
  max_steps: 80000,
  steps_taken: 1234,
  outcome: 'win',
  winner_seat: 0,
  playback_start_time_ms: LIVE_START,
  steps_per_sec: 5000,
};

// What a pre-#121 frontend saved into router state (history survives
// reloads across a deploy).
const legacyPayload = {
  match_id: payload.match_id,
  red_username: 'vale',
  blue_username: 'orion',
  red_warrior_source: 'MOV 0, 1',
  blue_warrior_source: 'MOV 0, 1',
  core_size: 8000,
  max_steps: 80000,
  red_start: 0,
  blue_start: 4000,
  steps_taken: 1234,
  result: 'red_win',
  playback_start_time_ms: LIVE_START,
  steps_per_sec: 5000,
} as unknown as MatchStartPayload;

function replayState(overrides: Partial<ReturnType<typeof replayModule.useMatchReplay>> = {}) {
  return {
    ready: true,
    currentStep: 1234,
    totalSteps: 1234,
    warriors: [
      { seat: 0, name: 'Imp', alive: true, procs: 1 },
      { seat: 1, name: 'Dwarf', alive: false, procs: 0 },
    ],
    finished: false,
    parseError: null,
    gridRef: () => {},
    geometry: gridGeometry(8000),
    ...overrides,
  };
}

// Renders where the viewer navigated to, so tests can assert on redirects.
function LobbyProbe() {
  const location = useLocation();
  const state = location.state as { autoQueue?: boolean } | null;
  return <p>lobby{state?.autoQueue ? ' (auto-queue)' : ''}</p>;
}

function renderViewer(state: { matchStart: MatchStartPayload } | null) {
  return render(
    <MemoryRouter initialEntries={[{ pathname: `/match/${payload.match_id}`, state }]}>
      <Routes>
        <Route path="/match/:matchId" element={<MatchViewerPage />} />
        <Route path="/lobby" element={<LobbyProbe />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('MatchViewerPage', () => {
  beforeEach(() => {
    mockUseAuth.mockReturnValue(authState({ user: { user_id: 'u1', username: 'vale' } }));
    mockUseMatchReplay.mockReturnValue(replayState());
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  describe('without router state (reload / shared link, #176)', () => {
    const replay = {
      match_id: payload.match_id,
      players: payload.players,
      ruleset: 'standard',
      placement_seed: 42,
      core_size: 8000,
      max_steps: 80000,
      steps_taken: 1234,
      outcome: 'win' as const,
      winner_seat: 0,
      steps_per_sec: 2000,
    };

    it('fetches the persisted replay and plays it from now', async () => {
      mockGetMatchReplay.mockResolvedValue(replay);
      const before = Date.now();
      renderViewer(null);
      expect(await screen.findByText('replay')).toBeInTheDocument();
      expect(mockGetMatchReplay).toHaveBeenCalledWith(payload.match_id);
      expect(screen.getByText('orion')).toBeInTheDocument();
      const calls = mockUseMatchReplay.mock.calls;
      const passed = calls[calls.length - 1]?.[0];
      expect(passed?.playback_start_time_ms).toBeGreaterThanOrEqual(before);
      expect(passed?.steps_per_sec).toBe(2000);
    });

    it('follows the server clock when joining a match that is still playing (#51)', async () => {
      const clock = Date.now() - 2_000;
      mockGetMatchReplay.mockResolvedValue({ ...replay, live_playback_start_time_ms: clock });
      mockUseAuth.mockReturnValue(authState({ user: { user_id: 'u9', username: 'carol' } }));
      renderViewer(null);
      expect(await screen.findByText('spectating')).toBeInTheDocument();
      expect(screen.queryByText('replay')).not.toBeInTheDocument();
      const calls = mockUseMatchReplay.mock.calls;
      expect(calls[calls.length - 1]?.[0]?.playback_start_time_ms).toBe(clock);
    });

    it('offers a spectator no Play Again', async () => {
      mockGetMatchReplay.mockResolvedValue(replay);
      mockUseAuth.mockReturnValue(authState({ user: { user_id: 'u9', username: 'carol' } }));
      mockUseMatchReplay.mockReturnValue(replayState({ finished: true }));
      renderViewer(null);
      expect(await screen.findByText('vale wins')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Play Again' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Back to Lobby' })).toBeInTheDocument();
    });

    it('shows the loading overlay while the replay is fetched', () => {
      mockGetMatchReplay.mockReturnValue(new Promise(() => {}));
      mockUseMatchReplay.mockReturnValue(replayState({ ready: false }));
      renderViewer(null);
      expect(screen.getByText('Loading replay…')).toBeInTheDocument();
    });

    it('bounces to the lobby for an unknown or someone else’s match', async () => {
      mockGetMatchReplay.mockRejectedValue(new ApiError(404, 'Match not found'));
      renderViewer(null);
      expect(await screen.findByText('lobby')).toBeInTheDocument();
    });

    it('explains when the match predates replay recording', async () => {
      mockGetMatchReplay.mockRejectedValue(
        new ApiError(404, 'No replay was recorded for this match'),
      );
      renderViewer(null);
      expect(await screen.findByRole('alert')).toHaveTextContent(/before replays were recorded/);
    });

    it('asks a signed-out visitor to log in', async () => {
      mockGetMatchReplay.mockRejectedValue(new SessionExpiredError());
      renderViewer(null);
      expect(await screen.findByRole('alert')).toHaveTextContent('Log in to watch this replay.');
    });
  });

  it('replays the stored snapshot when router state is from a finished match', async () => {
    // A browser reload keeps router state; once the live playback is over,
    // the viewer must replay from the start, not jump to the end.
    mockGetMatchReplay.mockResolvedValue({
      ...payload,
      ruleset: 'standard',
      placement_seed: 1,
    });
    renderViewer({ matchStart: { ...payload, playback_start_time_ms: 0 } });
    expect(await screen.findByText('replay')).toBeInTheDocument();
    expect(mockGetMatchReplay).toHaveBeenCalledWith(payload.match_id);
  });

  it('waits for auth to resolve before fetching (one fetch per cold load)', () => {
    mockUseAuth.mockReturnValue(authState({ loading: true }));
    mockUseMatchReplay.mockReturnValue(replayState({ ready: false }));
    renderViewer(null);
    expect(mockGetMatchReplay).not.toHaveBeenCalled();
    expect(screen.getByText('Loading replay…')).toBeInTheDocument();
  });

  it('does not fetch when the lobby handed over the live payload', () => {
    renderViewer({ matchStart: payload });
    expect(mockGetMatchReplay).not.toHaveBeenCalled();
    expect(screen.queryByText('replay')).not.toBeInTheDocument();
    expect(screen.queryByText('spectating')).not.toBeInTheDocument();
  });

  it('shows the match header, step counter and warrior status', () => {
    renderViewer({ matchStart: payload });
    expect(screen.getByRole('heading', { name: 'Match abcdef12' })).toBeInTheDocument();
    expect(screen.getByText('step 1,234 / 1,234')).toBeInTheDocument();
    expect(screen.getByText('Imp — 1 proc')).toBeInTheDocument();
    expect(screen.getByText('Dwarf — dead')).toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('covers the grid with a loading overlay until the engine is ready', () => {
    mockUseMatchReplay.mockReturnValue(replayState({ ready: false }));
    renderViewer({ matchStart: payload });
    expect(screen.getByText('Loading engine…')).toBeInTheDocument();
  });

  it('shows an engine failure instead of the loading overlay', () => {
    mockUseMatchReplay.mockReturnValue(
      replayState({ ready: false, parseError: 'Engine init failed: bad' }),
    );
    renderViewer({ matchStart: payload });
    expect(screen.getByRole('alert')).toHaveTextContent('Engine init failed: bad');
    expect(screen.queryByText('Loading engine…')).not.toBeInTheDocument();
  });

  it('announces the result once the replay finishes', () => {
    mockUseMatchReplay.mockReturnValue(replayState({ finished: true }));
    renderViewer({ matchStart: payload });
    expect(screen.getByRole('status')).toHaveTextContent('Victory!');
    expect(screen.getByRole('status')).toHaveTextContent('1,234 steps');
  });

  it('replays history saved in the legacy red/blue shape', () => {
    mockUseMatchReplay.mockReturnValue(replayState({ finished: true }));
    renderViewer({ matchStart: legacyPayload });
    expect(screen.getByRole('status')).toHaveTextContent('Victory!');
    // The replay hook receives the normalized, seated payload.
    const calls = mockUseMatchReplay.mock.calls;
    const passed = calls[calls.length - 1]?.[0];
    expect(
      passed?.players.map((p: { seat: number; username: string; start: number }) => [
        p.seat,
        p.username,
        p.start,
      ]),
    ).toEqual([
      [0, 'vale', 0],
      [1, 'orion', 4000],
    ]);
  });

  it('Play Again returns to the lobby and re-queues', async () => {
    mockUseMatchReplay.mockReturnValue(replayState({ finished: true }));
    renderViewer({ matchStart: payload });
    await userEvent.click(screen.getByRole('button', { name: 'Play Again' }));
    expect(screen.getByText('lobby (auto-queue)')).toBeInTheDocument();
  });

  it('Back to Lobby returns without re-queueing', async () => {
    mockUseMatchReplay.mockReturnValue(replayState({ finished: true }));
    renderViewer({ matchStart: payload });
    await userEvent.click(screen.getByRole('button', { name: 'Back to Lobby' }));
    expect(screen.getByText('lobby')).toBeInTheDocument();
  });
});
