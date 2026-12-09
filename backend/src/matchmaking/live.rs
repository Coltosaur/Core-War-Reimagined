//! Matches whose playback is still running, for spectators (#51).
//!
//! A battle is computed in full before `match:start`; clients then pace a
//! local replay from `playback_start_time_ms`. So a match is "live" until
//! that playback ends, and joining one only needs the persisted replay plus
//! its live clock. Only the clock and a summary are kept here; the replay
//! itself comes from the database. Per-process: with more than one backend
//! instance this moves to Redis (see the #51 design comment).

use serde::Serialize;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct LivePlayer {
    pub seat: usize,
    pub username: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct LiveMatch {
    pub match_id: Uuid,
    pub players: Vec<LivePlayer>,
    pub ruleset: String,
    pub playback_start_time_ms: i64,
    /// When the playback reaches its last step.
    pub ends_at_ms: i64,
}

/// Wall-clock end of a playback that starts at `start_ms`.
pub fn playback_end_ms(start_ms: i64, steps_taken: u64, steps_per_sec: u32) -> i64 {
    let per_sec = u64::from(steps_per_sec.max(1));
    let ms = (steps_taken.saturating_mul(1000)).div_ceil(per_sec);
    start_ms.saturating_add(i64::try_from(ms).unwrap_or(i64::MAX))
}

#[derive(Debug, Clone, Default)]
pub struct LiveMatches(Arc<Mutex<HashMap<Uuid, LiveMatch>>>);

impl LiveMatches {
    pub fn insert(&self, m: LiveMatch, now_ms: i64) {
        let mut map = self.0.lock().unwrap_or_else(|e| e.into_inner());
        map.retain(|_, v| v.ends_at_ms > now_ms);
        if m.ends_at_ms > now_ms {
            map.insert(m.match_id, m);
        }
    }

    /// Matches still playing, newest first.
    pub fn list(&self, now_ms: i64) -> Vec<LiveMatch> {
        let mut map = self.0.lock().unwrap_or_else(|e| e.into_inner());
        map.retain(|_, v| v.ends_at_ms > now_ms);
        let mut out: Vec<_> = map.values().cloned().collect();
        out.sort_by(|a, b| {
            b.playback_start_time_ms
                .cmp(&a.playback_start_time_ms)
                .then(a.match_id.cmp(&b.match_id))
        });
        out
    }

    /// The live clock of `match_id`, if it is still playing.
    pub fn clock(&self, match_id: Uuid, now_ms: i64) -> Option<i64> {
        let map = self.0.lock().unwrap_or_else(|e| e.into_inner());
        map.get(&match_id)
            .filter(|m| m.ends_at_ms > now_ms)
            .map(|m| m.playback_start_time_ms)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn m(id: u128, start: i64, end: i64) -> LiveMatch {
        LiveMatch {
            match_id: Uuid::from_u128(id),
            players: vec![],
            ruleset: "standard".into(),
            playback_start_time_ms: start,
            ends_at_ms: end,
        }
    }

    #[test]
    fn end_time_rounds_up() {
        assert_eq!(playback_end_ms(1_000, 2_001, 2_000), 2_001);
        assert_eq!(playback_end_ms(1_000, 0, 2_000), 1_000);
        assert_eq!(playback_end_ms(0, u64::MAX, 1), i64::MAX);
    }

    #[test]
    fn lists_only_playing_matches_newest_first() {
        let live = LiveMatches::default();
        live.insert(m(1, 100, 500), 100);
        live.insert(m(2, 200, 900), 200);
        live.insert(m(3, 0, 50), 200); // already over: never stored
        let ids: Vec<_> = live
            .list(300)
            .iter()
            .map(|x| x.match_id.as_u128())
            .collect();
        assert_eq!(ids, [2, 1]);
        assert_eq!(live.clock(Uuid::from_u128(1), 300), Some(100));
        // Ended matches drop out.
        assert_eq!(live.list(600).len(), 1);
        assert_eq!(live.clock(Uuid::from_u128(1), 600), None);
        assert_eq!(live.clock(Uuid::from_u128(9), 0), None);
    }
}
