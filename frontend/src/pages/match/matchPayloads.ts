/**
 * Socket.IO `match:*` payloads, in seat terms (#121).
 *
 * Players are an ordered list of seats (0, 1, …). Colour is presentation:
 * `core/warriorColors.ts` maps seat → colour, and nothing here knows it.
 *
 * TRANSITION: until the backend drops its legacy red/blue fields, an older
 * backend may still send only those. Every payload goes through a
 * `normalize*` function that accepts either shape, so the frontend and the
 * backend can deploy in either order. Delete the `Legacy*` types and the
 * fallback branches together with the backend's legacy fields.
 */

export type MatchOutcomeKind = 'win' | 'tie' | 'all_dead';

export type SeatPlayer = { seat: number; username: string };

export type StartPlayer = SeatPlayer & { warrior_source: string; start: number };

export type ResultPlayer = SeatPlayer & { rating_before?: number; rating_after?: number };

export type MatchFoundData = { match_id: string; players: SeatPlayer[] };

export type MatchStartPayload = {
  match_id: string;
  players: StartPlayer[];
  /**
   * Engine ruleset preset id (#198). The replay must be built from the
   * preset, not just core size + step limit: process caps and length
   * limits differ per preset. Absent from pre-#198 backends (always
   * standard, where the defaults coincide).
   */
  ruleset?: string;
  core_size: number;
  max_steps: number;
  steps_taken: number;
  outcome: MatchOutcomeKind;
  winner_seat: number | null;
  playback_start_time_ms: number;
  steps_per_sec: number;
};

export type MatchResultData = {
  match_id: string;
  players: ResultPlayer[];
  steps_taken: number;
  outcome: MatchOutcomeKind;
  winner_seat: number | null;
};

// ── Legacy (pre-#121) shapes ────────────────────────────────────────────

type LegacyNames = { red_username?: string; blue_username?: string };
type LegacyResult = { result?: string };

function legacyOutcome(result: string | undefined): {
  outcome: MatchOutcomeKind;
  winner_seat: number | null;
} {
  switch (result) {
    case 'red_win':
      return { outcome: 'win', winner_seat: 0 };
    case 'blue_win':
      return { outcome: 'win', winner_seat: 1 };
    case 'all_dead':
      return { outcome: 'all_dead', winner_seat: null };
    default:
      return { outcome: 'tie', winner_seat: null };
  }
}

function legacySeats(raw: LegacyNames): SeatPlayer[] {
  return [
    { seat: 0, username: raw.red_username ?? '' },
    { seat: 1, username: raw.blue_username ?? '' },
  ];
}

// ── Normalizers ─────────────────────────────────────────────────────────

/** Sort by seat, so `players[i].seat === i` holds for well-formed payloads. */
function bySeat<T extends SeatPlayer>(players: T[]): T[] {
  return [...players].sort((a, b) => a.seat - b.seat);
}

/** The seated list when present and non-empty, else the legacy fallback. */
function seatedOr<T extends SeatPlayer>(players: T[] | undefined, legacy: () => T[]): T[] {
  return players && players.length > 0 ? bySeat(players) : legacy();
}

export function normalizeMatchFound(raw: Partial<MatchFoundData> & LegacyNames): MatchFoundData {
  return {
    match_id: raw.match_id ?? '',
    players: seatedOr(raw.players, () => legacySeats(raw)),
  };
}

type RawStart = Partial<MatchStartPayload> &
  LegacyNames &
  LegacyResult & {
    red_warrior_source?: string;
    blue_warrior_source?: string;
    red_start?: number;
    blue_start?: number;
  };

/**
 * The replay payload, or `null` when it's missing something a faithful
 * replay needs. No guessed defaults: a made-up `steps_per_sec` or start
 * time would silently replay the wrong thing (a 1 step/sec default turns
 * an 80k-step match into a day-long one).
 */
export function normalizeMatchStart(raw: RawStart): MatchStartPayload | null {
  const players: StartPlayer[] = seatedOr(raw.players, () => [
    {
      seat: 0,
      username: raw.red_username ?? '',
      warrior_source: raw.red_warrior_source ?? '',
      start: raw.red_start ?? 0,
    },
    {
      seat: 1,
      username: raw.blue_username ?? '',
      warrior_source: raw.blue_warrior_source ?? '',
      start: raw.blue_start ?? 0,
    },
  ]);
  const { outcome, winner_seat } =
    raw.outcome !== undefined
      ? { outcome: raw.outcome, winner_seat: raw.winner_seat ?? null }
      : legacyOutcome(raw.result);
  const { match_id, core_size, max_steps, steps_taken, playback_start_time_ms, steps_per_sec } =
    raw;
  if (
    !match_id ||
    // The grid is laid out from it during render: reject what it can't use.
    core_size === undefined ||
    !Number.isInteger(core_size) ||
    core_size < 1 ||
    max_steps === undefined ||
    steps_taken === undefined ||
    playback_start_time_ms === undefined ||
    !steps_per_sec ||
    players.some((p) => !p.warrior_source)
  ) {
    return null;
  }
  return {
    match_id,
    players,
    ...(raw.ruleset ? { ruleset: raw.ruleset } : {}),
    core_size,
    max_steps,
    steps_taken,
    outcome,
    winner_seat,
    playback_start_time_ms,
    steps_per_sec,
  };
}

export function normalizeMatchResult(
  raw: Partial<MatchResultData> & LegacyNames & LegacyResult,
): MatchResultData {
  const { outcome, winner_seat } =
    raw.outcome !== undefined
      ? { outcome: raw.outcome, winner_seat: raw.winner_seat ?? null }
      : legacyOutcome(raw.result);
  return {
    match_id: raw.match_id ?? '',
    players: seatedOr<ResultPlayer>(raw.players, () => legacySeats(raw)),
    steps_taken: raw.steps_taken ?? 0,
    outcome,
    winner_seat,
  };
}

/** "alice vs bob" (or "a vs b vs c" for melee). */
export function versusLine(players: SeatPlayer[]): string {
  return players.map((p) => p.username).join(' vs ');
}
