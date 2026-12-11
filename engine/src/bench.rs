//! Headless multi-round battles for benchmarking (#199).
//!
//! One warrior (`a`) against one opponent (`b`) over many rounds, each with
//! its own seeded random placement, scored from `a`'s side. The same code
//! runs in the browser (wasm, one call per worker chunk) and natively (the
//! MCP server, #202), so results agree everywhere.
//!
//! Rounds are addressed by index: round `r` of a run with base seed `s`
//! always plays out the same way, so a run can be split across workers
//! ([`run_rounds_range`]) and the pieces add up to exactly the whole, and
//! any single round can be replayed on the Battle page ([`round_setup`]).

use crate::config::{ConfigError, MatchConfig, Placement};
use crate::parser::ParsedWarrior;
use crate::vm::{MatchResult, MatchState, SetupError, WarriorLoadError};
use std::fmt;

/// Largest seed a JS `number` holds exactly (2^53 - 1). Round seeds stay
/// within it so the Battle page can replay any round.
pub const MAX_JS_SAFE_SEED: u64 = (1 << 53) - 1;

/// How one round is played: its placement seed, and whether `a` moves
/// first (seat 0, loaded at address 0) or second.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RoundSetup {
    pub seed: u64,
    pub a_first: bool,
}

/// The setup of round `round` in a run with base `seed`.
///
/// Seeds are the `round`-th output of a SplitMix64 stream from `seed`,
/// masked to [`MAX_JS_SAFE_SEED`]. The first mover alternates (even rounds
/// `a`, odd rounds `b`) so neither warrior keeps the first-move edge.
/// Never change this: saved benchmark links replay rounds by it.
///
/// O(1): SplitMix64's state after `n` steps is `seed + n * GAMMA`, so the
/// `round`-th output is one mix of that (a test checks it against the
/// `SplitMix64` stream).
pub fn round_setup(seed: u64, round: u32) -> RoundSetup {
    const GAMMA: u64 = 0x9E37_79B9_7F4A_7C15;
    let mut z = seed.wrapping_add((u64::from(round) + 1).wrapping_mul(GAMMA));
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^= z >> 31;
    RoundSetup {
        seed: z & MAX_JS_SAFE_SEED,
        a_first: round.is_multiple_of(2),
    }
}

/// Which warrior of a benchmark pairing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Side {
    /// The warrior being benchmarked.
    A,
    /// Its opponent.
    B,
}

/// Why a benchmark couldn't run. Warriors are named by side, never by seat:
/// seats alternate between rounds, so a seat number would blame a
/// different warrior depending on which round hit the problem.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BenchError {
    Config(ConfigError),
    Warrior {
        side: Side,
        error: WarriorLoadError,
    },
    /// `start + count` runs past the last addressable round.
    TooManyRounds,
}

impl fmt::Display for BenchError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Config(e) => write!(f, "{e}"),
            Self::Warrior {
                side: Side::A,
                error,
            } => write!(f, "the warrior: {error}"),
            Self::Warrior {
                side: Side::B,
                error,
            } => write!(f, "the opponent: {error}"),
            Self::TooManyRounds => write!(f, "round range is too large"),
        }
    }
}

impl std::error::Error for BenchError {}

/// Wins, ties and losses from `a`'s side.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RoundsResult {
    pub wins: u32,
    pub ties: u32,
    pub losses: u32,
}

impl RoundsResult {
    pub fn rounds(&self) -> u32 {
        self.wins + self.ties + self.losses
    }

    /// Standard Core War scoring: 3 per win, 1 per tie, 0 per loss.
    pub fn score(&self) -> u32 {
        3 * self.wins + self.ties
    }

    /// Combine results of disjoint round ranges.
    pub fn merge(self, other: RoundsResult) -> RoundsResult {
        RoundsResult {
            wins: self.wins + other.wins,
            ties: self.ties + other.ties,
            losses: self.losses + other.losses,
        }
    }
}

/// How a single round ended, from `a`'s side.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RoundOutcome {
    Win,
    /// The step limit was reached with both alive, or both died (scored the
    /// same way: neither outplayed the other).
    Tie,
    Loss,
}

