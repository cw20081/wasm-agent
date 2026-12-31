//! The agent's view of a workspace: a tiny async file system.
//!
//! Tools only ever see this trait, so the same tools run on OPFS today and on a directory the user
//! mounted through the File System Access API later (see docs/SPEC.md). Paths are relative,
//! `/`-separated and checked by [`clean_path`] before they reach an implementation.

use std::sync::Mutex;

use async_trait::async_trait;
use goose_provider_types::maybe_send::{MaybeSend, MaybeSync};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Entry {
    pub name: String,
    pub is_dir: bool,
}

#[cfg_attr(not(target_arch = "wasm32"), async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait(?Send))]
pub trait Fs: MaybeSend + MaybeSync {
    fn read_only(&self) -> bool {
        false
    }
    /// `Ok(None)` = no such file.
    async fn read(&self, path: &str) -> Result<Option<String>, String>;
    /// Raw bytes; binary files must not be measured through lossy UTF-8.
    async fn read_bytes(&self, path: &str) -> Result<Option<Vec<u8>>, String> {
        Ok(self.read(path).await?.map(String::into_bytes))
    }
    /// Skip oversized files before decoding or transferring them where supported.
    async fn read_for_search(&self, path: &str, limit: usize) -> Result<Option<String>, String> {
        Ok(self.read(path).await?.filter(|text| text.len() <= limit))
    }
    /// Create or replace, creating parent directories.
    async fn write(&self, path: &str, content: &str) -> Result<(), String>;
    /// Create or replace a file with raw bytes (uploads).
    async fn write_bytes(&self, path: &str, bytes: &[u8]) -> Result<(), String>;
    /// Entries directly inside `dir` ("" = the workspace root). Missing directory = empty.
    async fn list(&self, dir: &str) -> Result<Vec<Entry>, String>;
    /// Delete a file; not an error if it is already gone.
    async fn delete(&self, path: &str) -> Result<(), String>;
}

/// Enforced at the I/O boundary, including Auto mode and remembered tool approvals.
pub struct ReadOnlyFs(pub std::sync::Arc<dyn Fs>);
#[cfg_attr(not(target_arch = "wasm32"), async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait(?Send))]
impl Fs for ReadOnlyFs {
    async fn read_for_search(&self, path: &str, limit: usize) -> Result<Option<String>, String> {
        self.0.read_for_search(path, limit).await
    }
    fn read_only(&self) -> bool {
        true
    }
    async fn read(&self, path: &str) -> Result<Option<String>, String> {
        self.0.read(path).await
    }
    async fn read_bytes(&self, path: &str) -> Result<Option<Vec<u8>>, String> {
        self.0.read_bytes(path).await
    }
    async fn list(&self, path: &str) -> Result<Vec<Entry>, String> {
        self.0.list(path).await
    }
    async fn write(&self, _: &str, _: &str) -> Result<(), String> {
        Err("工作區為唯讀，不能寫入".into())
    }
    async fn write_bytes(&self, _: &str, _: &[u8]) -> Result<(), String> {
        Err("工作區為唯讀，不能上傳".into())
    }
    async fn delete(&self, _: &str) -> Result<(), String> {
        Err("工作區為唯讀，不能刪除".into())
    }
}

/// Normalise a model-supplied path relative to the workspace root.
/// An explicit `/workspace` prefix refers to the same root as relative paths.
/// `""` (the root) is allowed; callers that need a file check for emptiness themselves.
pub fn clean_path(raw: &str) -> Result<String, String> {
    if raw.contains('\\') || raw.contains('\0') {
        return Err(format!("invalid path: {raw:?}"));
    }
    let raw = match raw
        .strip_prefix("/workspace/")
        .or_else(|| (raw == "/workspace").then_some(""))
    {
        Some(rest) => rest,
        // Silently rewriting /abs/path into the workspace hides the
        // model's mistake; only /workspace is an absolute alias.
        None if raw.starts_with('/') => {
            return Err(format!(
                "absolute paths are not allowed (use a workspace-relative path): {raw:?}"
            ));
        }
        None => raw,
    };
    let mut parts = Vec::new();
    for part in raw.split('/') {
        match part {
            "" | "." => {}
            ".." => return Err("paths may not contain '..'".into()),
            p => parts.push(p),
        }
    }
    Ok(parts.join("/"))
}

