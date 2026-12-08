//! wasm-bindgen public API for the Core War engine.
//!
//! This module is only compiled on the `wasm32` target (`#[cfg(target_arch =
//! "wasm32")]` in `lib.rs`). It provides thin wrapper types that adapt the
//! native Rust API (`MatchState`, `ParsedWarrior`, etc.) for consumption from
//! JavaScript / TypeScript via wasm-pack.
//!
//! ## Design principles
//!
//! - **Thin wrappers, no duplicated logic.** Every method delegates to the
//!   inner Rust type. The wasm layer's job is type adaptation (Rust enums →
//!   integer discriminants, `Result<T, ParseError>` → `Result<T, JsValue>`,
//!   slices → `Vec<u8>` / `Vec<u32>` for typed-array transfer), not
//!   business logic.
//!
//! - **JS-friendly naming.** Rust methods are `snake_case`; the JS-facing
//!   exports use `camelCase` via `#[wasm_bindgen(js_name = "...")]`.
//!
//! - **Bulk reads for the visualizer.** Individual cell reads across the
//!   wasm boundary (8000 calls per frame at 60fps) would be too slow.
//!   `core_ownership()` returns a `Uint8Array` of cell owners (one per
//!   cell) for the grid's render path; the single-cell getters serve the
//!   tooltip and inspector, which only read the cell under inspection.
//!
//! ## JS usage example
//!
//! ```js
//! import init, { parseWarrior, MatchState } from 'core-war-engine';
//!
//! await init();
//!
//! const w1 = parseWarrior(source1);
//! const w2 = parseWarrior(source2);
//!
//! const match = new MatchState(8000, 80000);
//! match.loadWarrior(0, w1, 0);
//! match.loadWarrior(1, w2, 4000);
//!
//! // Game loop
//! function tick() {
//!     match.stepN(100);
//!     if (match.resultCode() !== 0) { /* handle end */ return; }
//!     const owners = match.coreOwnership(); // Uint8Array(8000)
//!     renderGrid(owners);
//!     requestAnimationFrame(tick);
//! }
//! tick();
//! ```

use wasm_bindgen::prelude::*;

use crate::bench;
use crate::config::{MatchConfig, Placement, Preset};
use crate::evolve;
use crate::parser::ParsedWarrior;
use crate::vm::{MatchResult, MatchState};
use crate::Instruction;

/// Largest integer a JS `number` holds exactly (2^53 - 1). Seeds cross the
/// boundary as `number`, so the server only issues seeds up to this value.
const MAX_SAFE_SEED: f64 = 9_007_199_254_740_991.0;

/// A seed from JS: a non-negative integer no larger than
/// `Number.MAX_SAFE_INTEGER`, so it survives the trip through a JS `number`.
fn js_seed(seed: f64) -> Result<u64, JsValue> {
    if !(seed.fract() == 0.0 && (0.0..=MAX_SAFE_SEED).contains(&seed)) {
        return Err(JsValue::from_str(
            "seed must be an integer between 0 and Number.MAX_SAFE_INTEGER",
        ));
    }
    Ok(seed as u64)
}

// ─── Free functions ─────────────────────────────────────────────────

/// Returns the engine crate version string.
#[wasm_bindgen(js_name = "engineVersion")]
pub fn engine_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

/// Parse a Redcode warrior from text source. Throws a JS error string on
/// parse failure (the error message includes the line number and a
/// description of the problem).
#[wasm_bindgen(js_name = "parseWarrior")]
pub fn parse_warrior(source: &str) -> Result<WasmParsedWarrior, JsValue> {
    crate::parse_warrior(source)
        .map(|pw| WasmParsedWarrior { inner: pw })
        .map_err(|e| JsValue::from_str(&e.to_string()))
}

/// Machine ids of every ruleset preset, smallest core first
/// (`["nano", "tiny", "standard", "big"]`).
#[wasm_bindgen(js_name = "presetIds")]
pub fn preset_ids() -> Vec<String> {
    Preset::ALL.iter().map(|p| p.id().to_string()).collect()
}