/// Plays one round to completion.
pub fn run_round(
    config: &MatchConfig,
    a: &ParsedWarrior,
    b: &ParsedWarrior,
    setup: RoundSetup,
) -> Result<RoundOutcome, BenchError> {
    let config = config
        .clone()
        .with_placement(Placement::Random { seed: setup.seed });
    let order = if setup.a_first { [a, b] } else { [b, a] };
    let (mut m, _) = MatchState::setup(&config, &order).map_err(|e| match e {
        SetupError::Config(c) => BenchError::Config(c),
        SetupError::Load { warrior, error } => BenchError::Warrior {
            side: if (warrior == 0) == setup.a_first {
                Side::A
            } else {
                Side::B
            },
            error,
        },
    })?;
    // Stop as soon as the result is decided: step() would otherwise keep
    // running the survivor to the step limit (#87).
    while m.step() {
        if !matches!(m.result(), MatchResult::Ongoing) {
            break;
        }
    }
    let a_seat = if setup.a_first { 0 } else { 1 };
    Ok(match m.result() {
        MatchResult::Victory { winner_id } if winner_id == a_seat => RoundOutcome::Win,
        MatchResult::Victory { .. } => RoundOutcome::Loss,
        MatchResult::Tie | MatchResult::AllDead => RoundOutcome::Tie,
        // step() only stops at the step limit (Tie) or with everyone dead.
        MatchResult::Ongoing => unreachable!("round loop exited while Ongoing"),
    })
}

/// Plays rounds `start..start + count` of the run with base `seed`.
pub fn run_rounds_range(
    config: &MatchConfig,
    a: &ParsedWarrior,
    b: &ParsedWarrior,
    seed: u64,
    start: u32,
    count: u32,
) -> Result<RoundsResult, BenchError> {
    let end = start.checked_add(count).ok_or(BenchError::TooManyRounds)?;
    let mut result = RoundsResult::default();
    for round in start..end {
        match run_round(config, a, b, round_setup(seed, round))? {
            RoundOutcome::Win => result.wins += 1,
            RoundOutcome::Tie => result.ties += 1,
            RoundOutcome::Loss => result.losses += 1,
        }
    }
    Ok(result)
}

