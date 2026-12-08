//! The Core War operations the MCP server exposes (#202), as plain
//! functions over the engine so they can be tested without a transport.

use core_war_engine::bench::run_rounds;
use core_war_engine::{
    parse_warrior, MatchConfig, MatchResult, MatchState, ParsedWarrior, Placement, Preset,
};
use rmcp::schemars::{self, JsonSchema};
use serde::{Deserialize, Serialize};

/// Seeds are kept below 2^53 so the web app (JavaScript numbers) can
/// replay them.
pub const MAX_SEED: u64 = (1 << 53) - 1;
/// The default benchmark seed: fixed, so revisions of a warrior are scored
/// on the same placements and their scores compare.
pub const DEFAULT_SEED: u64 = 2026;
pub const MAX_ROUNDS: u32 = 1000;
pub const MAX_OPPONENTS: usize = 20;
pub const MAX_SOURCE: usize = 100_000;

pub struct Classic {
    pub id: &'static str,
    pub name: &'static str,
    pub summary: &'static str,
    pub source: &'static str,
}

/// The classic warriors, the same five the web app ships.
pub const CLASSICS: &[Classic] = &[
    Classic {
        id: "imp",
        name: "Imp",
        summary: "MOV 0, 1: a one-instruction warrior that crawls through core. Hard to kill, rarely wins.",
        source: include_str!("../../engine/tests/warriors/imp.red"),
    },
    Classic {
        id: "dwarf",
        name: "Dwarf",
        summary: "Bomber: drops DAT bombs every 4 cells.",
        source: include_str!("../../engine/tests/warriors/dwarf.red"),
    },
    Classic {
        id: "mice-lite",
        name: "Mice-Lite",
        summary: "A small replicator (paper) that copies itself and splits.",
        source: include_str!("../../engine/tests/warriors/mice_lite.red"),
    },
    Classic {
        id: "mice",
        name: "Mice",
        summary: "The classic replicator: copies itself to a distant cell and splits off a process there.",
        source: include_str!("../../engine/tests/warriors/mice.red"),
    },
    Classic {
        id: "scanner",
        name: "Scanner",
        summary: "Scans core for non-empty cells and bombs what it finds.",
        source: include_str!("../../engine/tests/warriors/scanner.red"),
    },
];

pub fn classic(id_or_name: &str) -> Option<&'static Classic> {
    let key = id_or_name.trim();
    CLASSICS
        .iter()
        .find(|c| c.id.eq_ignore_ascii_case(key) || c.name.eq_ignore_ascii_case(key))
}

#[derive(Debug, Serialize, JsonSchema)]
pub struct ClassicInfo {
    pub id: String,
    pub name: String,
    pub summary: String,
}

pub fn list_classics() -> Vec<ClassicInfo> {
    CLASSICS
        .iter()
        .map(|c| ClassicInfo {
            id: c.id.into(),
            name: c.name.into(),
            summary: c.summary.into(),
        })
        .collect()
}

#[derive(Debug, Serialize, JsonSchema)]
pub struct RulesetInfo {
    /// Preset id: nano, tiny, standard or big.
    pub id: String,
    pub label: String,
    pub core_size: usize,
    /// Process-steps per round before it's a tie.
    pub max_steps: u64,
    /// Longest warrior allowed, in instructions.
    pub max_length: usize,
    pub max_processes: usize,
    /// Minimum distance between the warriors' load addresses.
    pub min_distance: usize,
}

fn preset(ruleset: Option<&str>) -> Result<(Preset, MatchConfig), String> {
    let id = ruleset.unwrap_or("standard").trim();
    let p = Preset::from_id(id)
        .ok_or_else(|| format!("unknown ruleset {id:?}; use one of nano, tiny, standard, big"))?;
    Ok((p, p.config()))
}

pub fn ruleset_info(ruleset: Option<&str>) -> Result<RulesetInfo, String> {
    let (p, c) = preset(ruleset)?;
    Ok(RulesetInfo {
        id: p.id().into(),
        label: p.label().into(),
        core_size: c.core_size,
        max_steps: c.max_steps,
        max_length: c.max_length,
        max_processes: c.max_processes,
        min_distance: c.min_distance,
    })
}

fn parse(source: &str, what: &str) -> Result<ParsedWarrior, String> {
    if source.len() > MAX_SOURCE {
        return Err(format!(
            "{what}: source is {} bytes; the limit is {MAX_SOURCE}",
            source.len()
        ));
    }
    parse_warrior(source).map_err(|e| format!("{what} doesn't parse: {e}"))
}

fn check_seed(seed: Option<u64>, default: u64) -> Result<u64, String> {
    let s = seed.unwrap_or(default);
    if s > MAX_SEED {
        return Err(format!("seed must be at most {MAX_SEED}"));
    }
    Ok(s)
}

