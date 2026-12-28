//! UI entries resolve to a bounded workspace namespace and share agent-side validation.
use crate::{Fs, skills};
use goose_sdk_types::custom_requests::RecipeDto;
use serde_json::{Value, json};

pub use agent_wire::hooks::{HOOK_FILE, browser_hooks};

fn safe_parts(path: &str) -> bool {
    path.len() <= 500
        && !path.contains('\\')
        && !path.chars().any(char::is_control)
        && path.split('/').all(|p| !matches!(p, "" | "." | ".."))
}

fn skill_file(path: &str) -> Option<(&str, &str)> {
    for prefix in [".agents/skills/", ".goose/skills/"] {
        if let Some(rest) = path.strip_prefix(prefix) {
            return rest
                .split_once('/')
                .filter(|(name, _)| skills::valid_name(name));
        }
    }
    let (plugin, rest) = path
        .strip_prefix(".agents/plugins/")?
        .split_once("/skills/")?;
    let (name, file) = rest.split_once('/')?;
    (skills::valid_name(plugin) && skills::valid_name(name)).then_some((name, file))
}

fn is_recipe(path: &str) -> bool {
    path.strip_prefix(".goose/recipes/").is_some_and(|f| {
        !f.contains('/')
            && [".yaml", ".yml", ".json"]
                .iter()
                .any(|ext| f.ends_with(ext))
    })
}

fn editable(path: &str) -> bool {
    safe_parts(path)
        && (skill_file(path).is_some()
            || is_recipe(path)
            || matches!(
                path,
                "AGENTS.md" | ".goosehints" | HOOK_FILE | crate::command::SHORTCUTS_FILE
            ))
}

pub(crate) async fn recipe_paths(fs: &dyn Fs) -> Result<Vec<String>,String> {
    Ok(fs.list(".goose/recipes").await?.into_iter()
        .filter(|entry| !entry.is_dir)
        .map(|entry| format!(".goose/recipes/{}",entry.name))
        .filter(|path| editable(path))
        .collect())
}

pub async fn manage(fs: &dyn Fs, p: &Value) -> Result<Value, String> {
    let operation = p["action"].as_str().unwrap_or_default();
    if operation == "list" {
        let skills = skills::entries(fs)
            .await?
            .into_iter()
            .map(|(name, dir)| json!({"name":name,"path":format!("{dir}/SKILL.md")}))
            .collect::<Vec<_>>();
        let recipes = recipe_paths(fs).await?;
        let mut files = Vec::new();
        for path in [
            "AGENTS.md",
            ".goosehints",
            HOOK_FILE,
            crate::command::SHORTCUTS_FILE,
        ] {
            if fs.read(path).await?.is_some() {
                files.push(path);
            }
        }
        return Ok(
            json!({"skills":skills,"recipes":recipes,"files":files,"readOnly":fs.read_only()}),
        );
    }

    if operation == "capabilities" {
        return Ok(serde_json::json!(crate::capabilities::catalog(fs).await?));
    }
    if operation == "preview_skill" {
        let name = p["name"]
            .as_str()
            .filter(|s| !s.contains('/'))
            .ok_or("missing skill")?;
        let prompt = skills::load(fs, name, p["args"].as_str()).await?;
        return Ok(json!({"prompt":prompt}));
    }

    let path = p["path"]
        .as_str()
        .filter(|p| editable(p))
        .ok_or("ui.error.unsupported_settings_path")?;
    match operation {
        "preview_recipe" if is_recipe(path) => {
            crate::recipes::preview(fs, path, &p["values"].to_string()).await
        }
        "read" => {
            let content = fs.read(path).await?;
            if content.as_ref().is_some_and(|v| v.len() > 128 * 1024) {
                return Err("ui.settings_file_exceeds_128_kib.6282f3cd".into());
            }
            Ok(json!({"content":content,"readOnly":fs.read_only()}))
        }
        "write" => {
            let content = p["content"].as_str().ok_or("ui.error.file_content_required")?;
            if content.len() > 128 * 1024 {
                return Err("ui.settings_file_exceeds_128_kib.6282f3cd".into());
            }
            // Compare the editor's last read before replacing a workspace file.
            if p.get("previous").is_none()
                || fs.read(path).await?.as_deref() != p["previous"].as_str()
            {
                return Err("ui.error.settings_file_changed_save".into());
            }
            if let Some((name, "SKILL.md")) = skill_file(path) {
                skills::validate(content, name)?;
            }
            if is_recipe(path) {
                serde_yaml::from_str::<RecipeDto>(content)
                    .map_err(|e| format!("Recipe YAML/JSON: {e}"))?;
            }
            if path == crate::command::SHORTCUTS_FILE {
                crate::command::shortcuts(content)?;
            }
            if path == HOOK_FILE {
                browser_hooks(content)?;
            }
            fs.write(path, content).await?;
            Ok(json!({}))
        }
        "delete" => {
            if p.get("previous").is_none()
                || fs.read(path).await?.as_deref() != p["previous"].as_str()
            {
                return Err("ui.error.settings_file_changed_delete".into());
            }
            fs.delete(path).await?;
            Ok(json!({}))
        }
        _ => Err("ui.error.unknown_workspace_action".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[tokio::test]
    async fn installed_plugin_skill_and_editor_share_paths_and_validation() {
        let fs = Arc::new(crate::MemFs::default());
        let path = ".agents/plugins/review/skills/check/SKILL.md";
        let content = "---\nname: check\ndescription: checklist\n---\nCheck citations.";
        manage(
            fs.as_ref(),
            &json!({"action":"write","path":path,"content":content,"previous":null}),
        )
        .await
        .unwrap();
        let listed = manage(fs.as_ref(), &json!({"action":"list"}))
            .await
            .unwrap();
        assert_eq!(listed["skills"][0]["name"], "review:check");
        assert!(
            skills::load(fs.as_ref(), "review:check", None)
                .await
                .unwrap()
                .contains("Check citations.")
        );
        assert!(
            manage(
                fs.as_ref(),
                &json!({"action":"write","path":path,"content":"stale","previous":null})
            )
            .await
            .is_err()
        );
        assert!(
            manage(
                fs.as_ref(),
                &json!({"action":"read","path":".agents/skills/check/../private"})
            )
            .await
            .is_err()
        );
        let read_only = crate::ReadOnlyFs(fs.clone());
        assert!(
            manage(
                &read_only,
                &json!({"action":"delete","path":path,"previous":content})
            )
            .await
            .is_err()
        );
        manage(
            fs.as_ref(),
            &json!({"action":"delete","path":path,"previous":content}),
        )
        .await
        .unwrap();
        assert!(
            skills::load(fs.as_ref(), "review:check", None)
                .await
                .is_err()
        );
    }
}
