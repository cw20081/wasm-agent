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
            let filtered: BTreeMap<_, _> = state
                .entries
                .iter()
                .filter(|(k, v)| key.is_empty() || k.contains(key) || v.contains(key))
                .collect();
            return serde_json::to_string(&filtered).map_err(|e| e.to_string());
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
        let mut out = Vec::new();
        let mut bytes = 0;
        for meta in &index.sessions {
            let log = SessionLog::new(self.store.clone(), self.cipher.clone(), &meta.id);
            let messages = event::replay(&log.load().await?).messages().clone();
            for (message_index, m) in messages
                .iter()
                .filter(|m| m.is_user_visible() && !m.as_concat_text().is_empty())
                .enumerate()
            {
                let text = m.as_concat_text();
                if text.contains(query) {
                    let preview: String = text.chars().take(2000).collect();
                    bytes += preview.len();
                    out.push(serde_json::json!({"session_id":meta.id,"title":meta.title,"role":m.role,"text":preview,"message_index":message_index}));
                    if out.len() >= 50 || bytes >= 64 * 1024 {
                        return serde_json::to_string(&out).map_err(|e| e.to_string());
                    }
                }
            }
        }
        serde_json::to_string(&out).map_err(|e| e.to_string())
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
