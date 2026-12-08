import { describe, expect, it } from 'vitest';
import {
  normalizeMatchFound,
  normalizeMatchResult,
  normalizeMatchStart,
  versusLine,
} from './matchPayloads';

const legacyStart = {
  match_id: 'm1',
  red_username: 'alice',
  blue_username: 'bob',
  red_warrior_source: 'MOV 0, 1',
  blue_warrior_source: 'DAT 0',
  core_size: 8000,
  max_steps: 80000,
  red_start: 0,
  blue_start: 4000,
  steps_taken: 13,
  result: 'blue_win',
  playback_start_time_ms: 1000,
  steps_per_sec: 2000,
};

const seatedStart = {
  match_id: 'm1',
  // Deliberately out of order: normalizing sorts by seat.
  players: [
    { seat: 1, username: 'bob', warrior_source: 'DAT 0', start: 4000 },
    { seat: 0, username: 'alice', warrior_source: 'MOV 0, 1', start: 0 },
  ],
  core_size: 8000,
  max_steps: 80000,
  steps_taken: 13,
  outcome: 'win' as const,
  winner_seat: 1,
  playback_start_time_ms: 1000,
  steps_per_sec: 2000,
};

describe('normalizeMatchStart', () => {
  it('reads the seated shape and orders players by seat', () => {
    const p = normalizeMatchStart(seatedStart);
    expect(p?.players.map((x) => x.username)).toEqual(['alice', 'bob']);
    expect(p?.outcome).toBe('win');
    expect(p?.winner_seat).toBe(1);
  });

  it('builds the same payload from a legacy red/blue backend', () => {
    expect(normalizeMatchStart(legacyStart)).toEqual(normalizeMatchStart(seatedStart));
  });

  it('rejects a core size the grid cannot lay out', () => {
    for (const core_size of [0, -8000, 80.5]) {
      expect(normalizeMatchStart({ ...seatedStart, core_size })).toBeNull();
    }
  });

  it('passes the ruleset through, and omits it for legacy payloads', () => {
    expect(normalizeMatchStart({ ...seatedStart, ruleset: 'tiny' })?.ruleset).toBe('tiny');
    expect(normalizeMatchStart(legacyStart)).not.toHaveProperty('ruleset');
  });

  it('prefers the seated fields when a transition backend sends both', () => {
    const both = { ...legacyStart, ...seatedStart };
    expect(normalizeMatchStart(both)).toEqual(normalizeMatchStart(seatedStart));
  });

  it.each([
    ['red_win', 'win', 0],
    ['tie', 'tie', null],
    ['all_dead', 'all_dead', null],
  ] as const)('maps legacy result %s', (result, outcome, seat) => {
    const p = normalizeMatchStart({ ...legacyStart, result });
    expect([p?.outcome, p?.winner_seat]).toEqual([outcome, seat]);
  });
});

describe('normalizeMatchStart — malformed payloads', () => {
  it.each(['steps_per_sec', 'playback_start_time_ms', 'core_size', 'match_id'] as const)(
    'returns null when %s is missing instead of guessing',
    (field) => {
      const raw: Record<string, unknown> = { ...seatedStart };
      delete raw[field];
      expect(normalizeMatchStart(raw)).toBeNull();
    },
  );

  it('falls back to the legacy fields when players is empty', () => {
    const p = normalizeMatchStart({ ...legacyStart, players: [] });
    expect(p?.players.map((x) => x.username)).toEqual(['alice', 'bob']);
  });
});

describe('normalizeMatchFound / normalizeMatchResult', () => {
  it('fall back to legacy usernames', () => {
    const legacy = { match_id: 'm', red_username: 'a', blue_username: 'b' };
    expect(normalizeMatchFound(legacy).players).toEqual([
      { seat: 0, username: 'a' },
      { seat: 1, username: 'b' },
    ]);
    const r = normalizeMatchResult({ ...legacy, result: 'red_win', steps_taken: 5 });
    expect([r.outcome, r.winner_seat, r.steps_taken]).toEqual(['win', 0, 5]);
  });

  it('keep rating movement from the seated result', () => {
    const r = normalizeMatchResult({
      match_id: 'm',
      players: [{ seat: 0, username: 'a', rating_before: 1200, rating_after: 1216 }],
      steps_taken: 5,
      outcome: 'win',
      winner_seat: 0,
    });
    expect(r.players[0].rating_after).toBe(1216);
  });
});

it('versusLine joins every seat', () => {
  expect(
    versusLine([
      { seat: 0, username: 'a' },
      { seat: 1, username: 'b' },
      { seat: 2, username: 'c' },
    ]),
  ).toBe('a vs b vs c');
});
