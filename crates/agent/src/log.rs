//! Encrypted, segmented, append-only event log.
//!
//! Each session has an encrypted `manifest` pointing to immutable ciphertext objects.
//! Copy-on-write updates put the new segment first and atomically replace the manifest last.
//! Only referenced objects are committed; interrupted writes do not alter the previous history.
//! AEAD labels bind each file to its session/location; authenticated ciphertext hashes detect
//! segment deletion, replacement and individual segment rollback, including the tail.
//! Legacy `seg/<8-digit index>` logs are verified and adopted on first load.
//!
//! A complete rollback of the manifest AND all its objects cannot be detected without a trusted
//! external checkpoint. Legacy tail loss before the first migration cannot be inferred either.

use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use goose_provider_types::maybe_send::{MaybeSend, MaybeSync};

use crate::event::Event;

pub const SEGMENT_MAX_EVENTS: usize = 128;
pub const SEGMENT_MAX_BYTES: usize = 64 * 1024;

/// A string key/value store (OPFS in the browser). Holds ciphertext only.
/// Each put must atomically replace one complete value; multi-key transactions are not assumed.
#[cfg_attr(not(target_arch = "wasm32"), async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait(?Send))]
pub trait BlobStore: MaybeSend + MaybeSync {
    async fn list(&self, prefix: &str) -> Result<Vec<String>, String>;
    async fn get(&self, key: &str) -> Result<Option<String>, String>;
    async fn put(&self, key: &str, value: &str) -> Result<(), String>;
    async fn delete(&self, key: &str) -> Result<(), String>;
}

/// Authenticated encryption bound to a label. Implemented by the broker's vault.
#[cfg_attr(not(target_arch = "wasm32"), async_trait)]
#[cfg_attr(target_arch="wasm32", async_trait(?Send))]
pub trait Cipher: MaybeSend + MaybeSync {
    async fn seal(&self, label: &str, plaintext: &[u8]) -> Result<String, String>;
    async fn open(&self, label: &str, sealed: &str) -> Result<Vec<u8>, String>;
}

#[cfg_attr(not(target_arch = "wasm32"), async_trait)]
#[cfg_attr(target_arch="wasm32", async_trait(?Send))]
impl Cipher for broker::Broker {
    async fn seal(&self, label: &str, plaintext: &[u8]) -> Result<String, String> {
        self.seal_blob(label, plaintext).map_err(|e| e.to_string())
    }
    async fn open(&self, label: &str, sealed: &str) -> Result<Vec<u8>, String> {
        self.open_blob(label, sealed).map_err(|e| e.to_string())
    }
}

#[derive(Clone, serde::Serialize, serde::Deserialize)]
struct SegmentRef {
    key: String,
    /// Hash of the sealed bytes, authenticated by the manifest.
    digest: [u8; 32],
}

#[derive(Clone, serde::Serialize, serde::Deserialize)]
struct Manifest {
    version: u32,
    segments: Vec<SegmentRef>,
}

impl Default for Manifest {
    fn default() -> Self {
        Self {
            version: 1,
            segments: Vec::new(),
        }
    }
}

struct OpenSegment {
    index: usize,
    events: Vec<Event>,
}

struct Loaded {
    manifest: Manifest,
    sealed_manifest: String,
    open: OpenSegment,
}

pub struct SessionLog {
    store: Arc<dyn BlobStore>,
    cipher: Arc<dyn Cipher>,
    sid: String,
    max_events: usize,
    max_bytes: usize,
    /// Serializes load/append/clear, including their I/O, within this log instance.
    operation: futures::lock::Mutex<()>,
    /// None until a complete, successful load. A failed load blocks appends.
    loaded: Mutex<Option<Loaded>>,
}

fn digest(sealed: &str) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    Sha256::digest(sealed.as_bytes()).into()
}

impl SessionLog {
    pub fn new(store: Arc<dyn BlobStore>, cipher: Arc<dyn Cipher>, sid: impl Into<String>) -> Self {
        Self::with_limits(store, cipher, sid, SEGMENT_MAX_EVENTS, SEGMENT_MAX_BYTES)
    }

    pub fn with_limits(
        store: Arc<dyn BlobStore>,
        cipher: Arc<dyn Cipher>,
        sid: impl Into<String>,
        max_events: usize,
        max_bytes: usize,
    ) -> Self {
        Self {
            store,
            cipher,
            sid: sid.into(),
            max_events,
            max_bytes,
            operation: futures::lock::Mutex::new(()),
            loaded: Mutex::new(None),
        }
    }

