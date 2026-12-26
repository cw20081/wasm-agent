//! Origin Private File System (OPFS): real files in the browser's private storage.
//!
//! Thin wrapper over [`crate::dirfs`] rooted at `navigator.storage.getDirectory()`. Callers store
//! only ciphertext here (the agent's workspace under `wasm-agent/workspace/` is the exception).

use wasm_bindgen::JsValue;

use crate::dirfs;
use crate::error::BrokerError;

async fn root() -> Result<JsValue, BrokerError> {
    Ok(dirfs::call(&dirfs::storage_manager()?, "getDirectory", &[]).await?)
}

/// Read a whole file as text. `Ok(None)` = no such file.
pub async fn get(path: &str) -> Result<Option<String>, BrokerError> {
    dirfs::get(&root().await?, path).await
}

pub async fn get_limited(path: &str, limit: usize) -> Result<Option<String>, BrokerError> {
    dirfs::get_limited(&root().await?, path, limit).await
}

pub async fn text_file(
    path: &str,
    limit: usize,
) -> Result<Option<crate::text_file::TextFile>, BrokerError> {
    dirfs::text_file(&root().await?, path, limit).await
}

/// Read a whole file as raw bytes, bounded by `limit`.
pub async fn get_bytes(path: &str, limit: usize) -> Result<Option<Vec<u8>>, BrokerError> {
    dirfs::get_bytes(&root().await?, path, limit).await
}

/// Create or atomically replace a file.
pub async fn put(path: &str, contents: &str) -> Result<(), BrokerError> {
    dirfs::put(&root().await?, path, contents).await
}

/// Create or atomically replace a file with raw bytes.
pub async fn put_bytes(path: &str, bytes: &[u8]) -> Result<(), BrokerError> {
    dirfs::put_bytes(&root().await?, path, bytes).await
}

/// Delete a file (not an error if it is already gone).
pub async fn delete(path: &str) -> Result<(), BrokerError> {
    dirfs::delete(&root().await?, path).await
}

/// Names of the files directly inside `dir_path` (empty if the directory does not exist).
pub async fn list(dir_path: &str) -> Result<Vec<String>, BrokerError> {
    Ok(list_entries(dir_path)
        .await?
        .into_iter()
        .filter(|(_, d)| !d)
        .map(|(n, _)| n)
        .collect())
}

/// Files and sub-directories directly inside `dir_path` as `(name, is_dir)`.
pub async fn list_entries(dir_path: &str) -> Result<Vec<(String, bool)>, BrokerError> {
    dirfs::list_entries(&root().await?, dir_path).await
}

/// Ask the browser not to evict this origin's storage when space runs low. Returns whether
/// storage is now persistent (Chromium decides silently from engagement signals; Firefox prompts).
pub async fn request_persistent() -> bool {
    let Ok(storage) = dirfs::storage_manager() else {
        return false;
    };
    if let Ok(v) = dirfs::call(&storage, "persisted", &[]).await {
        if v.as_bool() == Some(true) {
            return true;
        }
    }
    dirfs::call(&storage, "persist", &[])
        .await
        .ok()
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
}