#[derive(Debug, Serialize, JsonSchema)]
pub struct ParseReport {
    pub name: Option<String>,
    pub author: Option<String>,
    pub instructions: usize,
    /// Offset of the first instruction to run (ORG).
    pub start: usize,
    /// The warrior with labels and expressions resolved, every modifier
    /// and addressing mode explicit.
    pub normalized: String,
    pub ruleset: RulesetInfo,
    /// False if the warrior is longer than the ruleset allows.
    pub fits: bool,
}

pub fn parse_report(source: &str, ruleset: Option<&str>) -> Result<ParseReport, String> {
    let info = ruleset_info(ruleset)?;
    let w = parse(source, "the warrior")?;
    Ok(ParseReport {
        name: w.name().map(str::to_owned),
        author: w.author().map(str::to_owned),
        instructions: w.instructions().len(),
        start: w.start_offset(),
        normalized: w.to_redcode(),
        fits: w.instructions().len() <= info.max_length,
        ruleset: info,
    })
}

#[derive(Debug, Serialize, JsonSchema)]
pub struct BattleReport {
    /// "win", "tie" (step limit reached) or "all_dead".
    pub outcome: String,
    /// 0 or 1 (the order the warriors were given), when someone won.
    pub winner: Option<usize>,
    pub winner_name: Option<String>,
    pub steps: u64,
    pub max_steps: u64,
    /// Load address of each warrior. Warrior 0 moves first.
    pub positions: Vec<usize>,
    pub seed: Option<u64>,
    pub ruleset: String,
}

/// One battle between two warriors. `seed` = seeded random placement
/// (warrior 0 at address 0); no seed = fixed placement (0 and core/2).
pub fn battle(
    a: &str,
    b: &str,
    ruleset: Option<&str>,
    seed: Option<u64>,
) -> Result<BattleReport, String> {
    let (p, mut config) = preset(ruleset)?;
    let wa = parse(a, "warrior 0")?;
    let wb = parse(b, "warrior 1")?;
    let seed = match seed {
        Some(_) => Some(check_seed(seed, 0)?),
        None => None,
    };
    if let Some(s) = seed {
        config = config.with_placement(Placement::Random { seed: s });
    }
    let (mut m, positions) = MatchState::setup(&config, &[&wa, &wb]).map_err(|e| e.to_string())?;
    while m.step() {
        if !matches!(m.result(), MatchResult::Ongoing) {
            break;
        }
    }
    let (outcome, winner) = match m.result() {
        MatchResult::Victory { winner_id } => ("win", Some(winner_id)),
        MatchResult::Tie => ("tie", None),
        MatchResult::AllDead => ("all_dead", None),
        // step() returned false: nothing left to run.
        MatchResult::Ongoing => ("tie", None),
    };
    let names = [wa.name(), wb.name()];
    Ok(BattleReport {
        outcome: outcome.into(),
        winner,
        winner_name: winner.and_then(|i| names[i].map(str::to_owned)),
        steps: m.steps(),
        max_steps: m.max_steps(),
        positions,
        seed,
        ruleset: p.id().into(),
    })
}

#[derive(Debug, Deserialize, JsonSchema)]
pub struct Opponent {
    pub name: String,
    /// Complete Redcode source.
    pub source: String,
}

#[derive(Debug, Serialize, JsonSchema)]
pub struct OpponentScore {
    pub opponent: String,
    pub wins: u32,
    pub ties: u32,
    pub losses: u32,
    /// 3 per win + 1 per tie.
    pub score: u32,
}

#[derive(Debug, Serialize, JsonSchema)]
pub struct BenchmarkReport {
    pub ruleset: String,
    pub rounds_per_opponent: u32,
    pub seed: u64,
    pub results: Vec<OpponentScore>,
    pub total_score: u32,
    pub max_score: u32,
    /// total_score / max_score, 0..=100.
    pub percent: f64,
}

