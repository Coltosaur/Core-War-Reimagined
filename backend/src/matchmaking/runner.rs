use crate::leaderboard::elo::{rating_change, tie_change};
use crate::matches::battle::{run_battle, BattleError, Outcome, Ruleset};
use crate::matches::store::{self, NewMatch, NewParticipant};
use sqlx::PgPool;
use std::fmt;
use uuid::Uuid;

/// One seat in a rated match, as matchmaking paired it.
#[derive(Debug, Clone)]
pub struct Seat {
    pub user_id: Uuid,
    pub warrior_id: Uuid,
    pub source: String,
}

/// A seat's rating movement.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RatingChange {
    pub before: i32,
    pub after: i32,
}

/// Everything the caller needs to render the result screen: canonical outcome
/// plus each seat's rating before and after the match (indexed by seat).
/// Returned by [`execute_and_persist_match`] once the transaction has
/// committed, so an `Ok` value implies the match row, its seats and every
/// rating update are durable.
#[derive(Debug, Clone)]
pub struct MatchOutcome {
    pub match_id: Uuid,
    pub outcome: Outcome,
    pub steps_taken: i32,
    pub ratings: Vec<RatingChange>,
    /// The ruleset the match was played under (with its seed).
    pub ruleset: Ruleset,
    /// Where each seat was loaded.
    pub positions: Vec<usize>,
}

#[derive(Debug)]
pub enum MatchExecuteError {
    Battle(BattleError),
    /// Rated matches are two-seat only until Elo is generalised.
    UnsupportedSeatCount(usize),
    /// Rated matches must use the rated preset with seeded placement.
    NotRatedRuleset(Ruleset),
    Db(sqlx::Error),
    Panic(String),
}

impl fmt::Display for MatchExecuteError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Battle(e) => write!(f, "{e}"),
            Self::UnsupportedSeatCount(n) => {
                write!(f, "rated matches need exactly 2 seats, got {n}")
            }
            Self::NotRatedRuleset(r) => write!(f, "{r:?} is not allowed for rated play"),
            Self::Db(e) => write!(f, "DB error: {e}"),
            Self::Panic(e) => write!(f, "Battle task panic: {e}"),
        }
    }
}

impl std::error::Error for MatchExecuteError {}

impl From<sqlx::Error> for MatchExecuteError {
    fn from(err: sqlx::Error) -> Self {
        Self::Db(err)
    }
}

/// Two-player Elo, by seat. `all_dead` (mutual destruction) is treated the
/// same as a tie: neither warrior outplayed the other, so the shift is
/// toward the lower-rated player rather than either being credited with a
/// win.
fn elo_after(outcome: Outcome, before: [i32; 2]) -> [i32; 2] {
    match outcome {
        Outcome::Win { seat } => {
            let loser = 1 - seat;
            let (w, l) = rating_change(before[seat], before[loser]);
            let mut after = [0; 2];
            after[seat] = w;
            after[loser] = l;
            after
        }
        Outcome::Tie | Outcome::AllDead => {
            let (a, b) = tie_change(before[0], before[1]);
            [a, b]
        }
    }
}

/// Runs a rated battle to completion and persists the outcome plus rating
/// changes under `ruleset` (rated matches use [`Ruleset::rated`]: standard
/// '94 with a fresh placement seed). The seed, the resolved positions and
/// each seat's exact source are persisted, so the match replays exactly.
///
/// The match row, its seats and every `users.rating` update happen inside a
/// single Postgres transaction: either all land or none do, so a caller that
/// sees `Ok(_)` knows the leaderboard and the match history agree.
///
/// `match_id` becomes the new row's primary key. The caller picks it so it
/// can announce the match (`match:found`) before the battle has run, using
/// the same id the row will have. Reusing an id fails the insert, and the
/// transaction rolls back with ratings untouched.
pub async fn execute_and_persist_match(
    db: &PgPool,
    match_id: Uuid,
    seats: &[Seat],
    ruleset: Ruleset,
) -> Result<MatchOutcome, MatchExecuteError> {
    if seats.len() != 2 {
        return Err(MatchExecuteError::UnsupportedSeatCount(seats.len()));
    }
    // Checked before the battle runs (the DB would refuse the row anyway,
    // but only after a full battle on a blocking thread).
    if !ruleset.is_rated_eligible() {
        return Err(MatchExecuteError::NotRatedRuleset(ruleset));
    }
    let sources: Vec<String> = seats.iter().map(|s| s.source.clone()).collect();
    let config = ruleset.config();
    let battle = tokio::task::spawn_blocking(move || {
        let refs: Vec<&str> = sources.iter().map(String::as_str).collect();
        run_battle(&refs, &config)
    })
    .await
    .map_err(|e| MatchExecuteError::Panic(e.to_string()))?
    .map_err(MatchExecuteError::Battle)?;

    let mut tx = db.begin().await?;

    // FOR UPDATE: two matches finishing at once for the same user must not
    // both compute from the same starting rating. One query in id order
    // takes the row locks in a consistent order, so it can't deadlock.
    let user_ids: Vec<Uuid> = seats.iter().map(|s| s.user_id).collect();
    let locked: Vec<(Uuid, i32)> =
        sqlx::query_as("SELECT id, rating FROM users WHERE id = ANY($1) ORDER BY id FOR UPDATE")
            .bind(&user_ids)
            .fetch_all(&mut *tx)
            .await?;
    let mut before = [0i32; 2];
    for (seat, s) in seats.iter().enumerate() {
        before[seat] = locked
            .iter()
            .find(|(id, _)| *id == s.user_id)
            .map(|&(_, rating)| rating)
            .ok_or(sqlx::Error::RowNotFound)?;
    }
    let after = elo_after(battle.outcome, before);

    let participants: Vec<NewParticipant> = seats
        .iter()
        .enumerate()
        .map(|(seat, s)| NewParticipant {
            seat,
            user_id: s.user_id,
            warrior_id: s.warrior_id,
            start_position: battle.positions[seat],
            warrior_source: s.source.clone(),
            rating_before: Some(before[seat]),
            rating_after: Some(after[seat]),
        })
        .collect();

    let match_id = store::insert_match(
        &mut tx,
        &NewMatch {
            id: Some(match_id),
            ruleset,
            outcome: battle.outcome,
            steps_taken: battle.steps_taken,
            rated: true,
            participants: &participants,
        },
    )
    .await?;

    for (seat, s) in seats.iter().enumerate() {
        sqlx::query("UPDATE users SET rating = $1 WHERE id = $2")
            .bind(after[seat])
            .bind(s.user_id)
            .execute(&mut *tx)
            .await?;
    }

    tx.commit().await?;

    Ok(MatchOutcome {
        match_id,
        outcome: battle.outcome,
        steps_taken: battle.steps_taken,
        ratings: before
            .iter()
            .zip(after)
            .map(|(&before, after)| RatingChange { before, after })
            .collect(),
        ruleset,
        positions: battle.positions,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn elo_win_credits_the_winning_seat_whichever_it_is() {
        let [a0, a1] = elo_after(Outcome::Win { seat: 0 }, [1200, 1200]);
        assert!(a0 > 1200 && a1 < 1200);
        let [b0, b1] = elo_after(Outcome::Win { seat: 1 }, [1200, 1200]);
        assert!(b1 > 1200 && b0 < 1200);
        assert_eq!(a0, b1);
    }

    #[test]
    fn elo_all_dead_is_a_tie() {
        assert_eq!(
            elo_after(Outcome::AllDead, [1600, 1200]),
            elo_after(Outcome::Tie, [1600, 1200])
        );
    }
}
