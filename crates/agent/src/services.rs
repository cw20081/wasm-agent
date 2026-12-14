//! Vault-backed tool data. Names and values remain inside authenticated ciphertext.
use crate::{BlobStore, Cipher, SessionLog, SessionStore, event};
use std::{collections::BTreeMap, sync::Arc};

const MEMORY: &str = "state/memory/v1";

#[derive(Default, serde::Deserialize, serde::Serialize)]
struct MemoryState {
    entries: BTreeMap<String, String>,
    #[serde(default)]
    candidates: Vec<MemoryCandidate>,
    #[serde(default)]
    undo: BTreeMap<String, Option<String>>,
}
#[derive(Clone, serde::Deserialize, serde::Serialize)]
pub struct MemoryCandidate {
    pub key: String,
    pub content: String,
    pub kind: String,
    pub session: String,
    pub turn: String,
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

pub struct Services {
    pub store: Arc<dyn BlobStore>,
    pub cipher: Arc<dyn Cipher>,
    lock: futures::lock::Mutex<()>,
}
impl Services {
    pub fn new(store: Arc<dyn BlobStore>, cipher: Arc<dyn Cipher>) -> Self {
        Self {
            store,
            cipher,
            lock: futures::lock::Mutex::new(()),
        }
    }
    async fn memories(&self) -> Result<(MemoryState, Option<String>), String> {
        let sealed = self.store.get(MEMORY).await?;
        let state = match sealed.as_ref() {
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
            state.candidates.push(candidate);
        }
        if state.candidates.len() == before {
            return Ok(());
        }
        let excess = state.candidates.len().saturating_sub(100);
        state.candidates.drain(..excess);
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
        let candidates = || state.candidates.iter().rev().map(|candidate| serde_json::json!({
            "id":candidate.id(),"key":candidate.key,"content":candidate.content,"kind":candidate.kind,
            "session":candidate.session,"turn":candidate.turn
        })).collect::<Vec<_>>();
        if action == "overview" {
            return Ok(serde_json::json!({
                "entries":state.entries,"candidates":candidates(),"undo":state.undo.keys().collect::<Vec<_>>()
            }).to_string());
        }
        if action == "retrieve" {
            if key.trim().is_empty() {
                return serde_json::to_string(&state.entries).map_err(|e| e.to_string());
            }
            let mut ranked: Vec<(u32, &String, &String)> = state
                .entries
                .iter()
                .map(|(k, v)| (search_score(key, k, v), k, v))
                .filter(|(score, _, _)| *score > 0)
                .collect();
            ranked.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(b.1)));
            let results: Vec<_> = ranked
                .into_iter()
                .take(50)
                .map(|(score, k, v)| {
                    serde_json::json!({"key": k, "content": v, "score": score})
                })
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
        match action {
            "accept" | "dismiss" => {
                let idx = state
                    .candidates
                    .iter()
                    .position(|c| c.id() == key)
                    .ok_or("Candidate no longer exists")?;
                let candidate = state.candidates.remove(idx);
                if action == "accept" {
                    let old = state
                        .entries
                        .insert(candidate.key.clone(), candidate.content);
                    state.undo.insert(candidate.key, old);
                }
            }
            "remember" | "forget" | "undo" => {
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
                    if action == "remember" {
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
            }
            _ => return Err("Unknown memory action".into()),
        }
        self.save(&state, head).await?;
        Ok("memory updated".into())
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
            serde_json::json!({"entries":{"language":"en"},"undo":[],"candidates":[]})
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
        service.memory("remember", "coffee", Some("咖啡喝無糖")).await.unwrap();
        service.memory("remember", "tea", Some("茶也無糖")).await.unwrap();
        service.memory("remember", "note", Some("記得買咖啡豆")).await.unwrap();
        let ranked: serde_json::Value = serde_json::from_str(
            &service.memory("retrieve", "無糖咖啡", None).await.unwrap(),
        )
        .unwrap();
        assert_eq!(ranked[0]["key"], "coffee");
        assert!(ranked.as_array().unwrap().len() >= 2);
        let all: serde_json::Value =
            serde_json::from_str(&service.memory("retrieve", "", None).await.unwrap()).unwrap();
        assert_eq!(all["coffee"], "咖啡喝無糖");
        assert_eq!(
            service.memory("retrieve", "不存在的東西xyz", None).await.unwrap(),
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
}
