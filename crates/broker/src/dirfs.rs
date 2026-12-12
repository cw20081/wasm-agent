//! Directory operations on any `FileSystemDirectoryHandle` (the OPFS root or a folder the user
//! picked with the File System Access API); both expose the same handle interface.
//!
//! Driven through `js_sys::Reflect` so no unstable `web_sys` bindings are needed. Paths use `/`;
//! every directory component is created on demand when writing. All operations are async (and
//! therefore `!Send`): wasm32 only in practice.
//!
//! `createWritable()` writes to a swap file and replaces the target on `close()`, so a crash
//! mid-write leaves the old content, not a torn file.

use js_sys::{Array, Function, Object, Promise, Reflect};
use wasm_bindgen::{JsCast, JsValue};
use wasm_bindgen_futures::JsFuture;

use crate::error::{BrokerError, describe_js_error};

/// Call `target[method](...args)`, awaiting the result if it is a Promise.
pub(crate) async fn call(
    target: &JsValue,
    method: &str,
    args: &[JsValue],
) -> Result<JsValue, JsValue> {
    let f: Function = Reflect::get(target, &JsValue::from_str(method))?
        .dyn_into()
        .map_err(|_| JsValue::from_str(&format!("{method} is not a function")))?;
    let list = Array::new();
    for a in args {
        list.push(a);
    }
    let out = Reflect::apply(&f, target, &list)?;
    match out.dyn_into::<Promise>() {
        Ok(p) => JsFuture::from(p).await,
        Err(v) => Ok(v),
    }
}

fn is_not_found(e: &JsValue) -> bool {
    Reflect::get(e, &JsValue::from_str("name"))
        .ok()
        .and_then(|n| n.as_string())
        .as_deref()
        == Some("NotFoundError")
}

pub(crate) fn storage_manager() -> Result<JsValue, BrokerError> {
    let navigator = Reflect::get(&js_sys::global(), &"navigator".into())?;
    let storage = Reflect::get(&navigator, &"storage".into())?;
    if storage.is_undefined() || storage.is_null() {
        return Err(BrokerError::Web(
            "navigator.storage is unavailable (needs a secure context)".into(),
        ));
    }
    Ok(storage)
}

fn opts_create(create: bool) -> JsValue {
    let o = Object::new();
    let _ = Reflect::set(
        &o,
        &JsValue::from_str("create"),
        &JsValue::from_bool(create),
    );
    o.into()
}

/// `"a/b/c"` -> (`["a","b"]`, `"c"`).
fn split(path: &str) -> Result<(Vec<&str>, &str), BrokerError> {
    let mut parts: Vec<&str> = path.split('/').filter(|p| !p.is_empty()).collect();
    if parts.iter().any(|p| *p == "." || *p == "..") {
        return Err(BrokerError::Web(format!("bad storage path: {path}")));
    }
    let name = parts
        .pop()
        .ok_or_else(|| BrokerError::Web("empty storage path".into()))?;
    Ok((parts, name))
}

/// Walk to a directory. `Ok(None)` = it does not exist (only when `create` is false).
async fn dir(root: &JsValue, parts: &[&str], create: bool) -> Result<Option<JsValue>, BrokerError> {
    let mut cur = root.clone();
    for part in parts {
        match call(
            &cur,
            "getDirectoryHandle",
            &[JsValue::from_str(part), opts_create(create)],
        )
        .await
        {
            Ok(next) => cur = next,
            Err(e) if !create && is_not_found(&e) => return Ok(None),
            Err(e) => return Err(BrokerError::Web(describe_js_error(&e))),
        }
    }
    Ok(Some(cur))
}

/// Read a whole file as text. `Ok(None)` = no such file.
pub async fn get(root: &JsValue, path: &str) -> Result<Option<String>, BrokerError> {
    let (parts, name) = split(path)?;
    let Some(d) = dir(root, &parts, false).await? else {
        return Ok(None);
    };
    let handle = match call(&d, "getFileHandle", &[JsValue::from_str(name)]).await {
        Ok(h) => h,
        Err(e) if is_not_found(&e) => return Ok(None),
        Err(e) => return Err(BrokerError::Web(describe_js_error(&e))),
    };
    let file = call(&handle, "getFile", &[]).await?;
    let text = call(&file, "text", &[]).await?;
    Ok(text.as_string())
}

/// Create or atomically replace a file.
/// Strict, bounded UTF-8 read for the editor. Blob.text() silently replaces
/// invalid bytes and would corrupt a binary file on save.
pub async fn text_file(
    root: &JsValue,
    path: &str,
    limit: usize,
) -> Result<Option<crate::text_file::TextFile>, BrokerError> {
    let (parts, name) = split(path)?;
    let Some(d) = dir(root, &parts, false).await? else {
        return Ok(None);
    };
    let handle = match call(&d, "getFileHandle", &[JsValue::from_str(name)]).await {
        Ok(h) => h,
        Err(e) if is_not_found(&e) => return Ok(None),
        Err(e) => return Err(BrokerError::Web(describe_js_error(&e))),
    };
    let file = call(&handle, "getFile", &[]).await?;
    let size = Reflect::get(&file, &"size".into())?
        .as_f64()
        .unwrap_or(f64::INFINITY);
    if size > limit as f64 {
        return Err(BrokerError::Agent("ui.editor.too_large".into()));
    }
    let bytes = js_sys::Uint8Array::new(&call(&file, "arrayBuffer", &[]).await?).to_vec();
    Ok(Some(crate::text_file::decode(&bytes)?))
}

