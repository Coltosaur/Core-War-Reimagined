//! Seat-aware persistence for matches (#121): a `matches` row plus one
//! `match_participants` row per seat, always written together.

use crate::matches::battle::{Outcome, Ruleset, REPLAY_STEPS_PER_SEC};
use crate::models::match_record::{MatchRecord, MatchRow, ParticipantRecord};
use sqlx::{PgConnection, PgPool};
use std::collections::HashMap;
use uuid::Uuid;

/// A seat to persist. `rating_before`/`rating_after` must both be set for a
/// rated match and both `None` for an unrated one (the schema enforces it).
#[derive(Debug, Clone)]
pub struct NewParticipant {
    pub seat: usize,
    pub user_id: Uuid,
    pub warrior_id: Uuid,
    /// Where the warrior was loaded.
    pub start_position: usize,
    /// The exact source that ran (replay snapshot, #176).
    pub warrior_source: String,
    pub rating_before: Option<i32>,
    pub rating_after: Option<i32>,
}

#[derive(Debug, Clone)]
pub struct NewMatch<'a> {
    /// Caller-chosen primary key (matchmaking announces it before the
    /// battle runs, #143), or `None` to let Postgres generate one.
    pub id: Option<Uuid>,
    pub ruleset: Ruleset,
    pub outcome: Outcome,
    pub steps_taken: i32,
    pub rated: bool,
    pub participants: &'a [NewParticipant],
}

/// Insert the match and all its seats. Run it inside a transaction so a
/// failed seat insert (e.g. the same user twice in a rated match) takes the
/// match row with it.
pub async fn insert_match(conn: &mut PgConnection, m: &NewMatch<'_>) -> Result<Uuid, sqlx::Error> {
    let config = m.ruleset.config();
    let id: Uuid = sqlx::query_scalar(
        "INSERT INTO matches \
           (id, core_size, max_steps, ruleset, placement_seed, \
            outcome, winner_seat, steps_taken, rated) \
         VALUES (COALESCE($1, gen_random_uuid()), $2, $3, $4, $5, $6, $7, $8, $9) \
         RETURNING id",
    )
    .bind(m.id)
    .bind(config.core_size as i32)
    .bind(config.max_steps as i32)
    .bind(m.ruleset.preset.id())
    .bind(m.ruleset.seed.map(|s| s as i64))
    .bind(m.outcome.as_str())
    .bind(m.outcome.winner_seat().map(|s| s as i16))
    .bind(m.steps_taken)
    .bind(m.rated)
    .fetch_one(&mut *conn)
    .await?;

    for p in m.participants {
        sqlx::query(
            "INSERT INTO match_participants \
               (match_id, seat, user_id, warrior_id, rated, rating_before, rating_after, \
                start_position, warrior_source) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
        )
        .bind(id)
        .bind(p.seat as i16)
        .bind(p.user_id)
        .bind(p.warrior_id)
        .bind(m.rated)
        .bind(p.rating_before)
        .bind(p.rating_after)
        .bind(p.start_position as i32)
        .bind(&p.warrior_source)
        .execute(&mut *conn)
        .await?;
    }
    Ok(id)
}

/// Attach each row's seats (in seat order) to build API records.
async fn with_participants(
    db: &PgPool,
    rows: Vec<MatchRow>,
) -> Result<Vec<MatchRecord>, sqlx::Error> {
    let ids: Vec<Uuid> = rows.iter().map(|r| r.id).collect();
    let participants = sqlx::query_as::<_, ParticipantRecord>(
        "SELECT p.match_id, p.seat, p.user_id, u.username, p.warrior_id, \
                p.rating_before, p.rating_after, p.start_position, p.warrior_source \
         FROM match_participants p JOIN users u ON u.id = p.user_id \
         WHERE p.match_id = ANY($1) \
         ORDER BY p.match_id, p.seat",
    )
    .bind(&ids)
    .fetch_all(db)
    .await?;

    let mut by_match: HashMap<Uuid, Vec<ParticipantRecord>> = HashMap::new();
    for p in participants {
        by_match.entry(p.match_id).or_default().push(p);
    }
    Ok(rows
        .into_iter()
        .map(|row| {
            let seats = by_match.remove(&row.id).unwrap_or_default();
            MatchRecord::new(row, seats)
        })
        .collect())
}

/// A match the user sat in, or `None` (also when it exists but they didn't
/// play in it, so this isn't an existence oracle).
pub async fn fetch_for_participant(
    db: &PgPool,
    match_id: Uuid,
    user_id: Uuid,
) -> Result<Option<MatchRecord>, sqlx::Error> {
    let row = sqlx::query_as::<_, MatchRow>(
        "SELECT m.id, m.core_size, m.max_steps, m.ruleset, m.placement_seed, m.outcome, \
                m.winner_seat, m.steps_taken, m.rated, m.created_at \
         FROM matches m \
         WHERE m.id = $1 AND EXISTS ( \
           SELECT 1 FROM match_participants p WHERE p.match_id = m.id AND p.user_id = $2)",
    )
    .bind(match_id)
    .bind(user_id)
    .fetch_optional(db)
    .await?;
    match row {
        Some(row) => Ok(with_participants(db, vec![row]).await?.pop()),
        None => Ok(None),
    }
}

