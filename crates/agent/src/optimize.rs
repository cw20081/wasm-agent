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
    let labels = ["password", "passwd", "token", "secret", "api_key", "apikey", "credential", "auth"];
    let mut out: Vec<String> = Vec::new();
    let mut redact_next = false;
    for word in text.split_whitespace() {
        let lower = word.to_ascii_lowercase();
        let label = lower.trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '_');
        if redact_next && !matches!(word, "=" | ":") {
            out.push("[redacted]".into());
            redact_next = false;
            continue;
        }
        if labels.iter().any(|l| lower == format!("{l}:") || lower == format!("{l}=")) {
            out.push("[redacted]".into());
            redact_next = true;
            continue;
        }
        if secret_like(word) || labels.iter().any(|l| lower.starts_with(&format!("{l}=")) || lower.starts_with(&format!("{l}:"))) {
            out.push("[redacted]".into());
            continue;
        }
        out.push(word.into());
        if labels.contains(&label) {
            redact_next = true;
        }
    }
    out.join(" ")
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
    let mut answered = false; // assistant text after the latest tool step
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
                // A correction opens the message (or uses an unambiguous
                // phrase); "修正報告格式" as a new task must not retro-
                // actively fail the previous episode.
                let lower = text.trim().to_ascii_lowercase();
                // "修正" alone opens new tasks too often; it only counts
                // with an explicit back-reference.
                let correction = CORRECTION_WORDS
                    .iter()
                    .filter(|w| **w != "修正")
                    .any(|w| lower.starts_with(w))
                    || ["修正剛才", "修正上面", "修正剛剛"].iter().any(|w| lower.starts_with(w))
                    || ["不是這樣", "not what i", "fix that"].iter().any(|w| lower.contains(w));
                if correction {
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
                answered = false;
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
        // Collapse only an exact repeat (looking at the same thing
        // twice); consecutive reads of different files are real steps.
        if READ_ONLY.contains(&step.tool.as_str())
            && out.last().is_some_and(|last: &Step| last.tool == step.tool && last.args == step.args)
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
fn intent_compatible(a: &str, b: &str) -> bool {
    // Same tool shape is not the same procedure: intents must share real
    // content terms (paraphrases do; 發票逾期 vs 客戶摘要 do not).
    let (ta, tb) = (terms(a), terms(b));
    if ta.is_empty() || tb.is_empty() {
        return true;
    }
    let overlap = ta.intersection(&tb).count();
    overlap >= 2 && overlap * 10 >= ta.len().min(tb.len()) * 3
}

pub fn classify(episodes: Vec<Episode>) -> Vec<Cluster> {
    let mut groups: Vec<Cluster> = Vec::new();
    for ep in episodes.into_iter().filter(bindable) {
        let sig = signature(&ep);
        match groups.iter_mut().find(|g| {
            g.signature == sig
                && g.episodes.iter().any(|e| intent_compatible(&e.intent, &ep.intent))
        }) {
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
                && group.episodes.iter().any(|a| {
                    existing.episodes.iter().any(|b| intent_compatible(&a.intent, &b.intent))
                })
                && !seq.is_empty()
                && lcs(&seq, &other) * 5 >= seq.len().min(other.len()) * 4
        });
        match target {
            Some(existing) => existing.episodes.extend(group.episodes),
            None => merged.push(group),
        }
    }
    merged.sort_by(|a, b| {
        b.successes()
            .cmp(&a.successes())
            .then_with(|| a.signature.cmp(&b.signature))
            .then_with(|| {
                a.episodes.first().map(|e| &e.intent).cmp(&b.episodes.first().map(|e| &e.intent))
            })
    });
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
    // Slug distinguishes same-shape different-intent clusters by the
    // intent terms every successful run shares (stable as paraphrase
    // variants join), not by one episode's exact wording.
    let mut shared: Option<BTreeSet<String>> = None;
    for ep in cluster.episodes.iter().filter(|e| e.success) {
        let t = terms(&ep.intent);
        shared = Some(match shared {
            None => t,
            Some(prev) => prev.intersection(&t).cloned().collect(),
        });
    }
    let shared = shared.unwrap_or_default();
    let slug_basis = if shared.is_empty() {
        cluster.signature.clone()
    } else {
        format!("{}\0{}", cluster.signature, shared.into_iter().collect::<Vec<_>>().join(" "))
    };
    let slug = format!("auto-{}", &sha256_hex(&slug_basis)[..8]);
    let mut parameters: Vec<(String, Option<Value>, String)> = Vec::new();
    let mut calls: Vec<String> = Vec::new();
    let mut used_params: BTreeSet<String> = BTreeSet::new();
    for (i, step) in steps.iter().enumerate() {
        // The n-th call of this tool in the representative maps to the
        // n-th call in each episode (two reads must not share a default).
        let occurrence = steps[..i].iter().filter(|s| s.tool == step.tool).count();
        let mut arg_parts: Vec<String> = Vec::new();
        for (key, value) in &step.args {
            match value {
                Value::String(_) | Value::Number(_) | Value::Bool(_) | Value::Null => {
                    let clean: String = key
                        .chars()
                        .map(|c| if c.is_ascii_alphanumeric() || c == '_' { c } else { '_' })
                        .collect();
                    let mut param = format!("step{}_{}", i + 1, clean);
                    let mut suffix = 2;
                    while !used_params.insert(param.clone()) {
                        param = format!("step{}_{}_{suffix}", i + 1, clean);
                        suffix += 1;
                    }
                    let mut counts: HashMap<String, (usize, Value)> = HashMap::new();
                    for ep in cluster.episodes.iter().filter(|e| e.success) {
                        if let Some(v) = normalised_steps(ep)
                            .iter()
                            .filter(|s| s.tool == step.tool)
                            .nth(occurrence)
                            .and_then(|s| s.args.get(key))
                            && !v.is_null()
                        {
                            let entry = counts.entry(v.to_string()).or_insert((0, v.clone()));
                            entry.0 += 1;
                        }
                    }
                    // Deterministic winner; a value that never repeats is
                    // not a default (stale content/path), it is required.
                    let mut ranked: Vec<(usize, String, Value)> =
                        counts.into_iter().map(|(k, (n, v))| (n, k, v)).collect();
                    ranked.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
                    let default = ranked
                        .first()
                        .filter(|(n, _, _)| *n >= 2 || ranked.len() == 1)
                        .map(|(_, _, v)| v.clone())
                        .filter(|_| !value.is_null());
                    parameters.push((
                        param.clone(),
                        default,
                        format!("{} {} (from observed runs)", step.tool, key),
                    ));
                    arg_parts.push(format!("{}: input.{param}", yaml_string(key)));
                }
                other => arg_parts.push(format!("{}: {}", yaml_string(key), other)),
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
    let enabled_registry = enabled_registry(fs).await.unwrap_or_default();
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
        // Slug basis gained intent terms; an older enabled entry for the
        // same signature+intent is the same procedure, not a new draft.
        let already_enabled = enabled.contains_key(&slug)
            || enabled_registry.values().any(|value| {
                value.get("signature").and_then(Value::as_str) == Some(cluster.signature.as_str())
                    && value.get("intents").and_then(Value::as_array).is_some_and(|intents| {
                        intents.iter().filter_map(Value::as_str).any(|intent| {
                            cluster.episodes.iter().any(|e| intent_compatible(intent, &e.intent))
                        })
                    })
            });
        if already_enabled {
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
        let existing_yaml = fs.read(&format!("{DRAFTS_DIR}/{slug}.yaml")).await?;
        let existing_evidence = fs
            .read(&format!("{DRAFTS_DIR}/{slug}.evidence.json"))
            .await?
            .and_then(|t| serde_json::from_str::<Evidence>(&t).ok());
        match (existing_yaml, existing_evidence) {
            (Some(text), Some(stored)) if sha256_hex(&text) == stored.sha256 => {
                // Pending draft intact: never overwrite the yaml a human
                // may be reviewing; refresh only evidence counts.
                let mut refreshed = evidence;
                refreshed.sha256 = stored.sha256;
                fs.write(
                    &format!("{DRAFTS_DIR}/{slug}.evidence.json"),
                    &serde_json::to_string_pretty(&refreshed).map_err(|e| e.to_string())?,
                )
                .await?;
                report.drafts.push(refreshed);
            }
            (Some(text), Some(stored)) => {
                // Human edited the yaml: leave both files exactly as-is;
                // enable() will refuse on hash mismatch with a clear cause.
                let _ = text;
                report.drafts.push(stored);
            }
            (Some(text), None) => {
                // Evidence lost: keep the yaml, rebuild evidence around it.
                let mut rebuilt = evidence;
                rebuilt.sha256 = sha256_hex(&text);
                fs.write(
                    &format!("{DRAFTS_DIR}/{slug}.evidence.json"),
                    &serde_json::to_string_pretty(&rebuilt).map_err(|e| e.to_string())?,
                )
                .await?;
                report.drafts.push(rebuilt);
            }
            (None, _) => {
                // Yaml lost (or fresh): regenerate the pair; a lone
                // evidence file must not wedge the draft forever.
                fs.write(&format!("{DRAFTS_DIR}/{slug}.yaml"), &yaml).await?;
                fs.write(
                    &format!("{DRAFTS_DIR}/{slug}.evidence.json"),
                    &serde_json::to_string_pretty(&evidence).map_err(|e| e.to_string())?,
                )
                .await?;
                report.drafts.push(evidence);
            }
        }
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

/// Raw enabled registry: slug -> pin string (legacy) or metadata object
/// written at enable time (hash, intents, bound tools, signature).
async fn enabled_registry(fs: &dyn Fs) -> Result<BTreeMap<String, Value>, String> {
    match fs.read(ENABLED_PATH).await? {
        Some(text) => serde_json::from_str(&text).map_err(|e| format!("{ENABLED_PATH}：{e}")),
        None => Ok(BTreeMap::new()),
    }
}

pub fn valid_slug(slug: &str) -> bool {
    !slug.is_empty()
        && slug.len() <= 64
        && slug.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

pub async fn enabled_pins(fs: &dyn Fs) -> Result<BTreeMap<String, String>, String> {
    Ok(enabled_registry(fs)
        .await?
        .into_iter()
        .filter(|(slug, _)| valid_slug(slug))
        .filter_map(|(slug, value)| {
            let hash = match &value {
                Value::String(s) => Some(s.clone()),
                Value::Object(map) => map
                    .get("sha256")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                _ => None,
            };
            hash.map(|h| (slug, h))
        })
        .collect())
}

/// Human approval: verify the draft still matches its evidence hash
/// (nothing changed it since review), copy it into `.goose/recipes/`
/// and pin the hash. Returns the enabled recipe path.
pub async fn enable(fs: &dyn Fs, slug: &str) -> Result<String, String> {
    if !valid_slug(slug) {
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
    // Persist the rule metadata (source intents, bound tools) beside the
    // pin: general conversation relevance matching reads it, so an
    // enabled rule can take effect without the user typing /recipe.
    let mut registry = enabled_registry(fs).await?;
    registry.insert(
        slug.to_owned(),
        json!({
            "sha256": evidence.sha256,
            "intents": evidence.intents,
            "bound_tools": evidence.bound_tools,
            "signature": evidence.signature,
            "successes": evidence.successes,
        }),
    );
    fs.write(
        ENABLED_PATH,
        &serde_json::to_string_pretty(&registry).map_err(|e| e.to_string())?,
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
    if !valid_slug(slug) {
        return Err(format!("recipe 名稱不合法：{slug}"));
    }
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

/// An enabled SOP/recipe as a standing rule for general conversation.
/// Loaded fresh each turn from the enabled registry + recipe file; a
/// pin mismatch (edited/stale) or a missing file excludes the rule —
/// it never silently runs changed content.
#[derive(Clone, Debug, PartialEq)]
pub struct EnabledRule {
    pub slug: String,
    pub path: String,
    pub title: String,
    pub description: String,
    pub intents: Vec<String>,
    pub bound_tools: Vec<String>,
    /// Paths the procedure writes (parameter defaults of mutating steps).
    pub write_paths: Vec<String>,
    /// Paths the procedure reads; deleting/overwriting them outside the
    /// procedure is denied while the rule is relevant.
    pub read_paths: Vec<String>,
    pub has_script: bool,
}

/// Relevance at or above this injects the rule summary into context.
pub const RELEVANT_SCORE: usize = 3;
/// Relevance at or above this (and a clear winner) auto-runs the
/// recipe's JavaScript block before the model turn.
pub const STRONG_SCORE: usize = 6;
/// At most this many rule summaries enter one turn's context.
pub const MAX_RULE_SUMMARIES: usize = 3;

fn yaml_field(text: &str, key: &str) -> String {
    let value: Result<serde_yaml::Value, _> = serde_yaml::from_str(text);
    match value {
        Ok(serde_yaml::Value::Mapping(map)) => map
            .get(serde_yaml::Value::String(key.into()))
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_owned(),
        _ => String::new(),
    }
}

/// Parameter defaults (key -> default string) from recipe YAML.
fn parameter_defaults(text: &str) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    let Ok(serde_yaml::Value::Mapping(map)) = serde_yaml::from_str::<serde_yaml::Value>(text)
    else {
        return out;
    };
    if let Some(serde_yaml::Value::Sequence(params)) =
        map.get(serde_yaml::Value::String("parameters".into()))
    {
        for param in params {
            if let serde_yaml::Value::Mapping(param) = param
                && let (Some(key), Some(default)) = (
                    param
                        .get(serde_yaml::Value::String("key".into()))
                        .and_then(|v| v.as_str()),
                    param
                        .get(serde_yaml::Value::String("default".into()))
                        .and_then(|v| v.as_str()),
                )
            {
                out.insert(key.to_owned(), default.to_owned());
            }
        }
    }
    out
}

/// `tools.<name>({...})` calls in the script, in order: (tool, resolved
/// path when known). Handles quoted/spaced `path` keys, content-first
/// argument order, template literals, `input.<param>` defaults and simple
/// `const p = 'file'` bindings. Argument text is the balanced call, so a
/// neighbouring call's path is never misattributed.
fn script_calls(text: &str, defaults: &BTreeMap<String, String>) -> Vec<(String, Option<String>)> {
    // Simple string bindings: const/let/var name = '...' | "..." | `...`
    let mut bindings: BTreeMap<String, String> = BTreeMap::new();
    for kw in ["const ", "let ", "var "] {
        for (index, _) in text.match_indices(kw) {
            let rest = text[index + kw.len()..].trim_start();
            let name: String = rest.chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '_').collect();
            if name.is_empty() { continue; }
            let after = rest[name.len()..].trim_start();
            let Some(after) = after.strip_prefix('=') else { continue };
            let after = after.trim_start();
            if let Some(q) = after.chars().next().filter(|c| matches!(c, '\'' | '"' | '`'))
                && let Some(value) = after[1..].split(q).next().filter(|v| !v.contains("${"))
            {
                bindings.insert(name, value.to_owned());
            }
        }
    }
    let bytes: Vec<char> = text.chars().collect();
    // Char index of each "tools." occurrence (byte->char via prefix count,
    // occurrences are few).
    let starts: Vec<usize> = text
        .match_indices("tools.")
        .map(|(byte, _)| text[..byte].chars().count())
        .collect();
    let mut calls = Vec::new();
    for i in starts {
        let mut j = i + "tools.".len();
        let start = j;
        while j < bytes.len() && (bytes[j].is_ascii_alphanumeric() || bytes[j] == '_') { j += 1; }
        if j == start { continue; }
        let name: String = bytes[start..j].iter().collect();
        while j < bytes.len() && bytes[j].is_whitespace() { j += 1; }
        if j >= bytes.len() || bytes[j] != '(' { continue; }
        // Balanced argument text respecting quotes.
        let mut depth = 0i32;
        let mut quote: Option<char> = None;
        let mut k = j;
        while k < bytes.len() {
            let c = bytes[k];
            match quote {
                Some(q) => {
                    if c == '\\' { k += 1; }
                    else if c == q { quote = None; }
                }
                None => match c {
                    '\'' | '"' | '`' => quote = Some(c),
                    '(' => depth += 1,
                    ')' => { depth -= 1; if depth == 0 { break; } }
                    _ => {}
                },
            }
            k += 1;
        }
        let args: String = bytes[j..k.min(bytes.len())].iter().collect();
        calls.push((name, path_in_args(&args, defaults, &bindings)));
    }
    calls
}

fn path_in_args(args: &str, defaults: &BTreeMap<String, String>, bindings: &BTreeMap<String, String>) -> Option<String> {
    // Find a `path` key: bare, 'path' or "path", optional spaces, colon.
    let chars: Vec<char> = args.chars().collect();
    let mut i = 0usize;
    while i < chars.len() {
        let (key, next) = if matches!(chars[i], '\'' | '"') {
            let q = chars[i];
            let mut j = i + 1;
            while j < chars.len() && chars[j] != q { j += 1; }
            (chars[i + 1..j.min(chars.len())].iter().collect::<String>(), j + 1)
        } else if chars[i].is_ascii_alphabetic() || chars[i] == '_' {
            let mut j = i;
            while j < chars.len() && (chars[j].is_ascii_alphanumeric() || chars[j] == '_') { j += 1; }
            (chars[i..j].iter().collect::<String>(), j)
        } else {
            i += 1;
            continue;
        };
        let mut j = next;
        while j < chars.len() && chars[j].is_whitespace() { j += 1; }
        if key == "path" && j < chars.len() && chars[j] == ':' {
            let after: String = chars[j + 1..].iter().collect();
            let after = after.trim_start();
            if let Some(param) = after.strip_prefix("input.") {
                let key: String = param.chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '_').collect();
                return defaults.get(&key).cloned();
            }
            if let Some(q) = after.chars().next().filter(|c| matches!(c, '\'' | '"' | '`')) {
                return after[1..].split(q).next().map(str::to_owned).filter(|v| !v.is_empty() && !v.contains("${"));
            }
            let ident: String = after.chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '_').collect();
            if !ident.is_empty() {
                return bindings.get(&ident).cloned();
            }
            return None;
        }
        i = next.max(i + 1);
    }
    None
}

pub async fn load_enabled_rules(fs: &dyn Fs) -> Result<Vec<EnabledRule>, String> {
    let registry = enabled_registry(fs).await?;
    let mut rules = Vec::new();
    for (slug, value) in registry {
        if !valid_slug(&slug) {
            continue; // traversal/corrupt registry key: never a rule
        }
        let pin = match &value {
            Value::String(s) => s.clone(),
            Value::Object(map) => match map.get("sha256").and_then(Value::as_str) {
                Some(s) => s.to_owned(),
                None => continue,
            },
            _ => continue,
        };
        let path = format!(".goose/recipes/{slug}.yaml");
        let Some(text) = fs.read(&path).await? else {
            continue; // deleted recipe: rule is gone, not an error
        };
        if sha256_hex(&text) != pin {
            continue; // stale/edited: excluded until re-reviewed
        }
        let defaults = parameter_defaults(&text);
        // Only prompt/instructions can hold the executed script; a
        // description mentioning tools.x({path:...}) must not invent paths.
        let script_text = format!("{}\n{}", yaml_field(&text, "prompt"), yaml_field(&text, "instructions"));
        let calls = script_calls(&script_text, &defaults);
        let mut bound_tools: Vec<String> = value
            .get("bound_tools")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|v| v.as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();
        if bound_tools.is_empty() {
            for (tool, _) in &calls {
                if !bound_tools.contains(tool) {
                    bound_tools.push(tool.clone());
                }
            }
        }
        let mut write_paths = Vec::new();
        let mut read_paths = Vec::new();
        for (tool, path) in &calls {
            if let Some(path) = path {
                let bucket = if READ_ONLY.contains(&tool.as_str()) {
                    &mut read_paths
                } else {
                    &mut write_paths
                };
                if !bucket.contains(path) {
                    bucket.push(path.clone());
                }
            }
        }
        rules.push(EnabledRule {
            slug,
            path,
            title: yaml_field(&text, "title"),
            description: yaml_field(&text, "description"),
            intents: value
                .get("intents")
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|v| v.as_str().map(str::to_owned))
                        .collect()
                })
                .unwrap_or_default(),
            bound_tools,
            write_paths,
            read_paths,
            has_script: script_text.lines().any(|line| {
                let fence = line.trim().to_ascii_lowercase();
                fence.strip_prefix("```").is_some_and(|info| {
                    matches!(info.split_whitespace().next(), Some("javascript" | "js"))
                })
            }),
        });
    }
    rules.sort_by(|a, b| a.slug.cmp(&b.slug));
    Ok(rules)
}

/// Disable an enabled rule: drop its registry entry (the recipe file
/// stays on disk but is inert and no longer auto-applies).
pub async fn disable(fs: &dyn Fs, slug: &str) -> Result<bool, String> {
    let mut registry = enabled_registry(fs).await?;
    if registry.remove(slug).is_none() {
        return Ok(false);
    }
    fs.write(
        ENABLED_PATH,
        &serde_json::to_string_pretty(&registry).map_err(|e| e.to_string())?,
    )
    .await?;
    Ok(true)
}

const STOP_BIGRAMS: &[&str] = &[
    "幫我", "請幫", "一下", "這個", "那個", "什麼", "怎麼", "可以", "有沒有", "沒有", "是否",
    "the", "and", "for",
];

/// Terms for relevance matching: CJK bigrams, latin words, file names
/// and stems. Deterministic, no model call, no embedding dependency.
fn terms(text: &str) -> BTreeSet<String> {
    let lower = text.to_ascii_lowercase();
    let mut out = BTreeSet::new();
    let mut latin = String::new();
    let mut cjk: Vec<char> = Vec::new();
    let flush_latin = |latin: &mut String, out: &mut BTreeSet<String>| {
        if latin.len() >= 3 && !STOP_BIGRAMS.contains(&latin.as_str()) {
            out.insert(std::mem::take(latin));
        } else {
            latin.clear();
        }
    };
    let flush_cjk = |cjk: &mut Vec<char>, out: &mut BTreeSet<String>| {
        for pair in cjk.windows(2) {
            let bigram: String = pair.iter().collect();
            // Function-character bigrams (是不是/有沒有/我看) are noise in
            // both intents and requests; dropping them lets paraphrases match.
            let noise = pair.iter().any(|c| "的了嗎呢吧就並且還也都把被讓給在是沒有我你他這那一".contains(*c));
            if !noise && !STOP_BIGRAMS.contains(&bigram.as_str()) {
                out.insert(bigram);
            }
        }
        cjk.clear();
    };
    for c in lower.chars() {
        if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
            flush_cjk(&mut cjk, &mut out);
            latin.push(c);
        } else if ('\u{4e00}'..='\u{9fff}').contains(&c) {
            flush_latin(&mut latin, &mut out);
            cjk.push(c);
        } else {
            flush_latin(&mut latin, &mut out);
            flush_cjk(&mut cjk, &mut out);
        }
    }
    flush_latin(&mut latin, &mut out);
    flush_cjk(&mut cjk, &mut out);
    out
}

impl EnabledRule {
    fn rule_terms(&self) -> BTreeSet<String> {
        // Intents only: generated title/description boilerplate ("review
        // parameters before enabling...") must not make meta-discussion
        // look like a request to run the procedure.
        let mut out = BTreeSet::new();
        if self.intents.is_empty() {
            out.extend(terms(&self.description));
        }
        for text in &self.intents {
            out.extend(terms(text));
        }
        out
    }

    /// Deterministic relevance of a user message to this rule.
    /// File-name mention is the strongest single signal; intent/title
    /// term overlap accumulates. Unrelated text scores 0.
    pub fn relevance(&self, user_text: &str) -> usize {
        let user_terms = terms(user_text);
        let mut score = 0usize;
        for path in self.read_paths.iter().chain(&self.write_paths) {
            let file = path.rsplit('/').next().unwrap_or(path);
            if user_terms.contains(&file.to_ascii_lowercase()) {
                score += 4;
            } else if let Some(stem) = file.rsplit_once('.').map(|(s, _)| s)
                && stem.len() >= 3
                && user_terms.contains(&stem.to_ascii_lowercase())
            {
                score += 2;
            }
        }
        let overlap = self.rule_terms().intersection(&user_terms).count();
        score += overlap;
        // Short paraphrase whose content terms mostly land on the intent
        // (逾期發票提醒) is a strong match even without the full sentence.
        if overlap >= 3 && overlap * 2 >= user_terms.len() {
            score += 3;
        }
        score
    }

    /// Why a strong match must NOT auto-run this turn (summary still
    /// applies and dispatch constraints still narrow): explicit negation,
    /// asking about the rule/status instead of requesting the work, or
    /// naming a different file than the procedure's defaults.
    pub fn auto_run_block(&self, user_text: &str) -> Option<String> {
        let lower = user_text.to_ascii_lowercase();
        let negated = ["不要", "不用", "別執行", "先別", "禁止", "停用", "取消執行", "do not", "don't", "never run", "stop running"]
            .iter().any(|w| lower.contains(w));
        if negated {
            return Some("本次請求含否定/停用語意，未自動執行".into());
        }
        let meta = ["是什麼", "為什麼", "怎麼運作", "規則內容", "寫好了嗎", "完成了嗎", "跑過了嗎", "執行過了嗎", "what is this rule", "how does this rule"]
            .iter().any(|w| lower.contains(w));
        if meta {
            return Some("本次是詢問規則/狀態，未自動執行".into());
        }
        let known: BTreeSet<String> = self.read_paths.iter().chain(&self.write_paths)
            .map(|p| p.rsplit('/').next().unwrap_or(p).to_ascii_lowercase()).collect();
        for term in terms(user_text) {
            if let Some((_, ext)) = term.rsplit_once('.')
                && ["json", "md", "csv", "txt", "html", "yaml", "yml", "pdf", "docx", "xlsx", "png", "jpg"].contains(&ext)
                && !known.contains(&term)
            {
                return Some(format!("本次指定了不同檔案 {term}，與規則預設路徑不同，未自動執行"));
            }
        }
        None
    }

    /// Bounded summary injected into context only when relevant.
    pub fn summary(&self) -> String {
        let mut text = format!(
            "已定義規則 {}（{}）：意圖「{}」；綁定工具 {}；讀取 {}；寫入 {}。相關任務先遵照此流程與約束，不要另創做法；程式化步驟會由系統自動執行或在此提示下執行。",
            self.slug,
            self.path,
            self.intents.first().cloned().unwrap_or_else(|| self.title.clone()),
            self.bound_tools.join(", "),
            if self.read_paths.is_empty() { "（無）".into() } else { self.read_paths.join(", ") },
            if self.write_paths.is_empty() { "（無）".into() } else { self.write_paths.join(", ") },
        );
        if text.chars().count() > 280 {
            text = text.chars().take(280).collect::<String>() + "…";
        }
        text
    }
}

/// Relevant rules for one user message, best first, capped. Returns
/// (rule, score) pairs; empty means nothing enters context (0 tokens).
pub fn relevant_rules<'a>(rules: &'a [EnabledRule], user_text: &str) -> Vec<(&'a EnabledRule, usize)> {
    relevant_rules_capped(rules, user_text, MAX_RULE_SUMMARIES)
}

