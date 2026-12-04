//! ACP HTTP/SSE transport in WASM. web-sys is only the browser API binding.
use crate::sse::Parser;
use agent_wire::peer::Peer;
use futures::{StreamExt, channel::mpsc};
use serde_json::{Value, json};
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    rc::{Rc, Weak},
};
use wasm_bindgen::{JsCast, JsValue};
use wasm_bindgen_futures::{JsFuture, spawn_local};
use web_sys::{
    AbortController, Headers, ReferrerPolicy, Request, RequestCache, RequestCredentials,
    RequestInit, RequestMode, RequestRedirect, Response,
};
use zeroize::{Zeroize, Zeroizing};

pub fn trace(method: &str, status: &str) {
    web_sys::console::info_1(&format!("[ACP] {method} {status}").into());
}
fn id(v: &Value) -> String {
    v.as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| v.to_string())
}
fn browser_error(_: JsValue) -> String {
    "Browser network request failed".into()
}
struct Pending {
    method: String,
    phase: RefCell<String>,
    started: f64,
    controller: RefCell<Option<AbortController>>,
}
struct Stream {
    controller: AbortController,
    detached: Cell<bool>,
    bytes: Cell<usize>,
    chunks: Cell<usize>,
    parser: RefCell<Parser>,
}
struct Registration<'a>(&'a RemoteHttp, u64);
impl Drop for Registration<'_> {
    fn drop(&mut self) {
        self.0.controllers.borrow_mut().remove(&self.1);
    }
}
pub struct RemoteHttp {
    endpoint: String,
    secret: RefCell<Zeroizing<String>>,
    connection: RefCell<String>,
    closed: Cell<bool>,
    peer: RefCell<Weak<Peer>>,
    queue: mpsc::UnboundedSender<Value>,
    pending: RefCell<HashMap<String, Rc<Pending>>>,
    streams: RefCell<HashMap<String, Rc<Stream>>>,
    controllers: RefCell<HashMap<u64, AbortController>>,
    next: Cell<u64>,
}
impl RemoteHttp {
    pub fn new(endpoint: &str, secret: &str) -> Result<Rc<Self>, String> {
        if secret.contains(['\r', '\n']) {
            return Err("Invalid remote ACP credential".into());
        }
        let (tx, mut rx) = mpsc::unbounded();
        let this = Rc::new(Self {
            endpoint: endpoint.into(),
            secret: RefCell::new(Zeroizing::new(secret.into())),
            connection: RefCell::new(String::new()),
            closed: Cell::new(false),
            peer: RefCell::new(Weak::new()),
            queue: tx,
            pending: RefCell::new(HashMap::new()),
            streams: RefCell::new(HashMap::new()),
            controllers: RefCell::new(HashMap::new()),
            next: Cell::new(0),
        });
        let weak = Rc::downgrade(&this);
        spawn_local(async move {
            while let Some(frame) = rx.next().await {
                let Some(t) = weak.upgrade() else { break };
                t.run(frame).await;
            }
        });
        Ok(this)
    }
    pub fn attach(&self, p: &Rc<Peer>) {
        *self.peer.borrow_mut() = Rc::downgrade(p);
    }
    pub fn post(self: &Rc<Self>, raw: &str) -> Result<(), String> {
        if self.closed.get() {
            return Err("Remote connection closed".into());
        }
        if raw.len() > 16 * 1024 * 1024 {
            return Err("ACP POST exceeds 16 MiB".into());
        }
        let v: Value = serde_json::from_str(raw).map_err(|_| "Invalid ACP JSON")?;
        let method = v["method"].as_str().unwrap_or("");
        if method == "_wasm_agent/rpc/cancel" {
            let key = id(&v["params"]["id"]);
            let old = self.pending.borrow_mut().remove(&key);
            if let Some(old) = old {
                if let Some(c) = old.controller.borrow().as_ref() {
                    c.abort();
                }
            }
            return Ok(());
        }
        if method.starts_with("_wasm_agent/") {
            return Ok(());
        }
        if v.get("id").is_some() && !method.is_empty() {
            let key = id(&v["id"]);
            trace("request", &format!("{key} {method}"));
            self.pending.borrow_mut().insert(
                key,
                Rc::new(Pending {
                    method: method.into(),
                    phase: RefCell::new("queued".into()),
                    started: js_sys::Date::now(),
                    controller: RefCell::new(None),
                }),
            );
        }
        if method.is_empty() || method == "session/cancel" {
            let this = self.clone();
            spawn_local(async move {
                this.run(v).await;
            });
            Ok(())
        } else {
            self.queue
                .unbounded_send(v)
                .map_err(|_| "ACP queue closed".into())
        }
    }
    async fn run(self: &Rc<Self>, v: Value) {
        let key = v.get("id").map(id);
        let tracked = v.get("method").is_some() && key.is_some();
        if tracked && !self.pending.borrow().contains_key(key.as_ref().unwrap()) {
            return;
        }
        if let Err(e) = self.send(v).await {
            if !self.closed.get()
                && (!tracked || self.pending.borrow().contains_key(key.as_ref().unwrap()))
            {
                self.fail(&e);
            }
        }
    }
    async fn fetch(
        &self,
        method: &str,
        session: &str,
        body: Option<&str>,
        controller: &AbortController,
    ) -> Result<(Response, u64), String> {
        broker::authorize_network(&self.endpoint).await.map_err(|e| e.to_string())?;
        if self.closed.get() {
            return Err("Remote connection closed".into());
        }
        let headers = Headers::new().map_err(browser_error)?;
        let secret = self.secret.borrow();
        if secret.starts_with("Bearer ") {
            headers
                .set("Authorization", &secret)
                .map_err(browser_error)?;
        } else if !secret.is_empty() {
            headers
                .set("X-Secret-Key", &secret)
                .map_err(browser_error)?;
        }
        drop(secret);
        headers
            .set(
                "Accept",
                if method == "GET" {
                    "text/event-stream"
                } else if self.connection.borrow().is_empty() {
                    "application/json, text/event-stream"
                } else {
                    "application/json"
                },
            )
            .map_err(browser_error)?;
        if !self.connection.borrow().is_empty() {
            headers
                .set("Acp-Connection-Id", &self.connection.borrow())
                .map_err(browser_error)?;
        }
        if !session.is_empty() {
            headers
                .set("Acp-Session-Id", session)
                .map_err(browser_error)?;
        }
        let options = RequestInit::new();
        options.set_method(method);
        options.set_headers(&headers);
        options.set_mode(RequestMode::Cors);
        options.set_credentials(RequestCredentials::Omit);
        options.set_cache(RequestCache::NoStore);
        options.set_redirect(RequestRedirect::Error);
        options.set_referrer_policy(ReferrerPolicy::NoReferrer);
        options.set_signal(Some(&controller.signal()));
        if let Some(body) = body {
            headers
                .set("Content-Type", "application/json")
                .map_err(browser_error)?;
            options.set_headers(&headers);
            options.set_body(&JsValue::from_str(body));
        }
        let request =
            Request::new_with_str_and_init(&self.endpoint, &options).map_err(browser_error)?;
        let n = self.next.get() + 1;
        self.next.set(n);
        self.controllers.borrow_mut().insert(n, controller.clone());
        let global = js_sys::global();
        let fetch: js_sys::Function = js_sys::Reflect::get(&global, &"fetch".into())
            .and_then(JsCast::dyn_into)
            .map_err(browser_error)?;
        let promise: js_sys::Promise = fetch
            .call1(&global, &request)
            .and_then(JsCast::dyn_into)
            .map_err(browser_error)?;
        let work = std::pin::pin!(JsFuture::from(promise));
        let timeout = std::pin::pin!(gloo_timers::future::TimeoutFuture::new(
            if method == "GET" { 120000 } else { 30000 }
        ));
        let result = match futures::future::select(work, timeout).await {
            futures::future::Either::Left((result, _)) => result
                .map_err(browser_error)
                .and_then(|v| v.dyn_into::<Response>().map_err(browser_error)),
            futures::future::Either::Right(_) => {
                controller.abort();
                Err(format!("Remote timeout: ACP {method}"))
            }
        };
        match result {
            Ok(response) if response.ok() => Ok((response, n)),
            Ok(response) => {
                self.controllers.borrow_mut().remove(&n);
                Err(format!("Remote ACP HTTP {}", response.status()))
            }
            Err(e) => {
                self.controllers.borrow_mut().remove(&n);
                Err(e)
            }
        }
    }
    async fn send(self: &Rc<Self>, v: Value) -> Result<(), String> {
        let method = v["method"].as_str().unwrap_or("");
        let init = method == "initialize";
        let session = v["params"]["sessionId"].as_str().unwrap_or("");
        if !init && !session.is_empty() && !self.connection.borrow().is_empty() {
            self.stream(session)?;
        }
        let key = v.get("id").map(id);
        let controller = AbortController::new().map_err(browser_error)?;
        if !method.is_empty() {
            if let Some(key) = &key {
                if let Some(p) = self.pending.borrow().get(key) {
                    *p.phase.borrow_mut() = "HTTP pending".into();
                    *p.controller.borrow_mut() = Some(controller.clone());
                }
                trace("POST start", &format!("{key} {method}"));
            }
        }
        let raw = v.to_string();
        let (response, n) = self.fetch("POST", session, Some(&raw), &controller).await?;
        let _registration = Registration(self, n);
        if let Some(key) = &key {
            if !method.is_empty() {
                if let Some(p) = self.pending.borrow().get(key) {
                    *p.phase.borrow_mut() =
                        format!("HTTP {}; waiting ACP response", response.status());
                }
                trace(
                    "POST status",
                    &format!("{key} {method} {}", response.status()),
                );
            }
        }
        let result = if response
            .headers()
            .get("content-type")
            .map_err(browser_error)?
            .is_some_and(|content_type| content_type.starts_with("text/event-stream"))
        {
            if init {
                self.accept_connection(&response)?;
            }
            let state = Stream {
                controller: controller.clone(),
                detached: Cell::new(false),
                bytes: Cell::new(0),
                chunks: Cell::new(0),
                parser: RefCell::new(Parser::default()),
            };
            self.read_stream(&response, &state, key.as_deref()).await
        } else if init {
            let value = JsFuture::from(response.text().map_err(browser_error)?)
                .await
                .map_err(browser_error)?;
            let frame: Value =
                serde_json::from_str(&value.as_string().ok_or("Invalid initialize response")?)
                    .map_err(|_| "Invalid initialize JSON")?;
            if frame.get("error").is_none() {
                self.accept_connection(&response)?;
            }
            self.deliver(frame, "response");
            Ok(())
        } else if matches!(response.status(), 202 | 204) {
            if let Some(body) = response.body() {
                let _ = JsFuture::from(body.cancel()).await;
            }
            Ok(())
        } else {
            let text = JsFuture::from(response.text().map_err(browser_error)?)
                .await
                .map_err(browser_error)?
                .as_string()
                .ok_or("Invalid ACP response")?;
            let frame = serde_json::from_str(&text).map_err(|_| "Invalid ACP JSON")?;
            self.deliver(frame, "response");
            Ok(())
        };
        self.controllers.borrow_mut().remove(&n);
        result
    }
    fn accept_connection(self: &Rc<Self>, response: &Response) -> Result<(), String> {
        let connection = response
            .headers()
            .get("acp-connection-id")
            .map_err(browser_error)?;
        if let Some(connection) = connection.filter(|value| !value.is_empty()) {
            *self.connection.borrow_mut() = connection;
            self.stream("")?;
        }
        Ok(())
    }
    fn deliver(&self, v: Value, source: &str) {
        if let Some(batch) = v.as_array() {
            for frame in batch {
                self.deliver(frame.clone(), source);
            }
            return;
        }
        if v.get("id").is_some() && v.get("method").is_none() {
            let key = id(&v["id"]);
            let p = self.pending.borrow_mut().remove(&key);
            if let Some(p) = &p {
                if source == "response" && *p.phase.borrow() == "HTTP pending" {
                    if let Some(c) = p.controller.borrow().as_ref() {
                        c.abort();
                    }
                }
            }
            trace(
                source,
                &format!(
                    "{key} {}",
                    if p.is_some() {
                        "matched"
                    } else {
                        "late/unknown"
                    }
                ),
            );
        }
        if let Some(peer) = self.peer.borrow().upgrade() {
            peer.receive(&v.to_string());
        }
    }
    fn stream(self: &Rc<Self>, session: &str) -> Result<(), String> {
        if self.streams.borrow().contains_key(session) {
            return Ok(());
        }
        if !session.is_empty() {
            let ids: Vec<_> = self
                .streams
                .borrow()
                .keys()
                .filter(|id| !id.is_empty() && *id != session)
                .cloned()
                .collect();
            for id in ids {
                if let Some(s) = self.streams.borrow_mut().remove(&id) {
                    s.detached.set(true);
                    s.controller.abort();
                }
            }
        }
        let state = Rc::new(Stream {
            controller: AbortController::new().map_err(browser_error)?,
            detached: Cell::new(false),
            bytes: Cell::new(0),
            chunks: Cell::new(0),
            parser: RefCell::new(Parser::default()),
        });
        self.streams
            .borrow_mut()
            .insert(session.into(), state.clone());
        let this = self.clone();
        let session = session.to_string();
        spawn_local(async move {
            let result = this.read(&session, &state).await;
            if let Err(e) = result {
                if !state.detached.get() && !this.closed.get() {
                    this.fail(&format!("ACP SSE: {e}"));
                }
            }
        });
        Ok(())
    }
    async fn read(&self, session: &str, state: &Stream) -> Result<(), String> {
        let (response, n) = self.fetch("GET", session, None, &state.controller).await?;
        let _registration = Registration(self, n);
        if !response
            .headers()
            .get("content-type")
            .map_err(browser_error)?
            .is_some_and(|s| s.starts_with("text/event-stream"))
        {
            return Err("ACP endpoint did not return an ACP event stream".into());
        }
        trace(
            "SSE",
            if session.is_empty() {
                "connection open"
            } else {
                "session open"
            },
        );
        self.read_stream(&response, state, None).await
    }
    async fn read_stream(
        &self,
        response: &Response,
        state: &Stream,
        reply_id: Option<&str>,
    ) -> Result<(), String> {
        let body = response.body().ok_or("Missing SSE body")?;
        let reader = body
            .get_reader()
            .unchecked_into::<web_sys::ReadableStreamDefaultReader>();
        let result = async {
            while !self.closed.get() && !state.detached.get() {
                let part = JsFuture::from(reader.read()).await.map_err(browser_error)?;
                if js_sys::Reflect::get(&part, &"done".into())
                    .map_err(browser_error)?
                    .as_bool()
                    == Some(true)
                {
                    return Err("ACP event stream ended".into());
                }
                let bytes = js_sys::Uint8Array::new(
                    &js_sys::Reflect::get(&part, &"value".into()).map_err(browser_error)?,
                )
                .to_vec();
                state.bytes.set(state.bytes.get() + bytes.len());
                state.chunks.set(state.chunks.get() + 1);
                if state.chunks.get() == 1 {
                    trace("SSE first chunk", &format!("{} bytes", bytes.len()));
                }
                let frames = state.parser.borrow_mut().push(&bytes)?;
                for frame in frames {
                    let matched = reply_id.is_some_and(|expected| {
                        frame.get("id").is_some_and(|value| id(value) == expected)
                            && (frame.get("result").is_some() || frame.get("error").is_some())
                    });
                    self.deliver(frame, "response");
                    if matched {
                        return Ok(());
                    }
                }
            }
            Ok(())
        }
        .await;
        if reply_id.is_some() {
            let _ = reader.cancel();
        }
        reader.release_lock();
        result
    }
    pub fn diagnostics(&self) -> String {
        let mut out = vec![];
        for (id, s) in self.streams.borrow().iter() {
            let p = s.parser.borrow();
            out.push(format!(
                "SSE {}: {} bytes, {} chunks, {} frames, {} pending bytes",
                if id.is_empty() {
                    "connection"
                } else {
                    "session"
                },
                s.bytes.get(),
                s.chunks.get(),
                p.frames,
                p.pending()
            ));
        }
        for (id, p) in self.pending.borrow().iter() {
            out.push(format!(
                "{id} {}: {}, {}s",
                p.method,
                p.phase.borrow(),
                ((js_sys::Date::now() - p.started) / 1000.) as u64
            ));
        }
        out.join("; ")
    }
    fn fail(&self, message: &str) {
        let detail = format!(
            "{message}; {}; refresh Remote sessions before retrying an uncertain creation",
            self.diagnostics()
        );
        let ids: Vec<_> = self.pending.borrow().keys().cloned().collect();
        for id in ids {
            self.deliver(
                json!({"jsonrpc":"2.0","id":id,"error":{"code":-32000,"message":detail}}),
                "transport error",
            );
        }
        self.terminate();
        if let Some(p) = self.peer.borrow().upgrade() {
            p.close();
        }
    }
    pub fn cancel_before_close(self: &Rc<Self>, session: String) {
        let this = self.clone();
        spawn_local(async move {
            let send = this.send(
                json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":session}}),
            );
            let timeout = gloo_timers::future::TimeoutFuture::new(3000);
            let _ = futures::future::select(Box::pin(send), timeout).await;
            this.terminate();
        });
    }
    pub fn terminate(&self) {
        if self.closed.replace(true) {
            return;
        }
        for s in self.streams.borrow().values() {
            s.detached.set(true);
            s.controller.abort();
        }
        for c in self.controllers.borrow().values() {
            c.abort();
        }
        self.controllers.borrow_mut().clear();
        self.streams.borrow_mut().clear();
        self.pending.borrow_mut().clear();
        self.secret.borrow_mut().zeroize();
        self.connection.borrow_mut().clear();
    }
}