/// A match the user may watch (#51): one they sat in, or any rated
/// (matchmaking) match, whose sources both players already saw. Unrated
/// sandbox matches stay private to their participants. `None` otherwise,
/// so this isn't an existence oracle for private matches.
pub async fn fetch_for_viewer(
    db: &PgPool,
    match_id: Uuid,
    user_id: Uuid,
) -> Result<Option<MatchRecord>, sqlx::Error> {
    let row = sqlx::query_as::<_, MatchRow>(
        "SELECT m.id, m.core_size, m.max_steps, m.ruleset, m.placement_seed, m.outcome, \
                m.winner_seat, m.steps_taken, m.rated, m.created_at \
         FROM matches m \
         WHERE m.id = $1 AND (m.rated OR EXISTS ( \
           SELECT 1 FROM match_participants p WHERE p.match_id = m.id AND p.user_id = $2))",
    )
    .bind(match_id)
    .bind(user_id)
    .fetch_optional(db)
    .await?;
    match row {
        Some(row) => Ok(with_participants(db, vec![row]).await?.pop()),
        None => Ok(None),
    }
}

/// One page of the user's matches, newest first, plus the total count.
pub async fn list_for_participant(
    db: &PgPool,
    user_id: Uuid,
    limit: i64,
    offset: i64,
) -> Result<(Vec<MatchRecord>, i64), sqlx::Error> {
    let total = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(DISTINCT match_id) FROM match_participants WHERE user_id = $1",
    )
    .bind(user_id)
    .fetch_one(db)
    .await?;

    let rows = sqlx::query_as::<_, MatchRow>(
        "SELECT m.id, m.core_size, m.max_steps, m.ruleset, m.placement_seed, m.outcome, \
                m.winner_seat, m.steps_taken, m.rated, m.created_at \
         FROM matches m \
         WHERE m.id IN (SELECT match_id FROM match_participants WHERE user_id = $1) \
         ORDER BY m.created_at DESC, m.id \
         LIMIT $2 OFFSET $3",
    )
    .bind(user_id)
    .bind(limit)
    .bind(offset)
    .fetch_all(db)
    .await?;

    Ok((with_participants(db, rows).await?, total))
}

/// One seat of a replay: everything a client needs to load it.
#[derive(Debug, Clone, serde::Serialize)]
pub struct ReplayPlayer {
    pub seat: i16,
    pub username: String,
    pub warrior_source: String,
    pub start: i32,
}

/// A finished match's replay, in the same shape as the `match:start`
/// socket payload (minus the live clock: a historical replay starts from
/// step 0 whenever the viewer opens it).
#[derive(Debug, Clone, serde::Serialize)]
pub struct Replay {
    pub match_id: Uuid,
    pub players: Vec<ReplayPlayer>,
    pub ruleset: String,
    pub placement_seed: Option<i64>,
    pub core_size: i32,
    pub max_steps: i32,
    pub steps_taken: i32,
    pub outcome: String,
    pub winner_seat: Option<i16>,
    pub steps_per_sec: u32,
    /// Set while the match's live playback is still running (#51): the
    /// server clock to follow, so a spectator sees the same moment the
    /// players do. Absent for a finished match.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub live_playback_start_time_ms: Option<i64>,
}

/// Why a replay can't be served.
#[derive(Debug)]
pub enum ReplayError {
    /// No such match, or the caller may not watch it.
    NotFound,
    /// The match predates replay snapshots (#176), so its exact source
    /// was never recorded.
    NotRecorded,
    Db(sqlx::Error),
}

impl From<sqlx::Error> for ReplayError {
    fn from(e: sqlx::Error) -> Self {
        Self::Db(e)
    }
}

/// The replay of a match the user may watch (see `fetch_for_viewer`).
pub async fn fetch_replay(
    db: &PgPool,
    match_id: Uuid,
    user_id: Uuid,
) -> Result<Replay, ReplayError> {
    let record = fetch_for_viewer(db, match_id, user_id)
        .await?
        .ok_or(ReplayError::NotFound)?;

    let players = record
        .participants
        .iter()
        .map(|p| {
            p.warrior_source
                .clone()
                .map(|warrior_source| ReplayPlayer {
                    seat: p.seat,
                    username: p.username.clone(),
                    warrior_source,
                    start: p.start_position,
                })
                .ok_or(ReplayError::NotRecorded)
        })
        .collect::<Result<Vec<_>, _>>()?;

    Ok(Replay {
        match_id: record.id,
        players,
        ruleset: record.ruleset,
        placement_seed: record.placement_seed,
        core_size: record.core_size,
        max_steps: record.max_steps,
        steps_taken: record.steps_taken,
        outcome: record.outcome,
        winner_seat: record.winner_seat,
        steps_per_sec: REPLAY_STEPS_PER_SEC,
        live_playback_start_time_ms: None,
    })
}
