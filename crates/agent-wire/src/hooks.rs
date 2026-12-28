pub const HOOK_FILE: &str = ".goose/browser-hooks.json";

#[derive(Default, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BrowserHooks {
    #[serde(default)]
    pub before_prompt: String,
    #[serde(default)]
    pub review_durable_updates: bool,
}


pub fn browser_hooks(content: &str) -> Result<BrowserHooks, String> {
    let hooks: BrowserHooks = serde_json::from_str(content).map_err(|e| e.to_string())?;
    if hooks.before_prompt.len() > 16 * 1024 {
        return Err("before_prompt exceeds 16 KiB".into());
    }
    Ok(hooks)
}