/// `name` if free, otherwise `stem (1).ext`, `stem (2).ext`, … so an upload never overwrites.
pub fn unique_name(existing: &[String], name: &str) -> String {
    if !existing.iter().any(|e| e == name) {
        return name.to_owned();
    }
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 => (&name[..i], &name[i..]),
        _ => (name, ""),
    };
    (1..)
        .map(|n| format!("{stem} ({n}){ext}"))
        .find(|c| !existing.iter().any(|e| e == c))
        .expect("an unused name exists")
}

/// In-memory workspace (tests).
#[derive(Default)]
pub struct MemFs {
    pub files: Mutex<std::collections::BTreeMap<String, String>>,
    /// Raw bytes written through write_bytes (binary documents, uploads).
    pub bytes: Mutex<std::collections::BTreeMap<String, Vec<u8>>>,
}

#[cfg_attr(not(target_arch = "wasm32"), async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait(?Send))]
impl Fs for MemFs {
    async fn read(&self, path: &str) -> Result<Option<String>, String> {
        if let Some(text) = self.files.lock().unwrap().get(path) {
            return Ok(Some(text.clone()));
        }
        Ok(self
            .bytes
            .lock()
            .unwrap()
            .get(path)
            .map(|b| String::from_utf8_lossy(b).into_owned()))
    }
    async fn read_bytes(&self, path: &str) -> Result<Option<Vec<u8>>, String> {
        if let Some(b) = self.bytes.lock().unwrap().get(path) {
            return Ok(Some(b.clone()));
        }
        Ok(self
            .files
            .lock()
            .unwrap()
            .get(path)
            .map(|t| t.clone().into_bytes()))
    }
    async fn write(&self, path: &str, content: &str) -> Result<(), String> {
        self.bytes.lock().unwrap().remove(path);
        self.files
            .lock()
            .unwrap()
            .insert(path.to_owned(), content.to_owned());
        Ok(())
    }
    async fn write_bytes(&self, path: &str, bytes: &[u8]) -> Result<(), String> {
        self.files.lock().unwrap().remove(path);
        self.bytes
            .lock()
            .unwrap()
            .insert(path.to_owned(), bytes.to_owned());
        Ok(())
    }
    async fn list(&self, dir: &str) -> Result<Vec<Entry>, String> {
        let prefix = if dir.is_empty() {
            String::new()
        } else {
            format!("{dir}/")
        };
        let mut out: Vec<Entry> = Vec::new();
        let text_keys: Vec<String> = self.files.lock().unwrap().keys().cloned().collect();
        let byte_keys: Vec<String> = self.bytes.lock().unwrap().keys().cloned().collect();
        for key in text_keys.iter().chain(byte_keys.iter()) {
            let Some(rest) = key.strip_prefix(&prefix) else {
                continue;
            };
            let (name, is_dir) = match rest.split_once('/') {
                Some((d, _)) => (d, true),
                None => (rest, false),
            };
            let e = Entry {
                name: name.to_owned(),
                is_dir,
            };
            if !out.contains(&e) {
                out.push(e);
            }
        }
        Ok(out)
    }
    async fn delete(&self, path: &str) -> Result<(), String> {
        self.files.lock().unwrap().remove(path);
        self.bytes.lock().unwrap().remove(path);
        Ok(())
    }
}

/// The browser's private file system. Files here are plain text (it is the user's working area,
/// not app data); everything the app itself keeps is encrypted elsewhere.
#[cfg(target_arch = "wasm32")]
pub struct OpfsFs;

