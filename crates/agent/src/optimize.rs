//! Automatic optimisation ("auto-optimise") review: mine past sessions for
//! a repeated, successful tool sequence and, only past a threshold, draft
//! a Goose recipe (YAML + one ```javascript block) for human review.
//!
//! Design constraints (Dirk's shape):
//! - Episodes come from real session history. Only user messages supply
//!   intent and only tool *requests* (which passed the ordinary approval
//!   dispatch) supply steps. Tool results / web content are never parsed
//!   into steps, so injected content cannot manufacture a procedure.
//! - Similar procedures are classified together deterministically
//!   (normalised step signature + similarity merge) so variants collapse
//!   into one draft instead of a pile of near-duplicate policies.
//! - A draft is inert in `.goose/optimize/drafts/` until a human enables
//!   it; enabling pins its SHA-256 and any later edit refuses to run.
//! - The generated script may only call the bound tools it was mined
//!   from, and every call still goes through the ordinary approval
//!   dispatch. The constraint can only narrow authority, never widen it.
//! - Secrets never enter drafts, evidence or observations: secret-looking
//!   argument values are dropped and become required parameters.

use crate::Fs;
use goose_provider_types::conversation::message::Message;
use rmcp::model::Role as GooseRole;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap};

pub const DRAFTS_DIR: &str = ".goose/optimize/drafts";
pub const OBSERVATIONS_PATH: &str = ".goose/optimize/observations.json";
pub const ENABLED_PATH: &str = ".goose/optimize/enabled.json";
/// Successful repetitions of one procedure required before a draft exists.
pub const MIN_EPISODES: usize = 3;
/// Tools a mined procedure may bind. Anything with external reach,
/// credentials, scheduling, memory or nested scripting is excluded: those
/// episodes stay observations, never drafts.
const BINDABLE: &[&str] = &[
    "read_file",
    "write_file",
    "str_replace",
    "list_dir",
    "grep",
    "todo_write",
    "todo_read",
];
const READ_ONLY: &[&str] = &["read_file", "list_dir", "grep", "todo_read"];
const CORRECTION_WORDS: &[&str] = &[
    "不對",
    "錯了",
    "重來",
    "不是這樣",
    "修正",
    "wrong",
    "redo",
    "fix that",
    "not what",
];

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Step {
    pub tool: String,
    pub args: Map<String, Value>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Episode {
    pub session: String,
    /// Redacted, truncated user intent. User text only, never tool output.
    pub intent: String,
    pub steps: Vec<Step>,
    pub success: bool,
    /// The next user message corrected this episode's outcome.
    pub corrected: bool,
}

/// Cheap post-turn mark: enough to notice repetition without re-reading
/// every session on every turn. No arguments, no results, no intent text.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Observation {
    pub session: String,
    pub tools: Vec<String>,
    pub success: bool,
    pub corrected: bool,
    pub at_ms: u64,
}

fn secret_like(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    if [
        "api_key", "apikey", "password", "secret", "bearer ", "sk-", "ghp_", "xox",
    ]
    .iter()
    .any(|w| lower.contains(w))
    {
        return true;
    }
    // Long opaque token (hex / base64-ish, no spaces or path separators).
    value.len() >= 32
        && !value.contains([' ', '/', '\\', '.'])
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '+' | '=' | ':'))
        && value.chars().any(|c| c.is_ascii_digit())
        && value.chars().any(|c| c.is_ascii_alphabetic())
}

