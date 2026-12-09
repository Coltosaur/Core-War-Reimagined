use crate::auth::socket::{get_auth, require_auth};
use crate::matches::battle::{Ruleset, RATED_PRESET, REPLAY_STEPS_PER_SEC};
use crate::matchmaking::live::{playback_end_ms, LiveMatch, LiveMatches, LivePlayer};
use crate::matchmaking::queue::{JoinOutcome, QueueEntry, RedisQueue};
use crate::matchmaking::runner::{execute_and_persist_match, Seat};
use crate::models::warrior::Warrior;
use chrono::Utc;
use core_war_engine::parse_warrior;
use serde::{Deserialize, Serialize};
use socketioxide::extract::{Data, SocketRef};
use socketioxide::{socket::Sid, SocketIo};
use sqlx::PgPool;
use std::str::FromStr;
use tracing::{error, info, warn};
use uuid::Uuid;

#[derive(Deserialize)]
pub struct QueueJoinData {
    pub warrior_id: String,
}

#[derive(Serialize)]
struct QueueJoined {
    position: usize,
    queue_size: usize,
}

// ── Socket payloads ──────────────────────────────────────────────────
//
// #121 moved players to numbered seats. Each payload carries the new shape
// (`players`, `outcome`, `winner_seat`) AND the legacy red/blue fields, for
// one release: the frontend (Cloudflare Pages) and backend (droplet) deploy
// independently, so an old frontend may talk to this backend for a while.
// The legacy fields are marked below; delete them once every deployed
// frontend reads `players`.

/// A seat as announced in `match:found`.
#[derive(Serialize, Clone)]
struct FoundPlayer {
    seat: usize,
    username: String,
    warrior_id: String,
}

#[derive(Serialize, Clone)]
struct MatchFound {
    match_id: String,
    players: Vec<FoundPlayer>,
    // Legacy (pre-#121) fields.
    red_username: String,
    blue_username: String,
    red_warrior: String,
    blue_warrior: String,
}

/// A seat in the replay payload: everything a client needs to load it.
#[derive(Serialize, Clone)]
struct StartPlayer {
    seat: usize,
    username: String,
    warrior_source: String,
    start: usize,
}

#[derive(Serialize, Clone)]
struct MatchStart {
    match_id: String,
    players: Vec<StartPlayer>,
    /// Engine preset id the match was played under.
    ruleset: &'static str,
    /// Random-placement seed (`None` = fixed placement).
    placement_seed: Option<u64>,
    core_size: usize,
    max_steps: u64,
    steps_taken: u64,
    /// `"win"`, `"tie"` or `"all_dead"`.
    outcome: &'static str,
    winner_seat: Option<usize>,
    playback_start_time_ms: i64,
    steps_per_sec: u32,
    // Legacy (pre-#121) fields.
    red_username: String,
    blue_username: String,
    red_warrior_source: String,
    blue_warrior_source: String,
    red_start: usize,
    blue_start: usize,
    result: &'static str,
}

/// A seat in `match:result`, with its rating movement.
#[derive(Serialize, Clone)]
struct ResultPlayer {
    seat: usize,
    username: String,
    rating_before: i32,
    rating_after: i32,
}

#[derive(Serialize, Clone)]
struct MatchResultEvent {
    match_id: String,
    players: Vec<ResultPlayer>,
    steps_taken: u64,
    outcome: &'static str,
    winner_seat: Option<usize>,
    // Legacy (pre-#121) fields.
    result: &'static str,
    red_username: String,
    blue_username: String,
}

/// Sent to a match's room when the battle fails after `match:found`.
fn match_error_event(match_id: &str) -> serde_json::Value {
    serde_json::json!({
        "match_id": match_id,
        "error": "The match could not be completed. No rating change was made.",
    })
}

fn match_room(match_id: &str) -> String {
    format!("match:{match_id}")
}

