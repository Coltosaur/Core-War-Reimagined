use chrono::{DateTime, Utc};
use serde::Serialize;
use uuid::Uuid;

#[derive(Debug, sqlx::FromRow, Serialize)]
pub struct Warrior {
    pub id: Uuid,
    pub user_id: Uuid,
    pub name: String,
    pub source: String,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// The `warriors` columns, in `Warrior`'s field order (#101 B5). A macro so
/// queries can `concat!` it into a `&'static str`.
macro_rules! warrior_columns {
    () => {
        "id, user_id, name, source, created_at, updated_at"
    };
}
pub(crate) use warrior_columns;

impl Warrior {
    /// The warrior `id`, whoever owns it.
    pub async fn find(db: &sqlx::PgPool, id: Uuid) -> Result<Option<Warrior>, sqlx::Error> {
        sqlx::query_as(concat!(
            "SELECT ",
            warrior_columns!(),
            " FROM warriors WHERE id = $1"
        ))
        .bind(id)
        .fetch_optional(db)
        .await
    }

    /// `user_id`'s warrior `id`; `None` also when someone else owns it, so
    /// the caller can't tell the two apart.
    pub async fn find_owned(
        db: &sqlx::PgPool,
        id: Uuid,
        user_id: Uuid,
    ) -> Result<Option<Warrior>, sqlx::Error> {
        sqlx::query_as(concat!(
            "SELECT ",
            warrior_columns!(),
            " FROM warriors WHERE id = $1 AND user_id = $2"
        ))
        .bind(id)
        .bind(user_id)
        .fetch_optional(db)
        .await
    }
}
