//! Calls every tool through the real binary over stdio, as Claude Code or
//! Claude Desktop would (#202).

use rmcp::model::{CallToolRequestParams, CallToolResult};
use rmcp::service::{RoleClient, RunningService};
use rmcp::transport::TokioChildProcess;
use rmcp::ServiceExt;
use serde_json::{json, Value};

const DWARF: &str = include_str!("../../engine/tests/warriors/dwarf.red");

async fn connect() -> RunningService<RoleClient, ()> {
    let cmd = tokio::process::Command::new(env!("CARGO_BIN_EXE_core-war-mcp"));
    ().serve(TokioChildProcess::new(cmd).expect("spawn server"))
        .await
        .expect("initialize")
}

async fn call(
    client: &RunningService<RoleClient, ()>,
    name: &'static str,
    args: Value,
) -> CallToolResult {
    let args = args.as_object().cloned().unwrap_or_default();
    client
        .call_tool(CallToolRequestParams::new(name).with_arguments(args))
        .await
        .expect("call_tool")
}

fn structured(r: &CallToolResult) -> &Value {
    assert_ne!(r.is_error, Some(true), "tool failed: {r:?}");
    r.structured_content.as_ref().expect("structured content")
}

#[tokio::test]
async fn every_tool_answers_over_stdio() {
    let client = connect().await;

    let tools = client.list_all_tools().await.unwrap();
    let mut names: Vec<_> = tools.iter().map(|t| t.name.to_string()).collect();
    names.sort();
    assert_eq!(
        names,
        [
            "benchmark",
            "get_classic_warrior",
            "get_ruleset",
            "list_classic_warriors",
            "parse_warrior",
            "run_battle"
        ]
    );

    let list = call(&client, "list_classic_warriors", json!({})).await;
    let ids: Vec<_> = structured(&list)["warriors"]
        .as_array()
        .unwrap()
        .iter()
        .map(|w| w["id"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(ids, ["imp", "dwarf", "mice-lite", "mice", "scanner"]);

    let dwarf = call(&client, "get_classic_warrior", json!({ "name": "Dwarf" })).await;
    assert_eq!(structured(&dwarf)["source"], DWARF);

    let rules = call(&client, "get_ruleset", json!({ "ruleset": "tiny" })).await;
    assert_eq!(structured(&rules)["core_size"], 800);

    let parsed = call(&client, "parse_warrior", json!({ "source": DWARF })).await;
    let p = structured(&parsed);
    assert_eq!(p["name"], "Dwarf");
    assert_eq!(p["fits"], true);

    let battle = call(
        &client,
        "run_battle",
        json!({ "warrior_a": DWARF, "warrior_b": "DAT 0, 0" }),
    )
    .await;
    let b = structured(&battle);
    assert_eq!(
        (b["outcome"].as_str(), b["winner"].as_u64()),
        (Some("win"), Some(0))
    );

    let bench = call(
        &client,
        "benchmark",
        json!({ "warrior": DWARF, "classics": ["imp", "scanner"], "rounds": 10, "ruleset": "tiny" }),
    )
    .await;
    let r = structured(&bench);
    assert_eq!(r["results"].as_array().unwrap().len(), 2);
    assert_eq!(r["max_score"], 60);
    assert_eq!(r["seed"], 2026);

    client.cancel().await.unwrap();
}

#[tokio::test]
async fn bad_input_is_a_tool_error_not_a_crash() {
    let client = connect().await;
    let r = call(&client, "parse_warrior", json!({ "source": "FOO 1, 2" })).await;
    assert_eq!(r.is_error, Some(true));
    let text = serde_json::to_string(&r.content).unwrap();
    assert!(text.contains("doesn't parse"), "{text}");

    let r = call(
        &client,
        "benchmark",
        json!({ "warrior": DWARF, "rounds": 0 }),
    )
    .await;
    assert_eq!(r.is_error, Some(true));

    // The server is still up after errors.
    let ok = call(&client, "get_ruleset", json!({})).await;
    assert_eq!(structured(&ok)["id"], "standard");
    client.cancel().await.unwrap();
}
