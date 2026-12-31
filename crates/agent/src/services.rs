//! Vault-backed tool data. Names and values remain inside authenticated ciphertext.
use crate::{BlobStore, Cipher, SessionLog, SessionStore, event};
use std::{collections::BTreeMap, sync::Arc};

const MEMORY: &str = "state/memory/v1";

#[derive(Default, serde::Deserialize, serde::Serialize)]
struct MemoryState {
    entries: BTreeMap<String, String>,
    #[serde(default)]
    metadata: BTreeMap<String, Provenance>,
    #[serde(default)]
    bases: BTreeMap<String, u64>,
    #[serde(default)]
    serial: u64,
    #[serde(default)]
    candidates: Vec<MemoryCandidate>,
    #[serde(default)]
    undo: BTreeMap<String, Option<String>>,
    /// Compiled-knowledge notes, same encrypted blob as preferences.
    #[serde(default)]
    knowledge: BTreeMap<String, crate::knowledge::KnowledgeNote>,
    /// Legacy verified flags came from model input, not user attestation.
    #[serde(default)]
    knowledge_user_attestation: bool,
}
#[derive(Clone, serde::Deserialize, serde::Serialize)]
pub struct MemoryCandidate {
    pub key: String,
    pub content: String,
    pub kind: String,
    pub session: String,
    pub turn: String,
}
#[derive(Default, Clone, serde::Serialize, serde::Deserialize)]
struct Provenance {
    revision: u64,
    source: String,
    kind: String,
    session: String,
    turn: String,
    scope: Option<String>,
}
impl MemoryState {
    fn revision(&self, key: &str) -> u64 {
        self.metadata.get(key).map_or(0, |m| m.revision)
    }
    fn update(&mut self, key: &str, mut meta: Provenance) {
        self.serial += 1;
        meta.revision = self.serial;
        self.metadata.insert(key.into(), meta);
    }
    fn ranked(&self, query: &str) -> Vec<(u32, &String, &String)> {
        let mut ranked: Vec<_> = self
            .entries
            .iter()
            .map(|(k, v)| (search_score(query, k, v), k, v))
            .filter(|(score, _, _)| *score > 0)
            .collect();
        ranked.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(b.1)));
        ranked
    }
}
impl MemoryCandidate {
    pub fn id(&self) -> String {
        format!("{}:{}:{}", self.session, self.turn, self.key)
    }
}

/// Lexical relevance for memory/chat search. This is deliberately not
/// semantic search (no embedding model runs in the browser today); it beats
/// exact substring matching by being case-insensitive, multi-term, and
/// CJK-aware: Han/kana/hangul runs are indexed as character bigrams, so a
/// query like 「無糖咖啡」 still finds 「咖啡喝無糖」.
pub fn search_tokens(text: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut latin = String::new();
    let mut cjk: Vec<char> = Vec::new();
    let flush_latin = |latin: &mut String, tokens: &mut Vec<String>| {
        if latin.chars().count() >= 2 {
            tokens.push(std::mem::take(latin));
        } else {
            latin.clear();
        }
    };
    let flush_cjk = |cjk: &mut Vec<char>, tokens: &mut Vec<String>| {
        if cjk.len() == 1 {
            tokens.push(cjk[0].to_string());
        } else {
            for pair in cjk.windows(2) {
                tokens.push(pair.iter().collect());
            }
        }
        cjk.clear();
    };
    for c in text.chars() {
        let c = c.to_lowercase().next().unwrap_or(c);
        if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
            flush_cjk(&mut cjk, &mut tokens);
            latin.push(c);
        } else if ('\u{4e00}'..='\u{9fff}').contains(&c)
            || ('\u{3040}'..='\u{30ff}').contains(&c)
            || ('\u{ac00}'..='\u{d7af}').contains(&c)
        {
            flush_latin(&mut latin, &mut tokens);
            cjk.push(c);
        } else {
            flush_latin(&mut latin, &mut tokens);
            flush_cjk(&mut cjk, &mut tokens);
        }
    }
    flush_latin(&mut latin, &mut tokens);
    flush_cjk(&mut cjk, &mut tokens);
    tokens.sort();
    tokens.dedup();
    tokens
}

/// Score `key`/`value` against `query`; 0 means no match. Exact-phrase hits
/// dominate, key hits outweigh value hits, repeats count up to a cap.
pub fn search_score(query: &str, key: &str, value: &str) -> u32 {
    let phrase = query.trim().to_lowercase();
    if phrase.is_empty() {
        return 0;
    }
    let key_lower = key.to_lowercase();
    let value_lower = value.to_lowercase();
    let mut score = 0u32;
    if key_lower.contains(&phrase) {
        score += 40;
    }
    if value_lower.contains(&phrase) {
        score += 24;
    }
    for token in search_tokens(query) {
        if token == phrase {
            continue; // already counted as the phrase
        }
        score += 12 * key_lower.matches(&token).count().min(3) as u32;
        score += 4 * value_lower.matches(&token).count().min(3) as u32;
    }
    score
}

// Only automatic selection filters generic labels. Manual search still uses the full key.
fn topic_hit(query: &str, key: &str) -> bool {
    let normalize = |s: &str| s.to_lowercase().replace(['_', '-'], " ");
    let subject = [
        "偏好",
        "喜好",
        "喜歡的",
        "喜歡",
        "喜爱的",
        "喜爱",
        "我的",
        "preferences",
        "preference",
        "favorite",
        "favourite",
    ]
    .iter()
    .fold(normalize(key), |s, label| s.replace(label, " "));
    let lower = normalize(query);
    let words = search_tokens(&lower);
    search_tokens(&subject).iter().any(|term| {
        if term.is_ascii() || term.chars().count() == 1 && subject.trim().chars().count() > 1 {
            words.contains(term)
        } else {
            lower.contains(term)
        }
    })
}

