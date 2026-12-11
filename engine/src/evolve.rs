//! Genetic operators for evolving warriors (#200).
//!
//! Everything a generation needs except fitness: random warriors, mutation,
//! crossover, and `next_generation` (tournament selection plus elitism).
//! Fitness is the caller's — the browser scores a population with the
//! benchmark worker pool (#199) and hands the scores back here.
//!
//! All randomness comes from the in-crate [`SplitMix64`], seeded by the
//! caller, so a run is reproducible and native and wasm agree. Every
//! warrior produced fits the ruleset: 1..=`max_length` instructions, a start
//! offset inside the warrior, and values folded into the core's signed
//! range `(-core_size/2, core_size/2]`.

use crate::config::{MatchConfig, SplitMix64};
use crate::instruction::{AddressMode, Instruction, Modifier, Opcode, Operand};
use crate::parser::ParsedWarrior;
use std::fmt;

const OPCODES: [Opcode; 16] = [
    Opcode::Dat,
    Opcode::Mov,
    Opcode::Add,
    Opcode::Sub,
    Opcode::Mul,
    Opcode::Div,
    Opcode::Mod,
    Opcode::Jmp,
    Opcode::Jmz,
    Opcode::Jmn,
    Opcode::Djn,
    Opcode::Spl,
    Opcode::Slt,
    Opcode::Seq,
    Opcode::Sne,
    Opcode::Nop,
];
const MODIFIERS: [Modifier; 7] = [
    Modifier::A,
    Modifier::B,
    Modifier::AB,
    Modifier::BA,
    Modifier::F,
    Modifier::X,
    Modifier::I,
];
const MODES: [AddressMode; 8] = [
    AddressMode::Immediate,
    AddressMode::Direct,
    AddressMode::AIndirect,
    AddressMode::BIndirect,
    AddressMode::APredecrement,
    AddressMode::APostincrement,
    AddressMode::BPredecrement,
    AddressMode::BPostincrement,
];

/// Longest warrior `random_warrior` starts with: short seeds evolve faster,
/// and insertion grows them up to the ruleset's `max_length`.
const MAX_RANDOM_LENGTH: usize = 8;

/// Knobs for [`next_generation`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct EvolveParams {
    /// The best this many warriors are copied unchanged into the next
    /// generation, so the best score never goes down.
    pub elite: usize,
    /// Warriors drawn per tournament; the fittest of them is a parent.
    /// Larger means stronger selection pressure.
    pub tournament: usize,
    /// Chance that each instruction gets a point mutation; also scales the
    /// chance of inserting/deleting an instruction and moving the start.
    pub mutation_rate: f64,
    /// Chance a child is the crossover of two parents rather than a copy
    /// of one (it's mutated either way).
    pub crossover_rate: f64,
}

impl Default for EvolveParams {
    fn default() -> Self {
        Self {
            elite: 2,
            tournament: 3,
            mutation_rate: 0.1,
            crossover_rate: 0.6,
        }
    }
}

/// Why [`next_generation`] refused its input.
#[derive(Debug, Clone, PartialEq)]
pub enum EvolveError {
    EmptyPopulation,
    /// `fitness` must have one score per warrior.
    FitnessCount {
        warriors: usize,
        scores: usize,
    },
    /// Scores must be finite numbers.
    BadFitness {
        index: usize,
    },
    /// A rate outside `0..=1`, or a tournament of 0.
    BadParams(&'static str),
}

impl fmt::Display for EvolveError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::EmptyPopulation => write!(f, "the population is empty"),
            Self::FitnessCount { warriors, scores } => {
                write!(f, "{warriors} warriors but {scores} fitness scores")
            }
            Self::BadFitness { index } => write!(f, "fitness score {index} is not a finite number"),
            Self::BadParams(what) => write!(f, "invalid evolution parameter: {what}"),
        }
    }
}

impl std::error::Error for EvolveError {}

/// The few random draws the operators need, on top of [`SplitMix64`].
pub struct Rng(SplitMix64);

impl Rng {
    pub fn new(seed: u64) -> Self {
        Self(SplitMix64::new(seed))
    }

