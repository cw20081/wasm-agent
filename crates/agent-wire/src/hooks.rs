pub const HOOK_FILE: &str = ".goose/browser-hooks.json";

#[derive(Default, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BrowserHooks {
    #[serde(default)]
    pub before_prompt: String,
    #[serde(default)]
    pub review_durable_updates: bool,
    #[serde(default)]
    pub after_turn_background: Option<BackgroundHook>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BackgroundHook {
    pub task: String,
    #[serde(default)]
    pub provider_id: Option<String>,
    #[serde(default)]
    pub include_context: bool,
}

pub fn browser_hooks(content: &str) -> Result<BrowserHooks, String> {
    let hooks: BrowserHooks = serde_json::from_str(content).map_err(|e| e.to_string())?;
    if hooks.before_prompt.len() > 16 * 1024 {
        return Err("before_prompt exceeds 16 KiB".into());
    }
    if let Some(hook) = &hooks.after_turn_background {
        if hook.task.trim().is_empty()
            || hook.task.len() > 8192
            || hook.provider_id.as_ref().is_some_and(|id| {
                id.len() > 80 || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            })
        {
            return Err("Invalid after_turn_background hook".into());
        }
    }
    Ok(hooks)
}