    fn prefix(&self) -> String {
        format!("sessions/{}/seg/", self.sid)
    }

    fn object_prefix(&self) -> String {
        format!("sessions/{}/objects/", self.sid)
    }

    fn manifest_key(&self) -> String {
        format!("sessions/{}/manifest", self.sid)
    }

    fn key(&self, index: usize) -> String {
        format!("{}{index:08}", self.prefix())
    }

    fn valid_reference(&self, key: &str, index: usize) -> bool {
        key == self.key(index)
            || key
                .strip_prefix(&self.object_prefix())
                .is_some_and(|id| id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit()))
    }

    async fn read_segment(
        &self,
        index: usize,
        reference: &SegmentRef,
    ) -> Result<(Vec<Event>, usize), String> {
        let sealed =
            self.store.get(&reference.key).await?.ok_or_else(|| {
                format!("對話紀錄缺少第 {index} 段，已停止讀取以免覆蓋剩下的資料")
            })?;
        if digest(&sealed) != reference.digest {
            return Err(format!(
                "對話紀錄第 {index} 段與完整性清單不符，可能已損壞或回滾"
            ));
        }
        let plain = self
            .cipher
            .open(&reference.key, &sealed)
            .await
            .map_err(|e| format!("第 {index} 段無法解密：{e}"))?;
        let events =
            serde_json::from_slice(&plain).map_err(|e| format!("第 {index} 段格式錯誤：{e}"))?;
        Ok((events, plain.len()))
    }

    async fn seal_manifest(&self, manifest: &Manifest) -> Result<String, String> {
        self.cipher
            .seal(
                &self.manifest_key(),
                &serde_json::to_vec(manifest).map_err(|e| e.to_string())?,
            )
            .await
    }

    /// Load the authenticated manifest and every referenced segment.
    /// Legacy logs are verified completely before their first manifest is committed.
    /// Extra objects are uncommitted writes and never replayed.
    pub async fn load(&self) -> Result<Vec<Event>, String> {
        let _guard = self.operation.lock().await;
        *self.loaded.lock().unwrap() = None;
        let existing = self.store.get(&self.manifest_key()).await?;
        let manifest = if let Some(sealed) = &existing {
            let plain = self
                .cipher
                .open(&self.manifest_key(), sealed)
                .await
                .map_err(|e| format!("對話完整性清單無法解密：{e}"))?;
            let m: Manifest = serde_json::from_slice(&plain)
                .map_err(|e| format!("對話完整性清單格式錯誤：{e}"))?;
            if m.version != 1 {
                return Err(format!("不支援的對話完整性清單版本：{}", m.version));
            }
            m
        } else {
            // Objects are only written after an initial manifest has been committed.
            if !self.store.list(&self.object_prefix()).await?.is_empty() {
                return Err("對話完整性清單遺失，已停止讀取以免覆蓋資料".into());
            }
            let prefix = self.prefix();
            let mut indices = Vec::new();
            for key in self.store.list(&prefix).await? {
                let index: usize = key
                    .strip_prefix(&prefix)
                    .and_then(|s| s.parse().ok())
                    .ok_or_else(|| format!("無法辨識的對話紀錄段：{key}"))?;
                if key != self.key(index) {
                    return Err(format!("無法辨識的對話紀錄段：{key}"));
                }
                indices.push(index);
            }
            indices.sort_unstable();
            let mut m = Manifest::default();
            for (expected, index) in indices.into_iter().enumerate() {
                if expected != index {
                    return Err(format!(
                        "對話紀錄缺少第 {expected} 段，已停止讀取以免覆蓋剩下的資料"
                    ));
                }
                let key = self.key(index);
                let sealed = self
                    .store
                    .get(&key)
                    .await?
                    .ok_or_else(|| format!("對話紀錄第 {index} 段消失了"))?;
                m.segments.push(SegmentRef {
                    key,
                    digest: digest(&sealed),
                });
            }
            m
        };

        let mut all = Vec::new();
        let mut last = Vec::new();
        let mut last_bytes = 0;
        let mut seen = std::collections::HashSet::new();
        for (index, reference) in manifest.segments.iter().enumerate() {
            if !self.valid_reference(&reference.key, index) || !seen.insert(&reference.key) {
                return Err(format!("對話完整性清單第 {index} 段位置錯誤"));
            }
            let (events, bytes) = self.read_segment(index, reference).await?;
            last_bytes = bytes;
            last = events.clone();
            all.extend(events);
        }

        // A failed migration never replaces the legacy segments; retrying load is safe.
        let sealed_manifest = match existing {
            Some(sealed) => sealed,
            None => {
                let sealed = self.seal_manifest(&manifest).await?;
                self.store.put(&self.manifest_key(), &sealed).await?;
                sealed
            }
        };
        let open = if manifest.segments.is_empty() {
            OpenSegment {
                index: 0,
                events: Vec::new(),
            }
        } else if last.len() >= self.max_events || last_bytes >= self.max_bytes {
            OpenSegment {
                index: manifest.segments.len(),
                events: Vec::new(),
            }
        } else {
            OpenSegment {
                index: manifest.segments.len() - 1,
                events: last,
            }
        };
        *self.loaded.lock().unwrap() = Some(Loaded {
            manifest,
            sealed_manifest,
            open,
        });
        Ok(all)
    }

    /// Check that another log instance has not advanced or removed the manifest.
    /// This detects stale sequential writers; BlobStore has no cross-instance transaction/CAS.
    async fn require_head(&self, expected: &str) -> Result<(), String> {
        if self.store.get(&self.manifest_key()).await?.as_deref() != Some(expected) {
            return Err("對話紀錄已變更或完整性清單遺失，請重新載入後再繼續".into());
        }
        Ok(())
    }

    /// Commit copy-on-write segment bytes first, then atomically replace the manifest.
    /// Before the manifest write, the old history remains fully readable after interruption.
    /// Failed/orphaned segment writes are not committed and must not be applied by the caller.
    pub async fn append(&self, new: &[Event]) -> Result<(), String> {
        if new.is_empty() {
            return Ok(());
        }
        let _guard = self.operation.lock().await;
        let (mut manifest, expected, index, mut events) = {
            let loaded = self.loaded.lock().unwrap();
            let l = loaded.as_ref().ok_or("對話紀錄尚未成功載入，已停止寫入")?;
            (
                l.manifest.clone(),
                l.sealed_manifest.clone(),
                l.open.index,
                l.open.events.clone(),
            )
        };
        self.require_head(&expected).await?;
        events.extend_from_slice(new);
        let plain = serde_json::to_vec(&events).map_err(|e| e.to_string())?;
        let key = format!("{}{}", self.object_prefix(), uuid::Uuid::new_v4().simple());
        let sealed = self.cipher.seal(&key, &plain).await?;
        self.store.put(&key, &sealed).await?;
        let reference = SegmentRef {
            key,
            digest: digest(&sealed),
        };
        let superseded = if index < manifest.segments.len() {
            Some(std::mem::replace(&mut manifest.segments[index], reference).key)
        } else {
            manifest.segments.push(reference);
            None
        };
        let sealed_manifest = self.seal_manifest(&manifest).await?;
        self.require_head(&expected).await?;
        self.store
            .put(&self.manifest_key(), &sealed_manifest)
            .await?;
        let open = if events.len() >= self.max_events || plain.len() >= self.max_bytes {
            OpenSegment {
                index: index + 1,
                events: Vec::new(),
            }
        } else {
            OpenSegment { index, events }
        };
        *self.loaded.lock().unwrap() = Some(Loaded {
            manifest,
            sealed_manifest,
            open,
        });
        // Cleanup cannot turn a committed append into an apparent failure.
        if let Some(key) = superseded {
            let _ = self.store.delete(&key).await;
        }
        Ok(())
    }

    /// Commit an empty manifest before deleting files, so an interrupted clear never resurrects
    /// messages. Keep the empty manifest as a tombstone until the whole session is deleted.
    pub async fn clear(&self) -> Result<(), String> {
        let _guard = self.operation.lock().await;
        self.clear_inner(false, &[]).await
    }

    /// Atomically replace the log, retaining only explicitly supplied encrypted state events.
    pub async fn reset(&self, initial: &[Event]) -> Result<(), String> {
        let _guard = self.operation.lock().await;
        self.clear_inner(false, initial).await
    }

    async fn clear_inner(&self, require_cleanup: bool, initial: &[Event]) -> Result<(), String> {
        let mut manifest = Manifest::default();
        let mut open = OpenSegment {
            index: 0,
            events: Vec::new(),
        };
        let mut retained = None;
        if !initial.is_empty() {
            let key = format!("{}{}", self.object_prefix(), uuid::Uuid::new_v4().simple());
            let plain = serde_json::to_vec(initial).map_err(|e| e.to_string())?;
            let sealed = self.cipher.seal(&key, &plain).await?;
            self.store.put(&key, &sealed).await?;
            manifest.segments.push(SegmentRef {
                key: key.clone(),
                digest: digest(&sealed),
            });
            retained = Some(key);
            if initial.len() >= self.max_events || plain.len() >= self.max_bytes {
                open.index = 1;
            } else {
                open.events = initial.to_vec();
            }
        }
        let sealed_manifest = self.seal_manifest(&manifest).await?;
        self.store
            .put(&self.manifest_key(), &sealed_manifest)
            .await?;
        *self.loaded.lock().unwrap() = Some(Loaded {
            manifest,
            sealed_manifest,
            open,
        });
        let cleanup = async {
            for prefix in [self.prefix(), self.object_prefix()] {
                for key in self.store.list(&prefix).await? {
                    if retained.as_ref() == Some(&key) {
                        continue;
                    }
                    self.store.delete(&key).await?;
                }
            }
            Ok(())
        }
        .await;
        // The empty history is already committed. Report success to a live agent even if
        // garbage collection failed, so its in-memory conversation also becomes empty.
        if require_cleanup { cleanup } else { Ok(()) }
    }

    /// Wipe a session entirely. Remove the empty manifest last, only after every object is gone.
    pub async fn delete(&self) -> Result<(), String> {
        let _guard = self.operation.lock().await;
        self.clear_inner(true, &[]).await?;
        self.store.delete(&self.manifest_key()).await?;
        *self.loaded.lock().unwrap() = None;
        Ok(())
    }
}

