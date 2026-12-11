//! Battle rulesets and warrior placement.
//!
//! A [`MatchConfig`] holds every rule a battle is played under: core size,
//! step limit, maximum warrior length, minimum separation between warriors,
//! per-warrior process cap, and how warriors are placed in core. Named
//! [`Preset`]s match the standard King-of-the-Hill rulesets, so callers that
//! must not accept arbitrary sizes (the backend's rated matches) can deal in
//! preset names only.
//!
//! ## Placement
//!
//! - [`Placement::Fixed`]: the original behaviour. Warrior `i` of `n` loads at
//!   `i * core_size / n`, which for two warriors is `0` and `core_size / 2`.
//!   Every replay recorded before rulesets existed used this.
//! - [`Placement::Random`]: pMARS semantics. Warrior 0 loads at 0 and every
//!   later warrior at a seeded position at least `min_distance` cells (in
//!   both directions around the circular core) from every other warrior.
//! - [`Placement::Explicit`]: caller-chosen positions, validated against
//!   `min_distance`. For sandbox play; rated matches never use it.
//!
//! The random mode uses [`SplitMix64`], implemented here with no
//! dependencies, so the server (native) and the browser (wasm32) compute the
//! **same positions from the same seed**. A unit test pins the output for a
//! fixed seed so the algorithm can't drift silently.
//!
//! ## Step limit semantics
//!
//! `max_steps` counts individual process-steps, exactly like
//! [`MatchState::max_steps`](crate::MatchState::max_steps). pMARS hills
//! count "cycles", where one cycle is one step per living warrior. The
//! presets keep the hill's cycle number as the step limit, which is what the
//! app has always done for the standard ruleset (80,000), so existing
//! replays stay valid.

use std::fmt;

/// The ways a ruleset can be invalid, or a placement impossible.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConfigError {
    /// `core_size` is zero.
    EmptyCore,
    /// `max_length` is zero.
    ZeroMaxLength,
    /// `max_length` is greater than `min_distance`, so two warriors placed
    /// exactly `min_distance` apart could overlap.
    LengthExceedsDistance {
        max_length: usize,
        min_distance: usize,
    },
    /// `max_length` is greater than `core_size`.
    LengthExceedsCore { max_length: usize, core_size: usize },
    /// `max_processes` is zero.
    ZeroProcesses,
    /// No warriors were asked to be placed.
    NoWarriors,
    /// `warriors * min_distance` exceeds `core_size`, so no placement can
    /// keep every pair `min_distance` apart.
    NoRoom {
        warriors: usize,
        min_distance: usize,
        core_size: usize,
    },
    /// `Explicit` placement gave a different number of positions than
    /// there are warriors.
    PositionCountMismatch { expected: usize, got: usize },
    /// An `Explicit` position is outside the core.
    PositionOutOfRange { position: usize, core_size: usize },
    /// Two positions are closer than `min_distance` (circularly).
    TooClose {
        first: usize,
        second: usize,
        min_distance: usize,
    },
    /// Random placement could not find room after its retry budget. Only
    /// reachable when the core is close to full of warriors.
    PlacementFailed { warrior: usize },
}

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ConfigError::EmptyCore => write!(f, "core size must be at least 1"),
            ConfigError::ZeroMaxLength => write!(f, "maximum warrior length must be at least 1"),
            ConfigError::LengthExceedsDistance { max_length, min_distance } => write!(
                f,
                "maximum warrior length {max_length} exceeds the minimum distance {min_distance}"
            ),
            ConfigError::LengthExceedsCore { max_length, core_size } => write!(
                f,
                "maximum warrior length {max_length} exceeds the core size {core_size}"
            ),
            ConfigError::ZeroProcesses => write!(f, "process limit must be at least 1"),
            ConfigError::NoWarriors => write!(f, "at least one warrior is needed"),
            ConfigError::NoRoom { warriors, min_distance, core_size } => write!(
                f,
                "{warriors} warriors at least {min_distance} apart don't fit in a core of {core_size}"
            ),
            ConfigError::PositionCountMismatch { expected, got } => {
                write!(f, "expected {expected} positions, got {got}")
            }
            ConfigError::PositionOutOfRange { position, core_size } => write!(
                f,
                "position {position} is outside the core (size {core_size})"
            ),
            ConfigError::TooClose { first, second, min_distance } => write!(
                f,
                "positions {first} and {second} are closer than the minimum distance {min_distance}"
            ),
            ConfigError::PlacementFailed { warrior } => {
                write!(f, "could not find room to place warrior {warrior}")
            }
        }
    }
}

impl std::error::Error for ConfigError {}