/// Plays `rounds` rounds of `a` against `b` with base `seed`.
pub fn run_rounds(
    config: &MatchConfig,
    a: &ParsedWarrior,
    b: &ParsedWarrior,
    rounds: u32,
    seed: u64,
) -> Result<RoundsResult, BenchError> {
    run_rounds_range(config, a, b, seed, 0, rounds)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{Preset, SplitMix64};
    use crate::parser::parse_warrior;

    const IMP: &str = "MOV.I $0, $1";
    const DWARF: &str = "ADD.AB #4, $3\nMOV.I $2, @2\nJMP.B $-2, $0\nDAT.F #0, #0";

    fn w(src: &str) -> ParsedWarrior {
        parse_warrior(src).unwrap()
    }

    #[test]
    fn round_seeds_are_js_safe_deterministic_and_distinct() {
        let seeds: Vec<u64> = (0..50).map(|r| round_setup(7, r).seed).collect();
        assert!(seeds.iter().all(|&s| s <= MAX_JS_SAFE_SEED));
        assert_eq!(
            seeds,
            (0..50).map(|r| round_setup(7, r).seed).collect::<Vec<_>>()
        );
        let mut dedup = seeds.clone();
        dedup.sort();
        dedup.dedup();
        assert_eq!(dedup.len(), seeds.len());
        assert_ne!(round_setup(7, 0).seed, round_setup(8, 0).seed);
    }

    #[test]
    fn round_seed_stream_is_pinned() {
        // Saved benchmark links replay rounds by these; never change them.
        let first: Vec<u64> = (0..3).map(|r| round_setup(42, r).seed).collect();
        assert_eq!(
            first,
            [6529064058449557, 4471935826587907, 5180173260398418]
        );
    }

    #[test]
    fn closed_form_matches_the_splitmix_stream() {
        for seed in [0, 1, 42, 2026, u64::MAX] {
            let mut rng = SplitMix64::new(seed);
            for round in 0..1000 {
                assert_eq!(
                    round_setup(seed, round).seed,
                    rng.next_u64() & MAX_JS_SAFE_SEED,
                    "seed {seed} round {round}"
                );
            }
        }
    }

    #[test]
    fn a_huge_round_index_is_cheap_and_overflow_is_an_error() {
        // O(1): this would take billions of steps with a stepped stream.
        let _ = round_setup(1, u32::MAX);
        let imp = w(IMP);
        assert_eq!(
            run_rounds_range(&Preset::Tiny.config(), &imp, &imp, 1, u32::MAX - 1, 10),
            Err(BenchError::TooManyRounds)
        );
    }

    #[test]
    fn first_mover_alternates() {
        assert!(round_setup(1, 0).a_first);
        assert!(!round_setup(1, 1).a_first);
        assert!(round_setup(1, 2).a_first);
    }

    #[test]
    fn imp_against_itself_always_ties() {
        let imp = w(IMP);
        let cfg = Preset::Tiny.config();
        let r = run_rounds(&cfg, &imp, &imp, 10, 3).unwrap();
        assert_eq!(
            r,
            RoundsResult {
                wins: 0,
                ties: 10,
                losses: 0
            }
        );
        assert_eq!(r.score(), 10);
    }

    #[test]
    fn split_ranges_add_up_to_the_whole_run() {
        let (imp, dwarf) = (w(IMP), w(DWARF));
        let cfg = Preset::Tiny.config();
        let whole = run_rounds(&cfg, &dwarf, &imp, 12, 99).unwrap();
        let parts = [(0, 5), (5, 1), (6, 6)]
            .iter()
            .map(|&(s, c)| run_rounds_range(&cfg, &dwarf, &imp, 99, s, c).unwrap())
            .fold(RoundsResult::default(), RoundsResult::merge);
        assert_eq!(parts, whole);
        assert_eq!(whole.rounds(), 12);
    }

    #[test]
    fn outcomes_are_seen_from_a_s_side() {
        // The same physical battle (same seed, same warrior moving first),
        // described from either side, mirrors. Note a whole run with a and
        // b swapped is NOT a mirror: the first mover is relative to `a`.
        let (imp, dwarf) = (w(IMP), w(DWARF));
        let cfg = Preset::Standard.config();
        let mirror = |o| match o {
            RoundOutcome::Win => RoundOutcome::Loss,
            RoundOutcome::Loss => RoundOutcome::Win,
            RoundOutcome::Tie => RoundOutcome::Tie,
        };
        let mut decisive = 0;
        for round in 0..20 {
            let s = round_setup(2026, round);
            let flipped = RoundSetup {
                a_first: !s.a_first,
                ..s
            };
            let from_dwarf = run_round(&cfg, &dwarf, &imp, s).unwrap();
            let from_imp = run_round(&cfg, &imp, &dwarf, flipped).unwrap();
            assert_eq!(from_dwarf, mirror(from_imp), "round {round}");
            decisive += usize::from(from_dwarf != RoundOutcome::Tie);
        }
        assert!(decisive > 0, "the check must cover a decided round");
    }

    #[test]
    fn a_too_long_warrior_is_blamed_by_side_whichever_round_fails() {
        let long = w(&"DAT #0, #0\n".repeat(6));
        let imp = w(IMP);
        let cfg = Preset::Nano.config();
        // Even and odd starting rounds put `long` in different seats; the
        // error must name the same side either way.
        for start in [0, 1] {
            match run_rounds_range(&cfg, &long, &imp, 0, start, 1) {
                Err(BenchError::Warrior { side: Side::A, .. }) => {}
                other => panic!("start {start}: expected side A, got {other:?}"),
            }
            match run_rounds_range(&cfg, &imp, &long, 0, start, 1) {
                Err(BenchError::Warrior { side: Side::B, .. }) => {}
                other => panic!("start {start}: expected side B, got {other:?}"),
            }
        }
        let msg = run_rounds(&cfg, &imp, &long, 1, 0).unwrap_err().to_string();
        assert!(msg.starts_with("the opponent:"), "{msg}");
    }
}
