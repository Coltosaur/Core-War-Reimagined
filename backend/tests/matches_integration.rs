//! HTTP integration tests for `/api/matches` (submit, get, list). These pin
//! current behavior — status codes, response shape, pagination — so later
//! refactors of the handlers (pagination dedup, battle loop) can't drift.

use axum::body::Body;
use axum::http::{Request, StatusCode};
use axum::routing::{get, post};
use axum::{middleware, Router};
use core_war_backend::matchmaking::live::{LiveMatch, LivePlayer};
use core_war_backend::{auth, matches};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use sqlx::PgPool;
use tower::ServiceExt;
use uuid::Uuid;

mod common;

use common::{extract_cookies, get_with_cookies, post_json, post_json_with_cookies, test_state};

const DWARF: &str = include_str!("../../engine/tests/warriors/dwarf.red");
const MICE_LITE: &str = include_str!("../../engine/tests/warriors/mice_lite.red");

fn app(pool: PgPool) -> Router {
    app_with(test_state(pool))
}

fn app_with(state: core_war_backend::AppState) -> Router {
    Router::new()
        .route("/api/auth/register", post(auth::handlers::register))
        .route(
            "/api/matches",
            get(matches::handlers::list).post(matches::handlers::submit),
        )
        .route("/api/matches/live", get(matches::handlers::live))
        .route("/api/matches/:id", get(matches::handlers::get))
        .route("/api/matches/:id/replay", get(matches::handlers::replay))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            auth::middleware::csrf_middleware,
        ))
        .with_state(state)
}

async fn send(router: Router, req: Request<Body>) -> (StatusCode, Value) {
    let resp = router.oneshot(req).await.unwrap();
    let status = resp.status();
    let body = resp.into_body().collect().await.unwrap().to_bytes();
    (status, serde_json::from_slice(&body).unwrap_or(Value::Null))
}

