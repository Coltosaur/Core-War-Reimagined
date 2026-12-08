//! The one place the backend runs a battle. Both matchmaking (rated) and
//! `POST /api/matches` (unrated) call [`run_battle`], so the rules and the
//! result mapping can't drift between them.

use core_war_engine::{
    parse_warrior, ConfigError, MatchConfig, MatchResult, MatchState, Placement, Preset,
    SetupError, WarriorLoadError,
};
use rand::RngCore;
use std::fmt;

/// Playback rate clients replay a match at. The server runs the battle once,
/// the outcome is deterministic, and clients render locally paced. Tuning
/// knob for the viewer: higher is snappier, lower draws out the action.
pub const REPLAY_STEPS_PER_SEC: u32 = 2000;

/// Largest seed a JS `number` holds exactly (2^53 - 1). The browser replays
/// from the seed, so the server never issues a bigger one; the database
/// enforces the same bound.
pub const MAX_JS_SAFE_SEED: u64 = (1 << 53) - 1;

/// The ruleset every rated match is played under (#198).
pub const RATED_PRESET: Preset = Preset::Standard;

/// A fresh placement seed from the OS RNG, within [`MAX_JS_SAFE_SEED`].
pub fn new_seed() -> u64 {
    rand::rngs::OsRng.next_u64() & MAX_JS_SAFE_SEED
}

/// The rules a match is played under: an engine preset plus, for seeded
/// random placement, the seed (`None` = the legacy fixed placement).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Ruleset {
    pub preset: Preset,
    pub seed: Option<u64>,
}

impl Ruleset {
    /// What every rated match uses (#198): standard '94, seeded random
    /// placement with a fresh seed, so a rematch can't be tuned to one
    /// fixed offset.
    pub fn rated() -> Self {
        Self {
            preset: RATED_PRESET,
            seed: Some(new_seed()),
        }
    }

    /// Whether a rated match may be played under this ruleset (the DB
    /// enforces the same rule).
    pub fn is_rated_eligible(&self) -> bool {
        self.preset == RATED_PRESET && self.seed.is_some()
    }

    /// The engine config this ruleset resolves to.
    pub fn config(&self) -> MatchConfig {
        let placement = match self.seed {
            Some(seed) => Placement::Random { seed },
            None => Placement::Fixed,
        };
        self.preset.config().with_placement(placement)
    }
}

/// How a finished battle ended, in seat terms. Colour never appears here:
/// seat → colour is a frontend presentation decision.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    Win {
        seat: usize,
    },
    /// Step limit reached with more than one warrior alive.
    Tie,
    /// Every warrior died (on the same step).
    AllDead,
}

impl Outcome {
    /// The `matches.outcome` column value.
    pub fn as_str(self) -> &'static str {
        match self {
            Outcome::Win { .. } => "win",
            Outcome::Tie => "tie",
            Outcome::AllDead => "all_dead",
        }
    }

    /// The `matches.winner_seat` column value.
    pub fn winner_seat(self) -> Option<usize> {
        match self {
            Outcome::Win { seat } => Some(seat),
            Outcome::Tie | Outcome::AllDead => None,
        }
    }

    /// Rebuild from the two persisted columns.
    pub fn from_db(outcome: &str, winner_seat: Option<i16>) -> Option<Outcome> {
        match (outcome, winner_seat) {
            ("win", Some(seat)) if seat >= 0 => Some(Outcome::Win {
                seat: seat as usize,
            }),
            ("tie", None) => Some(Outcome::Tie),
            ("all_dead", None) => Some(Outcome::AllDead),
            _ => None,
        }
    }

    /// The pre-#121 two-player result string (`red_win` / `blue_win` /
    /// `tie` / `all_dead`). Only for the legacy socket fields that keep old
    /// frontends working during the transition release; remove with them.
    pub fn legacy_result(self) -> &'static str {
        match self {
            Outcome::Win { seat: 0 } => "red_win",
            Outcome::Win { .. } => "blue_win",
            Outcome::Tie => "tie",
            Outcome::AllDead => "all_dead",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BattleOutcome {
    pub outcome: Outcome,
    pub steps_taken: i32,
    /// Where each seat was loaded (seat `i` at `positions[i]`).
    pub positions: Vec<usize>,
}

#[derive(Debug)]
pub enum BattleError {
    /// The warrior in `seat` failed to parse.
    Parse { seat: usize, message: String },
    /// The warrior in `seat` broke the ruleset (e.g. longer than its
    /// maximum length). The player can fix this.
    Rejected {
        seat: usize,
        error: WarriorLoadError,
    },
    /// The ruleset or placement itself is invalid. A server bug, not the
    /// player's fault.
    Config(ConfigError),
}

impl BattleError {
    /// True when the player's warrior is at fault (a 4xx, not a 5xx).
    /// Id errors come from the server's own seat → id assignment, so they
    /// are bugs, not the player's doing.
    pub fn is_player_error(&self) -> bool {
        matches!(
            self,
            Self::Parse { .. }
                | Self::Rejected {
                    error: WarriorLoadError::TooLong { .. },
                    ..
                }
        )
    }
}

impl fmt::Display for BattleError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            // Players see 1-based numbers.
            Self::Parse { seat, message } => {
                write!(f, "Warrior {} parse error: {message}", seat + 1)
            }
            Self::Rejected { seat, error } => write!(f, "Warrior {}: {error}", seat + 1),
            Self::Config(e) => write!(f, "Invalid ruleset: {e}"),
        }
    }
}

