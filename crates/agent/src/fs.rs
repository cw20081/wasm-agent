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
    fn read_only(&self) -> bool {
        true
    }
    async fn read(&self, path: &str) -> Result<Option<String>, String> {
        self.0.read(path).await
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
    let raw = raw
        .strip_prefix("/workspace/")
        .or_else(|| (raw == "/workspace").then_some(""))
        .unwrap_or(raw);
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
}

#[cfg_attr(not(target_arch = "wasm32"), async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait(?Send))]
impl Fs for MemFs {
    async fn read(&self, path: &str) -> Result<Option<String>, String> {
        Ok(self.files.lock().unwrap().get(path).cloned())
    }
    async fn write(&self, path: &str, content: &str) -> Result<(), String> {
        self.files
            .lock()
            .unwrap()
            .insert(path.to_owned(), content.to_owned());
        Ok(())
    }
    async fn write_bytes(&self, path: &str, bytes: &[u8]) -> Result<(), String> {
        self.write(path, &String::from_utf8_lossy(bytes)).await
    }
    async fn list(&self, dir: &str) -> Result<Vec<Entry>, String> {
        let prefix = if dir.is_empty() {
            String::new()
        } else {
            format!("{dir}/")
        };
        let mut out: Vec<Entry> = Vec::new();
        for key in self.files.lock().unwrap().keys() {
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
    async fn read(&self, path: &str) -> Result<Option<String>, String> {
        broker::opfs::get(&format!("{WORKSPACE}{path}"))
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
    async fn read(&self, path: &str) -> Result<Option<String>, String> {
        self.0.get(path).await.map_err(|e| e.to_string())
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
        assert_eq!(clean_path("/a//b/./c").unwrap(), "a/b/c");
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