/// How warriors are positioned in core at the start of a battle.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Placement {
    /// Warrior `i` of `n` at `i * core_size / n` (0 and `core_size / 2` for
    /// two warriors). Deterministic; the pre-ruleset behaviour.
    Fixed,
    /// Warrior 0 at 0, the rest at seeded positions at least `min_distance`
    /// from every other warrior. Same seed, same positions, on every target.
    Random { seed: u64 },
    /// Caller-supplied positions, one per warrior, validated against
    /// `min_distance`. Sandbox only.
    Explicit(Vec<usize>),
}

/// A named standard ruleset.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Preset {
    /// Nano hill: 80 cells, warriors up to 5 instructions.
    Nano,
    /// Tiny hill: 800 cells, warriors up to 20 instructions.
    Tiny,
    /// ICWS '94 draft standard hill: 8000 cells. The default.
    Standard,
    /// Big hill: 55,440 cells, warriors up to 200 instructions.
    Big,
}

impl Preset {
    /// Every preset, smallest core first.
    pub const ALL: [Preset; 4] = [Preset::Nano, Preset::Tiny, Preset::Standard, Preset::Big];

    /// Stable machine name, used on the wire and in the database.
    pub fn id(self) -> &'static str {
        match self {
            Preset::Nano => "nano",
            Preset::Tiny => "tiny",
            Preset::Standard => "standard",
            Preset::Big => "big",
        }
    }

    /// Parse a machine name produced by [`Preset::id`].
    pub fn from_id(id: &str) -> Option<Preset> {
        Preset::ALL.into_iter().find(|p| p.id() == id)
    }

    /// Human-readable name for UIs.
    pub fn label(self) -> &'static str {
        match self {
            Preset::Nano => "Nano",
            Preset::Tiny => "Tiny",
            Preset::Standard => "Standard '94",
            Preset::Big => "Big",
        }
    }

    /// The preset's ruleset, with [`Placement::Fixed`].
    ///
    /// Values follow the KOTH hill definitions (core size / cycles /
    /// processes / max length / min distance):
    /// nano 80 / 800 / 80 / 5 / 5, tiny 800 / 8000 / 800 / 20 / 20,
    /// '94 draft 8000 / 80000 / 8000 / 100 / 100,
    /// big 55440 / 500000 / 10000 / 200 / 200.
    pub fn config(self) -> MatchConfig {
        let (core_size, max_steps, max_processes, max_length, min_distance) = match self {
            Preset::Nano => (80, 800, 80, 5, 5),
            Preset::Tiny => (800, 8_000, 800, 20, 20),
            Preset::Standard => (8_000, 80_000, 8_000, 100, 100),
            Preset::Big => (55_440, 500_000, 10_000, 200, 200),
        };
        MatchConfig {
            core_size,
            max_steps,
            max_length,
            min_distance,
            max_processes,
            placement: Placement::Fixed,
        }
    }
}

/// Every rule a battle is played under.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MatchConfig {
    /// Number of cells in the circular core.
    pub core_size: usize,
    /// Process-steps before the match is declared a tie.
    pub max_steps: u64,
    /// Longest warrior (in instructions) that may be loaded.
    pub max_length: usize,
    /// Minimum circular distance between any two warriors' load addresses.
    pub min_distance: usize,
    /// Per-warrior process cap (SPL stops spawning at this count).
    pub max_processes: usize,
    /// How warriors are positioned.
    pub placement: Placement,
}

impl Default for MatchConfig {
    /// The standard '94 ruleset with fixed placement.
    fn default() -> Self {
        Preset::Standard.config()
    }
}

impl MatchConfig {
    /// Shorthand for `preset.config()`.
    pub fn preset(preset: Preset) -> Self {
        preset.config()
    }

    /// The same ruleset with a different placement mode.
    pub fn with_placement(mut self, placement: Placement) -> Self {
        self.placement = placement;
        self
    }

    /// Check the ruleset's internal consistency (independent of how many
    /// warriors will be placed).
    pub fn validate(&self) -> Result<(), ConfigError> {
        if self.core_size == 0 {
            return Err(ConfigError::EmptyCore);
        }
        if self.max_length == 0 {
            return Err(ConfigError::ZeroMaxLength);
        }
        if self.max_length > self.core_size {
            return Err(ConfigError::LengthExceedsCore {
                max_length: self.max_length,
                core_size: self.core_size,
            });
        }
        if self.max_length > self.min_distance {
            return Err(ConfigError::LengthExceedsDistance {
                max_length: self.max_length,
                min_distance: self.min_distance,
            });
        }
        if self.max_processes == 0 {
            return Err(ConfigError::ZeroProcesses);
        }
        Ok(())
    }