/// In-memory store, for tests (and as a scratch backend).
#[derive(Default)]
pub struct MemoryStore {
    pub map: Mutex<std::collections::BTreeMap<String, String>>,
}

#[cfg_attr(not(target_arch = "wasm32"), async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait(?Send))]
impl BlobStore for MemoryStore {
    async fn list(&self, prefix: &str) -> Result<Vec<String>, String> {
        Ok(self
            .map
            .lock()
            .unwrap()
            .keys()
            .filter(|k| k.starts_with(prefix))
            .cloned()
            .collect())
    }
    async fn get(&self, key: &str) -> Result<Option<String>, String> {
        Ok(self.map.lock().unwrap().get(key).cloned())
    }
    async fn put(&self, key: &str, value: &str) -> Result<(), String> {
        self.map
            .lock()
            .unwrap()
            .insert(key.to_owned(), value.to_owned());
        Ok(())
    }
    async fn delete(&self, key: &str) -> Result<(), String> {
        self.map.lock().unwrap().remove(key);
        Ok(())
    }
}

/// OPFS backend: every key is a real file under `wasm-agent/log/v1/` in the browser's private
/// file system. Values are the sealed JSON produced by [`Cipher`], i.e. ciphertext only.
///
/// wasm32 only: the OPFS calls await JS promises, which are not `Send`.
#[cfg(target_arch = "wasm32")]
pub struct OpfsStore;

