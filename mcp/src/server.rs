use crate::tools::{self, Opponent};
use rmcp::handler::server::{router::tool::ToolRouter, wrapper::Parameters};
use rmcp::model::{Implementation, ServerCapabilities, ServerConfig};
use rmcp::schemars::{self, JsonSchema};
use rmcp::{tool, tool_handler, tool_router, Json, ServerHandler};
use serde::{Deserialize, Serialize};

#[derive(Debug, Deserialize, JsonSchema)]
pub struct ParseArgs {
    /// Complete Redcode source.
    pub source: String,
    /// Ruleset to check the length against: nano, tiny, standard (default) or big.
    pub ruleset: Option<String>,
}

#[derive(Debug, Deserialize, JsonSchema)]
pub struct BattleArgs {
    /// Redcode source of warrior 0 (moves first).
    pub warrior_a: String,
    /// Redcode source of warrior 1.
    pub warrior_b: String,
    /// nano, tiny, standard (default) or big.
    pub ruleset: Option<String>,
    /// Seeded random placement (0..=2^53-1). Omit for fixed placement:
    /// warrior 0 at address 0, warrior 1 at core_size / 2.
    pub seed: Option<u64>,
}

#[derive(Debug, Deserialize, JsonSchema)]
pub struct BenchmarkArgs {
    /// Redcode source of the warrior to benchmark.
    pub warrior: String,
    /// Classic warriors to play against, by id or name. Omit for all of
    /// them (unless `opponents` is given).
    pub classics: Option<Vec<String>>,
    /// More opponents, as complete Redcode sources.
    #[serde(default)]
    pub opponents: Vec<Opponent>,
    /// Rounds per opponent, 1..=1000 (default 100).
    pub rounds: Option<u32>,
    /// nano, tiny, standard (default) or big.
    pub ruleset: Option<String>,
    /// Base seed (default 2026). Keep it fixed while revising a warrior so
    /// scores compare.
    pub seed: Option<u64>,
}

#[derive(Debug, Deserialize, JsonSchema)]
pub struct ClassicArgs {
    /// Id or name, e.g. "dwarf".
    pub name: String,
}

#[derive(Debug, Deserialize, JsonSchema)]
pub struct RulesetArgs {
    /// nano, tiny, standard (default) or big.
    pub ruleset: Option<String>,
}

#[derive(Debug, Serialize, JsonSchema)]
pub struct ClassicList {
    pub warriors: Vec<tools::ClassicInfo>,
}

#[derive(Debug, Serialize, JsonSchema)]
pub struct ClassicSource {
    pub id: String,
    pub name: String,
    pub source: String,
}

#[derive(Debug, Clone)]
pub struct CoreWarServer {
    tool_router: ToolRouter<Self>,
}

impl Default for CoreWarServer {
    fn default() -> Self {
        Self::new()
    }
}

/// Runs CPU-heavy engine work off the async runtime.
async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| format!("internal error: {e}"))?
}

#[tool_router(router = tool_router)]
impl CoreWarServer {
    pub fn new() -> Self {
        Self {
            tool_router: Self::tool_router(),
        }
    }

    #[tool(
        name = "parse_warrior",
        description = "Parse Redcode (ICWS '94) and report the warrior's name, length and normalized instructions, or the parse error. Also says whether it fits the ruleset's length limit."
    )]
    pub async fn parse_warrior(
        &self,
        Parameters(a): Parameters<ParseArgs>,
    ) -> Result<Json<tools::ParseReport>, String> {
        tools::parse_report(&a.source, a.ruleset.as_deref()).map(Json)
    }

    #[tool(
        name = "run_battle",
        description = "Play one battle between two warriors and report the outcome (win, tie at the step limit, or all dead), the winner, the steps taken and the load positions."
    )]
    pub async fn run_battle(
        &self,
        Parameters(a): Parameters<BattleArgs>,
    ) -> Result<Json<tools::BattleReport>, String> {
        blocking(move || tools::battle(&a.warrior_a, &a.warrior_b, a.ruleset.as_deref(), a.seed))
            .await
            .map(Json)
    }

    #[tool(
        name = "benchmark",
        description = "Benchmark a warrior: play it against opponents (the classic warriors by default) for many rounds, each at a seeded random placement with the first move alternating. Scores 3 per win, 1 per tie, per opponent and in total."
    )]
    pub async fn benchmark(
        &self,
        Parameters(a): Parameters<BenchmarkArgs>,
    ) -> Result<Json<tools::BenchmarkReport>, String> {
        blocking(move || {
            tools::benchmark(
                &a.warrior,
                a.classics.as_deref(),
                &a.opponents,
                a.rounds,
                a.ruleset.as_deref(),
                a.seed,
            )
        })
        .await
        .map(Json)
    }

    #[tool(
        name = "list_classic_warriors",
        description = "List the classic warriors available as opponents and examples."
    )]
    pub async fn list_classic_warriors(&self) -> Json<ClassicList> {
        Json(ClassicList {
            warriors: tools::list_classics(),
        })
    }

    #[tool(
        name = "get_classic_warrior",
        description = "Get a classic warrior's annotated Redcode source by id or name."
    )]
    pub async fn get_classic_warrior(
        &self,
        Parameters(a): Parameters<ClassicArgs>,
    ) -> Result<Json<ClassicSource>, String> {
        let c =
            tools::classic(&a.name).ok_or_else(|| format!("no classic warrior {:?}", a.name))?;
        Ok(Json(ClassicSource {
            id: c.id.into(),
            name: c.name.into(),
            source: c.source.into(),
        }))
    }

    #[tool(
        name = "get_ruleset",
        description = "Describe a ruleset: core size, step limit, maximum warrior length, process limit and minimum distance."
    )]
    pub async fn get_ruleset(
        &self,
        Parameters(a): Parameters<RulesetArgs>,
    ) -> Result<Json<tools::RulesetInfo>, String> {
        tools::ruleset_info(a.ruleset.as_deref()).map(Json)
    }
}

#[tool_handler(router = self.tool_router)]
impl ServerHandler for CoreWarServer {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new("core-war", env!("CARGO_PKG_VERSION")))
            .with_instructions(
                "Core War tools: write Redcode warriors (ICWS '94), check them with parse_warrior, \
                 fight with run_battle, and measure them with benchmark (keep the seed fixed while \
                 iterating so scores compare). Rulesets: nano, tiny, standard, big.",
            )
    }
}
