pub mod account;
pub mod app;
pub mod auth;
pub mod config;
pub mod db;
pub mod errors;
pub mod health;
pub mod leaderboard;
pub mod matches;
pub mod matchmaking;
mod models;
pub mod net;
pub mod pagination;
pub mod profile;
pub mod warriors;

use net::IpNet;
use sqlx::PgPool;

#[derive(Clone)]
pub struct AppState {
    pub db: PgPool,
    pub config: AppConfig,
    /// Matches whose playback is running, for spectators (#51).
    pub live: matchmaking::live::LiveMatches,
}

#[derive(Clone)]
pub struct AppConfig {
    pub frontend_url: String,
    pub jwt_secret: Vec<u8>,
    pub trusted_proxies: Vec<IpNet>,
}