impl From<SetupError> for BattleError {
    fn from(e: SetupError) -> Self {
        match e {
            SetupError::Config(c) => Self::Config(c),
            SetupError::Load { warrior, error } => Self::Rejected {
                seat: warrior,
                error,
            },
        }
    }
}

impl std::error::Error for BattleError {}

/// Run a battle to completion under `config`. Warrior `i` (seat `i`) gets
/// engine id `i`, so the engine's winner id *is* the winning seat, and is
/// placed by the config's placement mode.
pub fn run_battle(sources: &[&str], config: &MatchConfig) -> Result<BattleOutcome, BattleError> {
    let parsed = sources
        .iter()
        .enumerate()
        .map(|(seat, src)| {
            parse_warrior(src).map_err(|e| BattleError::Parse {
                seat,
                message: e.to_string(),
            })
        })
        .collect::<Result<Vec<_>, _>>()?;
    let refs: Vec<_> = parsed.iter().collect();
    let (mut m, positions) = MatchState::setup(config, &refs)?;

    // Issue #87: the engine's `step()` keeps executing the surviving warrior
    // after a Victory is decided, so left uncapped this loop always runs to
    // max_steps and pins `steps_taken` at the limit. Stop as soon as the
    // result is no longer Ongoing; a genuine tie still runs to the step
    // limit because Imp-vs-Imp stays Ongoing until then.
    while m.step() {
        if !matches!(m.result(), MatchResult::Ongoing) {
            break;
        }
    }

    let outcome = match m.result() {
        MatchResult::Victory { winner_id } => Outcome::Win { seat: winner_id },
        MatchResult::Tie => Outcome::Tie,
        MatchResult::AllDead => Outcome::AllDead,
        MatchResult::Ongoing => unreachable!("engine step returned false while Ongoing"),
    };

    Ok(BattleOutcome {
        outcome,
        steps_taken: m.steps() as i32,
        positions,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    // Kept inline (rather than include_str! from engine/) so these unit
    // tests stay self-contained inside this crate.
    const DWARF: &str = ";name Dwarf\n  ORG start\nstart ADD.AB #4, bomb\n  MOV.I bomb, @bomb\n  JMP start\nbomb DAT.F #0, #0";
    // Mice-Lite replicates for a few iterations, then falls through to its
    // own DAT landing pad and dies: a reliably decisive match against Dwarf
    // (Dwarf-vs-Imp is deceptively a tie at 8000/80k).
    const MICE_LITE: &str = ";name Mice-Lite\n        ORG    loop\ncounter DAT.F  #0, #3\ndest    DAT.F  #0, #8\nimp     MOV.I  $0, $1\nloop    MOV.I  imp, <dest\n        DJN.B  loop, counter\nlanding DAT.F  #0, #0\n        END";
    const IMP: &str = "MOV.I $0, $1";

    fn two(a: &str, b: &str) -> Result<BattleOutcome, BattleError> {
        run_battle(&[a, b], &Preset::Standard.config())
    }

    #[test]
    fn decisive_match_stops_short_of_max_steps() {
        let r = two(DWARF, MICE_LITE).unwrap();
        assert_eq!(r.outcome, Outcome::Win { seat: 0 });
        assert!(r.steps_taken < 50, "got {} steps", r.steps_taken);
    }

    #[test]
    fn winner_seat_follows_the_warrior_not_the_slot() {
        let r = two(MICE_LITE, DWARF).unwrap();
        assert_eq!(r.outcome, Outcome::Win { seat: 1 });
    }

    #[test]
    fn imp_vs_imp_ties_at_max_steps() {
        let r = two(IMP, IMP).unwrap();
        assert_eq!(r.outcome, Outcome::Tie);
        assert_eq!(r.steps_taken, 80_000);
    }

    #[test]
    fn parse_errors_name_the_one_based_warrior() {
        let err = two(IMP, "INVALID NONSENSE").unwrap_err();
        assert!(matches!(err, BattleError::Parse { seat: 1, .. }));
        assert!(err.to_string().starts_with("Warrior 2 parse error"));
    }

    #[test]
    fn fixed_ruleset_uses_legacy_positions() {
        let r = two(IMP, IMP).unwrap();
        assert_eq!(r.positions, vec![0, 4000]);
    }

    #[test]
    fn seeded_ruleset_is_reproducible_from_the_seed() {
        let ruleset = Ruleset {
            preset: Preset::Standard,
            seed: Some(42),
        };
        let a = run_battle(&[DWARF, MICE_LITE], &ruleset.config()).unwrap();
        let b = run_battle(&[DWARF, MICE_LITE], &ruleset.config()).unwrap();
        assert_eq!(a, b);
        // Pinned in the engine too: standard + seed 42 puts seat 1 at 6980.
        assert_eq!(a.positions, vec![0, 6980]);
    }

    #[test]
    fn rated_rulesets_draw_fresh_js_safe_seeds() {
        let seeds: std::collections::HashSet<u64> =
            (0..20).map(|_| Ruleset::rated().seed.unwrap()).collect();
        assert!(seeds.len() > 15, "seeds should vary: {seeds:?}");
        assert!(seeds.iter().all(|&s| s <= MAX_JS_SAFE_SEED));
        assert_eq!(Ruleset::rated().preset, Preset::Standard);
    }

    #[test]
    fn id_errors_are_server_errors() {
        let e = BattleError::Rejected {
            seat: 1,
            error: WarriorLoadError::DuplicateId { id: 0 },
        };
        assert!(!e.is_player_error());
    }

    #[test]
    fn only_seeded_standard_is_rated_eligible() {
        assert!(Ruleset::rated().is_rated_eligible());
        let unseeded = Ruleset {
            preset: Preset::Standard,
            seed: None,
        };
        let tiny = Ruleset {
            preset: Preset::Tiny,
            seed: Some(1),
        };
        assert!(!unseeded.is_rated_eligible());
        assert!(!tiny.is_rated_eligible());
    }

    #[test]
    fn too_long_warrior_is_a_player_error() {
        let long = "DAT #0, #0\n".repeat(101);
        let err = two(IMP, &long).unwrap_err();
        assert!(err.is_player_error());
        assert!(matches!(err, BattleError::Rejected { seat: 1, .. }));
        assert_eq!(
            err.to_string(),
            "Warrior 2: warrior has 101 instructions; this ruleset allows at most 100"
        );
    }

    #[test]
    fn outcome_round_trips_through_db_columns() {
        for o in [
            Outcome::Win { seat: 0 },
            Outcome::Win { seat: 3 },
            Outcome::Tie,
            Outcome::AllDead,
        ] {
            let seat = o.winner_seat().map(|s| s as i16);
            assert_eq!(Outcome::from_db(o.as_str(), seat), Some(o));
        }
        assert_eq!(Outcome::from_db("win", None), None);
        assert_eq!(Outcome::from_db("tie", Some(0)), None);
        assert_eq!(Outcome::from_db("red_win", None), None);
    }

    #[test]
    fn legacy_result_strings() {
        assert_eq!(Outcome::Win { seat: 0 }.legacy_result(), "red_win");
        assert_eq!(Outcome::Win { seat: 1 }.legacy_result(), "blue_win");
        assert_eq!(Outcome::Tie.legacy_result(), "tie");
        assert_eq!(Outcome::AllDead.legacy_result(), "all_dead");
    }
}
