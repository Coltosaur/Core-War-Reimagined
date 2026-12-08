//! Applies the embedded schema migrations (#77). The deploy runs this as a
//! one-shot container before the new backend starts; the server itself only
//! verifies the schema and refuses to start if it is behind.
//!
//!     cargo run --bin core-war-migrate          # local (dotenv file as usual)
//!     ./compose.sh run --rm --no-deps backend core-war-migrate   # droplet
//!
//! Needs only DATABASE_URL.

use core_war_backend::db::deploy_migrator;
use sqlx::postgres::PgPoolOptions;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    dotenvy::dotenv().ok();
    let url = std::env::var("DATABASE_URL").map_err(|_| "DATABASE_URL must be set")?;
    let pool = PgPoolOptions::new()
        .max_connections(1)
        .connect(&url)
        .await?;

    let migrator = deploy_migrator();

    let before: Vec<i64> = applied(&pool).await?;
    migrator.run(&pool).await?;
    let after: Vec<i64> = applied(&pool).await?;

    let new: Vec<i64> = after.into_iter().filter(|v| !before.contains(v)).collect();
    if new.is_empty() {
        println!("schema up to date ({} migrations)", before.len());
    } else {
        println!("applied {} migration(s): {new:?}", new.len());
    }
    Ok(())
}

async fn applied(pool: &sqlx::PgPool) -> Result<Vec<i64>, sqlx::Error> {
    let exists: bool = sqlx::query_scalar("SELECT to_regclass('_sqlx_migrations') IS NOT NULL")
        .fetch_one(pool)
        .await?;
    if !exists {
        return Ok(Vec::new());
    }
    sqlx::query_scalar("SELECT version FROM _sqlx_migrations WHERE success ORDER BY version")
        .fetch_all(pool)
        .await
}