pub(crate) fn skips_memory(text: &str) -> bool {
    let text = text.to_lowercase().replace('’', "'");
    text.split(['，', '。', '！', '？', ',', ';', '\n'])
        .any(|part| {
            [
                "記憶",
                "记忆",
                "偏好",
                "喜好",
                "memory",
                "memories",
                "preference",
            ]
            .iter()
            .any(|word| part.contains(word))
                && [
                    "不要",
                    "不用",
                    "別用",
                    "不使用",
                    "忽略",
                    "暫停",
                    "停用",
                    "無視",
                    "ignore",
                    "without",
                    "don't use",
                    "do not use",
                    "skip my",
                ]
                .iter()
                .any(|word| part.contains(word))
        })
}

pub struct Services {
    pub store: Arc<dyn BlobStore>,
    pub cipher: Arc<dyn Cipher>,
    referenced: std::sync::Mutex<Vec<String>>,
    // Shared with local children for the duration of the parent turn.
    pub(crate) skip_memory: std::sync::atomic::AtomicBool,
    lock: futures::lock::Mutex<()>,
}
impl Services {
    pub fn new(store: Arc<dyn BlobStore>, cipher: Arc<dyn Cipher>) -> Self {
        Self {
            store,
            cipher,
            referenced: Default::default(),
            skip_memory: Default::default(),
            lock: futures::lock::Mutex::new(()),
        }
    }
    async fn memories(&self) -> Result<(MemoryState, Option<String>), String> {
        let sealed = self.store.get(MEMORY).await?;
        let mut state: MemoryState = match sealed.as_ref() {
            Some(s) => {
                let bytes = self.cipher.open(MEMORY, s).await?;
                serde_json::from_slice(&bytes)
                    .or_else(|_| {
                        serde_json::from_slice(&bytes).map(|entries| MemoryState {
                            entries,
                            ..MemoryState::default()
                        })
                    })
                    .map_err(|e| format!("Invalid encrypted memory: {e}"))?
            }
            None => MemoryState::default(),
        };
        // Read-time migration is non-destructive: leave the note and
        // references intact, but do not present legacy claims as reviewed.
        // A subsequent successful save persists this migration.
        if !state.knowledge_user_attestation {
            for note in state.knowledge.values_mut() {
                note.verified = false;
            }
            state.knowledge_user_attestation = true;
        }
        for note in state.knowledge.values_mut() {
            if !note.has_source() { note.verified = false; }
        }
        Ok((state, sealed))
    }
    async fn save(&self, state: &MemoryState, head: Option<String>) -> Result<(), String> {
        let plain = serde_json::to_vec(state).map_err(|e| e.to_string())?;
        if plain.len() > 1024 * 1024 {
            return Err("Memory exceeds 1 MiB".into());
        }
        let sealed = self.cipher.seal(MEMORY, &plain).await?;
        if self.store.get(MEMORY).await? != head {
            return Err("Memory changed in another execution. Reload and retry.".into());
        }
        self.store.put(MEMORY, &sealed).await
    }
    pub async fn queue(&self, candidates: Vec<MemoryCandidate>) -> Result<(), String> {
        if candidates.is_empty() {
            return Ok(());
        }
        let _guard = self.lock.lock().await;
        let (mut state, head) = self.memories().await?;
        let before = state.candidates.len();
        for candidate in candidates {
            if state.entries.get(&candidate.key) == Some(&candidate.content)
                || state
                    .candidates
                    .iter()
                    .any(|c| c.key == candidate.key && c.content == candidate.content)
            {
                continue;
            }
            state
                .bases
                .insert(candidate.id(), state.revision(&candidate.key));
            state.candidates.push(candidate);
        }
        if state.candidates.len() == before {
            return Ok(());
        }
        let excess = state.candidates.len().saturating_sub(100);
        for c in state.candidates.drain(..excess) {
            state.bases.remove(&c.id());
        }
        self.save(&state, head).await
    }
    pub async fn preferences(&self, query: &str, scope: &str) -> Result<String, String> {
        self.referenced.lock().unwrap().clear();
        if query.trim().is_empty() || scope.is_empty() || skips_memory(query) {
            return Ok(String::new());
        }
        let (state, _) = self.memories().await?;
        let mut selected = Vec::new();
        let mut keys = Vec::new();
        // Scope and topic precede ranking. A one-character CJK topic can
        // match even when the manual search bigrams have no overlap.
        let mut eligible: Vec<_> = state
            .entries
            .iter()
            .filter_map(|(key, value)| {
                let meta = state.metadata.get(key)?;
                (meta.scope.as_deref() == Some(scope)
                    && meta.kind == "preference"
                    && topic_hit(query, key))
                .then(|| (search_score(query, key, value), key, value, meta))
            })
            .collect();
        eligible.sort_by_key(|entry| std::cmp::Reverse(entry.0));
        for (_, key, value, meta) in eligible {
            selected.push(serde_json::json!({"key":key,"value":value,"source":meta.source}));
            if serde_json::to_vec(&selected).unwrap().len() > 1024 {
                selected.pop();
                continue;
            }
            keys.push(key.clone());
            if keys.len() == 3 {
                break;
            }
        }
        *self.referenced.lock().unwrap() = keys;
        Ok(if selected.is_empty() {
            String::new()
        } else {
            serde_json::to_string(&selected).unwrap()
        })
    }
    /// Host settings action only, not reachable through model tools.
    /// The user must attest the exact note revision displayed for review.
    pub async fn attest_knowledge(&self, id: &str, revision: u64, verified: bool) -> Result<(), String> {
        let _guard = self.lock.lock().await;
        let (mut state, head) = self.memories().await?;
        let note = state.knowledge.get_mut(id).ok_or("Unknown knowledge note")?;
        if note.revision != revision {
            return Err("Knowledge note changed. Reload settings and review it again.".into());
        }
        if verified && (!note.has_source() || note.demoted()) {
            return Err("Verification requires a current note with a non-empty source.".into());
        }
        note.verified = verified;
        state.serial += 1;
        note.revision = state.serial;
        self.save(&state, head).await
    }