    /// Uniform in `0..n` (`n > 0`). The modulo bias is below 2^-40 for the
    /// small ranges used here.
    fn below(&mut self, n: usize) -> usize {
        debug_assert!(n > 0);
        (self.0.next_u64() % n as u64) as usize
    }

    /// True with probability `p`.
    fn chance(&mut self, p: f64) -> bool {
        // 53 random bits → a uniform f64 in [0, 1).
        ((self.0.next_u64() >> 11) as f64 / (1u64 << 53) as f64) < p
    }

    fn pick<T: Copy>(&mut self, xs: &[T]) -> T {
        xs[self.below(xs.len())]
    }
}

/// `v` as the equivalent offset in `(-core/2, core/2]`: the same cell, in
/// the form a human would write.
fn fold(v: i64, core_size: usize) -> i32 {
    let c = core_size as i64;
    let m = v.rem_euclid(c);
    (if m > c / 2 { m - c } else { m }) as i32
}

/// A random operand value: mostly a short hop (code nearby is what warriors
/// mostly address), sometimes anywhere in the core.
fn random_value(config: &MatchConfig, rng: &mut Rng) -> i32 {
    let near = (2 * config.max_length).max(4);
    if rng.chance(0.7) {
        fold(
            rng.below(2 * near + 1) as i64 - near as i64,
            config.core_size,
        )
    } else {
        fold(rng.below(config.core_size) as i64, config.core_size)
    }
}

fn random_operand(config: &MatchConfig, rng: &mut Rng) -> Operand {
    Operand {
        mode: rng.pick(&MODES),
        value: random_value(config, rng),
    }
}

pub fn random_instruction(config: &MatchConfig, rng: &mut Rng) -> Instruction {
    Instruction {
        opcode: rng.pick(&OPCODES),
        modifier: rng.pick(&MODIFIERS),
        a: random_operand(config, rng),
        b: random_operand(config, rng),
    }
}

/// A random warrior of 2..=8 instructions (fewer if `max_length` is less).
pub fn random_warrior(config: &MatchConfig, rng: &mut Rng) -> ParsedWarrior {
    let max = config.max_length.clamp(1, MAX_RANDOM_LENGTH);
    let len = if max == 1 { 1 } else { 2 + rng.below(max - 1) };
    let instructions = (0..len).map(|_| random_instruction(config, rng)).collect();
    let start = rng.below(len);
    ParsedWarrior::new(instructions, start).expect("len >= 1 and start < len")
}

/// Changes a value: usually nudged by 1..=3 either way, sometimes redrawn.
fn mutate_value(v: i32, config: &MatchConfig, rng: &mut Rng) -> i32 {
    if rng.chance(0.5) {
        let delta = 1 + rng.below(3) as i64;
        let signed = if rng.chance(0.5) { delta } else { -delta };
        fold(v as i64 + signed, config.core_size)
    } else {
        random_value(config, rng)
    }
}

/// A copy of `w` with random changes, fitted to the ruleset.
///
/// Each instruction is point-mutated with probability `rate`: one of its
/// opcode, modifier, either mode or either value changes. Then, each with
/// probability `2 * rate` (capped at 1), an instruction is inserted (if
/// there's room) and one is deleted (if more than one is left), and with
/// probability `rate` the start moves.
pub fn mutate(w: &ParsedWarrior, config: &MatchConfig, rate: f64, rng: &mut Rng) -> ParsedWarrior {
    let mut ins: Vec<Instruction> = w.instructions().to_vec();
    ins.truncate(config.max_length.max(1));
    for i in ins.iter_mut() {
        if !rng.chance(rate) {
            continue;
        }
        match rng.below(6) {
            0 => i.opcode = rng.pick(&OPCODES),
            1 => i.modifier = rng.pick(&MODIFIERS),
            2 => i.a.mode = rng.pick(&MODES),
            3 => i.b.mode = rng.pick(&MODES),
            4 => i.a.value = mutate_value(i.a.value, config, rng),
            _ => i.b.value = mutate_value(i.b.value, config, rng),
        }
    }
    for op in ins.iter_mut() {
        op.a.value = fold(op.a.value as i64, config.core_size);
        op.b.value = fold(op.b.value as i64, config.core_size);
    }
    let mut start = w.start_offset();
    let structural = (2.0 * rate).min(1.0);
    if ins.len() < config.max_length && rng.chance(structural) {
        let at = rng.below(ins.len() + 1);
        ins.insert(at, random_instruction(config, rng));
        if at <= start {
            start += 1;
        }
    }
    if ins.len() > 1 && rng.chance(structural) {
        let at = rng.below(ins.len());
        ins.remove(at);
        if at < start {
            start -= 1;
        }
    }
    if start >= ins.len() || rng.chance(rate) {
        start = rng.below(ins.len());
    }
    ParsedWarrior::new(ins, start).expect("at least one instruction, start in range")
}