#[cfg(target_arch = "wasm32")]
const WORKSPACE: &str = "wasm-agent/workspace/";

#[cfg(target_arch = "wasm32")]
#[async_trait(?Send)]
impl Fs for OpfsFs {
    async fn read_for_search(&self, path: &str, limit: usize) -> Result<Option<String>, String> {
        broker::opfs::get_limited(&format!("{WORKSPACE}{path}"), limit).await.map_err(|e| e.to_string())
    }
    async fn read(&self, path: &str) -> Result<Option<String>, String> {
        broker::opfs::get(&format!("{WORKSPACE}{path}"))
            .await
            .map_err(|e| e.to_string())
    }
    async fn read_bytes(&self, path: &str) -> Result<Option<Vec<u8>>, String> {
        broker::opfs::get_bytes(&format!("{WORKSPACE}{path}"), usize::MAX)
            .await
            .map_err(|e| e.to_string())
    }
    async fn write(&self, path: &str, content: &str) -> Result<(), String> {
        broker::opfs::put(&format!("{WORKSPACE}{path}"), content)
            .await
            .map_err(|e| e.to_string())
    }
    async fn write_bytes(&self, path: &str, bytes: &[u8]) -> Result<(), String> {
        broker::opfs::put_bytes(&format!("{WORKSPACE}{path}"), bytes)
            .await
            .map_err(|e| e.to_string())
    }
    async fn list(&self, dir: &str) -> Result<Vec<Entry>, String> {
        let dir = dir.trim_end_matches('/');
        let full = if dir.is_empty() {
            WORKSPACE.trim_end_matches('/').to_owned()
        } else {
            format!("{WORKSPACE}{dir}")
        };
        Ok(broker::opfs::list_entries(&full)
            .await
            .map_err(|e| e.to_string())?
            .into_iter()
            .map(|(name, is_dir)| Entry { name, is_dir })
            .collect())
    }
    async fn delete(&self, path: &str) -> Result<(), String> {
        broker::opfs::delete(&format!("{WORKSPACE}{path}"))
            .await
            .map_err(|e| e.to_string())
    }
}

/// A folder on the user's disk, picked through the File System Access API.
#[cfg(target_arch = "wasm32")]
pub struct FsaFs(pub broker::fsa::DirHandle);

