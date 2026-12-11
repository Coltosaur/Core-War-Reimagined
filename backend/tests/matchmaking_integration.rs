//! Integration tests for the matchmaking pipeline: covers the "battle runs,
//! match row inserts, both users' ratings update — all atomically" contract
//! that regressed as #87 (loop overrun) and #89 (rating updates never called).
//!
//! Each scenario walks the full flow through the extracted
//! [`execute_and_persist_match`] against a real Postgres via `sqlx::test`.
//! Fixtures (users + warriors) are seeded with plain SQL to keep the tests
//! focused on the pipeline itself — the HTTP + Socket.IO layers already have
//! their own coverage.

use core_war_backend::matches::battle::{run_battle, BattleError, Outcome, Ruleset};
use core_war_backend::matchmaking::runner::{
    execute_and_persist_match, MatchExecuteError, MatchOutcome, Seat,
};
use core_war_engine::Preset;
use sqlx::PgPool;
use uuid::Uuid;

const IMP: &str = "MOV.I $0, $1";
const DWARF: &str = include_str!("../../engine/tests/warriors/dwarf.red");
// Mice-Lite is the shortest self-terminating curated warrior in the
// preset library — it copies an imp template a few times, then dies in its
// own landing DAT. Paired with Dwarf it produces a reliably decisive match
// (Blue is dead after ~14 alternating steps → Victory{Red}) without
// depending on any particular attacker beating any particular defender
// within MAX_STEPS. Dwarf-vs-Imp at 8000/80k is actually a tie, so it can't
// stand in for a decisive matchup.
const MICE_LITE: &str = include_str!("../../engine/tests/warriors/mice_lite.red");

const MAX_STEPS: u64 = 80_000;

/// Rated matches need a seed (DB CHECK, #198). A fixed one keeps these
/// scenarios deterministic; none of them depend on where the warriors land
/// (Mice-Lite self-terminates, Imp-vs-Imp always ties).
const SEEDED: Ruleset = Ruleset {
    preset: Preset::Standard,
    seed: Some(2026),
};

// K_FACTOR is duplicated here (from backend/src/leaderboard/elo.rs) as a
// deliberate test-side re-declaration: the expected-delta helper below is our
// oracle for what the Elo math should produce, and mirroring the K factor
// keeps the oracle self-contained. If the K factor changes, this test module
// must be updated too — that's the intended coupling.
const K_FACTOR: f64 = 32.0;

fn expected_win_delta(winner: i32, loser: i32) -> i32 {
    let expected = 1.0 / (1.0 + 10.0_f64.powf((loser - winner) as f64 / 400.0));
    (K_FACTOR * (1.0 - expected)).round() as i32
}

fn expected_tie_delta_a(rating_a: i32, rating_b: i32) -> i32 {
    let expected = 1.0 / (1.0 + 10.0_f64.powf((rating_b - rating_a) as f64 / 400.0));
    (K_FACTOR * (0.5 - expected)).round() as i32
}

struct Seeded {
    seat0_user: Uuid,
    seat1_user: Uuid,
    seat0_warrior: Uuid,
    seat1_warrior: Uuid,
}

async fn seed_users_and_warriors(pool: &PgPool, source0: &str, source1: &str) -> Seeded {
    let seat0_user: Uuid = sqlx::query_scalar(
        "INSERT INTO users (username, email, password_hash) \
         VALUES ($1, $2, $3) RETURNING id",
    )
    .bind("red_player")
    .bind("red@example.com")
    .bind("$argon2id$v=19$m=19456,t=2,p=1$fake$fake")
    .fetch_one(pool)
    .await
    .expect("insert red user");

    let seat1_user: Uuid = sqlx::query_scalar(
        "INSERT INTO users (username, email, password_hash) \
         VALUES ($1, $2, $3) RETURNING id",
    )
    .bind("blue_player")
    .bind("blue@example.com")
    .bind("$argon2id$v=19$m=19456,t=2,p=1$fake$fake")
    .fetch_one(pool)
    .await
    .expect("insert blue user");

    let seat0_warrior: Uuid = sqlx::query_scalar(
        "INSERT INTO warriors (user_id, name, source) VALUES ($1, $2, $3) RETURNING id",
    )
    .bind(seat0_user)
    .bind("Red Warrior")
    .bind(source0)
    .fetch_one(pool)
    .await
    .expect("insert red warrior");

    let seat1_warrior: Uuid = sqlx::query_scalar(
        "INSERT INTO warriors (user_id, name, source) VALUES ($1, $2, $3) RETURNING id",
    )
    .bind(seat1_user)
    .bind("Blue Warrior")
    .bind(source1)
    .fetch_one(pool)
    .await
    .expect("insert blue warrior");

    Seeded {
        seat0_user,
        seat1_user,
        seat0_warrior,
        seat1_warrior,
    }
}

