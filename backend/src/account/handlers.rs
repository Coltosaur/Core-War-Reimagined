use crate::auth::middleware::AuthUser;
use crate::errors::AppError;
use crate::AppState;
use axum::extract::State;
use axum::Json;
use serde::Serialize;

/// Response body for `GET /api/account`.
///
/// `email` is nullable because registration doesn't require one until #83
/// (verification flow) lands. Add fields here — verified status,
/// last-password-change, connected identities — as the account-settings
/// surface grows, rather than expanding the `/api/profile` contract, which
/// remains the public/anonymous-facing view.
#[derive(Serialize)]
pub struct AccountResponse {
    pub email: Option<String>,
    /// Shows the AI warrior tools (#201). Only gates the UI: the player's
    /// Anthropic API key never reaches this server.
    pub ai_enabled: bool,
}

pub async fn me(
    State(state): State<AppState>,
    user: AuthUser,
) -> Result<Json<AccountResponse>, AppError> {
    // `email` is nullable: users that registered without one round-trip
    // as `null` in the JSON body.
    let (email, ai_enabled): (Option<String>, bool) =
        sqlx::query_as("SELECT email, ai_enabled FROM users WHERE id = $1")
            .bind(user.user_id)
            .fetch_optional(&state.db)
            .await?
            .ok_or_else(|| AppError::Unauthorized("User not found".into()))?;

    Ok(Json(AccountResponse { email, ai_enabled }))
}