// ─── MatchConfig wrapper ────────────────────────────────────────────

/// A battle ruleset. Only named presets can be constructed (rulesets are
/// presets-only by design, so the server never sees arbitrary sizes); the
/// placement mode is the one thing callers choose.
///
/// ```js
/// const config = MatchConfig.preset("tiny");
/// config.setRandomPlacement(12345);
/// const positions = config.positions(2); // Uint32Array, throws if impossible
/// const match = MatchState.withConfig(config);
/// match.loadWarrior(0, w0, positions[0]);
/// match.loadWarrior(1, w1, positions[1]);
/// ```
#[wasm_bindgen(js_name = "MatchConfig")]
pub struct WasmMatchConfig {
    inner: MatchConfig,
}

#[wasm_bindgen(js_class = "MatchConfig")]
impl WasmMatchConfig {
    /// The ruleset for a preset id (see `presetIds()`), with fixed
    /// placement. Throws on an unknown id.
    pub fn preset(id: &str) -> Result<WasmMatchConfig, JsValue> {
        Preset::from_id(id)
            .map(|p| WasmMatchConfig { inner: p.config() })
            .ok_or_else(|| JsValue::from_str(&format!("unknown ruleset preset: {id}")))
    }

    /// Human-readable label for a preset id, or `undefined` if unknown.
    #[wasm_bindgen(js_name = "presetLabel")]
    pub fn preset_label(id: &str) -> Option<String> {
        Preset::from_id(id).map(|p| p.label().to_string())
    }

    #[wasm_bindgen(getter, js_name = "coreSize")]
    pub fn core_size(&self) -> usize {
        self.inner.core_size
    }

    #[wasm_bindgen(getter, js_name = "maxSteps")]
    pub fn max_steps(&self) -> f64 {
        self.inner.max_steps as f64
    }

    #[wasm_bindgen(getter, js_name = "maxLength")]
    pub fn max_length(&self) -> usize {
        self.inner.max_length
    }

    #[wasm_bindgen(getter, js_name = "minDistance")]
    pub fn min_distance(&self) -> usize {
        self.inner.min_distance
    }

    #[wasm_bindgen(getter, js_name = "maxProcesses")]
    pub fn max_processes(&self) -> usize {
        self.inner.max_processes
    }

    /// Place warriors at 0 and `coreSize / 2` (the default).
    #[wasm_bindgen(js_name = "setFixedPlacement")]
    pub fn set_fixed_placement(&mut self) {
        self.inner.placement = Placement::Fixed;
    }

    /// Place warriors pMARS-style from `seed`. The seed must be a
    /// non-negative integer no larger than `Number.MAX_SAFE_INTEGER`, so it
    /// survives the trip through a JS `number` unchanged. Throws otherwise.
    #[wasm_bindgen(js_name = "setRandomPlacement")]
    pub fn set_random_placement(&mut self, seed: f64) -> Result<(), JsValue> {
        self.inner.placement = Placement::Random {
            seed: js_seed(seed)?,
        };
        Ok(())
    }

    /// Place warriors at exactly these addresses (sandbox only). Validated
    /// when `positions()` is called.
    #[wasm_bindgen(js_name = "setExplicitPlacement")]
    pub fn set_explicit_placement(&mut self, positions: Vec<u32>) {
        self.inner.placement =
            Placement::Explicit(positions.into_iter().map(|p| p as usize).collect());
    }

    /// Resolve the load address of each of `warriors` warriors as a
    /// `Uint32Array`. Throws (an error string) if the placement is
    /// impossible or breaks the minimum distance.
    pub fn positions(&self, warriors: usize) -> Result<Vec<u32>, JsValue> {
        self.inner
            .positions(warriors)
            .map(|ps| ps.into_iter().map(|p| p as u32).collect())
            .map_err(|e| JsValue::from_str(&e.to_string()))
    }
}