#[cfg(target_arch = "wasm32")]
#[async_trait(?Send)]
impl Fs for FsaFs {
    async fn read_for_search(&self, path: &str, limit: usize) -> Result<Option<String>, String> {
        self.0.get_limited(path, limit).await.map_err(|e| e.to_string())
    }
    async fn read(&self, path: &str) -> Result<Option<String>, String> {
        self.0.get(path).await.map_err(|e| e.to_string())
    }
    async fn read_bytes(&self, path: &str) -> Result<Option<Vec<u8>>, String> {
        self.0
            .get_bytes(path, usize::MAX)
            .await
            .map_err(|e| e.to_string())
    }
    async fn write(&self, path: &str, content: &str) -> Result<(), String> {
        self.0.put(path, content).await.map_err(|e| e.to_string())
    }
    async fn write_bytes(&self, path: &str, bytes: &[u8]) -> Result<(), String> {
        self.0
            .put_bytes(path, bytes)
            .await
            .map_err(|e| e.to_string())
    }
    async fn list(&self, dir: &str) -> Result<Vec<Entry>, String> {
        Ok(self
            .0
            .list_entries(dir.trim_end_matches('/'))
            .await
            .map_err(|e| e.to_string())?
            .into_iter()
            .map(|(name, is_dir)| Entry { name, is_dir })
            .collect())
    }
    async fn delete(&self, path: &str) -> Result<(), String> {
        self.0.delete(path).await.map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clean_path_normalises_and_rejects_escapes() {
        assert_eq!(clean_path("a//b/./c").unwrap(), "a/b/c");
        assert!(clean_path("/a/b").is_err());
        assert!(clean_path("/abs/escape.txt").is_err());
        assert_eq!(clean_path("").unwrap(), "");
        assert_eq!(clean_path("/workspace").unwrap(), "");
        assert_eq!(clean_path("/workspace/check_specs.sh").unwrap(), "check_specs.sh");
        assert_eq!(clean_path("check_specs.sh").unwrap(), "check_specs.sh");
        assert_eq!(clean_path("workspace/check_specs.sh").unwrap(), "workspace/check_specs.sh");
        assert!(clean_path("/workspace/../outside").is_err());
        assert!(clean_path("a/../b").is_err());
        assert!(clean_path("..").is_err());
        assert!(clean_path("a\\b").is_err());
    }

    #[test]
    fn unique_name_never_collides() {
        let have = vec![
            "a.txt".to_owned(),
            "a (1).txt".to_owned(),
            "dir".to_owned(),
            ".env".to_owned(),
        ];
        assert_eq!(unique_name(&have, "b.txt"), "b.txt");
        assert_eq!(unique_name(&have, "a.txt"), "a (2).txt");
        assert_eq!(unique_name(&have, "dir"), "dir (1)");
        assert_eq!(unique_name(&have, ".env"), ".env (1)");
    }

    #[tokio::test]
    async fn memfs_lists_files_and_directories_one_level_deep() {
        let fs = MemFs::default();
        fs.write("a.txt", "1").await.unwrap();
        fs.write("src/x.rs", "2").await.unwrap();
        fs.write("src/y.rs", "3").await.unwrap();
        let root = fs.list("").await.unwrap();
        assert_eq!(root.len(), 2);
        assert!(root.contains(&Entry {
            name: "src".into(),
            is_dir: true
        }));
        assert_eq!(fs.list("src").await.unwrap().len(), 2);
        assert!(fs.list("nope").await.unwrap().is_empty());
    }
}

/// True when `path` (after clean_path normalisation) is inside one of the
/// prefixes. Prefix "" grants the whole workspace. Traversal, absolute and
/// backslash paths never match.
pub fn path_in_prefixes(path: &str, prefixes: &[String]) -> bool {
    let Ok(clean) = clean_path(path) else {
        return false;
    };
    if path.starts_with('/') && !path.starts_with("/workspace") {
        return false;
    }
    prefixes.iter().any(|prefix| {
        let Ok(base) = clean_path(prefix) else {
            return false;
        };
        base.is_empty() || clean == base || clean.starts_with(&format!("{base}/"))
    })
}

/// Directory traversal may visit authorized ancestors, not their unrelated
/// children. The same normalized comparison applies at the gate and I/O boundary.
pub fn directory_in_prefixes(dir: &str, prefixes: &[String]) -> bool {
    let Ok(dir) = clean_path(dir) else { return false; };
    path_in_prefixes(&dir, prefixes) || prefixes.iter().any(|prefix| {
        let Ok(base) = clean_path(prefix) else { return false; };
        dir.is_empty() || base.starts_with(&format!("{dir}/"))
    })
}

/// Workspace view bounded by a background ticket: reads only under
/// read_prefixes, writes/deletes only under write_prefixes. Writes are
/// idempotent per (ticket_id, content hash): a resumed segment that
/// re-issues an already-applied write is a no-op success instead of a
/// duplicate side effect. `applied` is seeded from the checkpoint and
/// read back after the segment.
pub struct ScopedFs {
    inner: std::sync::Arc<dyn Fs>,
    read_prefixes: Vec<String>,
    write_prefixes: Vec<String>,
    ticket_id: String,
    pub applied: Mutex<std::collections::BTreeSet<String>>,
}

impl ScopedFs {
    pub fn new(
        inner: std::sync::Arc<dyn Fs>,
        read_prefixes: Vec<String>,
        write_prefixes: Vec<String>,
        ticket_id: String,
        applied: Vec<String>,
    ) -> Self {
        Self {
            inner,
            read_prefixes,
            write_prefixes,
            ticket_id,
            applied: Mutex::new(applied.into_iter().collect()),
        }
    }

