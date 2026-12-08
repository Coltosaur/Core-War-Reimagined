use sqlx::migrate::Migrator;
use sqlx::postgres::PgPoolOptions;
use sqlx::PgPool;
use std::fmt;
use tracing::info;

/// The schema migrations, embedded at compile time. Applied by the
/// `core-war-migrate` binary as an explicit deploy step (#77), never by the
/// server at startup.
pub static MIGRATOR: Migrator = sqlx::migrate!("./migrations");

pub async fn init_pool(database_url: &str) -> Result<PgPool, sqlx::Error> {
    let pool = PgPoolOptions::new()
        .max_connections(10)
        .connect(database_url)
        .await?;
    info!("connected to postgres");
    Ok(pool)
}

/// Why the database can't serve this binary.
#[derive(Debug)]
pub enum SchemaError {
    /// Migrations this binary needs haven't been applied.
    Pending(Vec<i64>),
    /// An applied migration's file has since been edited.
    Modified(Vec<i64>),
    /// A migration started and never finished.
    Dirty(Vec<i64>),
    Db(sqlx::Error),
}

impl fmt::Display for SchemaError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Pending(v) => write!(
                f,
                "database schema is behind this binary: migrations {v:?} are not applied. \
                 Run `core-war-migrate` (locally: `cargo run --bin core-war-migrate`) first"
            ),
            Self::Modified(v) => write!(
                f,
                "applied migrations {v:?} no longer match their files (edited after applying)"
            ),
            Self::Dirty(v) => write!(f, "migrations {v:?} failed partway; fix by hand"),
            Self::Db(e) => write!(f, "could not read the migrations table: {e}"),
        }
    }
}

impl std::error::Error for SchemaError {}

/// The migrator `core-war-migrate` runs: the same migrations, but a database
/// migrated past this binary (an older image after a rollback) is fine,
/// matching [`verify_schema`]. Applies what's missing and leaves newer
/// migrations alone instead of failing with `VersionMissing`.
pub fn deploy_migrator() -> Migrator {
    let mut m = sqlx::migrate!("./migrations");
    m.set_ignore_missing(true);
    m
}

/// Where sqlx records applied migrations. Queries must be string literals
/// (sqlx 0.9), so the name is spelled out; a test pins it to the migrator's.
pub const MIGRATIONS_TABLE: &str = "_sqlx_migrations";

/// Fails closed unless every migration this binary embeds is applied,
/// unedited and complete. Migrations newer than the binary are fine: that is
/// an older backend running against an expanded schema (rollback, #187).
pub async fn verify_schema(pool: &PgPool) -> Result<(), SchemaError> {
    let exists: bool = sqlx::query_scalar("SELECT to_regclass('_sqlx_migrations') IS NOT NULL")
        .fetch_one(pool)
        .await
        .map_err(SchemaError::Db)?;
    let applied: Vec<(i64, Vec<u8>, bool)> = if exists {
        sqlx::query_as("SELECT version, checksum, success FROM _sqlx_migrations")
            .fetch_all(pool)
            .await
            .map_err(SchemaError::Db)?
    } else {
        Vec::new()
    };

    let dirty: Vec<i64> = applied
        .iter()
        .filter(|(_, _, ok)| !ok)
        .map(|(v, _, _)| *v)
        .collect();
    if !dirty.is_empty() {
        return Err(SchemaError::Dirty(dirty));
    }

    let mut pending = Vec::new();
    let mut modified = Vec::new();
    for m in MIGRATOR
        .iter()
        .filter(|m| m.migration_type.is_up_migration())
    {
        match applied.iter().find(|(v, _, _)| *v == m.version) {
            None => pending.push(m.version),
            Some((_, checksum, _)) if checksum.as_slice() != &*m.checksum => {
                modified.push(m.version)
            }
            Some(_) => {}
        }
    }
    if !modified.is_empty() {
        return Err(SchemaError::Modified(modified));
    }
    if !pending.is_empty() {
        return Err(SchemaError::Pending(pending));
    }
    Ok(())
}
