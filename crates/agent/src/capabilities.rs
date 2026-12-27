//! Discover workspace capabilities without rendering prompts, expanding file
//! parameters, executing scripts or starting plugins.
use crate::{Fs, UiTool, recipes, skills, workspace_config};
use serde_json::{Value, json};

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Catalog {
    rows: Vec<Value>,
    skipped: usize,
    read_only: bool,
}

pub(crate) async fn catalog(fs: &dyn Fs) -> Result<Catalog, String> {
    let mut rows = skills::builtins();
    let mut skipped = 0;
    let mut remaining = 4 * 1024 * 1024;
    // Use the same resolver and editable path rules as /skill and settings.
    let entries = skills::entries(fs)
        .await?
        .into_iter()
        .map(|(name, dir)| (format!("{dir}/SKILL.md"), Some(name)))
        .chain(
            workspace_config::recipe_paths(fs)
                .await?
                .into_iter()
                .map(|path| (path, None)),
        );
    for (index, (path, name)) in entries.enumerate() {
        if index >= 256 || remaining == 0 {
            skipped += 1;
            continue;
        }
        let Ok(Some(text)) = fs.read_for_search(&path, remaining.min(128 * 1024)).await else {
            skipped += 1;
            continue;
        };
        remaining -= text.len();
        let row = match name {
            Some(name) => skills::metadata(&name, &path, &text),
            None => recipes::metadata(&path, &text),
        };
        match row {
            Ok(row) => rows.push(row),
            Err(_) => skipped += 1,
        }
    }
    Ok(Catalog {
        rows,
        skipped,
        read_only: fs.read_only(),
    })
}

fn tool_metadata(tool: UiTool) -> Value {
    json!({
        "kind": "tool", "name": tool.name, "description": tool.description,
        "required": tool.input_schema.get("required")
    })
}

fn search_score(row: &Value, query: &str) -> Option<u8> {
    let title = row["name"].as_str()?.to_lowercase();
    if title == query {
        return Some(0);
    }
    if title.contains(query) {
        return Some(1);
    }
    let mut text = format!(
        "{title} {} {}",
        row["description"]
            .as_str()
            .unwrap_or_default()
            .to_lowercase(),
        row["kind"]
    );
    if row["builtin"] == true {
        let key = format!("ui.cap.skill.{}", title.replace('-', "_"));
        for locale in [
            ui_i18n::Locale::English,
            ui_i18n::Locale::TraditionalChinese,
        ] {
            text.push(' ');
            text.push_str(&ui_i18n::text(locale, &key).to_lowercase());
        }
    }
    query
        .split_whitespace()
        .all(|term| text.contains(term))
        .then_some(2)
}