#[cfg(target_arch = "wasm32")]
const ROOT: &str = "wasm-agent/log/v1/";

#[cfg(target_arch = "wasm32")]
#[async_trait(?Send)]
impl BlobStore for OpfsStore {
    async fn list(&self, prefix: &str) -> Result<Vec<String>, String> {
        // "dir/sub/name-prefix" -> list "dir/sub", keep names starting with "name-prefix".
        let (dir, name_prefix) = prefix.rsplit_once('/').unwrap_or(("", prefix));
        let names = broker::opfs::list(&format!("{ROOT}{dir}"))
            .await
            .map_err(|e| e.to_string())?;
        Ok(names
            .into_iter()
            .filter(|n| n.starts_with(name_prefix))
            .map(|n| {
                if dir.is_empty() {
                    n
                } else {
                    format!("{dir}/{n}")
                }
            })
            .collect())
    }
    async fn get(&self, key: &str) -> Result<Option<String>, String> {
        broker::opfs::get(&format!("{ROOT}{key}"))
            .await
            .map_err(|e| e.to_string())
    }
    async fn put(&self, key: &str, value: &str) -> Result<(), String> {
        broker::opfs::put(&format!("{ROOT}{key}"), value)
            .await
            .map_err(|e| e.to_string())
    }
    async fn delete(&self, key: &str) -> Result<(), String> {
        broker::opfs::delete(&format!("{ROOT}{key}"))
            .await
            .map_err(|e| e.to_string())
    }
}

#[cfg(test)]
pub(crate) mod test_support {
    use super::*;