/// Read a whole file as raw bytes, bounded by `limit` (editor download of
/// binary documents). `Ok(None)` = no such file.
pub async fn get_bytes(
    root: &JsValue,
    path: &str,
    limit: usize,
) -> Result<Option<Vec<u8>>, BrokerError> {
    let (parts, name) = split(path)?;
    let Some(d) = dir(root, &parts, false).await? else {
        return Ok(None);
    };
    let handle = match call(&d, "getFileHandle", &[JsValue::from_str(name)]).await {
        Ok(h) => h,
        Err(e) if is_not_found(&e) => return Ok(None),
        Err(e) => return Err(BrokerError::Web(describe_js_error(&e))),
    };
    let file = call(&handle, "getFile", &[]).await?;
    let size = Reflect::get(&file, &"size".into())?
        .as_f64()
        .unwrap_or(f64::INFINITY);
    if size > limit as f64 {
        return Err(BrokerError::Agent("ui.editor.too_large".into()));
    }
    Ok(Some(
        js_sys::Uint8Array::new(&call(&file, "arrayBuffer", &[]).await?).to_vec(),
    ))
}

pub async fn put(root: &JsValue, path: &str, contents: &str) -> Result<(), BrokerError> {
    let (parts, name) = split(path)?;
    let d = dir(root, &parts, true)
        .await?
        .expect("create=true always yields a directory");
    let handle = call(
        &d,
        "getFileHandle",
        &[JsValue::from_str(name), opts_create(true)],
    )
    .await?;
    let writable = call(&handle, "createWritable", &[]).await?;
    let written = async {
        call(&writable, "write", &[JsValue::from_str(contents)]).await?;
        call(&writable, "close", &[]).await
    }
    .await;
    if let Err(e) = written {
        let _ = call(&writable, "abort", &[]).await; // drop the swap file, keep the old content
        return Err(BrokerError::Web(describe_js_error(&e)));
    }
    Ok(())
}

/// Create or atomically replace a file with raw bytes (uploads: images, PDFs, …).
pub async fn put_bytes(root: &JsValue, path: &str, bytes: &[u8]) -> Result<(), BrokerError> {
    let (parts, name) = split(path)?;
    let d = dir(root, &parts, true)
        .await?
        .expect("create=true always yields a directory");
    let handle = call(
        &d,
        "getFileHandle",
        &[JsValue::from_str(name), opts_create(true)],
    )
    .await?;
    let writable = call(&handle, "createWritable", &[]).await?;
    let written = async {
        call(
            &writable,
            "write",
            &[js_sys::Uint8Array::from(bytes).into()],
        )
        .await?;
        call(&writable, "close", &[]).await
    }
    .await;
    if let Err(e) = written {
        let _ = call(&writable, "abort", &[]).await;
        return Err(BrokerError::Web(describe_js_error(&e)));
    }
    Ok(())
}

/// Delete a file (not an error if it is already gone).
pub async fn delete(root: &JsValue, path: &str) -> Result<(), BrokerError> {
    let (parts, name) = split(path)?;
    let Some(d) = dir(root, &parts, false).await? else {
        return Ok(());
    };
    match call(&d, "removeEntry", &[JsValue::from_str(name)]).await {
        Ok(_) => Ok(()),
        Err(e) if is_not_found(&e) => Ok(()),
        Err(e) => Err(BrokerError::Web(describe_js_error(&e))),
    }
}

/// Files and sub-directories directly inside `dir_path` as `(name, is_dir)`.
pub async fn list_entries(
    root: &JsValue,
    dir_path: &str,
) -> Result<Vec<(String, bool)>, BrokerError> {
    let parts: Vec<&str> = dir_path.split('/').filter(|p| !p.is_empty()).collect();
    let Some(d) = dir(root, &parts, false).await? else {
        return Ok(Vec::new());
    };
    let iter = call(&d, "values", &[]).await?;
    let mut names = Vec::new();
    loop {
        let step = call(&iter, "next", &[]).await?;
        if Reflect::get(&step, &JsValue::from_str("done"))?
            .as_bool()
            .unwrap_or(true)
        {
            break;
        }
        let entry = Reflect::get(&step, &JsValue::from_str("value"))?;
        let kind = Reflect::get(&entry, &JsValue::from_str("kind"))?.as_string();
        let is_dir = kind.as_deref() == Some("directory");
        if is_dir || kind.as_deref() == Some("file") {
            if let Some(n) = Reflect::get(&entry, &JsValue::from_str("name"))?.as_string() {
                names.push((n, is_dir));
            }
        }
    }
    Ok(names)
}

#[cfg(test)]
mod tests {
    use super::split;

    #[test]
    fn split_separates_directories_from_the_file_name() {
        assert_eq!(split("a/b/c").unwrap(), (vec!["a", "b"], "c"));
        assert_eq!(split("/a//b/").unwrap(), (vec!["a"], "b"));
        assert_eq!(split("file").unwrap(), (vec![], "file"));
    }

    #[test]
    fn split_rejects_traversal_and_empty_paths() {
        assert!(split("a/../b").is_err());
        assert!(split("./a").is_err());
        assert!(split("").is_err());
        assert!(split("///").is_err());
    }
}
