//! File System Access API: a folder on the user's real disk (Chromium only).
//!
//! `showDirectoryPicker` needs a user gesture ("transient activation"), and an `async fn` does not
//! run until it is first polled, which can be too late. So [`pick`] and
//! [`DirHandle::request_permission`] are plain functions that call into the browser *immediately*
//! and return a future for the answer: call them straight from the click handler, then await.
//!
//! A [`DirHandle`] can be stored in IndexedDB (see [`crate::idb`]) but permission is not kept
//! across page loads: after a reload `permission()` is usually "prompt" and the user has to
//! click once to grant it again.

use std::future::Future;

use js_sys::{Function, Object, Promise, Reflect};
use wasm_bindgen::{JsCast, JsValue};
use wasm_bindgen_futures::JsFuture;

use crate::dirfs;
use crate::error::{BrokerError, describe_js_error};

fn mode_options() -> JsValue {
    let o = Object::new();
    let _ = Reflect::set(
        &o,
        &JsValue::from_str("mode"),
        &JsValue::from_str("readwrite"),
    );
    o.into()
}

fn is_abort(e: &JsValue) -> bool {
    Reflect::get(e, &JsValue::from_str("name"))
        .ok()
        .and_then(|n| n.as_string())
        .as_deref()
        == Some("AbortError")
}

/// Does this browser have `showDirectoryPicker`? (Chrome, Edge, Opera; not Firefox/Safari.)
pub fn supported() -> bool {
    web_sys::window()
        .and_then(|w| Reflect::get(&w, &JsValue::from_str("showDirectoryPicker")).ok())
        .is_some_and(|f| f.is_function())
}

/// A directory the user granted access to.
#[derive(Clone)]
pub struct DirHandle(pub(crate) JsValue);

impl DirHandle {
    /// Rebuild from a value read back out of IndexedDB.
    pub fn from_js(v: JsValue) -> Option<Self> {
        let kind = Reflect::get(&v, &JsValue::from_str("kind"))
            .ok()?
            .as_string()?;
        (kind == "directory").then_some(Self(v))
    }

    pub fn as_js(&self) -> &JsValue {
        &self.0
    }

    pub fn name(&self) -> String {
        Reflect::get(&self.0, &JsValue::from_str("name"))
            .ok()
            .and_then(|n| n.as_string())
            .unwrap_or_default()
    }

    /// `true` if read/write access is currently granted (no prompt is shown).
    pub async fn has_permission(&self) -> bool {
        dirfs::call(&self.0, "queryPermission", &[mode_options()])
            .await
            .ok()
            .and_then(|v| v.as_string())
            .as_deref()
            == Some("granted")
    }

    /// Ask for read/write access again. Call it directly from a click handler (see module docs).
    pub fn request_permission(
        &self,
    ) -> Result<impl Future<Output = Result<bool, BrokerError>> + use<>, BrokerError> {
        let f: Function = Reflect::get(&self.0, &JsValue::from_str("requestPermission"))?
            .dyn_into()
            .map_err(|_| BrokerError::Web("requestPermission is unavailable".into()))?;
        let promise: Promise = f
            .call1(&self.0, &mode_options())?
            .dyn_into()
            .map_err(|_| BrokerError::Web("requestPermission did not return a Promise".into()))?;
        Ok(async move {
            let v = JsFuture::from(promise)
                .await
                .map_err(|e| BrokerError::Web(describe_js_error(&e)))?;
            Ok(v.as_string().as_deref() == Some("granted"))
        })
    }

    pub async fn get(&self, path: &str) -> Result<Option<String>, BrokerError> {
        dirfs::get(&self.0, path).await
    }
    pub async fn get_bytes(
        &self,
        path: &str,
        limit: usize,
    ) -> Result<Option<Vec<u8>>, BrokerError> {
        dirfs::get_bytes(&self.0, path, limit).await
    }
    pub async fn get_limited(&self, path: &str, limit: usize) -> Result<Option<String>, BrokerError> {
        dirfs::get_limited(&self.0, path, limit).await
    }
    pub async fn put(&self, path: &str, contents: &str) -> Result<(), BrokerError> {
        dirfs::put(&self.0, path, contents).await
    }
    pub async fn put_bytes(&self, path: &str, bytes: &[u8]) -> Result<(), BrokerError> {
        dirfs::put_bytes(&self.0, path, bytes).await
    }
    pub async fn delete(&self, path: &str) -> Result<(), BrokerError> {
        dirfs::delete(&self.0, path).await
    }
    pub async fn list_entries(&self, dir_path: &str) -> Result<Vec<(String, bool)>, BrokerError> {
        dirfs::list_entries(&self.0, dir_path).await
    }
}

/// Open the folder picker. Must be called from a user gesture; the picker call happens now, the
/// returned future resolves when the user chooses (`Ok(None)` = they cancelled).
pub fn pick()
-> Result<impl Future<Output = Result<Option<DirHandle>, BrokerError>> + use<>, BrokerError> {
    let window = web_sys::window().ok_or_else(|| BrokerError::Web("no window object".into()))?;
    let f: Function = Reflect::get(&window, &JsValue::from_str("showDirectoryPicker"))?
        .dyn_into()
        .map_err(|_| {
            BrokerError::Web("這個瀏覽器不支援選擇本機資料夾（請使用 Chrome 或 Edge）".into())
        })?;
    let promise: Promise = f
        .call1(&window, &mode_options())?
        .dyn_into()
        .map_err(|_| BrokerError::Web("showDirectoryPicker did not return a Promise".into()))?;
    Ok(async move {
        match JsFuture::from(promise).await {
            Ok(h) => Ok(DirHandle::from_js(h)),
            Err(e) if is_abort(&e) => Ok(None),
            Err(e) => Err(BrokerError::Web(describe_js_error(&e))),
        }
    })
}
