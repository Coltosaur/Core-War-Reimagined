//! The one place the backend runs a battle. Both matchmaking (rated) and
//! `POST /api/matches` (unrated) call [`run_battle`], so the rules and the
//! result mapping can't drift between them.

use core_war_engine::{parse_warrior, MatchResult, MatchState, WarriorLoadError};
use std::fmt;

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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BattleOutcome {
    pub outcome: Outcome,
    pub steps_taken: i32,
}

#[derive(Debug)]
pub enum BattleError {
    /// The warrior in `seat` failed to parse.
    Parse { seat: usize, message: String },
    /// A warrior failed to load into core.
    Load(WarriorLoadError),
    /// `sources` and `positions` had different lengths.
    SeatMismatch,
}

impl fmt::Display for BattleError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            // Players see 1-based numbers.
            Self::Parse { seat, message } => {
                write!(f, "Warrior {} parse error: {message}", seat + 1)
            }
            Self::Load(e) => write!(f, "Warrior load error: {e}"),
            Self::SeatMismatch => write!(f, "each warrior needs exactly one start position"),
        }
    }
}

impl std::error::Error for BattleError {}

/// The fixed two-seat layout every match used before rulesets: seat 0 at 0,
/// seat 1 at `core_size / 2`.
pub fn legacy_positions(core_size: usize) -> Vec<usize> {
    vec![0, core_size / 2]
}

/// Run a battle to completion. Warrior `i` (seat `i`) loads at
/// `positions[i]` with engine id `i`, so the engine's winner id *is* the
/// winning seat.
pub fn run_battle(
    sources: &[&str],
    positions: &[usize],
    core_size: usize,
    max_steps: u64,
) -> Result<BattleOutcome, BattleError> {
    if sources.len() != positions.len() {
        return Err(BattleError::SeatMismatch);
    }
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

    let mut m = MatchState::new(core_size, max_steps);
    for (seat, (warrior, &position)) in parsed.iter().zip(positions).enumerate() {
        m.load_warrior(seat, warrior, position)
            .map_err(BattleError::Load)?;
    }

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
        run_battle(&[a, b], &legacy_positions(8000), 8000, 80_000)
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
    fn mismatched_positions_are_rejected() {
        assert!(matches!(
            run_battle(&[IMP, IMP], &[0], 8000, 10),
            Err(BattleError::SeatMismatch)
        ));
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