pub fn register_events(
    socket: &SocketRef,
    io: SocketIo,
    queue: RedisQueue,
    db: PgPool,
    live: LiveMatches,
) {
    let q = queue.clone();
    let pool = db.clone();
    let io_for_join = io.clone();
    socket.on(
        "queue:join",
        move |socket: SocketRef, Data(data): Data<QueueJoinData>| {
            let q = q.clone();
            let pool = pool.clone();
            let io = io_for_join.clone();
            let live = live.clone();
            async move {
                let user = match require_auth(&socket) {
                    Some(u) => u,
                    None => return,
                };

                let warrior_id = match Uuid::parse_str(&data.warrior_id) {
                    Ok(id) => id,
                    Err(_) => {
                        let _ = socket.emit(
                            "queue:error",
                            &serde_json::json!({"error": "Invalid warrior ID"}),
                        );
                        return;
                    }
                };

                let warrior = match sqlx::query_as::<_, Warrior>(
                    "SELECT id, user_id, name, source, created_at, updated_at \
                     FROM warriors WHERE id = $1 AND user_id = $2",
                )
                .bind(warrior_id)
                .bind(user.user_id)
                .fetch_optional(&pool)
                .await
                {
                    Ok(Some(w)) => w,
                    Ok(None) => {
                        let _ = socket.emit(
                            "queue:error",
                            &serde_json::json!({"error": "Warrior not found or not owned by you"}),
                        );
                        return;
                    }
                    Err(e) => {
                        error!("DB error loading warrior: {e}");
                        let _ = socket.emit(
                            "queue:error",
                            &serde_json::json!({"error": "Internal error"}),
                        );
                        return;
                    }
                };

                if let Err(error) = check_rated_warrior(&warrior.source) {
                    let _ = socket.emit("queue:error", &serde_json::json!({ "error": error }));
                    return;
                }

                let entry = QueueEntry {
                    user_id: user.user_id,
                    username: user.username.clone(),
                    warrior_id,
                    socket_id: socket.id.to_string(),
                };

                let is_live = |e: &QueueEntry| socket_is_live(&io, &e.socket_id);
                let outcome = match q.join_live(entry, is_live).await {
                    Ok(outcome) => outcome,
                    Err(e) => {
                        error!("Redis error in queue:join: {e}");
                        let _ = socket.emit(
                            "queue:error",
                            &serde_json::json!({"error": "Internal error"}),
                        );
                        return;
                    }
                };

                match outcome {
                    JoinOutcome::Queued | JoinOutcome::Replaced { .. } => {
                        if let JoinOutcome::Replaced { previous } = &outcome {
                            // Same user, another live socket (a second tab):
                            // tell it it's no longer the one queued.
                            if previous.socket_id != socket.id.to_string() {
                                if let Some(old) = live_socket(&io, &previous.socket_id) {
                                    let _ = old.emit("queue:left", &serde_json::json!({}));
                                }
                            }
                        }
                        let pos = q
                            .position(user.user_id)
                            .await
                            .unwrap_or(Some(0))
                            .unwrap_or(0);
                        let size = q.len().await.unwrap_or(0);
                        let _ = socket.emit(
                            "queue:joined",
                            &QueueJoined {
                                position: pos + 1,
                                queue_size: size,
                            },
                        );
                        info!("user {} joined queue (position {})", user.username, pos + 1);
                    }
                    JoinOutcome::Matched(first, second) => {
                        info!("match found: {} vs {}", first.username, second.username);
                        run_matched_battle(io, pool, q, live, vec![first, second]).await;
                    }
                }
            }
        },
    );

    let q2 = queue.clone();
    socket.on("queue:leave", move |socket: SocketRef| {
        let q = q2.clone();
        async move {
            let user = match require_auth(&socket) {
                Some(u) => u,
                None => return,
            };

            let removed = match q.leave(user.user_id).await {
                Ok(r) => r,
                Err(e) => {
                    error!("Redis error in queue:leave: {e}");
                    return;
                }
            };

            if removed {
                let _ = socket.emit("queue:left", &serde_json::json!({}));
                info!("user {} left queue", user.username);
            }
        }
    });

    let q3 = queue;
    socket.on_disconnect(move |socket: SocketRef| {
        let q = q3.clone();
        async move {
            if let Some(user) = get_auth(&socket) {
                // Only this socket's entry: the user may already have
                // re-joined from a newer connection.
                if let Err(e) = q.leave_socket(user.user_id, &socket.id.to_string()).await {
                    error!("Redis error on disconnect cleanup: {e}");
                }
            }
        }
    });
}

/// Whether a warrior may enter rated play: it must parse and fit the rated
/// ruleset's length limit. Checked at join for a friendly error; the battle
/// re-checks against the source it actually runs (the warrior may be edited
/// while queued).
fn check_rated_warrior(source: &str) -> Result<(), String> {
    let parsed =
        parse_warrior(source).map_err(|_| "Warrior source has parse errors".to_string())?;
    let max_length = RATED_PRESET.config().max_length;
    let length = parsed.instructions().len();
    if length > max_length {
        return Err(format!(
            "Warrior has {length} instructions; ranked play allows at most {max_length}"
        ));
    }
    Ok(())
}

fn live_socket(io: &SocketIo, socket_id: &str) -> Option<SocketRef> {
    io.get_socket(Sid::from_str(socket_id).ok()?)
}

fn socket_is_live(io: &SocketIo, socket_id: &str) -> bool {
    live_socket(io, socket_id).is_some()
}

