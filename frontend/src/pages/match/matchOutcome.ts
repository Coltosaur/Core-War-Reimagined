import { warriorText } from '../../core/warriorColors';
import type { MatchOutcomeKind, SeatPlayer } from './matchPayloads';

export type Outcome = { text: string; color: string };

/**
 * The headline for a finished match. The text is from the viewer's point of
 * view (Victory / Defeat, or "<name> wins" for a spectator); the color is
 * always the winning seat's, matching the Battlefield's result banner.
 */
export function matchOutcome(
  outcome: MatchOutcomeKind,
  winnerSeat: number | null,
  players: SeatPlayer[],
  me: string | undefined,
): Outcome {
  const winner = players.find((p) => p.seat === winnerSeat);
  if (outcome !== 'win' || winnerSeat === null || !winner) {
    return { text: 'Draw', color: 'var(--violet)' };
  }
  const iPlayed = me !== undefined && players.some((p) => p.username === me);
  const text = !iPlayed
    ? `${winner.username} wins`
    : winner.username === me
      ? 'Victory!'
      : 'Defeat';
  return { text, color: warriorText(winnerSeat) };
}
