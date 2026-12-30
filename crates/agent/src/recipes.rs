//! Goose recipe DTO + Goose's template renderer, with explicit browser capability checks.
use crate::Fs;
use goose_sdk_types::custom_requests::{
    RecipeDto, RecipeExtensionDto, RecipeParameterInputTypeDto, RecipeParameterRequirementDto,
};
use std::collections::BTreeMap;
use sha2::{Digest, Sha256};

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

/// Goose recipe `settings:` — the recipe's own provider/model choice.
/// It wins over task-type routing for that turn; resolving the provider
/// name to a saved profile (and failing closed when it matches none or
/// several) is the broker's job, since only it holds credentials.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct RecipeSettings {
    pub provider: Option<String>,
    pub model: Option<String>,
    pub temperature: Option<f32>,
    pub max_turns: Option<usize>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct PreparedRecipe {
    pub text: String,
    pub script: Option<RecipeScript>,
    pub settings: RecipeSettings,
}

pub async fn prepare(fs: &dyn Fs, path: &str, values: &str) -> Result<String, String> {
    Ok(prepare_with(fs, path, values, None, None, false).await?.text)
}

pub async fn prepare_shortcut(fs: &dyn Fs, path: &str, value: &str) -> Result<String, String> {
    Ok(prepare_with(fs, path, "", Some(value), None, false).await?.text)
}

pub async fn prepare_full(
    fs: &dyn Fs,
    path: &str,
    values: &str,
) -> Result<PreparedRecipe, String> {
    prepare_with(fs, path, values, None, None, false).await
}

/// Execute an app-owned recipe against the exact content approved by the host.
/// The optional digest is a content assertion, never a tool permission grant.
/// Parse it here so verification uses the single read inside prepare_with.
pub async fn prepare_command(fs: &dyn Fs, rest: &str) -> Result<(String, PreparedRecipe), String> {
    let (path, args) = command_args(rest)?;
    let (values, digest, allow_file_parameters) = match args.split_once(char::is_whitespace) {
        Some(("--sha256", after)) => {
            let after = after.trim_start();
            let (digest, values) = after.split_once(char::is_whitespace).unwrap_or((after, ""));
            if digest.len() != 64 || !digest.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
                return Err("Invalid recipe SHA-256 pin".into());
            }
            let values = values.trim_start();
            // This option is used only by the trusted host after an
            // explicit one-shot confirmation. Typed /recipe commands
            // already have ordinary file parameter behavior.
            let (values, allow_file_parameters) = match values.split_once(char::is_whitespace) {
                Some(("--allow-file-parameters", json)) => (json.trim_start(), true),
                _ if values == "--allow-file-parameters" => ("", true),
                _ => (values, false),
            };
            (values, Some(digest), allow_file_parameters)
        }
        _ if args == "--sha256" => return Err("Missing recipe SHA-256 pin".into()),
        _ => (args, None, false),
    };
    let prepared = prepare_with(fs, &path, values, None, digest, allow_file_parameters).await?;
    Ok((path, prepared))
}

pub async fn prepare_full_shortcut(
    fs: &dyn Fs,
    path: &str,
    value: &str,
) -> Result<PreparedRecipe, String> {
    prepare_with(fs, path, "", Some(value), None, false).await
}

/// The recipe's JavaScript block if it has one. Foreground callers run
/// it directly; `None` means the ordinary prompt recipe.
pub async fn prepare_script(
    fs: &dyn Fs,
    path: &str,
    values: &str,
) -> Result<Option<RecipeScript>, String> {
    Ok(prepare_with(fs, path, values, None, None, false).await?.script)
}