async fn set_rating(pool: &PgPool, user_id: Uuid, rating: i32) {
    sqlx::query("UPDATE users SET rating = $1 WHERE id = $2")
        .bind(rating)
        .bind(user_id)
        .execute(pool)
        .await
        .expect("seed rating");
}

async fn current_rating(pool: &PgPool, user_id: Uuid) -> i32 {
    sqlx::query_scalar("SELECT rating FROM users WHERE id = $1")
        .bind(user_id)
        .fetch_one(pool)
        .await
        .expect("read rating")
}

async fn match_row_count(pool: &PgPool) -> i64 {
    sqlx::query_scalar("SELECT COUNT(*) FROM matches")
        .fetch_one(pool)
        .await
        .expect("count matches")
}

/// Run a rated match with seat 0 = (seat0_user, seat0_warrior, src0) and
/// seat 1 likewise, at the legacy fixed positions.
async fn persist(
    pool: &PgPool,
    match_id: Uuid,
    s: &Seeded,
    src0: &str,
    src1: &str,
) -> Result<MatchOutcome, MatchExecuteError> {
    let seats = [
        Seat {
            user_id: s.seat0_user,
            warrior_id: s.seat0_warrior,
            source: src0.to_string(),
        },
        Seat {
            user_id: s.seat1_user,
            warrior_id: s.seat1_warrior,
            source: src1.to_string(),
        },
    ];
    execute_and_persist_match(pool, match_id, &seats, SEEDED).await
}

async fn run(pool: &PgPool, s: &Seeded, src0: &str, src1: &str) -> MatchOutcome {
    persist(pool, Uuid::new_v4(), s, src0, src1)
        .await
        .expect("execute_and_persist_match")
}

// =============================================================================
// Scenario 1 — decisive match, seat 0 wins early
// =============================================================================

#[sqlx::test]
async fn decisive_match_seat0_win_updates_ratings(pool: PgPool) {
    // Dwarf-vs-mice-lite (rather than Dwarf-vs-Imp) because Dwarf-vs-Imp at the
    // production 8000/80k parameters is actually a tie — Imp is fast enough
    // that Dwarf's ~13k bombs across an 80k-step match can miss it entirely.
    // Mice-Lite replicates for a handful of iterations, then falls through
    // to its own DAT landing pad and dies — a reliably decisive match.
    let s = seed_users_and_warriors(&pool, DWARF, MICE_LITE).await;
    let outcome = run(&pool, &s, DWARF, MICE_LITE).await;

    assert_eq!(outcome.outcome, Outcome::Win { seat: 0 });
    // Issue #87: loop must stop the moment the decision is made, not pin
    // steps_taken at MAX_STEPS. Mice-Lite self-terminates in a handful of
    // its own turns; with round-robin alternation that's well under 50 total
    // steps — far below MAX_STEPS.
    assert!(
        outcome.steps_taken < 50,
        "mice-lite self-terminates quickly; got {}",
        outcome.steps_taken
    );

    // Both players started at the 1200 default.
    assert_eq!(outcome.ratings[0].before, 1200);
    assert_eq!(outcome.ratings[1].before, 1200);

    // Zero-sum against equal ratings.
    let delta = expected_win_delta(1200, 1200);
    assert_eq!(outcome.ratings[0].after, 1200 + delta);
    assert_eq!(outcome.ratings[1].after, 1200 - delta);
    assert_eq!(
        outcome.ratings[0].after + outcome.ratings[1].after,
        1200 + 1200,
        "zero-sum invariant"
    );

    // The persisted state agrees with the returned outcome.
    assert_eq!(
        current_rating(&pool, s.seat0_user).await,
        outcome.ratings[0].after
    );
    assert_eq!(
        current_rating(&pool, s.seat1_user).await,
        outcome.ratings[1].after
    );
    assert_eq!(match_row_count(&pool).await, 1);
    let rated: bool = sqlx::query_scalar("SELECT rated FROM matches")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert!(rated, "matchmaking matches move Elo, so they're rated");
}

