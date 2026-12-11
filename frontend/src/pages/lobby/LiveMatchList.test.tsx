import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import LiveMatchList, { LIVE_POLL_MS } from './LiveMatchList';
import * as matchesApi from '../../api/matches';

vi.mock('../../api/matches');
const mockList = vi.mocked(matchesApi.listLiveMatches);

const match = (id: string, a: string, b: string): matchesApi.LiveMatch => ({
  match_id: id,
  players: [
    { seat: 0, username: a },
    { seat: 1, username: b },
  ],
  ruleset: 'standard',
  playback_start_time_ms: 0,
  ends_at_ms: 1,
});

function renderList() {
  return render(
    <MemoryRouter>
      <LiveMatchList />
    </MemoryRouter>,
  );
}

describe('LiveMatchList', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  it('links each live match into the viewer', async () => {
    mockList.mockResolvedValue([match('m1', 'vale', 'orion')]);
    renderList();
    const link = await screen.findByRole('link', { name: 'Watch vale vs orion' });
    expect(link).toHaveAttribute('href', '/match/m1');
    expect(screen.getByRole('heading', { name: 'Live now' })).toBeInTheDocument();
  });

  it('renders nothing when no match is live, or the list fails', async () => {
    mockList.mockResolvedValue([]);
    const { container, unmount } = renderList();
    await act(async () => {});
    expect(container).toBeEmptyDOMElement();
    unmount();

    mockList.mockRejectedValue(new Error('down'));
    const second = renderList();
    await act(async () => {});
    expect(second.container).toBeEmptyDOMElement();
  });

  it('refreshes on an interval and stops when unmounted', async () => {
    vi.useFakeTimers();
    mockList.mockResolvedValue([]);
    const { unmount } = renderList();
    expect(mockList).toHaveBeenCalledTimes(1);
    mockList.mockResolvedValue([match('m2', 'nova', 'argus')]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LIVE_POLL_MS);
    });
    expect(mockList).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('link', { name: 'Watch nova vs argus' })).toBeInTheDocument();
    unmount();
    await vi.advanceTimersByTimeAsync(LIVE_POLL_MS * 3);
    expect(mockList).toHaveBeenCalledTimes(2);
  });
});
