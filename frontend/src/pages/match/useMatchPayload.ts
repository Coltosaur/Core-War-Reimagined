import { useEffect, useMemo, useState } from 'react';
import { ApiError, SessionExpiredError } from '../../api/errors';
import { getMatchReplay } from '../../api/matches';
import { normalizeMatchStart, type MatchStartPayload } from './matchPayloads';

/** Must match the backend's message for a match with no snapshot. */
export const NO_REPLAY_MESSAGE = 'No replay was recorded for this match';

export type MatchPayloadState =
  | { status: 'ready'; payload: MatchStartPayload; live: boolean }
  | { status: 'loading' }
  /** Not found, not a participant, or malformed: the caller redirects. */
  | { status: 'gone' }
  /** A real match the viewer can't replay; show `message`. */
  | { status: 'unavailable'; message: string };

/**
 * Where the viewer's replay comes from (#176):
 *
 * 1. Router state, when the lobby navigated here on `match:start` and the
 *    match is still playing. That's the live case: playback follows the
 *    server's clock. Router state survives a browser reload, so a reload
 *    mid-match rejoins the live playback.
 * 2. Otherwise (a reload after the match ended, a shared link, a new tab,
 *    a spectator from the lobby's live list) the persisted snapshot from
 *    `GET /api/matches/:id/replay`. If the match is still playing the
 *    response carries the server's clock and playback follows it (#51);
 *    otherwise it replays from step 0 now. Without this, reloading a finished match would jump
 *    straight to its end.
 */
export function useMatchPayload(
  matchId: string | undefined,
  routerState: unknown,
  /**
   * Who's signed in: `undefined` while auth is still resolving (nothing is
   * fetched yet, so a cold load fetches once), `null` when signed out. A
   * change (e.g. logging in on this page) refetches.
   */
  viewerId: string | null | undefined,
): MatchPayloadState {
  // When this page instance mounted: router state counts as live only if
  // the match was still playing then.
  const [mountedAt] = useState(() => Date.now());
  const fromState = useMemo(() => {
    const raw = (routerState as { matchStart?: unknown } | null)?.matchStart;
    // Normalized here because router state survives reloads: history saved
    // by a pre-#121 frontend may hold the legacy red/blue shape.
    const live = raw ? normalizeMatchStart(raw as Parameters<typeof normalizeMatchStart>[0]) : null;
    return live && mountedAt < playbackEndMs(live) ? live : null;
  }, [routerState, mountedAt]);

  // Each result is tagged with the request it answers, so a stale one (from
  // a previous match or a previous viewer) reads as still loading instead
  // of needing a reset inside the effect.
  const requestKey = `${matchId ?? ''}|${viewerId ?? ''}`;
  const [fetched, setFetched] = useState<{ key: string; state: MatchPayloadState } | null>(null);

  useEffect(() => {
    if (fromState || !matchId || viewerId === undefined) return;
    let cancelled = false;
    const settle = (state: MatchPayloadState) => {
      if (!cancelled) setFetched({ key: requestKey, state });
    };
    getMatchReplay(matchId)
      .then(({ live_playback_start_time_ms: liveClock, ...replay }) => {
        // Still playing (a spectator joining, #51): follow the server's
        // clock. Otherwise a historical replay has no clock: start it now.
        const payload = normalizeMatchStart({
          ...replay,
          playback_start_time_ms: liveClock ?? Date.now(),
        });
        settle(
          payload
            ? { status: 'ready', payload, live: liveClock !== undefined }
            : { status: 'gone' },
        );
      })
      .catch((e: unknown) => {
        if (e instanceof SessionExpiredError) {
          settle({ status: 'unavailable', message: 'Log in to watch this replay.' });
        } else if (e instanceof ApiError && e.message === NO_REPLAY_MESSAGE) {
          settle({
            status: 'unavailable',
            message: 'This match was played before replays were recorded, so it can’t be shown.',
          });
        } else if (e instanceof ApiError && e.status >= 400 && e.status < 500) {
          settle({ status: 'gone' });
        } else {
          settle({
            status: 'unavailable',
            message: 'The replay could not be loaded. Try again in a moment.',
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [fromState, matchId, viewerId, requestKey]);

  if (fromState) return { status: 'ready', payload: fromState, live: true };
  if (!matchId) return { status: 'gone' };
  return fetched?.key === requestKey ? fetched.state : { status: 'loading' };
}

/** Wall-clock time the live playback of `p` reaches its last step. */
export function playbackEndMs(p: MatchStartPayload): number {
  return p.playback_start_time_ms + (p.steps_taken * 1000) / p.steps_per_sec;
}