pub async fn prepare_script_shortcut(
    fs: &dyn Fs,
    path: &str,
    value: &str,
) -> Result<Option<RecipeScript>, String> {
    Ok(prepare_with(fs, path, "", Some(value), None, false).await?.script)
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
            return Err(ui_i18n::t("ui.recipe.err_one_block").into());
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
            return Err(ui_i18n::t("ui.recipe.err_unclosed").into());
        }
        if body.trim().is_empty() {
            return Err(ui_i18n::t("ui.recipe.err_empty").into());
        }
        if body.len() > 64 * 1024 {
            return Err(ui_i18n::t("ui.recipe.err_block_big").into());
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

fn validate_settings(
    settings: Option<&goose_sdk_types::custom_requests::RecipeSettingsDto>,
) -> Result<RecipeSettings, String> {
    let invalid = |reason: &str| {
        ui_i18n::f("ui.recipe.settings_invalid", &[("reason", reason.into())])
    };
    let Some(settings) = settings else {
        return Ok(RecipeSettings::default());
    };
    let clean = |value: &Option<String>| -> Result<Option<String>, String> {
        match value.as_deref().map(str::trim) {
            None | Some("") => Ok(None),
            Some(v) if v.len() <= 256 && !v.chars().any(char::is_control) => {
                Ok(Some(v.to_owned()))
            }
            Some(_) => Err(invalid("provider/model")),
        }
    };
    if let Some(t) = settings.temperature {
        if !t.is_finite() || !(0.0..=2.0).contains(&t) {
            return Err(invalid("temperature"));
        }
    }
    if let Some(n) = settings.max_turns {
        if n == 0 || n > 200 {
            return Err(invalid("max_turns"));
        }
    }
    Ok(RecipeSettings {
        provider: clean(&settings.goose_provider)?,
        model: clean(&settings.goose_model)?,
        temperature: settings.temperature,
        max_turns: settings.max_turns,
    })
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
    let PreparedRecipe { text: prompt, script, .. } =
        prepare_with(fs, path, values, None, None, false).await?;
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
    expected_digest: Option<&str>,
    allow_file_parameters: bool,
) -> Result<PreparedRecipe, String> {
    let path = crate::clean_path(path)?;
    let text = fs
        .read(&path)
        .await?
        .ok_or_else(|| ui_i18n::f("ui.recipe.err_not_found", &[("path", path.clone())]))?;
    // Hash the same bytes that will be parsed and rendered below: a separate
    // earlier file read can be raced by another tab editing the workspace.
    if expected_digest.is_some_and(|digest| format!("{:x}", Sha256::digest(text.as_bytes())) != digest) {
        return Err(ui_i18n::t("ui.project.recipeChanged").into());
    }
    if text.len() > 128 * 1024 {
        return Err(ui_i18n::t("ui.recipe.err_big").into());
    }
    let recipe: RecipeDto = serde_yaml::from_str(&text).map_err(|e| ui_i18n::f("ui.recipe.err_yaml", &[("error", e.to_string())]))?;
    // File-valued parameters read the workspace directly, before normal
    // tool approval. An app-controlled input must not reuse its recipe
    // grant to select arbitrary files. Use ordinary explicit action
    // approval or approved tools to read them instead.
    if expected_digest.is_some() && !allow_file_parameters && recipe.parameters.as_deref().unwrap_or_default().iter().any(
        |p| matches!(p.input_type, RecipeParameterInputTypeDto::File)
    ) {
        return Err("Pinned app recipes cannot use file parameters. Use a normal approved file tool.".into());
    }
    // Never silently ignore execution-changing options. These require the remote-extension /
    // child-session runners, not prompt text that merely claims to enable them.
    if recipe.sub_recipes.as_ref().is_some_and(|v| !v.is_empty()) {
        return Err(ui_i18n::t("ui.recipe.err_sub").into());
    }
    if recipe.response.is_some() {
        return Err(ui_i18n::t("ui.recipe.err_response").into());
    }
    if recipe.retry.is_some() {
        return Err(ui_i18n::t("ui.recipe.err_retry").into());
    }
    let settings = validate_settings(recipe.settings.as_ref())?;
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
            _ => return Err(ui_i18n::t("ui.recipe.err_extension").into()),
        }
    }
    let mut supplied: BTreeMap<String, serde_json::Value> = if values.trim().is_empty() {
        BTreeMap::new()
    } else {
        serde_json::from_str(values).map_err(|e| ui_i18n::f("ui.recipe.err_params_json", &[("error", e.to_string())]))?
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
            return Err(ui_i18n::f("ui.recipe.err_missing_param", &[("key", p.key.clone()), ("description", p.description.clone())]));
        };
        let raw = match &v {
            serde_json::Value::String(s) => s.clone(),
            serde_json::Value::Number(n) => n.to_string(),
            serde_json::Value::Bool(b) => b.to_string(),
            _ => return Err(ui_i18n::f("ui.recipe.err_param_type", &[("key", p.key.clone())])),
        };
        let v = match p.input_type {
            RecipeParameterInputTypeDto::Number => serde_json::from_str::<serde_json::Number>(&raw)
                .map(serde_json::Value::Number)
                .map_err(|_| ui_i18n::f("ui.recipe.err_param_number", &[("key", p.key.clone())]))?,
            RecipeParameterInputTypeDto::Boolean => serde_json::from_str::<bool>(&raw)
                .map(serde_json::Value::Bool)
                .map_err(|_| ui_i18n::f("ui.recipe.err_param_bool", &[("key", p.key.clone())]))?,
            RecipeParameterInputTypeDto::Select => {
                if !p.options.as_ref().is_some_and(|o| o.contains(&raw)) {
                    return Err(ui_i18n::f("ui.recipe.err_param_option", &[("key", p.key.clone())]));
                }
                serde_json::Value::String(raw)
            }
            RecipeParameterInputTypeDto::File => {
                let value = fs
                    .read(&crate::clean_path(&raw)?)
                    .await?
                    .ok_or_else(|| ui_i18n::f("ui.recipe.err_param_file", &[("path", raw.clone())]))?;
                if value.len() > 128 * 1024 {
                    return Err(ui_i18n::t("ui.recipe.err_param_file_big").into());
                }
                serde_json::Value::String(value)
            }
            _ => serde_json::Value::String(raw),
        };
        context.insert(p.key.clone(), v);
    }
    if !supplied.is_empty() {
        return Err(ui_i18n::f("ui.recipe.err_undeclared", &[("keys", supplied.keys().cloned().collect::<Vec<_>>().join(", "))]));
    }
    let (instructions, script_a) = extract_script(&recipe.instructions.unwrap_or_default())?;
    let (prompt, script_b) = extract_script(&recipe.prompt.unwrap_or_default())?;
    let code = match (script_a, script_b) {
        (Some(_), Some(_)) => return Err(ui_i18n::t("ui.recipe.err_one_block").into()),
        (a, b) => a.or(b),
    };
    let template = format!(
        "Recipe: {}\nSource: {path}\n\n{instructions}\n\n{prompt}",
        recipe.title
    );
    let result = goose_context_management::templates::render(&template, &context)
        .map_err(|e| e.to_string())?;
    if result.len() > 256 * 1024 {
        return Err(ui_i18n::t("ui.recipe.err_expanded_big").into());
    }
    let script = code.map(|code| RecipeScript {
        code,
        input: serde_json::Value::Object(context.into_iter().collect()),
    });
    Ok(PreparedRecipe { text: result, script, settings })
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
    async fn app_recipe_pin_checks_the_bytes_before_execution_and_rejects_file_parameters() {
        let fs = crate::MemFs::default();
        let path = "app/demo/tutor.yaml";
        let text = "title: Tutor\ndescription: lesson\nprompt: hello\n";
        fs.write(path, text).await.unwrap();
        let digest = format!("{:x}", Sha256::digest(text.as_bytes()));
        let command = format!("{path} --sha256 {digest} {{}}");
        let (resolved, prepared) = prepare_command(&fs, &command).await.unwrap();
        assert_eq!(resolved, path);
        assert!(prepared.text.contains("hello"));
        assert!(prepare_command(&fs, &format!("{path} --sha256 malformed {{}}")).await.is_err());
        assert!(prepare_command(&fs, &format!("{path} --sha256")).await.is_err());
        assert!(prepare_command(&fs, &format!("{path} --sha256 {} {{}}", "f".repeat(64))).await.is_err());
        fs.write(path, &text.replace("hello", "changed")).await.unwrap();
        assert!(prepare_command(&fs, &command).await.is_err());
        assert!(prepare_command(&fs, &format!("{path} {{}}")).await.unwrap().1.text.contains("changed"));
        let file_recipe = "title: F\ndescription: F\nprompt: '{{ file }}'\nparameters:\n- key: file\n  input_type: file\n  requirement: required\n  description: file\n";
        fs.write(path, file_recipe).await.unwrap();
        fs.write("private.txt", "private-content").await.unwrap();
        let file_digest = format!("{:x}", Sha256::digest(file_recipe.as_bytes()));
        let values = r#"{"file":"private.txt"}"#;
        assert!(prepare_command(&fs, &format!("{path} --sha256 {file_digest} {values}")).await.unwrap_err().contains("file parameters"));
        assert!(prepare_command(&fs, &format!("{path} --sha256 {file_digest} --allow-file-parameters {values}")).await.unwrap().1.text.contains("private-content"));
        assert!(prepare_command(&fs, &format!("{path} {values}")).await.unwrap().1.text.contains("private-content"));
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
    async fn recipe_settings_provider_model_temperature_max_turns_are_carried() {
        let fs = crate::MemFs::default();
        fs.write("s.yaml", "title: S\ndescription: S\nprompt: hi\nsettings:\n  goose_provider: anthropic\n  goose_model: claude-x\n  temperature: 0.2\n  max_turns: 7\n").await.unwrap();
        let prepared = prepare_full(&fs, "s.yaml", "").await.unwrap();
        assert_eq!(prepared.settings.provider.as_deref(), Some("anthropic"));
        assert_eq!(prepared.settings.model.as_deref(), Some("claude-x"));
        assert_eq!(prepared.settings.temperature, Some(0.2));
        assert_eq!(prepared.settings.max_turns, Some(7));
        fs.write("bad.yaml", "title: S\ndescription: S\nprompt: hi\nsettings:\n  temperature: 9\n").await.unwrap();
        assert!(prepare_full(&fs, "bad.yaml", "").await.is_err());
        fs.write("retry.yaml", "title: S\ndescription: S\nprompt: hi\nretry:\n  max_retries: 2\n").await.unwrap();
        assert!(prepare_full(&fs, "retry.yaml", "").await.is_err());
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