    /// Resolve the load address of each of `warriors` warriors under this
    /// config's placement mode. Every mode's output is checked against
    /// `min_distance`, so a returned layout is always legal.
    pub fn positions(&self, warriors: usize) -> Result<Vec<usize>, ConfigError> {
        self.validate()?;
        if warriors == 0 {
            return Err(ConfigError::NoWarriors);
        }
        // A single warrior is always legal at 0; more need room for each
        // to keep `min_distance` on both sides.
        if warriors > 1 && warriors.saturating_mul(self.min_distance) > self.core_size {
            return Err(ConfigError::NoRoom {
                warriors,
                min_distance: self.min_distance,
                core_size: self.core_size,
            });
        }

        let positions = match &self.placement {
            Placement::Fixed => (0..warriors)
                .map(|i| i * self.core_size / warriors)
                .collect(),
            Placement::Random { seed } => self.random_positions(warriors, *seed)?,
            Placement::Explicit(given) => {
                if given.len() != warriors {
                    return Err(ConfigError::PositionCountMismatch {
                        expected: warriors,
                        got: given.len(),
                    });
                }
                if let Some(&position) = given.iter().find(|&&p| p >= self.core_size) {
                    return Err(ConfigError::PositionOutOfRange {
                        position,
                        core_size: self.core_size,
                    });
                }
                given.clone()
            }
        };

        self.check_separation(&positions)?;
        Ok(positions)
    }

    /// Circular distance between two addresses.
    fn distance(&self, a: usize, b: usize) -> usize {
        let d = a.abs_diff(b) % self.core_size;
        d.min(self.core_size - d)
    }

    fn check_separation(&self, positions: &[usize]) -> Result<(), ConfigError> {
        for (i, &first) in positions.iter().enumerate() {
            for &second in &positions[i + 1..] {
                if self.distance(first, second) < self.min_distance {
                    return Err(ConfigError::TooClose {
                        first,
                        second,
                        min_distance: self.min_distance,
                    });
                }
            }
        }
        Ok(())
    }

    /// pMARS-style random placement. For two warriors this is pMARS's
    /// formula exactly: warrior 1 at `min_distance + r % (core_size + 1 -
    /// 2 * min_distance)`. Later warriors draw from the same range and are
    /// redrawn until they clear every warrior already placed.
    fn random_positions(&self, warriors: usize, seed: u64) -> Result<Vec<usize>, ConfigError> {
        /// Redraws per warrior before giving up. Generous: only a nearly
        /// full core gets anywhere near it.
        const MAX_ATTEMPTS: usize = 10_000;

        let mut rng = SplitMix64::new(seed);
        let mut positions = vec![0];
        if warriors == 1 {
            return Ok(positions);
        }
        // `positions()` already checked warriors * min_distance <= core_size,
        // so with 2+ warriors this range is at least 1.
        let span = (self.core_size + 1 - 2 * self.min_distance) as u64;
        for warrior in 1..warriors {
            let mut placed = false;
            for _ in 0..MAX_ATTEMPTS {
                let candidate = self.min_distance + (rng.next_u64() % span) as usize;
                if positions
                    .iter()
                    .all(|&p| self.distance(p, candidate) >= self.min_distance)
                {
                    positions.push(candidate);
                    placed = true;
                    break;
                }
            }
            if !placed {
                return Err(ConfigError::PlacementFailed { warrior });
            }
        }
        Ok(positions)
    }
}

/// SplitMix64 (Steele, Lea & Flood 2014): a tiny, fast, statistically sound
/// PRNG with a 64-bit state. Chosen over `rand` because the output must be
/// identical on native and wasm32 and must never change between crate
/// versions; this is a few lines of integer arithmetic that can't drift.
#[derive(Debug, Clone)]
pub struct SplitMix64 {
    state: u64,
}

impl SplitMix64 {
    pub fn new(seed: u64) -> Self {
        Self { state: seed }
    }