// =============================================================================
// Scenario 2 — decisive match, seat 1 wins early (seat-mapping regression guard)
// =============================================================================

#[sqlx::test]
async fn decisive_match_seat1_win_updates_ratings(pool: PgPool) {
    // Same warriors, swapped sides. This is the case a broken winner/loser
    // remap tuple would silently botch — the winner gets rating-lowering
    // updates and the loser gets a boost. Assert the direction explicitly.
    let s = seed_users_and_warriors(&pool, MICE_LITE, DWARF).await;
    let outcome = run(&pool, &s, MICE_LITE, DWARF).await;

    assert_eq!(outcome.outcome, Outcome::Win { seat: 1 });
    assert!(
        outcome.steps_taken < 50,
        "mice-lite self-terminates quickly; got {}",
        outcome.steps_taken
    );

    let delta = expected_win_delta(1200, 1200);
    assert_eq!(outcome.ratings[1].after, 1200 + delta);
    assert_eq!(outcome.ratings[0].after, 1200 - delta);
    assert!(outcome.ratings[1].after > outcome.ratings[0].after);

    assert_eq!(
        current_rating(&pool, s.seat0_user).await,
        outcome.ratings[0].after
    );
    assert_eq!(
        current_rating(&pool, s.seat1_user).await,
        outcome.ratings[1].after
    );
}

// =============================================================================
// Scenario 3 — genuine tie at equal ratings
// =============================================================================

#[sqlx::test]
async fn tie_at_equal_ratings_no_change(pool: PgPool) {
    // Imp-vs-Imp is the canonical "runs to MAX_STEPS and ties" match — the
    // case that distinguishes #87 ("stops too early") from the correct behavior
    // ("only stops early when a Victory is decided").
    let s = seed_users_and_warriors(&pool, IMP, IMP).await;
    let outcome = run(&pool, &s, IMP, IMP).await;

    assert_eq!(outcome.outcome, Outcome::Tie);
    assert_eq!(
        outcome.steps_taken as u64, MAX_STEPS,
        "a genuine tie should still run to MAX_STEPS"
    );

    // tie_change of equal ratings is a no-op.
    assert_eq!(outcome.ratings[0].after, 1200);
    assert_eq!(outcome.ratings[1].after, 1200);
    assert_eq!(current_rating(&pool, s.seat0_user).await, 1200);
    assert_eq!(current_rating(&pool, s.seat1_user).await, 1200);
}

// =============================================================================
// Scenario 4 — tie at unequal ratings shifts toward the lower-rated player
// =============================================================================

#[sqlx::test]
async fn tie_at_unequal_ratings_shifts_toward_lower(pool: PgPool) {
    let s = seed_users_and_warriors(&pool, IMP, IMP).await;
    set_rating(&pool, s.seat0_user, 1600).await;
    set_rating(&pool, s.seat1_user, 1200).await;

    let outcome = run(&pool, &s, IMP, IMP).await;

    assert_eq!(outcome.outcome, Outcome::Tie);
    assert_eq!(outcome.ratings[0].before, 1600);
    assert_eq!(outcome.ratings[1].before, 1200);

    let delta_seat0 = expected_tie_delta_a(1600, 1200);
    assert!(
        delta_seat0 < 0,
        "higher-rated player should lose points on a tie"
    );
    assert_eq!(outcome.ratings[0].after, 1600 + delta_seat0);
    assert_eq!(outcome.ratings[1].after, 1200 - delta_seat0);
    assert!(outcome.ratings[0].after < 1600);
    assert!(outcome.ratings[1].after > 1200);
    assert_eq!(
        outcome.ratings[0].after + outcome.ratings[1].after,
        1600 + 1200,
        "zero-sum invariant"
    );
}

// =============================================================================
// Scenario 5 — errored match (parse failure) leaves ratings and matches table alone
// =============================================================================

