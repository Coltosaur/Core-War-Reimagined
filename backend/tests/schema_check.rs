//! The startup schema check (#77): the server refuses to run against a
//! schema that is behind, edited, or half-migrated.

use core_war_backend::db::{
    deploy_migrator, verify_schema, SchemaError, MIGRATIONS_TABLE, MIGRATOR,
};
use sqlx::PgPool;

#[sqlx::test]
async fn fully_migrated_schema_passes(pool: PgPool) {
    verify_schema(&pool).await.unwrap();
}

#[sqlx::test(migrations = false)]
async fn empty_database_is_entirely_pending(pool: PgPool) {
    match verify_schema(&pool).await {
        Err(SchemaError::Pending(v)) => assert_eq!(
            v.len(),
            MIGRATOR
                .iter()
                .filter(|m| m.migration_type.is_up_migration())
                .count()
        ),
        other => panic!("expected Pending, got {other:?}"),
    }
}

#[sqlx::test]
async fn missing_latest_migration_is_pending(pool: PgPool) {
    let latest = MIGRATOR.iter().map(|m| m.version).max().unwrap();
    sqlx::query("DELETE FROM _sqlx_migrations WHERE version = $1")
        .bind(latest)
        .execute(&pool)
        .await
        .unwrap();
    match verify_schema(&pool).await {
        Err(SchemaError::Pending(v)) => assert_eq!(v, vec![latest]),
        other => panic!("expected Pending, got {other:?}"),
    }
}

#[sqlx::test]
async fn edited_migration_is_refused(pool: PgPool) {
    let first = MIGRATOR.iter().map(|m| m.version).min().unwrap();
    sqlx::query("UPDATE _sqlx_migrations SET checksum = '\\x00' WHERE version = $1")
        .bind(first)
        .execute(&pool)
        .await
        .unwrap();
    assert!(matches!(
        verify_schema(&pool).await,
        Err(SchemaError::Modified(v)) if v == vec![first]
    ));
}

#[sqlx::test]
async fn failed_migration_is_refused(pool: PgPool) {
    let first = MIGRATOR.iter().map(|m| m.version).min().unwrap();
    sqlx::query("UPDATE _sqlx_migrations SET success = FALSE WHERE version = $1")
        .bind(first)
        .execute(&pool)
        .await
        .unwrap();
    assert!(matches!(
        verify_schema(&pool).await,
        Err(SchemaError::Dirty(_))
    ));
}

#[sqlx::test]
async fn newer_schema_than_binary_is_allowed(pool: PgPool) {
    // An older backend against an expanded schema (rollback) still runs.
    sqlx::query(
        "INSERT INTO _sqlx_migrations (version, description, success, checksum, execution_time) \
         VALUES (99991231000000, 'from the future', TRUE, '\\x00', 0)",
    )
    .execute(&pool)
    .await
    .unwrap();
    verify_schema(&pool).await.unwrap();
}

#[test]
fn queries_use_the_migrators_table() {
    // verify_schema and core-war-migrate spell the table name out; if a
    // sqlx.toml ever renames it, this fails instead of the server never
    // starting.
    assert_eq!(&*MIGRATOR.table_name, MIGRATIONS_TABLE);
}

#[sqlx::test]
async fn migrator_tolerates_a_newer_schema(pool: PgPool) {
    // core-war-migrate after a rollback: the DB has a migration this
    // binary doesn't know. Like the server, it must not refuse.
    sqlx::query(
        "INSERT INTO _sqlx_migrations (version, description, success, checksum, execution_time) \
         VALUES (99991231000000, 'from the future', TRUE, '\\x00', 0)",
    )
    .execute(&pool)
    .await
    .unwrap();
    deploy_migrator().run(&pool).await.unwrap();
}
