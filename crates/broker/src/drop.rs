//! Drag-and-drop of files and folders onto the page.
//!
//! gpui_web only calls `preventDefault` on drag events and never forwards the dropped files, so we
//! listen on `window` ourselves (events bubble up from GPUI's canvas). The browser invalidates the
//! `DataTransfer` as soon as the `drop` handler returns, so everything that must be read
//! synchronously (`getAsFile`, the promise from `getAsFileSystemHandle`) is captured inside the
//! handler; the slow part (walking folders, reading bytes) happens later in [`DroppedItem::list`]
//! and [`UploadFile::bytes`].
//!
//! Folders need `getAsFileSystemHandle` (Chromium). Elsewhere only plain files are supported.

use std::{cell::Cell, rc::Rc};

use js_sys::{Function, Promise, Reflect, Uint8Array};
use wasm_bindgen::{JsCast, JsValue, closure::Closure};
use wasm_bindgen_futures::JsFuture;

use crate::dirfs::call;
use crate::error::{BrokerError, describe_js_error};

/// Per-file cap: the whole file is held in memory while it is written.
pub const MAX_FILE_BYTES: f64 = 50.0 * 1024.0 * 1024.0;
pub const MAX_FILES: usize = 500;
const MAX_DEPTH: usize = 8;

#[derive(Debug)]
pub enum DropEvent {
    /// Files are being dragged over the page.
    Enter,
    /// They left again (or were dropped).
    Leave,
    Drop(Vec<DroppedItem>),
}

/// One top-level thing the user dropped (a file or a folder).
#[derive(Debug)]
pub struct DroppedItem {
    name: String,
    file: Option<JsValue>,
    handle: Option<Promise>,
}

/// A file ready to be read: where it goes (relative path) and the browser `File`.
pub struct UploadFile {
    pub path: String,
    pub size: f64,
    file: JsValue,
}

impl UploadFile {
    pub async fn bytes(&self) -> Result<Vec<u8>, BrokerError> {
        if self.size > MAX_FILE_BYTES {
            return Err(BrokerError::Web(format!(
                "{} 太大（{:.1} MB，上限 {:.0} MB）",
                self.path,
                self.size / 1048576.0,
                MAX_FILE_BYTES / 1048576.0
            )));
        }
        let buf = call(&self.file, "arrayBuffer", &[]).await?;
        Ok(Uint8Array::new(&buf).to_vec())
    }
}

fn get(o: &JsValue, k: &str) -> JsValue {
    Reflect::get(o, &JsValue::from_str(k)).unwrap_or(JsValue::UNDEFINED)
}
fn string(o: &JsValue, k: &str) -> String {
    get(o, k).as_string().unwrap_or_default()
}

impl DroppedItem {
    pub fn name(&self) -> &str {
        &self.name
    }

    /// Every file under this item (a folder is walked recursively), with paths relative to the
    /// drop target and prefixed by the item's own name for folders.
    pub async fn list(self) -> Result<Vec<UploadFile>, BrokerError> {
        let handle = match self.handle {
            Some(p) => JsFuture::from(p)
                .await
                .ok()
                .filter(|h| !h.is_null() && !h.is_undefined()),
            None => None,
        };
        if let Some(h) = &handle {
            if string(h, "kind") == "directory" {
                let mut out = Vec::new();
                walk(h.clone(), self.name.clone(), 0, &mut out).await?;
                return Ok(out);
            }
        }
        let file = self.file.ok_or_else(|| {
            BrokerError::Web(format!(
                "無法讀取「{}」（這個瀏覽器不支援拖放資料夾，請改用 Chrome 或 Edge）",
                self.name
            ))
        })?;
        if string(&file, "type").is_empty()
            && get(&file, "size").as_f64() == Some(0.0)
            && handle.is_none()
        {
            // A folder dragged into a browser without getAsFileSystemHandle looks like an empty file.
            return Err(BrokerError::Web(format!(
                "無法上傳「{}」：這個瀏覽器不支援拖放資料夾",
                self.name
            )));
        }
        Ok(vec![UploadFile {
            path: self.name,
            size: get(&file, "size").as_f64().unwrap_or(0.0),
            file,
        }])
    }
}