/// One-point crossover: a prefix of `a` followed by a suffix of `b`, cut to
/// `max_length`. The start comes from `a` when it survives the cut.
pub fn crossover(
    a: &ParsedWarrior,
    b: &ParsedWarrior,
    config: &MatchConfig,
    rng: &mut Rng,
) -> ParsedWarrior {
    let (ai, bi) = (a.instructions(), b.instructions());
    let cut_a = 1 + rng.below(ai.len());
    let cut_b = rng.below(bi.len());
    let mut ins: Vec<Instruction> = ai[..cut_a].iter().chain(&bi[cut_b..]).copied().collect();
    ins.truncate(config.max_length.max(1));
    let start = if a.start_offset() < ins.len() {
        a.start_offset()
    } else {
        rng.below(ins.len())
    };
    ParsedWarrior::new(ins, start).expect("cut_a >= 1 keeps an instruction")
}

/// The first generation: `size` random warriors, or, from a starting
/// warrior, that warrior (cut to `max_length`) plus `size - 1` mutants.
pub fn initial_population(
    config: &MatchConfig,
    size: usize,
    seed: u64,
    from: Option<&ParsedWarrior>,
) -> Vec<ParsedWarrior> {
    let mut rng = Rng::new(seed);
    match from {
        None => (0..size)
            .map(|_| random_warrior(config, &mut rng))
            .collect(),
        Some(w) => {
            // Fitted (cut, folded) but otherwise unchanged.
            let base = mutate(w, config, 0.0, &mut rng);
            let mut pop = vec![base.clone()];
            while pop.len() < size {
                pop.push(mutate(&base, config, 0.3, &mut rng));
            }
            pop.truncate(size);
            pop
        }
    }
}

/// Index of the fittest of `k` randomly drawn warriors (with replacement;
/// ties go to the first drawn).
fn tournament(fitness: &[f64], k: usize, rng: &mut Rng) -> usize {
    let mut best = rng.below(fitness.len());
    for _ in 1..k {
        let c = rng.below(fitness.len());
        if fitness[c] > fitness[best] {
            best = c;
        }
    }
    best
}