async fn run_matched_battle(
    io: SocketIo,
    db: PgPool,
    queue: RedisQueue,
    live: LiveMatches,
    players: Vec<QueueEntry>,
) {
    // Two seats until melee exists; the queue only ever pairs two. Checked
    // before anything joins a room, so a bad pairing leaves no trace.
    let [first, second] = &players[..] else {
        error!("matchmaking produced {} seats, expected 2", players.len());
        return;
    };

    let mut sources = Vec::with_capacity(players.len());
    for (seat, p) in players.iter().enumerate() {
        match sqlx::query_scalar::<_, String>("SELECT source FROM warriors WHERE id = $1")
            .bind(p.warrior_id)
            .fetch_one(&db)
            .await
        {
            Ok(s) => sources.push(s),
            Err(e) => {
                error!("Failed to load warrior for seat {seat}: {e}");
                return;
            }
        }
    }

    // Re-check the exact sources the battle will run, before announcing
    // anything. A warrior can be edited while queued; checking here (not
    // only at queue:join) means a now-invalid warrior can't break the match
    // for its opponent. The battle runs these same strings, so nothing can
    // change between this check and the battle.
    let invalid: Vec<(usize, String)> = sources
        .iter()
        .enumerate()
        .filter_map(|(seat, src)| check_rated_warrior(src).err().map(|e| (seat, e)))
        .collect();
    if !invalid.is_empty() {
        for (seat, problem) in &invalid {
            let p = &players[*seat];
            warn!("{}'s warrior no longer qualifies: {problem}", p.username);
            if let Some(sock) = live_socket(&io, &p.socket_id) {
                let _ = sock.emit(
                    "queue:error",
                    &serde_json::json!({
                        "error": format!("Your warrior changed while queued: {problem}")
                    }),
                );
            }
        }
        // Everyone else never saw match:found, so they're still "searching":
        // quietly put them back in the queue (and play them if that pairs).
        for (seat, p) in players.iter().enumerate() {
            if invalid.iter().any(|(s, _)| *s == seat) {
                continue;
            }
            let is_live = |e: &QueueEntry| socket_is_live(&io, &e.socket_id);
            match queue.join_live(p.clone(), is_live).await {
                Ok(JoinOutcome::Matched(a, b)) => {
                    Box::pin(run_matched_battle(
                        io.clone(),
                        db.clone(),
                        queue.clone(),
                        live.clone(),
                        vec![a, b],
                    ))
                    .await;
                }
                Ok(_) => info!("requeued {} after opponent was invalid", p.username),
                Err(e) => error!("Redis error requeueing {}: {e}", p.username),
            }
        }
        return;
    }

    // Picked here rather than by the INSERT so `match:found` can go out
    // before the battle runs and still carry the id the persisted row will
    // have (#143). Every event, the room name, and the row share it.
    let match_uuid = Uuid::new_v4();
    let match_id = match_uuid.to_string();
    let room = match_room(&match_id);

    // Join every participant into a dedicated room for this match.
    // socketioxide does NOT auto-join sockets to a room named after their sid
    // (unlike vanilla Node socket.io), so we must use explicit room names —
    // that's the root cause of the prior `socket.to(sid).emit()` silently
    // dropping events on the other side. Emitting via `io.to(room)` from the
    // SocketIo instance includes all sockets currently in the room (no
    // self-exclusion semantics).
    let mut sockets = Vec::with_capacity(players.len());
    for (seat, p) in players.iter().enumerate() {
        let sid = match Sid::from_str(&p.socket_id) {
            Ok(s) => s,
            Err(e) => {
                error!("invalid socket_id {} for seat {seat}: {e}", p.socket_id);
                return;
            }
        };
        match io.get_socket(sid) {
            Some(s) => sockets.push(s),
            None => {
                warn!(
                    "seat {seat} socket {} no longer connected; aborting match",
                    p.socket_id
                );
                return;
            }
        }
    }
    for socket in &sockets {
        let _ = socket.join(room.clone());
    }

    let found_event = MatchFound {
        match_id: match_id.clone(),
        players: players
            .iter()
            .enumerate()
            .map(|(seat, p)| FoundPlayer {
                seat,
                username: p.username.clone(),
                warrior_id: p.warrior_id.to_string(),
            })
            .collect(),
        red_username: first.username.clone(),
        blue_username: second.username.clone(),
        red_warrior: first.warrior_id.to_string(),
        blue_warrior: second.warrior_id.to_string(),
    };

    let _ = io.to(room.clone()).emit("match:found", &found_event);

    let seats: Vec<Seat> = players
        .iter()
        .zip(&sources)
        .map(|(p, source)| Seat {
            user_id: p.user_id,
            warrior_id: p.warrior_id,
            source: source.clone(),
        })
        .collect();

    let outcome = match execute_and_persist_match(&db, match_uuid, &seats, Ruleset::rated()).await {
        Ok(o) => o,
        Err(e) => {
            error!("Failed to execute+persist match {match_id}: {e}");
            // match:found already went out, so the players are waiting on
            // this room. Tell them it's off instead of leaving them hanging;
            // the cause stays in the server log.
            let _ = io
                .to(room.clone())
                .emit("match:error", &match_error_event(&match_id));
            return;
        }
    };
    let config = outcome.ruleset.config();
    let positions = &outcome.positions;

    debug_assert_eq!(outcome.match_id, match_uuid);
    let steps_taken = outcome.steps_taken as u64;
    let outcome_str = outcome.outcome.as_str();
    let winner_seat = outcome.outcome.winner_seat();
    let legacy_result = outcome.outcome.legacy_result();

    // Emit the full replay payload. Clients use playback_start_time_ms to
    // pace the local wasm replay deterministically; match:result follows
    // immediately as informational confirmation of the canonical outcome.
    // No server-side scheduling — pacing is purely client-side, which makes
    // spectator join-in-progress trivial (compute current step from elapsed
    // time and fast-forward locally).
    let start_event = MatchStart {
        match_id: match_id.clone(),
        players: players
            .iter()
            .zip(&sources)
            .zip(positions)
            .enumerate()
            .map(|(seat, ((p, source), &start))| StartPlayer {
                seat,
                username: p.username.clone(),
                warrior_source: source.clone(),
                start,
            })
            .collect(),
        ruleset: outcome.ruleset.preset.id(),
        placement_seed: outcome.ruleset.seed,
        core_size: config.core_size,
        max_steps: config.max_steps,
        steps_taken,
        outcome: outcome_str,
        winner_seat,
        playback_start_time_ms: Utc::now().timestamp_millis(),
        steps_per_sec: REPLAY_STEPS_PER_SEC,
        red_username: first.username.clone(),
        blue_username: second.username.clone(),
        red_warrior_source: sources[0].clone(),
        blue_warrior_source: sources[1].clone(),
        red_start: positions[0],
        blue_start: positions[1],
        result: legacy_result,
    };

    // Spectators (#51) can join until the playback ends.
    let now = Utc::now().timestamp_millis();
    live.insert(
        LiveMatch {
            match_id: match_uuid,
            players: start_event
                .players
                .iter()
                .map(|p| LivePlayer {
                    seat: p.seat,
                    username: p.username.clone(),
                })
                .collect(),
            ruleset: start_event.ruleset.to_owned(),
            playback_start_time_ms: start_event.playback_start_time_ms,
            ends_at_ms: playback_end_ms(
                start_event.playback_start_time_ms,
                steps_taken,
                REPLAY_STEPS_PER_SEC,
            ),
        },
        now,
    );

    let _ = io.to(room.clone()).emit("match:start", &start_event);

    let result_event = MatchResultEvent {
        match_id: match_id.clone(),
        players: players
            .iter()
            .zip(&outcome.ratings)
            .enumerate()
            .map(|(seat, (p, r))| ResultPlayer {
                seat,
                username: p.username.clone(),
                rating_before: r.before,
                rating_after: r.after,
            })
            .collect(),
        steps_taken,
        outcome: outcome_str,
        winner_seat,
        result: legacy_result,
        red_username: first.username.clone(),
        blue_username: second.username.clone(),
    };

    let _ = io.to(room).emit("match:result", &result_event);

    let ratings: Vec<String> = players
        .iter()
        .zip(&outcome.ratings)
        .map(|(p, r)| format!("{} {}->{}", p.username, r.before, r.after))
        .collect();
    info!(
        "match complete: {} -> {}{} ({} steps) — rating: {}",
        players
            .iter()
            .map(|p| p.username.as_str())
            .collect::<Vec<_>>()
            .join(" vs "),
        outcome_str,
        winner_seat
            .map(|s| format!(" (seat {s})"))
            .unwrap_or_default(),
        steps_taken,
        ratings.join(", "),
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rated_warriors_must_parse_and_fit_standard_length() {
        assert!(check_rated_warrior("MOV.I $0, $1").is_ok());
        assert_eq!(
            check_rated_warrior("NONSENSE"),
            Err("Warrior source has parse errors".to_string())
        );
        assert!(check_rated_warrior(&"DAT #0, #0\n".repeat(100)).is_ok());
        assert_eq!(
            check_rated_warrior(&"DAT #0, #0\n".repeat(101)),
            Err("Warrior has 101 instructions; ranked play allows at most 100".to_string())
        );
    }

    #[test]
    fn match_error_event_names_the_match_and_reassures_about_rating() {
        let v = match_error_event("abc");
        assert_eq!(v["match_id"], "abc");
        assert!(v["error"].as_str().unwrap().contains("No rating change"));
    }
}