// ─── ParsedWarrior wrapper ──────────────────────────────────────────

/// A warrior loaded from text source. Exposes metadata and instruction
/// count; the instructions themselves are not individually accessible
/// from JS — they're consumed in bulk via `MatchState.loadWarrior`.
#[wasm_bindgen(js_name = "ParsedWarrior")]
pub struct WasmParsedWarrior {
    inner: ParsedWarrior,
}

#[wasm_bindgen(js_class = "ParsedWarrior")]
impl WasmParsedWarrior {
    /// The warrior's name from a `;name` metadata comment, or `undefined`.
    pub fn name(&self) -> Option<String> {
        self.inner.name().map(|s| s.to_string())
    }

    /// The warrior's author from an `;author` metadata comment, or `undefined`.
    pub fn author(&self) -> Option<String> {
        self.inner.author().map(|s| s.to_string())
    }

    /// The offset within the warrior's instruction array where execution
    /// begins (set by `ORG` or `END` in the source).
    #[wasm_bindgen(js_name = "startOffset")]
    pub fn start_offset(&self) -> usize {
        self.inner.start_offset()
    }

    /// How many instructions this warrior contains.
    #[wasm_bindgen(js_name = "instructionCount")]
    pub fn instruction_count(&self) -> usize {
        self.inner.instructions().len()
    }

    /// The warrior as fully explicit Redcode (`MOV.I $0, $1`, numbers in
    /// place of labels) that parses back to the same warrior.
    #[wasm_bindgen(js_name = "toRedcode")]
    pub fn to_redcode(&self) -> String {
        self.inner.to_redcode()
    }
}

// ─── MatchState wrapper ─────────────────────────────────────────────

/// Full state of an in-progress battle, exposed to JavaScript.
///
/// Construct with `new MatchState(coreSize, maxSteps)`, load warriors with
/// `loadWarrior`, advance with `step` or `stepN`, read results with
/// `resultCode` / `resultWinnerId`, and read core state with `coreOwnership`
/// or the single-cell getters.
#[wasm_bindgen(js_name = "MatchState")]
pub struct WasmMatchState {
    inner: MatchState,
}

impl WasmMatchState {
    /// The instruction at `addr`, for the single-cell getters below.
    fn cell(&self, addr: usize) -> Instruction {
        self.inner.core().get(addr as i32)
    }
}

#[wasm_bindgen(js_class = "MatchState")]
impl WasmMatchState {
    /// Create a new match with the given core size and step limit.
    /// `max_steps` is `f64` at the wasm boundary so JS callers use plain
    /// `number` instead of `BigInt`. `f64` has 53 bits of exact integer
    /// precision — enough for any realistic step count — while the
    /// internal engine keeps `u64` for full range.
    #[wasm_bindgen(constructor)]
    pub fn new(core_size: usize, max_steps: f64) -> Self {
        Self {
            inner: MatchState::new(core_size, max_steps as u64),
        }
    }

    /// Create an empty match under a ruleset: core size, step limit,
    /// process cap and maximum warrior length come from `config`. Load
    /// warriors at `config.positions(n)`. `loadWarrior` then throws for a
    /// warrior longer than the ruleset's `maxLength`.
    #[wasm_bindgen(js_name = "withConfig")]
    pub fn with_config(config: &WasmMatchConfig) -> Self {
        Self {
            inner: MatchState::with_config(&config.inner),
        }
    }

    /// Load a parsed warrior into core at `baseAddress` and register it
    /// in the match with the given `id`. The warrior's instructions are
    /// written sequentially starting at `baseAddress`, and its first
    /// process starts at `baseAddress + warrior.startOffset()`.
    /// Throws (an error string) if `id` is out of range or already loaded,
    /// or the warrior exceeds the ruleset's maximum length.
    #[wasm_bindgen(js_name = "loadWarrior")]
    pub fn load_warrior(
        &mut self,
        id: usize,
        warrior: &WasmParsedWarrior,
        base_address: usize,
    ) -> Result<(), JsValue> {
        self.inner
            .load_warrior(id, &warrior.inner, base_address)
            .map_err(|e| JsValue::from_str(&e.to_string()))
    }