// Allowlist response fields. Never include template bodies, default values,
// plugin launch settings or file contents in tool discovery.
fn summary(row: &Value) -> Value {
    let mut hit = json!({
        "kind":row["kind"],
        "name":row["name"].as_str().unwrap_or_default().chars().take(160).collect::<String>(),
        "description":row["description"].as_str().unwrap_or_default().chars().take(200).collect::<String>()
    });
    match row["kind"].as_str() {
        Some("recipe") => {
            hit["path"] = row["path"].clone();
            hit["script"] = row["script"].clone();
            hit["parameters"] = Value::Array(
                row["parameters"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .take(16)
                    .map(|p| {
                        json!({
                            "key":p["key"],"type":p["input_type"],
                            "required":p["requirement"]!="optional" && p["default"].is_null()
                        })
                    })
                    .collect(),
            );
        }
        Some("tool") => hit["required"] = row["required"].clone(),
        _ => hit["builtin"] = row["builtin"].clone(),
    }
    hit
}

pub(crate) fn search(catalog: Catalog, tools: Vec<UiTool>, query: &str) -> Result<String, String> {
    if query.trim().is_empty() || query.len() > 256 {
        return Err("Provide a search term of at most 256 bytes".into());
    }
    let query = query.trim().to_lowercase();
    let plugins = tools
        .into_iter()
        .take(102)
        .filter(|t| t.name.starts_with("wasm_ui_"))
        .map(tool_metadata);
    let mut hits: Vec<_> = catalog
        .rows
        .into_iter()
        .chain(plugins)
        .filter_map(|row| search_score(&row, &query).map(|score| (score, row)))
        .collect();
    hits.sort_by_key(|h| h.0);
    let total = hits.len();
    let matches: Vec<_> = hits
        .into_iter()
        .map(|(_, row)| summary(&row))
        .filter(|hit| hit.to_string().len() <= 2048)
        .take(8)
        .collect();
    Ok(json!({"matches":matches,"total":total,"skipped":catalog.skipped}).to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::MemFs;

    #[tokio::test]
    async fn search_returns_metadata_without_expansion_or_secrets() {
        let fs = MemFs::default();
        let path = ".goose/recipes/billing.json";
        fs.write(path,&json!({"title":"Quarterly billing","description":"帳單核對",
            "parameters":[{"key":"report","description":"data","requirement":"required","input_type":"file","default":"private.txt"}],
            "prompt":"internal text {{report}}"}).to_string()).await.unwrap();
        fs.write(".goose/recipes/broken.yaml", "[").await.unwrap();
        fs.write(
            ".agents/plugins/tax/skills/check/SKILL.md",
            "---\nname: check\ndescription: Quarterly review\n---\nprivate instructions",
        )
        .await
        .unwrap();
        assert!(
            search(catalog(&fs).await.unwrap(), vec![], "會議")
                .unwrap()
                .contains("meeting-notes")
        );
        let tools = vec![UiTool {
            name: "wasm_ui_reports__generate".into(),
            description: "Quarterly chart".into(),
            input_schema: serde_json::from_value(json!({"required":["month"]})).unwrap(),
            revision: "private revision".into(),
        }];
        let result = search(catalog(&fs).await.unwrap(), tools, "Quarterly").unwrap();
        assert!(!result.contains("private") && !result.contains("internal text"));
        let result: Value = serde_json::from_str(&result).unwrap();
        assert_eq!(result["total"], 3);
        assert_eq!(result["skipped"], 1);
        assert_eq!(result["matches"][0]["path"], path);
        assert_eq!(result["matches"][1]["name"], "tax:check");
        assert_eq!(result["matches"][2]["required"][0], "month");
        assert!(
            search(catalog(&fs).await.unwrap(), vec![], "帳單")
                .unwrap()
                .contains("billing")
        );
        assert!(search(catalog(&fs).await.unwrap(), vec![], " ").is_err());
    }

    #[tokio::test]
    async fn previews_use_the_runtime_renderer_and_confine_paths() {
        let fs = MemFs::default();
        let path = ".goose/recipes/test.json";
        fs.write(path,&json!({"title":"Cost","description":"check",
            "parameters":[{"key":"cost","description":"input","requirement":"required","input_type":"number"}],
            "prompt":"amount {{cost}}"}).to_string()).await.unwrap();
        for cost in [json!("bad"), json!(8)] {
            let args = json!({"action":"preview_recipe","path":path,"values":{"cost":cost}});
            let result = workspace_config::manage(&fs, &args).await;
            if cost.is_string() {
                assert!(result.is_err())
            } else {
                assert!(
                    result.unwrap()["prompt"]
                        .as_str()
                        .unwrap()
                        .contains("amount 8")
                )
            }
        }
        assert!(
            workspace_config::manage(
                &fs,
                &json!({"action":"preview_recipe","path":"AGENTS.md","values":{}})
            )
            .await
            .is_err()
        );
        let result = workspace_config::manage(
            &fs,
            &json!({"action":"preview_skill","name":"meeting-notes","args":"Q1 sales"}),
        )
        .await
        .unwrap();
        assert!(result["prompt"].as_str().unwrap().contains("Q1 sales"));
    }
}