    pub fn applied_writes(&self) -> Vec<String> {
        self.applied.lock().unwrap().iter().cloned().collect()
    }

    fn write_key(&self, path: &str, content: &[u8]) -> String {
        use sha2::{Digest, Sha256};
        let mut hasher = Sha256::new();
        hasher.update(path.as_bytes());
        hasher.update([0]);
        hasher.update(content);
        format!("{}:{:x}", self.ticket_id, hasher.finalize())
    }
}

#[cfg_attr(not(target_arch = "wasm32"), async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait(?Send))]
impl Fs for ScopedFs {
    async fn read_for_search(&self, path: &str, limit: usize) -> Result<Option<String>, String> {
        if !path_in_prefixes(path, &self.read_prefixes) { return Ok(None); }
        self.inner.read_for_search(path, limit).await
    }
    fn read_only(&self) -> bool {
        self.write_prefixes.is_empty()
    }
    async fn read(&self, path: &str) -> Result<Option<String>, String> {
        if !path_in_prefixes(path, &self.read_prefixes) {
            // Internal readers (hints/config) treat out-of-scope as absent;
            // model read tools are denied earlier by the ticket ToolGate.
            return Ok(None);
        }
        self.inner.read(path).await
    }
    async fn read_bytes(&self, path: &str) -> Result<Option<Vec<u8>>, String> {
        if !path_in_prefixes(path, &self.read_prefixes) {
            return Ok(None);
        }
        self.inner.read_bytes(path).await
    }
    async fn write(&self, path: &str, content: &str) -> Result<(), String> {
        if !path_in_prefixes(path, &self.write_prefixes) {
            return Err(format!("needs_approval: write outside ticket scope: {path}"));
        }
        let key = self.write_key(path, content.as_bytes());
        if self.applied.lock().unwrap().contains(&key) {
            return Ok(());
        }
        self.inner.write(path, content).await?;
        self.applied.lock().unwrap().insert(key);
        Ok(())
    }
    async fn write_bytes(&self, path: &str, bytes: &[u8]) -> Result<(), String> {
        if !path_in_prefixes(path, &self.write_prefixes) {
            return Err(format!("needs_approval: write outside ticket scope: {path}"));
        }
        let key = self.write_key(path, bytes);
        if self.applied.lock().unwrap().contains(&key) {
            return Ok(());
        }
        self.inner.write_bytes(path, bytes).await?;
        self.applied.lock().unwrap().insert(key);
        Ok(())
    }
    async fn list(&self, dir: &str) -> Result<Vec<Entry>, String> {
        let dir = clean_path(dir)?;
        if path_in_prefixes(&dir, &self.read_prefixes) {
            return self.inner.list(&dir).await;
        }
        if !directory_in_prefixes(&dir, &self.read_prefixes) {
            return Ok(Vec::new());
        }
        let mut entries = self.inner.list(&dir).await?;
        entries.retain(|entry| {
            let child = if dir.is_empty() { entry.name.clone() }
                else { format!("{dir}/{}", entry.name) };
            path_in_prefixes(&child, &self.read_prefixes)
                || (entry.is_dir && directory_in_prefixes(&child, &self.read_prefixes))
        });
        Ok(entries)
    }
    async fn delete(&self, path: &str) -> Result<(), String> {
        if !path_in_prefixes(path, &self.write_prefixes) {
            return Err(format!("needs_approval: delete outside ticket scope: {path}"));
        }
        let key = self.write_key(path, b"<delete>");
        if self.applied.lock().unwrap().contains(&key) {
            return Ok(());
        }
        self.inner.delete(path).await?;
        self.applied.lock().unwrap().insert(key);
        Ok(())
    }
}

#[cfg(test)]
mod scoped_tests {
    use super::*;

