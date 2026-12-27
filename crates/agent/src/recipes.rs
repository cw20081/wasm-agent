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

/// A recipe's ```javascript block, ready for `run_javascript`:
/// parameters arrive as the JSON `input` object, and the code may
/// call `tools.<name>(args)` through the ordinary approval policy.
#[derive(Clone, Debug, PartialEq)]
pub struct RecipeScript {
    pub code: String,
    pub input: serde_json::Value,
}

pub async fn prepare(fs: &dyn Fs, path: &str, values: &str) -> Result<String, String> {
    Ok(prepare_with(fs, path, values, None).await?.0)
}

pub async fn prepare_shortcut(fs: &dyn Fs, path: &str, value: &str) -> Result<String, String> {
    Ok(prepare_with(fs, path, "", Some(value)).await?.0)
}

/// The recipe's JavaScript block if it has one. Foreground callers run
/// it directly; `None` means the ordinary prompt recipe.
pub async fn prepare_script(
    fs: &dyn Fs,
    path: &str,
    values: &str,
) -> Result<Option<RecipeScript>, String> {
    Ok(prepare_with(fs, path, values, None).await?.1)
}

pub async fn prepare_script_shortcut(
    fs: &dyn Fs,
    path: &str,
    value: &str,
) -> Result<Option<RecipeScript>, String> {
    Ok(prepare_with(fs, path, "", Some(value)).await?.1)
}

/// Extract the single ```javascript / ```js fenced block from recipe
/// text, returning the text with the block replaced by a placeholder
/// (so template rendering never sees JS `{{ }}`) and the code.
/// More than one block, an unclosed fence, or empty code is an error:
/// never guess which block was meant to run.
fn extract_script(text: &str) -> Result<(String, Option<String>), String> {
    let mut out = String::new();
    let mut code: Option<String> = None;
    let mut lines = text.lines().peekable();
    while let Some(line) = lines.next() {
        let fence = line.trim();
        let info = fence.strip_prefix("```").unwrap_or("");
        let lang = info.split_whitespace().next().unwrap_or("").to_ascii_lowercase();
        let is_js = fence.starts_with("```") && matches!(lang.as_str(), "javascript" | "js");
        if !is_js {
            out.push_str(line);
            out.push('\n');
            continue;
        }
        if code.is_some() {
            return Err("recipe 只能有一個 javascript 區塊".into());
        }
        let mut body = String::new();
        let mut closed = false;
        for inner in lines.by_ref() {
            if inner.trim() == "```" {
                closed = true;
                break;
            }
            body.push_str(inner);
            body.push('\n');
        }
        if !closed {
            return Err("recipe javascript 區塊未關閉（缺少 ```）".into());
        }
        if body.trim().is_empty() {
            return Err("recipe javascript 區塊是空的".into());
        }
        if body.len() > 64 * 1024 {
            return Err("recipe javascript 區塊超過 64 KiB".into());
        }
        code = Some(wrap_iife(body.trim()));
        out.push_str("[JavaScript block: executed via run_javascript; parameters are the `input` object, tools are `tools.<name>(args)`]\n");
    }
    Ok((out, code))
}

/// `function () { ... }()` / `(async () => { ... })()` as the whole
/// block: return its value from the async function body the sandbox
/// runs. Plain bodies with their own `return` pass through unchanged.
fn wrap_iife(code: &str) -> String {
    let head = code.trim_start();
    let expression = head.trim_end().trim_end_matches(';').trim_end();
    // A whole-block function expression/declaration: invoke it (an
    // uninvoked arrow would otherwise silently succeed doing nothing).
    // An already-invoked IIFE is returned as-is, never double-invoked.
    let function_form = head.starts_with("function")
        || head.starts_with("async function")
        || head.starts_with("(async")
        || head.starts_with("(()")
        || head.starts_with("async ()")
        || head.starts_with("async(")
        || head.starts_with("() =>")
        || head.starts_with("()=>");
    if !function_form {
        return code.to_owned();
    }
    if expression.ends_with("()") && (head.starts_with('(') || expression.ends_with("}()")) {
        return format!("return await ({expression});");
    }
    // A named helper followed by statements is an ordinary function body.
    if (head.starts_with("function") || head.starts_with("async function"))
        && !expression.ends_with('}')
    {
        return code.to_owned();
    }
    format!("return await ({expression})();")
}

