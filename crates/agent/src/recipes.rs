//! Goose recipe DTO + Goose's template renderer, with explicit browser capability checks.
use crate::Fs;
use goose_sdk_types::custom_requests::{
    RecipeDto, RecipeExtensionDto, RecipeParameterInputTypeDto, RecipeParameterRequirementDto,
};
use std::collections::BTreeMap;

pub fn command_args(rest: &str) -> Result<(String, &str), String> {
    if let Some(quoted) = rest.strip_prefix('"') {
        let mut escaped = false;
        for (index, c) in quoted.char_indices() {
            if !escaped && c == '"' {
                let end = index + 2;
                let path = serde_json::from_str(&rest[..end])
                    .map_err(|e| format!("Invalid quoted recipe path: {e}"))?;
                let args = rest[end..].trim_start();
                return Ok((path, args));
            }
            escaped = !escaped && c == '\\';
        }
        return Err("Recipe path is missing its closing quote".into());
    }
    let (path, args) = rest.split_once(char::is_whitespace).unwrap_or((rest, ""));
    Ok((path.into(), args.trim_start()))
}

pub async fn prepare(fs: &dyn Fs, path: &str, values: &str) -> Result<String, String> {
    prepare_with(fs, path, values, None).await
}

pub async fn prepare_shortcut(fs: &dyn Fs, path: &str, value: &str) -> Result<String, String> {
    prepare_with(fs, path, "", Some(value)).await
}