#[sqlx::test]
async fn parse_error_no_side_effects(pool: PgPool) {
    let s = seed_users_and_warriors(&pool, "TOTAL NONSENSE 1234", IMP).await;

    let result = persist(&pool, Uuid::new_v4(), &s, "TOTAL NONSENSE 1234", IMP).await;

    match result {
        Err(MatchExecuteError::Battle(BattleError::Parse { seat: 0, .. })) => {}
        Err(e) => panic!("expected a seat-0 parse error, got {e:?}"),
        Ok(o) => panic!("expected parse error, got Ok({o:?})"),
    }

    assert_eq!(
        match_row_count(&pool).await,
        0,
        "no match row on parse error"
    );
    assert_eq!(current_rating(&pool, s.seat0_user).await, 1200);
    assert_eq!(current_rating(&pool, s.seat1_user).await, 1200);
}

// =============================================================================
// Atomicity invariant — either both (match row inserted, ratings updated) or
// neither. Cross-checks against every scenario above: after a successful call
// the ratings AND the match count MUST agree, and after a failure BOTH must
// be untouched. This is what a broken `execute_and_persist_match` that
// commits the match row before updating ratings would fail.
// =============================================================================

#[sqlx::test]
async fn atomicity_on_success(pool: PgPool) {
    let s = seed_users_and_warriors(&pool, DWARF, MICE_LITE).await;
    let outcome = run(&pool, &s, DWARF, MICE_LITE).await;

    // Both writes present.
    assert_eq!(match_row_count(&pool).await, 1);
    assert_ne!(current_rating(&pool, s.seat0_user).await, 1200);
    assert_ne!(current_rating(&pool, s.seat1_user).await, 1200);

    // And they agree.
    assert_eq!(
        current_rating(&pool, s.seat0_user).await,
        outcome.ratings[0].after
    );
    assert_eq!(
        current_rating(&pool, s.seat1_user).await,
        outcome.ratings[1].after
    );
}

// Note on the `all_dead` outcome: with the #87 short-circuit fix in place,
// AllDead is effectively unreachable in a two-warrior match. `step()` is
// round-robin per warrior, so if warrior A dies on turn N the runner breaks
// at that step (result() reports Victory{B}) before B could also die on
// turn N+1. The MatchExecuteError code path still maps AllDead → tie_change
// as a correctness safety net (documented in runner.rs), and if the engine
// ever grows a simultaneous-death primitive this file should grow a scenario
// asserting the tie-rating semantics for it.

// =============================================================================
// Match id — the id the caller announces is the persisted row's id (#143)
// =============================================================================

#[sqlx::test]
async fn caller_supplied_match_id_is_the_row_id(pool: PgPool) {
    // Matchmaking emits `match:found` with this id before the battle runs,
    // and the client later looks the match up by it. It must be the row's
    // primary key, not a throwaway.
    let s = seed_users_and_warriors(&pool, DWARF, MICE_LITE).await;
    let match_id = Uuid::new_v4();

    let outcome = persist(&pool, match_id, &s, DWARF, MICE_LITE)
        .await
        .expect("execute_and_persist_match");

    assert_eq!(outcome.match_id, match_id);
    let (outcome_str, winner_seat): (String, Option<i16>) =
        sqlx::query_as("SELECT outcome, winner_seat FROM matches WHERE id = $1")
            .bind(match_id)
            .fetch_one(&pool)
            .await
            .expect("row with the supplied id");
    assert_eq!(outcome_str, outcome.outcome.as_str());
    assert_eq!(winner_seat, Some(0));
    let seat0_user: Uuid = sqlx::query_scalar(
        "SELECT user_id FROM match_participants WHERE match_id = $1 AND seat = 0",
    )
    .bind(match_id)
    .fetch_one(&pool)
    .await
    .expect("seat 0 participant");
    assert_eq!(seat0_user, s.seat0_user);
}

#[sqlx::test]
async fn reused_match_id_fails_without_side_effects(pool: PgPool) {
    let s = seed_users_and_warriors(&pool, DWARF, MICE_LITE).await;
    let match_id = Uuid::new_v4();
    let first = persist(&pool, match_id, &s, DWARF, MICE_LITE)
        .await
        .expect("first match");

    let second = persist(&pool, match_id, &s, DWARF, MICE_LITE).await;

    match second {
        Err(MatchExecuteError::Db(_)) => {}
        other => panic!("expected a DB error for a reused id, got {other:?}"),
    }
    assert_eq!(match_row_count(&pool).await, 1);
    // Ratings reflect only the first match: the second's updates rolled back.
    assert_eq!(
        current_rating(&pool, s.seat0_user).await,
        first.ratings[0].after
    );
    assert_eq!(
        current_rating(&pool, s.seat1_user).await,
        first.ratings[1].after
    );
}

