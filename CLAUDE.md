# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

A modernized web rebuild of the 1984 programming game **Core War**. Players write **Redcode** warriors that battle inside **MARS** (Memory Array Redcode Simulator), a virtual machine implemented in Rust and compiled to WebAssembly.

The engine implements the **complete ICWS '94 opcode and addressing-mode set** with a full Redcode parser. The frontend provides a Monaco editor, battle visualizer, annotated classic warriors, a learning page, matchmaking lobby, leaderboard, and user profiles. The backend handles JWT + Argon2 auth, warrior CRUD, server-side match validation, matchmaking over Socket.IO, and Elo-based leaderboards — all backed by Postgres with sqlx migrations.

**Engine implementation status (see `engine/src/vm.rs`):**
- **All 16 ICWS '94 opcodes** implemented: `DAT`, `MOV`, `ADD`, `SUB`, `MUL`, `DIV`, `MOD`, `JMP`, `JMZ`, `JMN`, `DJN`, `SPL`, `SEQ`, `SNE`, `SLT`, `NOP`.
- **All 8 ICWS '94 addressing modes** implemented: `Immediate`, `Direct`, `AIndirect`, `BIndirect`, `APredecrement`, `BPredecrement`, `APostincrement`, `BPostincrement`.
- The opcode and addressing-mode matches in `execute()` and `resolve()` are both **exhaustive** (no catch-all arm). Adding a new variant to either enum will fail to build until it's handled — this is deliberate, and replaced the earlier "panic on unimplemented" catch-all now that nothing is unimplemented.
- Modifiers for `MOV` / `ADD` / `SUB` / `MUL` / `DIV` / `MOD`: all seven (`A`, `B`, `AB`, `BA`, `F`, `X`, `I`) via the shared `arithmetic_op` + `modifier_field_pairs` helpers. The five arithmetic opcodes share a single closure-driven helper so each match arm is essentially `arithmetic_op(..., |d, s| Some(d OP s))`.
- Modifiers for `DJN` / `JMZ` / `JMN`: **all seven**. `.F`/`.X`/`.I` operate on both fields — DJN decrements both and jumps if either is nonzero; JMZ jumps only when both are zero; JMN jumps when either is nonzero.
- Modifiers for `SEQ` / `SNE`: **all seven**. `.F` requires both field-pairs to match/differ; `.X` uses cross-field pairing; `.I` is whole-instruction equality. SNE uses OR (skip if ANY pair differs), the De Morgan inverse of SEQ's AND.
- Modifiers for `SLT`: **all seven**. `.F`/`.I` require both pairs to satisfy `<`; `.X` uses cross-field pairing. `.I` is treated as `.F` (no ordering defined for full instructions).
- **No `unimplemented!()` calls remain in the engine.** Every opcode × modifier × addressing-mode combination is handled.
- The opcode `Seq` was renamed from the older `Cmp` (ICWS '88 name) to align with ICWS '94. There is no longer an `Opcode::Cmp` variant.
- `SEQ` / `SNE` / `SLT` introduce the **skip-next-instruction** primitive — a conditional that advances PC by 2 instead of 1, distinct from a JMP because there's no target operand.
- `DIV` and `MOD` introduce the **only opcode-internal failure mode**: a divide-by-zero kills the executing process exactly as if it had executed a `DAT`. Implemented by having `arithmetic_op`'s closure return `Option<i32>` — `None` aborts the operation without writing back, and the opcode arm skips enqueueing the next PC.
- The four side-effecting addressing modes (`{ } < >`) all share the same shape: read the intermediate cell, mutate the selected field (decrement before address calc OR increment after), write the intermediate back. This is why `resolve()` takes `&mut Core` rather than `&Core`.
- **Process count limit:** `MatchState` has a `max_processes` field (default 8000, configurable via `set_max_processes`). SPL silently refuses to spawn a new process when the warrior is at the limit — the continuing process still runs.
- **Warrior id limit:** ids must be below `MAX_WARRIORS` (255) and unique within a match, because cell owners are `u8` with 0 = unowned (owner = id + 1). `add_warrior` / `load_warrior` return `Result<(), WarriorLoadError>` (`IdOutOfRange` / `DuplicateId`) and reject before touching core; the wasm `loadWarrior` throws. Executor writes are attributed by warrior **id**, not list position.

**Rulesets and placement (`engine/src/config.rs`, #196):** `MatchConfig` holds `core_size`, `max_steps`, `max_length`, `min_distance`, `max_processes` and a `Placement` (`Fixed` = legacy `i * core_size / n`, i.e. 0 and core/2; `Random { seed }` = pMARS semantics, warrior 0 at 0; `Explicit(positions)` = sandbox only). Named `Preset`s (`nano` / `tiny` / `standard` / `big`, ids via `Preset::id`/`from_id`) carry the KOTH hill values; `MatchConfig::default()` is standard '94 with fixed placement. `config.positions(n)` resolves and validates (circular min-distance) every mode. `MatchState::with_config` applies the limits (including `max_length` → `WarriorLoadError::TooLong`; plain `MatchState::new` stays unbounded), and `MatchState::setup(&config, &[&w0, &w1])` places + loads in one call, returning the positions. Random placement uses an in-crate `SplitMix64` (no `rand`) so native and wasm agree; a test pins seed 42 → `[0, 6980]` under standard — never change the algorithm, persisted seeds depend on it. `max_steps` keeps the engine's process-step semantics (the presets reuse the hill's cycle count as the step limit). wasm: `presetIds()`, `MatchConfig.preset(id)` (+ `setRandomPlacement(seed)` with seed ≤ 2^53-1, `setExplicitPlacement`, `positions(n)`), `MatchState.withConfig(config)`.

**Benchmark rounds (`engine/src/bench.rs`, #199):** `run_rounds(config, a, b, rounds, seed)` plays `a` vs `b` headlessly and returns `RoundsResult { wins, ties, losses }` from `a`'s side (`score()` = 3/1/0; `AllDead` counts as a tie). Round `r` is fully determined by `round_setup(seed, r)`: placement seed = the r-th SplitMix64 output from `seed`, masked to 2^53-1 (so the Battle page can replay it), and the first mover alternates (`a` on even rounds). `run_rounds_range(.., start, count)` plays a slice, so worker chunks add up to exactly the whole run. Errors are `BenchError`, which names a bad warrior by **side** (`Side::A` = the benchmarked warrior, `B` = the opponent), never by seat, because seats alternate per round. `round_setup` is O(1) (closed form of the SplitMix64 stream, tested equal). Swapping a and b is not a mirror run (the first mover is relative to `a`), which matters for round-robins (#200). Results for seed 2026 are pinned in `canonical_warriors.rs`; like the placement seed, never change the round-seed derivation. wasm: `runRounds(config, a, b, seed, start, count)` → `[wins, ties, losses]`, `roundSeed(seed, round)`, `roundAFirst(round)`; round/start/count are validated integers in `0..=u32::MAX` (wasm-bindgen's own `u32` conversion would silently wrap `-1`).

Deferred features: multiple warriors per file (`PIN` directive for warrior separation). Load a parsed warrior into a battle via `MatchState::load_warrior(id, &parsed, base_address)`.

**Parser EQU support:** The parser handles `name EQU value` pseudo-ops. EQU defines a text substitution consumed during operand value parsing. EQU names are case-sensitive (like labels), checked before labels in the resolution chain, and do not count as instructions. Duplicate EQU names produce a `DuplicateLabel` error.

**Parser FOR/ROF support:** The parser handles `FOR count` ... `ROF` preprocessor loops. The enclosed lines are repeated `count` times, where `count` accepts any expression resolvable from EQU constants and numeric literals (labels are not available at preprocessor time). Labels inside FOR/ROF blocks are automatically suffixed with `_N` (0-based iteration index) to avoid collisions across iterations. Nested FOR/ROF is supported — suffixes compose (e.g. `_0_1` for iteration 1 of a nested loop inside iteration 0 of an outer loop). FOR/ROF expansion happens as a preprocessor step before the two-pass parse, so the main parser sees only the expanded lines. Error variants: `UnmatchedFor`, `UnmatchedRof`, and `SyntaxError` for invalid counts.

**Parser expression support:** Operand values accept full arithmetic expressions — literals, labels, and EQU identifiers combined with `+ - * / %` (standard precedence) and parenthesized sub-expressions. Unary `+`/`-` work as expected. Labels inside expressions resolve to their PC-relative offset, so `target + 2` means "two past target" and `end - start` is the constant distance between two labels. EQU values are themselves evaluated as expressions, with cycle detection — `a EQU b + 1` + `b EQU a + 1` errors out rather than recursing forever. Division or modulo by zero in an expression is a parse-time `SyntaxError`, separate from the runtime divide-by-zero on the `DIV`/`MOD` opcodes.

The `resolve()` function takes `&mut Core` rather than `&Core` so that addressing modes with side effects (predecrement, postincrement) can mutate the intermediate cell during resolution. All four side-effecting modes (`{ } < >`) follow the same pattern: read the intermediate, mutate the selected field, write back.

**Evolution** (`engine/src/evolve.rs`, #200): genetic operators for warriors, all seeded through `evolve::Rng` (SplitMix64) so runs reproduce and native = wasm. `random_warrior`, `mutate` (per-instruction point mutation at `rate`, insert/delete at `2*rate`, start move at `rate`), `crossover` (one-point, prefix of a + suffix of b), `initial_population(config, size, seed, from)` (random, or `from` + mutants), and `next_generation(pop, fitness, &EvolveParams, config, seed)` (elitism + tournament selection; `EvolveError` on bad input). Every output fits the ruleset: 1..=`max_length` instructions, start inside, values folded to `(-core/2, core/2]`. Fitness is the caller's (the browser uses the #199 worker pool). `ParsedWarrior::new(instructions, start)` / `with_name` build warriors without source. An integration test evolves against Dwarf on Nano with real `run_rounds` fitness and requires improvement. wasm: `evolveInitial(config, size, seed, fromSource?)` and `evolveNext(config, sources, fitness, seed, elite, tournament, mutationRate, crossoverRate)`, both string[] of Redcode in/out; sizes capped at 10,000.

**Serializer** (`engine/src/serialize.rs`, #200): `Display` for `Instruction` (and `Opcode`/`Modifier`/`Operand`) writes fully explicit Redcode (`MOV.I $0, $1`, modifier and both modes always present, so the parser's default-modifier inference never applies), and `ParsedWarrior::to_redcode()` writes a whole warrior (`;name`/`;author` kept on one line, `ORG n` when the start isn't 0). Output parses back to identical instructions: a unit test covers every opcode × modifier × mode × mode, and an integration test every canonical warrior. Labels, comments and expressions are not preserved. `i32::MIN` is written as `(-2147483647-1)` because the parser can't read `-2147483648`. wasm: `ParsedWarrior.toRedcode()`.

**Parser** (`engine/src/parser.rs`): converts Redcode text source into a `ParsedWarrior` (instructions + start offset + name/author metadata) via `parse_warrior(source: &str) -> Result<ParsedWarrior, ParseError>`. Two-pass for forward-label support: pass 1 walks lines and assigns each instruction a sequential offset while building a label → offset map; pass 2 parses operand bodies and resolves labels to relative offsets. Implements default modifier inference per ICWS '94 §A.2.1, single-operand `DAT`/`NOP` (`DAT x` becomes `DAT #0, x`, so `DAT -1` is `DAT.F #0, $-1`), single-operand jumps (becomes `(operand, $0)`), comments and metadata extraction (`;name`, `;author`), and `ORG` / `END` pseudo-ops. Deferred features: multiple warriors per file (`PIN` directive for warrior separation). Load a parsed warrior into a battle via `MatchState::load_warrior(id, &parsed, base_address)`.

## Engine tests

Two layers, deliberately:

- **Unit tests** in `engine/src/vm.rs` and `engine/src/parser.rs` (`#[cfg(test)] mod tests`). These can see private items and test internal correctness — invariants of `step()`, the side effects in `resolve()`, modifier dispatch tables, parser pass internals. The `vm.rs` tests are also where the canonical warriors live in their hand-built `Instruction`-literal form, which is the source of truth that the parser tests check against.
- **Integration tests** in `engine/tests/canonical_warriors.rs` with `.red` warrior files in `engine/tests/warriors/`. Each `.rs` file in `tests/` is compiled as a *separate binary* that links against `core_war_engine` as a downstream consumer would and can only use items that are `pub use`'d from `lib.rs` — these tests catch any "I forgot to make this public" bugs the in-crate unit tests can't. The convention here is that **none of these tests construct an `Instruction` literal directly**; every warrior, including markers planted into core, comes through `parse_warrior`. That makes the file a clean usage example for the eventual frontend and backend code.

To add a new canonical warrior: drop the `.red` file in `engine/tests/warriors/`, add a `const NAME: &str = include_str!("warriors/name.red");` line at the top of `canonical_warriors.rs`, and write a `#[test]` that loads it via `parse_warrior` and `MatchState::load_warrior`.

`MatchState::result()` returns a `MatchResult` enum (`Ongoing` / `Victory { winner_id }` / `Tie` / `AllDead`) for queries about who's won. It is purely a query — calling `result()` does not stop the simulation, and `step()` will keep executing the surviving warrior even after `Victory` is reported. The `Tie` and `AllDead` variants are kept distinct because they encode different end-state diagnostics (step limit hit vs. mutual death) even though both are "no winner" for scoring purposes.

## Architecture

Three independent components (plus the local-only `mcp/` tool server), **two** deployment services (frontend static + backend API):

```
engine/    Rust crate → Wasm (wasm-bindgen, wasm-pack). NOT a server process.
frontend/  React 18 + TypeScript + Vite. Imports the Wasm module directly.
backend/   Rust (axum + socketioxide + tokio). Postgres via sqlx, Redis via redis-rs.
mcp/       Rust stdio MCP server (rmcp) over the engine: parse/battle/benchmark tools for Claude (#202). Local only, not deployed.
```

**Critical architectural rule:** The Rust engine compiles to Wasm and runs **in the browser** alongside the frontend — it is not a server-side process and is not bundled into the backend container. The backend also depends on the engine as a native Rust crate for server-side match validation (no FFI bridge needed — just a `path` dependency in `Cargo.toml`).

**Backend stack:** Rust binary crate `core-war-backend`. Axum 0.7 for HTTP routing, socketioxide 0.15 for Socket.IO (wire-compatible with the Socket.IO JS client), tower-http for CORS, redis 0.27 (`tokio-comp`, `connection-manager`) for rate limiting and the matchmaking queue, sqlx 0.8 for Postgres (runtime-checked `sqlx::query` calls; no compile-time `query!` macros), jsonwebtoken for JWT auth, argon2 for password hashing, tokio runtime, dotenvy for `.env`, tracing/tracing-subscriber for logging. Entry point: `backend/src/main.rs`.

**Future backend deps (add when first used):** `apalis` (Redis-backed job queue).

**Frontend ↔ Engine:** Frontend imports the wasm-pack output as a JS module (`--target web`). The engine's `wasm` module (`engine/src/wasm.rs`, compiled only on `wasm32`) provides `#[wasm_bindgen]` wrapper types (`MatchState`, `ParsedWarrior`) and free functions (`parseWarrior`, `engineVersion`) that adapt the native Rust API for JS consumption. Key methods:
- `parseWarrior(source)` → `ParsedWarrior` (or throws a JS error string on parse failure)
- `new MatchState(coreSize, maxSteps)` → `MatchState`
- `matchState.loadWarrior(id, warrior, baseAddress)` — bridge from parser to executor
- `matchState.step()` / `matchState.stepN(n)` — advance the simulation (use `stepN` to avoid N individual wasm boundary crossings per frame)
- `matchState.resultCode()` → `0=Ongoing, 1=Victory, 2=Tie, 3=AllDead`; `resultWinnerId()` → winner id or -1
- `matchState.coreOwnership()` → `Uint8Array` of cell owners, one per cell (the PixiJS grid's render path; the grid colors by last writer)
- Individual cell reads: `cellOpcode(addr)`, `cellModifier(addr)`, `cellAMode(addr)`, `cellAValue(addr)`, `cellBMode(addr)`, `cellBValue(addr)`, `cellOwner(addr)` (0 = unowned, else warrior id + 1)
- Warrior queries: `warriorCount()`, `warriorIsAlive(idx)`, `warriorProcessCount(idx)`, `warriorProcessPcs(idx)` → `Uint32Array`

The visualizer plan is PixiJS for the 8000-cell memory grid; code editor is Monaco with custom Redcode syntax. Enums are encoded as `u8` discriminants (all three — `Opcode`, `Modifier`, `AddressMode` — have `#[repr(u8)]` for zero-cost casting).

**Match players are numbered seats (#121):** `matches` holds `outcome` (`win`/`tie`/`all_dead`) + nullable `winner_seat`; each player is a `match_participants` row `(match_id, seat, user_id, warrior_id, rated, rating_before, rating_after)`. There are no red/blue columns. `rated` is mirrored onto participants via a composite FK (`ON UPDATE CASCADE`) so the partial unique index `match_participants_rated_user_once` makes a rated self-match impossible at the DB level. `warrior_id` is `ON DELETE SET NULL` (deleting a warrior keeps its match history). Backend battle code lives in `matches/battle.rs` (`run_battle`, `Outcome`) and persistence in `matches/store.rs`, shared by matchmaking and `POST /api/matches` (body: `{"warrior_ids": [seat0, seat1]}`). Socket `match:*` payloads carry `players[]`, `outcome`, `winner_seat` plus the **legacy red/blue fields for one transition release** (marked in `matchmaking/events.rs`); remove them once every deployed frontend reads `players`. Seat → colour is decided only in the frontend.

**Frontend ↔ Backend:** Socket.IO over WebSockets for live battle streaming, plus REST for auth/leaderboards. CORS is keyed off `FRONTEND_URL` (defaults to `http://localhost:5173`).

## Common commands

Local dev requires four things running in parallel:

```bash
# 1. Postgres + Redis (from repo root)
docker compose up

# 2. Build the Wasm engine (from engine/) — re-run after Rust changes
wasm-pack build --target web
# or: cargo watch -s 'wasm-pack build --target web'

# 3. Frontend dev server (from frontend/) — Vite on http://localhost:5173
npm install   # first time, OR after wasm-pack rebuild
npm run dev
# NOTE: The frontend depends on `core-war-engine` via `"file:../engine/pkg"`.
# You must run `wasm-pack build --target web` in engine/ BEFORE `npm install`
# in frontend/, otherwise npm will fail because `../engine/pkg` doesn't exist.
# After any engine Rust change, re-run wasm-pack and then `npm install` to
# pick up the new wasm output (the file: dep is a copy, not a live symlink).

# 4. Backend API (from backend/) — axum on http://localhost:3001
cargo run --bin core-war-migrate   # after any change to backend/migrations/ (#77)
cargo run                          # refuses to start if the schema is behind
# or with auto-reload (requires cargo-watch — installed globally):
cargo watch -x run
```

### Smoke-testing the backend

`frontend/scripts/test-backend.mjs` is a small Node script that hits `/health` and opens a Socket.IO connection against the backend, verifying both transports end-to-end. Use it any time the backend wiring is in question:

```bash
# (with the backend running)
node frontend/scripts/test-backend.mjs
```

It exits 0 on success, 1 on any failure, and prints the assigned `sid` so you can cross-reference it against the backend's `client connected: <sid>` log line — matching SIDs prove you're talking to the process you think you are (this matters: a stale backend process from a previous session once silently answered this test).

### Playwright MCP (browser testing from Claude Code)

The repo includes a `.mcp.json.example` template for the Playwright MCP server (headless Chromium). Copy it to `.mcp.json` and fill in your local Chromium path. The `.mcp.json` file is gitignored since it contains machine-specific paths.

**First-time setup:**

```bash
# Install Playwright browsers (only needed once)
npx playwright install chromium

# Create local config from template
cp .mcp.json.example .mcp.json
```

After install, update the `--executable-path` in `.mcp.json` to match the installed Chromium path (check `~/.cache/ms-playwright/` for the exact directory).

**Usage:** Start the frontend dev server (`npm run dev` in `frontend/`), then use Playwright MCP tools (`browser_navigate`, `browser_snapshot`, `browser_click`, etc.) to interact with `http://localhost:5173`. Runtime artifacts are written to `.playwright-mcp/` (gitignored).

Frontend production build: `npm run build` (outputs to `frontend/dist/`); preview with `npm run preview`.

Engine release build: `wasm-pack build --target web --release` (uses `opt-level = "s"` for size).

Backend release build: `cargo build --release` from `backend/`. Output binary at `backend/target/release/core-war-backend`.

**Testing:** Engine has unit + integration tests (`cargo test` in `engine/`). The MCP server (`mcp/`, see `mcp/README.md`) has unit tests plus `tests/stdio.rs`, which spawns the real binary and calls every tool over stdio; it uses rmcp 3 without the `chrono` feature. Backend has unit tests and integration tests requiring Postgres (`cargo test` in `backend/`). Frontend uses Vitest + Testing Library (`npm test` in `frontend/`). **Linting/formatting:** `cargo fmt` and `cargo clippy --all-targets -- -D warnings` in both `engine/` and `backend/`. The engine also needs `cargo clippy --target wasm32-unknown-unknown -- -D warnings`, since `wasm.rs` only compiles for wasm32. Frontend has ESLint (`npm run lint`), Prettier (`npm run format`), and a type-check (`npm run typecheck`, i.e. `tsc -b`; `npm run build` runs it first). Vite and Vitest strip types without checking them, so `typecheck` is the only thing that catches type errors. `tsconfig.json` is solution-style: `tsconfig.app.json` covers browser code (DOM types, no Node types), and `tsconfig.node.json` covers `vite.config.ts` plus the files that import `node:*` (`src/deploy/`, `routes.test.ts`, `tokens.test.ts`). A new file that imports `node:*` must be added to the node project's `include` and the app project's `exclude`.

## Environment

- All dev happens inside **WSL2 Ubuntu** on Windows 11. Keep files in the Linux filesystem (`~/dev/...`), never `/mnt/c/...`, for performance and to avoid file-watcher issues with Vite and `cargo watch`.
- Backend reads `backend/.env` via `dotenvy`. Defaults assume Postgres at `localhost:5432` (user/pass/db all `corewar`) and Redis at `localhost:6379`, matching `docker-compose.yml`.
- Backend port is `3001`; frontend dev server is `5173`. Don't change one without updating CORS (`FRONTEND_URL`) and any frontend API base URL.
- **Secrets policy:** `.env` files (`.env`, `.env.local`, `.env.production`, etc.) are off-limits — a `PreToolUse` hook at `.claude/hooks/protect-env.py` blocks Read / Edit / Write / Grep / Bash / NotebookEdit against them. Use the matching `*.example` file (e.g. `backend/.env.example`) to see the schema. This applies to subagents too; there is no workaround, and you should not attempt one.

## Key concepts

- **MARS** — Memory Array Redcode Simulator; the VM battles run inside.
- **Redcode** — assembly-like language warriors are written in.
- **Wasm** — compiled-from-Rust binary that runs client-side in the browser at near-native speed.