/// `warrior` against each opponent for `rounds` rounds, each at a seeded
/// random placement with the first move alternating (the web app's
/// benchmark, #199).
pub fn benchmark(
    warrior: &str,
    classics: Option<&[String]>,
    extra: &[Opponent],
    rounds: Option<u32>,
    ruleset: Option<&str>,
    seed: Option<u64>,
) -> Result<BenchmarkReport, String> {
    let (p, config) = preset(ruleset)?;
    let rounds = rounds.unwrap_or(100);
    if rounds == 0 || rounds > MAX_ROUNDS {
        return Err(format!("rounds must be 1..={MAX_ROUNDS}"));
    }
    let seed = check_seed(seed, DEFAULT_SEED)?;
    let w = parse(warrior, "the warrior")?;
    if w.instructions().len() > config.max_length {
        return Err(format!(
            "the warrior has {} instructions; {} allows {}",
            w.instructions().len(),
            p.id(),
            config.max_length
        ));
    }

    let mut opponents: Vec<(String, ParsedWarrior)> = Vec::new();
    let names: Vec<String> = match classics {
        Some(list) => list.to_vec(),
        None if extra.is_empty() => CLASSICS.iter().map(|c| c.id.to_owned()).collect(),
        None => Vec::new(),
    };
    for n in &names {
        let c = classic(n).ok_or_else(|| {
            format!("no classic warrior {n:?}; list_classic_warriors shows the names")
        })?;
        opponents.push((c.name.into(), parse(c.source, c.name)?));
    }
    for o in extra {
        opponents.push((o.name.clone(), parse(&o.source, &o.name)?));
    }
    if opponents.is_empty() {
        return Err("no opponents".into());
    }
    if opponents.len() > MAX_OPPONENTS {
        return Err(format!("at most {MAX_OPPONENTS} opponents"));
    }

    let mut results = Vec::new();
    for (name, o) in &opponents {
        if o.instructions().len() > config.max_length {
            return Err(format!(
                "opponent {name} has {} instructions; {} allows {}",
                o.instructions().len(),
                p.id(),
                config.max_length
            ));
        }
        let r = run_rounds(&config, &w, o, rounds, seed).map_err(|e| format!("{name}: {e}"))?;
        results.push(OpponentScore {
            opponent: name.clone(),
            wins: r.wins,
            ties: r.ties,
            losses: r.losses,
            score: r.score(),
        });
    }
    let total: u32 = results.iter().map(|r| r.score).sum();
    let max = 3 * rounds * results.len() as u32;
    Ok(BenchmarkReport {
        ruleset: p.id().into(),
        rounds_per_opponent: rounds,
        seed,
        percent: (1000.0 * f64::from(total) / f64::from(max)).round() / 10.0,
        total_score: total,
        max_score: max,
        results,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_classic_parses_and_fits_standard() {
        for c in CLASSICS {
            let r = parse_report(c.source, None).unwrap();
            assert!(r.fits, "{} doesn't fit", c.name);
            assert!(r.instructions > 0);
        }
        assert!(classic("Dwarf").is_some() && classic("mice-lite").is_some());
    }

    #[test]
    fn parse_reports_errors_and_length() {
        assert!(parse_report("FOO 1, 2", None)
            .unwrap_err()
            .contains("doesn't parse"));
        let long = "DAT 0, 0\n".repeat(6);
        let r = parse_report(&long, Some("nano")).unwrap();
        assert_eq!((r.instructions, r.fits), (6, false));
        assert!(parse_report("DAT 0, 0", Some("huge"))
            .unwrap_err()
            .contains("unknown ruleset"));
    }

    #[test]
    fn dwarf_beats_a_dat_at_fixed_placement() {
        let r = battle(classic("dwarf").unwrap().source, "DAT 0, 0", None, None).unwrap();
        assert_eq!(r.outcome, "win");
        assert_eq!(r.winner, Some(0));
        assert_eq!(r.winner_name.as_deref(), Some("Dwarf"));
        assert_eq!(r.positions, vec![0, 4000]);
    }

    #[test]
    fn imp_vs_imp_ties_at_the_step_limit() {
        let imp = classic("imp").unwrap().source;
        let r = battle(imp, imp, Some("nano"), Some(7)).unwrap();
        assert_eq!(r.outcome, "tie");
        assert_eq!(r.steps, r.max_steps);
        assert_eq!(r.positions[0], 0);
    }

    #[test]
    fn benchmark_matches_the_engine_and_defaults_to_the_classics() {
        let dwarf = classic("dwarf").unwrap().source;
        let r = benchmark(dwarf, None, &[], Some(20), None, None).unwrap();
        assert_eq!(r.results.len(), CLASSICS.len());
        assert_eq!(r.max_score, 3 * 20 * CLASSICS.len() as u32);
        // Same numbers as calling the engine directly.
        let imp = parse_warrior(classic("imp").unwrap().source).unwrap();
        let direct = run_rounds(
            &Preset::Standard.config(),
            &parse_warrior(dwarf).unwrap(),
            &imp,
            20,
            DEFAULT_SEED,
        )
        .unwrap();
        let row = &r.results[0];
        assert_eq!(
            (row.wins, row.ties, row.losses),
            (direct.wins, direct.ties, direct.losses)
        );
    }

    #[test]
    fn benchmark_validates_its_inputs() {
        let d = classic("dwarf").unwrap().source;
        assert!(benchmark(d, None, &[], Some(0), None, None).is_err());
        assert!(benchmark(d, None, &[], Some(10), None, Some(MAX_SEED + 1)).is_err());
        assert!(
            benchmark(d, Some(&["nope".into()]), &[], Some(1), None, None)
                .unwrap_err()
                .contains("no classic")
        );
        let extra = [Opponent {
            name: "Bad".into(),
            source: "???".into(),
        }];
        assert!(benchmark(d, Some(&[]), &extra, Some(1), None, None)
            .unwrap_err()
            .contains("Bad doesn't parse"));
        assert!(benchmark(d, Some(&[]), &[], Some(1), None, None).is_err());
    }
}
