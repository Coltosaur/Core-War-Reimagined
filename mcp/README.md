# Core War MCP server (#202)

`core-war-mcp` exposes the game's engine as [MCP](https://modelcontextprotocol.io)
tools, so Claude (Claude Code, Claude Desktop, or any MCP client) can write
warriors, fight them and benchmark them, and keep iterating. It runs on your
own machine over stdio: no account, no API key, no network.

It uses the same engine crate as the web app and the backend, so a battle or
benchmark here gives the same result as in the browser (same rulesets, same
seeded placements).

## Tools

| Tool | What it does |
|---|---|
| `parse_warrior` | Parses Redcode (ICWS '94). Returns the name, the length, the normalized instructions, and whether the warrior fits the ruleset; or the parse error. |
| `run_battle` | Plays one battle. Fixed placement (0 and core/2), or seeded random placement with `seed`. |
| `benchmark` | Plays a warrior against opponents (the classics by default, plus any sources you pass) for N rounds each and scores it 3 per win and 1 per tie. The seed is fixed at 2026 by default, so revisions are scored on the same placements. |
| `list_classic_warriors` / `get_classic_warrior` | The five classics the web app ships: Imp, Dwarf, Mice-Lite, Mice and Scanner. |
| `get_ruleset` | Core size, step limit, length limit, process limit and minimum distance for `nano`, `tiny`, `standard` (the default) and `big`. |

Limits: 1,000 rounds per opponent, 20 opponents, and sources up to 100 KB.
Seeds go up to 2^53 − 1, so the web app can replay them.

## Install

```bash
cd mcp
cargo build --release      # → mcp/target/release/core-war-mcp
```

**Claude Code** (from the repo root): copy `.mcp.json.example` to `.mcp.json`,
or add just the `core-war` entry:

```json
{
  "mcpServers": {
    "core-war": { "command": "mcp/target/release/core-war-mcp" }
  }
}
```

You can also run `claude mcp add core-war -- /absolute/path/to/core-war-mcp`.

**Claude Desktop**: add the same entry, with an absolute path, to
`claude_desktop_config.json` (Settings → Developer → Edit Config), then
restart the app.

Then ask, for example: *"Write a Core War warrior for the tiny ruleset that
beats the classics, benchmark it, and keep improving it."*

## Development

```bash
cargo test     # unit tests + an integration test that calls every tool over stdio
cargo clippy --all-targets -- -D warnings
cargo fmt
```

Rebuild after engine changes: the engine is a path dependency, as in the
backend.

## Not yet (phase 2 of #202)

A remote Streamable-HTTP endpoint with OAuth, so Claude.ai can act as the
player: list and save their warriors, and queue for unrated matches. It
never gets rated matchmaking without an explicit decision.