pub(crate) fn metadata(path: &str, text: &str) -> Result<serde_json::Value, String> {
    let recipe: RecipeDto = serde_yaml::from_str(text).map_err(|e| e.to_string())?;
    let script = extract_script(recipe.prompt.as_deref().unwrap_or_default())?
        .1
        .is_some()
        || extract_script(recipe.instructions.as_deref().unwrap_or_default())?
            .1
            .is_some();
    Ok(
        serde_json::json!({"kind":"recipe","name":recipe.title,"description":recipe.description,
        "path":path,"parameters":recipe.parameters.unwrap_or_default(),"script":script}),
    )
}

pub(crate) async fn preview(
    fs: &dyn Fs,
    path: &str,
    values: &str,
) -> Result<serde_json::Value, String> {
    let (prompt, script) = prepare_with(fs, path, values, None).await?;
    if let Some(script) = script {
        crate::optimize::verify_pin(fs, path).await?;
        Ok(serde_json::json!({"code":script.code,"input":script.input}))
    } else {
        Ok(serde_json::json!({"prompt":prompt}))
    }
}

async fn prepare_with(
    fs: &dyn Fs,
    path: &str,
    values: &str,
    shortcut: Option<&str>,
) -> Result<(String, Option<RecipeScript>), String> {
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
    let (instructions, script_a) = extract_script(&recipe.instructions.unwrap_or_default())?;
    let (prompt, script_b) = extract_script(&recipe.prompt.unwrap_or_default())?;
    let code = match (script_a, script_b) {
        (Some(_), Some(_)) => return Err("recipe 只能有一個 javascript 區塊".into()),
        (a, b) => a.or(b),
    };
    let template = format!(
        "Recipe: {}\nSource: {path}\n\n{instructions}\n\n{prompt}",
        recipe.title
    );
    let result = goose_context_management::templates::render(&template, &context)
        .map_err(|e| e.to_string())?;
    if result.len() > 256 * 1024 {
        return Err("recipe 展開內容超過 256 KiB".into());
    }
    let script = code.map(|code| RecipeScript {
        code,
        input: serde_json::Value::Object(context.into_iter().collect()),
    });
    Ok((result, script))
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
    async fn recipe_javascript_block_becomes_script_with_parameter_input() {
        let fs = crate::MemFs::default();
        fs.write("check.yaml", "title: Check\ndescription: Check invoices\nprompt: |-\n  Run this:\n  ```javascript\n  const rows = JSON.parse(await tools.read_file({path: input.file}));\n  if (rows.length) await tools.write_file({path: 'out.md', content: String(rows.length)});\n  return {count: rows.length, tpl: `x{{y}}`};\n  ```\nparameters:\n- key: file\n  input_type: string\n  requirement: required\n  description: Input\n- key: limit\n  input_type: number\n  requirement: optional\n  default: '3'\n  description: Limit\n").await.unwrap();
        let script = prepare_script(&fs, "check.yaml", r#"{"file":"invoices.json"}"#)
            .await
            .unwrap()
            .expect("script");
        assert!(script.code.contains("tools.read_file"), "{}", script.code);
        assert_eq!(script.input["file"], "invoices.json");
        assert_eq!(script.input["limit"], 3);
        // Prompt text renders without the JS block (no template clash).
        let text = prepare(&fs, "check.yaml", r#"{"file":"invoices.json"}"#)
            .await
            .unwrap();
        assert!(text.contains("executed via run_javascript"), "{text}");
        assert!(!text.contains("tools.read_file"), "{text}");
        // IIFE form returns its value.
        fs.write("iife.yaml", "title: I\ndescription: I\nprompt: |-\n  ```js\n  async function () { return await tools.todo_read({}); }()\n  ```\n").await.unwrap();
        let script = prepare_script(&fs, "iife.yaml", "").await.unwrap().unwrap();
        assert!(
            script.code.starts_with("return await (async function"),
            "{}",
            script.code
        );
        // No block: ordinary prompt recipe.
        fs.write("plain.yaml", "title: P\ndescription: P\nprompt: hello\n")
            .await
            .unwrap();
        assert!(
            prepare_script(&fs, "plain.yaml", "")
                .await
                .unwrap()
                .is_none()
        );
        // Two blocks / unclosed: fail closed.
        fs.write("two.yaml", "title: T\ndescription: T\nprompt: |-\n  ```javascript\n  return 1;\n  ```\n  ```javascript\n  return 2;\n  ```\n").await.unwrap();
        assert!(prepare_script(&fs, "two.yaml", "").await.is_err());
        fs.write(
            "open.yaml",
            "title: O\ndescription: O\nprompt: |-\n  ```javascript\n  return 1;\n",
        )
        .await
        .unwrap();
        assert!(prepare_script(&fs, "open.yaml", "").await.is_err());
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
    #[tokio::test]
    async fn stress_script_fence_and_function_expression_shapes(){
        let fs=crate::MemFs::default();
        // Case-insensitive fence + info string.
        fs.write("a.yaml","title: A\ndescription: A\nprompt: |-\n  ```JavaScript title=run\n  return 1;\n  ```\n").await.unwrap();
        assert!(prepare_script(&fs,"a.yaml","").await.unwrap().is_some(),"capitalised fence ignored");
        // Arrow function expression without invocation must run, not silently no-op.
        fs.write("b.yaml","title: B\ndescription: B\nprompt: |-\n  ```javascript\n  async () => { return await tools.todo_read({}); }\n  ```\n").await.unwrap();
        let script=prepare_script(&fs,"b.yaml","").await.unwrap().unwrap();
        assert!(script.code.contains(")()")||script.code.contains(") ()"),"arrow not invoked: {}",script.code);
        // Named function declaration likewise.
        fs.write("c.yaml","title: C\ndescription: C\nprompt: |-\n  ```javascript\n  async function main() { return 2; }\n  ```\n").await.unwrap();
        let script=prepare_script(&fs,"c.yaml","").await.unwrap().unwrap();
        assert!(script.code.trim_end().ends_with(")();"),"named fn not invoked: {}",script.code);
        // Already-invoked IIFE must not be double-invoked.
        fs.write("d.yaml","title: D\ndescription: D\nprompt: |-\n  ```javascript\n  (async () => { return 3; })()\n  ```\n").await.unwrap();
        let script=prepare_script(&fs,"d.yaml","").await.unwrap().unwrap();
        assert!(!script.code.contains(")()();"),"double invoke: {}",script.code);
        // Plain body unchanged.
        fs.write("e.yaml","title: E\ndescription: E\nprompt: |-\n  ```javascript\n  const x = 1;\n  return x;\n  ```\n").await.unwrap();
        let script=prepare_script(&fs,"e.yaml","").await.unwrap().unwrap();
        assert!(script.code.starts_with("const x"),"{}",script.code);
    }

    #[tokio::test]
    async fn stress_recipe_branches_and_parameter_failures() {
        let fs = crate::MemFs::default();
        // Condition branches both preserved verbatim for the sandbox.
        fs.write("branch.yaml", "title: B\ndescription: B\nprompt: |-\n  ```javascript\n  const rows = JSON.parse(await tools.read_file({path: input.file}));\n  if (rows.length > input.limit) { await tools.write_file({path: 'alert.md', content: 'over'}); return {branch: 'over'}; }\n  await tools.write_file({path: 'ok.md', content: 'ok'});\n  return {branch: 'ok'};\n  ```\nparameters:\n- key: file\n  input_type: string\n  requirement: required\n  description: Input\n- key: limit\n  input_type: number\n  requirement: optional\n  default: '3'\n  description: Limit\n").await.unwrap();
        let script = prepare_script(&fs, "branch.yaml", r#"{"file":"data.json","limit":5}"#).await.unwrap().unwrap();
        assert!(script.code.contains("branch: 'over'") && script.code.contains("branch: 'ok'"));
        assert_eq!(script.input["limit"], 5);
        // Failure recovery shapes: missing required, bad JSON, non-object,
        // unknown parameter, wrong type, missing file, bad YAML.
        assert!(prepare_script(&fs, "branch.yaml", "{}").await.is_err());
        assert!(prepare_script(&fs, "branch.yaml", "{not json").await.is_err());
        assert!(prepare_script(&fs, "branch.yaml", "[1,2]").await.is_err());
        assert!(prepare_script(&fs, "branch.yaml", r#"{"file":"x","nope":1}"#).await.is_err());
        assert!(prepare_script(&fs, "branch.yaml", r#"{"file":"x","limit":"abc"}"#).await.is_err());
        assert!(prepare_script(&fs, "missing.yaml", "{}").await.is_err());
        fs.write("bad.yaml", "title: [unclosed\n").await.unwrap();
        assert!(prepare_script(&fs, "bad.yaml", "{}").await.is_err());
        // Empty / oversized script fail closed.
        fs.write("empty.yaml", "title: E\ndescription: E\nprompt: |-\n  ```javascript\n  ```\n").await.unwrap();
        assert!(prepare_script(&fs, "empty.yaml", "{}").await.is_err());
    }

}
