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
};

export async function getMatchReplay(matchId: string): Promise<MatchReplay> {
  return api.get<MatchReplay>(`/api/matches/${encodeURIComponent(matchId)}/replay`);
}
