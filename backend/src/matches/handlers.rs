use crate::auth::middleware::AuthUser;
use crate::errors::AppError;
use crate::matches::battle::{legacy_positions, run_battle, BattleError};
use crate::matches::store::{self, NewMatch, NewParticipant};
use crate::models::match_record::MatchRecord;
use crate::models::warrior::Warrior;
use crate::AppState;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

const CORE_SIZE: usize = 8000;
const MAX_STEPS: u64 = 80_000;
/// Seats an ad-hoc match may have. Two until melee battles exist; the
/// request shape (`warrior_ids`) already allows more.
const MAX_SEATS: usize = 2;

#[derive(Deserialize)]
pub struct SubmitMatchRequest {
    /// One warrior per seat, in seat order.
    pub warrior_ids: Vec<Uuid>,
}

#[derive(Deserialize)]
pub struct ListQuery {
    pub page: Option<i64>,
    pub per_page: Option<i64>,
}

#[derive(Serialize)]
pub struct MatchListResponse {
    pub matches: Vec<MatchRecord>,
    pub total: i64,
    pub page: i64,
    pub per_page: i64,
}

const MAX_PAGE_SIZE: i64 = 100;
const DEFAULT_PAGE_SIZE: i64 = 50;

pub async fn submit(
    State(state): State<AppState>,
    user: AuthUser,
    Json(body): Json<SubmitMatchRequest>,
) -> Result<impl IntoResponse, AppError> {
    if body.warrior_ids.len() != MAX_SEATS {
        return Err(AppError::BadRequest(format!(
            "warrior_ids must list exactly {MAX_SEATS} warriors"
        )));
    }

    let mut warriors = Vec::with_capacity(body.warrior_ids.len());
    for (seat, id) in body.warrior_ids.iter().enumerate() {
        let warrior = sqlx::query_as::<_, Warrior>(
            "SELECT id, user_id, name, source, created_at, updated_at \
             FROM warriors WHERE id = $1",
        )
        .bind(id)
        .fetch_optional(&state.db)
        .await?
        .ok_or_else(|| AppError::NotFound(format!("Warrior {} not found", seat + 1)))?;
        warriors.push(warrior);
    }

    if !warriors.iter().any(|w| w.user_id == user.user_id) {
        return Err(AppError::Forbidden(
            "You must own at least one of the warriors".into(),
        ));
    }

    let battle = {
        let sources: Vec<String> = warriors.iter().map(|w| w.source.clone()).collect();
        tokio::task::spawn_blocking(move || {
            let refs: Vec<&str> = sources.iter().map(String::as_str).collect();
            run_battle(&refs, &legacy_positions(CORE_SIZE), CORE_SIZE, MAX_STEPS)
        })
        .await
        .map_err(|e| AppError::Internal(format!("Battle task failed: {e}")))?
    }
    .map_err(|e| match e {
        BattleError::Parse { .. } => AppError::BadRequest(e.to_string()),
        BattleError::Load(_) | BattleError::SeatMismatch => AppError::Internal(e.to_string()),
    })?;

    // Ad-hoc matches don't touch Elo, so they're unrated and stay out of
    // profile W/L/T. Self-matches are only possible here (#145).
    let participants: Vec<NewParticipant> = warriors
        .iter()
        .enumerate()
        .map(|(seat, w)| NewParticipant {
            seat,
            user_id: w.user_id,
            warrior_id: w.id,
            rating_before: None,
            rating_after: None,
        })
        .collect();

    let mut tx = state.db.begin().await?;
    let id = store::insert_match(
        &mut tx,
        &NewMatch {
            id: None,
            core_size: CORE_SIZE,
            max_steps: MAX_STEPS,
            outcome: battle.outcome,
            steps_taken: battle.steps_taken,
            rated: false,
            participants: &participants,
        },
    )
    .await?;
    tx.commit().await?;

    let record = store::fetch_for_participant(&state.db, id, user.user_id)
        .await?
        .ok_or_else(|| AppError::Internal("inserted match not found".into()))?;
    Ok((StatusCode::CREATED, Json(record)))
}

pub async fn get(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> Result<Json<MatchRecord>, AppError> {
    // Same participant-only scope as `list`. A match the caller didn't play in
    // gets the same 404 as one that doesn't exist, so this isn't an existence
    // oracle.
    let record = store::fetch_for_participant(&state.db, id, user.user_id)
        .await?
        .ok_or_else(|| AppError::NotFound("Match not found".into()))?;

    Ok(Json(record))
}

pub async fn list(
    State(state): State<AppState>,
    user: AuthUser,
    Query(query): Query<ListQuery>,
) -> Result<Json<MatchListResponse>, AppError> {
    let page = query.page.unwrap_or(1).max(1);
    let per_page = query
        .per_page
        .unwrap_or(DEFAULT_PAGE_SIZE)
        .clamp(1, MAX_PAGE_SIZE);
    let offset = (page - 1) * per_page;

    let (matches, total) =
        store::list_for_participant(&state.db, user.user_id, per_page, offset).await?;

    Ok(Json(MatchListResponse {
        matches,
        total,
        page,
        per_page,
    }))
}