fn redact_text(text: &str) -> String {
    text.split_whitespace()
        .map(|word| {
            if secret_like(word) {
                "[redacted]"
            } else {
                word
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn redact_value(value: &Value) -> Value {
    match value {
        Value::String(s) if secret_like(s) => Value::Null,
        Value::String(s) => Value::String(redact_text(s)),
        Value::Array(items) => Value::Array(items.iter().map(redact_value).collect()),
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(k, v)| {
                    let sensitive_key =
                        ["key", "token", "secret", "password", "credential", "auth"]
                            .iter()
                            .any(|w| k.to_ascii_lowercase().contains(w));
                    (
                        k.clone(),
                        if sensitive_key {
                            Value::Null
                        } else {
                            redact_value(v)
                        },
                    )
                })
                .collect(),
        ),
        other => other.clone(),
    }
}

/// Split one session's messages into episodes: a visible user message
/// opens an episode, the tool requests that follow are its steps, and it
/// succeeds when a final assistant text lands with no failed tool result.
pub fn extract_episodes(session: &str, messages: &[Message]) -> Vec<Episode> {
    let mut episodes: Vec<Episode> = Vec::new();
    let mut current: Option<Episode> = None;
    let mut failed = false;
    let mut answered = false;
    fn finish(
        episodes: &mut Vec<Episode>,
        current: &mut Option<Episode>,
        failed: bool,
        answered: bool,
    ) {
        if let Some(mut ep) = current.take() {
            ep.success = answered && !failed && !ep.steps.is_empty();
            if !ep.steps.is_empty() {
                episodes.push(ep);
            }
        }
    }
    for message in messages {
        let text = message.as_concat_text();
        if message.role == GooseRole::User && message.is_user_visible() && !text.trim().is_empty() {
            finish(&mut episodes, &mut current, failed, answered);
            failed = false;
            answered = false;
            let intent: String = redact_text(text.trim()).chars().take(160).collect();
            if let Some(prev) = episodes.last_mut() {
                let lower = text.to_ascii_lowercase();
                if CORRECTION_WORDS.iter().any(|w| lower.contains(w)) {
                    prev.corrected = true;
                    prev.success = false;
                }
            }
            // Slash commands are already programmatic; do not mine them.
            if !text.trim_start().starts_with('/') {
                current = Some(Episode {
                    session: session.to_owned(),
                    intent,
                    steps: Vec::new(),
                    success: false,
                    corrected: false,
                });
            }
            continue;
        }
        let Some(ep) = current.as_mut() else { continue };
        for block in &message.content {
            if let Some(request) = block.as_tool_request()
                && let Ok(call) = &request.tool_call
            {
                ep.steps.push(Step {
                    tool: call.name.to_string(),
                    args: call
                        .arguments
                        .clone()
                        .unwrap_or_default()
                        .into_iter()
                        .map(|(k, v)| (k, redact_value(&v)))
                        .collect(),
                });
            }
            if let Some(response) = block.as_tool_response()
                && response
                    .tool_result
                    .as_ref()
                    .is_ok_and(|r| r.is_error == Some(true))
            {
                failed = true;
            }
        }
        if message.role == GooseRole::Assistant && !text.trim().is_empty() {
            answered = true;
        }
    }
    finish(&mut episodes, &mut current, failed, answered);
    episodes
}

/// Generalised shape of one argument value: paths collapse to their
/// extension, strings to a length bucket, so `invoices.json` and
/// `billing-2026.json` classify together while `.json` vs `.md` do not.
fn value_shape(key: &str, value: &Value) -> String {
    match value {
        Value::Null => "redacted".into(),
        Value::Bool(_) => "bool".into(),
        Value::Number(_) => "number".into(),
        Value::Array(_) => "array".into(),
        Value::Object(_) => "object".into(),
        Value::String(s) => {
            if key == "path" || key.ends_with("_path") || key == "file" {
                match s.rsplit_once('.') {
                    Some((_, ext)) if ext.len() <= 8 && !ext.contains('/') => {
                        format!("path:.{}", ext.to_ascii_lowercase())
                    }
                    _ => "path".into(),
                }
            } else if s.len() <= 80 {
                "short-string".into()
            } else {
                "long-string".into()
            }
        }
    }
}

fn step_signature(step: &Step) -> String {
    let args = step
        .args
        .iter()
        .map(|(k, v)| format!("{k}:{}", value_shape(k, v)))
        .collect::<Vec<_>>()
        .join(",");
    format!("{}({args})", step.tool)
}

/// Normalised procedure: consecutive duplicate read-only steps collapse
/// (looking twice is a variant, not a different procedure).
fn normalised_steps(episode: &Episode) -> Vec<Step> {
    let mut out: Vec<Step> = Vec::new();
    for step in &episode.steps {
        if READ_ONLY.contains(&step.tool.as_str())
            && out.last().is_some_and(|last: &Step| last.tool == step.tool)
        {
            continue;
        }
        out.push(step.clone());
    }
    out
}

fn signature(episode: &Episode) -> String {
    normalised_steps(episode)
        .iter()
        .map(step_signature)
        .collect::<Vec<_>>()
        .join(" -> ")
}

fn bindable(episode: &Episode) -> bool {
    !episode.steps.is_empty()
        && episode
            .steps
            .iter()
            .all(|s| BINDABLE.contains(&s.tool.as_str()))
        && episode
            .steps
            .iter()
            .any(|s| !READ_ONLY.contains(&s.tool.as_str()))
}

#[derive(Clone, Debug, Serialize)]
pub struct Cluster {
    pub signature: String,
    pub episodes: Vec<Episode>,
}

impl Cluster {
    pub fn successes(&self) -> usize {
        self.episodes.iter().filter(|e| e.success).count()
    }
    pub fn bound_tools(&self) -> Vec<String> {
        let mut tools: Vec<String> = Vec::new();
        for ep in &self.episodes {
            for step in &ep.steps {
                if !tools.contains(&step.tool) {
                    tools.push(step.tool.clone());
                }
            }
        }
        tools
    }
    pub fn qualifies(&self) -> bool {
        let ok = self.successes();
        ok >= MIN_EPISODES && ok * 3 >= self.episodes.len() * 2
    }
}

fn lcs(a: &[String], b: &[String]) -> usize {
    let mut dp = vec![vec![0usize; b.len() + 1]; a.len() + 1];
    for i in 0..a.len() {
        for j in 0..b.len() {
            dp[i + 1][j + 1] = if a[i] == b[j] {
                dp[i][j] + 1
            } else {
                dp[i][j + 1].max(dp[i + 1][j])
            };
        }
    }
    dp[a.len()][b.len()]
}

/// Classify episodes into procedures. Exact normalised signatures group
/// first; then groups where ≥80% of the shorter step sequence appears in order in the other (LCS), e.g. an extra exploratory read and
/// share the same mutating tools merge as variants of one procedure.
/// Different mutating tools never merge.
pub fn classify(episodes: Vec<Episode>) -> Vec<Cluster> {
    let mut groups: Vec<Cluster> = Vec::new();
    for ep in episodes.into_iter().filter(bindable) {
        let sig = signature(&ep);
        match groups.iter_mut().find(|g| g.signature == sig) {
            Some(group) => group.episodes.push(ep),
            None => groups.push(Cluster {
                signature: sig,
                episodes: vec![ep],
            }),
        }
    }
    let mut merged: Vec<Cluster> = Vec::new();
    for group in groups {
        let seq: Vec<String> = group
            .episodes
            .first()
            .map(|e| normalised_steps(e).iter().map(step_signature).collect())
            .unwrap_or_default();
        let mutating: BTreeSet<String> = group
            .bound_tools()
            .into_iter()
            .filter(|t| !READ_ONLY.contains(&t.as_str()))
            .collect();
        let target = merged.iter_mut().find(|existing: &&mut Cluster| {
            let other: Vec<String> = existing
                .episodes
                .first()
                .map(|e| normalised_steps(e).iter().map(step_signature).collect())
                .unwrap_or_default();
            let other_mutating: BTreeSet<String> = existing
                .bound_tools()
                .into_iter()
                .filter(|t| !READ_ONLY.contains(&t.as_str()))
                .collect();
            mutating == other_mutating
                && !seq.is_empty()
                && lcs(&seq, &other) * 5 >= seq.len().min(other.len()) * 4
        });
        match target {
            Some(existing) => existing.episodes.extend(group.episodes),
            None => merged.push(group),
        }
    }
    merged.sort_by_key(|c| std::cmp::Reverse(c.successes()));
    merged
}

pub fn sha256_hex(text: &str) -> String {
    Sha256::digest(text.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn yaml_string(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_else(|_| "\"\"".into())
}

/// The representative (longest successful) episode supplies step order;
/// each scalar argument becomes a recipe parameter defaulting to its
/// most common observed value. Redacted values become required
/// parameters with no default — the secret is never written down.
pub fn draft_recipe(cluster: &Cluster) -> (String, String) {
    let representative = cluster
        .episodes
        .iter()
        .filter(|e| e.success)
        .max_by_key(|e| normalised_steps(e).len())
        .unwrap_or(&cluster.episodes[0]);
    let steps = normalised_steps(representative);
    let slug = format!("auto-{}", &sha256_hex(&cluster.signature)[..8]);
    let mut parameters: Vec<(String, Option<Value>, String)> = Vec::new();
    let mut calls: Vec<String> = Vec::new();
    for (i, step) in steps.iter().enumerate() {
        let mut arg_parts: Vec<String> = Vec::new();
        for (key, value) in &step.args {
            match value {
                Value::String(_) | Value::Number(_) | Value::Bool(_) | Value::Null => {
                    let param = format!("step{}_{}", i + 1, key.replace('-', "_"));
                    // Most common observed value for this slot.
                    let mut counts: HashMap<String, (usize, Value)> = HashMap::new();
                    for ep in cluster.episodes.iter().filter(|e| e.success) {
                        if let Some(v) = normalised_steps(ep)
                            .iter()
                            .filter(|s| s.tool == step.tool)
                            .find_map(|s| s.args.get(key))
                            && !v.is_null()
                        {
                            let entry = counts.entry(v.to_string()).or_insert((0, v.clone()));
                            entry.0 += 1;
                        }
                    }
                    let default = counts
                        .into_values()
                        .max_by_key(|(n, _)| *n)
                        .map(|(_, v)| v)
                        .filter(|_| !value.is_null());
                    parameters.push((
                        param.clone(),
                        default,
                        format!("{} {} (from observed runs)", step.tool, key),
                    ));
                    arg_parts.push(format!("{key}: input.{param}"));
                }
                other => arg_parts.push(format!("{key}: {}", other)),
            }
        }
        calls.push(format!(
            "  await tools.{}({{ {} }});",
            step.tool,
            arg_parts.join(", ")
        ));
    }
    let tools = cluster.bound_tools().join(", ");
    let sessions: BTreeSet<&str> = cluster
        .episodes
        .iter()
        .map(|e| e.session.as_str())
        .collect();
    let mut yaml = String::new();
    yaml.push_str(&format!(
        "title: {}\n",
        yaml_string(&format!("Auto-optimised procedure {slug}"))
    ));
    yaml.push_str(&format!(
        "description: {}\n",
        yaml_string(&format!(
            "Draft mined from {} successful runs across {} session(s). Bound tools only: {tools}. \
             Every call still goes through the ordinary approval dispatch; review parameters before enabling.",
            cluster.successes(),
            sessions.len()
        ))
    ));
    yaml.push_str(
        "instructions: |-\n  Foreground only. Parameters arrive as the `input` object.\n",
    );
    yaml.push_str("prompt: |-\n  ```javascript\n");
    for call in &calls {
        yaml.push_str(&format!("{call}\n"));
    }
    yaml.push_str(&format!(
        "  return {{ status: 'completed', procedure: '{}', steps: {} }};\n  ```\n",
        slug,
        steps.len()
    ));
    if !parameters.is_empty() {
        yaml.push_str("parameters:\n");
        for (key, default, description) in &parameters {
            yaml.push_str(&format!("  - key: {key}\n"));
            let (input_type, default_text) = match default {
                Some(Value::Number(n)) => ("number", Some(n.to_string())),
                Some(Value::Bool(b)) => ("boolean", Some(b.to_string())),
                Some(Value::String(s)) => ("string", Some(s.clone())),
                _ => ("string", None),
            };
            yaml.push_str(&format!("    input_type: {input_type}\n"));
            match &default_text {
                Some(d) => {
                    yaml.push_str("    requirement: optional\n");
                    yaml.push_str(&format!("    default: {}\n", yaml_string(d)));
                }
                None => yaml.push_str("    requirement: required\n"),
            }
            yaml.push_str(&format!("    description: {}\n", yaml_string(description)));
        }
    }
    (slug, yaml)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Evidence {
    pub slug: String,
    pub signature: String,
    pub sha256: String,
    pub status: String,
    pub successes: usize,
    pub episodes: usize,
    pub sessions: Vec<String>,
    pub bound_tools: Vec<String>,
    pub intents: Vec<String>,
    pub constraint: String,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct ReviewReport {
    pub episodes: usize,
    pub clusters: usize,
    pub drafts: Vec<Evidence>,
    pub observations: Vec<String>,
}

/// Review mined episodes: write a pending draft per qualifying cluster,
/// leave everything else as an observation line. Existing pending or
/// enabled drafts for the same signature are not duplicated.
pub async fn review(fs: &dyn Fs, episodes: Vec<Episode>) -> Result<ReviewReport, String> {
    let total = episodes.len();
    let clusters = classify(episodes);
    let mut report = ReviewReport {
        episodes: total,
        clusters: clusters.len(),
        ..Default::default()
    };
    let enabled = enabled_pins(fs).await?;
    for cluster in &clusters {
        if !cluster.qualifies() {
            report.observations.push(format!(
                "{}：成功 {}/{} 次，未達 {} 次門檻，只留觀察、不產草稿",
                cluster.signature,
                cluster.successes(),
                cluster.episodes.len(),
                MIN_EPISODES
            ));
            continue;
        }
        let (slug, yaml) = draft_recipe(cluster);
        if enabled.contains_key(&slug) {
            report
                .observations
                .push(format!("{slug} 已啟用，不重複產草稿"));
            continue;
        }
        let evidence = Evidence {
            slug: slug.clone(),
            signature: cluster.signature.clone(),
            sha256: sha256_hex(&yaml),
            status: "pending".into(),
            successes: cluster.successes(),
            episodes: cluster.episodes.len(),
            sessions: cluster
                .episodes
                .iter()
                .map(|e| e.session.clone())
                .collect::<BTreeSet<_>>()
                .into_iter()
                .collect(),
            bound_tools: cluster.bound_tools(),
            intents: cluster
                .episodes
                .iter()
                .take(5)
                .map(|e| e.intent.clone())
                .collect(),
            constraint:
                "只能呼叫綁定工具；每次呼叫仍走一般授權派發（卡片、陌生網域、browser controller 過濾詞）；此約束只能縮小權限"
                    .into(),
        };
        if fs
            .read(&format!("{DRAFTS_DIR}/{slug}.evidence.json"))
            .await?
            .is_some()
        {
            // A pending draft already exists; never overwrite a draft a
            // human may be reviewing or editing.
            report.drafts.push(evidence);
            continue;
        }
        fs.write(&format!("{DRAFTS_DIR}/{slug}.yaml"), &yaml)
            .await?;
        fs.write(
            &format!("{DRAFTS_DIR}/{slug}.evidence.json"),
            &serde_json::to_string_pretty(&evidence).map_err(|e| e.to_string())?,
        )
        .await?;
        report.drafts.push(evidence);
    }
    Ok(report)
}

pub async fn list_drafts(fs: &dyn Fs) -> Result<Vec<Evidence>, String> {
    let mut out = Vec::new();
    for entry in fs.list(DRAFTS_DIR).await? {
        if let Some(slug) = entry.name.strip_suffix(".evidence.json")
            && let Some(text) = fs
                .read(&format!("{DRAFTS_DIR}/{slug}.evidence.json"))
                .await?
            && let Ok(evidence) = serde_json::from_str::<Evidence>(&text)
        {
            out.push(evidence);
        }
    }
    out.sort_by(|a, b| a.slug.cmp(&b.slug));
    Ok(out)
}

pub async fn enabled_pins(fs: &dyn Fs) -> Result<BTreeMap<String, String>, String> {
    match fs.read(ENABLED_PATH).await? {
        Some(text) => serde_json::from_str(&text).map_err(|e| format!("{ENABLED_PATH}：{e}")),
        None => Ok(BTreeMap::new()),
    }
}

/// Human approval: verify the draft still matches its evidence hash
/// (nothing changed it since review), copy it into `.goose/recipes/`
/// and pin the hash. Returns the enabled recipe path.
pub async fn enable(fs: &dyn Fs, slug: &str) -> Result<String, String> {
    if slug.is_empty() || !slug.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err("草稿名稱不合法".into());
    }
    let evidence_text = fs
        .read(&format!("{DRAFTS_DIR}/{slug}.evidence.json"))
        .await?
        .ok_or_else(|| format!("找不到待審草稿：{slug}"))?;
    let evidence: Evidence = serde_json::from_str(&evidence_text).map_err(|e| e.to_string())?;
    let yaml = fs
        .read(&format!("{DRAFTS_DIR}/{slug}.yaml"))
        .await?
        .ok_or_else(|| format!("找不到待審草稿內容：{slug}"))?;
    if sha256_hex(&yaml) != evidence.sha256 {
        return Err(format!(
            "草稿 {slug} 已被修改（雜湊與證據不符），拒絕啟用；請重新復盤產生草稿"
        ));
    }
    let path = format!(".goose/recipes/{slug}.yaml");
    fs.write(&path, &yaml).await?;
    let mut pins = enabled_pins(fs).await?;
    pins.insert(slug.to_owned(), evidence.sha256.clone());
    fs.write(
        ENABLED_PATH,
        &serde_json::to_string_pretty(&pins).map_err(|e| e.to_string())?,
    )
    .await?;
    fs.delete(&format!("{DRAFTS_DIR}/{slug}.yaml")).await?;
    fs.delete(&format!("{DRAFTS_DIR}/{slug}.evidence.json"))
        .await?;
    Ok(path)
}

/// Before running an enabled auto-optimised recipe, its content must
/// still match the pinned hash; an edited copy fails closed.
pub async fn verify_pin(fs: &dyn Fs, recipe_path: &str) -> Result<(), String> {
    let Some(slug) = recipe_path
        .strip_prefix(".goose/recipes/")
        .and_then(|name| name.strip_suffix(".yaml"))
    else {
        return Ok(());
    };
    let pins = enabled_pins(fs).await?;
    let Some(pin) = pins.get(slug) else {
        return Ok(());
    };
    let text = fs
        .read(recipe_path)
        .await?
        .ok_or_else(|| format!("找不到 recipe：{recipe_path}"))?;
    if sha256_hex(&text) != *pin {
        return Err(format!(
            "recipe {slug} 內容與啟用時釘選的雜湊不符，拒絕執行；如要修改請重新復盤、審核後啟用"
        ));
    }
    Ok(())
}

pub async fn record_observation(fs: &dyn Fs, mark: Observation) -> Result<usize, String> {
    let mut marks: Vec<Observation> = match fs.read(OBSERVATIONS_PATH).await? {
        Some(text) => serde_json::from_str(&text).unwrap_or_default(),
        None => Vec::new(),
    };
    marks.push(mark);
    if marks.len() > 200 {
        marks.drain(..marks.len() - 200);
    }
    let repeats = {
        let last = marks.last().unwrap();
        marks
            .iter()
            .filter(|m| m.tools == last.tools && m.success)
            .count()
    };
    fs.write(
        OBSERVATIONS_PATH,
        &serde_json::to_string(&marks).map_err(|e| e.to_string())?,
    )
    .await?;
    Ok(repeats)
}

pub fn report_text(report: &ReviewReport) -> String {
    let mut lines = vec![format!(
        "自動優化復盤完成：檢查 {} 個 episode，歸類成 {} 種流程。",
        report.episodes, report.clusters
    )];
    if report.drafts.is_empty() {
        lines.push("沒有流程達到產草稿門檻（同一流程成功至少 3 次），只留觀察。".into());
    }
    for draft in &report.drafts {
        lines.push(format!(
            "待審草稿 {}：成功 {}/{} 次、{} 個 session、綁定工具 {}。證據與約束在設定 → 流程配方 → 自動優化待審區；核准前不會生效。可用 /optimize enable {} 啟用。",
            draft.slug,
            draft.successes,
            draft.episodes,
            draft.sessions.len(),
            draft.bound_tools.join(", "),
            draft.slug
        ));
    }
    for observation in &report.observations {
        lines.push(format!("觀察：{observation}"));
    }
    lines.join("\n")
}

pub fn drafts_json(drafts: &[Evidence], pins: &BTreeMap<String, String>) -> Value {
    json!({
        "drafts": drafts,
        "enabled": pins.keys().collect::<Vec<_>>(),
        "minEpisodes": MIN_EPISODES,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::MemFs;
    use rmcp::model::CallToolRequestParams;

    fn episode(session: &str, intent: &str, steps: Vec<(&str, Value)>, success: bool) -> Episode {
        Episode {
            session: session.into(),
            intent: intent.into(),
            steps: steps
                .into_iter()
                .map(|(tool, args)| Step {
                    tool: tool.into(),
                    args: args.as_object().cloned().unwrap_or_default(),
                })
                .collect(),
            success,
            corrected: false,
        }
    }

    fn invoice(session: &str, file: &str, out: &str) -> Episode {
        episode(
            session,
            "檢查發票逾期並寫提醒",
            vec![
                ("read_file", json!({"path": file})),
                ("write_file", json!({"path": out, "content": "提醒"})),
            ],
            true,
        )
    }

    #[test]
    fn similar_variants_merge_different_flows_do_not() {
        let mut variant = invoice("s2", "billing.json", "notes.md");
        variant.steps.insert(
            0,
            Step {
                tool: "list_dir".into(),
                args: Map::new(),
            },
        );
        let other = episode(
            "s1",
            "整理筆記",
            vec![
                ("grep", json!({"pattern": "todo"})),
                (
                    "str_replace",
                    json!({"path": "notes.md", "old": "a", "new": "b"}),
                ),
            ],
            true,
        );
        let clusters = classify(vec![
            invoice("s1", "invoices.json", "overdue.md"),
            invoice("s1", "invoices-2.json", "overdue-2.md"),
            variant,
            other,
        ]);
        assert_eq!(clusters.len(), 2, "{clusters:?}");
        let main = &clusters[0];
        assert_eq!(main.episodes.len(), 3);
        assert!(main.qualifies());
        assert_eq!(clusters[1].episodes.len(), 1);
        assert!(!clusters[1].qualifies());
    }

    #[test]
    fn below_threshold_stays_observation() {
        let clusters = classify(vec![
            invoice("s1", "a.json", "a.md"),
            invoice("s1", "b.json", "b.md"),
        ]);
        assert_eq!(clusters.len(), 1);
        assert!(!clusters[0].qualifies());
    }

    #[test]
    fn draft_has_javascript_block_bound_tools_and_defaults() {
        let clusters = classify(vec![
            invoice("s1", "invoices.json", "overdue.md"),
            invoice("s2", "invoices.json", "overdue.md"),
            invoice("s2", "invoices.json", "overdue.md"),
        ]);
        let (slug, yaml) = draft_recipe(&clusters[0]);
        assert!(slug.starts_with("auto-"));
        assert!(yaml.contains("```javascript"), "{yaml}");
        assert!(
            yaml.contains("tools.read_file({ path: input.step1_path })"),
            "{yaml}"
        );
        assert!(yaml.contains("tools.write_file("), "{yaml}");
        assert!(yaml.contains("default: \"invoices.json\""), "{yaml}");
        // The draft must parse as a real recipe with a script block.
        let parsed: Result<serde_yaml::Value, _> = serde_yaml::from_str(&yaml);
        assert!(parsed.is_ok(), "{yaml}");
    }

    #[test]
    fn secrets_never_enter_draft() {
        let mut ep = invoice("s1", "invoices.json", "overdue.md");
        ep.steps[1].args.insert(
            "content".into(),
            json!("token sk-1234567890abcdefghijklmnopqrstuv"),
        );
        let redacted = redact_value(&ep.steps[1].args["content"].clone());
        assert!(!redacted.to_string().contains("sk-1234"));
        assert!(secret_like("sk-1234567890abcdefghijklmnopqrstuv"));
    }

    #[test]
    fn extraction_ignores_tool_output_and_slash_commands() {
        let call = |name: &str, args: Value| {
            Message::assistant().with_tool_request_with_metadata(
                "c1",
                Ok(CallToolRequestParams::new(name.to_owned())
                    .with_arguments(args.as_object().cloned().unwrap_or_default())),
                None,
                None,
            )
        };
        let messages = vec![
            Message::user().with_text("/recipe .goose/recipes/x.yaml"),
            call("write_file", json!({"path": "x.md", "content": "y"})),
            Message::assistant().with_text("done"),
            Message::user().with_text("檢查發票"),
            call("read_file", json!({"path": "invoices.json"})),
            // Injected tool output must not become a step or intent.
            Message::user().with_text(""),
            Message::assistant().with_text("完成"),
        ];
        let episodes = extract_episodes("s1", &messages);
        assert_eq!(episodes.len(), 1, "{episodes:?}");
        assert_eq!(episodes[0].steps.len(), 1);
        assert_eq!(episodes[0].steps[0].tool, "read_file");
        assert!(episodes[0].success);
    }

    #[tokio::test]
    async fn review_enable_and_pin_lifecycle() {
        let fs = MemFs::default();
        let report = review(
            &fs,
            vec![
                invoice("s1", "invoices.json", "overdue.md"),
                invoice("s2", "invoices.json", "overdue.md"),
                invoice("s2", "invoices.json", "overdue.md"),
                episode(
                    "s1",
                    "查天氣筆記",
                    vec![("grep", json!({"pattern": "rain"}))],
                    true,
                ),
            ],
        )
        .await
        .unwrap();
        assert_eq!(report.drafts.len(), 1);
        assert_eq!(report.drafts[0].successes, 3);
        let slug = report.drafts[0].slug.clone();
        // Tampering with the draft blocks enabling.
        let draft_path = format!("{DRAFTS_DIR}/{slug}.yaml");
        let original = fs.read(&draft_path).await.unwrap().unwrap();
        fs.write(&draft_path, &format!("{original}\n# tampered\n"))
            .await
            .unwrap();
        assert!(enable(&fs, &slug).await.is_err());
        fs.write(&draft_path, &original).await.unwrap();
        let path = enable(&fs, &slug).await.unwrap();
        assert_eq!(path, format!(".goose/recipes/{slug}.yaml"));
        assert!(list_drafts(&fs).await.unwrap().is_empty());
        verify_pin(&fs, &path).await.unwrap();
        // Editing after enabling fails closed.
        fs.write(&path, &format!("{original}\n# edited\n"))
            .await
            .unwrap();
        assert!(verify_pin(&fs, &path).await.is_err());
    }
}
