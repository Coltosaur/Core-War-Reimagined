//! `core-war-mcp`: a stdio MCP server for Core War (#202). Add it to
//! Claude Code or Claude Desktop; see README.md.

use core_war_mcp::server::CoreWarServer;
use rmcp::{transport::stdio, ServiceExt};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    // stdout is the protocol channel: anything else goes to stderr.
    let service = CoreWarServer::new().serve(stdio()).await?;
    service.waiting().await?;
    Ok(())
}
