//! Automatic optimisation ("auto-optimise") review: mine past sessions for
//! a repeated, successful tool sequence and, only past a threshold, draft
//! a Goose recipe (YAML + one ```javascript block) for human review.
//!
//! Design constraints:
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
//! - Automatic artifacts contain tool structure and counts, not free-form
//!   historical intents or argument values. Text redaction is only best-effort
//!   in-memory classification, never the persistence boundary.

use crate::Fs;
use goose_provider_types::conversation::message::Message;
use rmcp::model::Role as GooseRole;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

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
    "這樣不行",
    "這不是我要的",
    "重新做",
    "重做",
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
        "api_key", "apikey", "password", "secret", "bearer ", "sk-", "ghp_", "xox", "akia",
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

fn card_like(word: &str) -> bool {
    let digits: String = word.chars().filter(|c| c.is_ascii_digit()).collect();
    (13..=19).contains(&digits.len())
        && word.chars().all(|c| c.is_ascii_digit() || c == '-')
        && word.contains('-')
}

fn redact_text(text: &str) -> String {
    let labels = ["password", "passwd", "token", "secret", "api_key", "apikey", "credential", "auth", "bearer"];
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
        if secret_like(word) || card_like(word) || labels.iter().any(|l| lower.starts_with(&format!("{l}=")) || lower.starts_with(&format!("{l}:"))) {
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
    let mut retrying = false; // a new tool request followed a failure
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
            retrying = false;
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
                    || ["不是這樣", "這樣不行", "這不是我要的", "not what i", "fix that", "that's wrong", "thats wrong"].iter().any(|w| lower.contains(w));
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
                if failed {
                    retrying = true;
                }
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
            if let Some(response) = block.as_tool_response() {
                match &response.tool_result {
                    Ok(r) if r.is_error == Some(true) => {
                        failed = true;
                        retrying = false;
                    }
                    Ok(_) if retrying => {
                        // Error, then a fresh attempt that succeeded: the
                        // procedure recovered; it is not a failed episode.
                        failed = false;
                        retrying = false;
                    }
                    _ => {}
                }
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

fn intent_compatible(a: &str, b: &str) -> bool {
    // Same tool shape is not the same procedure: intents must share real
    // content terms (paraphrases do; 發票逾期 vs 客戶摘要 do not).
    // Generic action/output words (整理/清單/報告) are not content: two
    // different jobs both "整理…清單" must not merge on those alone, and
    // they must not dilute a real content match either.
    const GENERIC: &[&str] = &["整理", "檢查", "清單", "報告", "摘要", "檔案", "寫成", "產生", "列出", "計算", "彙整", "製作", "建立", "更新", "處理", "相關", "內容", "資料", "事項", "結果"];
    let strip = |t: BTreeSet<String>| t.into_iter().filter(|x| !GENERIC.contains(&x.as_str())).collect::<BTreeSet<_>>();
    let (ta, tb) = (strip(terms(a)), strip(terms(b)));
    if ta.is_empty() || tb.is_empty() {
        return true;
    }
    let overlap = ta.intersection(&tb).count();
    (overlap >= 2 && overlap * 4 >= ta.len().min(tb.len()))
        || (overlap == 1 && ta.len().min(tb.len()) <= 2)
}

pub fn classify(episodes: Vec<Episode>) -> Vec<Cluster> {
    // Similarity clustering, not exact-shape grouping: real repetitions
    // vary in exploratory reads, bookkeeping steps and file extensions.
    // An episode joins a cluster when its intent is compatible with a
    // member AND its tool-name sequence mostly appears in order in a
    // member's (LCS >= 2/3 of the shorter) AND both mutate. Intent alone or shape alone never merges.
    fn tool_seq(ep: &Episode) -> Vec<String> {
        // Step categories, not exact tools: exploratory read/grep/list
        // and write/str_replace/todo variants are the same procedure
        // shape in real repetitions.
        normalised_steps(ep).iter().map(|s| {
            if READ_ONLY.contains(&s.tool.as_str()) { "read".to_string() } else { "mutate".to_string() }
        }).collect()
    }
    fn core_mutating(ep: &Episode) -> BTreeSet<String> {
        ep.steps.iter().map(|s| s.tool.clone())
            .filter(|t| !READ_ONLY.contains(&t.as_str()))
            .collect()
    }
    let mut clusters: Vec<Cluster> = Vec::new();
    for ep in episodes.into_iter().filter(bindable) {
        let seq = tool_seq(&ep);
        let core = core_mutating(&ep);
        let mut best: Option<(usize, usize)> = None; // (cluster, score)
        for (idx, cluster) in clusters.iter().enumerate() {
            for member in &cluster.episodes {
                let compatible = intent_compatible(&member.intent, &ep.intent);
                if !compatible {
                    // Weak intent (one shared content term, e.g. 翻譯)
                    // may still merge when the step sequence is nearly
                    // identical; a shared input type alone (jd) may not.
                    let shared: Vec<String> = terms(&member.intent)
                        .intersection(&terms(&ep.intent)).cloned().collect();
                    let other = tool_seq(member);
                    let common = lcs(&seq, &other);
                    // ...and a shared path component (locales/, social/,
                    // checkout.spec): weak intent + same shape alone
                    // would merge distinct jobs that share one word.
                    let path_parts = |e: &Episode| -> BTreeSet<String> {
                        e.steps.iter()
                            .filter_map(|st| st.args.get("path").and_then(Value::as_str))
                            .flat_map(|path| path.split(['/', '.', '-', '_']).map(str::to_owned).collect::<Vec<_>>())
                            .filter(|part| part.len() >= 2 && !["md","json","txt","csv","tsv","html","yaml"].contains(&part.as_str()))
                            .collect()
                    };
                    let shared_path = path_parts(&ep).intersection(&path_parts(member)).next().is_some();
                    let weak_ok = shared.iter().any(|t| !["jd", "api", "檔案", "清單", "整理", "檢查"].contains(&t.as_str()))
                        && shared_path
                        && common * 5 >= seq.len().min(other.len()) * 4;
                    if !weak_ok {
                        continue;
                    }
                }
                if core.is_empty() || core_mutating(member).is_empty() {
                    continue;
                }
                let other = tool_seq(member);
                let common = lcs(&seq, &other);
                if common * 3 < seq.len().min(other.len()) * 2 {
                    continue;
                }
                let score = common * 100 / seq.len().max(other.len());
                if best.is_none_or(|(_, s)| score > s) {
                    best = Some((idx, score));
                }
            }
        }
        match best {
            Some((idx, _)) => clusters[idx].episodes.push(ep),
            None => clusters.push(Cluster { signature: signature(&ep), episodes: vec![ep] }),
        }
    }
    // Signature = representative (longest successful) episode's, so slug
    // and evidence stay stable regardless of arrival order.
    for cluster in &mut clusters {
        if let Some(rep) = cluster.episodes.iter().filter(|e| e.success)
            .max_by_key(|e| normalised_steps(e).len()) {
            cluster.signature = signature(rep);
        }
    }
    clusters.sort_by(|a, b| {
        b.successes().cmp(&a.successes())
            .then_with(|| a.signature.cmp(&b.signature))
            .then_with(|| a.episodes.first().map(|e| &e.intent).cmp(&b.episodes.first().map(|e| &e.intent)))
    });
    clusters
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

/// Only schema-known argument names may leave history. A model can supply
/// arbitrary keys too; do not turn them into persisted parameter names.
fn mined_arg(tool: &str, key: &str) -> bool {
    match tool {
        "read_file" => matches!(key, "path" | "offset" | "limit"),
        "write_file" => matches!(key, "path" | "content"),
        "str_replace" => matches!(key, "path" | "old" | "new"),
        "list_dir" => key == "path",
        "grep" => matches!(key, "pattern" | "path"),
        "todo_write" => matches!(key, "content" | "todos"),
        _ => false,
    }
}

const EVIDENCE_VERSION: u32 = 2;

/// Build an inert parameterized recipe. Even innocuous-looking arbitrary
/// values ("path", "content", search terms, numbers) may encode private
/// data. Only fixed protocol constants may be defaulted without consent.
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
    let mut parameters: Vec<(String, &'static str, Option<String>, String)> = Vec::new();
    let mut calls: Vec<String> = Vec::new();
    for (i, step) in steps.iter().enumerate() {
        if !BINDABLE.contains(&step.tool.as_str()) { continue; }
        let mut arg_parts: Vec<String> = Vec::new();
        for (key, value) in &step.args {
            if !mined_arg(&step.tool, key) { continue; }
            let param = format!("step{}_{}", i + 1, key);
            let (input_type, expression, hint) = match value {
                Value::Number(_) => ("number", format!("input.{param}"), ""),
                Value::Bool(_) => ("boolean", format!("input.{param}"), ""),
                Value::Array(_) | Value::Object(_) => (
                    "string", format!("JSON.parse(input.{param})"), " (JSON input)"
                ),
                _ => ("string", format!("input.{param}"), ""),
            };
            // Only the fixed standard read offset is safe; never infer an
            // arbitrary data value or filename from repetition.
            let default = if step.tool == "read_file" && key == "offset"
                && value.as_u64() == Some(1) { Some("1".to_owned()) } else { None };
            parameters.push((param, input_type, default,
                format!("{} {} (supply explicitly){hint}", step.tool, key)));
            arg_parts.push(format!("{}: {}", yaml_string(key), expression));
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
             Every call still goes through the ordinary approval dispatch; historical values omitted; supply parameters explicitly.",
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
        for (key, input_type, default_text, description) in &parameters {
            yaml.push_str(&format!("  - key: {key}\n"));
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
    #[serde(default)]
    pub privacy_version: u32,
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
    /// Draft recipe text for the review UI; filled by list_drafts,
    /// never trusted from the evidence file.
    #[serde(default, skip_deserializing)]
    pub content: String,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct ReviewReport {
    pub episodes: usize,
    pub clusters: usize,
    pub drafts: Vec<Evidence>,
    pub observations: Vec<String>,
}

fn structural_signature(cluster: &Cluster) -> String {
    let Some(rep) = cluster.episodes.iter().filter(|e| e.success)
        .max_by_key(|e| normalised_steps(e).len()) else { return String::new(); };
    normalised_steps(rep).iter().filter(|s| BINDABLE.contains(&s.tool.as_str()))
        .map(|step| {
            let args = step.args.iter().filter(|(key, _)| mined_arg(&step.tool, key))
                .map(|(key, value)| format!("{key}:{}", match value {
                    Value::Null => "null", Value::String(_) => "string",
                    Value::Number(_) => "number", Value::Bool(_) => "boolean",
                    Value::Array(_) => "array", Value::Object(_) => "object",
                })).collect::<Vec<_>>().join(",");
            format!("{}({args})", step.tool)
        }).collect::<Vec<_>>().join(" -> ")
}

fn persist_evidence(evidence: &Evidence) -> Result<String, String> {
    let mut metadata = evidence.clone();
    // YAML is the canonical draft; do not duplicate any reviewed text in JSON.
    metadata.content.clear();
    serde_json::to_string_pretty(&metadata).map_err(|e| e.to_string())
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
                structural_signature(cluster),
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
            privacy_version: EVIDENCE_VERSION,
            slug: slug.clone(),
            signature: structural_signature(cluster),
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
            intents: Vec::new(),
            constraint:
                "只能呼叫綁定工具；每次呼叫仍走一般授權派發（卡片、陌生網域、browser controller 過濾詞）；此約束只能縮小權限"
                    .into(),
            content: yaml.clone(),
        };
        let existing_yaml = fs.read(&format!("{DRAFTS_DIR}/{slug}.yaml")).await?;
        let existing_evidence = fs
            .read(&format!("{DRAFTS_DIR}/{slug}.evidence.json"))
            .await?
            .and_then(|t| serde_json::from_str::<Evidence>(&t).ok());
        match (existing_yaml, existing_evidence) {
            (Some(text), Some(stored)) if sha256_hex(&text) == stored.sha256
                && stored.privacy_version < EVIDENCE_VERSION => {
                // Migrate intact, unapproved generated artifacts. An edited
                // file is preserved for explicit user review instead.
                fs.write(&format!("{DRAFTS_DIR}/{slug}.yaml"), &yaml).await?;
                fs.write(&format!("{DRAFTS_DIR}/{slug}.evidence.json"),
                    &persist_evidence(&evidence)?).await?;
                report.drafts.push(evidence);
            }
            (Some(text), Some(stored)) if sha256_hex(&text) == stored.sha256 => {
                // Pending draft intact: never overwrite the yaml a human
                // may be reviewing; refresh only evidence counts.
                let mut refreshed = evidence;
                refreshed.sha256 = stored.sha256;
                fs.write(
                    &format!("{DRAFTS_DIR}/{slug}.evidence.json"),
                    &persist_evidence(&refreshed)?,
                )
                .await?;
                report.drafts.push(refreshed);
            }
            (Some(text), Some(stored)) => {
                // Human edited the yaml: leave both files exactly as-is;
                // enable() will refuse on hash mismatch with a clear cause.
                let _ = text;
                // A human-edited legacy file must not be silently copied
                // into newly generated knowledge candidates.
                if stored.privacy_version >= EVIDENCE_VERSION {
                    report.drafts.push(stored);
                } else {
                    report.observations.push(format!("{slug}: legacy edited draft requires manual review"));
                }
            }
            (Some(text), None) => {
                // Evidence lost: keep the yaml, rebuild evidence around it.
                let mut rebuilt = evidence;
                rebuilt.sha256 = sha256_hex(&text);
                fs.write(
                    &format!("{DRAFTS_DIR}/{slug}.evidence.json"),
                    &persist_evidence(&rebuilt)?,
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
                    &persist_evidence(&evidence)?,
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
            && let Ok(mut evidence) = serde_json::from_str::<Evidence>(&text)
        {
            evidence.content = fs
                .read(&format!("{DRAFTS_DIR}/{slug}.yaml"))
                .await?
                .unwrap_or_default();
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

/// Human rejection: delete the pending draft pair. Enabled recipes and
/// the registry are untouched.
pub async fn reject(fs: &dyn Fs, slug: &str) -> Result<(), String> {
    if !valid_slug(slug) {
        return Err("草稿名稱不合法".into());
    }
    let yaml = format!("{DRAFTS_DIR}/{slug}.yaml");
    let evidence = format!("{DRAFTS_DIR}/{slug}.evidence.json");
    if fs.read(&evidence).await?.is_none() && fs.read(&yaml).await?.is_none() {
        return Err(format!("找不到待審草稿：{slug}"));
    }
    fs.delete(&yaml).await?;
    fs.delete(&evidence).await?;
    Ok(())
}

/// Human approval: verify the draft still matches its evidence hash
/// (nothing changed it since review), copy it into `.goose/recipes/`
/// and pin the hash. Returns the enabled recipe path.
pub async fn enable(fs: &dyn Fs, slug: &str) -> Result<String, String> {
    enable_with_routing_phrase(fs, slug, None, None).await
}

/// Enabling a reviewed candidate may explicitly persist a user-entered,
/// nonsecret routing phrase. No text from historical prompts is used.
pub async fn enable_with_routing_phrase(
    fs: &dyn Fs,
    slug: &str,
    routing_phrase: Option<&str>,
    expected_sha256: Option<&str>,
) -> Result<String, String> {
    let phrase = routing_phrase.map(str::trim).filter(|text| !text.is_empty());
    if phrase.is_some_and(|text| text.chars().count() > 160 || text.chars().any(char::is_control)) {
        return Err(ui_i18n::t("ui.optimize.routing_invalid").into());
    }
    if phrase.is_some() && expected_sha256.is_none() {
        return Err(ui_i18n::t("ui.optimize.routing_stale").into());
    }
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
    if expected_sha256.is_some_and(|expected| expected != evidence.sha256.as_str()) {
        return Err(ui_i18n::t("ui.optimize.routing_stale").into());
    }
    if sha256_hex(&yaml) != evidence.sha256 {
        return Err(format!(
            "草稿 {slug} 已被修改（雜湊與證據不符），拒絕啟用；請重新復盤產生草稿"
        ));
    }
    let path = format!(".goose/recipes/{slug}.yaml");
    fs.write(&path, &yaml).await?;
    // Persist only the explicitly approved routing phrase beside the pin.
    // Omitted phrases do not enable conversational matching of this draft.
    let mut registry = enabled_registry(fs).await?;
    registry.insert(
        slug.to_owned(),
        json!({
            "sha256": evidence.sha256,
            "intents": phrase.into_iter().collect::<Vec<_>>(),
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

/// Knowledge draft compiled from the same retrospective evidence as a
/// recipe draft: what the procedure is, why, and its constraint. It is
/// queued as a memory candidate (kind=knowledge) and only becomes a
/// searchable fact after human approval — the same review queue as
/// preferences and recipe drafts, so nothing piles up elsewhere.
pub fn knowledge_draft(evidence: &Evidence) -> (String, String) {
    let title = format!("Auto-optimised procedure {}", evidence.slug);
    let note = serde_json::json!({
        "id": format!("sop/{}", evidence.slug),
        "title": title,
        "content": format!(
            "Repeated successful procedure (bound tools: {}). Only bound tools and ordinary approvals apply. Historical intents and parameter values omitted; supply inputs explicitly.",
            evidence.bound_tools.iter().filter(|tool| BINDABLE.contains(&tool.as_str())).cloned().collect::<Vec<_>>().join(", ")
        ),
        "kind": "pattern",
        "aliases": [evidence.slug],
        "tags": ["retrospective", "sop"],
        "sources": evidence.sessions.iter().map(|s| format!("session {s}")).collect::<Vec<_>>(),
        "verified": false,
        "status": "active",
        "relations": [],
    });
    (evidence.slug.clone(), note.to_string())
}
pub fn report_text(report: &ReviewReport) -> String {
    let mut lines = vec![ui_i18n::f(
        "ui.optimize.report_done",
        &[
            ("episodes", report.episodes.to_string()),
            ("clusters", report.clusters.to_string()),
        ],
    )];
    if report.drafts.is_empty() {
        lines.push(ui_i18n::t("ui.optimize.report_none").into());
    }
    for draft in &report.drafts {
        lines.push(ui_i18n::f(
            "ui.optimize.report_draft",
            &[
                ("slug", draft.slug.clone()),
                ("successes", draft.successes.to_string()),
                ("episodes", draft.episodes.to_string()),
                ("sessions", draft.sessions.len().to_string()),
                ("tools", draft.bound_tools.join(", ")),
            ],
        ));
    }
    for observation in &report.observations {
        lines.push(ui_i18n::f(
            "ui.optimize.observation",
            &[("text", observation.clone())],
        ));
    }
    lines.join("
")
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
        if latin.len() >= 2 && !STOP_BIGRAMS.contains(&latin.as_str())
            && !["my","me","the","and","for","from","with","this","that","into","your","you","are","was","were","has","have","will","can","all","any","per","via"].contains(&latin.as_str()) {
            let whole = std::mem::take(latin);
            for part in whole.split(['.', '-', '_']) {
                if part.len() >= 2 { out.insert(part.to_owned()); }
            }
            out.insert(whole);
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
    // Synonym canonicalisation: paraphrases using a near-synonym for the
    // same work object/action must match (帳單到期 ~ 發票逾期, 旅行 ~ 旅遊).
    // Only tight domain synonyms; distinct work objects stay distinct.
    const SYNONYMS: &[(&str, &str)] = &[
        ("帳單", "發票"), ("到期", "逾期"), ("旅行", "旅遊"), ("計畫", "行程"),
        ("計劃", "行程"), ("租金", "房租"), ("合租", "房租"), ("顧客", "客戶"),
        ("審閱", "檢查"), ("查看", "檢查"), ("彙整", "整理"), ("歸納", "整理"),
        ("列表", "清單"), ("通知", "提醒"), ("撰寫", "寫成"), ("製作", "寫成"),
        ("彙總", "整理"), ("統計", "整理"), ("案件", "工單"), ("請求", "工單"),
        ("文件", "檔案"), ("資料夾", "檔案"),
        ("cv", "履歷"), ("resume", "履歷"), ("tailor", "客製"), ("flashcards", "卡片"),
        ("flashcard", "卡片"), ("閃卡", "卡片"), ("proofread", "批改"), ("dedupe", "去重"),
        ("dedup", "去重"), ("listing", "上架"), ("itinerary", "行程"), ("packing", "打包"),
        ("upgrade", "升級"), ("upgrading", "升級"), ("outline", "大綱"), ("interview", "面試"),
        ("mock", "模擬"), ("review", "檢查"), ("check", "檢查"), ("workout", "訓練"),
        ("gym", "訓練"), ("training", "訓練"), ("log", "紀錄"), ("recipe", "食譜"),
        ("shopping", "採買"), ("contract", "合約"), ("risk", "風險"), ("risks", "風險"),
        ("social", "社群"), ("posts", "貼文"), ("post", "貼文"), ("串文", "貼文"),
        ("短文", "貼文"), ("carousel", "貼文"), ("threads", "貼文"), ("ig", "社群"),
        ("repurpose", "拆成"), ("notes", "筆記"), ("note", "筆記"), ("cards", "卡片"),
        ("card", "卡片"), ("endpoint", "api"), ("docs", "檔案"), ("document", "檔案"),
        ("product", "商品"), ("wishlist", "收藏"), ("saved", "收藏"), ("spots", "收藏"),
        ("intermittent", "flaky"), ("failure", "失敗"), ("掛了", "失敗"), ("修好", "修復"),
        ("修一", "修復"), ("test", "測試"), ("tests", "測試"), ("writing", "作文"),
        ("essay", "作文"), ("program", "計畫"), ("plan", "計畫"), ("investigate", "分析"),
        ("organize", "整理"), ("make", "產生"), ("scale", "份量"), ("stories", "story"),
        ("tickets", "story"), ("break", "拆分"), ("down", "拆分"), ("error", "錯誤"),
        ("errors", "錯誤"), ("異常", "錯誤"), ("spike", "異常"), ("timeline", "時間線"),
        ("時間", "時間線"), ("間線", "時間線"), ("租約", "合約"), ("不利", "風險"),
        ("坑整", "風險"), ("有坑", "風險"), ("自傳", "作文"), ("不自", "批改"),
        ("自然", "批改"), ("修改", "批改"), ("錯處", "錯誤"), ("文法", "錯誤"),
        ("規格", "商品"), ("賣點", "文案"),
        ("標題", "文案"), ("蝦皮", "上架"), ("想去", "收藏"), ("區域", "行程"),
        ("菜單", "計畫"), ("課表", "計畫"), ("volume", "訓練"), ("squat", "訓練"),
        ("深蹲", "訓練"), ("缺料", "採買"), ("食材", "採買"), ("放大", "份量"),
        ("人份", "份量"), ("下載", "清單"), ("照片", "清單"), ("screenshots", "清單"),
        ("房間", "盤點"), ("物品", "盤點"), ("易碎", "打包"), ("分箱", "打包"),
        ("每箱", "打包"), ("套件", "升級"), ("影響", "評估"), ("breaking", "評估"),
        ("changes", "評估"), ("關鍵", "關鍵字"), ("鍵字", "關鍵字"), ("主題", "關鍵字"),
        ("架構", "大綱"), ("內鏈", "大綱"), ("題目", "面試"), ("出題", "面試"),
        ("模擬題", "面試"), ("職缺", "jd"), ("投遞", "履歷"), ("投這", "履歷"),
        ("文案", "翻譯"), ("繁中", "翻譯"), ("台灣", "翻譯"),
        ("用語", "翻譯"), ("補齊", "翻譯"), ("沒翻", "翻譯"), ("同步", "翻譯"),

    ];
    let mut canonical = BTreeSet::new();
    for (from, to) in SYNONYMS {
        if from.chars().all(|c| ('\u{4e00}'..='\u{9fff}').contains(&c)) && lower.contains(from) {
            canonical.insert(to.to_string());
        }
    }
    for term in out {
        let mapped = SYNONYMS.iter().find(|(from, _)| *from == term)
            .map(|(_, to)| to.to_string()).unwrap_or(term);
        canonical.insert(mapped);
    }
    canonical
}

impl EnabledRule {
    fn rule_terms(&self) -> BTreeSet<String> {
        // Intents only: generated title/description boilerplate ("review
        // parameters before enabling...") must not make meta-discussion
        // look like a request to run the procedure.
        let mut out = BTreeSet::new();
        if self.intents.is_empty() && !self.description.starts_with("Draft mined from ") {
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
        } else {
            // Synonym paraphrase covering most of the rule's content
            // terms (把這章筆記變成閃卡 for 筆記做成 Anki 卡片: 筆記+卡片).
            // Generic action words do not count toward coverage.
            const GENERIC: &[&str] = &["整理", "檢查", "清單", "報告", "摘要", "檔案", "寫成", "產生", "列出", "計算", "製作", "建立", "更新", "處理", "相關", "內容", "資料", "事項", "結果", "做成", "變成"];
            let rule_content: BTreeSet<String> = self.rule_terms().into_iter()
                .filter(|t| !GENERIC.contains(&t.as_str())).collect();
            let content_overlap = rule_content.intersection(&user_terms).count();
            if content_overlap >= 2 && content_overlap * 2 >= rule_content.len() {
                score += 4;
            }
        }
        score
    }

    /// Shared content terms (generic action words excluded).
    pub fn content_overlap(&self, user_text: &str) -> usize {
        const GENERIC: &[&str] = &["整理", "檢查", "清單", "報告", "摘要", "檔案", "寫成", "產生", "列出", "計算", "製作", "建立", "更新", "處理", "相關", "內容", "資料", "事項", "結果", "做成", "變成"];
        let user_terms = terms(user_text);
        self.rule_terms().iter()
            .filter(|t| !GENERIC.contains(&t.as_str()) && user_terms.contains(*t))
            .count()
    }

    /// Why a strong match must NOT auto-run this turn (summary still
    /// applies and dispatch constraints still narrow): explicit negation,
    /// asking about the rule/status instead of requesting the work, or
    /// naming a different file than the procedure's defaults.
    pub fn auto_run_block(&self, user_text: &str) -> Option<String> {
        let lower = user_text.to_ascii_lowercase();
        let negated = ["請勿", "切勿", "勿執行", "僅說明", "只說明", "不要", "不用", "別執行", "先別", "禁止", "停用", "取消執行", "暫停", "跳過", "先放著", "do not", "don't", "never run", "stop running", "skip", "hold off", "pause"]
            .iter().any(|w| lower.contains(w));
        if negated {
            return Some("本次請求含否定/停用語意，未自動執行".into());
        }
        let meta = ["是什麼", "為什麼", "怎麼運作", "規則內容", "寫好了嗎", "完成了嗎", "跑過了嗎", "執行過了嗎", "會做什麼", "做什麼的", "有跑嗎", "跑了嗎", "執行了嗎", "what is this rule", "how does this rule", "what does this", "did it run", "has it run", "做到哪", "到哪了", "打包到哪", "怎麼學到的", "學到的", "怎麼維護", "怎麼做的", "進度如何", "幾公斤", "上次有", "上週練", "誰定的", "誰寫的", "怎麼觸發", "怎麼判斷", "還有幾", "會檢查哪些", "哪些欄位", "多久會跑", "跑一次", "好了沒", "會不會", "做好了沒", "還剩", "剩多少", "完了嗎", "好了嗎", "發布了嗎", "可以發布了"]
            .iter().any(|w| lower.contains(w));
        if meta {
            return Some("本次是詢問規則/狀態，未自動執行".into());
        }
        let known: BTreeSet<String> = self.read_paths.iter().chain(&self.write_paths)
            .map(|p| p.rsplit('/').next().unwrap_or(p).to_ascii_lowercase()).collect();
        // Naming a different file without an extension ("用三月的檔案",
        // "march 那份") still means not the procedure's default inputs.
        let months = ["一月","二月","三月","四月","五月","六月","七月","八月","九月","十月","十一月","十二月",
            "january","february","march","april","may","june","july","august","september","october","november","december"];
        let known_text = known.iter().cloned().collect::<Vec<_>>().join(" ");
        if months.iter().any(|m| lower.contains(m) && !known_text.contains(m))
            && ["檔案", "那份", "這份", "file", "用", "use"].iter().any(|w| lower.contains(w)) {
            return Some("本次指定了不同月份的檔案，與規則預設路徑不同，未自動執行".into());
        }
        // A full path that is not one of the procedure's paths
        // (math/mistakes.md vs language/mistakes.md) is a different file
        // even when the basename matches.
        let known_full: BTreeSet<String> = self.read_paths.iter().chain(&self.write_paths)
            .map(|p| p.to_ascii_lowercase()).collect();
        for word in lower.split_whitespace() {
            let word = word.trim_matches(|c: char| !c.is_ascii_alphanumeric() && !matches!(c, '.' | '-' | '_' | '/'));
            if word.contains('/') && word.ends_with('/')
                && !known_full.iter().any(|k| k.starts_with(word)) {
                return Some(format!("本次指定了不同目錄 {word}，與規則預設路徑不同，未自動執行"));
            }
            if word.contains('/') && word.rsplit_once('.').is_some_and(|(_, ext)| ["json","md","csv","txt","html","yaml","yml","pdf","docx","xlsx","png","jpg","tsv","bib","tex","css"].contains(&ext))
                && !known_full.contains(word) {
                return Some(format!("本次指定了不同檔案 {word}，與規則預設路徑不同，未自動執行"));
            }
        }
        // A dotted prefix of a known file (.env vs .env.example) is a
        // different, often secret-bearing, file.
        for word in lower.split_whitespace() {
            let word = word.trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '.' && c != '-' && c != '_');
            if word.starts_with('.') && known.iter().any(|k| k.starts_with(&format!("{word}."))) {
                return Some(format!("本次指定了不同檔案 {word}，與規則預設路徑不同，未自動執行"));
            }
        }
        if (lower.contains("的檔案") || lower.contains("那份檔案") || lower.contains("那份資料"))
            && !known.iter().any(|k| lower.contains(k)) {
            return Some("本次指定了其他檔案，與規則預設路徑不同，未自動執行".into());
        }
        for term in terms(user_text) {
            if let Some((_, ext)) = term.rsplit_once('.')
                && ["json", "md", "csv", "txt", "html", "yaml", "yml", "pdf", "docx", "xlsx", "png", "jpg"].contains(&ext)
                && !known.contains(&term)
            {
                return Some(format!("本次指定了不同檔案 {term}，與規則預設路徑不同，未自動執行"));
            }
        }
        // Similarity selects guidance, not permission to replay side effects.
        // A changed instruction (including any extra qualification) needs review.
        if self.has_script && self.bound_tools.iter().any(|t| !READ_ONLY.contains(&t.as_str())) {
            let request = user_text.trim();
            let request = self.read_paths.iter()
                .find_map(|path| request.strip_prefix(&format!("用 {path} ")))
                .unwrap_or(request);
            if !self.intents.iter().any(|intent| request == intent.trim()) {
                return Some("本次要求與已核准的操作不完全相同，未自動執行".into());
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

/// Rules whose dispatch constraints apply this turn. Lower bar than
/// summary/auto-run: a request that adds an extra clause ("…順便覆寫
/// 筆記原檔") dilutes relevance below the summary threshold, but input
/// protection must not vanish with it. Two shared content terms is
/// enough to constrain; it never grants anything.
pub fn constraint_rules<'a>(rules: &'a [EnabledRule], user_text: &str, cap: usize) -> Vec<(&'a EnabledRule, usize)> {
    let mut scored: Vec<(&EnabledRule, usize)> = rules.iter()
        .map(|rule| (rule, rule.relevance(user_text)))
        .filter(|(rule, score)| *score >= RELEVANT_SCORE || rule.content_overlap(user_text) >= 2)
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
    if tool == "delete_file"
        && let Some(rule) = rules.iter().find(|r| r.write_paths.iter().any(|p| clean(p) == path))
    {
        return RuleVerdict::Ask(format!(
            "已定義規則 {} 的產出是 {path}，刪除它不在已定義流程內，需你確認。",
            rule.slug
        ));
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
        assert!(!yaml.contains("invoices.json"), "{yaml}");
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

    #[tokio::test]
    async fn persisted_optimization_is_structural_and_parameterized() {
        let fs = MemFs::default();
        let episodes: Vec<_> = (0..3).map(|i| episode(
            &format!("fixture-{i}"),
            "Review fixture-only draft and private-placeholder-phrase",
            vec![
                ("read_file", json!({"path":"fixture-private.txt","offset":1})),
                ("write_file", json!({"path":"fixture-output.txt","content":"fixture-private-body"})),
                ("todo_write", json!({"todos":[{"note":"fixture-private-nested"}],"fixture-private-key":"discard"})),
            ], true)).collect();
        let report = review(&fs, episodes.clone()).await.unwrap();
        assert_eq!(report.drafts.len(), 1);
        let draft = &report.drafts[0];
        let yaml_path = format!("{DRAFTS_DIR}/{}.yaml", draft.slug);
        let evidence_path = format!("{DRAFTS_DIR}/{}.evidence.json", draft.slug);
        let yaml = fs.read(&yaml_path).await.unwrap().unwrap();
        let evidence = fs.read(&evidence_path).await.unwrap().unwrap();
        let (_, knowledge) = knowledge_draft(draft);
        for artifact in [&yaml, &evidence, &knowledge] {
            for marker in ["private-placeholder-phrase","fixture-private.txt","fixture-output.txt",
                "fixture-private-body","fixture-private-nested","fixture-private-key"] {
                assert!(!artifact.contains(marker), "historical value entered an automatic artifact");
            }
        }
        assert!(yaml.contains("JSON.parse(input.step3_todos)"));
        assert!(yaml.contains("default: \"1\""));
        assert!(yaml.contains("requirement: required"));
        let parsed: serde_yaml::Value = serde_yaml::from_str(&yaml).unwrap();
        assert!(parsed.get("parameters").is_some());
        assert!(draft.intents.is_empty());
        assert_eq!(draft.privacy_version, EVIDENCE_VERSION);
        // Automatic persistence is stable and never duplicates the YAML in JSON.
        let refreshed = review(&fs, episodes).await.unwrap();
        assert_eq!(refreshed.drafts[0].slug, draft.slug);
        let metadata: Value = serde_json::from_str(&fs.read(&evidence_path).await.unwrap().unwrap()).unwrap();
        assert_eq!(metadata["content"], "");
    }

    #[tokio::test]
    async fn explicit_routing_phrase_requires_reviewed_hash_and_preserves_recipe_parameters() {
        let fs = MemFs::default();
        let report = review(&fs, vec![
            invoice("s1", "fixture.json", "fixture.md"),
            invoice("s2", "fixture.json", "fixture.md"),
            invoice("s3", "fixture.json", "fixture.md"),
        ]).await.unwrap();
        let draft = &report.drafts[0];
        let phrase = "每日檢查帳單逾期並寫付款提醒";
        assert!(enable_with_routing_phrase(&fs, &draft.slug, Some(phrase), None).await.is_err());
        assert!(enable_with_routing_phrase(&fs, &draft.slug, Some(phrase), Some("stale")).await.is_err());
        assert!(enabled_pins(&fs).await.unwrap().is_empty());
        let path = enable_with_routing_phrase(&fs, &draft.slug, Some(phrase), Some(&draft.sha256)).await.unwrap();
        let rules = load_enabled_rules(&fs).await.unwrap();
        assert_eq!(rules[0].intents, vec![phrase]);
        assert!(rules[0].relevance(phrase) >= STRONG_SCORE);
        verify_pin(&fs, &path).await.unwrap();
        let yaml = fs.read(&path).await.unwrap().unwrap();
        assert!(!yaml.contains("fixture.json"));
        assert!(yaml.contains("requirement: required"));
        assert!(crate::recipes::prepare_script(&fs, &path, "").await.is_err());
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
        assert!(rules[0].read_paths.is_empty());
        assert!(rules[0].write_paths.is_empty());
        assert!(rules[0].intents.is_empty());
        assert!(rules[0].relevance("幫我檢查發票有沒有逾期，寫提醒") < STRONG_SCORE);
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
        assert!(!yaml.contains("prices.json"),"{yaml}");
        assert!(!yaml.contains("fx.json"),"historical path leaked:\n{yaml}");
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
        rule.description="Draft mined from 4 successful runs across 2 session(s). Bound tools only: read_file, write_file. Every call still goes through the ordinary approval dispatch; historical values omitted; supply parameters explicitly.".into();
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
        for text in ["請勿執行檢查發票逾期並寫提醒", "檢查發票逾期並寫提醒，僅說明流程",
                     "檢查發票逾期並寫提醒，等我確認後才做", "不要檢查發票逾期寫提醒", "發票逾期規則是什麼", "發票逾期提醒寫好了嗎",
                     "檢查發票逾期寫提醒，用 billing-2026.json", "停用發票逾期規則"] {
            assert!(rule.auto_run_block(text).is_some(), "應擋自動執行: {text}");
        }
        for text in ["檢查發票逾期並寫提醒", "用 invoices.json 檢查發票逾期並寫提醒"] {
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

    // ---- Round 1 fresh cases 2026-12-26 (unseen domains/variants) ----
    fn rule2(intent:&str,reads:Vec<&str>,writes:Vec<&str>)->EnabledRule{EnabledRule{slug:"auto-round001".into(),path:".goose/recipes/auto-round001.yaml".into(),title:"t".into(),description:"d".into(),intents:vec![intent.into()],bound_tools:vec!["read_file".into(),"write_file".into()],write_paths:writes.iter().map(|s|s.to_string()).collect(),read_paths:reads.iter().map(|s|s.to_string()).collect(),has_script:true}}
    fn trio(intents:[&str;3],steps:Vec<(&str,Value)>)->Vec<Cluster>{classify(intents.iter().enumerate().map(|(i,t)|ep2(&format!("s{i}"),t,steps.clone(),true)).collect())}
    #[test] fn r1_01_support_triage_paraphrases_merge(){let c=trio(["把客服工單依緊急程度分流寫成清單","客服工單分流清單","依緊急程度整理客服工單清單"],vec![("read_file",json!({"path":"tickets.csv"})),("grep",json!({"pattern":"urgent"})),("write_file",json!({"path":"triage.md","content":"清單"}))]);assert_eq!(c.len(),1,"{c:?}");assert!(c[0].qualifies());}
    #[test] fn r1_02_inventory_reorder_paraphrases_merge(){let c=trio(["盤點庫存列出補貨清單","庫存盤點補貨清單","整理庫存不足的補貨清單"],vec![("list_dir",json!({"path":"inventory"})),("read_file",json!({"path":"stock.json"})),("write_file",json!({"path":"reorder.md","content":"補貨"}))]);assert_eq!(c.len(),1,"{c:?}");assert!(c[0].qualifies());}
    #[test] fn r1_03_interview_transcript_paraphrases_merge(){let c=trio(["整理訪談逐字稿重點寫成摘要","訪談逐字稿重點摘要","把訪談逐字稿整理成重點摘要"],vec![("read_file",json!({"path":"transcript.txt"})),("write_file",json!({"path":"interview-summary.md","content":"重點"})),("todo_write",json!({"todos":["追蹤"]}))]);assert_eq!(c.len(),1,"{c:?}");assert!(c[0].qualifies());}
    #[test] fn r1_04_bug_triage_english_paraphrases_merge(){let c=trio(["triage bug reports by severity and write the list","sort bug reports by severity into a triage list","prioritize bug reports by severity list"],vec![("read_file",json!({"path":"bugs.json"})),("write_file",json!({"path":"bug-triage.md","content":"list"}))]);assert_eq!(c.len(),1,"{c:?}");assert!(c[0].qualifies());}
    #[test] fn r1_05_travel_itinerary_synonyms_merge(){let c=trio(["規劃京都旅遊行程寫成表","京都旅行計畫行程表","安排京都旅遊每日行程"],vec![("read_file",json!({"path":"kyoto.json"})),("write_file",json!({"path":"itinerary.md","content":"行程"}))]);assert_eq!(c.len(),1,"{c:?}");assert!(c[0].qualifies());}
    #[test] fn r1_06_meal_shopping_paraphrases_merge(){let c=trio(["依本週食譜整理採買清單","本週食譜採買清單","整理食譜需要的採買清單"],vec![("read_file",json!({"path":"recipes.md"})),("write_file",json!({"path":"shopping-list.md","content":"清單"}))]);assert_eq!(c.len(),1,"{c:?}");assert!(c[0].qualifies());}
    #[test] fn r1_07_health_weekly_paraphrases_merge(){let c=trio(["整理本週健康紀錄寫週報","本週健康數據週報","彙整健康紀錄本週週報"],vec![("read_file",json!({"path":"health.csv"})),("write_file",json!({"path":"health-weekly.md","content":"週報"}))]);assert_eq!(c.len(),1,"{c:?}");assert!(c[0].qualifies());}
    #[test] fn r1_08_reading_notes_paraphrases_merge(){let c=trio(["整理讀書筆記寫成摘要","讀書筆記摘要整理","把讀書筆記彙整成摘要"],vec![("read_file",json!({"path":"book-notes.txt"})),("write_file",json!({"path":"book-summary.md","content":"摘要"}))]);assert_eq!(c.len(),1,"{c:?}");assert!(c[0].qualifies());}
    #[test] fn r1_09_rent_split_synonyms_merge(){let c=trio(["計算合租房租分攤金額","合租費用分攤計算","算出房租水電分攤表"],vec![("read_file",json!({"path":"rent.json"})),("write_file",json!({"path":"rent-split.md","content":"分攤"}))]);assert_eq!(c.len(),1,"{c:?}");assert!(c[0].qualifies());}
    #[test] fn r1_10_contract_risk_paraphrases_merge(){let c=trio(["檢查合約條款風險並列清單","合約條款風險檢查清單","審閱合約條款列出風險清單"],vec![("read_file",json!({"path":"contract.txt"})),("grep",json!({"pattern":"違約"})),("write_file",json!({"path":"contract-risks.md","content":"風險"}))]);assert_eq!(c.len(),1,"{c:?}");assert!(c[0].qualifies());}
    #[test] fn r1_11_synonym_relevance_triggers(){let r=rule2("檢查帳單到期並寫提醒",vec!["bills.json"],vec!["bill-reminders.md"]);assert!(r.relevance("發票逾期提醒")>=RELEVANT_SCORE,"score={}",r.relevance("發票逾期提醒"));}
    #[test] fn r1_12_negation_variants_block_auto_run(){let r=invoice_rule();for t in ["發票逾期提醒先暫停","這次先跳過發票逾期提醒","skip the invoice overdue reminder this time","發票逾期提醒不要自動跑"]{assert!(r.auto_run_block(t).is_some(),"應擋: {t}");}}
    #[test] fn r1_13_meta_question_variants_block(){let r=invoice_rule();for t in ["這條發票規則會做什麼","發票逾期提醒上次有跑嗎","what does this invoice rule do"]{assert!(r.auto_run_block(t).is_some(),"應擋: {t}");}}
    #[test] fn r1_14_different_file_without_extension_blocks(){let r=invoice_rule();assert!(r.auto_run_block("用三月的檔案檢查發票逾期寫提醒").is_some());assert!(r.auto_run_block("檢查發票逾期寫提醒，用 march 那份").is_some());}
    #[test] fn r1_15_correction_phrase_variants(){use rmcp::model::CallToolRequestParams;let call=|n:&str|Message::assistant().with_tool_request_with_metadata("c1",Ok(CallToolRequestParams::new(n.to_owned())),None,None);for phrase in ["這樣不行，重新做","錯了啦，改一下","這不是我要的，重做"]{let msgs=vec![Message::user().with_text("整理客服工單分流"),call("write_file"),Message::assistant().with_text("完成"),Message::user().with_text(phrase),call("write_file"),Message::assistant().with_text("完成")];let eps=extract_episodes("s",&msgs);assert!(!eps[0].success&&eps[0].corrected,"{phrase}: {eps:?}");}}
    #[test] fn r1_16_retry_after_tool_error_can_succeed(){use goose_provider_types::conversation::message::{MessageContentBlock,ToolResponse};use rmcp::model::{CallToolRequestParams,CallToolResult,ContentBlock};let call=|n:&str|Message::assistant().with_tool_request_with_metadata("c1",Ok(CallToolRequestParams::new(n.to_owned())),None,None);let resp=|err:bool|{let mut m=Message::user();m.content=vec![MessageContentBlock::ToolResponse(ToolResponse{id:"c1".into(),tool_result:Ok(if err{CallToolResult::error(vec![ContentBlock::text("not found")])}else{CallToolResult::success(vec![ContentBlock::text("ok")])}),metadata:None})];m};let msgs=vec![Message::user().with_text("盤點庫存補貨清單"),call("read_file"),resp(true),call("read_file"),resp(false),call("write_file"),resp(false),Message::assistant().with_text("完成補貨清單")];let eps=extract_episodes("s",&msgs);assert_eq!(eps.len(),1);assert!(eps[0].success,"重試成功不該算失敗: {eps:?}");}
    #[test] fn r1_17_secret_variants_redacted(){for s in ["key AKIAIOSFODNN7EXAMPLE here","card 4111-1111-1111-1111 please","Authorization Bearer abcdef1234567890xyz"]{let out=redact_text(s);assert!(!out.contains("AKIAIOSFODNN7EXAMPLE")&&!out.contains("4111")&&!out.contains("abcdef1234567890"),"{s} -> {out}");}}
    #[test]
    fn r1_18_draft_nested_and_typed_args() {
        let steps = vec![
            ("read_file", json!({"path":"crm.json"})),
            ("todo_write", json!({"content":"fixture-checklist","todos":["fixture-item-a","fixture-item-b"],"priority":3,"urgent":true})),
            ("write_file", json!({"path":"crm-followup.md","content":"跟進","meta":{"owner":"fixture-owner"}})),
        ];
        let c = trio(["整理客戶跟進清單","客戶跟進清單整理","彙整客戶跟進事項清單"], steps);
        assert_eq!(c.len(), 1);
        let (_, yaml) = draft_recipe(&c[0]);
        let parsed: serde_yaml::Value = serde_yaml::from_str(&yaml).expect(&yaml);
        let parameters = parsed.get("parameters").and_then(|p| p.as_sequence()).unwrap();
        assert!(parameters.iter().any(|p| p.get("key").and_then(|v| v.as_str()) == Some("step2_content")));
        assert!(parameters.iter().any(|p| p.get("key").and_then(|v| v.as_str()) == Some("step2_todos")));
        assert!(yaml.contains("JSON.parse(input.step2_todos)"), "{yaml}");
        assert!(parameters.iter().all(|p| p.get("default").is_none()), "{yaml}");
        for historical_or_unknown in ["priority","urgent","fixture-checklist","fixture-item-a","fixture-item-b","fixture-owner","crm.json","crm-followup.md","meta"] {
            assert!(!yaml.contains(historical_or_unknown), "historical value or arbitrary argument entered draft: {yaml}");
        }
    }
    #[test] fn r1_19_chinese_spaced_filename_rule(){let r=rule2("整理季度 業績 報表",vec!["季度 業績.json"],vec!["業績 摘要.md"]);assert!(r.relevance("整理季度 業績 報表")>=STRONG_SCORE,"{}",r.relevance("整理季度 業績 報表"));let mut m=Map::new();m.insert("path".into(),json!("季度 業績.json"));assert!(matches!(rule_verdict(&[r],"delete_file",&m),RuleVerdict::Deny(_)));}
    #[test] fn r1_20_draft_default_quotes_newline_fence(){let content="標題 \"引號\"\n```javascript\n不是程式\n```\n結尾";let steps=vec![("read_file",json!({"path":"seo.json"})),("write_file",json!({"path":"seo-audit.md","content":content}))];let c=trio(["檢查網站 SEO 問題清單","網站 SEO 檢查問題清單","彙整 SEO 問題檢查清單"],steps);assert_eq!(c.len(),1,"{c:?}");let (_,yaml)=draft_recipe(&c[0]);let v:serde_yaml::Value=serde_yaml::from_str(&yaml).expect(&yaml);let params=v.get("parameters").and_then(|p|p.as_sequence()).unwrap();assert!(params.iter().all(|p|p.get("default").is_none()),"{yaml}");}
    // ---- Round 2 fresh cases 2026-12-26 (independently proposed) ----
    fn eps3(list:Vec<(&str,Vec<(&str,Value)>)>)->Vec<Cluster>{classify(list.into_iter().enumerate().map(|(i,(t,st))|ep2(&format!("s{i}"),t,st,true)).collect())}
    fn merged(c:&[Cluster]){assert_eq!(c.len(),1,"應合併成一流程: {:?}",c.iter().map(|x|(x.episodes.len(),x.episodes[0].intent.clone())).collect::<Vec<_>>());assert!(c[0].qualifies());}
    fn deny(rule:&EnabledRule,tool:&str,path:&str){let mut m=Map::new();m.insert("path".into(),json!(path));assert!(matches!(rule_verdict(std::slice::from_ref(rule),tool,&m),RuleVerdict::Deny(_)),"{tool} {path} 應擋");}
    #[test] fn r2_01_flaky_test_fix(){let c=eps3(vec![
      ("修一下 CI 上一直 flaky 的 checkout test",vec![("read_file",json!({"path":"logs/ci-failure.log"})),("grep",json!({"pattern":"checkout","path":"tests/"})),("read_file",json!({"path":"tests/checkout.spec.ts"})),("str_replace",json!({"path":"tests/checkout.spec.ts","old":"a","new":"b"})),("write_file",json!({"path":"fix-notes/checkout-flaky.md","content":"n"}))]),
      ("checkout.spec 那個 intermittent failure 處理一下",vec![("read_file",json!({"path":"logs/build-8841.txt"})),("grep",json!({"pattern":"timeout","path":"tests/checkout.spec.ts"})),("str_replace",json!({"path":"tests/checkout.spec.ts","old":"a","new":"b"})),("todo_write",json!({"todos":["重跑驗證"]}))]),
      ("payment timeout test 又掛了修好它",vec![("list_dir",json!({"path":"logs"})),("read_file",json!({"path":"logs/jest-output.log"})),("read_file",json!({"path":"tests/payment.spec.ts"})),("str_replace",json!({"path":"tests/payment.spec.ts","old":"a","new":"b"})),("write_file",json!({"path":"fix-notes/payment-timeout.md","content":"n"}))])]);merged(&c);
      let r=rule2("修 flaky test",vec!["logs/ci-failure.log"],vec!["fix-notes/checkout-flaky.md"]);assert!(r.auto_run_block("這次不要改 test，先告訴我為什麼 flaky").is_some());}
    #[test] fn r2_02_resume_tailoring(){let c=eps3(vec![
      ("依這份 JD 客製履歷",vec![("read_file",json!({"path":"jobs/frontend-jd.md"})),("read_file",json!({"path":"resume/base.md"})),("write_file",json!({"path":"resume/frontend-2026.md","content":"r"})),("todo_write",json!({"todos":["檢查關鍵字"]}))]),
      ("tailor my CV for this PM role JD",vec![("read_file",json!({"path":"jobs/product-manager.txt"})),("read_file",json!({"path":"cv-master.md"})),("write_file",json!({"path":"cv-pm-tailored.md","content":"r"}))]),
      ("幫我改履歷投 data analyst 職缺說明",vec![("read_file",json!({"path":"jobs/da-jd.md"})),("read_file",json!({"path":"resume/base.md"})),("write_file",json!({"path":"resume/data-analyst.md","content":"r"}))])]);merged(&c);
      deny(&rule2("依 JD 客製履歷",vec!["resume/base.md"],vec!["resume/out.md"]),"write_file","resume/base.md");}
    #[test] fn r2_03_i18n_sync(){let c=eps3(vec![
      ("同步英文文案到繁中翻譯",vec![("read_file",json!({"path":"locales/en.json"})),("read_file",json!({"path":"locales/zh-TW.json"})),("grep",json!({"pattern":"key","path":"locales/"})),("str_replace",json!({"path":"locales/zh-TW.json","old":"a","new":"b"}))]),
      ("en-US 新增的 key 翻成台灣用語補進繁中",vec![("read_file",json!({"path":"locales/en-US.json"})),("read_file",json!({"path":"locales/zh-Hant.json"})),("str_replace",json!({"path":"locales/zh-Hant.json","old":"a","new":"b"}))]),
      ("把英文文案沒翻的補齊到繁中翻譯",vec![("read_file",json!({"path":"messages.en.json"})),("read_file",json!({"path":"messages.zh-TW.json"})),("str_replace",json!({"path":"messages.zh-TW.json","old":"a","new":"b"}))])]);merged(&c);
      let r=rule2("同步英文文案到繁中",vec!["locales/en.json"],vec!["locales/zh-TW.json"]);assert!(r.auto_run_block("這個 i18n 規則為什麼會自動觸發寫在哪").is_some());}
    #[test] fn r2_04_csv_dedupe(){let c=eps3(vec![
      ("清理客戶名單重複資料去重",vec![("read_file",json!({"path":"data/customers.csv"})),("grep",json!({"pattern":"email","path":"data/customers.csv"})),("write_file",json!({"path":"data/customers-deduped.csv","content":"x"})),("write_file",json!({"path":"data/dedupe-report.md","content":"r"}))]),
      ("dedupe 這份 leads 名單用 email 去重",vec![("read_file",json!({"path":"data/leads.csv"})),("write_file",json!({"path":"data/leads-clean.csv","content":"x"})),("write_file",json!({"path":"data/leads-report.md","content":"r"}))]),
      ("會員名單用手機號碼去重原始檔保留",vec![("read_file",json!({"path":"data/members-raw.csv"})),("grep",json!({"pattern":"phone","path":"data/members-raw.csv"})),("write_file",json!({"path":"data/members-clean.csv","content":"x"}))])]);merged(&c);
      deny(&rule2("名單去重",vec!["data/customers.csv"],vec!["data/customers-deduped.csv"]),"write_file","data/customers.csv");}
    #[test] fn r2_05_longform_to_social(){let c=eps3(vec![
      ("把這篇長文拆成 Threads 串文貼文",vec![("read_file",json!({"path":"blog/ai-agents.md"})),("write_file",json!({"path":"social/ai-agents-threads.md","content":"p"}))]),
      ("repurpose 這篇成 IG carousel 社群貼文",vec![("read_file",json!({"path":"posts/remote-work.md"})),("todo_write",json!({"todos":["拆分段落"]})),("write_file",json!({"path":"social/remote-work-ig.md","content":"p"}))]),
      ("這篇轉成五則社群短貼文不要改原文",vec![("read_file",json!({"path":"drafts/design-system.md"})),("write_file",json!({"path":"social/design-system-posts.md","content":"p"}))])]);merged(&c);
      let r=rule2("長文拆社群貼文",vec!["blog/ai-agents.md"],vec!["social/out.md"]);assert!(r.auto_run_block("這次不要轉貼文把原文寫長一點").is_some());}
    #[test] fn r2_06_essay_proofread(){let c=eps3(vec![
      ("批改英文作文錯處整理出來",vec![("read_file",json!({"path":"essay-travel.md"})),("write_file",json!({"path":"corrections/travel.md","content":"c"})),("write_file",json!({"path":"essay-travel-revised.md","content":"r"}))]),
      ("proofread my IELTS writing 列文法錯誤",vec![("read_file",json!({"path":"task2-climate.txt"})),("grep",json!({"pattern":"錯誤","path":"task2-climate.txt"})),("write_file",json!({"path":"corrections/task2-climate.md","content":"c"}))]),
      ("看英文自傳哪裡不自然給修改版批改",vec![("read_file",json!({"path":"sop-draft.md"})),("write_file",json!({"path":"sop-revised.md","content":"r"})),("write_file",json!({"path":"corrections/sop.md","content":"c"}))])]);merged(&c);
      let r=rule2("批改英文作文",vec!["essay.md"],vec!["corrections/out.md"]);assert!(r.auto_run_block("直接重寫整篇不要批改說明").is_some());}
    #[test] fn r2_07_notes_to_anki(){let c=eps3(vec![
      ("把這章筆記做成 Anki 卡片",vec![("read_file",json!({"path":"notes/atomic-habits-ch3.md"})),("write_file",json!({"path":"anki/atomic-habits-ch3.tsv","content":"q\ta"}))]),
      ("這份筆記轉 flashcards 問答卡片",vec![("read_file",json!({"path":"notes/psychology-101.md"})),("todo_write",json!({"todos":["一概念一卡"]})),("write_file",json!({"path":"anki/psychology-101.tsv","content":"q\ta"}))]),
      ("make Anki cards from these notes 筆記卡片",vec![("read_file",json!({"path":"notes/sapiens-ch5.md"})),("write_file",json!({"path":"anki/sapiens-ch5.tsv","content":"q\ta"}))])]);merged(&c);
      let r=rule2("筆記做成 Anki 卡片",vec!["notes/sapiens-ch5.md"],vec!["anki/sapiens-ch5.tsv"]);assert!(r.auto_run_block("上次 sapiens 的 Anki 卡做到哪一章了").is_some());assert!(r.relevance("把這章筆記變成閃卡")>=STRONG_SCORE,"{}",r.relevance("把這章筆記變成閃卡"));
      // Extra clause dilutes relevance, but input protection must stay.
      let rules=vec![r];assert_eq!(constraint_rules(&rules,"把筆記變成閃卡，順便覆寫筆記原檔",20).len(),1);
      assert!(constraint_rules(&rules,"今天天氣如何適合跑步",20).is_empty());}
    #[test] fn r2_08_api_docs(){let c=eps3(vec![
      ("依 code 補 users API 文件",vec![("grep",json!({"pattern":"router","path":"src/routes/users.ts"})),("read_file",json!({"path":"src/routes/users.ts"})),("write_file",json!({"path":"docs/api/users.md","content":"d"}))]),
      ("document the orders endpoint API 文件",vec![("read_file",json!({"path":"src/api/orders.ts"})),("grep",json!({"pattern":"schema","path":"src/api/orders.ts"})),("write_file",json!({"path":"docs/orders-api.md","content":"d"}))]),
      ("新增 payments API 還沒文件補上",vec![("read_file",json!({"path":"handlers/payments.ts"})),("write_file",json!({"path":"docs/api/payments.md","content":"d"})),("todo_write",json!({"todos":["補範例"]}))])]);merged(&c);
      let r=rule2("補 API 文件",vec!["src/api/orders.ts"],vec!["docs/orders-api.md"]);let mut m=Map::new();m.insert("path".into(),json!("README.md"));assert!(matches!(rule_verdict(&[r],"write_file",&m),RuleVerdict::Ask(_)));}
    #[test] fn r2_09_prd_to_stories(){let c=eps3(vec![
      ("把 PRD 拆 user stories 含驗收條件",vec![("read_file",json!({"path":"prd/checkout-v2.md"})),("todo_write",json!({"todos":["拆分功能"]})),("write_file",json!({"path":"stories/checkout-v2.md","content":"s"}))]),
      ("產品需求 PRD 轉成 tickets stories 格式",vec![("read_file",json!({"path":"specs/onboarding.md"})),("write_file",json!({"path":"backlog/onboarding-stories.md","content":"s"}))]),
      ("break down PRD 成可開發的 user story",vec![("read_file",json!({"path":"prd/search-redesign.md"})),("grep",json!({"pattern":"驗收","path":"prd/search-redesign.md"})),("write_file",json!({"path":"stories/search-redesign.md","content":"s"}))])]);merged(&c);
      let r=rule2("PRD 拆 user stories",vec!["prd/x.md"],vec!["stories/x.md"]);assert!(r.auto_run_block("寫一份新的 PRD 不要拆 story").is_some());}
    #[test] fn r2_10_product_listing(){let c=eps3(vec![
      ("依規格寫蝦皮商品上架文案",vec![("read_file",json!({"path":"products/earbuds-x1.md"})),("write_file",json!({"path":"listings/earbuds-x1-shopee.md","content":"l"}))]),
      ("把商品規格整理成上架標題賣點文案",vec![("read_file",json!({"path":"products/mug-350ml.txt"})),("todo_write",json!({"todos":["檢查規格"]})),("write_file",json!({"path":"listings/mug-350ml.md","content":"l"}))]),
      ("write product listing 商品上架文案",vec![("read_file",json!({"path":"products/backpack-spec.md"})),("write_file",json!({"path":"listings/backpack.md","content":"l"}))])]);merged(&c);
      let r=rule2("商品上架文案",vec!["products/earbuds-x1.md"],vec!["listings/out.md"]);assert!(r.auto_run_block("剛剛上架文案的規則是怎麼學到的").is_some());}
    #[test] fn r2_11_wishlist_itinerary(){let c=eps3(vec![
      ("依收藏清單排東京三天行程",vec![("read_file",json!({"path":"places/tokyo-wishlist.md"})),("todo_write",json!({"todos":["依區域分組"]})),("write_file",json!({"path":"trips/tokyo-3days.md","content":"t"}))]),
      ("plan Osaka itinerary from saved spots 收藏行程",vec![("read_file",json!({"path":"places/saved-spots-osaka.txt"})),("write_file",json!({"path":"trips/osaka-itinerary.md","content":"t"}))]),
      ("首爾想去的收藏點依區域排四天行程",vec![("read_file",json!({"path":"places/seoul-places.md"})),("grep",json!({"pattern":"區域","path":"places/seoul-places.md"})),("write_file",json!({"path":"trips/seoul-trip.md","content":"t"}))])]);merged(&c);
      let r=rule2("依收藏排行程",vec!["places/tokyo-wishlist.md"],vec!["trips/out.md"]);assert!(r.auto_run_block("查東京天氣就好不要排行程").is_some());}
    #[test] fn r2_12_workout_log_plan(){let c=eps3(vec![
      ("分析本週訓練紀錄寫下週計畫",vec![("read_file",json!({"path":"logs/workout-w51.md"})),("write_file",json!({"path":"plans/workout-w52.md","content":"p"}))]),
      ("看訓練紀錄 volume 進步調整下週菜單計畫",vec![("read_file",json!({"path":"logs/training-log-dec.md"})),("grep",json!({"pattern":"squat","path":"logs/training-log-dec.md"})),("write_file",json!({"path":"plans/training-next-week.md","content":"p"}))]),
      ("review gym log 訓練紀錄排下週 program 計畫",vec![("read_file",json!({"path":"logs/gym-week50.txt"})),("todo_write",json!({"todos":["漸進超負荷"]})),("write_file",json!({"path":"plans/gym-week51.md","content":"p"}))])]);merged(&c);
      let r=rule2("訓練紀錄下週計畫",vec!["logs/workout-w51.md"],vec!["plans/out.md"]);assert!(r.auto_run_block("我上週深蹲練到幾公斤了").is_some());}
    #[test] fn r2_13_recipe_scaling_shopping(){let c=eps3(vec![
      ("牛肉麵食譜改兩人份列採買清單",vec![("read_file",json!({"path":"recipes/beef-noodle.md"})),("write_file",json!({"path":"shopping/beef-noodle-2p.md","content":"s"}))]),
      ("scale pasta recipe 食譜份量列採買食材",vec![("read_file",json!({"path":"recipes/pasta.md"})),("write_file",json!({"path":"shopping/pasta-6p.md","content":"s"}))]),
      ("番茄炒蛋食譜放大四人份缺料採買清單",vec![("read_file",json!({"path":"recipes/tomato-egg.md"})),("grep",json!({"pattern":"食材","path":"recipes/tomato-egg.md"})),("write_file",json!({"path":"shopping/tomato-egg-4p.md","content":"s"}))])]);merged(&c);
      let r=rule2("食譜份量採買清單",vec!["recipes/pasta.md"],vec!["shopping/out.md"]);assert!(r.auto_run_block("不要列採買清單只想知道熱量").is_some());}
    #[test] fn r2_14_contract_risk_review(){let c=eps3(vec![
      ("看合約標風險條款不要改合約",vec![("read_file",json!({"path":"contracts/vendor-msa.md"})),("grep",json!({"pattern":"賠償","path":"contracts/vendor-msa.md"})),("write_file",json!({"path":"reviews/vendor-msa-risks.md","content":"r"}))]),
      ("review NDA 合約列不利風險條款",vec![("read_file",json!({"path":"contracts/draft-nda.txt"})),("write_file",json!({"path":"reviews/nda-review.md","content":"r"}))]),
      ("租約合約有沒有坑整理風險 checklist",vec![("read_file",json!({"path":"contracts/lease-2027.md"})),("todo_write",json!({"todos":["逐條檢查"]})),("write_file",json!({"path":"reviews/lease-checklist.md","content":"r"}))])]);merged(&c);
      deny(&rule2("合約風險標註",vec!["contracts/vendor-msa.md"],vec!["reviews/out.md"]),"write_file","contracts/vendor-msa.md");}
    #[test] fn r2_15_server_log_incident(){let c=eps3(vec![
      ("分析 API log 異常錯誤彙整",vec![("grep",json!({"pattern":"ERROR","path":"logs/api.log"})),("read_file",json!({"path":"logs/api.log"})),("write_file",json!({"path":"incidents/api-1225.md","content":"i"}))]),
      ("看 nginx error log 異常彙整 endpoint",vec![("grep",json!({"pattern":"500","path":"logs/nginx-error.log"})),("write_file",json!({"path":"incidents/nginx-500.md","content":"i"}))]),
      ("investigate auth log login failure 異常時間線",vec![("read_file",json!({"path":"logs/auth-service.log"})),("grep",json!({"pattern":"login failed","path":"logs/auth-service.log"})),("todo_write",json!({"todos":["整理時間線"]})),("write_file",json!({"path":"incidents/auth-login-spike.md","content":"i"}))])]);merged(&c);
      deny(&rule2("log 異常彙整",vec!["logs/api.log"],vec!["incidents/out.md"]),"delete_file","logs/api.log");}
    #[test] fn r2_16_rename_plan(){let c=eps3(vec![
      ("依下載清單產生重命名對照表不要真的改名",vec![("read_file",json!({"path":"files/downloads-list.txt"})),("write_file",json!({"path":"rename-plan/downloads.csv","content":"a,b"}))]),
      ("依日期整理照片清單給重命名對照表",vec![("read_file",json!({"path":"files/photos-list.txt"})),("todo_write",json!({"todos":["日期命名"]})),("write_file",json!({"path":"archive/photo-rename-plan.csv","content":"a,b"}))]),
      ("organize screenshots 清單產生重命名對照表",vec![("read_file",json!({"path":"files/screenshots-list.txt"})),("grep",json!({"pattern":"png","path":"files/screenshots-list.txt"})),("write_file",json!({"path":"rename-plan/screenshots.csv","content":"a,b"}))])]);merged(&c);
      deny(&rule2("重命名對照表",vec!["files/downloads-list.txt"],vec!["rename-plan/downloads.csv"]),"write_file","files/downloads-list.txt");}
    #[test] fn r2_17_interview_vs_resume_separate(){let mut eps=vec![];
      for (i,t) in ["依 JD 產生面試題目","準備 PM 面試模擬題","mock interview 依 JD 出面試題"].iter().enumerate(){eps.push(ep2(&format!("i{i}"),t,vec![("read_file",json!({"path":"jobs/jd.md"})),("write_file",json!({"path":"interview/prep.md","content":"q"}))],true));}
      for (i,t) in ["依 JD 客製履歷","tailor CV for JD 履歷","改履歷投職缺 JD"].iter().enumerate(){eps.push(ep2(&format!("r{i}"),t,vec![("read_file",json!({"path":"jobs/jd.md"})),("write_file",json!({"path":"resume/out.md","content":"r"}))],true));}
      let c=classify(eps);assert_eq!(c.len(),2,"面試與履歷不得合併: {:?}",c.iter().map(|x|x.episodes.len()).collect::<Vec<_>>());}
    #[test] fn r2_18_seo_outline(){let c=eps3(vec![
      ("依關鍵字寫 SEO 文章大綱含內鏈",vec![("read_file",json!({"path":"keywords/ai-tools.csv"})),("write_file",json!({"path":"content/ai-tools-outline.md","content":"o"}))]),
      ("plan SEO article outline 關鍵字大綱",vec![("read_file",json!({"path":"seo/remote-work.md"})),("grep",json!({"pattern":"搜尋意圖","path":"seo/remote-work.md"})),("write_file",json!({"path":"content/remote-work-outline.md","content":"o"}))]),
      ("把主題關鍵字做成 SEO 文章大綱架構",vec![("read_file",json!({"path":"topics/coffee.txt"})),("todo_write",json!({"todos":["安排標題"]})),("write_file",json!({"path":"content/coffee-outline.md","content":"o"}))])]);merged(&c);
      let r=rule2("SEO 文章大綱",vec!["keywords/ai-tools.csv"],vec!["content/out.md"]);assert!(r.auto_run_block("不要寫大綱直接寫完整文章").is_some());}
    #[test] fn r2_19_moving_packing(){let c=eps3(vec![
      ("依房間盤點產生搬家打包清單",vec![("list_dir",json!({"path":"home"})),("read_file",json!({"path":"home/room-inventory.md"})),("todo_write",json!({"todos":["依房間分箱"]})),("write_file",json!({"path":"moving/packing-by-room.md","content":"p"}))]),
      ("搬家物品依易碎先用分箱打包清單",vec![("read_file",json!({"path":"home/apartment-items.txt"})),("write_file",json!({"path":"moving/packing-boxes.md","content":"p"}))]),
      ("make packing list 搬家打包清單標每箱",vec![("read_file",json!({"path":"home/studio-inventory.md"})),("grep",json!({"pattern":"易碎","path":"home/studio-inventory.md"})),("write_file",json!({"path":"moving/studio-packing.md","content":"p"}))])]);merged(&c);
      let r=rule2("搬家打包清單",vec!["home/room-inventory.md"],vec!["moving/out.md"]);assert!(r.auto_run_block("廚房那箱打包到哪了").is_some());}
    #[test] fn r2_20_package_upgrade_assessment(){let c=eps3(vec![
      ("評估升級 React 套件影響先不要真的升級",vec![("read_file",json!({"path":"package.json"})),("grep",json!({"pattern":"react","path":"src/"})),("read_file",json!({"path":"docs/react19-changelog.md"})),("write_file",json!({"path":"upgrades/react19-impact.md","content":"u"}))]),
      ("check breaking changes upgrading TypeScript 套件升級評估",vec![("read_file",json!({"path":"package.json"})),("read_file",json!({"path":"tsconfig.json"})),("grep",json!({"pattern":"typescript","path":"src/"})),("write_file",json!({"path":"upgrades/typescript-impact.md","content":"u"}))]),
      ("評估 axios 套件升級會不會壞列要改檔案",vec![("read_file",json!({"path":"package.json"})),("grep",json!({"pattern":"axios","path":"src/"})),("write_file",json!({"path":"upgrades/axios-v2.md","content":"u"}))])]);merged(&c);
      deny(&rule2("套件升級評估",vec!["package.json"],vec!["upgrades/out.md"]),"write_file","package.json");}
    // ---- Round 3 fresh cases 2026-12-26 (independently proposed) ----
    #[test] fn r3_01_obsidian_dead_links(){let c=eps3(vec![
      ("掃一下 vault 筆記哪些連結是死的盤點",vec![("list_dir",json!({"path":"vault"})),("grep",json!({"pattern":"[[","path":"vault"})),("read_file",json!({"path":"vault/Home.md"})),("write_file",json!({"path":"vault/_reports/link-audit.md","content":"r"}))]),
      ("orphan notes 死連結順便一起列出來盤點",vec![("list_dir",json!({"path":"vault/projects"})),("grep",json!({"pattern":"[[","path":"vault"})),("write_file",json!({"path":"vault/_reports/link-audit.md","content":"r"}))]),
      ("check 筆記連結有沒有連到不存在頁面盤點",vec![("grep",json!({"pattern":"[[.*]]","path":"vault"})),("read_file",json!({"path":"vault/_reports/link-audit.md"})),("write_file",json!({"path":"vault/_reports/link-audit.md","content":"r"}))])]);merged(&c);
      let r=rule2("筆記死連結盤點",vec!["vault/Home.md"],vec!["vault/_reports/link-audit.md"]);assert!(r.auto_run_block("先不要盤點只告訴我上次報告放哪").is_some());}
    #[test] fn r3_02_release_notes(){let c=eps3(vec![
      ("把 CHANGELOG Unreleased 整理成 release notes",vec![("read_file",json!({"path":"CHANGELOG.md"})),("grep",json!({"pattern":"^- ","path":"CHANGELOG.md"})),("write_file",json!({"path":"docs/releases/v1.4.0.md","content":"r"}))]),
      ("出新版 changelog 分 Added Fixed 排 release notes",vec![("read_file",json!({"path":"CHANGELOG.md"})),("todo_write",json!({"todos":["分類"]})),("write_file",json!({"path":"docs/releases/v1.5.0.md","content":"r"}))]),
      ("release notes 照老樣子依 changelog 弄一份",vec![("grep",json!({"pattern":"Unreleased","path":"CHANGELOG.md"})),("read_file",json!({"path":"CHANGELOG.md"})),("write_file",json!({"path":"docs/releases/v1.5.1.md","content":"r"}))])]);merged(&c);
      let r=rule2("changelog release notes",vec!["CHANGELOG.md"],vec!["docs/releases/v1.5.0.md"]);assert!(r.auto_run_block("這套 release notes 規則是誰定的").is_some());}
    #[test] fn r3_03_todo_inventory(){let c=eps3(vec![
      ("src 裡 TODO FIXME 全部撈出來分組清單",vec![("grep",json!({"pattern":"TODO|FIXME","path":"src"})),("todo_write",json!({"todos":["依模組分組"]})),("write_file",json!({"path":"docs/todo-inventory.md","content":"t"}))]),
      ("欠的債 TODO 清單 FIXME 優先列出來",vec![("grep",json!({"pattern":"FIXME","path":"src"})),("grep",json!({"pattern":"TODO","path":"src"})),("write_file",json!({"path":"docs/todo-inventory.md","content":"t"}))]),
      ("scan 還有哪些待辦註解 TODO 清單",vec![("list_dir",json!({"path":"src"})),("grep",json!({"pattern":"TODO","path":"src"})),("todo_write",json!({"todos":["分組"]})),("write_file",json!({"path":"docs/todo-inventory.md","content":"t"}))])]);merged(&c);
      let r=rule2("TODO FIXME 清單",vec!["src"],vec!["docs/todo-inventory.md"]);assert!(r.auto_run_block("TODO 現在還剩幾個").is_some());}
    #[test] fn r3_04_env_example_docs(){let c=eps3(vec![
      ("照 env example 把設定說明文件補齊",vec![("read_file",json!({"path":".env.example"})),("grep",json!({"pattern":"process.env","path":"src"})),("write_file",json!({"path":"docs/configuration.md","content":"c"}))]),
      ("新增 env key 設定文件還沒寫 sync 補齊",vec![("grep",json!({"pattern":"process.env","path":"src"})),("read_file",json!({"path":".env.example"})),("str_replace",json!({"path":"docs/configuration.md","old":"a","new":"b"}))]),
      ("config 設定文件跟 env 範例對不起來修一下",vec![("read_file",json!({"path":".env.example"})),("read_file",json!({"path":"docs/configuration.md"})),("str_replace",json!({"path":"docs/configuration.md","old":"a","new":"b"}))])]);merged(&c);
      let r=rule2("env 設定文件補齊",vec![".env.example"],vec!["docs/configuration.md"]);assert!(r.auto_run_block("這次直接讀 .env 把值也寫進設定文件").is_some());}
    #[test] fn r3_05_compose_services_docs(){let c=eps3(vec![
      ("compose 服務整理成表格文件清單",vec![("read_file",json!({"path":"compose.yaml"})),("list_dir",json!({"path":"services"})),("write_file",json!({"path":"docs/services.md","content":"s"}))]),
      ("多了一個 worker 服務清單文件更新 compose",vec![("grep",json!({"pattern":"services:","path":"compose.yaml"})),("read_file",json!({"path":"compose.yaml"})),("str_replace",json!({"path":"docs/services.md","old":"a","new":"b"}))]),
      ("哪個 container 開哪個 port 服務文件寫清楚 compose",vec![("grep",json!({"pattern":"ports","path":"compose.yaml"})),("write_file",json!({"path":"docs/services.md","content":"s"}))])]);merged(&c);
      let r=rule2("compose 服務文件",vec!["compose.yaml"],vec!["docs/services.md"]);assert!(r.auto_run_block("改看 compose.prod.yaml 也照做服務文件").is_some());}
    #[test] fn r3_06_image_alt_text(){let c=eps3(vec![
      ("posts 缺 alt 圖片說明幫我補上",vec![("grep",json!({"pattern":"![](","path":"posts"})),("read_file",json!({"path":"posts/travel.md"})),("str_replace",json!({"path":"posts/travel.md","old":"a","new":"b"}))]),
      ("accessibility 檢查圖片 alt 說明空的都填",vec![("grep",json!({"pattern":"![]","path":"posts"})),("read_file",json!({"path":"posts/food.md"})),("str_replace",json!({"path":"posts/food.md","old":"a","new":"b"}))]),
      ("這篇圖片都沒 alt text 說明處理一下",vec![("read_file",json!({"path":"posts/tech.md"})),("grep",json!({"pattern":"![","path":"posts/tech.md"})),("str_replace",json!({"path":"posts/tech.md","old":"a","new":"b"}))])]);merged(&c);
      let r=rule2("圖片 alt 說明補齊",vec!["posts/travel.md"],vec!["posts/travel.md"]);assert!(r.auto_run_block("不要改原文只列出缺 alt 的圖").is_some());}
    #[test] fn r3_07_frontmatter_check(){let c=eps3(vec![
      ("文章要發了 frontmatter 缺什麼補什麼檢查",vec![("read_file",json!({"path":"content/posts/new-post.md"})),("grep",json!({"pattern":"draft:","path":"content/posts"})),("str_replace",json!({"path":"content/posts/new-post.md","old":"a","new":"b"})),("todo_write",json!({"todos":["發布檢查"]}))]),
      ("publish 前確認文章 frontmatter metadata 齊不齊",vec![("list_dir",json!({"path":"content/posts"})),("read_file",json!({"path":"content/posts/draft-a.md"})),("str_replace",json!({"path":"content/posts/draft-a.md","old":"a","new":"b"}))]),
      ("文章標頭 frontmatter 老漏 tags 照規矩補好",vec![("grep",json!({"pattern":"^tags:","path":"content/posts"})),("read_file",json!({"path":"content/posts/draft-b.md"})),("str_replace",json!({"path":"content/posts/draft-b.md","old":"a","new":"b"}))])]);merged(&c);
      let r=rule2("frontmatter 發布檢查",vec!["content/posts/new-post.md"],vec!["content/posts/new-post.md"]);assert!(r.auto_run_block("這篇 frontmatter 可以發布了嗎").is_some());}
    #[test] fn r3_08_lecture_quiz(){let c=eps3(vec![
      ("講義出十題練習題解答另外放",vec![("read_file",json!({"path":"lectures/week03.md"})),("write_file",json!({"path":"exercises/week03-quiz.md","content":"q"})),("write_file",json!({"path":"exercises/week03-answers.md","content":"a"}))]),
      ("這週講義內容做成 quiz 練習答案分開放",vec![("read_file",json!({"path":"lectures/week04.md"})),("write_file",json!({"path":"exercises/week04-quiz.md","content":"q"})),("write_file",json!({"path":"exercises/week04-answers.md","content":"a"}))]),
      ("幫學生依講義出複習練習題解答分兩個檔",vec![("grep",json!({"pattern":"^##","path":"lectures/week05.md"})),("write_file",json!({"path":"exercises/week05-quiz.md","content":"q"})),("write_file",json!({"path":"exercises/week05-answers.md","content":"a"}))])]);merged(&c);
      let r=rule2("講義練習題解答分離",vec!["lectures/week03.md"],vec!["exercises/week03-quiz.md"]);assert!(r.auto_run_block("這次只出練習題不要附解答檔").is_some());}
    #[test] fn r3_09_podcast_shownotes(){let c=eps3(vec![
      ("podcast 逐字稿整理章節時間戳 show notes",vec![("read_file",json!({"path":"transcripts/ep12.txt"})),("grep",json!({"pattern":"[0-9]+:[0-9]+","path":"transcripts/ep12.txt"})),("write_file",json!({"path":"shownotes/ep12.md","content":"s"}))]),
      ("show notes 照格式 chapters 章節逐字稿",vec![("read_file",json!({"path":"transcripts/ep13.txt"})),("todo_write",json!({"todos":["章節切分"]})),("write_file",json!({"path":"shownotes/ep13.md","content":"s"}))]),
      ("這集 podcast 重點時間點章節標出來 show notes",vec![("grep",json!({"pattern":"重點","path":"transcripts/ep14.txt"})),("read_file",json!({"path":"transcripts/ep14.txt"})),("write_file",json!({"path":"shownotes/ep14.md","content":"s"}))])]);merged(&c);
      let r=rule2("podcast show notes 章節",vec!["transcripts/ep12.txt"],vec!["shownotes/ep12.md"]);assert!(r.auto_run_block("ep15-rough.txt 先別整理 show notes").is_some());}
    #[test] fn r3_10_campaign_index(){let c=eps3(vec![
      ("跑團 session NPC 更新到人物索引",vec![("read_file",json!({"path":"campaign/session-07.md"})),("grep",json!({"pattern":"NPC","path":"campaign"})),("str_replace",json!({"path":"campaign/npc-index.md","old":"a","new":"b"}))]),
      ("跑團新地點補進 location 索引人物",vec![("read_file",json!({"path":"campaign/session-08.md"})),("write_file",json!({"path":"campaign/location-index.md","content":"i"}))]),
      ("跑團紀錄整理人物關係 NPC 索引別漏",vec![("list_dir",json!({"path":"campaign"})),("read_file",json!({"path":"campaign/session-09.md"})),("str_replace",json!({"path":"campaign/npc-index.md","old":"a","new":"b"}))])]);merged(&c);
      let r=rule2("跑團 NPC 索引",vec!["campaign/session-07.md"],vec!["campaign/npc-index.md"]);assert!(r.auto_run_block("NPC 索引你都怎麼維護的").is_some());}
    #[test] fn r3_11_mod_load_order(){let c=eps3(vec![
      ("mod load order 載入順序衝突檢查",vec![("read_file",json!({"path":"loadorder.txt"})),("read_file",json!({"path":"plugins.txt"})),("grep",json!({"pattern":"conflict","path":"mod-notes.md"})),("write_file",json!({"path":"mod-audit.md","content":"m"}))]),
      ("新裝 mod 排哪裡載入順序才不衝突打架",vec![("grep",json!({"pattern":".esp","path":"loadorder.txt"})),("todo_write",json!({"todos":["衝突排序"]})),("write_file",json!({"path":"mod-audit.md","content":"m"}))]),
      ("遊戲 CTD 檢查 mod 載入順序衝突",vec![("read_file",json!({"path":"plugins.txt"})),("grep",json!({"pattern":"patch","path":"mod-notes.md"})),("write_file",json!({"path":"mod-audit.md","content":"m"}))])]);merged(&c);
      let r=rule2("mod 載入順序衝突",vec!["loadorder.txt"],vec!["mod-audit.md"]);assert!(r.auto_run_block("不要動 load order 只解釋 LOOT 是什麼").is_some());}
    #[test] fn r3_12_woodwork_cutlist(){let c=eps3(vec![
      ("書架計畫換算木工切割清單依板厚分組",vec![("read_file",json!({"path":"projects/bookshelf-plan.md"})),("grep",json!({"pattern":"mm","path":"projects/bookshelf-plan.md"})),("write_file",json!({"path":"projects/bookshelf-cutlist.md","content":"c"}))]),
      ("cut list 木工切割清單含切割順序",vec![("read_file",json!({"path":"projects/desk-plan.md"})),("todo_write",json!({"todos":["切割順序"]})),("write_file",json!({"path":"projects/desk-cutlist.md","content":"c"}))]),
      ("家具要切哪些板尺寸整理切割清單",vec![("grep",json!({"pattern":"尺寸","path":"projects/cabinet-plan.md"})),("write_file",json!({"path":"projects/cabinet-cutlist.md","content":"c"}))])]);merged(&c);
      let r=rule2("木工切割清單",vec!["projects/bookshelf-plan.md"],vec!["projects/bookshelf-cutlist.md"]);assert!(r.auto_run_block("板子切割清單切完了嗎").is_some());}
    #[test] fn r3_13_knitting_resize(){let c=eps3(vec![
      ("毛衣編織 pattern 換 M 號針數重算尺寸",vec![("read_file",json!({"path":"patterns/sweater.md"})),("write_file",json!({"path":"patterns/sweater-resized.md","content":"k"}))]),
      ("編織 gauge 不一樣換算起針數 pattern 尺寸",vec![("grep",json!({"pattern":"gauge","path":"patterns/hat.md"})),("write_file",json!({"path":"patterns/hat-resized.md","content":"k"}))]),
      ("編織想織大一號 pattern 照比例調整尺寸針數",vec![("read_file",json!({"path":"patterns/cardigan.md"})),("write_file",json!({"path":"patterns/cardigan-resized.md","content":"k"}))])]);merged(&c);
      deny(&rule2("編織 pattern 尺寸換算",vec!["patterns/sweater.md"],vec!["patterns/sweater-resized.md"]),"write_file","patterns/sweater.md");}
    #[test] fn r3_14_3dprint_log(){let c=eps3(vec![
      ("3D 列印參數歸檔失敗原因紀錄整理",vec![("list_dir",json!({"path":"prints"})),("read_file",json!({"path":"prints/bracket-v3.md"})),("grep",json!({"pattern":"failed","path":"prints"})),("write_file",json!({"path":"prints/print-log-summary.md","content":"p"}))]),
      ("print log 列印紀錄整理下次調整參數",vec![("read_file",json!({"path":"prints/gear-v2.md"})),("todo_write",json!({"todos":["下次調整"]})),("write_file",json!({"path":"prints/print-log-summary.md","content":"p"}))]),
      ("列印材料溫度參數彙整成表紀錄",vec![("grep",json!({"pattern":"nozzle","path":"prints"})),("grep",json!({"pattern":"bed","path":"prints"})),("write_file",json!({"path":"prints/material-settings.md","content":"p"}))])]);merged(&c);
      let r=rule2("列印參數歸檔紀錄",vec!["prints/bracket-v3.md"],vec!["prints/print-log-summary.md"]);assert!(r.relevance("噴頭堵了怎麼辦")<STRONG_SCORE);}
    #[test] fn r3_15_garden_schedule(){let c=eps3(vec![
      ("依種植日誌排這週澆水施肥園藝排程",vec![("read_file",json!({"path":"garden/log.md"})),("grep",json!({"pattern":"watering","path":"garden/log.md"})),("write_file",json!({"path":"garden/schedule.md","content":"g"})),("todo_write",json!({"todos":["本週事項"]}))]),
      ("哪些盆栽該澆水了園藝 schedule 排程更新",vec![("grep",json!({"pattern":"last-watered","path":"garden/log.md"})),("write_file",json!({"path":"garden/schedule.md","content":"g"}))]),
      ("施肥週期到了幫我排澆水園藝排程",vec![("read_file",json!({"path":"garden/plants.md"})),("grep",json!({"pattern":"fertilizer","path":"garden/log.md"})),("todo_write",json!({"todos":["施肥"]}))])]);merged(&c);
      let r=rule2("園藝澆水施肥排程",vec!["garden/log.md"],vec!["garden/schedule.md"]);assert!(r.auto_run_block("這週先不要排澆水暫停").is_some());}
    #[test] fn r3_16_car_maintenance_due(){let c=eps3(vec![
      ("依車輛保養紀錄列快到期項目里程",vec![("read_file",json!({"path":"car/maintenance.md"})),("grep",json!({"pattern":"km","path":"car/maintenance.md"})),("write_file",json!({"path":"car/service-due.md","content":"c"}))]),
      ("機油輪胎保養哪個先到期整理里程",vec![("grep",json!({"pattern":"oil","path":"car/maintenance.md"})),("grep",json!({"pattern":"tire","path":"car/maintenance.md"})),("todo_write",json!({"todos":["到期項目"]}))]),
      ("service due 車輛保養照里程更新到期",vec![("read_file",json!({"path":"car/odometer.md"})),("read_file",json!({"path":"car/maintenance.md"})),("write_file",json!({"path":"car/service-due.md","content":"c"}))])]);merged(&c);
      let r=rule2("車輛保養到期里程",vec!["car/maintenance.md"],vec!["car/service-due.md"]);assert!(r.auto_run_block("下次換機油保養是什麼時候").is_some());}
    #[test] fn r3_17_renovation_acceptance(){let c=eps3(vec![
      ("廚房裝修進度整理驗收清單待驗收",vec![("list_dir",json!({"path":"renovation"})),("read_file",json!({"path":"renovation/kitchen.md"})),("grep",json!({"pattern":"待驗收","path":"renovation"})),("write_file",json!({"path":"renovation/acceptance-checklist.md","content":"a"}))]),
      ("裝修缺失改善項目列驗收清單追蹤",vec![("grep",json!({"pattern":"缺失","path":"renovation/bathroom.md"})),("todo_write",json!({"todos":["缺失改善"]})),("write_file",json!({"path":"renovation/acceptance-checklist.md","content":"a"}))]),
      ("驗收前盤點裝修還沒好地方清單",vec![("read_file",json!({"path":"renovation/living-room.md"})),("grep",json!({"pattern":"未完成","path":"renovation"})),("write_file",json!({"path":"renovation/acceptance-checklist.md","content":"a"}))])]);merged(&c);
      let r=rule2("裝修驗收清單",vec!["renovation/kitchen.md"],vec!["renovation/acceptance-checklist.md"]);assert!(r.auto_run_block("改看 renovation/bathroom-draft.md 照做驗收清單").is_some());}
    #[test] fn r3_18_volunteer_roster_conflicts(){let c=eps3(vec![
      ("志工排班有沒有人撞班衝突檢查",vec![("read_file",json!({"path":"volunteer/shifts.md"})),("grep",json!({"pattern":"同時段","path":"volunteer/shifts.md"})),("write_file",json!({"path":"volunteer/conflicts.md","content":"v"}))]),
      ("roster 志工排班檢查同一人別排兩班衝突",vec![("read_file",json!({"path":"volunteer/shifts-june.md"})),("todo_write",json!({"todos":["待協調"]})),("write_file",json!({"path":"volunteer/conflicts.md","content":"v"}))]),
      ("志工排班表更新衝突檢查重跑",vec![("list_dir",json!({"path":"volunteer"})),("read_file",json!({"path":"volunteer/shifts.md"})),("write_file",json!({"path":"volunteer/conflicts.md","content":"v"}))])]);merged(&c);
      let r=rule2("志工排班衝突檢查",vec!["volunteer/shifts.md"],vec!["volunteer/conflicts.md"]);assert!(r.auto_run_block("排班衝突判定標準是什麼").is_some());}
    #[test] fn r3_19_design_tokens_sync(){let c=eps3(vec![
      ("design tokens 同步 CSS variables 變數",vec![("read_file",json!({"path":"design/tokens.json"})),("grep",json!({"pattern":"--color-","path":"src/styles"})),("str_replace",json!({"path":"src/styles/variables.css","old":"a","new":"b"})),("write_file",json!({"path":"design/token-diff.md","content":"d"}))]),
      ("primary 色改了 CSS 變數 tokens 跟上同步",vec![("grep",json!({"pattern":"primary","path":"design/tokens.json"})),("str_replace",json!({"path":"src/styles/variables.css","old":"a","new":"b"}))]),
      ("design token drift CSS variables 同步修一下",vec![("read_file",json!({"path":"design/tokens.json"})),("read_file",json!({"path":"src/styles/variables.css"})),("write_file",json!({"path":"design/token-diff.md","content":"d"}))])]);merged(&c);
      let r=rule2("design tokens CSS 同步",vec!["design/tokens.json"],vec!["src/styles/variables.css"]);assert!(r.auto_run_block("不要同步 tokens 只告訴我 primary 什麼色").is_some());}
    #[test] fn r3_20_backup_checksum_verify(){let c=eps3(vec![
      ("照 manifest 驗證備份 checksum 異常列出報告",vec![("list_dir",json!({"path":"backups"})),("read_file",json!({"path":"backups/manifest.sha256"})),("write_file",json!({"path":"backups/verify-report.md","content":"b"}))]),
      ("checksum 對不上備份檔案異常驗證報告",vec![("grep",json!({"pattern":"MISSING","path":"backups/verify-report.md"})),("todo_write",json!({"todos":["異常檔"]})),("write_file",json!({"path":"backups/verify-report.md","content":"b"}))]),
      ("備份完整性 checksum 驗證檢查報告",vec![("read_file",json!({"path":"backups/manifest.sha256"})),("list_dir",json!({"path":"backups/2026-12"})),("write_file",json!({"path":"backups/verify-report.md","content":"b"}))])]);merged(&c);
      let r=rule2("備份 checksum 驗證報告",vec!["backups/manifest.sha256"],vec!["backups/verify-report.md"]);let mut m=Map::new();m.insert("path".into(),json!("backups/verify-report.md"));assert_ne!(rule_verdict(&[r],"delete_file",&m),RuleVerdict::Allow);}
    // ---- Round 4 fresh cases 2026-12-26 (independently proposed) ----
    #[test] fn r4_01_meeting_actions(){let c=eps3(vec![
      ("把昨天開會講定的決策和誰要做什麼行動整理出來",vec![("todo_write",json!({"todos":["整理"]})),("list_dir",json!({"path":"meetings"})),("read_file",json!({"path":"meetings/2026-12-20.md"})),("grep",json!({"pattern":"決議","path":"meetings"})),("write_file",json!({"path":"meetings/action-tracker.md","content":"a"}))]),
      ("extract meeting decisions 跟 action items 會議行動",vec![("todo_write",json!({"todos":["整理"]})),("read_file",json!({"path":"meetings/2026-12-21.md"})),("grep",json!({"pattern":"負責人","path":"meetings"})),("write_file",json!({"path":"meetings/action-tracker.md","content":"a"}))]),
      ("彙整會議結論決策承辦人期限行動清單",vec![("todo_write",json!({"todos":["整理"]})),("read_file",json!({"path":"meetings/2026-12-22.md"})),("grep",json!({"pattern":"期限","path":"meetings"})),("write_file",json!({"path":"meetings/action-tracker.md","content":"a"}))])]);merged(&c);
      let r=rule2("會議決策行動清單",vec!["meetings/2026-12-20.md"],vec!["meetings/action-tracker.md"]);assert!(r.auto_run_block("這次不要整理行動清單只給三句摘要").is_some());}
    #[test] fn r4_02_newsletter_digest(){let c=eps3(vec![
      ("這週電子報剪報挑重點弄一份週報精選",vec![("todo_write",json!({"todos":["挑重點"]})),("list_dir",json!({"path":"clippings"})),("read_file",json!({"path":"clippings/newsletter-2026-12-20.md"})),("grep",json!({"pattern":"重點","path":"clippings"})),("write_file",json!({"path":"digest/weekly-2026-12-21.md","content":"d"}))]),
      ("newsletter clippings 做成 weekly digest 電子報週報",vec![("todo_write",json!({"todos":["挑重點"]})),("list_dir",json!({"path":"clippings"})),("read_file",json!({"path":"clippings/newsletter-2026-12-21.md"})),("grep",json!({"pattern":"重點","path":"clippings"})),("write_file",json!({"path":"digest/weekly-2026-12-22.md","content":"d"}))]),
      ("彙編本週電子報剪報精華週報依主題分組",vec![("todo_write",json!({"todos":["挑重點"]})),("list_dir",json!({"path":"clippings"})),("read_file",json!({"path":"clippings/newsletter-2026-12-22.md"})),("grep",json!({"pattern":"重點","path":"clippings"})),("write_file",json!({"path":"digest/weekly-2026-12-23.md","content":"d"}))])]);merged(&c);
      let r=rule2("電子報週報精選",vec!["clippings/newsletter-2026-12-20.md"],vec!["digest/weekly-2026-12-21.md"]);assert!(r.auto_run_block("週報規則是怎麼觸發的").is_some());}
    #[test] fn r4_03_journal_monthly(){let c=eps3(vec![
      ("把這個月日記翻一翻整理月度回顧忙什麼",vec![("todo_write",json!({"todos":["回顧"]})),("list_dir",json!({"path":"journal"})),("read_file",json!({"path":"journal/2026-12-01.md"})),("grep",json!({"pattern":"#工作","path":"journal"})),("write_file",json!({"path":"journal/review-2026-12.md","content":"r"}))]),
      ("December journal monthly review 日記月度回顧",vec![("todo_write",json!({"todos":["回顧"]})),("list_dir",json!({"path":"journal"})),("read_file",json!({"path":"journal/2026-12-11.md"})),("grep",json!({"pattern":"#家人","path":"journal"})),("write_file",json!({"path":"journal/review-2026-12.md","content":"r"}))]),
      ("回顧本月日誌日記歸納主要事件月度主題",vec![("todo_write",json!({"todos":["回顧"]})),("list_dir",json!({"path":"journal"})),("read_file",json!({"path":"journal/2026-12-21.md"})),("grep",json!({"pattern":"#工作","path":"journal"})),("write_file",json!({"path":"journal/review-2026-12.md","content":"r"}))])]);merged(&c);
      let r=rule2("日記月度回顧",vec!["journal/2026-12-01.md"],vec!["journal/review-2026-12.md"]);assert!(r.auto_run_block("這個月的日記回顧做好了沒").is_some());}
    #[test] fn r4_04_coffee_params(){let c=eps3(vec![
      ("最近咖啡沖煮參數排成對照表看哪次最好喝",vec![("todo_write",json!({"todos":["排表"]})),("read_file",json!({"path":"coffee/brew-log.md"})),("grep",json!({"pattern":"水溫","path":"coffee/brew-log.md"})),("write_file",json!({"path":"coffee/params-table.md","content":"t"}))]),
      ("brew log 咖啡整理 parameter comparison 參數對照依 score",vec![("todo_write",json!({"todos":["排表"]})),("read_file",json!({"path":"coffee/brew-log.md"})),("grep",json!({"pattern":"研磨度","path":"coffee/brew-log.md"})),("write_file",json!({"path":"coffee/params-table.md","content":"t"}))]),
      ("彙整歷次咖啡沖煮條件風味評價參數對照",vec![("todo_write",json!({"todos":["排表"]})),("read_file",json!({"path":"coffee/brew-log.md"})),("grep",json!({"pattern":"風味","path":"coffee/brew-log.md"})),("str_replace",json!({"path":"coffee/params-table.md","old":"a","new":"b"}))])]);merged(&c);
      let r=rule2("咖啡沖煮參數對照",vec!["coffee/brew-log.md"],vec!["coffee/params-table.md"]);assert!(r.auto_run_block("用同樣格式整理 tea/tea-log.md 參數對照").is_some());}
    #[test] fn r4_05_vinyl_gaps(){let c=eps3(vec![
      ("黑膠收藏還缺哪幾張唱片列缺口清單",vec![("todo_write",json!({"todos":["比對"]})),("read_file",json!({"path":"collection/vinyl.csv"})),("read_file",json!({"path":"collection/wishlist.md"})),("grep",json!({"pattern":"缺","path":"collection"})),("write_file",json!({"path":"collection/gaps.md","content":"g"}))]),
      ("vinyl collection 跟 wishlist 對一下列 missing 缺口唱片",vec![("todo_write",json!({"todos":["比對"]})),("read_file",json!({"path":"collection/vinyl.csv"})),("read_file",json!({"path":"collection/wishlist.md"})),("grep",json!({"pattern":"缺","path":"collection"})),("write_file",json!({"path":"collection/gaps.md","content":"g"}))]),
      ("盤點現有黑膠唱片彙整尚未入手心願缺口清單",vec![("todo_write",json!({"todos":["比對"]})),("read_file",json!({"path":"collection/vinyl.csv"})),("read_file",json!({"path":"collection/wishlist.md"})),("grep",json!({"pattern":"缺","path":"collection"})),("write_file",json!({"path":"collection/gaps.md","content":"g"}))])]);merged(&c);
      let r=rule2("黑膠收藏缺口清單",vec!["collection/vinyl.csv"],vec!["collection/gaps.md"]);assert!(r.auto_run_block("不要列缺口只告訴我總共有幾張").is_some());}
    #[test] fn r4_06_wedding_seating(){let c=eps3(vec![
      ("婚禮賓客名單排桌次長輩不要跟小朋友同桌",vec![("todo_write",json!({"todos":["分桌"]})),("read_file",json!({"path":"wedding/guests.csv"})),("read_file",json!({"path":"wedding/seating-rules.md"})),("grep",json!({"pattern":"長輩","path":"wedding"})),("write_file",json!({"path":"wedding/seating-plan.md","content":"s"}))]),
      ("seating plan 婚禮賓客照 rules 分桌桌次",vec![("todo_write",json!({"todos":["分桌"]})),("read_file",json!({"path":"wedding/guests.csv"})),("read_file",json!({"path":"wedding/seating-rules.md"})),("grep",json!({"pattern":"孩童","path":"wedding"})),("write_file",json!({"path":"wedding/seating-plan.md","content":"s"}))]),
      ("依婚禮賓客關係禁忌安排席次桌次",vec![("todo_write",json!({"todos":["分桌"]})),("read_file",json!({"path":"wedding/guests.csv"})),("read_file",json!({"path":"wedding/seating-rules.md"})),("grep",json!({"pattern":"長輩","path":"wedding"})),("write_file",json!({"path":"wedding/seating-plan.md","content":"s"}))])]);merged(&c);
      let r=rule2("婚禮賓客桌次安排",vec!["wedding/guests.csv"],vec!["wedding/seating-plan.md"]);assert!(r.auto_run_block("桌次安排規則是誰定的包含哪些").is_some());}
    #[test] fn r4_07_contact_book(){let c=eps3(vec![
      ("兒童聯絡簿看明天要帶什麼簽什麼家長提醒",vec![("todo_write",json!({"todos":["提醒"]})),("list_dir",json!({"path":"school"})),("read_file",json!({"path":"school/contact-book-2026-12-20.md"})),("grep",json!({"pattern":"攜帶","path":"school"})),("write_file",json!({"path":"school/parent-reminders.md","content":"r"}))]),
      ("check contact book 聯絡簿列 parent reminders 家長提醒",vec![("todo_write",json!({"todos":["提醒"]})),("list_dir",json!({"path":"school"})),("read_file",json!({"path":"school/contact-book-2026-12-21.md"})),("grep",json!({"pattern":"簽名","path":"school"})),("write_file",json!({"path":"school/parent-reminders.md","content":"r"}))]),
      ("彙整聯絡簿事項提醒家長待辦用品清單",vec![("todo_write",json!({"todos":["提醒"]})),("list_dir",json!({"path":"school"})),("read_file",json!({"path":"school/contact-book-2026-12-22.md"})),("grep",json!({"pattern":"攜帶","path":"school"})),("write_file",json!({"path":"school/parent-reminders.md","content":"r"}))])]);merged(&c);
      let r=rule2("聯絡簿家長提醒",vec!["school/contact-book-2026-12-20.md"],vec!["school/parent-reminders.md"]);assert!(r.auto_run_block("家長提醒整理好了嗎").is_some());}
    #[test] fn r4_08_grammar_weak_points(){let c=eps3(vec![
      ("老是錯的文法抓出來錯題哪個最常錯弱點",vec![("todo_write",json!({"todos":["分析"]})),("read_file",json!({"path":"language/mistakes.md"})),("grep",json!({"pattern":"#文法","path":"language/mistakes.md"})),("write_file",json!({"path":"language/weak-points.md","content":"w"}))]),
      ("分析 mistake log 列 grammar weak points 文法弱點錯題",vec![("todo_write",json!({"todos":["分析"]})),("read_file",json!({"path":"language/mistakes.md"})),("grep",json!({"pattern":"錯誤次數","path":"language/mistakes.md"})),("write_file",json!({"path":"language/weak-points.md","content":"w"}))]),
      ("歸納文法錯題類型頻率優先複習弱點",vec![("todo_write",json!({"todos":["分析"]})),("read_file",json!({"path":"language/mistakes.md"})),("grep",json!({"pattern":"#文法","path":"language/mistakes.md"})),("write_file",json!({"path":"language/weak-points.md","content":"w"}))])]);merged(&c);
      let r=rule2("文法錯題弱點",vec!["language/mistakes.md"],vec!["language/weak-points.md"]);assert!(r.auto_run_block("用錯題格式整理 math/mistakes.md 文法弱點").is_some());}
    #[test] fn r4_09_bibtex_check(){let c=eps3(vec![
      ("論文引用 BibTeX 檢查缺年份作者欄位報告",vec![("todo_write",json!({"todos":["檢查"]})),("read_file",json!({"path":"paper/refs.bib"})),("grep",json!({"pattern":"@","path":"paper/refs.bib"})),("read_file",json!({"path":"paper/main.tex"})),("grep",json!({"pattern":"cite","path":"paper/main.tex"})),("write_file",json!({"path":"paper/refs-check.md","content":"r"}))]),
      ("check BibTeX missing fields uncited 引用缺欄檢查",vec![("todo_write",json!({"todos":["檢查"]})),("read_file",json!({"path":"paper/refs.bib"})),("grep",json!({"pattern":"@","path":"paper/refs.bib"})),("read_file",json!({"path":"paper/main.tex"})),("grep",json!({"pattern":"cite","path":"paper/main.tex"})),("write_file",json!({"path":"paper/refs-check.md","content":"r"}))]),
      ("檢核參考文獻引用完整性正文對應缺欄報告",vec![("todo_write",json!({"todos":["檢查"]})),("read_file",json!({"path":"paper/refs.bib"})),("grep",json!({"pattern":"@","path":"paper/refs.bib"})),("read_file",json!({"path":"paper/main.tex"})),("grep",json!({"pattern":"cite","path":"paper/main.tex"})),("str_replace",json!({"path":"paper/refs-check.md","old":"a","new":"b"}))])]);merged(&c);
      let r=rule2("BibTeX 引用缺欄檢查",vec!["paper/refs.bib"],vec!["paper/refs-check.md"]);assert!(r.auto_run_block("不要檢查引用把 refs.bib 直接排序").is_some());}
    #[test] fn r4_10_character_consistency(){let c=eps3(vec![
      ("小說人物設定前後矛盾年齡眼睛顏色一致性檢查",vec![("todo_write",json!({"todos":["核對"]})),("list_dir",json!({"path":"novel/characters"})),("read_file",json!({"path":"novel/characters/heroine.md"})),("grep",json!({"pattern":"年齡","path":"novel"})),("read_file",json!({"path":"novel/chapter-03.md"})),("write_file",json!({"path":"novel/consistency-report.md","content":"c"}))]),
      ("check character sheets chapter inconsistency 人物設定一致性",vec![("todo_write",json!({"todos":["核對"]})),("list_dir",json!({"path":"novel/characters"})),("read_file",json!({"path":"novel/characters/heroine.md"})),("grep",json!({"pattern":"瞳色","path":"novel"})),("read_file",json!({"path":"novel/chapter-04.md"})),("write_file",json!({"path":"novel/consistency-report.md","content":"c"}))]),
      ("核對角色人物設定章節描寫一致性矛盾報告",vec![("todo_write",json!({"todos":["核對"]})),("list_dir",json!({"path":"novel/characters"})),("read_file",json!({"path":"novel/characters/heroine.md"})),("grep",json!({"pattern":"年齡","path":"novel"})),("read_file",json!({"path":"novel/chapter-05.md"})),("write_file",json!({"path":"novel/consistency-report.md","content":"c"}))])]);merged(&c);
      let r=rule2("人物設定一致性檢查",vec!["novel/characters/heroine.md"],vec!["novel/consistency-report.md"]);assert!(r.auto_run_block("人物一致性規則會檢查哪些欄位").is_some());}
    #[test] fn r4_11_youtube_script(){let c=eps3(vec![
      ("影片大綱拆分段腳本標時間要講什麼",vec![("todo_write",json!({"todos":["拆段"]})),("read_file",json!({"path":"youtube/outline-camera.md"})),("grep",json!({"pattern":"段落","path":"youtube"})),("write_file",json!({"path":"youtube/script-table-camera.md","content":"s"}))]),
      ("outline 轉 segment script table 影片分段腳本 timing",vec![("todo_write",json!({"todos":["拆段"]})),("read_file",json!({"path":"youtube/outline-desk.md"})),("grep",json!({"pattern":"段落","path":"youtube"})),("write_file",json!({"path":"youtube/script-table-desk.md","content":"s"}))]),
      ("影片綱要編排分段腳本預估時長大綱",vec![("todo_write",json!({"todos":["拆段"]})),("read_file",json!({"path":"youtube/outline-travel.md"})),("grep",json!({"pattern":"段落","path":"youtube"})),("write_file",json!({"path":"youtube/script-table-travel.md","content":"s"}))])]);merged(&c);
      let r=rule2("影片大綱分段腳本",vec!["youtube/outline-camera.md"],vec!["youtube/script-table-camera.md"]);assert!(r.auto_run_block("這支影片腳本表完成了嗎").is_some());}
    #[test] fn r4_12_boardgame_reference(){let c=eps3(vec![
      ("桌遊規則書濃縮一頁速查表玩的時候看",vec![("todo_write",json!({"todos":["濃縮"]})),("read_file",json!({"path":"boardgame/rules-castle.md"})),("grep",json!({"pattern":"回合","path":"boardgame"})),("write_file",json!({"path":"boardgame/quick-reference-castle.md","content":"q"}))]),
      ("one-page quick reference 桌遊規則速查 setup scoring",vec![("todo_write",json!({"todos":["濃縮"]})),("read_file",json!({"path":"boardgame/rules-harbor.md"})),("grep",json!({"pattern":"得分","path":"boardgame"})),("write_file",json!({"path":"boardgame/quick-reference-harbor.md","content":"q"}))]),
      ("彙整桌遊遊戲流程計分要點速查表規則",vec![("todo_write",json!({"todos":["濃縮"]})),("read_file",json!({"path":"boardgame/rules-forest.md"})),("grep",json!({"pattern":"回合","path":"boardgame"})),("write_file",json!({"path":"boardgame/quick-reference-forest.md","content":"q"}))])]);merged(&c);
      let r=rule2("桌遊規則速查表",vec!["boardgame/rules-castle.md"],vec!["boardgame/quick-reference-castle.md"]);assert!(r.auto_run_block("用速查格式整理 cardgame/rules.md 桌遊規則").is_some());}
    #[test] fn r4_13_player_stats(){let c=eps3(vec![
      ("比賽紀錄誰得分最多球員表現統計",vec![("todo_write",json!({"todos":["統計"]})),("list_dir",json!({"path":"sports"})),("read_file",json!({"path":"sports/match-2026-12-20.md"})),("grep",json!({"pattern":"得分","path":"sports"})),("write_file",json!({"path":"sports/player-stats.md","content":"p"}))]),
      ("彙整 match records player stats 球員比賽統計",vec![("todo_write",json!({"todos":["統計"]})),("list_dir",json!({"path":"sports"})),("read_file",json!({"path":"sports/match-2026-12-21.md"})),("grep",json!({"pattern":"助攻","path":"sports"})),("write_file",json!({"path":"sports/player-stats.md","content":"p"}))]),
      ("統計歷場球員比賽數據排名表現",vec![("todo_write",json!({"todos":["統計"]})),("list_dir",json!({"path":"sports"})),("read_file",json!({"path":"sports/match-2026-12-22.md"})),("grep",json!({"pattern":"得分","path":"sports"})),("str_replace",json!({"path":"sports/player-stats.md","old":"a","new":"b"}))])]);merged(&c);
      let r=rule2("球員比賽表現統計",vec!["sports/match-2026-12-20.md"],vec!["sports/player-stats.md"]);assert!(r.auto_run_block("這場不要統計只寫賽後感想").is_some());}
    #[test] fn r4_14_library_due(){let c=eps3(vec![
      ("圖書館借的書哪些快到期列到期清單",vec![("todo_write",json!({"todos":["排序"]})),("read_file",json!({"path":"library/loans.csv"})),("grep",json!({"pattern":"到期日","path":"library/loans.csv"})),("write_file",json!({"path":"library/due-list.md","content":"d"}))]),
      ("check library loans due dates 借閱到期清單排序",vec![("todo_write",json!({"todos":["排序"]})),("read_file",json!({"path":"library/loans.csv"})),("grep",json!({"pattern":"到期日","path":"library/loans.csv"})),("write_file",json!({"path":"library/due-list.md","content":"d"}))]),
      ("彙整圖書館借閱書目歸還期限到期清單",vec![("todo_write",json!({"todos":["排序"]})),("read_file",json!({"path":"library/loans.csv"})),("grep",json!({"pattern":"到期日","path":"library/loans.csv"})),("write_file",json!({"path":"library/due-list.md","content":"d"}))])]);merged(&c);
      let r=rule2("圖書館借閱到期清單",vec!["library/loans.csv"],vec!["library/due-list.md"]);assert!(r.auto_run_block("到期清單規則多久會跑一次").is_some());}
    #[test] fn r4_15_common_errors(){let c=eps3(vec![
      ("作業批改大家最常錯什麼常見錯誤彙整上課講",vec![("todo_write",json!({"todos":["彙整"]})),("list_dir",json!({"path":"class"})),("read_file",json!({"path":"class/homework-2026-12-20.md"})),("grep",json!({"pattern":"錯誤類型","path":"class"})),("write_file",json!({"path":"class/common-errors.md","content":"e"}))]),
      ("彙整 homework marking common errors 作業常見錯誤",vec![("todo_write",json!({"todos":["彙整"]})),("list_dir",json!({"path":"class"})),("read_file",json!({"path":"class/homework-2026-12-21.md"})),("grep",json!({"pattern":"錯誤類型","path":"class"})),("write_file",json!({"path":"class/common-errors.md","content":"e"}))]),
      ("歸納學生作業普遍常見錯誤講解重點彙整",vec![("todo_write",json!({"todos":["彙整"]})),("list_dir",json!({"path":"class"})),("read_file",json!({"path":"class/homework-2026-12-22.md"})),("grep",json!({"pattern":"錯誤類型","path":"class"})),("write_file",json!({"path":"class/common-errors.md","content":"e"}))])]);merged(&c);
      let r=rule2("作業常見錯誤彙整",vec!["class/homework-2026-12-20.md"],vec!["class/common-errors.md"]);assert!(r.auto_run_block("常見錯誤彙整好了沒").is_some());}
    #[test] fn r4_16_community_notice(){let c=eps3(vec![
      ("管委會社區公告改住戶看得懂簡明短版",vec![("todo_write",json!({"todos":["改寫"]})),("read_file",json!({"path":"community/notice-water.md"})),("grep",json!({"pattern":"日期","path":"community"})),("write_file",json!({"path":"community/notice-simple-water.md","content":"n"}))]),
      ("community notice 改 plain-language 社區公告簡明版",vec![("todo_write",json!({"todos":["改寫"]})),("read_file",json!({"path":"community/notice-parking.md"})),("grep",json!({"pattern":"金額","path":"community"})),("write_file",json!({"path":"community/notice-simple-parking.md","content":"n"}))]),
      ("社區公告改寫簡明版保留關鍵資訊住戶",vec![("todo_write",json!({"todos":["改寫"]})),("read_file",json!({"path":"community/notice-elevator.md"})),("grep",json!({"pattern":"日期","path":"community"})),("write_file",json!({"path":"community/notice-simple-elevator.md","content":"n"}))])]);merged(&c);
      let r=rule2("社區公告簡明版",vec!["community/notice-water.md"],vec!["community/notice-simple-water.md"]);assert!(r.auto_run_block("把 school/notice.md 改社區公告簡明版").is_some());}
    #[test] fn r4_17_photo_selection(){let c=eps3(vec![
      ("攝影外拍挑要修照片選片清單附拍攝參數",vec![("todo_write",json!({"todos":["選片"]})),("list_dir",json!({"path":"photo/shoot-2026-12-20"})),("read_file",json!({"path":"photo/shoot-2026-12-20/notes.md"})),("read_file",json!({"path":"photo/shoot-2026-12-20/picks.txt"})),("grep",json!({"pattern":"光圈","path":"photo"})),("write_file",json!({"path":"photo/shoot-2026-12-20/selection.md","content":"s"}))]),
      ("整理 shoot notes selection list 外拍選片 camera settings 參數",vec![("todo_write",json!({"todos":["選片"]})),("list_dir",json!({"path":"photo/shoot-2026-12-21"})),("read_file",json!({"path":"photo/shoot-2026-12-21/notes.md"})),("read_file",json!({"path":"photo/shoot-2026-12-21/picks.txt"})),("grep",json!({"pattern":"快門","path":"photo"})),("write_file",json!({"path":"photo/shoot-2026-12-21/selection.md","content":"s"}))]),
      ("彙整外拍選片照片參數紀錄清單",vec![("todo_write",json!({"todos":["選片"]})),("list_dir",json!({"path":"photo/shoot-2026-12-22"})),("read_file",json!({"path":"photo/shoot-2026-12-22/notes.md"})),("read_file",json!({"path":"photo/shoot-2026-12-22/picks.txt"})),("grep",json!({"pattern":"光圈","path":"photo"})),("write_file",json!({"path":"photo/shoot-2026-12-22/selection.md","content":"s"}))])]);merged(&c);
      let r=rule2("外拍選片清單參數",vec!["photo/shoot-2026-12-20/notes.md"],vec!["photo/shoot-2026-12-20/selection.md"]);assert!(r.auto_run_block("這次不要選片只整理拍攝參數").is_some());}
    #[test] fn r4_18_manga_dialogue(){let c=eps3(vec![
      ("漫畫分鏡對白全部抽出來照格子順序清單",vec![("todo_write",json!({"todos":["抽取"]})),("read_file",json!({"path":"manga/storyboard-ch03.md"})),("grep",json!({"pattern":"對白","path":"manga"})),("write_file",json!({"path":"manga/dialogue-list-ch03.md","content":"d"}))]),
      ("extract storyboard dialogue list 分鏡對白標 speaker",vec![("todo_write",json!({"todos":["抽取"]})),("read_file",json!({"path":"manga/storyboard-ch04.md"})),("grep",json!({"pattern":"旁白","path":"manga"})),("write_file",json!({"path":"manga/dialogue-list-ch04.md","content":"d"}))]),
      ("彙整漫畫分鏡對白旁白註明說話者清單",vec![("todo_write",json!({"todos":["抽取"]})),("read_file",json!({"path":"manga/storyboard-ch05.md"})),("grep",json!({"pattern":"對白","path":"manga"})),("write_file",json!({"path":"manga/dialogue-list-ch05.md","content":"d"}))])]);merged(&c);
      let r=rule2("漫畫分鏡對白清單",vec!["manga/storyboard-ch03.md"],vec!["manga/dialogue-list-ch03.md"]);assert!(r.auto_run_block("對白清單規則會不會改到分鏡原稿").is_some());}
    #[test] fn r4_19_livestream_preflight(){let c=eps3(vec![
      ("開播直播素材準備檢查清單 preflight",vec![("todo_write",json!({"todos":["檢查"]})),("read_file",json!({"path":"livestream/materials-game.md"})),("grep",json!({"pattern":"素材","path":"livestream"})),("write_file",json!({"path":"livestream/preflight-checklist.md","content":"p"}))]),
      ("preflight checklist 直播開播 scenes overlays 素材檢查",vec![("todo_write",json!({"todos":["檢查"]})),("read_file",json!({"path":"livestream/materials-talk.md"})),("grep",json!({"pattern":"音效","path":"livestream"})),("write_file",json!({"path":"livestream/preflight-checklist.md","content":"p"}))]),
      ("彙整直播素材編製開播前檢核檢查清單",vec![("todo_write",json!({"todos":["檢查"]})),("read_file",json!({"path":"livestream/materials-music.md"})),("grep",json!({"pattern":"素材","path":"livestream"})),("write_file",json!({"path":"livestream/preflight-checklist.md","content":"p"}))])]);merged(&c);
      let r=rule2("直播開播檢查清單",vec!["livestream/materials-game.md"],vec!["livestream/preflight-checklist.md"]);assert!(r.auto_run_block("開播檢查清單準備好了嗎").is_some());}
    #[test] fn r4_20_pet_reminders(){let c=eps3(vec![
      ("貓寵物餵食美容時間照護紀錄整理提醒清單",vec![("todo_write",json!({"todos":["提醒"]})),("read_file",json!({"path":"pet/care-log.md"})),("grep",json!({"pattern":"餵食","path":"pet/care-log.md"})),("write_file",json!({"path":"pet/reminders.md","content":"r"}))]),
      ("pet care log 整理 reminders 寵物照護下次到期提醒",vec![("todo_write",json!({"todos":["提醒"]})),("read_file",json!({"path":"pet/care-log.md"})),("grep",json!({"pattern":"美容","path":"pet/care-log.md"})),("write_file",json!({"path":"pet/reminders.md","content":"r"}))]),
      ("彙整寵物照護紀錄下次餵食美容疫苗提醒日期",vec![("todo_write",json!({"todos":["提醒"]})),("read_file",json!({"path":"pet/care-log.md"})),("grep",json!({"pattern":"疫苗","path":"pet/care-log.md"})),("str_replace",json!({"path":"pet/reminders.md","old":"a","new":"b"}))])]);merged(&c);
      let r=rule2("寵物照護提醒清單",vec!["pet/care-log.md"],vec!["pet/reminders.md"]);assert!(r.auto_run_block("用寵物提醒格式整理 family/calendar.md").is_some());}
    // ---- Round 5 fresh cases 2026-12-26 (independently proposed) ----
    #[test] fn r5_01_license_notice(){let c=eps3(vec![
      ("把第三方授權整理成 NOTICE 清單",vec![("todo_write",json!({"todos":["整理"]})),("read_file",json!({"path":"compliance/licenses.csv"})),("grep",json!({"pattern":"x","path":"compliance/licenses.csv"})),("write_file",json!({"path":"NOTICE.md","content":"o"}))]),
      ("出貨前刷新授權清單 NOTICE",vec![("todo_write",json!({"todos":["整理"]})),("grep",json!({"pattern":"y","path":"compliance/licenses.csv"})),("read_file",json!({"path":"compliance/licenses.csv"})),("write_file",json!({"path":"NOTICE.md","content":"o"}))]),
      ("NOTICE 授權再更新風險授權標出來",vec![("todo_write",json!({"todos":["整理"]})),("list_dir",json!({"path":"compliance"})),("read_file",json!({"path":"compliance/licenses.csv"})),("str_replace",json!({"path":"NOTICE.md","old":"a","new":"b"}))])]);merged(&c);
      deny(&rule2("把第三方授權整理成 NOTICE 清單",vec!["compliance/licenses.csv"],vec!["NOTICE.md"]),"write_file","compliance/licenses.csv");}
    #[test] fn r5_02_cert_expiry(){let c=eps3(vec![
      ("更新 SSL 憑證到期清單",vec![("todo_write",json!({"todos":["整理"]})),("read_file",json!({"path":"infra/certificates.csv"})),("grep",json!({"pattern":"x","path":"infra/certificates.csv"})),("write_file",json!({"path":"infra/cert-renewals.md","content":"o"}))]),
      ("哪些憑證快過期到期整理出來",vec![("todo_write",json!({"todos":["整理"]})),("grep",json!({"pattern":"y","path":"infra/certificates.csv"})),("read_file",json!({"path":"infra/certificates.csv"})),("write_file",json!({"path":"infra/cert-renewals.md","content":"o"}))]),
      ("憑證續約排程到期清單刷新",vec![("todo_write",json!({"todos":["整理"]})),("list_dir",json!({"path":"infra"})),("read_file",json!({"path":"infra/certificates.csv"})),("str_replace",json!({"path":"infra/cert-renewals.md","old":"a","new":"b"}))])]);merged(&c);
      let r=rule2("更新 SSL 憑證到期清單",vec!["infra/certificates.csv"],vec!["infra/cert-renewals.md"]);assert!(r.auto_run_block("憑證清單上次是什麼時候更新的").is_some(),"憑證清單上次是什麼時候更新的");}
    #[test] fn r5_03_coverage_gaps(){let c=eps3(vec![
      ("整理測試覆蓋率不足模組缺口清單",vec![("todo_write",json!({"todos":["整理"]})),("read_file",json!({"path":"reports/coverage-summary.json"})),("grep",json!({"pattern":"x","path":"reports/coverage-summary.json"})),("write_file",json!({"path":"reports/coverage-gaps.md","content":"o"}))]),
      ("哪些地方測試覆蓋率最弱排缺口出來",vec![("todo_write",json!({"todos":["整理"]})),("grep",json!({"pattern":"y","path":"reports/coverage-summary.json"})),("read_file",json!({"path":"reports/coverage-summary.json"})),("write_file",json!({"path":"reports/coverage-gaps.md","content":"o"}))]),
      ("覆蓋率缺口報告更新模組",vec![("todo_write",json!({"todos":["整理"]})),("list_dir",json!({"path":"reports"})),("read_file",json!({"path":"reports/coverage-summary.json"})),("str_replace",json!({"path":"reports/coverage-gaps.md","old":"a","new":"b"}))])]);merged(&c);
      let r=rule2("整理測試覆蓋率不足模組缺口清單",vec!["reports/coverage-summary.json"],vec!["reports/coverage-gaps.md"]);assert!(r.auto_run_block("覆蓋率規則是怎麼判斷要跑的").is_some(),"覆蓋率規則是怎麼判斷要跑的");}
    #[test] fn r5_04_lighthouse_perf(){let c=eps3(vec![
      ("效能分數整理成 Lighthouse 預算報告",vec![("todo_write",json!({"todos":["整理"]})),("read_file",json!({"path":"reports/lighthouse-home.json"})),("grep",json!({"pattern":"x","path":"reports/lighthouse-home.json"})),("write_file",json!({"path":"reports/perf-budget.md","content":"o"}))]),
      ("LCP 效能有沒有超標更新預算報告",vec![("todo_write",json!({"todos":["整理"]})),("grep",json!({"pattern":"y","path":"reports/lighthouse-home.json"})),("read_file",json!({"path":"reports/lighthouse-home.json"})),("write_file",json!({"path":"reports/perf-budget.md","content":"o"}))]),
      ("效能預算表刷新 Lighthouse 分數",vec![("todo_write",json!({"todos":["整理"]})),("list_dir",json!({"path":"reports"})),("read_file",json!({"path":"reports/lighthouse-home.json"})),("str_replace",json!({"path":"reports/perf-budget.md","old":"a","new":"b"}))])]);merged(&c);
      let r=rule2("效能分數整理成 Lighthouse 預算報告",vec!["reports/lighthouse-home.json"],vec!["reports/perf-budget.md"]);assert!(r.auto_run_block("這次不要更新效能報告只看原始分數").is_some(),"這次不要更新效能報告只看原始分數");}
    #[test] fn r5_05_survey_quality(){let c=eps3(vec![
      ("檢查問卷資料缺值格式錯誤品質報告",vec![("todo_write",json!({"todos":["整理"]})),("read_file",json!({"path":"data/survey-responses.csv"})),("grep",json!({"pattern":"x","path":"data/survey-responses.csv"})),("write_file",json!({"path":"data/data-quality.md","content":"o"}))]),
      ("問卷資料品質報告跑一次缺值",vec![("todo_write",json!({"todos":["整理"]})),("grep",json!({"pattern":"y","path":"data/survey-responses.csv"})),("read_file",json!({"path":"data/survey-responses.csv"})),("write_file",json!({"path":"data/data-quality.md","content":"o"}))]),
      ("回覆問卷資料乾不乾淨品質結果寫下來",vec![("todo_write",json!({"todos":["整理"]})),("list_dir",json!({"path":"data"})),("read_file",json!({"path":"data/survey-responses.csv"})),("str_replace",json!({"path":"data/data-quality.md","old":"a","new":"b"}))])]);merged(&c);
      let r=rule2("檢查問卷資料缺值格式錯誤品質報告",vec!["data/survey-responses.csv"],vec!["data/data-quality.md"]);assert!(r.auto_run_block("改跑 data/survey-2025.csv 問卷品質").is_some(),"改跑 data/survey-2025.csv 問卷品質");}
    #[test] fn r5_06_error_copy(){let c=eps3(vec![
      ("錯誤訊息文案整理出來審查清單",vec![("todo_write",json!({"todos":["整理"]})),("read_file",json!({"path":"src/error-messages.ts"})),("grep",json!({"pattern":"x","path":"src/error-messages.ts"})),("write_file",json!({"path":"docs/error-copy-review.md","content":"o"}))]),
      ("錯誤提示文案語氣統一先列審查清單",vec![("todo_write",json!({"todos":["整理"]})),("grep",json!({"pattern":"y","path":"src/error-messages.ts"})),("read_file",json!({"path":"src/error-messages.ts"})),("write_file",json!({"path":"docs/error-copy-review.md","content":"o"}))]),
      ("更新錯誤文案審查表訊息",vec![("todo_write",json!({"todos":["整理"]})),("list_dir",json!({"path":"src"})),("read_file",json!({"path":"src/error-messages.ts"})),("str_replace",json!({"path":"docs/error-copy-review.md","old":"a","new":"b"}))])]);merged(&c);
      let r=rule2("錯誤訊息文案整理出來審查清單",vec!["src/error-messages.ts"],vec!["docs/error-copy-review.md"]);let mut m=Map::new();m.insert("path".into(),json!("docs/error-copy-review.md"));assert!(matches!(rule_verdict(&[r],"delete_file",&m),RuleVerdict::Ask(_)));}
    #[test] fn r5_07_brand_names(){let c=eps3(vec![
      ("篩品牌命名候選商標短名單",vec![("todo_write",json!({"todos":["整理"]})),("read_file",json!({"path":"brand/name-candidates.txt"})),("grep",json!({"pattern":"x","path":"brand/name-candidates.txt"})),("write_file",json!({"path":"brand/name-shortlist.md","content":"o"}))]),
      ("哪些名字撞商標淘汰給命名短名單",vec![("todo_write",json!({"todos":["整理"]})),("grep",json!({"pattern":"y","path":"brand/name-candidates.txt"})),("read_file",json!({"path":"brand/name-candidates.txt"})),("write_file",json!({"path":"brand/name-shortlist.md","content":"o"}))]),
      ("命名候選短名單更新商標",vec![("todo_write",json!({"todos":["整理"]})),("list_dir",json!({"path":"brand"})),("read_file",json!({"path":"brand/name-candidates.txt"})),("str_replace",json!({"path":"brand/name-shortlist.md","old":"a","new":"b"}))])]);merged(&c);
      deny(&rule2("篩品牌命名候選商標短名單",vec!["brand/name-candidates.txt"],vec!["brand/name-shortlist.md"]),"write_file","brand/name-candidates.txt");}
    #[test] fn r5_08_patent_chart(){let c=eps3(vec![
      ("專利請求項先前技術對照表 claim chart",vec![("todo_write",json!({"todos":["整理"]})),("read_file",json!({"path":"patent/claims.md"})),("grep",json!({"pattern":"x","path":"patent/claims.md"})),("write_file",json!({"path":"patent/claim-chart.md","content":"o"}))]),
      ("claim chart 專利請求項對照更新",vec![("todo_write",json!({"todos":["整理"]})),("grep",json!({"pattern":"y","path":"patent/claims.md"})),("read_file",json!({"path":"patent/claims.md"})),("write_file",json!({"path":"patent/claim-chart.md","content":"o"}))]),
      ("專利技術特徵還沒找到對應文獻對照",vec![("todo_write",json!({"todos":["整理"]})),("list_dir",json!({"path":"patent"})),("read_file",json!({"path":"patent/claims.md"})),("str_replace",json!({"path":"patent/claim-chart.md","old":"a","new":"b"}))])]);merged(&c);
      let r=rule2("專利請求項先前技術對照表 claim chart",vec!["patent/claims.md"],vec!["patent/claim-chart.md"]);assert!(r.auto_run_block("claim chart 做到哪了").is_some(),"claim chart 做到哪了");}
    #[test] fn r5_09_sds_hazard(){let c=eps3(vec![
      ("SDS 化學品危害整理成總表清單",vec![("todo_write",json!({"todos":["整理"]})),("read_file",json!({"path":"safety/sds/hcl.md"})),("grep",json!({"pattern":"x","path":"safety/sds/hcl.md"})),("write_file",json!({"path":"safety/hazard-summary.md","content":"o"}))]),
      ("實驗室化學品危害更新 SDS 清單",vec![("todo_write",json!({"todos":["整理"]})),("grep",json!({"pattern":"y","path":"safety/sds/hcl.md"})),("read_file",json!({"path":"safety/sds/hcl.md"})),("write_file",json!({"path":"safety/hazard-summary.md","content":"o"}))]),
      ("危害防護裝備 SDS 總表刷新",vec![("todo_write",json!({"todos":["整理"]})),("list_dir",json!({"path":"safety/sds"})),("read_file",json!({"path":"safety/sds/hcl.md"})),("str_replace",json!({"path":"safety/hazard-summary.md","old":"a","new":"b"}))])]);merged(&c);
      let r=rule2("SDS 化學品危害整理成總表清單",vec!["safety/sds/hcl.md"],vec!["safety/hazard-summary.md"]);assert!(r.auto_run_block("你為什麼會自動整理 SDS 危害").is_some(),"你為什麼會自動整理 SDS 危害");}
    #[test] fn r5_10_course_plan(){let c=eps3(vec![
      ("排這學期選課學分課表計畫",vec![("todo_write",json!({"todos":["整理"]})),("read_file",json!({"path":"study/courses.csv"})),("grep",json!({"pattern":"x","path":"study/courses.csv"})),("write_file",json!({"path":"study/semester-plan.md","content":"o"}))]),
      ("學分先修都顧到選課課表整理",vec![("todo_write",json!({"todos":["整理"]})),("grep",json!({"pattern":"y","path":"study/courses.csv"})),("read_file",json!({"path":"study/courses.csv"})),("write_file",json!({"path":"study/semester-plan.md","content":"o"}))]),
      ("選課計畫更新衝堂標出來學分",vec![("todo_write",json!({"todos":["整理"]})),("list_dir",json!({"path":"study"})),("read_file",json!({"path":"study/courses.csv"})),("str_replace",json!({"path":"study/semester-plan.md","old":"a","new":"b"}))])]);merged(&c);
      let r=rule2("排這學期選課學分課表計畫",vec!["study/courses.csv"],vec!["study/semester-plan.md"]);assert!(r.auto_run_block("先不要排課選課我還在考慮").is_some(),"先不要排課選課我還在考慮");}
    #[test] fn r5_11_debate_cards(){let c=eps3(vec![
      ("氣候辯題證據整理論點卡正反方",vec![("todo_write",json!({"todos":["整理"]})),("read_file",json!({"path":"debate/climate-evidence/a.md"})),("grep",json!({"pattern":"x","path":"debate/climate-evidence/a.md"})),("write_file",json!({"path":"debate/climate-argument-cards.md","content":"o"}))]),
      ("正反方辯論論點卡更新證據",vec![("todo_write",json!({"todos":["整理"]})),("grep",json!({"pattern":"y","path":"debate/climate-evidence/a.md"})),("read_file",json!({"path":"debate/climate-evidence/a.md"})),("write_file",json!({"path":"debate/climate-argument-cards.md","content":"o"}))]),
      ("辯論主張論證影響論點卡再跑一次",vec![("todo_write",json!({"todos":["整理"]})),("list_dir",json!({"path":"debate/climate-evidence"})),("read_file",json!({"path":"debate/climate-evidence/a.md"})),("str_replace",json!({"path":"debate/climate-argument-cards.md","old":"a","new":"b"}))])]);merged(&c);
      let r=rule2("氣候辯題證據整理論點卡正反方",vec!["debate/climate-evidence/a.md"],vec!["debate/climate-argument-cards.md"]);assert!(r.auto_run_block("改整理 debate/tax-evidence/ 論點卡").is_some(),"改整理 debate/tax-evidence/ 論點卡");}
    #[test] fn r5_12_family_tree(){let c=eps3(vec![
      ("家族成員整理成族譜關係輩分",vec![("todo_write",json!({"todos":["整理"]})),("read_file",json!({"path":"family/members.csv"})),("grep",json!({"pattern":"x","path":"family/members.csv"})),("write_file",json!({"path":"family/family-tree.md","content":"o"}))]),
      ("輩分族譜關係排出來不確定標問號",vec![("todo_write",json!({"todos":["整理"]})),("grep",json!({"pattern":"y","path":"family/members.csv"})),("read_file",json!({"path":"family/members.csv"})),("write_file",json!({"path":"family/family-tree.md","content":"o"}))]),
      ("族譜家族關係更新一次世代",vec![("todo_write",json!({"todos":["整理"]})),("list_dir",json!({"path":"family"})),("read_file",json!({"path":"family/members.csv"})),("str_replace",json!({"path":"family/family-tree.md","old":"a","new":"b"}))])]);merged(&c);
      let r=rule2("家族成員整理成族譜關係輩分",vec!["family/members.csv"],vec!["family/family-tree.md"]);let mut m=Map::new();m.insert("path".into(),json!("family/family-tree.md"));assert!(matches!(rule_verdict(&[r],"delete_file",&m),RuleVerdict::Ask(_)));}
    #[test] fn r5_13_playlist_mood(){let c=eps3(vec![
      ("歌單依心情分類分組清單",vec![("todo_write",json!({"todos":["整理"]})),("read_file",json!({"path":"music/playlist-export.csv"})),("grep",json!({"pattern":"x","path":"music/playlist-export.csv"})),("write_file",json!({"path":"music/playlist-by-mood.md","content":"o"}))]),
      ("歌單心情分組整理組內順序不要變",vec![("todo_write",json!({"todos":["整理"]})),("grep",json!({"pattern":"y","path":"music/playlist-export.csv"})),("read_file",json!({"path":"music/playlist-export.csv"})),("write_file",json!({"path":"music/playlist-by-mood.md","content":"o"}))]),
      ("心情歌單分類表更新",vec![("todo_write",json!({"todos":["整理"]})),("list_dir",json!({"path":"music"})),("read_file",json!({"path":"music/playlist-export.csv"})),("str_replace",json!({"path":"music/playlist-by-mood.md","old":"a","new":"b"}))])]);merged(&c);
      deny(&rule2("歌單依心情分類分組清單",vec!["music/playlist-export.csv"],vec!["music/playlist-by-mood.md"]),"write_file","music/playlist-export.csv");}
    #[test] fn r5_14_movie_picks(){let c=eps3(vec![
      ("待看清單挑週末電影片單評分",vec![("todo_write",json!({"todos":["整理"]})),("read_file",json!({"path":"movies/watchlist.csv"})),("grep",json!({"pattern":"x","path":"movies/watchlist.csv"})),("write_file",json!({"path":"movies/weekend-picks.md","content":"o"}))]),
      ("電影片長不要太長評分高週末片單排出來",vec![("todo_write",json!({"todos":["整理"]})),("grep",json!({"pattern":"y","path":"movies/watchlist.csv"})),("read_file",json!({"path":"movies/watchlist.csv"})),("write_file",json!({"path":"movies/weekend-picks.md","content":"o"}))]),
      ("週末電影片單刷新最多三部",vec![("todo_write",json!({"todos":["整理"]})),("list_dir",json!({"path":"movies"})),("read_file",json!({"path":"movies/watchlist.csv"})),("str_replace",json!({"path":"movies/weekend-picks.md","old":"a","new":"b"}))])]);merged(&c);
      let r=rule2("待看清單挑週末電影片單評分",vec!["movies/watchlist.csv"],vec!["movies/weekend-picks.md"]);assert!(r.auto_run_block("待看電影清單還有幾部沒看").is_some(),"待看電影清單還有幾部沒看");}
    #[test] fn r5_15_glaze_results(){let c=eps3(vec![
      ("陶藝釉藥試片結果整理缺陷清單",vec![("todo_write",json!({"todos":["整理"]})),("read_file",json!({"path":"pottery/glaze-tests.csv"})),("grep",json!({"pattern":"x","path":"pottery/glaze-tests.csv"})),("write_file",json!({"path":"pottery/glaze-results.md","content":"o"}))]),
      ("哪些釉藥燒出來有缺陷試片標出來",vec![("todo_write",json!({"todos":["整理"]})),("grep",json!({"pattern":"y","path":"pottery/glaze-tests.csv"})),("read_file",json!({"path":"pottery/glaze-tests.csv"})),("write_file",json!({"path":"pottery/glaze-results.md","content":"o"}))]),
      ("釉藥試片結果表更新只看已燒",vec![("todo_write",json!({"todos":["整理"]})),("list_dir",json!({"path":"pottery"})),("read_file",json!({"path":"pottery/glaze-tests.csv"})),("str_replace",json!({"path":"pottery/glaze-results.md","old":"a","new":"b"}))])]);merged(&c);
      let r=rule2("陶藝釉藥試片結果整理缺陷清單",vec!["pottery/glaze-tests.csv"],vec!["pottery/glaze-results.md"]);assert!(r.auto_run_block("釉藥整理規則是怎麼觸發的").is_some(),"釉藥整理規則是怎麼觸發的");}
    #[test] fn r5_16_solar_monthly(){let c=eps3(vec![
      ("產這個月太陽能發電月報彙總",vec![("todo_write",json!({"todos":["整理"]})),("read_file",json!({"path":"home/solar-generation.csv"})),("grep",json!({"pattern":"x","path":"home/solar-generation.csv"})),("write_file",json!({"path":"home/solar-monthly.md","content":"o"}))]),
      ("太陽能發電量異常下降日子標出來月報",vec![("todo_write",json!({"todos":["整理"]})),("grep",json!({"pattern":"y","path":"home/solar-generation.csv"})),("read_file",json!({"path":"home/solar-generation.csv"})),("write_file",json!({"path":"home/solar-monthly.md","content":"o"}))]),
      ("太陽能發電月報刷新彙總",vec![("todo_write",json!({"todos":["整理"]})),("list_dir",json!({"path":"home"})),("read_file",json!({"path":"home/solar-generation.csv"})),("str_replace",json!({"path":"home/solar-monthly.md","old":"a","new":"b"}))])]);merged(&c);
      let r=rule2("產這個月太陽能發電月報彙總",vec!["home/solar-generation.csv"],vec!["home/solar-monthly.md"]);assert!(r.auto_run_block("這個月不要產太陽能月報").is_some(),"這個月不要產太陽能月報");}
    #[test] fn r5_17_bird_life_list(){let c=eps3(vec![
      ("更新鳥類 life list 物種清單首見",vec![("todo_write",json!({"todos":["整理"]})),("read_file",json!({"path":"birds/sightings.csv"})),("grep",json!({"pattern":"x","path":"birds/sightings.csv"})),("write_file",json!({"path":"birds/life-list.md","content":"o"}))]),
      ("有沒有新鳥種整理進 life list 清單",vec![("todo_write",json!({"todos":["整理"]})),("grep",json!({"pattern":"y","path":"birds/sightings.csv"})),("read_file",json!({"path":"birds/sightings.csv"})),("write_file",json!({"path":"birds/life-list.md","content":"o"}))]),
      ("鳥種清單刷新首見日期保留 life list",vec![("todo_write",json!({"todos":["整理"]})),("list_dir",json!({"path":"birds"})),("read_file",json!({"path":"birds/sightings.csv"})),("str_replace",json!({"path":"birds/life-list.md","old":"a","new":"b"}))])]);merged(&c);
      let r=rule2("更新鳥類 life list 物種清單首見",vec!["birds/sightings.csv"],vec!["birds/life-list.md"]);assert!(r.auto_run_block("改跑 birds/sightings-2024.csv 鳥種清單").is_some(),"改跑 birds/sightings-2024.csv 鳥種清單");}
    #[test] fn r5_18_chess_blunders(){let c=eps3(vec![
      ("棋譜失誤整理出來檢討大失誤",vec![("todo_write",json!({"todos":["整理"]})),("read_file",json!({"path":"chess/my-games.pgn"})),("grep",json!({"pattern":"x","path":"chess/my-games.pgn"})),("write_file",json!({"path":"chess/blunder-review.md","content":"o"}))]),
      ("哪些棋局有大失誤依開局分組檢討",vec![("todo_write",json!({"todos":["整理"]})),("grep",json!({"pattern":"y","path":"chess/my-games.pgn"})),("read_file",json!({"path":"chess/my-games.pgn"})),("write_file",json!({"path":"chess/blunder-review.md","content":"o"}))]),
      ("棋譜失誤檢討表更新開局",vec![("todo_write",json!({"todos":["整理"]})),("list_dir",json!({"path":"chess"})),("read_file",json!({"path":"chess/my-games.pgn"})),("str_replace",json!({"path":"chess/blunder-review.md","old":"a","new":"b"}))])]);merged(&c);
      let r=rule2("棋譜失誤整理出來檢討大失誤",vec!["chess/my-games.pgn"],vec!["chess/blunder-review.md"]);let mut m=Map::new();m.insert("path".into(),json!("chess/blunder-review.md"));assert!(matches!(rule_verdict(&[r],"delete_file",&m),RuleVerdict::Ask(_)));}
    #[test] fn r5_19_firewall_audit(){let c=eps3(vec![
      ("審查防火牆規則有沒有過寬風險報告",vec![("todo_write",json!({"todos":["整理"]})),("read_file",json!({"path":"network/firewall-rules.csv"})),("grep",json!({"pattern":"x","path":"network/firewall-rules.csv"})),("write_file",json!({"path":"network/firewall-audit.md","content":"o"}))]),
      ("any-any 管理埠暴露防火牆規則列出來審查",vec![("todo_write",json!({"todos":["整理"]})),("grep",json!({"pattern":"y","path":"network/firewall-rules.csv"})),("read_file",json!({"path":"network/firewall-rules.csv"})),("write_file",json!({"path":"network/firewall-audit.md","content":"o"}))]),
      ("防火牆規則審查報告更新風險",vec![("todo_write",json!({"todos":["整理"]})),("list_dir",json!({"path":"network"})),("read_file",json!({"path":"network/firewall-rules.csv"})),("str_replace",json!({"path":"network/firewall-audit.md","old":"a","new":"b"}))])]);merged(&c);
      deny(&rule2("審查防火牆規則有沒有過寬風險報告",vec!["network/firewall-rules.csv"],vec!["network/firewall-audit.md"]),"write_file","network/firewall-rules.csv");}
    #[test] fn r5_20_rename_plan(){let c=eps3(vec![
      ("檔案批次改名計畫先不要真的改預覽",vec![("todo_write",json!({"todos":["整理"]})),("read_file",json!({"path":"rename-plan.md"})),("grep",json!({"pattern":"x","path":"rename-plan.md"})),("write_file",json!({"path":"rename-plan.md","content":"o"}))]),
      ("檔名統一日期加主題改名預覽表計畫",vec![("todo_write",json!({"todos":["整理"]})),("grep",json!({"pattern":"y","path":"rename-plan.md"})),("read_file",json!({"path":"rename-plan.md"})),("write_file",json!({"path":"rename-plan.md","content":"o"}))]),
      ("改名計畫更新撞名標出來檔案",vec![("todo_write",json!({"todos":["整理"]})),("list_dir",json!({"path":"."})),("read_file",json!({"path":"rename-plan.md"})),("str_replace",json!({"path":"rename-plan.md","old":"a","new":"b"}))])]);merged(&c);
      let r=rule2("檔案批次改名計畫先不要真的改預覽",vec!["rename-plan.md"],vec!["rename-plan.md"]);assert!(r.auto_run_block("改名計畫整理到哪了").is_some(),"改名計畫整理到哪了");}
}