/// Registers a user over HTTP; returns (user_id, cookie header).
async fn register(router: &Router, username: &str) -> (Uuid, String) {
    let resp = router
        .clone()
        .oneshot(post_json(
            "/api/auth/register",
            &json!({"username": username, "password": "password1234"}),
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::CREATED);
    let cookies = extract_cookies(resp.headers());
    let body = resp.into_body().collect().await.unwrap().to_bytes();
    let json: Value = serde_json::from_slice(&body).unwrap();
    let id = json["user_id"].as_str().unwrap().parse().unwrap();
    (id, format!("access_token={}", cookies["access_token"]))
}

async fn insert_warrior(pool: &PgPool, user_id: Uuid, source: &str) -> Uuid {
    sqlx::query_scalar(
        "INSERT INTO warriors (user_id, name, source) VALUES ($1, 'W', $2) RETURNING id",
    )
    .bind(user_id)
    .bind(source)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// Inserts an unrated tie `secs_ago` seconds in the past (so ordering is
/// deterministic) with seat 0 = `seat0` and seat 1 = `seat1`, each a
/// `(warrior, user)` pair.
async fn insert_match(
    pool: &PgPool,
    seat0: (Uuid, Uuid),
    seat1: (Uuid, Uuid),
    secs_ago: i32,
) -> Uuid {
    let id: Uuid = sqlx::query_scalar(
        "INSERT INTO matches (ruleset, core_size, max_steps, outcome, steps_taken, rated, created_at) \
         VALUES ('standard', 8000, 80000, 'tie', 80000, FALSE, now() - make_interval(secs => $1)) \
         RETURNING id",
    )
    .bind(secs_ago as f64)
    .fetch_one(pool)
    .await
    .unwrap();
    for (seat, (warrior, user)) in [seat0, seat1].into_iter().enumerate() {
        sqlx::query(
            "INSERT INTO match_participants \
               (match_id, seat, user_id, warrior_id, rated, start_position) \
             VALUES ($1, $2, $3, $4, FALSE, $5)",
        )
        .bind(id)
        .bind(seat as i16)
        .bind(user)
        .bind(warrior)
        .bind(seat as i32 * 4000)
        .execute(pool)
        .await
        .unwrap();
    }
    id
}

fn submit_body(seat0: Uuid, seat1: Uuid) -> Value {
    json!({"warrior_ids": [seat0, seat1]})
}

fn ids(json: &Value) -> Vec<String> {
    json["matches"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["id"].as_str().unwrap().to_string())
        .collect()
}

fn keys(v: &Value) -> Vec<&str> {
    let mut k: Vec<&str> = v.as_object().unwrap().keys().map(String::as_str).collect();
    k.sort_unstable();
    k
}

const MATCH_KEYS: [&str; 11] = [
    "core_size",
    "created_at",
    "id",
    "max_steps",
    "outcome",
    "participants",
    "placement_seed",
    "rated",
    "ruleset",
    "steps_taken",
    "winner_seat",
];

const PARTICIPANT_KEYS: [&str; 7] = [
    "rating_after",
    "rating_before",
    "seat",
    "start_position",
    "user_id",
    "username",
    "warrior_id",
];

// =============================================================================
// Auth
// =============================================================================

#[sqlx::test]
async fn all_match_routes_require_auth(pool: PgPool) {
    let router = app(pool);
    let id = Uuid::new_v4();
    let reqs = [
        post_json("/api/matches", &submit_body(id, id)),
        Request::get("/api/matches").body(Body::empty()).unwrap(),
        Request::get(format!("/api/matches/{id}"))
            .body(Body::empty())
            .unwrap(),
        get_with_cookies("/api/matches", "access_token=garbage"),
    ];
    for req in reqs {
        let (status, json) = send(router.clone(), req).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert!(json["error"].is_string());
    }
}

// =============================================================================
// Submit
// =============================================================================

#[sqlx::test]
async fn submit_runs_battle_and_returns_created_record(pool: PgPool) {
    let router = app(pool.clone());
    let (alice, cookies) = register(&router, "alice").await;
    let w0 = insert_warrior(&pool, alice, DWARF).await;
    let w1 = insert_warrior(&pool, alice, MICE_LITE).await;

    let (status, json) = send(
        router,
        post_json_with_cookies("/api/matches", &submit_body(w0, w1), &cookies),
    )
    .await;

    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(keys(&json), MATCH_KEYS);
    let seats = json["participants"].as_array().unwrap();
    assert_eq!(seats.len(), 2);
    assert_eq!(keys(&seats[0]), PARTICIPANT_KEYS);
    assert_eq!(seats[0]["seat"], 0);
    assert_eq!(seats[0]["warrior_id"], w0.to_string());
    assert_eq!(seats[0]["user_id"], alice.to_string());
    assert_eq!(seats[0]["username"], "alice");
    assert_eq!(seats[1]["seat"], 1);
    assert_eq!(seats[1]["warrior_id"], w1.to_string());
    assert_eq!(seats[1]["user_id"], alice.to_string());
    assert_eq!(seats[1]["username"], "alice");
    // Unrated: no rating movement recorded.
    assert_eq!(seats[0]["rating_before"], Value::Null);
    assert_eq!(seats[1]["rating_after"], Value::Null);
    assert_eq!(json["core_size"], 8000);
    assert_eq!(json["max_steps"], 80000);
    assert_eq!(json["outcome"], "win");
    assert_eq!(json["winner_seat"], 0);
    // Decisive match stops early (#87), not at max_steps.
    assert!(json["steps_taken"].as_i64().unwrap() < 80000);
    // Ad-hoc matches never move Elo, so they're unrated (#145).
    assert_eq!(json["rated"], false);

    let stored: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM matches WHERE id = $1::uuid")
        .bind(json["id"].as_str().unwrap())
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(stored, 1);
}

/// Someone else's warrior is refused in either seat, even alongside your own,
/// and looks exactly like a missing one. Otherwise a sandbox match against a
/// warrior id seen in an old match record would hand its current source back
/// through the replay endpoint.
#[sqlx::test]
async fn submit_with_someone_elses_warrior_is_404_in_either_seat(pool: PgPool) {
    let router = app(pool.clone());
    let (alice, _) = register(&router, "alice").await;
    let (bob, bob_cookies) = register(&router, "bob").await;
    let theirs = insert_warrior(&pool, alice, DWARF).await;
    let mine = insert_warrior(&pool, bob, MICE_LITE).await;

    for (body, seat) in [
        (submit_body(theirs, mine), 1),
        (submit_body(mine, theirs), 2),
    ] {
        let (status, json) = send(
            router.clone(),
            post_json_with_cookies("/api/matches", &body, &bob_cookies),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(json["error"], format!("Warrior {seat} not found"));
    }

    let stored: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM matches")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(stored, 0, "a refused match must not be persisted");
}

#[sqlx::test]
async fn submit_with_nobody_of_yours_is_404(pool: PgPool) {
    let router = app(pool.clone());
    let (alice, _) = register(&router, "alice").await;
    let (bob, _) = register(&router, "bob").await;
    let (_, carol_cookies) = register(&router, "carol").await;
    let w0 = insert_warrior(&pool, alice, DWARF).await;
    let w1 = insert_warrior(&pool, bob, MICE_LITE).await;

    let (status, json) = send(
        router,
        post_json_with_cookies("/api/matches", &submit_body(w0, w1), &carol_cookies),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json["error"], "Warrior 1 not found");
}

#[sqlx::test]
async fn submit_unknown_warrior_is_404(pool: PgPool) {
    let router = app(pool.clone());
    let (alice, cookies) = register(&router, "alice").await;
    let mine = insert_warrior(&pool, alice, DWARF).await;
    let missing = Uuid::new_v4();

    let (status, json) = send(
        router.clone(),
        post_json_with_cookies("/api/matches", &submit_body(missing, mine), &cookies),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json["error"], "Warrior 1 not found");

    let (status, json) = send(
        router,
        post_json_with_cookies("/api/matches", &submit_body(mine, missing), &cookies),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json["error"], "Warrior 2 not found");
}

#[sqlx::test]
async fn submit_unparseable_source_is_400_and_not_persisted(pool: PgPool) {
    let router = app(pool.clone());
    let (alice, cookies) = register(&router, "alice").await;
    let bad = insert_warrior(&pool, alice, "INVALID NONSENSE").await;
    let good = insert_warrior(&pool, alice, DWARF).await;

    let (status, json) = send(
        router.clone(),
        post_json_with_cookies("/api/matches", &submit_body(bad, good), &cookies),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(json["error"]
        .as_str()
        .unwrap()
        .starts_with("Warrior 1 parse error"));

    let (status, json) = send(
        router,
        post_json_with_cookies("/api/matches", &submit_body(good, bad), &cookies),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(json["error"]
        .as_str()
        .unwrap()
        .starts_with("Warrior 2 parse error"));

    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM matches")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(count, 0);
}

#[sqlx::test]
async fn submit_needs_exactly_two_seats(pool: PgPool) {
    let router = app(pool.clone());
    let (alice, cookies) = register(&router, "alice").await;
    let w = insert_warrior(&pool, alice, DWARF).await;
    for warrior_ids in [vec![], vec![w], vec![w, w, w]] {
        let (status, json) = send(
            router.clone(),
            post_json_with_cookies(
                "/api/matches",
                &json!({"warrior_ids": warrior_ids}),
                &cookies,
            ),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(json["error"], "warrior_ids must list exactly 2 warriors");
    }
}

#[sqlx::test]
async fn submit_malformed_body_is_rejected(pool: PgPool) {
    let router = app(pool);
    let (_, cookies) = register(&router, "alice").await;

    // Missing field / non-UUID: axum's Json extractor rejects with 422.
    for body in [
        json!({"warrior_id": Uuid::new_v4()}),
        json!({"warrior_ids": ["nope", "nope"]}),
    ] {
        let (status, _) = send(
            router.clone(),
            post_json_with_cookies("/api/matches", &body, &cookies),
        )
        .await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    }
}

// =============================================================================
// Get
// =============================================================================

#[sqlx::test]
async fn get_match_by_id_and_404(pool: PgPool) {
    let router = app(pool.clone());
    let (alice, cookies) = register(&router, "alice").await;
    let w = insert_warrior(&pool, alice, DWARF).await;
    let id = insert_match(&pool, (w, alice), (w, alice), 0).await;

    let (status, json) = send(
        router.clone(),
        get_with_cookies(&format!("/api/matches/{id}"), &cookies),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(keys(&json), MATCH_KEYS);
    assert_eq!(json["id"], id.to_string());
    assert_eq!(json["outcome"], "tie");
    assert_eq!(json["winner_seat"], Value::Null);
    assert_eq!(json["core_size"], 8000);
    assert_eq!(json["max_steps"], 80000);

    let (status, json) = send(
        router.clone(),
        get_with_cookies(&format!("/api/matches/{}", Uuid::new_v4()), &cookies),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json["error"], "Match not found");

    let (status, _) = send(
        router,
        get_with_cookies("/api/matches/not-a-uuid", &cookies),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[sqlx::test]
async fn get_match_is_participant_only(pool: PgPool) {
    let router = app(pool.clone());
    let (alice, alice_cookies) = register(&router, "alice").await;
    let (bob, bob_cookies) = register(&router, "bob").await;
    let (_, carol_cookies) = register(&router, "carol").await;
    let wa = insert_warrior(&pool, alice, DWARF).await;
    let wb = insert_warrior(&pool, bob, DWARF).await;
    let id = insert_match(&pool, (wa, alice), (wb, bob), 0).await;

    // Both sides can fetch it.
    for cookies in [&alice_cookies, &bob_cookies] {
        let (status, json) = send(
            router.clone(),
            get_with_cookies(&format!("/api/matches/{id}"), cookies),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(json["id"], id.to_string());
    }

    // A non-participant gets exactly the response a nonexistent id gets.
    let (status, hidden) = send(
        router.clone(),
        get_with_cookies(&format!("/api/matches/{id}"), &carol_cookies),
    )
    .await;
    let (missing_status, missing) = send(
        router,
        get_with_cookies(&format!("/api/matches/{}", Uuid::new_v4()), &carol_cookies),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!((status, &hidden), (missing_status, &missing));
}

// =============================================================================
// List
// =============================================================================

#[sqlx::test]
async fn list_empty_uses_default_paging(pool: PgPool) {
    let router = app(pool);
    let (_, cookies) = register(&router, "alice").await;

    let (status, json) = send(router, get_with_cookies("/api/matches", &cookies)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(keys(&json), ["matches", "page", "per_page", "total"]);
    assert_eq!(json["matches"], json!([]));
    assert_eq!(json["total"], 0);
    assert_eq!(json["page"], 1);
    assert_eq!(json["per_page"], 50);
}

#[sqlx::test]
async fn list_includes_both_sides_newest_first_and_excludes_others(pool: PgPool) {
    let router = app(pool.clone());
    let (alice, cookies) = register(&router, "alice").await;
    let (bob, _) = register(&router, "bob").await;
    let (carol, _) = register(&router, "carol").await;
    let wa = insert_warrior(&pool, alice, DWARF).await;
    let wb = insert_warrior(&pool, bob, DWARF).await;
    let wc = insert_warrior(&pool, carol, DWARF).await;

    let as_seat0 = insert_match(&pool, (wa, alice), (wb, bob), 30).await;
    let as_seat1 = insert_match(&pool, (wb, bob), (wa, alice), 10).await;
    let _others = insert_match(&pool, (wb, bob), (wc, carol), 5).await;
    let mirror = insert_match(&pool, (wa, alice), (wa, alice), 20).await;

    let (status, json) = send(router, get_with_cookies("/api/matches", &cookies)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["total"], 3);
    assert_eq!(
        ids(&json),
        [as_seat1, mirror, as_seat0].map(|u| u.to_string())
    );
    assert_eq!(keys(&json["matches"][0]), MATCH_KEYS);
}

#[sqlx::test]
async fn list_pagination_offsets_and_clamping(pool: PgPool) {
    let router = app(pool.clone());
    let (alice, cookies) = register(&router, "alice").await;
    let w = insert_warrior(&pool, alice, DWARF).await;
    // m[0] newest ... m[4] oldest
    let mut m = Vec::new();
    for i in 0..5 {
        m.push(
            insert_match(&pool, (w, alice), (w, alice), i * 10)
                .await
                .to_string(),
        );
    }

    let get = |q: &str| {
        let router = router.clone();
        let req = get_with_cookies(&format!("/api/matches{q}"), &cookies);
        async move { send(router, req).await }
    };

    let (_, json) = get("?page=2&per_page=2").await;
    assert_eq!(ids(&json), m[2..4]);
    assert_eq!(
        (json["page"].as_i64(), json["per_page"].as_i64()),
        (Some(2), Some(2))
    );
    assert_eq!(json["total"], 5);

    let (_, json) = get("?page=3&per_page=2").await;
    assert_eq!(ids(&json), m[4..5]);

    // Past the end: empty page, total still reported.
    let (status, json) = get("?page=9&per_page=2").await;
    assert_eq!(status, StatusCode::OK);
    assert!(ids(&json).is_empty());
    assert_eq!(json["total"], 5);
    assert_eq!(json["page"], 9);

    // page < 1 clamps to 1.
    for q in ["?page=0&per_page=2", "?page=-4&per_page=2"] {
        let (_, json) = get(q).await;
        assert_eq!(json["page"], 1);
        assert_eq!(ids(&json), m[0..2]);
    }

    // per_page clamps to [1, 100].
    let (_, json) = get("?per_page=0").await;
    assert_eq!(json["per_page"], 1);
    assert_eq!(ids(&json), m[0..1]);
    let (_, json) = get("?per_page=-7").await;
    assert_eq!(json["per_page"], 1);
    let (_, json) = get("?per_page=1000").await;
    assert_eq!(json["per_page"], 100);
    assert_eq!(ids(&json).len(), 5);

    // Non-numeric query params are rejected by the Query extractor.
    let (status, _) = get("?page=abc").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

// =============================================================================
// Rulesets (#198) and replays (#176)
// =============================================================================

#[sqlx::test]
async fn submit_defaults_to_standard_fixed(pool: PgPool) {
    let router = app(pool.clone());
    let (alice, cookies) = register(&router, "alice").await;
    let w = insert_warrior(&pool, alice, DWARF).await;
    let (status, json) = send(
        router,
        post_json_with_cookies("/api/matches", &submit_body(w, w), &cookies),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(json["ruleset"], "standard");
    assert_eq!(json["placement_seed"], Value::Null);
    assert_eq!(json["participants"][1]["start_position"], 4000);
}

#[sqlx::test]
async fn submit_accepts_a_preset_and_random_placement(pool: PgPool) {
    let router = app(pool.clone());
    let (alice, cookies) = register(&router, "alice").await;
    let imp = insert_warrior(&pool, alice, "MOV.I $0, $1").await;
    let (status, json) = send(
        router,
        post_json_with_cookies(
            "/api/matches",
            &json!({"warrior_ids": [imp, imp], "ruleset": "tiny", "placement": "random"}),
            &cookies,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(json["ruleset"], "tiny");
    assert_eq!(json["core_size"], 800);
    assert_eq!(json["max_steps"], 8000);
    let seed = json["placement_seed"]
        .as_i64()
        .expect("random placement records a seed");
    assert!((0..=9_007_199_254_740_991).contains(&seed));
    let start = json["participants"][1]["start_position"].as_i64().unwrap();
    assert!(
        (20..=780).contains(&start),
        "tiny min distance is 20: {start}"
    );
}

#[sqlx::test]
async fn submit_rejects_unknown_rulesets_and_placements(pool: PgPool) {
    let router = app(pool.clone());
    let (alice, cookies) = register(&router, "alice").await;
    let w = insert_warrior(&pool, alice, DWARF).await;
    for (body, error) in [
        (
            json!({"warrior_ids": [w, w], "ruleset": "huge"}),
            "Unknown ruleset: huge",
        ),
        (
            json!({"warrior_ids": [w, w], "placement": "explicit"}),
            "Unknown placement: explicit (expected \"fixed\" or \"random\")",
        ),
    ] {
        let (status, json) = send(
            router.clone(),
            post_json_with_cookies("/api/matches", &body, &cookies),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(json["error"], error);
    }
}

#[sqlx::test]
async fn submit_rejects_a_warrior_too_long_for_the_ruleset(pool: PgPool) {
    let router = app(pool.clone());
    let (alice, cookies) = register(&router, "alice").await;
    let imp = insert_warrior(&pool, alice, "MOV.I $0, $1").await;
    // Dwarf is 4 instructions; nano allows 5. Mice-Lite (6) is too long.
    let mice = insert_warrior(&pool, alice, MICE_LITE).await;
    let (status, json) = send(
        router,
        post_json_with_cookies(
            "/api/matches",
            &json!({"warrior_ids": [imp, mice], "ruleset": "nano"}),
            &cookies,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        json["error"],
        "Warrior 2: warrior has 6 instructions; this ruleset allows at most 5"
    );
}

#[sqlx::test]
async fn replay_returns_the_snapshot_not_the_current_source(pool: PgPool) {
    let router = app(pool.clone());
    let (alice, alice_cookies) = register(&router, "alice").await;
    let (_, carol_cookies) = register(&router, "carol").await;
    let w0 = insert_warrior(&pool, alice, DWARF).await;
    let w1 = insert_warrior(&pool, alice, MICE_LITE).await;
    let (_, created) = send(
        router.clone(),
        post_json_with_cookies(
            "/api/matches",
            &json!({"warrior_ids": [w0, w1], "placement": "random"}),
            &alice_cookies,
        ),
    )
    .await;
    let id = created["id"].as_str().unwrap().to_string();

    // Edit Alice's warrior after the match.
    sqlx::query("UPDATE warriors SET source = 'DAT #0, #0' WHERE id = $1")
        .bind(w0)
        .execute(&pool)
        .await
        .unwrap();

    let (status, replay) = send(
        router.clone(),
        get_with_cookies(&format!("/api/matches/{id}/replay"), &alice_cookies),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(replay["match_id"], id);
    assert_eq!(replay["players"][0]["warrior_source"], DWARF);
    assert_eq!(replay["players"][1]["warrior_source"], MICE_LITE);
    assert_eq!(replay["players"][1]["username"], "alice");
    assert_eq!(
        replay["players"][1]["start"],
        created["participants"][1]["start_position"]
    );
    assert_eq!(replay["placement_seed"], created["placement_seed"]);
    assert_eq!(replay["outcome"], created["outcome"]);
    assert_eq!(replay["steps_taken"], created["steps_taken"]);
    assert_eq!(replay["steps_per_sec"], 2000);

    // Participant-only, indistinguishable from a missing match.
    let (status, json) = send(
        router,
        get_with_cookies(&format!("/api/matches/{id}/replay"), &carol_cookies),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json["error"], "Match not found");
}

#[sqlx::test]
async fn replay_of_a_pre_snapshot_match_is_not_available(pool: PgPool) {
    let router = app(pool.clone());
    let (alice, cookies) = register(&router, "alice").await;
    let w = insert_warrior(&pool, alice, DWARF).await;
    // insert_match writes rows without a source snapshot, like a match
    // recorded before #176.
    let id = insert_match(&pool, (w, alice), (w, alice), 0).await;
    let (status, json) = send(
        router,
        get_with_cookies(&format!("/api/matches/{id}/replay"), &cookies),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json["error"], "No replay was recorded for this match");
}

/// Records a rated alice-vs-bob match as matchmaking would have (standard,
/// seeded) and returns its id. The sandbox endpoint only takes the caller's
/// own warriors, so alice plays `w0` against her `w1`, then seat 1 is handed
/// to bob's `bob_w1` before the match is marked rated (a rated match can't
/// have one user in both seats, so the order matters).
async fn rated_match(
    router: &Router,
    pool: &PgPool,
    alice_cookies: &str,
    (w0, w1): (Uuid, Uuid),
    (bob, bob_w1): (Uuid, Uuid),
) -> Uuid {
    let (_, created) = send(
        router.clone(),
        post_json_with_cookies(
            "/api/matches",
            &json!({"warrior_ids": [w0, w1], "placement": "random"}),
            alice_cookies,
        ),
    )
    .await;
    let id: Uuid = created["id"].as_str().unwrap().parse().unwrap();
    sqlx::query(
        "UPDATE match_participants SET user_id = $2, warrior_id = $3 \
         WHERE match_id = $1 AND seat = 1",
    )
    .bind(id)
    .bind(bob)
    .bind(bob_w1)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query("UPDATE matches SET rated = TRUE WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
    id
}

#[sqlx::test]
async fn anyone_logged_in_can_watch_a_rated_match_with_its_live_clock(pool: PgPool) {
    let state = test_state(pool.clone());
    let live = state.live.clone();
    let router = app_with(state);
    let (alice, alice_cookies) = register(&router, "alice").await;
    let (bob, _) = register(&router, "bob").await;
    let (_, carol_cookies) = register(&router, "carol").await;
    let w0 = insert_warrior(&pool, alice, DWARF).await;
    let w1 = insert_warrior(&pool, alice, MICE_LITE).await;
    let bob_w1 = insert_warrior(&pool, bob, MICE_LITE).await;
    let id = rated_match(&router, &pool, &alice_cookies, (w0, w1), (bob, bob_w1)).await;

    // Finished: a plain replay, no live clock.
    let url = format!("/api/matches/{id}/replay");
    let (status, replay) = send(router.clone(), get_with_cookies(&url, &carol_cookies)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(replay["players"][0]["warrior_source"], DWARF);
    assert!(replay.get("live_playback_start_time_ms").is_none());

    // Still playing: the replay carries the server's clock.
    let now = chrono::Utc::now().timestamp_millis();
    live.insert(
        LiveMatch {
            match_id: id,
            players: vec![],
            ruleset: "standard".into(),
            playback_start_time_ms: now - 1_000,
            ends_at_ms: now + 60_000,
        },
        now,
    );
    let (_, replay) = send(router.clone(), get_with_cookies(&url, &carol_cookies)).await;
    assert_eq!(replay["live_playback_start_time_ms"], now - 1_000);

    // Logged out: no.
    let (status, _) = send(router, Request::get(&url).body(Body::empty()).unwrap()).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[sqlx::test]
async fn live_list_shows_playing_matches_only(pool: PgPool) {
    let state = test_state(pool.clone());
    let live = state.live.clone();
    let router = app_with(state);
    let (_, cookies) = register(&router, "carol").await;
    let now = chrono::Utc::now().timestamp_millis();
    let mk = |n: u128, start: i64, end: i64| LiveMatch {
        match_id: Uuid::from_u128(n),
        players: vec![
            LivePlayer {
                seat: 0,
                username: "a".into(),
            },
            LivePlayer {
                seat: 1,
                username: "b".into(),
            },
        ],
        ruleset: "standard".into(),
        playback_start_time_ms: start,
        ends_at_ms: end,
    };
    live.insert(mk(1, now - 5_000, now + 5_000), now);
    live.insert(mk(2, now - 1_000, now + 9_000), now);
    live.insert(mk(3, now - 9_000, now - 1), now - 2);

    let (status, json) = send(
        router.clone(),
        get_with_cookies("/api/matches/live", &cookies),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let got: Vec<_> = json["matches"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["match_id"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(
        got,
        [
            Uuid::from_u128(2).to_string(),
            Uuid::from_u128(1).to_string()
        ]
    );
    assert_eq!(json["matches"][0]["players"][1]["username"], "b");

    let (status, _) = send(
        router,
        Request::get("/api/matches/live")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}
