import { api } from './client';
import type { MatchOutcomeKind, StartPlayer } from '../pages/match/matchPayloads';

/** `GET /api/matches/:id/replay`: a finished match's snapshot (#176). */
export type MatchReplay = {
  match_id: string;
  players: StartPlayer[];
  ruleset: string;
  placement_seed: number | null;
  core_size: number;
  max_steps: number;
  steps_taken: number;
  outcome: MatchOutcomeKind;
  winner_seat: number | null;
  steps_per_sec: number;
  /**
   * Present while the match's live playback is still running (#51): the
   * server clock to follow, so a spectator sees what the players see.
   */
  live_playback_start_time_ms?: number;
};

/** A rated match whose playback is running now (#51). */
export type LiveMatch = {
  match_id: string;
  players: { seat: number; username: string }[];
  ruleset: string;
  playback_start_time_ms: number;
  ends_at_ms: number;
};

/** `GET /api/matches/live`: newest first. */
export async function listLiveMatches(): Promise<LiveMatch[]> {
  return (await api.get<{ matches: LiveMatch[] }>('/api/matches/live')).matches;
}

export async function getMatchReplay(matchId: string): Promise<MatchReplay> {
  return api.get<MatchReplay>(`/api/matches/${encodeURIComponent(matchId)}/replay`);
}
