use chrono::{DateTime, Utc};
use serde::Serialize;
use uuid::Uuid;

/// One `matches` row, without its players.
#[derive(Debug, sqlx::FromRow)]
pub struct MatchRow {
    pub id: Uuid,
    pub core_size: i32,
    pub max_steps: i32,
    pub ruleset: String,
    pub placement_seed: Option<i64>,
    pub outcome: String,
    pub winner_seat: Option<i16>,
    pub steps_taken: i32,
    pub rated: bool,
    pub created_at: DateTime<Utc>,
}

/// One seat in a match (#121): who sat there, with which warrior, and how
/// their rating moved.
#[derive(Debug, Clone, sqlx::FromRow, Serialize)]
pub struct ParticipantRecord {
    #[serde(skip)]
    pub match_id: Uuid,
    pub seat: i16,
    pub user_id: Uuid,
    pub username: String,
    /// `None` once the warrior has been deleted; the match itself stays.
    pub warrior_id: Option<Uuid>,
    /// Elo before/after; `None` for unrated matches and for matches played
    /// before ratings were recorded per match.
    pub rating_before: Option<i32>,
    pub rating_after: Option<i32>,
    /// Where this seat's warrior was loaded.
    pub start_position: i32,
    /// The source snapshot (#176). Never serialized here: it is served only
    /// by the replay endpoint.
    #[serde(skip)]
    pub warrior_source: Option<String>,
}

/// A match as the API returns it: the row plus its seats, in seat order.
#[derive(Debug, Serialize)]
pub struct MatchRecord {
    pub id: Uuid,
    pub core_size: i32,
    pub max_steps: i32,
    /// Engine ruleset preset id (`"standard"`, …).
    pub ruleset: String,
    /// Seed for random placement; `null` = fixed placement.
    pub placement_seed: Option<i64>,
    /// `"win"`, `"tie"` or `"all_dead"`.
    pub outcome: String,
    /// The winning seat when `outcome` is `"win"`, otherwise `null`.
    pub winner_seat: Option<i16>,
    pub steps_taken: i32,
    /// True when the match moved Elo and counts toward profile W/L/T.
    pub rated: bool,
    pub created_at: DateTime<Utc>,
    pub participants: Vec<ParticipantRecord>,
}

impl MatchRecord {
    pub fn new(row: MatchRow, participants: Vec<ParticipantRecord>) -> Self {
        Self {
            id: row.id,
            core_size: row.core_size,
            max_steps: row.max_steps,
            ruleset: row.ruleset,
            placement_seed: row.placement_seed,
            outcome: row.outcome,
            winner_seat: row.winner_seat,
            steps_taken: row.steps_taken,
            rated: row.rated,
            created_at: row.created_at,
            participants,
        }
    }
}