    pub fn next_u64(&mut self) -> u64 {
        self.state = self.state.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.state;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splitmix64_matches_reference_vector() {
        // Reference outputs for seed 1234567 from the published SplitMix64
        // algorithm (Vigna's splitmix64.c). Pins the PRNG so native and wasm
        // builds, and future versions, all agree.
        let mut rng = SplitMix64::new(1_234_567);
        let got: Vec<u64> = (0..5).map(|_| rng.next_u64()).collect();
        assert_eq!(
            got,
            vec![
                6_457_827_717_110_365_317,
                3_203_168_211_198_807_973,
                9_817_491_932_198_370_423,
                4_593_380_528_125_082_431,
                16_408_922_859_458_223_821,
            ]
        );
    }

    #[test]
    fn presets_are_valid_and_round_trip_their_ids() {
        for preset in Preset::ALL {
            let config = preset.config();
            config.validate().unwrap();
            assert_eq!(Preset::from_id(preset.id()), Some(preset));
            // Two warriors always fit under every preset.
            config.positions(2).unwrap();
        }
        assert_eq!(Preset::from_id("huge"), None);
        assert_eq!(MatchConfig::default(), Preset::Standard.config());
    }

    #[test]
    fn standard_preset_values() {
        let c = Preset::Standard.config();
        assert_eq!(
            (
                c.core_size,
                c.max_steps,
                c.max_processes,
                c.max_length,
                c.min_distance
            ),
            (8000, 80_000, 8000, 100, 100)
        );
    }

    #[test]
    fn fixed_placement_matches_legacy_positions() {
        let c = Preset::Standard.config();
        assert_eq!(c.positions(2).unwrap(), vec![0, 4000]);
        assert_eq!(c.positions(1).unwrap(), vec![0]);
        assert_eq!(c.positions(4).unwrap(), vec![0, 2000, 4000, 6000]);
    }

    #[test]
    fn fixed_placement_still_enforces_min_distance() {
        // 80 cells / 20 warriors = 4 apart, but nano's min distance is 5.
        let c = Preset::Nano.config();
        assert!(matches!(c.positions(20), Err(ConfigError::NoRoom { .. })));
    }

    #[test]
    fn random_placement_is_pinned_for_a_fixed_seed() {
        let c = Preset::Standard
            .config()
            .with_placement(Placement::Random { seed: 42 });
        // Pinned: if this changes, every persisted rated-match seed would
        // replay at different positions.
        assert_eq!(c.positions(2).unwrap(), vec![0, 6980]);
        assert_eq!(c.positions(2).unwrap(), c.positions(2).unwrap());
    }

    #[test]
    fn random_placement_respects_min_distance_for_many_seeds() {
        for preset in Preset::ALL {
            for seed in 0..200 {
                for warriors in [2, 3, 5] {
                    let c = preset.config().with_placement(Placement::Random { seed });
                    let ps = c.positions(warriors).unwrap();
                    assert_eq!(ps.len(), warriors);
                    assert_eq!(ps[0], 0);
                    // positions() re-checks separation, but assert directly
                    // so this test doesn't depend on that.
                    for (i, &a) in ps.iter().enumerate() {
                        assert!(a < c.core_size);
                        for &b in &ps[i + 1..] {
                            assert!(c.distance(a, b) >= c.min_distance, "{preset:?} seed {seed}");
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn different_seeds_give_different_positions() {
        let at = |seed| {
            Preset::Standard
                .config()
                .with_placement(Placement::Random { seed })
                .positions(2)
                .unwrap()[1]
        };
        let distinct: std::collections::HashSet<usize> = (0..50).map(at).collect();
        assert!(
            distinct.len() > 40,
            "seeds barely vary placement: {distinct:?}"
        );
    }

    #[test]
    fn random_two_warrior_range_is_pmars_range() {
        // Smallest legal core for two warriors: exactly 2 * min_distance,
        // so the only legal spot is the antipode.
        let c = MatchConfig {
            core_size: 10,
            max_steps: 100,
            max_length: 5,
            min_distance: 5,
            max_processes: 10,
            placement: Placement::Random { seed: 9 },
        };
        assert_eq!(c.positions(2).unwrap(), vec![0, 5]);
    }

    #[test]
    fn explicit_placement_is_validated() {
        let base = Preset::Standard.config();
        let ok = base
            .clone()
            .with_placement(Placement::Explicit(vec![10, 5000]));
        assert_eq!(ok.positions(2).unwrap(), vec![10, 5000]);

        let close = base
            .clone()
            .with_placement(Placement::Explicit(vec![0, 99]));
        assert!(matches!(
            close.positions(2),
            Err(ConfigError::TooClose { .. })
        ));

        // Distance is circular: 7950 is only 50 from 0.
        let wrap = base
            .clone()
            .with_placement(Placement::Explicit(vec![0, 7950]));
        assert!(matches!(
            wrap.positions(2),
            Err(ConfigError::TooClose { .. })
        ));

        let count = base.clone().with_placement(Placement::Explicit(vec![0]));
        assert!(matches!(
            count.positions(2),
            Err(ConfigError::PositionCountMismatch {
                expected: 2,
                got: 1
            })
        ));

        let range = base.with_placement(Placement::Explicit(vec![0, 8000]));
        assert!(matches!(
            range.positions(2),
            Err(ConfigError::PositionOutOfRange { .. })
        ));
    }

    #[test]
    fn invalid_rulesets_are_rejected() {
        let mut c = Preset::Tiny.config();
        c.max_length = 21;
        assert!(matches!(
            c.validate(),
            Err(ConfigError::LengthExceedsDistance { .. })
        ));
        let mut c = Preset::Tiny.config();
        c.core_size = 0;
        assert_eq!(c.validate(), Err(ConfigError::EmptyCore));
        let mut c = Preset::Tiny.config();
        c.max_processes = 0;
        assert_eq!(c.validate(), Err(ConfigError::ZeroProcesses));
        assert_eq!(
            Preset::Tiny.config().positions(0),
            Err(ConfigError::NoWarriors)
        );
    }
}
