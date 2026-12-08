//! Seat-aware persistence for matches (#121): a `matches` row plus one
//! `match_participants` row per seat, always written together.

use crate::matches::battle::Outcome;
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
    pub rating_before: Option<i32>,
    pub rating_after: Option<i32>,
}

#[derive(Debug, Clone)]
pub struct NewMatch<'a> {
    /// Caller-chosen primary key (matchmaking announces it before the
    /// battle runs, #143), or `None` to let Postgres generate one.
    pub id: Option<Uuid>,
    pub core_size: usize,
    pub max_steps: u64,
    pub outcome: Outcome,
    pub steps_taken: i32,
    pub rated: bool,
    pub participants: &'a [NewParticipant],
}

/// Insert the match and all its seats. Run it inside a transaction so a
/// failed seat insert (e.g. the same user twice in a rated match) takes the
/// match row with it.
pub async fn insert_match(conn: &mut PgConnection, m: &NewMatch<'_>) -> Result<Uuid, sqlx::Error> {
    let id: Uuid = sqlx::query_scalar(
        "INSERT INTO matches \
           (id, core_size, max_steps, outcome, winner_seat, steps_taken, rated) \
         VALUES (COALESCE($1, gen_random_uuid()), $2, $3, $4, $5, $6, $7) \
         RETURNING id",
    )
    .bind(m.id)
    .bind(m.core_size as i32)
    .bind(m.max_steps as i32)
    .bind(m.outcome.as_str())
    .bind(m.outcome.winner_seat().map(|s| s as i16))
    .bind(m.steps_taken)
    .bind(m.rated)
    .fetch_one(&mut *conn)
    .await?;

    for p in m.participants {
        sqlx::query(
            "INSERT INTO match_participants \
               (match_id, seat, user_id, warrior_id, rated, rating_before, rating_after) \
             VALUES ($1, $2, $3, $4, $5, $6, $7)",
        )
        .bind(id)
        .bind(p.seat as i16)
        .bind(p.user_id)
        .bind(p.warrior_id)
        .bind(m.rated)
        .bind(p.rating_before)
        .bind(p.rating_after)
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
                p.rating_before, p.rating_after \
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
        "SELECT m.id, m.core_size, m.max_steps, m.outcome, m.winner_seat, \
                m.steps_taken, m.rated, m.created_at \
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
        "SELECT m.id, m.core_size, m.max_steps, m.outcome, m.winner_seat, \
                m.steps_taken, m.rated, m.created_at \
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