async fn walk(
    dir: JsValue,
    prefix: String,
    depth: usize,
    out: &mut Vec<UploadFile>,
) -> Result<(), BrokerError> {
    if depth > MAX_DEPTH {
        return Ok(());
    }
    let iter = call(&dir, "values", &[]).await?;
    loop {
        let step = call(&iter, "next", &[]).await?;
        if get(&step, "done").as_bool().unwrap_or(true) {
            break;
        }
        let entry = get(&step, "value");
        let path = format!("{prefix}/{}", string(&entry, "name"));
        match string(&entry, "kind").as_str() {
            "directory" => Box::pin(walk(entry, path, depth + 1, out)).await?,
            "file" => {
                if out.len() >= MAX_FILES {
                    return Err(BrokerError::Web(format!("一次最多上傳 {MAX_FILES} 個檔案")));
                }
                let file = call(&entry, "getFile", &[]).await?;
                out.push(UploadFile {
                    size: get(&file, "size").as_f64().unwrap_or(0.0),
                    path,
                    file,
                });
            }
            _ => {}
        }
    }
    Ok(())
}

fn carries_files(event: &JsValue) -> bool {
    let types = get(&get(event, "dataTransfer"), "types");
    js_sys::Array::from(&types)
        .iter()
        .any(|t| t.as_string().as_deref() == Some("Files"))
}

/// Capture what the `drop` event carries. Must run inside the event handler.
fn capture(event: &JsValue) -> Vec<DroppedItem> {
    let items = get(&get(event, "dataTransfer"), "items");
    let n = get(&items, "length").as_f64().unwrap_or(0.0) as u32;
    let mut out = Vec::new();
    for i in 0..n {
        let Ok(item) = Reflect::get_u32(&items, i) else {
            continue;
        };
        if string(&item, "kind") != "file" {
            continue;
        }
        let file = call_sync(&item, "getAsFile").filter(|f| !f.is_null());
        let handle =
            call_sync(&item, "getAsFileSystemHandle").and_then(|p| p.dyn_into::<Promise>().ok());
        let name = file.as_ref().map(|f| string(f, "name")).unwrap_or_default();
        out.push(DroppedItem { name, file, handle });
    }
    out
}

fn call_sync(target: &JsValue, method: &str) -> Option<JsValue> {
    let f: Function = Reflect::get(target, &JsValue::from_str(method))
        .ok()?
        .dyn_into()
        .ok()?;
    f.call0(target).ok()
}

type WindowHandler = (&'static str, Closure<dyn FnMut(JsValue)>);

/// Keeps the window listeners alive; dropping it removes them.
pub struct DropListener {
    handlers: Vec<WindowHandler>,
}

impl Drop for DropListener {
    fn drop(&mut self) {
        if let Some(w) = web_sys::window() {
            for (name, c) in &self.handlers {
                let _ = w.remove_event_listener_with_callback(name, c.as_ref().unchecked_ref());
            }
        }
    }
}

/// Start listening for files dragged onto the page.
pub fn listen(on_event: impl Fn(DropEvent) + 'static) -> Result<DropListener, BrokerError> {
    let window = web_sys::window().ok_or_else(|| BrokerError::Web("no window object".into()))?;
    let on_event = Rc::new(on_event);
    let depth = Rc::new(Cell::new(0i32));
    let mut listener = DropListener {
        handlers: Vec::new(),
    };

    let mut add = |name: &'static str, f: Box<dyn FnMut(JsValue)>| -> Result<(), BrokerError> {
        let c = Closure::wrap(f);
        window
            .add_event_listener_with_callback(name, c.as_ref().unchecked_ref())
            .map_err(|e| BrokerError::Web(describe_js_error(&e)))?;
        listener.handlers.push((name, c));
        Ok(())
    };

    add("dragenter", {
        let (on, depth) = (on_event.clone(), depth.clone());
        Box::new(move |e| {
            if !carries_files(&e) {
                return;
            }
            depth.set(depth.get() + 1);
            if depth.get() == 1 {
                on(DropEvent::Enter);
            }
        })
    })?;
    add(
        "dragover",
        Box::new(|e: JsValue| {
            if carries_files(&e) {
                let _ = call_sync(&e, "preventDefault");
            }
        }),
    )?;
    add("dragleave", {
        let (on, depth) = (on_event.clone(), depth.clone());
        Box::new(move |e| {
            if !carries_files(&e) {
                return;
            }
            depth.set((depth.get() - 1).max(0));
            if depth.get() == 0 {
                on(DropEvent::Leave);
            }
        })
    })?;
    add("drop", {
        let (on, depth) = (on_event, depth);
        Box::new(move |e| {
            if !carries_files(&e) {
                return;
            }
            let _ = call_sync(&e, "preventDefault");
            depth.set(0);
            let items = capture(&e);
            on(DropEvent::Leave);
            if !items.is_empty() {
                on(DropEvent::Drop(items));
            }
        })
    })?;
    Ok(listener)
}