async fn prepare_with(
    fs: &dyn Fs,
    path: &str,
    values: &str,
    shortcut: Option<&str>,
) -> Result<String, String> {
    let path = crate::clean_path(path)?;
    let text = fs
        .read(&path)
        .await?
        .ok_or_else(|| format!("找不到 recipe：{path}"))?;
    if text.len() > 128 * 1024 {
        return Err("recipe 超過 128 KiB".into());
    }
    let recipe: RecipeDto = serde_yaml::from_str(&text).map_err(|e| format!("recipe YAML：{e}"))?;
    // Never silently ignore execution-changing options. These require the remote-extension /
    // child-session runners, not prompt text that merely claims to enable them.
    if recipe.sub_recipes.as_ref().is_some_and(|v| !v.is_empty()) {
        return Err("此 recipe 的 sub_recipes 尚未接至現有子代理 runner".into());
    }
    if recipe.response.is_some() {
        return Err("此 recipe 需要 response schema 驗證，目前尚未接上".into());
    }
    if recipe.retry.is_some() || recipe.settings.is_some() {
        return Err(
            "此 recipe 含 retry/settings 執行設定，目前尚未支援；不會忽略後直接執行".into(),
        );
    }
    for extension in recipe.extensions.as_deref().unwrap_or_default() {
        match extension {
            RecipeExtensionDto::Builtin {
                name,
                available_tools,
                ..
            }
            | RecipeExtensionDto::Platform {
                name,
                available_tools,
                ..
            } if ["developer-web", "todo", "memory", "chatrecall", "skills"]
                .contains(&name.as_str())
                && available_tools.is_none() => {}
            _ => return Err("recipe 指定的 extension 或工具限制尚未支援，未開始執行".into()),
        }
    }
    let mut supplied: BTreeMap<String, serde_json::Value> = if values.trim().is_empty() {
        BTreeMap::new()
    } else {
        serde_json::from_str(values).map_err(|e| format!("recipe 參數需為 JSON object：{e}"))?
    };
    if let Some(value) = shortcut.filter(|v| !v.is_empty()) {
        let parameters = recipe.parameters.as_deref().unwrap_or_default();
        let first = parameters
            .iter()
            .find(|p| p.default.is_none())
            .or_else(|| parameters.first());
        let first = first.ok_or("This shortcut does not accept an argument")?;
        let value = value
            .strip_prefix('"')
            .and_then(|v| v.strip_suffix('"'))
            .unwrap_or(value);
        supplied.insert(first.key.clone(), serde_json::Value::String(value.into()));
    }
    let mut context = BTreeMap::new();
    for p in recipe.parameters.as_deref().unwrap_or_default() {
        let v = supplied.remove(&p.key).or_else(|| {
            p.default
                .as_ref()
                .map(|s| serde_json::Value::String(s.clone()))
        });
        let Some(v) = v else {
            if matches!(p.requirement, RecipeParameterRequirementDto::Optional) {
                context.insert(p.key.clone(), serde_json::Value::String(String::new()));
                continue;
            }
            return Err(format!("recipe 缺少參數：{}（{}）", p.key, p.description));
        };
        let raw = match &v {
            serde_json::Value::String(s) => s.clone(),
            serde_json::Value::Number(n) => n.to_string(),
            serde_json::Value::Bool(b) => b.to_string(),
            _ => return Err(format!("參數 {} 必須為字串、數字或布林值", p.key)),
        };
        let v = match p.input_type {
            RecipeParameterInputTypeDto::Number => serde_json::from_str::<serde_json::Number>(&raw)
                .map(serde_json::Value::Number)
                .map_err(|_| format!("{} 必須為數字", p.key))?,
            RecipeParameterInputTypeDto::Boolean => serde_json::from_str::<bool>(&raw)
                .map(serde_json::Value::Bool)
                .map_err(|_| format!("{} 必須為 true/false", p.key))?,
            RecipeParameterInputTypeDto::Select => {
                if !p.options.as_ref().is_some_and(|o| o.contains(&raw)) {
                    return Err(format!("{} 不在 options 中", p.key));
                }
                serde_json::Value::String(raw)
            }
            RecipeParameterInputTypeDto::File => {
                let value = fs
                    .read(&crate::clean_path(&raw)?)
                    .await?
                    .ok_or_else(|| format!("找不到參數檔案 {raw}"))?;
                if value.len() > 128 * 1024 {
                    return Err("recipe file 參數超過 128 KiB".into());
                }
                serde_json::Value::String(value)
            }
            _ => serde_json::Value::String(raw),
        };
        context.insert(p.key.clone(), v);
    }
    if !supplied.is_empty() {
        return Err(format!(
            "未宣告的 recipe 參數：{}",
            supplied.keys().cloned().collect::<Vec<_>>().join(", ")
        ));
    }
    let instructions = recipe.instructions.unwrap_or_default();
    let prompt = recipe.prompt.unwrap_or_default();
    let template = format!(
        "Recipe: {}\nSource: {path}\n\n{instructions}\n\n{prompt}",
        recipe.title
    );
    let result = goose_context_management::templates::render(&template, &context)
        .map_err(|e| e.to_string())?;
    if result.len() > 256 * 1024 {
        return Err("recipe 展開內容超過 256 KiB".into());
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn recipe_commands_take_quoted_portable_paths() {
        assert_eq!(
            command_args(r#""recipes/我的 調查.yaml" {"limit":2}"#).unwrap(),
            ("recipes/我的 調查.yaml".into(), r#"{"limit":2}"#)
        );
        assert!(command_args(r#""unterminated"#).is_err());
    }

    #[tokio::test]
    async fn goose_recipe_parameters_are_checked_before_rendering() {
        let fs = crate::MemFs::default();
        fs.write("recipe.yaml","title: Review\ndescription: Review code\nprompt: 'Review {{ target }} for {{ rounds }} rounds'\nparameters:\n- key: target\n  input_type: string\n  requirement: required\n  description: File\n- key: rounds\n  input_type: number\n  requirement: optional\n  default: '2'\n  description: Count\n").await.unwrap();
        assert!(
            prepare(&fs, "recipe.yaml", r#"{"target":"src/main.rs"}"#)
                .await
                .unwrap()
                .contains("Review src/main.rs for 2 rounds")
        );
        assert!(prepare(&fs, "recipe.yaml", "{}").await.is_err());
        assert!(
            prepare(&fs, "recipe.yaml", r#"{"target":"x","rounds":"bad"}"#)
                .await
                .is_err()
        );
        assert!(
            prepare(&fs, "recipe.yaml", r#"{"target":"x","extra":"ignored?"}"#)
                .await
                .is_err()
        );
        fs.write(
            "unsupported.yaml",
            "title: x\ndescription: x\nsub_recipes:\n- name: y\n  path: y.yaml\n",
        )
        .await
        .unwrap();
        assert!(
            prepare(&fs, "unsupported.yaml", "{}")
                .await
                .unwrap_err()
                .contains("sub_recipes")
        );
    }
}