    pub async fn memory(
        &self,
        action: &str,
        key: &str,
        value: Option<&str>,
    ) -> Result<String, String> {
        let _guard = self.lock.lock().await;
        let (mut state, head) = self.memories().await?;
        let candidates = || {
            state.candidates.iter().rev().map(|candidate| serde_json::json!({
            "id":candidate.id(),"key":candidate.key,"content":candidate.content,"kind":candidate.kind,
            "session":candidate.session,"turn":candidate.turn,"stale":state.bases.get(&candidate.id()).copied()!=Some(state.revision(&candidate.key))
        })).collect::<Vec<_>>()
        };
        if action == "overview" {
            return Ok(serde_json::json!({
                "entries":state.entries,"metadata":state.metadata,"referenced":self.referenced.lock().unwrap().clone(),"candidates":candidates(),"undo":state.undo.keys().collect::<Vec<_>>(),
                "knowledge":state.knowledge.values().collect::<Vec<_>>(),
                "knowledge_index":crate::knowledge::index_text(&state.knowledge, 2000)
            }).to_string());
        }
        if action == "retrieve" {
            if key.trim().is_empty() {
                return serde_json::to_string(&state.entries).map_err(|e| e.to_string());
            }
            let results: Vec<_> = state
                .ranked(key)
                .into_iter()
                .take(50)
                .map(|(score, k, v)| serde_json::json!({"key": k, "content": v, "score": score}))
                .collect();
            return serde_json::to_string(&results).map_err(|e| e.to_string());
        }
        if action == "candidates" {
            return serde_json::to_string(&candidates()).map_err(|e| e.to_string());
        }
        if action == "undo-list" {
            return serde_json::to_string(&state.undo.keys().collect::<Vec<_>>())
                .map_err(|e| e.to_string());
        }
        // Compiled-knowledge actions. Read actions return JSON and write
        // nothing; write actions fall through to the shared save below.
        // They never touch preference entries, recipes, or rules.
        if let Some(op) = action.strip_prefix("knowledge-") {
            use crate::knowledge as kn;
            match op {
                "index" => {
                    return Ok(serde_json::json!({
                        "index": kn::index_text(&state.knowledge, 2000),
                        "count": state.knowledge.len(),
                    })
                    .to_string());
                }
                "search" => {
                    let (query, today) = match key.split_once('\u{1f}') {
                        Some((q, t)) => (q, t),
                        None => (key, ""),
                    };
                    let hits = kn::search(&state.knowledge, query, 10, today);
                    return serde_json::to_string(&hits).map_err(|e| e.to_string());
                }
                "get" => {
                    let note = state
                        .knowledge
                        .get(key)
                        .ok_or_else(|| format!("Unknown knowledge note {key}"))?;
                    return serde_json::to_string(note).map_err(|e| e.to_string());
                }
                "duplicates" => {
                    let dups = kn::duplicate_candidates(&state.knowledge, key, value.unwrap_or(""));
                    return Ok(serde_json::json!({"duplicates": dups
                        .iter().map(|(id, sim)| serde_json::json!({"id": id, "similarity": sim}))
                        .collect::<Vec<_>>()})
                    .to_string());
                }
                "correct-plan" => {
                    let plan = kn::correction_plan(&state.knowledge, key, value.unwrap_or(""))?;
                    return Ok(serde_json::json!({"plan": plan}).to_string());
                }
                "put" => {
                    let payload: serde_json::Value = serde_json::from_str(value.unwrap_or(""))
                        .map_err(|_| "Knowledge put requires a JSON note")?;
                    let force = payload["force"].as_bool().unwrap_or(false);
                    let mut note: kn::KnowledgeNote =
                        serde_json::from_value(payload["note"].clone())
                            .map_err(|e| format!("Invalid knowledge note: {e}"))?;
                    // Source strings and claimed verified flags are model-supplied.
                    note.verified = false;
                    note.validate()?;
                    let existing = state.knowledge.get(&note.id).cloned();
                    if existing.is_none() && !force {
                        let dups =
                            kn::duplicate_candidates(&state.knowledge, &note.title, &note.content);
                        if !dups.is_empty() {
                            // Duplicate guard: propose merge, write nothing.
                            return Ok(serde_json::json!({
                                "status": "duplicate",
                                "candidates": dups.iter().map(|(id, sim)| serde_json::json!({"id": id, "similarity": sim})).collect::<Vec<_>>(),
                                "hint": "merge into the existing note (knowledge-merge) or resend with force=true"
                            }).to_string());
                        }
                    }
                    state.serial += 1;
                    note.revision = state.serial;
                    if note.status.is_empty() {
                        note.status = "active".into();
                    }
                    state.knowledge.insert(note.id.clone(), note);
                }
                "correct" => {
                    // Three-state: authoritative updated (old version kept
                    // deprecated), live restatements become links,
                    // historical/source records untouched. A retraction
                    // (status=retracted) keeps the note but demotes it.
                    let payload: serde_json::Value = serde_json::from_str(value.unwrap_or(""))
                        .map_err(|_| "Knowledge correct requires JSON")?;
                    let old = state
                        .knowledge
                        .get(key)
                        .cloned()
                        .ok_or_else(|| format!("Unknown knowledge note {key}"))?;
                    let new_content = payload["content"].as_str().unwrap_or("").to_string();
                    let retract = payload["status"].as_str() == Some("retracted");
                    if new_content.is_empty() && !retract {
                        return Err("Correction needs new content or status=retracted".into());
                    }
                    state.serial += 1;
                    let mut archived = old.clone();
                    let preferred = format!("{}#v{}", old.id, old.revision);
                    archived.id = preferred.clone();
                    // IDs are supplied by the user: an unrelated note can already
                    // own the conventional archive ID. Keep both records.
                    let mut suffix = 1usize;
                    while state.knowledge.contains_key(&archived.id) {
                        archived.id = format!("{preferred}-{suffix}");
                        suffix += 1;
                    }
                    archived.status = if retract {
                        "retracted".into()
                    } else {
                        "deprecated".into()
                    };
                    archived.superseded_by = Some(old.id.clone());
                    state.knowledge.insert(archived.id.clone(), archived);
                    let mut updated = old.clone();
                    let source = payload["source"].as_str().map(str::trim).filter(|s| !s.is_empty());
                    if !new_content.is_empty() && new_content != old.content {
                        updated.content = new_content;
                        updated.sources.clear();
                        updated.verified = false;
                    }
                    if retract {
                        updated.status = "retracted".into();
                    } else if updated.demoted() {
                        updated.status = "active".into();
                        updated.superseded_by = None;
                    }
                    if let Some(src) = source {
                        if !updated.sources.iter().any(|s| s == src) {
                            updated.sources.push(src.into());
                        }
                    }
                    // Any newly saved revision requires a new user review.
                    updated.verified = false;
                    if let Some(eff) = payload["effective_from"].as_str() {
                        updated.effective_from = Some(eff.into());
                    }
                    updated.revision = state.serial;
                    let title = updated.title.clone();
                    state.knowledge.insert(key.into(), updated);
                    // Restatements become links.
                    for other in state.knowledge.values_mut() {
                        if kn::restates(other, &old) {
                            other.content = other.content.replace(
                                &old.content,
                                &format!("See [[{title}]] ({key}) for the current fact."),
                            );
                            if !other.relations.iter().any(|r| r.target == key) {
                                other.relations.push(kn::Relation {
                                    kind: "complements".into(),
                                    target: key.into(),
                                });
                            }
                            other.verified = false;
                            other.revision = state.serial;
                        }
                    }
                }
                "merge" => {
                    // Merge note `key` into target id in value; source is
                    // deprecated with superseded_by, never deleted.
                    let target_id = value.unwrap_or("");
                    if target_id == key {
                        return Err("Cannot merge a knowledge note into itself".into());
                    }
                    let source = state
                        .knowledge
                        .get(key)
                        .cloned()
                        .ok_or_else(|| format!("Unknown knowledge note {key}"))?;
                    let mut target = state
                        .knowledge
                        .get(target_id)
                        .cloned()
                        .ok_or_else(|| format!("Unknown knowledge note {target_id}"))?;
                    for alias in std::iter::once(source.title.clone()).chain(source.aliases.clone())
                    {
                        if alias != target.title && !target.aliases.contains(&alias) {
                            target.aliases.push(alias);
                        }
                    }
                    for src in source.sources.clone() {
                        if !target.sources.contains(&src) {
                            target.sources.push(src);
                        }
                    }
                    for rel in source.relations.clone() {
                        if rel.target != target.id && !target.relations.contains(&rel) {
                            target.relations.push(rel);
                        }
                    }
                    state.serial += 1;
                    target.verified = false;
                    target.revision = state.serial;
                    state.knowledge.insert(target.id.clone(), target);
                    let mut deprecated = source;
                    deprecated.status = "deprecated".into();
                    deprecated.verified = false;
                    deprecated.revision = state.serial;
                    deprecated.superseded_by = Some(target_id.into());
                    state.knowledge.insert(key.into(), deprecated);
                }
                "forget" => {
                    if state.knowledge.remove(key).is_none() {
                        return Err(format!("Unknown knowledge note {key}"));
                    }
                }
                _ => return Err("Unknown knowledge action".into()),
            }
            self.save(&state, head).await?;
            return Ok("knowledge updated".into());
        }
        match action {
            "accept" | "dismiss" => {
                let idx = state
                    .candidates
                    .iter()
                    .position(|c| c.id() == key)
                    .ok_or("Candidate no longer exists")?;
                let candidate = state.candidates.remove(idx);
                let base = state.bases.remove(key);
                if action == "accept" && candidate.kind == "knowledge" {
                    // Retrospective knowledge draft: content is a JSON
                    // note. Accepting compiles it into the knowledge
                    // layer only; preferences stay untouched. Until
                    // accepted it is not a fact and never searched.
                    let mut note: crate::knowledge::KnowledgeNote =
                        serde_json::from_str(&candidate.content)
                            .map_err(|e| format!("Invalid knowledge draft: {e}"))?;
                    // Accepting a draft is approval to store, not attestation.
                    note.verified = false;
                    note.validate()?;
                    state.serial += 1;
                    note.revision = state.serial;
                    if note.sources.is_empty() {
                        note.sources.push(format!(
                            "session {} turn {}",
                            candidate.session, candidate.turn
                        ));
                    }
                    state.knowledge.insert(note.id.clone(), note);
                } else if action == "accept" {
                    if base != Some(state.revision(&candidate.key)) {
                        return Err(
                            "Stale proposal. Review the current value and save manually.".into(),
                        );
                    }
                    state.update(
                        &candidate.key,
                        Provenance {
                            source: "proposal".into(),
                            kind: candidate.kind,
                            session: candidate.session,
                            turn: candidate.turn,
                            ..Default::default()
                        },
                    );
                    let old = state
                        .entries
                        .insert(candidate.key.clone(), candidate.content);
                    state.undo.insert(candidate.key, old);
                }
            }
            "allow-auto" | "deny-auto" => {
                if !state.entries.contains_key(key) {
                    return Err("Unknown preference".into());
                }
                let approval: serde_json::Value =
                    serde_json::from_str(value.unwrap_or("")).map_err(|_| "Invalid approval")?;
                if approval["revision"].as_u64() != Some(state.revision(key)) {
                    return Err("Preference changed. Reload.".into());
                }
                let mut meta = state.metadata.remove(key).unwrap_or_else(|| Provenance {
                    source: "unknown".into(),
                    kind: "preference".into(),
                    ..Default::default()
                });
                if meta.kind != "preference" {
                    return Err("Only preferences can be shared".into());
                }
                meta.scope = if action == "allow-auto" {
                    Some(
                        approval["scope"]
                            .as_str()
                            .filter(|s| !s.is_empty())
                            .ok_or("Missing scope")?
                            .into(),
                    )
                } else {
                    None
                };
                state.update(key, meta);
            }
            "remember" | "approved-write" | "forget" | "undo" => {
                if key.trim().is_empty() || key.len() > 256 {
                    return Err("Memory key must contain 1–256 bytes".into());
                }
                if action == "undo" {
                    match state.undo.remove(key).ok_or("No accepted change to undo")? {
                        Some(previous) => {
                            state.entries.insert(key.into(), previous);
                        }
                        None => {
                            state.entries.remove(key);
                        }
                    }
                } else {
                    if action == "remember" || action == "approved-write" {
                        let value = value.ok_or("Missing memory content")?;
                        if value.len() > 32 * 1024 {
                            return Err("Memory entry exceeds 32 KiB".into());
                        }
                        state.entries.insert(key.into(), value.into());
                    } else {
                        state.entries.remove(key);
                    }
                    state.undo.remove(key);
                }
                if state.entries.contains_key(key) {
                    state.update(
                        key,
                        Provenance {
                            source: action.into(),
                            kind: "preference".into(),
                            ..Default::default()
                        },
                    );
                } else {
                    state.metadata.remove(key);
                    state.candidates.retain(|c| {
                        if c.key == key {
                            state.bases.remove(&c.id());
                            false
                        } else {
                            true
                        }
                    });
                }
            }
            _ => return Err("Unknown memory action".into()),
        }
        self.save(&state, head).await?;
        Ok("memory updated".into())
    }
    /// Relevant compiled knowledge for ordinary conversation: top hits
    /// only, capped, with status/source/staleness attached so the model
    /// cannot present a deprecated or stale fact as current. Unrelated
    /// turns load nothing (zero tokens). Negated/opt-out turns load
    /// nothing either.
    pub async fn knowledge_context(&self, query: &str, today: &str) -> Result<String, String> {
        if query.trim().is_empty() || skips_memory(query) {
            return Ok(String::new());
        }
        let lower = query.to_lowercase();
        if [
            "不要查知識",
            "不用查知識",
            "ignore knowledge",
            "don't use knowledge",
        ]
        .iter()
        .any(|w| lower.contains(w))
        {
            return Ok(String::new());
        }
        let (state, _) = self.memories().await?;
        if state.knowledge.is_empty() {
            return Ok(String::new());
        }
        let hits = crate::knowledge::search(&state.knowledge, query, 3, today);
        let mut lines = Vec::new();
        let mut used = 0usize;
        for hit in hits {
            if hit.demoted_status() {
                continue;
            }
            let line = format!(
                "- {} [{}|{}{}] {}{}{}",
                hit.title,
                hit.status,
                if hit.verified {
                    "verified"
                } else {
                    "unverified"
                },
                if hit.stale {
                    "|STALE: re-verify before use"
                } else {
                    ""
                },
                hit.excerpt.chars().take(200).collect::<String>(),
                if hit.sources.is_empty() {
                    String::new()
                } else {
                    format!(" (sources: {})", hit.sources.join(", "))
                },
                if hit.alerts.is_empty() {
                    String::new()
                } else {
                    format!(" ALERTS: {}", hit.alerts.join("; "))
                }
            );
            if used + line.len() > 1600 {
                break;
            }
            used += line.len();
            lines.push(line);
        }
        Ok(lines.join("\n"))
    }
    pub async fn recall(&self, query: &str) -> Result<String, String> {
        if query.trim().is_empty() {
            return Err("搜尋字串不能為空".into());
        }
        let index = SessionStore::new(self.store.clone(), self.cipher.clone())
            .load()
            .await?;
        let mut out: Vec<(u32, serde_json::Value)> = Vec::new();
        for meta in &index.sessions {
            let log = SessionLog::new(self.store.clone(), self.cipher.clone(), &meta.id);
            let messages = event::replay(&log.load().await?).messages().clone();
            for (message_index, m) in messages
                .iter()
                .filter(|m| m.is_user_visible() && !m.as_concat_text().is_empty())
                .enumerate()
            {
                let text = m.as_concat_text();
                let score = search_score(query, &meta.title, &text);
                if score > 0 {
                    let preview: String = text.chars().take(2000).collect();
                    out.push((score, serde_json::json!({"session_id":meta.id,"title":meta.title,"role":m.role,"text":preview,"message_index":message_index,"score":score})));
                }
            }
        }
        out.sort_by(|a, b| b.0.cmp(&a.0));
        let mut bytes = 0usize;
        let mut results = Vec::new();
        for (_, item) in out {
            bytes += item["text"].as_str().map_or(0, str::len);
            if results.len() >= 50 || bytes > 64 * 1024 {
                break;
            }
            results.push(item);
        }
        serde_json::to_string(&results).map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    struct RealCipher(vault::Vault);
    #[async_trait::async_trait]
    impl Cipher for RealCipher {
        async fn seal(&self, label: &str, plain: &[u8]) -> Result<String, String> {
            serde_json::to_string(&self.0.seal(label, plain).map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())
        }
        async fn open(&self, label: &str, sealed: &str) -> Result<Vec<u8>, String> {
            let blob = serde_json::from_str(sealed).map_err(|e| e.to_string())?;
            self.0
                .open(label, &blob)
                .map(|v| v.to_vec())
                .map_err(|e| e.to_string())
        }
    }
    #[tokio::test]
    async fn real_vault_storage_and_archives_contain_no_plaintext_and_use_distinct_labels() {
        let cipher = Arc::new(RealCipher(vault::Vault::generate().unwrap()));
        let store = Arc::new(crate::MemoryStore::default());
        let service = Services::new(store.clone(), cipher.clone());
        service
            .memory(
                "remember",
                "private-key-marker",
                Some("private-value-marker"),
            )
            .await
            .unwrap();
        let sealed = store.map.lock().unwrap()["state/memory/v1"].clone();
        for marker in ["private-key-marker", "private-value-marker"] {
            assert!(!sealed.contains(marker));
        }
        assert!(cipher.open(crate::archive::LABEL, &sealed).await.is_err());
        let messages = [goose_provider_types::conversation::message::Message::user()
            .with_text("private-archive-marker")];
        let archive = crate::archive::export(cipher.as_ref(), "s", &messages)
            .await
            .unwrap();
        assert!(!archive.contains("private-archive-marker"));
        assert_eq!(
            crate::archive::import(cipher.as_ref(), &archive)
                .await
                .unwrap()[0]
                .as_concat_text(),
            "private-archive-marker"
        );
        assert!(
            crate::archive::import(&RealCipher(vault::Vault::generate().unwrap()), &archive)
                .await
                .is_err()
        );
    }
    #[tokio::test]
    async fn review_deduplicates_and_undoes_accepted_change_in_legacy_vault() {
        let store = Arc::new(crate::MemoryStore::default());
        let cipher = Arc::new(RealCipher(vault::Vault::generate().unwrap()));
        let legacy = cipher.seal(MEMORY, br#"{"language":"en"}"#).await.unwrap();
        store.put(MEMORY, &legacy).await.unwrap();
        let service = Services::new(store.clone(), cipher.clone());
        let overview = service.memory("overview", "", None).await.unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&overview).unwrap(),
            serde_json::json!({"entries":{"language":"en"},"metadata":{},"referenced":[],"undo":[],"candidates":[],"knowledge":[],"knowledge_index":""})
        );
        let candidate = MemoryCandidate {
            key: "language".into(),
            content: "zh-Hant".into(),
            kind: "preference".into(),
            session: "s".into(),
            turn: "t".into(),
        };
        service
            .queue(vec![candidate.clone(), candidate.clone()])
            .await
            .unwrap();
        let service = Services::new(store.clone(), cipher);
        let raw = service.memory("candidates", "", None).await.unwrap();
        let rows: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(rows.as_array().unwrap().len(), 1);
        assert_eq!(rows[0]["session"], "s");
        assert!(
            !store
                .get(MEMORY)
                .await
                .unwrap()
                .unwrap()
                .contains("zh-Hant")
        );
        assert_eq!(
            service.memory("retrieve", "", None).await.unwrap(),
            r#"{"language":"en"}"#
        );
        service
            .memory("accept", &candidate.id(), None)
            .await
            .unwrap();
        service.queue(vec![candidate.clone()]).await.unwrap();
        assert_eq!(service.memory("candidates", "", None).await.unwrap(), "[]");
        assert_eq!(
            service.memory("retrieve", "", None).await.unwrap(),
            r#"{"language":"zh-Hant"}"#
        );
        service.memory("undo", "language", None).await.unwrap();
        assert_eq!(
            service.memory("retrieve", "", None).await.unwrap(),
            r#"{"language":"en"}"#
        );
        service.queue(vec![candidate.clone()]).await.unwrap();
        service
            .memory("dismiss", &candidate.id(), None)
            .await
            .unwrap();
        assert_eq!(service.memory("candidates", "", None).await.unwrap(), "[]");
    }