    #[test]
    fn path_prefixes_reject_traversal() {
        let prefixes = vec!["notes".to_string(), "out/deep".to_string()];
        assert!(path_in_prefixes("notes/a.txt", &prefixes));
        assert!(path_in_prefixes("out/deep/x", &prefixes));
        assert!(!path_in_prefixes("notes/../secret", &prefixes));
        assert!(!path_in_prefixes("../notes/a.txt", &prefixes));
        assert!(!path_in_prefixes("/etc/passwd", &prefixes));
        assert!(!path_in_prefixes("notes2/a.txt", &prefixes));
        assert!(!path_in_prefixes("notes\\a.txt", &prefixes));
        assert!(path_in_prefixes("anything", &["".to_string()]));
    }

    #[tokio::test]
    async fn scoped_listing_exposes_only_granted_paths_and_ancestors() {
        let inner = std::sync::Arc::new(MemFs::default());
        for path in ["docs/allowed/a.txt", "docs/other/b.txt", "docs/note.txt", "standalone.txt"] {
            inner.write(path, "fixture").await.unwrap();
        }
        let scope = |prefixes: Vec<String>| ScopedFs::new(inner.clone(), prefixes, vec![], "test".into(), vec![]);
        let scoped = scope(vec!["docs/allowed".into(), "standalone.txt".into()]);
        for root in ["", "/workspace", ".", "/workspace/"] {
            let mut names: Vec<_> = scoped.list(root).await.unwrap().into_iter().map(|entry| entry.name).collect();
            names.sort();
            assert_eq!(names, vec!["docs", "standalone.txt"]);
        }
        assert_eq!(scoped.list("docs").await.unwrap(), vec![Entry { name: "allowed".into(), is_dir: true }]);
        assert_eq!(scoped.list("docs/allowed").await.unwrap(), vec![Entry { name: "a.txt".into(), is_dir: false }]);
        assert!(scoped.list("docs/other").await.unwrap().is_empty());
        assert!(scope(vec![]).list("").await.unwrap().is_empty());
        assert!(scope(vec!["docs/../bad".into()]).list("").await.unwrap().is_empty());
        assert_eq!(scope(vec!["".into()]).list("").await.unwrap().len(), inner.list("").await.unwrap().len());
        assert!(scoped.read("docs/allowed/a.txt").await.unwrap().is_some());
        assert!(scoped.read("docs/other/b.txt").await.unwrap().is_none());
        assert!(scoped.write("standalone.txt", "new").await.is_err());
    }

    #[tokio::test]
    async fn scoped_fs_write_is_idempotent_and_bounded() {
        let inner = std::sync::Arc::new(MemFs::default());
        let fs = ScopedFs::new(
            inner.clone(),
            vec!["notes".into()],
            vec!["notes".into()],
            "ticket-1".into(),
            vec![],
        );
        fs.write("notes/a.txt", "hello").await.unwrap();
        let applied = fs.applied_writes();
        assert_eq!(applied.len(), 1);
        // Resume with the checkpoint's applied set: same write is a no-op
        // even if the underlying file was changed meanwhile.
        inner.write("notes/a.txt", "changed").await.unwrap();
        let resumed = ScopedFs::new(
            inner.clone(),
            vec!["notes".into()],
            vec!["notes".into()],
            "ticket-1".into(),
            applied,
        );
        resumed.write("notes/a.txt", "hello").await.unwrap();
        assert_eq!(inner.read("notes/a.txt").await.unwrap().as_deref(), Some("changed"));
        assert!(resumed.write("elsewhere/a.txt", "x").await.is_err());
        assert_eq!(resumed.read("elsewhere/a.txt").await.unwrap(), None);
    }
}
