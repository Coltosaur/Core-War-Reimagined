use crate::errors::AppError;
use crate::pagination::PageQuery;
use crate::AppState;
use axum::extract::{Query, State};
use axum::Json;
use chrono::{DateTime, Utc};
use serde::Serialize;
use uuid::Uuid;

#[derive(Debug, sqlx::FromRow, Serialize)]
pub struct LeaderboardEntry {
    pub rank: i64,
    pub user_id: Uuid,
    pub username: String,
    pub rating: i32,
    pub created_at: DateTime<Utc>,
}

#[derive(Serialize)]
pub struct LeaderboardResponse {
    pub entries: Vec<LeaderboardEntry>,
    pub total: i64,
    pub page: i64,
    pub per_page: i64,
}

pub async fn leaderboard(
    State(state): State<AppState>,
    Query(query): Query<PageQuery>,
) -> Result<Json<LeaderboardResponse>, AppError> {
    let p = query.resolve();
    let (page, per_page, offset) = (p.page, p.per_page, p.offset());

    let total = sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM users")
        .fetch_one(&state.db)
        .await?;

    let entries = sqlx::query_as::<_, LeaderboardEntry>(
        "SELECT \
           ROW_NUMBER() OVER (ORDER BY rating DESC, created_at ASC) AS rank, \
           id AS user_id, username, rating, created_at \
         FROM users \
         ORDER BY rating DESC, created_at ASC \
         LIMIT $1 OFFSET $2",
    )
    .bind(per_page)
    .bind(offset)
    .fetch_all(&state.db)
    .await?;

    Ok(Json(LeaderboardResponse {
        entries,
        total,
        page,
        per_page,
    }))
}