    /// Advance the simulation by one process-step. Returns `true` if the
    /// match is still in progress, `false` if it's over (all warriors dead
    /// or step limit reached).
    pub fn step(&mut self) -> bool {
        self.inner.step()
    }

    /// Advance the simulation by up to `n` process-steps. Returns the
    /// number of steps actually executed (may be less than `n` if the
    /// match ends before `n` is reached). Use this instead of calling
    /// `step()` in a JS loop to avoid N individual wasm boundary crossings.
    #[wasm_bindgen(js_name = "stepN")]
    pub fn step_n(&mut self, n: u32) -> u32 {
        let mut executed = 0u32;
        for _ in 0..n {
            if !self.inner.step() {
                break;
            }
            executed += 1;
        }
        executed
    }

    /// Number of process-steps that have been executed so far.
    pub fn steps(&self) -> f64 {
        self.inner.steps() as f64
    }

    /// The configured step limit for this match.
    #[wasm_bindgen(js_name = "maxSteps")]
    pub fn max_steps(&self) -> f64 {
        self.inner.max_steps() as f64
    }

    /// The size of the core memory array (number of cells).
    #[wasm_bindgen(js_name = "coreSize")]
    pub fn core_size(&self) -> usize {
        self.inner.core().size()
    }

    // ── Match result ────────────────────────────────────────────────

    /// The match result as an integer discriminant:
    ///   0 = Ongoing, 1 = Victory, 2 = Tie, 3 = AllDead.
    ///
    /// Use `resultWinnerId()` to get the winner when the code is 1.
    #[wasm_bindgen(js_name = "resultCode")]
    pub fn result_code(&self) -> u8 {
        match self.inner.result() {
            MatchResult::Ongoing => 0,
            MatchResult::Victory { .. } => 1,
            MatchResult::Tie => 2,
            MatchResult::AllDead => 3,
        }
    }

    /// The id of the winning warrior, or -1 if there is no winner.
    #[wasm_bindgen(js_name = "resultWinnerId")]
    pub fn result_winner_id(&self) -> i32 {
        match self.inner.result() {
            MatchResult::Victory { winner_id } => winner_id as i32,
            _ => -1,
        }
    }

    // ── Warrior queries ─────────────────────────────────────────────

    /// How many warriors are loaded in this match.
    #[wasm_bindgen(js_name = "warriorCount")]
    pub fn warrior_count(&self) -> usize {
        self.inner.warriors().len()
    }

    /// Whether the warrior at the given index is still alive.
    #[wasm_bindgen(js_name = "warriorIsAlive")]
    pub fn warrior_is_alive(&self, idx: usize) -> bool {
        self.inner.warriors().get(idx).is_some_and(|w| w.is_alive())
    }

    /// How many processes the warrior at the given index has.
    #[wasm_bindgen(js_name = "warriorProcessCount")]
    pub fn warrior_process_count(&self, idx: usize) -> usize {
        self.inner
            .warriors()
            .get(idx)
            .map_or(0, |w| w.process_count())
    }

    /// The id of the warrior at the given index.
    #[wasm_bindgen(js_name = "warriorId")]
    pub fn warrior_id(&self, idx: usize) -> usize {
        self.inner.warriors().get(idx).map_or(0, |w| w.id())
    }

    /// The PCs of all processes for the warrior at the given index, as a
    /// `Uint32Array`. Returns an empty array if the index is out of bounds
    /// or the warrior is dead.
    #[wasm_bindgen(js_name = "warriorProcessPcs")]
    pub fn warrior_process_pcs(&self, idx: usize) -> Vec<u32> {
        self.inner
            .warriors()
            .get(idx)
            .map(|w| w.process_pcs().map(|pc| pc as u32).collect())
            .unwrap_or_default()
    }