    /// Reversible stand-in for the vault: enforces the label like the real AEAD does.
    /// (The real cipher is tested in `broker`.)
    pub struct FakeCipher;
    #[async_trait]
    impl Cipher for FakeCipher {
        async fn seal(&self, label: &str, plaintext: &[u8]) -> Result<String, String> {
            Ok(format!(
                "{label}|{}",
                plaintext
                    .iter()
                    .map(|b| format!("{b:02x}"))
                    .collect::<String>()
            ))
        }
        async fn open(&self, label: &str, sealed: &str) -> Result<Vec<u8>, String> {
            let hex = sealed
                .strip_prefix(&format!("{label}|"))
                .ok_or("wrong label / tampered")?;
            (0..hex.len() / 2)
                .map(|i| u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).map_err(|e| e.to_string()))
                .collect()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::FakeCipher;
    use super::*;
    use goose_provider_types::conversation::message::Message;

    fn ev(text: &str) -> Event {
        Event::Append {
            message: Message::user().with_text(text),
        }
    }
    fn texts(events: &[Event]) -> Vec<String> {
        events
            .iter()
            .filter_map(|e| match e {
                Event::Append { message } => Some(message.as_concat_text()),
                _ => None,
            })
            .collect()
    }
    fn log(store: &Arc<MemoryStore>, max_events: usize) -> SessionLog {
        SessionLog::with_limits(
            store.clone(),
            Arc::new(FakeCipher),
            "s1",
            max_events,
            usize::MAX,
        )
    }

    async fn manifest(store: &MemoryStore) -> Manifest {
        let key = "sessions/s1/manifest";
        let sealed = store.map.lock().unwrap()[key].clone();
        serde_json::from_slice(&FakeCipher.open(key, &sealed).await.unwrap()).unwrap()
    }

    async fn legacy_segment(store: &MemoryStore, index: usize, events: &[Event]) {
        let key = format!("sessions/s1/seg/{index:08}");
        let sealed = FakeCipher
            .seal(&key, &serde_json::to_vec(events).unwrap())
            .await
            .unwrap();
        store.map.lock().unwrap().insert(key, sealed);
    }

    #[tokio::test]
    async fn appended_events_survive_a_fresh_log_instance() {
        let store = Arc::new(MemoryStore::default());
        let a = log(&store, 100);
        a.load().await.unwrap();
        a.append(&[ev("one")]).await.unwrap();
        a.append(&[ev("two"), ev("three")]).await.unwrap();

        let b = log(&store, 100); // "page reload"
        assert_eq!(texts(&b.load().await.unwrap()), ["one", "two", "three"]);
        b.append(&[ev("four")]).await.unwrap(); // continues the same segment
        assert_eq!(
            texts(&log(&store, 100).load().await.unwrap()),
            ["one", "two", "three", "four"]
        );
    }

    #[tokio::test]
    async fn full_segments_become_immutable_and_a_new_one_starts() {
        let store = Arc::new(MemoryStore::default());
        let l = log(&store, 2);
        l.load().await.unwrap();
        for t in ["a", "b", "c", "d", "e"] {
            l.append(&[ev(t)]).await.unwrap();
        }
        let m = manifest(&store).await;
        assert_eq!(m.segments.len(), 3);
        let key0 = &m.segments[0].key;
        let sealed0 = store.map.lock().unwrap()[key0].clone();
        l.append(&[ev("f")]).await.unwrap();
        assert_eq!(
            store.map.lock().unwrap()[key0],
            sealed0,
            "sealed segment must not be rewritten"
        );
        assert_eq!(
            texts(&log(&store, 2).load().await.unwrap()),
            ["a", "b", "c", "d", "e", "f"]
        );
    }

    #[tokio::test]
    async fn a_missing_middle_segment_is_an_error_not_silent_data_loss() {
        let store = Arc::new(MemoryStore::default());
        let l = log(&store, 1);
        l.load().await.unwrap();
        for t in ["a", "b", "c"] {
            l.append(&[ev(t)]).await.unwrap();
        }
        let key = manifest(&store).await.segments[1].key.clone();
        store.map.lock().unwrap().remove(&key);
        let err = log(&store, 1).load().await.unwrap_err();
        assert!(err.contains("缺少第 1 段"), "{err}");
    }

    #[tokio::test]
    async fn a_segment_moved_to_another_slot_fails_authentication() {
        let store = Arc::new(MemoryStore::default());
        let l = log(&store, 1);
        l.load().await.unwrap();
        l.append(&[ev("a")]).await.unwrap();
        l.append(&[ev("b")]).await.unwrap();
        let refs = manifest(&store).await.segments;
        {
            let mut m = store.map.lock().unwrap();
            let s0 = m[&refs[0].key].clone();
            m.insert(refs[1].key.clone(), s0);
        }
        assert!(log(&store, 1).load().await.is_err());
    }

