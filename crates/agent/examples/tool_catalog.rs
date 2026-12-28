//! Dump the real built-in tool catalogue as OpenAI-shaped JSON, so
//! tool-definition compaction is measured on the actual catalogue
//! instead of a synthetic stand-in:
//!
//!   cargo run -q -p agent --example tool_catalog > /tmp/tool-catalog.json
//!   TOOL_CATALOG_JSON=/tmp/tool-catalog.json \
//!     node tools/tests/local-llm-compact.test.mjs
fn main() {
    let tools: Vec<serde_json::Value> = agent::FileTools::definitions()
        .into_iter()
        .map(|tool| {
            serde_json::json!({
                "type": "function",
                "function": {
                    "name": tool.name.to_string(),
                    "description": tool.description.as_deref().unwrap_or_default(),
                    "parameters": tool.input_schema,
                }
            })
        })
        .collect();
    println!(
        "{}",
        serde_json::to_string(&tools).expect("catalogue serializes")
    );
}