    // ── Single cell read (for tooltip / inspector) ──────────────────

    /// The opcode of the cell at the given address, as a `u8` discriminant.
    /// See the Opcode enum docs for the mapping (Dat=0, Mov=1, ..., Nop=15).
    #[wasm_bindgen(js_name = "cellOpcode")]
    pub fn cell_opcode(&self, addr: usize) -> u8 {
        self.cell(addr).opcode as u8
    }

    /// The modifier of the cell at the given address, as a `u8` (A=0 .. I=6).
    #[wasm_bindgen(js_name = "cellModifier")]
    pub fn cell_modifier(&self, addr: usize) -> u8 {
        self.cell(addr).modifier as u8
    }

    /// The A-operand addressing mode, as a `u8` (Immediate=0 .. BPostincrement=7).
    #[wasm_bindgen(js_name = "cellAMode")]
    pub fn cell_a_mode(&self, addr: usize) -> u8 {
        self.cell(addr).a.mode as u8
    }

    /// The A-operand value (signed integer).
    #[wasm_bindgen(js_name = "cellAValue")]
    pub fn cell_a_value(&self, addr: usize) -> i32 {
        self.cell(addr).a.value
    }

    /// The B-operand addressing mode, as a `u8`.
    #[wasm_bindgen(js_name = "cellBMode")]
    pub fn cell_b_mode(&self, addr: usize) -> u8 {
        self.cell(addr).b.mode as u8
    }

    /// The B-operand value (signed integer).
    #[wasm_bindgen(js_name = "cellBValue")]
    pub fn cell_b_value(&self, addr: usize) -> i32 {
        self.cell(addr).b.value
    }

    /// Which warrior last wrote the cell: 0 = unowned, 1 = warrior 0,
    /// 2 = warrior 1, etc. (same values as `coreOwnership`).
    #[wasm_bindgen(js_name = "cellOwner")]
    pub fn cell_owner(&self, addr: usize) -> u8 {
        self.inner.core().owner(addr as i32)
    }

    // ── Bulk core reads for the visualizer ──────────────────────────

    /// A `Uint8Array` of cell ownership values, one per cell, in address
    /// order. Values: 0 = unowned (no warrior has written here),
    /// 1 = warrior 0, 2 = warrior 1, etc.
    ///
    /// This is the primary coloring signal for the visualizer — standard
    /// Core War displays color cells by which warrior last wrote to them,
    /// not by what opcode they contain.
    #[wasm_bindgen(js_name = "coreOwnership")]
    pub fn core_ownership(&self) -> Vec<u8> {
        let core = self.inner.core();
        let size = core.size();
        (0..size).map(|i| core.owner(i as i32)).collect()
    }
}

// ── Benchmark rounds (#199) ─────────────────────────────────────────

/// Plays rounds `start .. start + count` of `a` against `b` under
/// `config`'s ruleset (its placement mode is ignored: every round uses its
/// own seeded random placement) and returns `[wins, ties, losses]` from
/// `a`'s side. Split a run across workers by round ranges: the pieces add
/// up to exactly the whole run. Throws on a bad seed or if a warrior can't
/// be loaded (e.g. longer than the ruleset allows).
#[wasm_bindgen(js_name = "runRounds")]
pub fn run_rounds(
    config: &WasmMatchConfig,
    a: &WasmParsedWarrior,
    b: &WasmParsedWarrior,
    seed: f64,
    start: f64,
    count: f64,
) -> Result<Vec<u32>, JsValue> {
    let (start, count) = (js_round(start, "start")?, js_round(count, "count")?);
    let r = bench::run_rounds_range(
        &config.inner,
        &a.inner,
        &b.inner,
        js_seed(seed)?,
        start,
        count,
    )
    .map_err(|e| JsValue::from_str(&e.to_string()))?;
    Ok(vec![r.wins, r.ties, r.losses])
}

