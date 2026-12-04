//! A tiny IndexedDB key-value store, only used to keep `FileSystemDirectoryHandle`s: they can be
//! structured-cloned into IndexedDB but cannot be serialised anywhere else.
//!
//! IndexedDB is callback based; each request is turned into a Promise by assigning one-shot Rust
//! closures to `onsuccess` / `onerror`, so no JavaScript is involved.

use js_sys::{Function, Promise, Reflect};
use wasm_bindgen::{JsCast, JsValue, closure::Closure};
use wasm_bindgen_futures::JsFuture;

use crate::error::{BrokerError, describe_js_error};

const DB_NAME: &str = "wasm-agent";
const STORE: &str = "handles";

fn s(v: &str) -> JsValue {
    JsValue::from_str(v)
}

fn call(target: &JsValue, method: &str, args: &[JsValue]) -> Result<JsValue, BrokerError> {
    let f: Function = Reflect::get(target, &s(method))?
        .dyn_into()
        .map_err(|_| BrokerError::Web(format!("IndexedDB: {method} is missing")))?;
    let list = js_sys::Array::new();
    for a in args {
        list.push(a);
    }
    Ok(Reflect::apply(&f, target, &list)?)
}

/// Resolve when `target[ok_event]` fires, reject on `onerror` / `onabort`.
async fn wait(target: &JsValue, ok_event: &str) -> Result<(), BrokerError> {
    let promise = Promise::new(&mut |resolve: Function, reject: Function| {
        let on_ok = Closure::once_into_js(move |_e: JsValue| {
            let _ = resolve.call0(&JsValue::NULL);
        });
        let on_err = Closure::once_into_js(move |e: JsValue| {
            let _ = reject.call1(&JsValue::NULL, &e);
        });
        let _ = Reflect::set(target, &s(ok_event), &on_ok);
        let _ = Reflect::set(target, &s("onerror"), &on_err);
        let _ = Reflect::set(target, &s("onabort"), &on_err);
    });
    JsFuture::from(promise)
        .await
        .map(|_| ())
        .map_err(|e| BrokerError::Web(describe_js_error(&e)))
}

async fn open() -> Result<JsValue, BrokerError> {
    let window = web_sys::window().ok_or_else(|| BrokerError::Web("no window object".into()))?;
    let factory = Reflect::get(&window, &s("indexedDB"))?;
    if factory.is_undefined() || factory.is_null() {
        return Err(BrokerError::Web("IndexedDB is unavailable".into()));
    }
    let req = call(&factory, "open", &[s(DB_NAME), JsValue::from_f64(1.0)])?;
    let upgrade = Closure::once_into_js(move |e: JsValue| {
        if let Ok(db) = Reflect::get(&e, &s("target")).and_then(|t| Reflect::get(&t, &s("result")))
        {
            let _ = call(&db, "createObjectStore", &[s(STORE)]);
        }
    });
    Reflect::set(&req, &s("onupgradeneeded"), &upgrade)?;
    wait(&req, "onsuccess").await?;
    Ok(Reflect::get(&req, &s("result"))?)
}

async fn run(
    mode: &str,
    op: impl FnOnce(&JsValue) -> Result<JsValue, BrokerError>,
) -> Result<JsValue, BrokerError> {
    let db = open().await?;
    let tx = call(&db, "transaction", &[s(STORE), s(mode)])?;
    let store = call(&tx, "objectStore", &[s(STORE)])?;
    let req = op(&store)?;
    // `put`/`delete`: the transaction completing means it is durable. `get`: the request result.
    let result = if mode == "readonly" {
        wait(&req, "onsuccess").await?;
        Reflect::get(&req, &s("result"))?
    } else {
        wait(&tx, "oncomplete").await?;
        JsValue::UNDEFINED
    };
    let _ = call(&db, "close", &[]);
    Ok(result)
}

pub async fn put(key: &str, value: &JsValue) -> Result<(), BrokerError> {
    run("readwrite", |store| {
        call(store, "put", &[value.clone(), s(key)])
    })
    .await
    .map(|_| ())
}

pub async fn get(key: &str) -> Result<Option<JsValue>, BrokerError> {
    let v = run("readonly", |store| call(store, "get", &[s(key)])).await?;
    Ok((!v.is_undefined() && !v.is_null()).then_some(v))
}

pub async fn delete(key: &str) -> Result<(), BrokerError> {
    run("readwrite", |store| call(store, "delete", &[s(key)]))
        .await
        .map(|_| ())
}