    #[tokio::test]
    async fn clear_commits_an_empty_manifest_and_delete_removes_everything() {
        let store = Arc::new(MemoryStore::default());
        let l = log(&store, 1);
        l.load().await.unwrap();
        l.append(&[ev("a"), ev("b")]).await.unwrap();
        l.clear().await.unwrap();
        assert!(manifest(&store).await.segments.is_empty());
        assert_eq!(
            store.map.lock().unwrap().len(),
            1,
            "only the empty manifest remains"
        );
        assert!(log(&store, 1).load().await.unwrap().is_empty());
        l.delete().await.unwrap();
        assert!(store.map.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn missing_tail_or_all_segments_is_detected_and_blocks_append() {
        for remove_all in [false, true] {
            let store = Arc::new(MemoryStore::default());
            let l = log(&store, 1);
            l.load().await.unwrap();
            for text in ["first", "last"] {
                l.append(&[ev(text)]).await.unwrap();
            }
            let refs = manifest(&store).await.segments;
            {
                let mut map = store.map.lock().unwrap();
                for reference in if remove_all { &refs[..] } else { &refs[1..] } {
                    map.remove(&reference.key);
                }
            }
            let before = store.map.lock().unwrap().clone();
            let reloaded = log(&store, 1);
            assert!(reloaded.load().await.unwrap_err().contains("缺少第"));
            assert!(reloaded.append(&[ev("do not overwrite")]).await.is_err());
            assert_eq!(*store.map.lock().unwrap(), before);
        }
    }

    #[tokio::test]
    async fn missing_or_corrupt_manifest_is_never_treated_as_empty_history() {
        for corrupt in [false, true] {
            let store = Arc::new(MemoryStore::default());
            let l = log(&store, 1);
            l.load().await.unwrap();
            l.append(&[ev("keep me")]).await.unwrap();
            let key = l.manifest_key();
            if corrupt {
                store.put(&key, "garbage").await.unwrap();
            } else {
                store.delete(&key).await.unwrap();
            }
            let before = store.map.lock().unwrap().clone();
            assert!(log(&store, 1).load().await.is_err());
            assert_eq!(*store.map.lock().unwrap(), before);
        }
    }

    #[tokio::test]
    async fn legacy_logs_are_adopted_and_can_continue_without_rewriting_full_segments() {
        let store = Arc::new(MemoryStore::default());
        legacy_segment(&store, 0, &[ev("old one"), ev("old two")]).await;
        legacy_segment(&store, 1, &[ev("old three")]).await;
        let first = store.map.lock().unwrap()["sessions/s1/seg/00000000"].clone();
        let l = log(&store, 2);
        assert_eq!(
            texts(&l.load().await.unwrap()),
            ["old one", "old two", "old three"]
        );
        assert_eq!(manifest(&store).await.segments.len(), 2);
        l.append(&[ev("new four")]).await.unwrap();
        l.append(&[ev("new five")]).await.unwrap();
        assert_eq!(
            texts(&log(&store, 2).load().await.unwrap()),
            ["old one", "old two", "old three", "new four", "new five"]
        );
        assert_eq!(store.map.lock().unwrap()["sessions/s1/seg/00000000"], first);
    }

    #[tokio::test]
    async fn rolling_back_a_valid_legacy_ciphertext_is_detected_after_adoption() {
        let store = Arc::new(MemoryStore::default());
        legacy_segment(&store, 0, &[ev("first")]).await;
        let earlier = store.map.lock().unwrap()["sessions/s1/seg/00000000"].clone();
        legacy_segment(&store, 0, &[ev("first"), ev("second")]).await;
        log(&store, 10).load().await.unwrap();
        store
            .put("sessions/s1/seg/00000000", &earlier)
            .await
            .unwrap();
        assert!(
            log(&store, 10)
                .load()
                .await
                .unwrap_err()
                .contains("完整性清單不符")
        );
    }

    #[tokio::test]
    async fn invalid_legacy_data_never_gets_a_manifest() {
        for missing_middle in [false, true] {
            let store = Arc::new(MemoryStore::default());
            legacy_segment(&store, 0, &[ev("first")]).await;
            if missing_middle {
                legacy_segment(&store, 2, &[ev("third")]).await;
            } else {
                store
                    .put("sessions/s1/seg/00000000", "corrupt")
                    .await
                    .unwrap();
            }
            let before = store.map.lock().unwrap().clone();
            assert!(log(&store, 1).load().await.is_err());
            assert_eq!(*store.map.lock().unwrap(), before);
        }
    }

    #[tokio::test]
    async fn a_stale_writer_cannot_overwrite_a_newer_history() {
        let store = Arc::new(MemoryStore::default());
        let a = log(&store, 10);
        let b = log(&store, 10);
        a.load().await.unwrap();
        b.load().await.unwrap();
        a.append(&[ev("from a")]).await.unwrap();
        let before = store.map.lock().unwrap().clone();
        assert!(
            b.append(&[ev("from stale b")])
                .await
                .unwrap_err()
                .contains("重新載入")
        );
        assert_eq!(*store.map.lock().unwrap(), before);
        assert_eq!(texts(&b.load().await.unwrap()), ["from a"]);
        b.append(&[ev("from refreshed b")]).await.unwrap();
        assert_eq!(
            texts(&log(&store, 10).load().await.unwrap()),
            ["from a", "from refreshed b"]
        );
    }

    #[derive(Clone, Copy)]
    enum Failure {
        Manifest,
        ObjectAfterWrite,
        Delete,
    }

    #[derive(Default)]
    struct FaultStore {
        inner: Arc<MemoryStore>,
        fail: Mutex<Option<Failure>>,
    }

    #[async_trait]
    impl BlobStore for FaultStore {
        async fn list(&self, prefix: &str) -> Result<Vec<String>, String> {
            self.inner.list(prefix).await
        }
        async fn get(&self, key: &str) -> Result<Option<String>, String> {
            self.inner.get(key).await
        }
        async fn put(&self, key: &str, value: &str) -> Result<(), String> {
            // Force real suspension so concurrent append tests exercise the I/O lock.
            tokio::task::yield_now().await;
            let fail = {
                let mut f = self.fail.lock().unwrap();
                match *f {
                    Some(Failure::Manifest) if key.ends_with("/manifest") => f.take(),
                    Some(Failure::ObjectAfterWrite) if key.contains("/objects/") => f.take(),
                    _ => None,
                }
            };
            if matches!(fail, Some(Failure::Manifest)) {
                return Err("injected manifest write failure".into());
            }
            self.inner.put(key, value).await?;
            if fail.is_some() {
                return Err("interrupted after object write".into());
            }
            Ok(())
        }
        async fn delete(&self, key: &str) -> Result<(), String> {
            let fail = {
                let mut f = self.fail.lock().unwrap();
                if matches!(*f, Some(Failure::Delete)) {
                    f.take().is_some()
                } else {
                    false
                }
            };
            if fail {
                return Err("injected delete failure".into());
            }
            self.inner.delete(key).await
        }
    }

    fn faulty_log(store: &Arc<FaultStore>) -> SessionLog {
        SessionLog::with_limits(store.clone(), Arc::new(FakeCipher), "s1", 10, usize::MAX)
    }

    #[tokio::test]
    async fn interrupted_appends_keep_the_previous_history_and_retry_does_not_duplicate_events() {
        for point in [Failure::ObjectAfterWrite, Failure::Manifest] {
            let store = Arc::new(FaultStore::default());
            let l = faulty_log(&store);
            l.load().await.unwrap();
            l.append(&[ev("committed")]).await.unwrap();
            *store.fail.lock().unwrap() = Some(point);
            assert!(l.append(&[ev("uncommitted")]).await.is_err());
            assert_eq!(
                texts(&faulty_log(&store).load().await.unwrap()),
                ["committed"]
            );
            l.append(&[ev("retry")]).await.unwrap();
            assert_eq!(
                texts(&faulty_log(&store).load().await.unwrap()),
                ["committed", "retry"]
            );
        }
    }

    #[tokio::test]
    async fn failed_migration_preserves_legacy_data_and_can_be_retried() {
        let store = Arc::new(FaultStore::default());
        legacy_segment(&store.inner, 0, &[ev("legacy")]).await;
        let before = store.inner.map.lock().unwrap().clone();
        *store.fail.lock().unwrap() = Some(Failure::Manifest);
        let l = faulty_log(&store);
        assert!(l.load().await.is_err());
        assert_eq!(*store.inner.map.lock().unwrap(), before);
        assert!(l.append(&[ev("blocked")]).await.is_err());
        assert_eq!(texts(&l.load().await.unwrap()), ["legacy"]);
        l.append(&[ev("continued")]).await.unwrap();
        assert_eq!(
            texts(&faulty_log(&store).load().await.unwrap()),
            ["legacy", "continued"]
        );
    }

    #[tokio::test]
    async fn reset_state_is_committed_atomically_and_cleanup_does_not_erase_retained_state() {
        for failure in [Failure::ObjectAfterWrite, Failure::Manifest] {
            let store = Arc::new(FaultStore::default());
            let l = faulty_log(&store);
            l.load().await.unwrap();
            l.append(&[ev("keep")]).await.unwrap();
            *store.fail.lock().unwrap() = Some(failure);
            assert!(
                l.reset(&[Event::SetMode {
                    mode: crate::GooseMode::Chat
                }])
                .await
                .is_err()
            );
            assert_eq!(texts(&faulty_log(&store).load().await.unwrap()), ["keep"]);
        }
        let store = Arc::new(FaultStore::default());
        let l = faulty_log(&store);
        l.load().await.unwrap();
        l.append(&[ev("erase")]).await.unwrap();
        *store.fail.lock().unwrap() = Some(Failure::Delete);
        l.reset(&[
            Event::SetMode {
                mode: crate::GooseMode::Chat,
            },
            Event::SetReadOnly { read_only: true },
        ])
        .await
        .unwrap();
        let loaded = faulty_log(&store).load().await.unwrap();
        assert_eq!(loaded.len(), 2);
        assert!(texts(&loaded).is_empty());
        l.append(&[ev("new")]).await.unwrap();
        assert_eq!(texts(&faulty_log(&store).load().await.unwrap()), ["new"]);
    }

    #[tokio::test]
    async fn interrupted_clear_never_resurrects_old_messages_and_delete_can_retry() {
        let store = Arc::new(FaultStore::default());
        let l = faulty_log(&store);
        l.load().await.unwrap();
        l.append(&[ev("erase")]).await.unwrap();
        *store.fail.lock().unwrap() = Some(Failure::Delete);
        assert!(l.delete().await.is_err());
        assert!(faulty_log(&store).load().await.unwrap().is_empty());
        assert!(!store.inner.map.lock().unwrap().is_empty());
        l.delete().await.unwrap();
        assert!(store.inner.map.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn simultaneous_appends_on_one_instance_do_not_drop_events() {
        let store = Arc::new(FaultStore::default());
        let l = faulty_log(&store);
        l.load().await.unwrap();
        let a = [ev("a")];
        let b = [ev("b")];
        let (a, b) = futures::join!(l.append(&a), l.append(&b));
        a.unwrap();
        b.unwrap();
        assert_eq!(texts(&faulty_log(&store).load().await.unwrap()), ["a", "b"]);
    }

    #[tokio::test]
    async fn cleanup_failure_cannot_turn_a_committed_clear_or_append_into_failure() {
        let store = Arc::new(FaultStore::default());
        let l = faulty_log(&store);
        l.load().await.unwrap();
        l.append(&[ev("one")]).await.unwrap();
        *store.fail.lock().unwrap() = Some(Failure::Delete);
        l.append(&[ev("two")]).await.unwrap();
        assert_eq!(
            texts(&faulty_log(&store).load().await.unwrap()),
            ["one", "two"]
        );
        *store.fail.lock().unwrap() = Some(Failure::Delete);
        l.clear().await.unwrap();
        assert!(faulty_log(&store).load().await.unwrap().is_empty());
        l.append(&[ev("new start")]).await.unwrap();
        assert_eq!(
            texts(&faulty_log(&store).load().await.unwrap()),
            ["new start"]
        );
    }

    #[tokio::test]
    async fn manifest_cannot_be_moved_to_another_session() {
        let store = Arc::new(MemoryStore::default());
        let l = log(&store, 10);
        l.load().await.unwrap();
        l.append(&[ev("private")]).await.unwrap();
        let sealed = store.get(&l.manifest_key()).await.unwrap().unwrap();
        store.put("sessions/other/manifest", &sealed).await.unwrap();
        let other = SessionLog::new(store.clone(), Arc::new(FakeCipher), "other");
        assert!(other.load().await.unwrap_err().contains("清單無法解密"));
    }

    #[tokio::test]
    async fn unsupported_manifest_versions_and_foreign_references_are_rejected() {
        for invalid_version in [true, false] {
            let store = Arc::new(MemoryStore::default());
            let l = log(&store, 10);
            l.load().await.unwrap();
            l.append(&[ev("private")]).await.unwrap();
            let mut m = manifest(&store).await;
            if invalid_version {
                m.version = 99;
            } else {
                m.segments[0].key =
                    "sessions/other/objects/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".into();
            }
            store
                .put(&l.manifest_key(), &l.seal_manifest(&m).await.unwrap())
                .await
                .unwrap();
            let before = store.map.lock().unwrap().clone();
            assert!(log(&store, 10).load().await.is_err());
            assert_eq!(*store.map.lock().unwrap(), before);
        }
    }
}