/// The next generation, the same size as `population`. `fitness[i]` scores
/// `population[i]` (higher is better). The `elite` best come first,
/// unchanged and best-first (ties keep population order); the rest are
/// children of tournament-selected parents.
pub fn next_generation(
    population: &[ParsedWarrior],
    fitness: &[f64],
    params: &EvolveParams,
    config: &MatchConfig,
    seed: u64,
) -> Result<Vec<ParsedWarrior>, EvolveError> {
    if population.is_empty() {
        return Err(EvolveError::EmptyPopulation);
    }
    if fitness.len() != population.len() {
        return Err(EvolveError::FitnessCount {
            warriors: population.len(),
            scores: fitness.len(),
        });
    }
    if let Some(index) = fitness.iter().position(|f| !f.is_finite()) {
        return Err(EvolveError::BadFitness { index });
    }
    if params.tournament == 0 {
        return Err(EvolveError::BadParams("tournament size must be at least 1"));
    }
    if !(0.0..=1.0).contains(&params.mutation_rate) {
        return Err(EvolveError::BadParams(
            "mutation rate must be between 0 and 1",
        ));
    }
    if !(0.0..=1.0).contains(&params.crossover_rate) {
        return Err(EvolveError::BadParams(
            "crossover rate must be between 0 and 1",
        ));
    }

    let mut rng = Rng::new(seed);
    let mut order: Vec<usize> = (0..population.len()).collect();
    order.sort_by(|&x, &y| fitness[y].total_cmp(&fitness[x]));

    let mut next: Vec<ParsedWarrior> = order
        .iter()
        .take(params.elite.min(population.len()))
        .map(|&i| population[i].clone())
        .collect();
    while next.len() < population.len() {
        let p1 = &population[tournament(fitness, params.tournament, &mut rng)];
        let child = if rng.chance(params.crossover_rate) {
            let p2 = &population[tournament(fitness, params.tournament, &mut rng)];
            crossover(p1, p2, config, &mut rng)
        } else {
            p1.clone()
        };
        next.push(mutate(&child, config, params.mutation_rate, &mut rng));
    }
    Ok(next)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Preset;
    use crate::parser::parse_warrior;

    fn fits(w: &ParsedWarrior, config: &MatchConfig) {
        let n = w.instructions().len();
        assert!((1..=config.max_length).contains(&n), "length {n}");
        assert!(w.start_offset() < n, "start {} of {n}", w.start_offset());
        let half = (config.core_size / 2) as i32;
        for i in w.instructions() {
            for v in [i.a.value, i.b.value] {
                assert!(
                    v > -half && v <= half,
                    "value {v} outside core {}",
                    config.core_size
                );
            }
        }
        // And it can be written out and read back unchanged (#200 part 1).
        let back = parse_warrior(&w.to_redcode()).unwrap();
        assert_eq!(back.instructions(), w.instructions());
        assert_eq!(back.start_offset(), w.start_offset());
    }

    #[test]
    fn fold_maps_to_the_signed_core_range() {
        assert_eq!(fold(0, 8000), 0);
        assert_eq!(fold(4000, 8000), 4000);
        assert_eq!(fold(4001, 8000), -3999);
        assert_eq!(fold(-1, 8000), -1);
        assert_eq!(fold(-4000, 8000), 4000);
        assert_eq!(fold(i32::MIN as i64, 80), fold(i32::MIN as i64 % 80, 80));
        assert_eq!(fold(7, 1), 0);
    }

    #[test]
    fn every_operator_output_fits_the_ruleset() {
        for preset in [Preset::Nano, Preset::Tiny, Preset::Standard, Preset::Big] {
            let config = preset.config();
            let mut rng = Rng::new(7);
            let mut pool: Vec<ParsedWarrior> =
                (0..20).map(|_| random_warrior(&config, &mut rng)).collect();
            for round in 0..300 {
                let a = &pool[rng.below(pool.len())];
                let b = &pool[rng.below(pool.len())];
                let child = if round % 2 == 0 {
                    mutate(a, &config, 0.5, &mut rng)
                } else {
                    crossover(a, b, &config, &mut rng)
                };
                fits(&child, &config);
                let i = rng.below(pool.len());
                pool[i] = child;
            }
        }
    }

    #[test]
    fn mutation_fits_an_oversized_or_out_of_range_warrior() {
        let config = Preset::Nano.config();
        let big = parse_warrior(&"MOV 0, 7999\n".repeat(9)).unwrap();
        let fitted = mutate(&big, &config, 0.0, &mut Rng::new(1));
        fits(&fitted, &config);
        assert_eq!(fitted.instructions().len(), 5);
        // 7999 in an 80-cell core is cell 79, i.e. -1.
        assert_eq!(fitted.instructions()[0].b.value, -1);
    }

    #[test]
    fn rate_zero_changes_nothing_but_the_fit() {
        let config = Preset::Standard.config();
        let dwarf =
            parse_warrior("ORG 1\nDAT #0, #0\nADD #4, $-1\nMOV $-2, @-2\nJMP $-2, $0").unwrap();
        let same = mutate(&dwarf, &config, 0.0, &mut Rng::new(3));
        assert_eq!(same.instructions(), dwarf.instructions());
        assert_eq!(same.start_offset(), 1);
    }

    #[test]
    fn seeded_and_reproducible() {
        let config = Preset::Tiny.config();
        let a = initial_population(&config, 10, 99, None);
        let b = initial_population(&config, 10, 99, None);
        let c = initial_population(&config, 10, 100, None);
        assert_eq!(a, b);
        assert_ne!(a, c);
        let fitness: Vec<f64> = (0..10).map(f64::from).collect();
        let p = EvolveParams::default();
        assert_eq!(
            next_generation(&a, &fitness, &p, &config, 5).unwrap(),
            next_generation(&a, &fitness, &p, &config, 5).unwrap()
        );
    }

    #[test]
    fn seeding_from_a_warrior_keeps_it_first() {
        let config = Preset::Standard.config();
        let imp = parse_warrior(";name Imp\nMOV.I $0, $1").unwrap();
        let pop = initial_population(&config, 6, 1, Some(&imp));
        assert_eq!(pop.len(), 6);
        assert_eq!(pop[0].instructions(), imp.instructions());
        assert!(pop[1..]
            .iter()
            .any(|w| w.instructions() != imp.instructions()));
    }

    #[test]
    fn elites_survive_unchanged_best_first() {
        let config = Preset::Tiny.config();
        let pop = initial_population(&config, 8, 4, None);
        let fitness = [1.0, 9.0, 3.0, 9.0, 0.0, 2.0, 7.0, 5.0];
        let params = EvolveParams {
            elite: 3,
            ..EvolveParams::default()
        };
        let next = next_generation(&pop, &fitness, &params, &config, 11).unwrap();
        assert_eq!(next.len(), 8);
        // Ties (indices 1 and 3) keep population order.
        assert_eq!(
            &next[..3],
            &[pop[1].clone(), pop[3].clone(), pop[6].clone()]
        );
        for w in &next {
            fits(w, &config);
        }
    }

    #[test]
    fn rejects_bad_input() {
        let config = Preset::Tiny.config();
        let pop = initial_population(&config, 3, 1, None);
        let p = EvolveParams::default();
        assert_eq!(
            next_generation(&[], &[], &p, &config, 1),
            Err(EvolveError::EmptyPopulation)
        );
        assert_eq!(
            next_generation(&pop, &[1.0], &p, &config, 1),
            Err(EvolveError::FitnessCount {
                warriors: 3,
                scores: 1
            })
        );
        assert_eq!(
            next_generation(&pop, &[1.0, f64::NAN, 0.0], &p, &config, 1),
            Err(EvolveError::BadFitness { index: 1 })
        );
        for bad in [
            EvolveParams { tournament: 0, ..p },
            EvolveParams {
                mutation_rate: 1.5,
                ..p
            },
            EvolveParams {
                crossover_rate: -0.1,
                ..p
            },
        ] {
            assert!(matches!(
                next_generation(&pop, &[0.0; 3], &bad, &config, 1),
                Err(EvolveError::BadParams(_))
            ));
        }
    }

    /// Selection does its job: with "number of MOV instructions" as the
    /// fitness, the population's mean climbs well above where it started.
    #[test]
    fn selection_raises_mean_fitness() {
        let config = Preset::Standard.config();
        let score = |w: &ParsedWarrior| {
            w.instructions()
                .iter()
                .filter(|i| i.opcode == Opcode::Mov)
                .count() as f64
        };
        let mean = |pop: &[ParsedWarrior]| pop.iter().map(score).sum::<f64>() / pop.len() as f64;
        let mut pop = initial_population(&config, 30, 2026, None);
        let start = mean(&pop);
        for gen in 0..30 {
            let fitness: Vec<f64> = pop.iter().map(score).collect();
            pop = next_generation(&pop, &fitness, &EvolveParams::default(), &config, gen).unwrap();
        }
        let end = mean(&pop);
        assert!(end > start + 5.0, "mean MOV count {start} -> {end}");
    }
}
