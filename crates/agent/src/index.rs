//! The list of conversations.
//!
//! One encrypted JSON blob (`index`, sealed under its own key as the AEAD label) next to the
//! per-session segment logs. It holds titles and timestamps only; messages stay in the logs.
//! Deleting a session wipes its segments first and removes the index entry second, so a crash in
//! between leaves a harmless empty entry instead of orphaned (still readable) chat data.

use std::sync::Arc;

use serde::{Deserialize, Serialize};

use crate::{BlobStore, Cipher, SessionLog};

const INDEX_KEY: &str = "index";
/// The id used before multi-session support existed.
pub const LEGACY_SESSION_ID: &str = "session-1";
const TITLE_MAX_CHARS: usize = 30;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionMeta {
    pub id: String,
    /// Empty until the first message names it.
    pub title: String,
    pub created_ms: u64,
    pub updated_ms: u64,
}

impl SessionMeta {
    pub fn display_title(&self) -> &str {
        if self.title.is_empty() {
            "新對話"
        } else {
            &self.title
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionIndex {
    /// Most recently updated first.
    pub sessions: Vec<SessionMeta>,
    pub active: Option<String>,
}

pub fn now_ms() -> u64 {
    web_time::SystemTime::now()
        .duration_since(web_time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// First line of the message, shortened, as a title.
pub fn title_from(text: &str) -> String {
    let line = text.trim().lines().next().unwrap_or("").trim();
    let mut t: String = line.chars().take(TITLE_MAX_CHARS).collect();
    if line.chars().count() > TITLE_MAX_CHARS {
        t.push('…');
    }
    t
}

impl SessionIndex {
    pub fn get(&self, id: &str) -> Option<&SessionMeta> {
        self.sessions.iter().find(|s| s.id == id)
    }

    fn sort(&mut self) {
        self.sessions.sort_by(|a, b| {
            b.updated_ms
                .cmp(&a.updated_ms)
                .then_with(|| a.id.cmp(&b.id))
        });
    }
}

pub struct SessionStore {
    store: Arc<dyn BlobStore>,
    cipher: Arc<dyn Cipher>,
}

impl SessionStore {
    pub fn new(store: Arc<dyn BlobStore>, cipher: Arc<dyn Cipher>) -> Self {
        Self { store, cipher }
    }

    /// Read the index. A store without one is either brand new (empty index) or from before
    /// multi-session support (adopt the old single conversation).
    pub async fn load(&self) -> Result<SessionIndex, String> {
        match self.store.get(INDEX_KEY).await? {
            Some(sealed) => {
                let plain = self
                    .cipher
                    .open(INDEX_KEY, &sealed)
                    .await
                    .map_err(|e| format!("對話清單無法解密：{e}"))?;
                serde_json::from_slice(&plain).map_err(|e| format!("對話清單格式錯誤：{e}"))
            }
            None => {
                let mut index = SessionIndex::default();
                let legacy = format!("sessions/{LEGACY_SESSION_ID}/seg/");
                let head = format!("sessions/{LEGACY_SESSION_ID}/manifest");
                if self.store.get(&head).await?.is_some()
                    || !self.store.list(&legacy).await?.is_empty()
                {
                    let now = now_ms();
                    index.sessions.push(SessionMeta {
                        id: LEGACY_SESSION_ID.into(),
                        title: "先前的對話".into(),
                        created_ms: now,
                        updated_ms: now,
                    });
                    index.active = Some(LEGACY_SESSION_ID.into());
                    self.save(&index).await?;
                }
                Ok(index)
            }
        }
    }

    pub async fn save(&self, index: &SessionIndex) -> Result<(), String> {
        let plain = serde_json::to_vec(index).map_err(|e| e.to_string())?;
        let sealed = self.cipher.seal(INDEX_KEY, &plain).await?;
        self.store.put(INDEX_KEY, &sealed).await
    }

    /// Add an empty session and make it the active one.
    pub async fn create(&self, index: &mut SessionIndex) -> Result<String, String> {
        let id = format!("s-{}", uuid::Uuid::new_v4().simple());
        let now = now_ms();
        index.sessions.push(SessionMeta {
            id: id.clone(),
            title: String::new(),
            created_ms: now,
            updated_ms: now,
        });
        index.active = Some(id.clone());
        index.sort();
        self.save(index).await?;
        Ok(id)
    }

    /// Publish an encrypted background transcript without changing the selected conversation.
    pub async fn save_background_run(
        &self,
        index: &mut SessionIndex,
        id: &str,
        title: &str,
        task: &str,
        result: &str,
        mut messages: Vec<goose_provider_types::conversation::message::Message>,
    ) -> Result<(), String> {
        if index.get(id).is_some() {
            return Ok(());
        }
        use goose_provider_types::conversation::message::Message;
        let log = SessionLog::new(self.store.clone(), self.cipher.clone(), id);
        if messages.is_empty() {
            messages = vec![
                Message::user().with_text(task),
                Message::assistant().with_text(result),
            ];
        } else {
            messages[0] = Message::user().with_text(task);
        }
        log.reset(&[crate::Event::Replace { messages }])
        .await?;
        let now = now_ms();
        index.sessions.push(SessionMeta {
            id: id.to_owned(),
            title: title.to_owned(),
            created_ms: now,
            updated_ms: now,
        });
        index.sort();
        self.save(index).await
    }

    pub async fn set_active(&self, index: &mut SessionIndex, id: &str) -> Result<(), String> {
        if index.get(id).is_none() {
            return Err(format!("沒有這個對話：{id}"));
        }
        index.active = Some(id.to_owned());
        self.save(index).await
    }

    pub async fn rename(
        &self,
        index: &mut SessionIndex,
        id: &str,
        title: &str,
    ) -> Result<(), String> {
        let meta = index
            .sessions
            .iter_mut()
            .find(|s| s.id == id)
            .ok_or_else(|| format!("沒有這個對話：{id}"))?;
        meta.title = title.trim().chars().take(80).collect();
        self.save(index).await
    }

    /// Record activity; the first message names an unnamed session.
    pub async fn touch(
        &self,
        index: &mut SessionIndex,
        id: &str,
        first_message: Option<&str>,
    ) -> Result<(), String> {
        let Some(meta) = index.sessions.iter_mut().find(|s| s.id == id) else {
            return Ok(());
        };
        meta.updated_ms = now_ms();
        if meta.title.is_empty() {
            if let Some(m) = first_message {
                meta.title = title_from(m);
            }
        }
        index.sort();
        self.save(index).await
    }

    /// Wipe a session's messages, then drop it from the list. If it was active, the most recent
    /// remaining session (if any) becomes active.
    pub async fn delete(&self, index: &mut SessionIndex, id: &str) -> Result<(), String> {
        SessionLog::new(self.store.clone(), self.cipher.clone(), id)
            .delete()
            .await?;
        index.sessions.retain(|s| s.id != id);
        if index.active.as_deref() == Some(id) {
            index.active = index.sessions.first().map(|s| s.id.clone());
        }
        self.save(index).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{MemoryStore, log::test_support::FakeCipher};

    fn store() -> (SessionStore, Arc<MemoryStore>) {
        let mem = Arc::new(MemoryStore::default());
        (SessionStore::new(mem.clone(), Arc::new(FakeCipher)), mem)
    }

    #[tokio::test]
    async fn a_new_store_has_no_sessions_and_the_index_is_only_ever_ciphertext() {
        let (s, mem) = store();
        let mut idx = s.load().await.unwrap();
        assert!(idx.sessions.is_empty() && idx.active.is_none());
        let id = s.create(&mut idx).await.unwrap();
        s.rename(&mut idx, &id, "秘密計畫").await.unwrap();
        let stored = mem.map.lock().unwrap()["index"].clone();
        assert!(stored.starts_with("index|"), "sealed under its own label");
        assert!(!stored.contains("秘密計畫"), "title must not be readable");
        assert_eq!(s.load().await.unwrap().get(&id).unwrap().title, "秘密計畫");
    }

    #[tokio::test]
    async fn the_first_message_names_a_session_and_recent_ones_sort_first() {
        let (s, _) = store();
        let mut idx = s.load().await.unwrap();
        let a = s.create(&mut idx).await.unwrap();
        let b = s.create(&mut idx).await.unwrap();
        idx.sessions
            .iter_mut()
            .find(|m| m.id == b)
            .unwrap()
            .updated_ms -= 10_000; // not same-millisecond
        s.touch(
            &mut idx,
            &a,
            Some("請幫我整理這份很長很長很長很長很長很長很長很長很長很長很長的需求文件"),
        )
        .await
        .unwrap();
        assert!(idx.get(&a).unwrap().title.ends_with('…'));
        assert_eq!(idx.sessions[0].id, a, "touched session moves to the top");
        s.touch(&mut idx, &a, Some("another")).await.unwrap();
        assert!(
            idx.get(&a).unwrap().title.starts_with("請幫我"),
            "an existing title is kept"
        );
        assert_eq!(idx.get(&b).unwrap().title, "");
    }

    #[tokio::test]
    async fn deleting_wipes_the_messages_and_moves_the_active_marker() {
        let (s, mem) = store();
        let mut idx = s.load().await.unwrap();
        let a = s.create(&mut idx).await.unwrap();
        let b = s.create(&mut idx).await.unwrap();
        let log = SessionLog::new(mem.clone(), Arc::new(FakeCipher), a.clone());
        log.load().await.unwrap();
        log.append(&[crate::Event::Truncate { keep: 0 }])
            .await
            .unwrap();
        assert!(mem.map.lock().unwrap().keys().any(|k| k.contains(&a)));

        s.set_active(&mut idx, &a).await.unwrap();
        s.delete(&mut idx, &a).await.unwrap();
        assert!(
            !mem.map.lock().unwrap().keys().any(|k| k.contains(&a)),
            "segments gone"
        );
        assert_eq!(idx.active.as_deref(), Some(b.as_str()));
        assert!(s.set_active(&mut idx, &a).await.is_err());
    }

    #[tokio::test]
    async fn a_pre_multi_session_conversation_is_adopted_once() {
        let (s, mem) = store();
        let log = SessionLog::new(mem.clone(), Arc::new(FakeCipher), LEGACY_SESSION_ID);
        log.load().await.unwrap();
        log.append(&[crate::Event::Truncate { keep: 0 }])
            .await
            .unwrap();

        let idx = s.load().await.unwrap();
        assert_eq!(idx.sessions.len(), 1);
        assert_eq!(idx.active.as_deref(), Some(LEGACY_SESSION_ID));
        assert_eq!(
            s.load().await.unwrap(),
            idx,
            "second load reads the saved index, no second adoption"
        );
    }

    #[tokio::test]
    async fn a_tampered_index_is_an_error_not_an_empty_list() {
        let (s, mem) = store();
        let mut idx = s.load().await.unwrap();
        s.create(&mut idx).await.unwrap();
        mem.map
            .lock()
            .unwrap()
            .insert("index".into(), "garbage".into());
        assert!(s.load().await.is_err());
    }

    #[test]
    fn titles_are_one_short_line() {
        assert_eq!(title_from("  hello\nworld "), "hello");
        assert_eq!(title_from(""), "");
    }
}