/// The placement seed of round `round` in a run with base `seed`, to replay
/// that round on the Battle page (with `MatchConfig.setRandomPlacement`).
#[wasm_bindgen(js_name = "roundSeed")]
pub fn round_seed(seed: f64, round: f64) -> Result<f64, JsValue> {
    Ok(bench::round_setup(js_seed(seed)?, js_round(round, "round")?).seed as f64)
}

/// Whether `a` moves first (seat 0) in round `round`; otherwise `b` does.
#[wasm_bindgen(js_name = "roundAFirst")]
pub fn round_a_first(round: f64) -> Result<bool, JsValue> {
    Ok(bench::round_setup(0, js_round(round, "round")?).a_first)
}

/// A round index or count from JS. Taken as `f64` and checked, because
/// wasm-bindgen's `u32` conversion wraps: a stray `-1` would become 4
/// billion rounds.
fn js_round(v: f64, what: &str) -> Result<u32, JsValue> {
    if v.fract() == 0.0 && (0.0..=f64::from(u32::MAX)).contains(&v) {
        Ok(v as u32)
    } else {
        Err(JsValue::from_str(&format!(
            "{what} must be an integer between 0 and {}",
            u32::MAX
        )))
    }
}

// ─── Evolution (#200) ───────────────────────────────────────────────

/// Largest population the wasm API will build: well past any useful
/// browser run, small enough that a stray number can't exhaust memory.
const MAX_POPULATION: u32 = 10_000;

/// The first generation as Redcode sources: `size` random warriors, or,
/// given `fromSource`, that warrior (fitted to the ruleset) plus mutants.
#[wasm_bindgen(js_name = "evolveInitial")]
pub fn evolve_initial(
    config: &WasmMatchConfig,
    size: f64,
    seed: f64,
    from_source: Option<String>,
) -> Result<Vec<String>, JsValue> {
    let size = js_round(size, "size")?;
    if size == 0 || size > MAX_POPULATION {
        return Err(JsValue::from_str(&format!(
            "population size must be between 1 and {MAX_POPULATION}"
        )));
    }
    let from = from_source
        .map(|s| crate::parse_warrior(&s))
        .transpose()
        .map_err(|e| JsValue::from_str(&format!("starting warrior: {e}")))?;
    let pop =
        evolve::initial_population(&config.inner, size as usize, js_seed(seed)?, from.as_ref());
    Ok(pop.iter().map(ParsedWarrior::to_redcode).collect())
}

/// The next generation as Redcode sources. `fitness[i]` scores
/// `sources[i]` (higher is better); the `elite` best come first, unchanged.
#[allow(clippy::too_many_arguments)]
#[wasm_bindgen(js_name = "evolveNext")]
pub fn evolve_next(
    config: &WasmMatchConfig,
    sources: Vec<String>,
    fitness: Vec<f64>,
    seed: f64,
    elite: f64,
    tournament: f64,
    mutation_rate: f64,
    crossover_rate: f64,
) -> Result<Vec<String>, JsValue> {
    let population = sources
        .iter()
        .enumerate()
        .map(|(i, s)| {
            crate::parse_warrior(s).map_err(|e| JsValue::from_str(&format!("warrior {i}: {e}")))
        })
        .collect::<Result<Vec<_>, _>>()?;
    let params = evolve::EvolveParams {
        elite: js_round(elite, "elite")? as usize,
        tournament: js_round(tournament, "tournament")? as usize,
        mutation_rate,
        crossover_rate,
    };
    let next = evolve::next_generation(
        &population,
        &fitness,
        &params,
        &config.inner,
        js_seed(seed)?,
    )
    .map_err(|e| JsValue::from_str(&e.to_string()))?;
    Ok(next.iter().map(ParsedWarrior::to_redcode).collect())
}