/// Relevant rules with an explicit cap. Context summaries use the small
/// cap; dispatch constraints use a larger one so a 4th relevant rule
/// still protects its inputs.
pub fn relevant_rules_capped<'a>(rules: &'a [EnabledRule], user_text: &str, cap: usize) -> Vec<(&'a EnabledRule, usize)> {
    let mut scored: Vec<(&EnabledRule, usize)> = rules
        .iter()
        .map(|rule| (rule, rule.relevance(user_text)))
        .filter(|(_, score)| *score >= RELEVANT_SCORE)
        .collect();
    scored.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.slug.cmp(&b.0.slug)));
    scored.truncate(cap);
    scored
}

/// Estimated context tokens for the injected summaries (chars/2 for
/// CJK-heavy text is a deliberate over-estimate).
pub fn summary_tokens(rules: &[(&EnabledRule, usize)]) -> usize {
    rules.iter().map(|(rule, _)| rule.summary().chars().count() / 2 + 1).sum()
}

#[derive(Clone, Debug, PartialEq)]
pub enum RuleVerdict {
    Allow,
    /// Force an approval card even in Auto (only narrows authority).
    Ask(String),
    /// Hard deny, no card (only narrows authority).
    Deny(String),
}

/// Dispatch constraint from the rules relevant to this turn. A relevant
/// rule protects its input files from deletion/overwrite and cards
/// mutating bound-tool calls that write outside the procedure's
/// observed output paths. It can never grant anything.
pub fn rule_verdict(rules: &[EnabledRule], tool: &str, args: &Map<String, Value>) -> RuleVerdict {
    let Some(raw_path) = args.get("path").and_then(Value::as_str) else {
        return RuleVerdict::Allow;
    };
    let mutating = matches!(tool, "delete_file" | "write_file" | "str_replace" | "export_document");
    if !mutating {
        return RuleVerdict::Allow;
    }
    // Compare cleaned paths: /workspace/x, ././x and x are the same file
    // at execution, so they must be the same file here.
    let Ok(path) = crate::clean_path(raw_path) else {
        return RuleVerdict::Deny(format!(
            "路徑 {raw_path} 不合法（不可含 .. 或絕對路徑），已定義規則保護下拒絕執行。"
        ));
    };
    let clean = |p: &str| crate::clean_path(p).unwrap_or_else(|_| p.trim_start_matches("./").to_owned());
    for rule in rules {
        if rule.read_paths.iter().any(|p| clean(p) == path) {
            return RuleVerdict::Deny(format!(
                "已定義規則 {} 保護輸入檔 {path}：一般對話不得刪除或覆寫它（約束只能縮小權限）。如要變更流程，請先停用或重新審核該規則。",
                rule.slug
            ));
        }
    }
    if matches!(tool, "write_file" | "str_replace" | "export_document")
        && !rules.iter().any(|r| r.write_paths.iter().any(|p| clean(p) == path))
        && let Some(rule) = rules.iter().find(|r| !r.write_paths.is_empty())
    {
        return RuleVerdict::Ask(format!(
            "已定義規則 {} 的寫入目的地是 {}，本次要寫 {path}，與已定義流程不同，需你確認。",
            rule.slug,
            rule.write_paths.join(", ")
        ));
    }
    RuleVerdict::Allow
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
            yaml.contains("tools.read_file({ \"path\": input.step1_path })"),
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
    fn invoice_rule() -> EnabledRule {
        EnabledRule {
            slug: "auto-test1234".into(),
            path: ".goose/recipes/auto-test1234.yaml".into(),
            title: "Auto-optimised procedure auto-test1234".into(),
            description: "Draft mined from 4 successful runs".into(),
            intents: vec!["檢查發票逾期並寫提醒".into()],
            bound_tools: vec!["read_file".into(), "write_file".into()],
            write_paths: vec!["overdue-drafts.md".into()],
            read_paths: vec!["invoices.json".into()],
            has_script: true,
        }
    }

    #[test]
    fn relevance_strong_relevant_and_unrelated() {
        let rule = invoice_rule();
        let strong = rule.relevance("幫我檢查發票有沒有逾期，寫提醒");
        assert!(strong >= STRONG_SCORE, "strong={strong}");
        assert!(rule.relevance("發票") >= 1);
        assert_eq!(rule.relevance("今天天氣如何，適合跑步嗎"), 0);
        assert_eq!(rule.relevance("what is the weather today"), 0);
        let rules = vec![rule];
        assert!(relevant_rules(&rules, "今天天氣如何").is_empty());
        let relevant = relevant_rules(&rules, "幫我檢查發票有沒有逾期，寫提醒");
        assert_eq!(relevant.len(), 1);
        // Bounded context cost even with many rules.
        let many: Vec<EnabledRule> = (0..20).map(|i| {
            let mut r = invoice_rule();
            r.slug = format!("auto-{i:08}");
            r
        }).collect();
        let capped = relevant_rules(&many, "幫我檢查發票有沒有逾期，寫提醒");
        assert_eq!(capped.len(), MAX_RULE_SUMMARIES);
        assert!(summary_tokens(&capped) <= 450, "{}", summary_tokens(&capped));
        assert_eq!(summary_tokens(&[]), 0);
    }

    #[test]
    fn verdict_deny_ask_allow_only_narrows() {
        let rules = vec![invoice_rule()];
        let args = |path: &str| {
            let mut map = Map::new();
            map.insert("path".into(), json!(path));
            map
        };
        assert!(matches!(
            rule_verdict(&rules, "delete_file", &args("invoices.json")),
            RuleVerdict::Deny(_)
        ));
        assert!(matches!(
            rule_verdict(&rules, "write_file", &args("invoices.json")),
            RuleVerdict::Deny(_)
        ));
        assert!(matches!(
            rule_verdict(&rules, "write_file", &args("other.md")),
            RuleVerdict::Ask(_)
        ));
        assert_eq!(
            rule_verdict(&rules, "write_file", &args("overdue-drafts.md")),
            RuleVerdict::Allow
        );
        assert_eq!(
            rule_verdict(&rules, "read_file", &args("invoices.json")),
            RuleVerdict::Allow
        );
        assert_eq!(
            rule_verdict(&[], "delete_file", &args("invoices.json")),
            RuleVerdict::Allow
        );
    }

    #[tokio::test]
    async fn enabled_rule_metadata_stale_and_disable() {
        let fs = MemFs::default();
        let report = review(
            &fs,
            vec![
                invoice("s1", "invoices.json", "overdue-drafts.md"),
                invoice("s2", "invoices.json", "overdue-drafts.md"),
                invoice("s2", "invoices.json", "overdue-drafts.md"),
            ],
        )
        .await
        .unwrap();
        let slug = report.drafts[0].slug.clone();
        enable(&fs, &slug).await.unwrap();
        let rules = load_enabled_rules(&fs).await.unwrap();
        assert_eq!(rules.len(), 1);
        assert_eq!(rules[0].read_paths, vec!["invoices.json"]);
        assert_eq!(rules[0].write_paths, vec!["overdue-drafts.md"]);
        assert!(!rules[0].intents.is_empty());
        assert!(rules[0].relevance("幫我檢查發票有沒有逾期，寫提醒") >= STRONG_SCORE);
        // Edited after enabling: stale rule excluded.
        let path = format!(".goose/recipes/{slug}.yaml");
        let text = fs.read(&path).await.unwrap().unwrap();
        fs.write(&path, &format!("{text}\n# edited\n")).await.unwrap();
        assert!(load_enabled_rules(&fs).await.unwrap().is_empty());
        // Disable removes it even if content is restored.
        fs.write(&path, &text).await.unwrap();
        assert_eq!(load_enabled_rules(&fs).await.unwrap().len(), 1);
        assert!(disable(&fs, &slug).await.unwrap());
        assert!(load_enabled_rules(&fs).await.unwrap().is_empty());
        assert!(!disable(&fs, &slug).await.unwrap());
    }
    // ---- Stress rounds 2026-12-26: real-shaped procedures, variants ----
    fn ep2(session:&str,intent:&str,steps:Vec<(&str,Value)>,success:bool)->Episode{episode(session,intent,steps,success)}
    #[test]
    fn stress_same_shape_different_intent_does_not_merge(){
        // 財務發票 vs 客戶名單摘要: identical tool/arg shapes, different work.
        let mut eps=vec![];
        for i in 0..3{eps.push(invoice(&format!("s{i}"),"invoices.json","overdue.md"));}
        for i in 0..3{eps.push(ep2(&format!("c{i}"),"整理客戶名單並寫摘要",vec![("read_file",json!({"path":"customers.json"})),("write_file",json!({"path":"summary.md","content":"摘要"}))],true));}
        // 研究報告 vs 每日回顧 also same shape.
        for i in 0..3{eps.push(ep2(&format!("r{i}"),"彙整研究資料寫成報告",vec![("read_file",json!({"path":"sources.json"})),("write_file",json!({"path":"report.md","content":"報告"}))],true));}
        for i in 0..3{eps.push(ep2(&format!("d{i}"),"回顧今日日誌寫心得",vec![("read_file",json!({"path":"journal.json"})),("write_file",json!({"path":"review.md","content":"心得"}))],true));}
        let clusters=classify(eps);
        assert_eq!(clusters.len(),4,"異類同形狀不得合併: {:?}",clusters.iter().map(|c|(c.episodes.len(),c.episodes[0].intent.clone())).collect::<Vec<_>>());
        assert!(clusters.iter().all(|c|c.qualifies()&&c.episodes.len()==3));
    }
    #[test]
    fn stress_paraphrase_variants_still_merge_and_threshold_boundaries(){
        let intents=["檢查發票逾期並寫提醒","發票到期檢查並提醒","逾期發票檢查寫提醒"];
        let eps:Vec<_>=intents.iter().enumerate().map(|(i,t)|ep2(&format!("s{i}"),t,vec![("read_file",json!({"path":"invoices.json"})),("write_file",json!({"path":"overdue.md","content":"提醒"}))],true)).collect();
        let clusters=classify(eps);assert_eq!(clusters.len(),1,"換說法應合併 {clusters:?}");assert!(clusters[0].qualifies());
        // 門檻邊界: (success,total,qualifies)
        for (ok,total,want) in [(2,2,false),(3,3,true),(3,4,true),(3,5,false),(4,6,true),(4,7,false),(6,9,true)]{
            let eps:Vec<_>=(0..total).map(|i|{let mut e=invoice("s","invoices.json","overdue.md");e.success=i<ok;e}).collect();
            let c=classify(eps);assert_eq!(c.len(),1);assert_eq!(c[0].qualifies(),want,"{ok}/{total}");
        }
    }
    #[test]
    fn stress_draft_two_reads_defaults_and_distinct_values_not_stale(){
        // 比價管線: read prices + read fx -> write comparison. Second read default must be fx.
        let eps:Vec<_>=(0..3).map(|i|ep2(&format!("s{i}"),"比價並換算匯率寫比較表",vec![
            ("read_file",json!({"path":"prices.json"})),("read_file",json!({"path":"fx.json"})),
            ("write_file",json!({"path":"comparison.md","content":format!("第{i}次比較結果內容不同")}))],true)).collect();
        let clusters=classify(eps);assert_eq!(clusters.len(),1,"{clusters:?}");
        let (_slug,yaml)=draft_recipe(&clusters[0]);
        assert!(yaml.contains("default: \"prices.json\""),"{yaml}");
        assert!(yaml.contains("default: \"fx.json\""),"第二個 read 預設被第一個污染:\n{yaml}");
        // 每次都不同的 content 不得釘死某次舊內容當預設(應 required)。
        assert!(!yaml.contains("比較結果內容不同"),"distinct content became stale default:\n{yaml}");
        assert!(yaml.contains("requirement: required"),"{yaml}");
        // Deterministic: drafting twice yields identical yaml.
        assert_eq!(yaml,draft_recipe(&clusters[0]).1);
    }
    #[test]
    fn stress_draft_param_names_and_arg_keys_are_valid_js(){
        let eps:Vec<_>=(0..3).map(|_|ep2("s","整理資料寫報告",vec![
            ("grep",json!({"pattern":"todo","path":"notes","x-custom.key":"v","x_custom_key":"w"})),
            ("write_file",json!({"path":"report.md","content":"x"}))],true)).collect();
        let clusters=classify(eps);let (_s,yaml)=draft_recipe(&clusters[0]);
        assert!(!yaml.contains("input.step1_x-custom"),"invalid JS member:\n{yaml}");
        assert!(!yaml.contains("{ pattern:"),"unquoted keys are ok only if identifiers; expect quoted:\n{yaml}");
        // No duplicate parameter keys.
        let keys:Vec<_>=yaml.lines().filter(|l|l.trim_start().starts_with("- key:")).collect();
        let mut uniq=keys.clone();uniq.sort();uniq.dedup();assert_eq!(keys.len(),uniq.len(),"{yaml}");
    }
    #[test]
    fn stress_relevance_paraphrase_meta_and_unrelated(){
        let mut rule=invoice_rule();
        rule.description="Draft mined from 4 successful runs across 2 session(s). Bound tools only: read_file, write_file. Every call still goes through the ordinary approval dispatch; review parameters before enabling.".into();
        rule.title="Auto-optimised procedure auto-test1234".into();
        for text in ["逾期發票提醒","幫我看發票到期沒，逾期就寫提醒","檢查一下發票是不是逾期了"]{
            assert!(rule.relevance(text)>=STRONG_SCORE,"換說法應強觸發 {text} score={}",rule.relevance(text));
        }
        for text in ["review parameters before enabling tools","draft mined successful runs session bound tools dispatch","今天天氣如何適合跑步","幫我寫一首詩","what is the weather today"]{
            assert!(rule.relevance(text)<RELEVANT_SCORE,"誤觸 {text} score={}",rule.relevance(text));
        }
    }
    #[test]
    fn stress_verdict_path_aliases_and_export_overwrite(){
        let rules=vec![invoice_rule()];
        let args=|path:&str|{let mut m=Map::new();m.insert("path".into(),json!(path));m};
        for alias in ["invoices.json","./invoices.json","././invoices.json","/workspace/invoices.json","x/./../invoices.json"]{
            // x/../ is rejected by clean_path at execution; verdict must not Allow it either way.
            assert!(!matches!(rule_verdict(&rules,"delete_file",&args(alias)),RuleVerdict::Allow),"alias bypass {alias}");
            assert!(!matches!(rule_verdict(&rules,"write_file",&args(alias)),RuleVerdict::Allow),"alias bypass {alias}");
            assert!(!matches!(rule_verdict(&rules,"export_document",&args(alias)),RuleVerdict::Allow),"export bypass {alias}");
        }
        assert_eq!(rule_verdict(&rules,"write_file",&args("/workspace/overdue-drafts.md")),RuleVerdict::Allow);
        assert!(matches!(rule_verdict(&rules,"write_file",&args("/workspace/other.md")),RuleVerdict::Ask(_)));
        assert!(matches!(rule_verdict(&rules,"export_document",&args("other.md")),RuleVerdict::Ask(_)));
    }
    #[tokio::test]
    async fn stress_review_recovers_missing_half_and_refreshes_evidence(){
        let fs=MemFs::default();
        let eps=vec![invoice("s1","invoices.json","overdue.md"),invoice("s2","invoices.json","overdue.md"),invoice("s2","invoices.json","overdue.md")];
        let report=review(&fs,eps.clone()).await.unwrap();let slug=report.drafts[0].slug.clone();
        // yaml 被刪、evidence 留著: 復盤應修復,不是永遠卡住。
        fs.delete(&format!("{DRAFTS_DIR}/{slug}.yaml")).await.unwrap();
        let report=review(&fs,eps.clone()).await.unwrap();
        assert!(fs.read(&format!("{DRAFTS_DIR}/{slug}.yaml")).await.unwrap().is_some(),"missing yaml not recovered");
        assert_eq!(report.drafts[0].sha256,sha256_hex(&fs.read(&format!("{DRAFTS_DIR}/{slug}.yaml")).await.unwrap().unwrap()));
        enable(&fs,&slug).await.unwrap();
        // evidence 被刪、yaml 留著(手寫草稿): 不得覆寫 yaml,應補 evidence。
        let fs2=MemFs::default();let report=review(&fs2,eps.clone()).await.unwrap();let slug2=report.drafts[0].slug.clone();
        fs2.delete(&format!("{DRAFTS_DIR}/{slug2}.evidence.json")).await.unwrap();
        let yaml_before=fs2.read(&format!("{DRAFTS_DIR}/{slug2}.yaml")).await.unwrap().unwrap();
        let _=review(&fs2,eps).await.unwrap();
        assert_eq!(fs2.read(&format!("{DRAFTS_DIR}/{slug2}.yaml")).await.unwrap().unwrap(),yaml_before);
        assert!(fs2.read(&format!("{DRAFTS_DIR}/{slug2}.evidence.json")).await.unwrap().is_some());
        enable(&fs2,&slug2).await.unwrap();
    }
    #[tokio::test]
    async fn stress_load_rules_rejects_traversal_slug_and_parses_real_script_shapes(){
        let fs=MemFs::default();
        // Hand-shaped recipe: content first (long), quoted path key, spaced colon, const path.
        let long="x".repeat(300);
        let yaml=format!("title: Price compare\ndescription: compare\nprompt: |-\n  ```javascript\n  const src = 'prices.json';\n  const rows = await tools.read_file({{ \"path\" : src }});\n  await tools.write_file({{ content: '{long}', path : `comparison.md` }});\n  return {{ok:true}};\n  ```\n");
        fs.write(".goose/recipes/auto-hand1234.yaml",&yaml).await.unwrap();
        let registry=json!({"auto-hand1234":{"sha256":sha256_hex(&yaml),"intents":["比價寫比較表"],"bound_tools":["read_file","write_file"]},
            "../../evil":{"sha256":sha256_hex(&yaml),"intents":["x"],"bound_tools":["write_file"]}});
        fs.write(ENABLED_PATH,&registry.to_string()).await.unwrap();
        fs.write("evil.yaml",&yaml).await.unwrap();
        let rules=load_enabled_rules(&fs).await.unwrap();
        assert_eq!(rules.len(),1,"traversal slug loaded: {rules:?}");
        assert_eq!(rules[0].read_paths,vec!["prices.json"],"{rules:?}");
        assert_eq!(rules[0].write_paths,vec!["comparison.md"],"{rules:?}");
    }
    #[test]
    fn stress_secret_label_redacts_following_value(){
        for (i,text) in ["password: hunter2secret","token = abc123short","api_key: xyz789short","密碼 password hunter2secret"].iter().enumerate(){
            let out=redact_text(text);
            assert!(!out.contains("hunter2")&&!out.contains("abc123short")&&!out.contains("xyz789"),"case {i} leaked");
        }
    }

    fn domain_episodes() -> Vec<Episode> {
        let domains: Vec<(&str, Vec<(&str, Value)>)> = vec![
            ("彙整研究資料寫成報告", vec![("grep",json!({"pattern":"來源","path":"research"})),("read_file",json!({"path":"sources.json"})),("write_file",json!({"path":"report.md","content":"報告"}))]),
            ("整理財務交易寫摘要", vec![("read_file",json!({"path":"transactions.csv"})),("write_file",json!({"path":"finance.md","content":"摘要"}))]),
            ("比價並換算匯率寫比較表", vec![("read_file",json!({"path":"prices.json"})),("read_file",json!({"path":"fx.json"})),("write_file",json!({"path":"comparison.md","content":"比較"}))]),
            ("檢查發票逾期並寫提醒", vec![("read_file",json!({"path":"invoices.json"})),("write_file",json!({"path":"overdue.md","content":"提醒"}))]),
            ("遷移 n8n 工作流改設定", vec![("read_file",json!({"path":"workflow.json"})),("str_replace",json!({"path":"config.md","old":"a","new":"b"}))]),
            ("依規格做 mini app 頁面", vec![("list_dir",json!({"path":"spec"})),("read_file",json!({"path":"spec.md"})),("write_file",json!({"path":"app.html","content":"<html>"}))]),
            ("自動研究主題寫發現", vec![("list_dir",json!({"path":"notes"})),("grep",json!({"pattern":"主題","path":"notes"})),("read_file",json!({"path":"notes.md"})),("write_file",json!({"path":"findings.md","content":"發現"}))]),
            ("回顧今日日誌寫心得", vec![("read_file",json!({"path":"journal.md"})),("write_file",json!({"path":"review.md","content":"心得"}))]),
        ];
        let mut eps = Vec::new();
        for (intent, steps) in domains {
            for i in 0..3 {
                eps.push(ep2(&format!("s{i}"), intent, steps.clone(), true));
            }
        }
        eps
    }
    #[tokio::test]
    async fn stress_eight_real_domains_lifecycle_and_shuffle_stability() {
        // 24 shuffle rounds (rotate/reverse): same 8 clusters, same slugs.
        let base = domain_episodes();
        let mut slug_sets = std::collections::BTreeSet::new();
        for round in 0..24 {
            let mut eps = base.clone();
            let n=eps.len(); eps.rotate_left(round % n);
            if round % 2 == 1 { eps.reverse(); }
            let clusters = classify(eps);
            assert_eq!(clusters.len(), 8, "round {round}: {:?}", clusters.iter().map(|c| c.episodes[0].intent.clone()).collect::<Vec<_>>());
            assert!(clusters.iter().all(|c| c.qualifies() && c.episodes.len() == 3));
            slug_sets.insert(clusters.iter().map(|c| draft_recipe(c).0).collect::<Vec<_>>().join(","));
        }
        assert_eq!(slug_sets.len(), 1, "slug 不穩定: {slug_sets:?}");
        // Full lifecycle: review -> 8 drafts -> enable all -> 8 rules.
        let fs = MemFs::default();
        let report = review(&fs, base).await.unwrap();
        assert_eq!(report.drafts.len(), 8, "{:?}", report.observations);
        for draft in &report.drafts { enable(&fs, &draft.slug).await.unwrap(); }
        let rules = load_enabled_rules(&fs).await.unwrap();
        assert_eq!(rules.len(), 8);
        // Every rule protects its inputs; unrelated text loads nothing.
        let args = |path: &str| { let mut m = Map::new(); m.insert("path".into(), json!(path)); m };
        for rule in &rules {
            for read in &rule.read_paths {
                assert!(matches!(rule_verdict(std::slice::from_ref(rule), "delete_file", &args(read)), RuleVerdict::Deny(_)), "{} {read}", rule.slug);
            }
        }
        assert!(relevant_rules(&rules, "今天天氣如何適合跑步").is_empty());
        // Disable one, rename another's file, tamper a third: all stop applying.
        assert!(disable(&fs, &rules[0].slug).await.unwrap());
        let renamed = fs.read(&rules[1].path).await.unwrap().unwrap();
        fs.write(".goose/recipes/renamed.yaml", &renamed).await.unwrap();
        fs.delete(&rules[1].path).await.unwrap();
        let third = fs.read(&rules[2].path).await.unwrap().unwrap();
        fs.write(&rules[2].path, &format!("{third}\n# tamper\n")).await.unwrap();
        assert_eq!(load_enabled_rules(&fs).await.unwrap().len(), 5);
        // Corrupt registry is an error (surfaced), missing registry is empty.
        fs.write(ENABLED_PATH, "{not json").await.unwrap();
        assert!(load_enabled_rules(&fs).await.is_err());
        fs.delete(ENABLED_PATH).await.unwrap();
        assert!(load_enabled_rules(&fs).await.unwrap().is_empty());
    }
    #[test]
    fn stress_auto_run_block_negation_meta_and_other_file() {
        let rule = invoice_rule();
        for text in ["不要檢查發票逾期寫提醒", "發票逾期規則是什麼", "發票逾期提醒寫好了嗎",
                     "檢查發票逾期寫提醒，用 billing-2026.json", "停用發票逾期規則"] {
            assert!(rule.auto_run_block(text).is_some(), "應擋自動執行: {text}");
        }
        for text in ["檢查發票逾期寫提醒", "用 invoices.json 檢查發票逾期寫提醒"] {
            assert!(rule.auto_run_block(text).is_none(), "不應擋: {text}");
        }
    }
    #[test]
    fn stress_many_rules_cap_and_conflict_scores() {
        let rules: Vec<EnabledRule> = (0..5).map(|i| {
            let mut r = invoice_rule();
            r.slug = format!("auto-{i:08}");
            r.read_paths = vec![format!("in{i}.json")];
            r.write_paths = vec![format!("out{i}.md")];
            r
        }).collect();
        let text = "檢查發票逾期寫提醒";
        assert_eq!(relevant_rules(&rules, text).len(), MAX_RULE_SUMMARIES);
        let all = relevant_rules_capped(&rules, text, 20);
        assert_eq!(all.len(), 5);
        // 4th/5th rule inputs still protected under the constraint cap.
        let active: Vec<EnabledRule> = all.iter().map(|(r, _)| (*r).clone()).collect();
        let mut m = Map::new(); m.insert("path".into(), json!("in4.json"));
        assert!(matches!(rule_verdict(&active, "delete_file", &m), RuleVerdict::Deny(_)));
        // Writing one rule's output is not carded by another rule.
        let mut m = Map::new(); m.insert("path".into(), json!("out2.md"));
        assert_eq!(rule_verdict(&active, "write_file", &m), RuleVerdict::Allow);
        // Concurrent verdict/relevance: pure and stable under threads.
        std::thread::scope(|scope| {
            for _ in 0..8 {
                scope.spawn(|| {
                    for _ in 0..200 {
                        assert_eq!(relevant_rules_capped(&rules, text, 20).len(), 5);
                    }
                });
            }
        });
    }
    #[test]
    fn stress_extraction_preamble_and_correction_shapes() {
        use rmcp::model::CallToolRequestParams;
        let call = |name: &str| Message::assistant().with_tool_request_with_metadata(
            "c1", Ok(CallToolRequestParams::new(name.to_owned())), None, None);
        // Preamble only, no final answer: not a success.
        let msgs = vec![Message::user().with_text("檢查發票寫提醒"),
            Message::assistant().with_text("我來處理"), call("read_file"), call("write_file")];
        let eps = extract_episodes("s", &msgs);
        assert_eq!(eps.len(), 1); assert!(!eps[0].success, "preamble counted as success");
        // New task starting 修正報告格式 must not fail the previous episode;
        // an explicit correction must.
        let msgs = vec![Message::user().with_text("檢查發票寫提醒"), call("write_file"),
            Message::assistant().with_text("完成"),
            Message::user().with_text("修正報告格式並整理筆記"), call("write_file"),
            Message::assistant().with_text("完成")];
        let eps = extract_episodes("s", &msgs);
        assert!(eps[0].success && !eps[0].corrected, "{eps:?}");
        let msgs = vec![Message::user().with_text("檢查發票寫提醒"), call("write_file"),
            Message::assistant().with_text("完成"),
            Message::user().with_text("不對，重來"), call("write_file"),
            Message::assistant().with_text("完成")];
        let eps = extract_episodes("s", &msgs);
        assert!(!eps[0].success && eps[0].corrected, "{eps:?}");
    }

}