    #[tokio::test]
    async fn preference_lifecycle() {
        let store = Arc::new(crate::MemoryStore::default());
        let open = || {
            Services::new(
                store.clone(),
                Arc::new(crate::log::test_support::FakeCipher),
            )
        };
        let s = open();
        let proposal = |v: &str| MemoryCandidate {
            key: "coffee".into(),
            content: v.into(),
            kind: "preference".into(),
            session: "s".into(),
            turn: v.into(),
        };
        s.queue(vec![proposal("A")]).await.unwrap();
        s.memory("accept", &proposal("A").id(), None).await.unwrap();
        s.queue(vec![proposal("B")]).await.unwrap();
        s.memory("remember", "coffee", Some("C")).await.unwrap();
        assert!(s.memory("accept", &proposal("B").id(), None).await.is_err());
        assert!(s.preferences("coffee", "p").await.unwrap().is_empty());
        s.memory(
            "allow-auto",
            "coffee",
            Some(r#"{"revision":2,"scope":"p"}"#),
        )
        .await
        .unwrap();
        assert!(
            open()
                .preferences("coffee", "p")
                .await
                .unwrap()
                .contains("C")
        );
        for (query, scope) in [("", "p"), ("coffee", "other"), ("tea", "p")] {
            assert!(s.preferences(query, scope).await.unwrap().is_empty())
        }
        s.memory("deny-auto", "coffee", Some(r#"{"revision":3}"#))
            .await
            .unwrap();
        assert!(open().preferences("coffee", "p").await.unwrap().is_empty());
        s.memory("forget", "coffee", None).await.unwrap();
        assert_eq!(open().memory("candidates", "", None).await.unwrap(), "[]");
        assert!(open().memory("undo", "coffee", None).await.is_err());
        s.memory("remember", "茶偏好", Some("烏龍")).await.unwrap();
        let view: serde_json::Value =
            serde_json::from_str(&s.memory("overview", "", None).await.unwrap()).unwrap();
        let consent =
            serde_json::json!({"revision":view["metadata"]["茶偏好"]["revision"],"scope":"p"});
        s.memory("allow-auto", "茶偏好", Some(&consent.to_string()))
            .await
            .unwrap();
        assert!(
            open()
                .preferences("下午喝茶", "p")
                .await
                .unwrap()
                .contains("烏龍")
        );
        assert!(
            open()
                .preferences("旅遊偏好", "p")
                .await
                .unwrap()
                .is_empty()
        );
    }
    #[test]
    fn automatic_topics_exclude_generic_labels_and_respect_one_turn_opt_out() {
        assert!(!topic_hit("音樂偏好", "咖啡偏好"));
        assert!(topic_hit("下午喝茶", "茶偏好"));
        assert!(topic_hit("COFFEE beans", "Coffee preferences"));
        assert!(topic_hit("Coffee beans", "coffee_preference"));
        assert!(!topic_hit("我的旅行的花費", "喜歡的咖啡"));
        assert!(!topic_hit("my travel preferences", "coffee preferences"));
        assert!(!topic_hit("show me hotels", "tea"));
        assert!(skips_memory("Don’t use my memories for this coffee order"));
        assert!(skips_memory("不要用我的偏好推薦餐廳"));
        assert!(!skips_memory("依咖啡偏好推薦，不要加糖"));
    }

    #[test]
    fn search_is_case_insensitive_multi_term_and_cjk_aware() {
        assert!(search_score("Coffee", "coffee", "無糖") > 0);
        // Reordered CJK query still matches via bigrams.
        assert!(search_score("無糖咖啡", "drink", "咖啡喝無糖") > 0);
        assert!(search_score("台北 天氣", "trip", "去台北玩") > 0);
        assert_eq!(search_score("banana", "coffee", "無糖"), 0);
        // Key/phrase hits outrank incidental value hits.
        assert!(
            search_score("coffee", "coffee", "x") > search_score("coffee", "note", "coffee coffee")
        );
    }
    #[tokio::test]
    async fn retrieve_ranks_results_and_keeps_empty_query_shape() {
        let service = Services::new(
            Arc::new(crate::MemoryStore::default()),
            Arc::new(crate::log::test_support::FakeCipher),
        );
        service
            .memory("remember", "coffee", Some("咖啡喝無糖"))
            .await
            .unwrap();
        service
            .memory("remember", "tea", Some("茶也無糖"))
            .await
            .unwrap();
        service
            .memory("remember", "note", Some("記得買咖啡豆"))
            .await
            .unwrap();
        let ranked: serde_json::Value =
            serde_json::from_str(&service.memory("retrieve", "無糖咖啡", None).await.unwrap())
                .unwrap();
        assert_eq!(ranked[0]["key"], "coffee");
        assert!(ranked.as_array().unwrap().len() >= 2);
        let all: serde_json::Value =
            serde_json::from_str(&service.memory("retrieve", "", None).await.unwrap()).unwrap();
        assert_eq!(all["coffee"], "咖啡喝無糖");
        assert_eq!(
            service
                .memory("retrieve", "不存在的東西xyz", None)
                .await
                .unwrap(),
            "[]"
        );
    }
    #[tokio::test]
    async fn memories_are_authenticated_and_corruption_cannot_be_overwritten() {
        let store = Arc::new(crate::MemoryStore::default());
        let service = Services::new(
            store.clone(),
            Arc::new(crate::log::test_support::FakeCipher),
        );
        service
            .memory("remember", "key", Some("private value"))
            .await
            .unwrap();
        assert!(
            service
                .memory("retrieve", "key", None)
                .await
                .unwrap()
                .contains("private value")
        );
        store
            .map
            .lock()
            .unwrap()
            .insert("state/memory/v1".into(), "corrupt".into());
        assert!(
            service
                .memory("remember", "key", Some("overwrite"))
                .await
                .is_err()
        );
        assert_eq!(store.map.lock().unwrap()["state/memory/v1"], "corrupt");
    }
    #[tokio::test]
    async fn knowledge_merge_and_archive_preserve_existing_ids() {
        let service = Services::new(
            Arc::new(crate::MemoryStore::default()),
            Arc::new(crate::log::test_support::FakeCipher),
        );
        async fn fetch(service: &Services, id: &str) -> serde_json::Value {
            serde_json::from_str(&service.memory("knowledge-get", id, None).await.unwrap()).unwrap()
        }
        for (id, content) in [("rates", "old rate"), ("rates#v1", "user note"), ("rates#v1-1", "second user note")] {
            let payload = serde_json::json!({"force":true,"note":{"id":id,"title":id,"content":content}});
            service.memory("knowledge-put", "", Some(&payload.to_string())).await.unwrap();
        }
        let original = fetch(&service, "rates").await;
        assert_eq!(original["revision"], 1);
        assert!(service.memory("knowledge-merge", "rates", Some("rates")).await.is_err());
        assert_eq!(fetch(&service, "rates").await, original);
        service.memory("knowledge-correct", "rates", Some(r#"{"content":"new rate"}"#)).await.unwrap();
        assert_eq!(fetch(&service, "rates").await["content"], "new rate");
        assert_eq!(fetch(&service, "rates#v1").await["content"], "user note");
        assert_eq!(fetch(&service, "rates#v1-1").await["content"], "second user note");
        let archived = fetch(&service, "rates#v1-2").await;
        assert_eq!(archived["content"], "old rate");
        assert_eq!(archived["status"], "deprecated");
        assert_eq!(archived["superseded_by"], "rates");
    }


    #[tokio::test]
    async fn knowledge_user_attestation_is_host_only_and_revision_bound() {
        let service = Services::new(
            Arc::new(crate::MemoryStore::default()),
            Arc::new(crate::log::test_support::FakeCipher),
        );
        async fn get(service: &Services, id: &str) -> crate::knowledge::KnowledgeNote {
            serde_json::from_str(&service.memory("knowledge-get", id, None).await.unwrap()).unwrap()
        }
        // A claim with sources is still not proof of verification. Legacy flags
        // also lack the marker which distinguishes attestation from model input.
        let mut old_state = MemoryState::default();
        old_state.serial = 1;
        let legacy = crate::knowledge::KnowledgeNote {
            id: "legacy".into(), title: "Legacy sample".into(), content: "A blue swatch".into(),
            sources: vec!["reference".into()], verified: true, status: "active".into(),
            revision: 1, ..Default::default()
        };
        old_state.knowledge.insert(legacy.id.clone(), legacy);
        service.save(&old_state, None).await.unwrap();
        assert!(!get(&service, "legacy").await.verified);
        assert_eq!(get(&service, "legacy").await.sources, vec!["reference"]);
        let mut payload = serde_json::json!({"note":{"id":"color","title":"Color sample","content":"A green swatch","sources":[],"verified":true}});
        service.memory("knowledge-put", "", Some(&payload.to_string())).await.unwrap();
        let unsourced = get(&service, "color").await;
        assert!(!unsourced.verified);
        assert!(service.attest_knowledge("color", unsourced.revision, true).await.is_err());

        payload["note"]["sources"] = serde_json::json!(["sample card"]);
        service.memory("knowledge-put", "", Some(&payload.to_string())).await.unwrap();
        let note = get(&service, "color").await;
        assert!(!note.verified);
        assert!(service.memory("knowledge-verify", "color", Some("true")).await.is_err());
        assert!(service.attest_knowledge("color", unsourced.revision, true).await.is_err());
        service.attest_knowledge("color", note.revision, true).await.unwrap();
        let verified = get(&service, "color").await;
        assert!(verified.verified);
        assert_ne!(verified.revision, note.revision);
        service.memory("knowledge-correct", "color", Some(r#"{"content":"A red swatch","source":"new sample","verified":true}"#)).await.unwrap();
        let corrected = get(&service, "color").await;
        assert!(!corrected.verified);
        assert_eq!(corrected.sources, vec!["new sample"]);
        assert!(service.attest_knowledge("color", verified.revision, true).await.is_err());
        service.attest_knowledge("color", corrected.revision, true).await.unwrap();
        let reviewed = get(&service, "color").await;
        service.attest_knowledge("color", reviewed.revision, false).await.unwrap();
        assert!(!get(&service, "color").await.verified);
    }

    #[tokio::test]
    async fn knowledge_layer_lifecycle_and_isolation() {
        let service = Services::new(
            Arc::new(crate::MemoryStore::default()),
            Arc::new(crate::log::test_support::FakeCipher),
        );
        service
            .memory("remember", "coffee", Some("無糖"))
            .await
            .unwrap();
        let put = |note: serde_json::Value, force: bool| {
            let service = &service;
            async move {
                service
                    .memory(
                        "knowledge-put",
                        "",
                        Some(&serde_json::json!({"note": note, "force": force}).to_string()),
                    )
                    .await
                    .unwrap()
            }
        };
        put(serde_json::json!({"id":"price","title":"Acme API 價格","content":"每百萬 token 2 美元","kind":"fact","sources":["official"],"verified":true,"status":"active"}), false).await;
        // Duplicate guard proposes merge and writes nothing.
        let dup = put(serde_json::json!({"id":"price2","title":"Acme API 價格 Guide","content":"1.5 美元","kind":"fact","status":"active"}), false).await;
        assert!(dup.contains("duplicate"), "{dup}");
        assert!(
            service
                .memory("knowledge-get", "price2", None)
                .await
                .is_err()
        );
        // Restatement + historical record, then three-state correction.
        put(serde_json::json!({"id":"wiki","title":"價格說明","content":"每百萬 token 2 美元 是現價","kind":"concept","status":"active","relations":[{"kind":"complements","target":"price"}]}), true).await;
        put(serde_json::json!({"id":"raw1","title":"原始紀錄","content":"每百萬 token 2 美元","kind":"source","status":"historical"}), true).await;
        let plan = service
            .memory("knowledge-correct-plan", "price", Some("1.5"))
            .await
            .unwrap();
        assert!(plan.contains("restatement"), "{plan}");
        service
            .memory("knowledge-correct", "price", Some(r#"{"content":"每百萬 token 1.5 美元","source":"official-2026-12","verified":true}"#))
            .await
            .unwrap();
        let current = service
            .memory("knowledge-get", "price", None)
            .await
            .unwrap();
        assert!(current.contains("1.5"), "{current}");
        let wiki = service.memory("knowledge-get", "wiki", None).await.unwrap();
        assert!(wiki.contains("See [["), "{wiki}");
        let raw = service.memory("knowledge-get", "raw1", None).await.unwrap();
        assert!(raw.contains("2 美元"), "historical untouched: {raw}");
        put(serde_json::json!({"id":"linked-only","title":"不同價格的說明","content":"Preserve this independent analysis","kind":"concept","relations":[{"kind":"contradicts","target":"price"}]}), true).await;
        service.memory("knowledge-correct", "price", Some(r#"{"content":"每百萬 token 1.2 美元"}"#)).await.unwrap();
        let changed: serde_json::Value = serde_json::from_str(&service.memory("knowledge-get", "price", None).await.unwrap()).unwrap();
        assert_eq!(changed["verified"], false);
        assert_eq!(changed["sources"], serde_json::json!([]));
        assert!(service.memory("knowledge-get", "linked-only", None).await.unwrap().contains("Preserve this independent analysis"));
        // Preference isolation + context relevance/cap.
        assert!(
            service
                .memory("retrieve", "coffee", None)
                .await
                .unwrap()
                .contains("無糖")
        );
        let ctx = service
            .knowledge_context("Acme API 價格多少", "2026-12-27")
            .await
            .unwrap();
        assert!(ctx.contains("1.2") && ctx.len() <= 1700, "{ctx}");
        assert!(
            service
                .knowledge_context("今天天氣如何", "")
                .await
                .unwrap()
                .is_empty()
        );
        assert!(
            service
                .knowledge_context("不要查知識 Acme API 價格", "")
                .await
                .unwrap()
                .is_empty()
        );
        // Retrospective knowledge draft: not a fact until accepted.
        let candidate = MemoryCandidate {
            key: "sop-x".into(),
            content: serde_json::json!({"id":"sop/x","title":"發票檢查流程","content":"讀發票 有逾期寫草稿","kind":"pattern","status":"active"}).to_string(),
            kind: "knowledge".into(),
            session: "s1".into(),
            turn: "t1".into(),
        };
        service.queue(vec![candidate.clone()]).await.unwrap();
        assert!(
            service
                .memory("knowledge-search", "發票檢查流程", None)
                .await
                .unwrap()
                == "[]"
        );
        service
            .memory("accept", &candidate.id(), None)
            .await
            .unwrap();
        assert!(
            service
                .memory("knowledge-search", "發票檢查流程", None)
                .await
                .unwrap()
                .contains("sop/x")
        );
        // Merge deprecates source with superseded_by.
        put(serde_json::json!({"id":"price-alt","title":"Acme 定價","content":"定價頁","kind":"fact","status":"active"}), true).await;
        service
            .memory("knowledge-merge", "price-alt", Some("price"))
            .await
            .unwrap();
        let merged = service
            .memory("knowledge-get", "price-alt", None)
            .await
            .unwrap();
        assert!(
            merged.contains("deprecated") && merged.contains("\"superseded_by\":\"price\""),
            "{merged}"
        );
    }
}
