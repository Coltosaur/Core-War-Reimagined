import { describe, expect, it } from 'vitest';
import { matchOutcome } from './matchOutcome';
import { warriorText } from '../../core/warriorColors';

const players = [
  { seat: 0, username: 'alice' },
  { seat: 1, username: 'bob' },
];

describe('matchOutcome', () => {
  it('tells the winner Victory! in their seat color', () => {
    expect(matchOutcome('win', 1, players, 'bob')).toEqual({
      text: 'Victory!',
      color: warriorText(1),
    });
  });

  it('tells the loser Defeat, still in the winning seat color', () => {
    expect(matchOutcome('win', 0, players, 'bob')).toEqual({
      text: 'Defeat',
      color: warriorText(0),
    });
  });

  it('names the winner for a signed-out viewer', () => {
    expect(matchOutcome('win', 0, players, undefined).text).toBe('alice wins');
  });

  it('names the winner for a signed-in viewer who did not play', () => {
    // Before seats, any signed-in non-winner was told "Defeat".
    expect(matchOutcome('win', 0, players, 'carol').text).toBe('alice wins');
  });

  it('colors a third seat with its own color', () => {
    const melee = [...players, { seat: 2, username: 'carol' }];
    expect(matchOutcome('win', 2, melee, 'carol')).toEqual({
      text: 'Victory!',
      color: warriorText(2),
    });
  });

  it.each(['tie', 'all_dead'] as const)('reports %s as a Draw', (outcome) => {
    expect(matchOutcome(outcome, null, players, 'alice')).toEqual({
      text: 'Draw',
      color: 'var(--violet)',
    });
  });

  it('treats a win with an unknown seat as a Draw rather than crashing', () => {
    expect(matchOutcome('win', 5, players, 'alice').text).toBe('Draw');
  });
});
