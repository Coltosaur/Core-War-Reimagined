# Core War Reimagined

A modernized web rebuild of the 1984 programming game **Core War**. Players write warriors in **Redcode**, an assembly-like language, and battle them inside **MARS** (Memory Array Redcode Simulator) — a virtual machine implemented in Rust and compiled to WebAssembly so it runs at near-native speed directly in the browser.

The engine implements the **complete ICWS '94 specification**: all 16 opcodes, all 8 addressing modes, all 7 modifiers, and a full Redcode parser with labels, EQU macros, and arithmetic expressions.

## Architecture

```
engine/       Rust crate → WebAssembly (runs in the browser, not the server)
frontend/     React 18 + TypeScript + Vite (imports the Wasm module)
backend/      Rust (axum + socketioxide + tokio) API server
```

- The **engine** compiles to Wasm via `wasm-pack` and is imported by the frontend as a JS module. It handles parsing, simulation, and state queries entirely client-side.
- The **frontend** provides a Monaco-based Redcode editor, a battle visualizer, annotated classic warriors, and a learning page.
- The **backend** handles auth (JWT + Argon2, cookie-based), warrior persistence, matchmaking, leaderboards, and server-side match validation. Live matchmaking uses Socket.IO for real-time queue and battle events. The engine is a native Rust crate dependency for server-side battle validation.

## Prerequisites

Install the following before setting up the project:

| Tool | Version | Install |
|------|---------|---------|
| **Rust** (stable) | latest | [rustup.rs](https://rustup.rs) |
| **wasm32 target** | — | `rustup target add wasm32-unknown-unknown` |
| **wasm-pack** | 0.13+ | `cargo install wasm-pack` |
| **Node.js** | 20.19+ or 22.12+ | [nvm](https://github.com/nvm-sh/nvm) recommended (Vite 8 dropped Node 18 support) |
| **npm** | 10+ | Bundled with Node.js 20+ |
| **Docker** | 20+ | [Docker Desktop](https://www.docker.com/products/docker-desktop/) or Rancher Desktop |
| **Docker Compose** | v2+ | Bundled with Docker Desktop |

Optional but recommended:

| Tool | Purpose | Install |
|------|---------|---------|
| **cargo-watch** | Auto-rebuild on file changes | `cargo install cargo-watch` |
| **cargo-audit** | Supply-chain advisory checks (matches CI's `audit` job; cadence in `deploy/README.md` §13) | `cargo install cargo-audit --locked` |

## Getting Started

### 1. Clone the repo

```bash
git clone https://github.com/Coltosaur/Core-War-Reimagined.git
cd Core-War-Reimagined
```

### 2. Start Postgres and Redis

```bash
docker compose up -d
```

This starts PostgreSQL 16 on port `5432` and Redis 7 on port `6379` with default credentials (`corewar`/`corewar`/`corewar`).

### 3. Set up the backend environment

Copy the example env file and adjust as needed:

```bash
cp backend/.env.example backend/.env
```

At a minimum, replace `JWT_SECRET` with a strong random value (must be at least 32 bytes). The backend will refuse to start if it's missing or too short. The defaults match the Docker Compose services above.

### 4. Build the Wasm engine

```bash
cd engine
wasm-pack build --target web
cd ..
```

This must be done **before** `npm install` in the frontend — the frontend depends on the Wasm package output at `engine/pkg/`.

### 5. Install frontend dependencies

```bash
cd frontend
npm install
cd ..
```

### 6. Start the backend

```bash
cd backend
cargo run --bin core-war-migrate   # first run, and whenever backend/migrations/ changes
cargo run
```

The backend does not migrate by itself: it checks the schema at startup and refuses to run against one that is behind (`database schema is behind this binary`). Then you should see:

```
INFO core_war_backend::db: connected to postgres
INFO core_war_backend: schema verified
INFO core_war_backend: listening on 0.0.0.0:3001
```

### 7. Start the frontend dev server

In a separate terminal:

```bash
cd frontend
npm run dev
```

The frontend is now available at [http://localhost:5173](http://localhost:5173).

## Running Tests

### Engine tests

The engine has both unit tests (in `vm.rs` and `parser.rs`) and integration tests (in `engine/tests/`) that load `.red` warrior files through the parser:

```bash
cd engine
cargo test
```

### Backend tests

Unit tests (config, middleware, error handling) run without external dependencies. Integration tests (`backend/tests/`) require a running Postgres instance (the `docker compose up` from step 2):

```bash
cd backend
cargo test
```

### Smoke-testing the backend

`frontend/scripts/test-backend.mjs` hits `/health` and opens a Socket.IO connection to verify both transports end-to-end:

```bash
# (with the backend running)
node frontend/scripts/test-backend.mjs
```

Exits 0 on success, 1 on failure.

### Frontend tests

```bash
cd frontend
npm test
```

### Running all tests

From the repo root:

```bash
(cd engine && cargo test) && (cd backend && cargo test) && (cd frontend && npm test)
```

## Development Workflow

For active development, run these four processes in separate terminals:

| Terminal | Directory | Command | Purpose |
|----------|-----------|---------|---------|
| 1 | repo root | `docker compose up` | Postgres + Redis |
| 2 | `engine/` | `cargo watch -s 'wasm-pack build --target web'` | Auto-rebuild Wasm on Rust changes |
| 3 | `backend/` | `cargo watch -x run` | Auto-restart backend on Rust changes |
| 4 | `frontend/` | `npm run dev` | Vite dev server with HMR |

After engine Rust changes, you need to run `npm install` in `frontend/` to pick up the new Wasm output (the `file:` dependency is a copy, not a live symlink).

## Production Builds

```bash
# Engine (optimized for size)
cd engine && wasm-pack build --target web --release

# Frontend (outputs to frontend/dist/)
cd frontend && npm run build

# Backend
cd backend && cargo build --release
# Binary at backend/target/release/core-war-backend
```

## Rated matches

Rated matches use the Standard ruleset with a random, seeded placement (#198): each match draws a placement seed, so warriors start at varying distances and the seed is stored for replays. Ratings earned before #198 came from fixed placement (warriors always at 0 and core/2), so older Elo history is not strictly comparable with newer results.

## Deployment

The backend ships as a Docker image and runs on a DigitalOcean droplet behind Caddy. The frontend is hosted on Cloudflare Pages. Two runbooks cover the two halves:

- [`deploy/README.md`](deploy/README.md) — VPS bootstrap + manual backend deploy
- [`deploy/cloudflare-pages.md`](deploy/cloudflare-pages.md) — frontend (static + Wasm) on Cloudflare Pages

`docker-compose.prod.yml` at the repo root is the production-mirror stack you can run locally to verify backend changes before deploying.

```bash
# Push a fresh build to the droplet (from your laptop, after configuring
# .env.production on the droplet — see deploy/README.md)
./deploy/deploy.sh user@droplet-ip
```

## Linting and Formatting

```bash
# Rust (works in both engine/ and backend/)
cargo fmt
cargo clippy --all-targets -- -D warnings

# Frontend (from frontend/)
npm run lint       # ESLint
npm run format     # Prettier
npm test           # Vitest (single run)
npm run test:watch # Vitest (watch mode)
```

## Playwright MCP (Browser Testing with Claude Code)

The repo includes a `.mcp.json.example` template for configuring the [Playwright MCP server](https://github.com/anthropics/mcp-playwright), which lets Claude Code launch a headless browser, navigate pages, interact with UI elements, and take accessibility snapshots of the running frontend.

### Setup

1. Install Playwright and its browsers:

```bash
npx playwright install chromium
```

2. Find the installed Chromium path:

```bash
ls ~/.cache/ms-playwright/
```

3. Copy the example and fill in your local Chromium path:

```bash
cp .mcp.json.example .mcp.json
```

Edit `.mcp.json` and replace `<path-to-chromium>` with the path found in step 2. The `.mcp.json` file is gitignored since it contains machine-specific paths.

### Usage

With the frontend dev server running (`npm run dev` in `frontend/`), Claude Code can use Playwright MCP tools to navigate to `http://localhost:5173`, click through pages, fill inputs, and verify UI state — useful for smoke-testing after refactors or visually verifying new features.

Runtime artifacts are written to `.playwright-mcp/` (gitignored).

## License

See [LICENSE](LICENSE) for details.