// =============================================================================
// Seats (#121) — every seat is persisted with its rating movement, and the
// schema itself refuses a rated match where one user holds two seats.
// =============================================================================

/// (seat, user_id, warrior_id, rated, rating_before, rating_after)
type ParticipantRow = (i16, Uuid, Option<Uuid>, bool, Option<i32>, Option<i32>);

#[sqlx::test]
async fn rated_match_persists_each_seat_with_ratings(pool: PgPool) {
    let s = seed_users_and_warriors(&pool, MICE_LITE, DWARF).await;
    let outcome = persist(&pool, Uuid::new_v4(), &s, MICE_LITE, DWARF)
        .await
        .expect("execute_and_persist_match");

    let rows: Vec<ParticipantRow> = sqlx::query_as(
        "SELECT seat, user_id, warrior_id, rated, rating_before, rating_after \
         FROM match_participants WHERE match_id = $1 ORDER BY seat",
    )
    .bind(outcome.match_id)
    .fetch_all(&pool)
    .await
    .unwrap();

    assert_eq!(rows.len(), 2);
    assert_eq!(
        rows[0],
        (
            0,
            s.seat0_user,
            Some(s.seat0_warrior),
            true,
            Some(outcome.ratings[0].before),
            Some(outcome.ratings[0].after)
        )
    );
    assert_eq!(
        rows[1],
        (
            1,
            s.seat1_user,
            Some(s.seat1_warrior),
            true,
            Some(outcome.ratings[1].before),
            Some(outcome.ratings[1].after)
        )
    );
    // Seat 1 (Dwarf) won.
    assert!(outcome.ratings[1].after > outcome.ratings[1].before);
}

#[sqlx::test]
async fn schema_rejects_one_user_in_two_seats_of_a_rated_match(pool: PgPool) {
    // Matchmaking can't pair a user with themselves, but the rule (#145)
    // must not depend on that: the database refuses it outright.
    let s = seed_users_and_warriors(&pool, IMP, IMP).await;
    let self_match = Seeded {
        seat0_user: s.seat0_user,
        seat1_user: s.seat0_user,
        seat0_warrior: s.seat0_warrior,
        seat1_warrior: s.seat0_warrior,
    };
    let result = persist(&pool, Uuid::new_v4(), &self_match, IMP, IMP).await;
    match result {
        Err(MatchExecuteError::Db(_)) => {}
        other => panic!("expected the unique index to reject it, got {other:?}"),
    }
    assert_eq!(
        match_row_count(&pool).await,
        0,
        "the whole match rolled back"
    );
    assert_eq!(current_rating(&pool, s.seat0_user).await, 1200);
}

#[sqlx::test]
async fn flipping_a_self_match_to_rated_is_rejected(pool: PgPool) {
    // `rated` is mirrored onto participants via ON UPDATE CASCADE, so the
    // unique index also catches an UPDATE on matches, not just inserts.
    let s = seed_users_and_warriors(&pool, IMP, IMP).await;
    let match_id: Uuid = sqlx::query_scalar(
        // Seeded standard, so the only rule the flip can break is the
        // self-match one.
        "INSERT INTO matches \
           (core_size, max_steps, ruleset, placement_seed, outcome, steps_taken, rated) \
         VALUES (8000, 80000, 'standard', 1, 'tie', 80000, FALSE) RETURNING id",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    for seat in 0..2i16 {
        sqlx::query(
            "INSERT INTO match_participants \
               (match_id, seat, user_id, warrior_id, rated, start_position) \
             VALUES ($1, $2, $3, $4, FALSE, 0)",
        )
        .bind(match_id)
        .bind(seat)
        .bind(s.seat0_user)
        .bind(s.seat0_warrior)
        .execute(&pool)
        .await
        .expect("an unrated self-match is allowed");
    }

    let flip = sqlx::query("UPDATE matches SET rated = TRUE WHERE id = $1")
        .bind(match_id)
        .execute(&pool)
        .await;
    let err = flip.expect_err("rating a self-match must fail");
    assert_eq!(
        err.as_database_error().and_then(|e| e.constraint()),
        Some("match_participants_rated_user_once")
    );
}

#[sqlx::test]
async fn deleting_a_warrior_keeps_its_matches(pool: PgPool) {
    let s = seed_users_and_warriors(&pool, DWARF, MICE_LITE).await;
    let outcome = persist(&pool, Uuid::new_v4(), &s, DWARF, MICE_LITE)
        .await
        .unwrap();
    sqlx::query("DELETE FROM warriors WHERE id = $1")
        .bind(s.seat0_warrior)
        .execute(&pool)
        .await
        .unwrap();

    assert_eq!(match_row_count(&pool).await, 1);
    let warrior: Option<Uuid> = sqlx::query_scalar(
        "SELECT warrior_id FROM match_participants WHERE match_id = $1 AND seat = 0",
    )
    .bind(outcome.match_id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(warrior, None);
}

#[sqlx::test]
async fn a_user_with_match_history_cannot_be_silently_deleted(pool: PgPool) {
    // ON DELETE RESTRICT: deleting a player must not quietly strip their
    // seat out of other people's matches.
    let s = seed_users_and_warriors(&pool, DWARF, MICE_LITE).await;
    persist(&pool, Uuid::new_v4(), &s, DWARF, MICE_LITE)
        .await
        .unwrap();
    let delete = sqlx::query("DELETE FROM users WHERE id = $1")
        .bind(s.seat0_user)
        .execute(&pool)
        .await;
    assert!(delete.is_err());
    let seats: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM match_participants")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(seats, 2);
}

// =============================================================================
// Rulesets + replays (#198 / #176)
// =============================================================================

#[sqlx::test]
async fn rated_match_records_seed_positions_and_source_snapshot(pool: PgPool) {
    let s = seed_users_and_warriors(&pool, DWARF, MICE_LITE).await;
    let outcome = persist(&pool, Uuid::new_v4(), &s, DWARF, MICE_LITE)
        .await
        .unwrap();

    let (ruleset, seed): (String, Option<i64>) =
        sqlx::query_as("SELECT ruleset, placement_seed FROM matches WHERE id = $1")
            .bind(outcome.match_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!((ruleset.as_str(), seed), ("standard", Some(2026)));

    let seats: Vec<(i32, Option<String>)> = sqlx::query_as(
        "SELECT start_position, warrior_source FROM match_participants \
         WHERE match_id = $1 ORDER BY seat",
    )
    .bind(outcome.match_id)
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(seats[0], (0, Some(DWARF.to_string())));
    assert_eq!(
        seats[1],
        (outcome.positions[1] as i32, Some(MICE_LITE.to_string()))
    );
}

#[sqlx::test]
async fn a_stored_match_replays_to_the_identical_result(pool: PgPool) {
    // "Done when" for #198: rebuild the battle purely from what was
    // persisted and get the same outcome and step count.
    let s = seed_users_and_warriors(&pool, DWARF, MICE_LITE).await;
    let outcome = persist(&pool, Uuid::new_v4(), &s, DWARF, MICE_LITE)
        .await
        .unwrap();

    // Edit the live warrior afterwards: the replay must not care.
    sqlx::query("UPDATE warriors SET source = 'DAT #0, #0' WHERE id = $1")
        .bind(s.seat0_warrior)
        .execute(&pool)
        .await
        .unwrap();

    let (ruleset, seed, steps, outcome_str, winner): (
        String,
        Option<i64>,
        i32,
        String,
        Option<i16>,
    ) = sqlx::query_as(
        "SELECT ruleset, placement_seed, steps_taken, outcome, winner_seat \
             FROM matches WHERE id = $1",
    )
    .bind(outcome.match_id)
    .fetch_one(&pool)
    .await
    .unwrap();
    let sources: Vec<String> = sqlx::query_scalar(
        "SELECT warrior_source FROM match_participants WHERE match_id = $1 ORDER BY seat",
    )
    .bind(outcome.match_id)
    .fetch_all(&pool)
    .await
    .unwrap();

    let stored = Ruleset {
        preset: Preset::from_id(&ruleset).unwrap(),
        seed: seed.map(|s| s as u64),
    };
    let refs: Vec<&str> = sources.iter().map(String::as_str).collect();
    let rerun = run_battle(&refs, &stored.config()).unwrap();
    assert_eq!(rerun.steps_taken, steps);
    assert_eq!(rerun.outcome.as_str(), outcome_str);
    assert_eq!(rerun.outcome.winner_seat().map(|s| s as i16), winner);
    assert_eq!(rerun.positions, outcome.positions);
}

#[sqlx::test]
async fn rated_match_needs_seeded_standard(pool: PgPool) {
    // Rated play is pinned to standard + seeded placement: refused before
    // the battle runs.
    let s = seed_users_and_warriors(&pool, IMP, IMP).await;
    let seats = [
        Seat {
            user_id: s.seat0_user,
            warrior_id: s.seat0_warrior,
            source: IMP.to_string(),
        },
        Seat {
            user_id: s.seat1_user,
            warrior_id: s.seat1_warrior,
            source: IMP.to_string(),
        },
    ];
    for ruleset in [
        Ruleset {
            preset: Preset::Standard,
            seed: None,
        },
        Ruleset {
            preset: Preset::Tiny,
            seed: Some(1),
        },
    ] {
        let result = execute_and_persist_match(&pool, Uuid::new_v4(), &seats, ruleset).await;
        assert!(
            matches!(result, Err(MatchExecuteError::NotRatedRuleset(_))),
            "{ruleset:?} must not be rated: {result:?}"
        );
    }
    assert_eq!(match_row_count(&pool).await, 0);
    assert_eq!(current_rating(&pool, s.seat0_user).await, 1200);
}

#[sqlx::test]
async fn rated_matches_get_fresh_seeds(pool: PgPool) {
    let s = seed_users_and_warriors(&pool, IMP, IMP).await;
    let seats = [
        Seat {
            user_id: s.seat0_user,
            warrior_id: s.seat0_warrior,
            source: IMP.to_string(),
        },
        Seat {
            user_id: s.seat1_user,
            warrior_id: s.seat1_warrior,
            source: IMP.to_string(),
        },
    ];
    let mut positions = std::collections::HashSet::new();
    for _ in 0..5 {
        let o = execute_and_persist_match(&pool, Uuid::new_v4(), &seats, Ruleset::rated())
            .await
            .unwrap();
        positions.insert(o.positions[1]);
    }
    assert!(
        positions.len() > 1,
        "rematches should land at different offsets"
    );
}

#[sqlx::test]
async fn schema_pins_rated_rows_and_ruleset_dimensions(pool: PgPool) {
    // The DB backs up the code: even a raw INSERT can't record a rated
    // match off the rated ruleset, or a ruleset whose sizes don't match.
    let insert = |ruleset: &'static str, core: i32, steps: i32, seed: Option<i64>, rated: bool| {
        let pool = pool.clone();
        async move {
            sqlx::query(
                "INSERT INTO matches \
                   (ruleset, core_size, max_steps, placement_seed, outcome, steps_taken, rated) \
                 VALUES ($1, $2, $3, $4, 'tie', 1, $5)",
            )
            .bind(ruleset)
            .bind(core)
            .bind(steps)
            .bind(seed)
            .bind(rated)
            .execute(&pool)
            .await
            .map_err(|e| {
                e.as_database_error()
                    .and_then(|d| d.constraint().map(str::to_owned))
            })
        }
    };
    assert!(insert("standard", 8000, 80000, Some(1), true).await.is_ok());
    assert!(insert("tiny", 800, 8000, None, false).await.is_ok());
    assert_eq!(
        insert("standard", 8000, 80000, None, true)
            .await
            .unwrap_err(),
        Some("matches_rated_ruleset_pinned".into())
    );
    assert_eq!(
        insert("tiny", 800, 8000, Some(1), true).await.unwrap_err(),
        Some("matches_rated_ruleset_pinned".into())
    );
    assert_eq!(
        insert("tiny", 8000, 80000, None, false).await.unwrap_err(),
        Some("matches_ruleset_dimensions".into())
    );
    assert_eq!(
        insert("standard", 8000, 80000, Some(1 << 53), false)
            .await
            .unwrap_err(),
        Some("matches_placement_seed_js_safe".into())
    );
}
