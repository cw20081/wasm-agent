//! Browser host and reusable ACP client. This crate never links goose-agent or runs inference.
use agent_wire::{Id, RpcError, Snapshot, peer::Peer};
use broker::{Broker, BrokerError};
use futures::channel::oneshot;
use serde_json::{Value, json};
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    rc::Rc,
    sync::Arc,
};
use wasm_bindgen::{JsCast, prelude::*};
use zeroize::Zeroize;
#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(catch, js_name = wasmAgentTraceCapture)]
    fn trace_capture(session: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(catch, js_name = wasmAgentTraceRpc)]
    fn trace_model_rpc(handle: &str, operation: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(catch, js_name = wasmAgentBackgroundRequest)]
    fn background_request(source: &str) -> Result<js_sys::Promise, JsValue>;
    #[wasm_bindgen(catch, js_name = wasmAgentUiTools)]
    fn ui_tools(
        source: &str,
        signal: &web_sys::AbortSignal,
        workspace_folder: &JsValue,
        trace_handle: &str,
    ) -> Result<js_sys::Promise, JsValue>;
    #[wasm_bindgen(catch, js_name = wasmAgentBrowserOrigins)]
    fn browser_origins(source: &str) -> Result<String, JsValue>;
    #[wasm_bindgen(catch, js_name = wasmAgentJavaScriptEnabled)]
    fn javascript_enabled() -> Result<bool, JsValue>;
    #[wasm_bindgen(catch, js_name = wasmAgentRunJavaScript)]
    fn run_javascript(
        source: &str,
        signal: &web_sys::AbortSignal,
        on_tool: &JsValue,
    ) -> Result<js_sys::Promise, JsValue>;
}
fn error(e: impl std::fmt::Display) -> RpcError {
    RpcError::internal(e.to_string())
}
fn field(v: &Value, k: &str) -> Result<String, RpcError> {
    v[k].as_str()
        .map(str::to_owned)
        .ok_or_else(|| RpcError::invalid(format!("missing {k}")))
}
#[derive(Clone)]
pub enum WorkspaceHandle {
    Sandbox,
    Folder(broker::fsa::DirHandle),
}
type EventListener = Rc<dyn Fn(Value)>;
// Only constant operation/outcome codes cross this adapter. Dropping an
// unfinished host future is cancellation, never successful completion.
struct ModelSpan(Option<js_sys::Function>);
struct HostAbort(Option<web_sys::AbortController>);
impl Drop for HostAbort { fn drop(&mut self) { if let Some(controller) = self.0.take() { controller.abort(); } } }
impl ModelSpan {
    fn finish(&mut self, status: &'static str) {
        if let Some(end) = self.0.take() {
            let _ = end.call1(&JsValue::NULL, &status.into());
        }
    }
}
impl Drop for ModelSpan {
    fn drop(&mut self) { self.finish("cancelled"); }
}
struct Host {
    /// Back-channel to the agent worker, for JS sandbox tool calls.
    peer: RefCell<Option<Rc<Peer>>>,
    session_client: RefCell<std::rc::Weak<SessionClient>>,
    broker: RefCell<Option<Arc<Broker>>>,
    workspace: RefCell<WorkspaceHandle>,
    generation: Cell<u64>,
    closing: Cell<bool>,
    streams: RefCell<HashMap<String, broker::ByteStream>>,
    reads: RefCell<HashMap<String, futures::future::AbortHandle>>,
    next: Cell<u64>,
    opens: RefCell<HashMap<String, String>>,
    permissions: RefCell<HashMap<String, oneshot::Sender<Value>>>,
    emit: RefCell<Option<EventListener>>,
}
impl Host {
    fn broker(&self) -> Result<Arc<Broker>, RpcError> {
        self.broker
            .borrow()
            .clone()
            .ok_or_else(|| error("host locked"))
    }
    fn close(&self) {
        self.broker.borrow_mut().take();
        self.streams.borrow_mut().clear();
        self.opens.borrow_mut().clear();
        for (_, h) in self.reads.borrow_mut().drain() {
            h.abort();
        }
        self.permissions.borrow_mut().clear();
        self.emit.borrow_mut().take();
    }
    fn cancel_stream(&self, id: &str) {
        self.streams.borrow_mut().remove(id);
        self.opens.borrow_mut().retain(|_, v| v != id);
        if let Some(h) = self.reads.borrow_mut().remove(id) {
            h.abort();
        }
    }
    fn path(&self, p: &Value) -> Result<String, RpcError> {
        let generation = p["_meta"]["wasm_agent"]["generation"]
            .as_u64()
            .or_else(|| p["generation"].as_u64());
        if generation != Some(self.generation.get()) {
            return Err(RpcError::invalid("workspace capability expired"));
        }
        agent_wire::workspace_path(&field(p, "path")?)
    }
    pub async fn read_file(&self, path: &str) -> Result<Option<String>, RpcError> {
        let handle = self.workspace.borrow().clone();
        match handle {
            WorkspaceHandle::Sandbox => broker::opfs::get(&format!("wasm-agent/workspace/{path}"))
                .await
                .map_err(error),
            WorkspaceHandle::Folder(h) => h.get(path).await.map_err(error),
        }
    }
    pub async fn write_file(&self, path: &str, value: &str) -> Result<(), RpcError> {
        let handle = self.workspace.borrow().clone();
        match handle {
            WorkspaceHandle::Sandbox => {
                broker::opfs::put(&format!("wasm-agent/workspace/{path}"), value)
                    .await
                    .map_err(error)
            }
            WorkspaceHandle::Folder(h) => h.put(path, value).await.map_err(error),
        }
    }
    pub async fn write_bytes(&self, path: &str, bytes: &[u8]) -> Result<(), RpcError> {
        let handle = self.workspace.borrow().clone();
        match handle {
            WorkspaceHandle::Sandbox => {
                broker::opfs::put_bytes(&format!("wasm-agent/workspace/{path}"), bytes)
                    .await
                    .map_err(error)
            }
            WorkspaceHandle::Folder(h) => h.put_bytes(path, bytes).await.map_err(error),
        }
    }
    async fn list(&self, path: &str) -> Result<Vec<(String, bool)>, RpcError> {
        let handle = self.workspace.borrow().clone();
        match handle {
            WorkspaceHandle::Sandbox => {
                broker::opfs::list_entries(&format!("wasm-agent/workspace/{path}"))
                    .await
                    .map_err(error)
            }
            WorkspaceHandle::Folder(h) => h.list_entries(path).await.map_err(error),
        }
    }
    async fn handle(self: Rc<Self>, id: Id, method: String, p: Value) -> Result<Value, RpcError> {
        let operation = match method.as_str() {
            "_wasm_agent/model/open" => "model-open",
            "_wasm_agent/model/route" => "model-route",
            "_wasm_agent/model/system-one" => "model-decision",
            "_wasm_agent/ui_tools" => "ui-tools",
            "_wasm_agent/browser" => "browser",
            _ => return self.dispatch(id, method, p, &broker::RequestTrace::default()).await,
        };
        let mut envelope = p;
        let trace: broker::RequestTrace = serde_json::from_value(envelope["trace"].take()).unwrap_or_default();
        let mut span = ModelSpan(if trace.handle().is_empty() || matches!(operation,"ui-tools" | "browser") { None } else {
            trace_model_rpc(trace.handle(), operation).ok().and_then(|v| v.dyn_into().ok())
        });
        let result = self.dispatch(id, method, envelope["params"].take(), &trace).await;
        span.finish(match &result {
            Ok(_) => "completed",
            Err(error) if error.code == RpcError::cancelled().code => "cancelled",
            Err(_) => "failed",
        });
        result
    }
    async fn dispatch(self: Rc<Self>, id: Id, method: String, p: Value, trace: &broker::RequestTrace) -> Result<Value, RpcError> {
        let broker = self.broker()?;
        match method.as_str() {
            "_wasm_agent/config" => {
                let names = broker
                    .local_mcp()
                    .map_err(error)?
                    .into_iter()
                    .map(|s| s.name)
                    .collect::<Vec<_>>();
                Ok(
                    json!({"config":broker.current_config(),"generation":self.generation.get(),"mcpNames":names,"locale":broker.ui_preferences().map(|p| p.locale.code()).unwrap_or("en")}),
                )
            }
            "_wasm_agent/remote/settings" => {
                if self.closing.get() {
                    return Err(error("host locked"));
                }
                let client = self
                    .session_client
                    .borrow()
                    .upgrade()
                    .ok_or_else(|| error("Remote ACP settings unavailable"))?;
                let (abort, registration) = futures::future::AbortHandle::new_pair();
                let key = id.key();
                self.reads.borrow_mut().insert(key.clone(), abort);
                let result =
                    futures::future::Abortable::new(client.agent_remote_settings(&p), registration)
                        .await;
                self.reads.borrow_mut().remove(&key);
                result.unwrap_or(Err(BrokerError::Cancelled)).map_err(error)
            }
            "_wasm_agent/background/schedule" => {
                if self.closing.get() {
                    return Err(error("host locked"));
                }
                match p["action"].as_str() {
                    Some("list") => background_command(json!({"action":"schedule-list"})).await,
                    Some("remove") => {
                        background_command(
                            json!({"action":"schedule-remove","id":field(&p, "id")?}),
                        )
                        .await
                    }
                    Some("create") => {
                        let date = field(&p, "start_at")?;
                        let due = js_sys::Date::parse(&date);
                        if !due.is_finite()
                            || !date.contains('T')
                            || !(date.ends_with('Z')
                                || date
                                    .split_once('T')
                                    .is_some_and(|(_, suffix)| suffix.contains(['+', '-'])))
                        {
                            return Err(RpcError::invalid(
                                "BG_SCHEDULE_INVALID_START_AT: start_at must be an ISO 8601 timestamp with a timezone offset, e.g. 2026-12-16T09:00:00+08:00",
                            ));
                        }
                        if due <= js_sys::Date::now() {
                            return Err(RpcError::invalid(
                                "BG_SCHEDULE_PAST: start_at is in the past; choose a future time",
                            ));
                        }
                        let repeat = if p["repeat_minutes"].is_null() {
                            None
                        } else {
                            Some(
                                p["repeat_minutes"]
                                    .as_u64()
                                    .filter(|n| (1..=525600).contains(n))
                                    .ok_or_else(|| {
                                        RpcError::invalid(
                                            "BG_SCHEDULE_INVALID_REPEAT: repeat_minutes must be an integer between 1 and 525600",
                                        )
                                    })?
                                    * 60_000,
                            )
                        };
                        let id = field(&p, "id")?;
                        // A reminder is a provider-less ticket (tools=[]); a recipe
                        // schedule is a signed ticket referencing the custodian-held
                        // credential. No provider snapshot either way.
                        let reminder = p["notify_only"] == true;
                        let task = field(&p, "task")?;
                        let mut scope = p["scope"].clone();
                        if !scope.is_object(){scope=json!({});}
                        for key in ["tools","writePaths","readPaths"]{
                            if scope[key].is_null(){scope[key]=json!([]);}
                        }
                        if scope["memory"].is_null(){scope["memory"]=json!("none");}
                        if !reminder {
                            // Recipes are resolved before they reach this host. Capture explicit
                            // URLs now, while the user can approve them and before the ticket
                            // is signed; the background executor cannot prompt after tab close.
                            let mut origins = scope["browserOrigins"].as_array().cloned().unwrap_or_default();
                            for part in task.split(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | '<' | '>' | '(' | ')' | '[' | ']' | ',')) {
                                let Some(start) = part.find("https://").or_else(|| part.find("http://")) else { continue };
                                let candidate = part[start..].trim_end_matches(['.', ';']);
                                if let Ok(url) = web_sys::Url::new(candidate) {
                                    if url.username().is_empty() && url.password().is_empty() && !origins.iter().any(|v| v.as_str() == Some(url.origin().as_str())) {
                                        origins.push(json!(url.origin()));
                                    }
                                }
                            }
                            for origin in &origins {
                                let origin = origin.as_str().ok_or_else(|| RpcError::invalid("BG_INVALID"))?;
                                broker::authorize_network(origin).await.map_err(error)?;
                                // The ticket scope below is browserOrigins, and
                                // execution intersects it with the user's current
                                // BROWSER grant list (revocation recall), while
                                // authorize_network writes only the network list
                                // (purpose separation). Ask for the browsing
                                // grant too — a no-op when already granted — or
                                // the captured origin would fail as revoked at
                                // run time. Revoking it in settings still
                                // recalls the ticket.
                                broker::authorize_browser_origin(origin)
                                    .await
                                    .map_err(error)?;
                            }
                            if !origins.is_empty() {
                                if !scope.is_object() { scope = json!({}); }
                                scope["browserOrigins"] = json!(origins);

                            }
                        }
                        let (ticket, provision) = background_ticket(
                            &broker,
                            None,
                            &scope,
                            due as u64,
                            repeat.is_some(),
                            reminder,
                        )
                        .await?;
                        background_command(json!({"action":"schedule-create",
                            "schedule":{"id":id,"repeatMs":repeat},
                            "ticket":ticket,"provision":provision,"due":due as u64,
                            "payload":{"task":task,"source":"schedule","sourceSession":p["sessionId"],"sourceTurn":p["sourceTurn"],"startAt":date,
                                       "readWorkspace":matches!(*self.workspace.borrow(), WorkspaceHandle::Sandbox)}})).await
                    }
                    _ => Err(RpcError::invalid(
                        "BG_UNKNOWN_ACTION: schedule action must be create, list or remove",
                    )),
                }
            }
            "_wasm_agent/javascript" | "_wasm_agent/ui_tools" => {
                let javascript = method == "_wasm_agent/javascript";
                if self.closing.get()
                    || (javascript
                        && (p["code"]
                            .as_str()
                            .is_none_or(|code| code.is_empty() || code.len() > 65536)
                            || p["input"].to_string().len() > 65536))
                    || (!javascript && p.to_string().len() > 84 * 1024)
                {
                    return Err(RpcError::invalid("Invalid JavaScript request"));
                }
                let controller = web_sys::AbortController::new()
                    .map_err(|_| error("AbortController unavailable"))?;
                // Sandbox `tools.<name>(args)` calls back through
                // here into the agent worker's tool dispatch.
                let peer = self.peer.borrow().clone();
                let run_id = p["runId"].as_str().unwrap_or_default().to_owned();
                let on_tool = Closure::wrap(Box::new(
                    move |name: String, args: String| -> js_sys::Promise {
                        let peer = peer.clone();
                        let run_id = run_id.clone();
                        wasm_bindgen_futures::future_to_promise(async move {
                            let peer = peer
                                .ok_or_else(|| JsValue::from_str("agent worker unavailable"))?;
                            let arguments: Value =
                                serde_json::from_str(&args).unwrap_or_else(|_| json!({}));
                            peer.request(
                                "_wasm_agent/js_tool",
                                json!({"runId": run_id, "name": name, "arguments": arguments}),
                            )
                            .await
                            .map(|v| JsValue::from_str(&v["result"].to_string()))
                            .map_err(|e| JsValue::from_str(&e.to_string()))
                        })
                    },
                )
                    as Box<dyn FnMut(String, String) -> js_sys::Promise>);
                // Abort before releasing the callback on unfinished host futures.
                let mut abort_on_drop = HostAbort(Some(controller.clone()));
                let promise = if javascript {
                    run_javascript(&p.to_string(), &controller.signal(), on_tool.as_ref())
                } else {
                    let workspace_folder = match &*self.workspace.borrow() {
                        WorkspaceHandle::Sandbox => JsValue::NULL,
                        WorkspaceHandle::Folder(handle) => handle.as_js().clone(),
                    };
                    ui_tools(&p.to_string(), &controller.signal(), &workspace_folder, trace.handle())
                }
                .map_err(|e| error(format!("{e:?}")))?;
                let (abort, registration) = futures::future::AbortHandle::new_pair();
                let key = id.key();
                self.reads.borrow_mut().insert(key.clone(), abort);
                let result = futures::future::Abortable::new(
                    wasm_bindgen_futures::JsFuture::from(promise),
                    registration,
                )
                .await;
                self.reads.borrow_mut().remove(&key);
                if result.is_ok() { abort_on_drop.0.take(); }
                match result {
                    Ok(Ok(value)) => {
                        let text = value
                            .as_string()
                            .ok_or_else(|| error("Invalid browser tool result"))?;
                        if javascript {
                            Ok(Value::String(text))
                        } else {
                            serde_json::from_str(&text).map_err(error)
                        }
                    }
                    Ok(Err(e)) => Err(error(format!("{e:?}"))),
                    Err(_) => Err(RpcError::cancelled()),
                }
            }
            "_wasm_agent/mcp/settings" => {
                if self.closing.get() {
                    return Err(error("host locked"));
                }
                mcp_settings(&broker, &p, true).map_err(error)
            }
            "_wasm_agent/mcp" => {
                if self.closing.get() {
                    return Err(error("host locked"));
                }
                let (abort, registration) = futures::future::AbortHandle::new_pair();
                let key = id.key();
                self.reads.borrow_mut().insert(key.clone(), abort);
                let result =
                    futures::future::Abortable::new(local_mcp(&broker, p), registration).await;
                self.reads.borrow_mut().remove(&key);
                result.unwrap_or_else(|_| Err(RpcError::cancelled()))
            }
            "_wasm_agent/browser/settings" => {
                if self.closing.get() {
                    return Err(error("host locked"));
                }
                Ok(json!({"transport":broker::browser_controller_transport()}))
            }
            "_wasm_agent/browser_origins" => {
                if self.closing.get() {
                    return Err(error("host locked"));
                }
                // Persistent stranger-domain grants live in host
                // localStorage (network-policy.js), revocable in settings.
                let text = browser_origins(&p.to_string()).map_err(|e| error(format!("{e:?}")))?;
                serde_json::from_str(&text).map_err(error)
            }
            "_wasm_agent/browser" => {
                if self.closing.get() {
                    return Err(error("host locked"));
                }
                let transport = field(&p, "transport")?;
                let op = field(&p, "op")?;
                if !matches!(
                    op.as_str(),
                    "capabilities" | "snapshot" | "inspect" | "action" | "inspect_open" | "open"
                ) {
                    return Err(RpcError::invalid("invalid browser operation"));
                }
                let (abort, reg) = futures::future::AbortHandle::new_pair();
                let key = id.key();
                self.reads.borrow_mut().insert(key.clone(), abort);
                let result =
                    futures::future::Abortable::new(broker::browser_bridge_traced(&transport, &p, Some(trace)), reg)
                        .await;
                self.reads.borrow_mut().remove(&key);
                match result {
                    Ok(Ok(value)) => Ok(value),
                    Ok(Err(e)) if op == "capabilities" => Ok(
                        json!({"version":1,"available":false,"actions":[],"reason":e.to_string()}),
                    ),
                    Ok(Err(e)) => Err(error(e)),
                    Err(_) => Err(error("browser operation cancelled")),
                }
            }
            "_wasm_agent/model/select" => {
                broker
                    .set_model_selection(
                        field(&p, "model")?,
                        p["effort"].as_str().map(str::to_owned),
                        None,
                    )
                    .map_err(error)?;
                Ok(json!(broker.current_config()))
            }
            "_wasm_agent/model/system-one" => {
                if self.closing.get() || p.to_string().len() > 256 * 1024 {
                    return Err(RpcError::invalid("Invalid System 1 request"));
                }
                let (abort, registration) = futures::future::AbortHandle::new_pair();
                let key = id.key();
                self.reads.borrow_mut().insert(key.clone(), abort);
                let result = futures::future::Abortable::new(broker.decide_system_one(&p, trace), registration).await;
                self.reads.borrow_mut().remove(&key);
                match result { Ok(result) => result.map(|answer| answer.unwrap_or(Value::Null)).map_err(error), Err(_) => Err(RpcError::cancelled()) }
            }
            "_wasm_agent/model/route" => {
                if self.closing.get() {
                    return Err(error("host locked"));
                }
                let (abort, registration) = futures::future::AbortHandle::new_pair();
                let key = id.key();
                self.reads.borrow_mut().insert(key.clone(), abort);
                let result = futures::future::Abortable::new(broker.resolve_model_route(&p, trace), registration).await;
                self.reads.borrow_mut().remove(&key);
                match result { Ok(result) => result.map_err(error), Err(_) => Err(RpcError::cancelled()) }
            }
            "_wasm_agent/model/open" => {
                if self.closing.get() {
                    return Err(error("host locked"));
                }
                let stream = broker
                    .open_stream_for_profile(&p["body"], p["profileId"].as_str(), p["model"].as_str(), trace)
                    .await
                    .map_err(error)?;
                let n = self.next.get() + 1;
                self.next.set(n);
                let stream_id = format!("stream-{n}");
                self.opens.borrow_mut().insert(id.key(), stream_id.clone());
                let id = stream_id;
                self.streams.borrow_mut().insert(id.clone(), stream);
                Ok(json!({"streamId":id}))
            }
            "_wasm_agent/model/read" => {
                let id = field(&p, "streamId")?;
                let mut stream = self
                    .streams
                    .borrow_mut()
                    .remove(&id)
                    .ok_or_else(|| RpcError::invalid("unknown or busy stream"))?;
                let (abort, reg) = futures::future::AbortHandle::new_pair();
                self.reads.borrow_mut().insert(id.clone(), abort);
                let result = futures::future::Abortable::new(stream.next_chunk(), reg).await;
                self.reads.borrow_mut().remove(&id);
                match result {
                    Ok(Ok(Some(bytes))) => {
                        self.streams.borrow_mut().insert(id, stream);
                        Ok(json!({"done":false,"bytes":bytes}))
                    }
                    Ok(Ok(None)) => {
                        self.opens.borrow_mut().retain(|_, v| v != &id);
                        Ok(json!({"done":true}))
                    }
                    Ok(Err(e)) => Err(error(e)),
                    Err(_) => Err(error("stream cancelled")),
                }
            }
            "_wasm_agent/crypto/seal" | "_wasm_agent/crypto/open" => {
                let label = field(&p, "label")?;
                if !agent_wire::storage_key(&label) {
                    return Err(RpcError::invalid(
                        "crypto label is outside agent data capability",
                    ));
                }
                if method.ends_with("/seal") {
                    let bytes: Vec<u8> =
                        serde_json::from_value(p["bytes"].clone()).map_err(error)?;
                    Ok(json!(broker.seal_blob(&label, &bytes).map_err(error)?))
                } else {
                    Ok(json!(
                        broker
                            .open_blob(&label, &field(&p, "sealed")?)
                            .map_err(error)?
                    ))
                }
            }
            "_wasm_agent/storage/list" => {
                let prefix = field(&p, "prefix")?;
                if prefix.contains("..") || prefix.contains(['\\', '\0']) || prefix.starts_with('/')
                {
                    return Err(RpcError::invalid("invalid storage prefix"));
                }
                let (dir, name_prefix) = prefix.rsplit_once('/').unwrap_or(("", prefix.as_str()));
                let names = broker::opfs::list(&format!("wasm-agent/log/v1/{dir}"))
                    .await
                    .map_err(error)?;
                Ok(json!(
                    names
                        .into_iter()
                        .filter(|n| n.starts_with(name_prefix))
                        .map(|n| if dir.is_empty() {
                            n
                        } else {
                            format!("{dir}/{n}")
                        })
                        .filter(|p| agent_wire::storage_key(p))
                        .collect::<Vec<_>>()
                ))
            }
            "_wasm_agent/storage/get"
            | "_wasm_agent/storage/put"
            | "_wasm_agent/storage/delete" => {
                let key = field(&p, "key")?;
                if !agent_wire::storage_key(&key) {
                    return Err(RpcError::invalid(
                        "storage key outside agent data capability",
                    ));
                }
                let path = format!("wasm-agent/log/v1/{key}");
                match method.as_str() {
                    "_wasm_agent/storage/get" => {
                        Ok(json!(broker::opfs::get(&path).await.map_err(error)?))
                    }
                    "_wasm_agent/storage/put" => {
                        let value = field(&p, "value")?;
                        let mut verified = broker.open_blob(&key, &value).map_err(error)?;
                        verified.zeroize();
                        broker::opfs::put(&path, &value).await.map_err(error)?;
                        Ok(json!({}))
                    }
                    _ => {
                        broker::opfs::delete(&path).await.map_err(error)?;
                        Ok(json!({}))
                    }
                }
            }
            "_wasm_agent/fs/read_for_search" => {
                let path = self.path(&p)?;
                let limit = serde_json::from_value::<usize>(p["maxBytes"].clone()).map_err(error)?;
                let handle = self.workspace.borrow().clone();
                let content = match handle {
                    WorkspaceHandle::Sandbox => broker::opfs::get_limited(&format!("wasm-agent/workspace/{path}"), limit).await,
                    WorkspaceHandle::Folder(h) => h.get_limited(&path, limit).await,
                }.map_err(error)?;
                Ok(json!({"content":content}))
            }
            "fs/read_text_file" => {
                let path = self.path(&p)?;
                let content = self.read_file(&path).await?.ok_or_else(|| RpcError {
                    code: agent_wire::RESOURCE_NOT_FOUND,
                    message: "File not found".into(),
                })?;
                Ok(json!({"content":content}))
            }
            "fs/write_text_file" => {
                let path = self.path(&p)?;
                self.write_file(&path, &field(&p, "content")?).await?;
                Ok(json!({}))
            }
            "_wasm_agent/fs/list" => {
                let path = self.path(&p)?;
                Ok(json!(
                    self.list(&path)
                        .await?
                        .into_iter()
                        .map(|(name, is_dir)| json!({"name":name,"is_dir":is_dir}))
                        .collect::<Vec<_>>()
                ))
            }
            "_wasm_agent/fs/write_bytes" => {
                let path = self.path(&p)?;
                let bytes: Vec<u8> = serde_json::from_value(p["bytes"].clone()).map_err(error)?;
                self.write_bytes(&path, &bytes).await?;
                Ok(json!({}))
            }
            "_wasm_agent/fs/delete" => {
                let path = self.path(&p)?;
                let handle = self.workspace.borrow().clone();
                match handle {
                    WorkspaceHandle::Sandbox => {
                        broker::opfs::delete(&format!("wasm-agent/workspace/{path}"))
                            .await
                            .map_err(error)?
                    }
                    WorkspaceHandle::Folder(h) => h.delete(&path).await.map_err(error)?,
                }
                Ok(json!({}))
            }
            "session/request_permission" => {
                let _: agent_wire::acp::RequestPermissionRequest =
                    serde_json::from_value(p.clone())
                        .map_err(|e| RpcError::invalid(e.to_string()))?;
                let (tx, rx) = oneshot::channel();
                let key = id.key();
                self.permissions.borrow_mut().insert(key.clone(), tx);
                let _guard = PermissionGuard {
                    host: Rc::downgrade(&self),
                    key,
                };
                let emit = self.emit.borrow().clone();
                if let Some(emit) = emit {
                    emit(json!({"jsonrpc":"2.0","id":id,"method":method,"params":p}));
                }
                Ok(rx
                    .await
                    .unwrap_or_else(|_| json!({"outcome":{"outcome":"cancelled"}})))
            }
            _ => Err(RpcError::method()),
        }
    }
}
struct PermissionGuard {
    host: std::rc::Weak<Host>,
    key: String,
}
impl Drop for PermissionGuard {
    fn drop(&mut self) {
        if let Some(host) = self.host.upgrade() {
            host.permissions.borrow_mut().remove(&self.key);
        }
    }
}
use crate::remote_http::{RemoteHttp, trace as trace_rpc};
#[derive(Clone)]
enum Transport {
    Worker(web_sys::Worker),
    Remote(Rc<RemoteHttp>),
}
impl Transport {
    fn diagnostics(&self) -> String {
        match self {
            Self::Remote(r) => r.diagnostics(),
            Self::Worker(_) => String::new(),
        }
    }
    fn target(&self) -> Option<&web_sys::EventTarget> {
        match self {
            Self::Worker(w) => Some(w.as_ref()),
            Self::Remote(_) => None,
        }
    }
    fn post(&self, text: &str) -> Result<(), String> {
        match self {
            Self::Worker(w) => w.post_message(&text.into()),
            Self::Remote(r) => return r.post(text),
        }
        .map_err(|_| "ACP transport send failed".into())
    }
    fn close(&self) {
        match self {
            Self::Worker(w) => w.terminate(),
            Self::Remote(r) => r.terminate(),
        }
    }
}
struct RemoteGate<'a>(&'a Cell<bool>);
impl Drop for RemoteGate<'_> {
    fn drop(&mut self) {
        self.0.set(false);
    }
}
pub struct RuntimeClient {
    peer: Rc<Peer>,
    worker: Transport,
    remote_endpoint: String,
    remote_cwd: Option<String>,
    remote_busy: Cell<bool>,
    remote_capabilities: RefCell<Value>,
    remote_is_goose: Cell<bool>,
    remote_cursor: RefCell<Option<String>>,
    remote_cursors: RefCell<std::collections::HashSet<String>>,
    remote_catalog_loading: Cell<bool>,
    host: Rc<Host>,
    state: RefCell<Snapshot>,
    listeners: RefCell<Vec<EventListener>>,
    closed: Cell<bool>,
    shutdown_started: Cell<bool>,
    shutdown_waiters: RefCell<Vec<oneshot::Sender<()>>>,
    _message: Closure<dyn FnMut(web_sys::MessageEvent)>,
    _error: Closure<dyn FnMut(web_sys::Event)>,
}
impl RuntimeClient {
    pub async fn connect(broker: Arc<Broker>) -> Result<Rc<Self>, BrokerError> {
        Self::connect_backend(broker, None, true).await
    }
    pub async fn connect_local(broker: Arc<Broker>) -> Result<Rc<Self>, BrokerError> {
        Self::connect_backend(broker, Some(broker::RemoteGoose::default()), true).await
    }
    pub(crate) async fn connect_backend(
        broker: Arc<Broker>,
        profile: Option<broker::RemoteGoose>,
        open_session: bool,
    ) -> Result<Rc<Self>, BrokerError> {
        let window = web_sys::window().ok_or_else(|| BrokerError::Web("no Window".into()))?;
        let base = window
            .document()
            .and_then(|d| d.base_uri().ok().flatten())
            .unwrap_or(window.location().href()?);
        let remote = match profile {
            Some(p) => p,
            None => broker.remote_goose()?,
        };
        remote.validate()?;
        let remote_cwd = remote.enabled.then(|| remote.cwd.clone());
        let worker = if remote.enabled {
            Transport::Remote(
                RemoteHttp::new(&remote.endpoint, &remote.secret, remote.connection).map_err(BrokerError::Agent)?,
            )
        } else {
            let url = web_sys::Url::new_with_base("runtime/worker.js", &base)?;
            url.set_search(&format!("?load={}", js_sys::Date::now() as u64));
            let options = web_sys::WorkerOptions::new();
            options.set_type(web_sys::WorkerType::Module);
            Transport::Worker(web_sys::Worker::new_with_options(&url.href(), &options)?)
        };
        let sender = worker.clone();
        let peer = Peer::new("ui", move |s| sender.post(&s));
        if let Transport::Remote(remote) = &worker {
            remote.attach(&peer);
        }
        let recv = peer.clone();
        let message = Closure::<dyn FnMut(web_sys::MessageEvent)>::new(
            move |event: web_sys::MessageEvent| {
                if let Some(s) = event.data().as_string() {
                    recv.receive(&s);
                }
            },
        );
        if let Some(target) = worker.target() {
            target.add_event_listener_with_callback("message", message.as_ref().unchecked_ref())?;
        }
        let close = peer.clone();
        let failure = Closure::<dyn FnMut(web_sys::Event)>::new(move |_| close.close());
        if let Some(target) = worker.target() {
            target.add_event_listener_with_callback("error", failure.as_ref().unchecked_ref())?;
        }
        let host = Rc::new(Host {
            peer: RefCell::new(Some(peer.clone())),
            broker: RefCell::new(Some(broker)),
            session_client: RefCell::new(std::rc::Weak::new()),
            workspace: RefCell::new(WorkspaceHandle::Sandbox),
            generation: Cell::new(0),
            closing: Cell::new(false),
            streams: RefCell::new(HashMap::new()),
            reads: RefCell::new(HashMap::new()),
            next: Cell::new(0),
            opens: RefCell::new(HashMap::new()),
            permissions: RefCell::new(HashMap::new()),
            emit: RefCell::new(None),
        });
        let client = Rc::new(Self {
            peer: peer.clone(),
            worker,
            remote_endpoint: remote.endpoint.clone(),
            remote_cwd,
            remote_busy: Cell::new(false),
            remote_capabilities: RefCell::new(Value::Null),
            remote_is_goose: Cell::new(false),
            remote_cursor: RefCell::new(None),
            remote_cursors: RefCell::new(Default::default()),
            remote_catalog_loading: Cell::new(false),
            host: host.clone(),
            state: RefCell::new(Default::default()),
            listeners: RefCell::new(vec![]),
            closed: Cell::new(false),
            shutdown_started: Cell::new(false),
            shutdown_waiters: RefCell::new(vec![]),
            _message: message,
            _error: failure,
        });
        let weak = Rc::downgrade(&client);
        peer.notifications(Rc::new(move |v| {
            if let Some(c) = weak.upgrade() {
                if c.is_remote()
                    && v["method"] == "session/update"
                    && v["params"]["sessionId"].as_str() != Some(c.state.borrow().active.as_str())
                {
                    return;
                }
                match v["method"].as_str() {
                    Some("_wasm_agent/state") => {
                        if let Ok(s) = serde_json::from_value(v["params"].clone()) {
                            *c.state.borrow_mut() = s;
                        }
                    }
                    Some("_wasm_agent/rpc/cancel") => {
                        if let Some(id) = v["params"]
                            .get("id")
                            .and_then(|v| serde_json::from_value::<Id>(v.clone()).ok())
                        {
                            let stream = c.host.opens.borrow_mut().remove(&id.key());
                            c.host.cancel_stream(stream.as_deref().unwrap_or(&id.key()));
                        }
                    }
                    Some("_wasm_agent/browser/end") if !c.is_remote() => {
                        let params = &v["params"];
                        if let Some(transport @ ("extension" | "userscript")) = params["transport"].as_str() {
                            let transport = transport.to_owned();
                            let payload = json!({"op":"end","turn":params["turn"],"session":params["session"]});
                            wasm_bindgen_futures::spawn_local(async move {
                                let _ = broker::browser_bridge(&transport, &payload).await;
                            });
                        }
                    }
                    Some("_wasm_agent/model/cancel") => {
                        if let Some(id) = v["params"]["streamId"].as_str() {
                            c.host.cancel_stream(id);
                        }
                    }
                    Some("session/update") => {
                        let u = &v["params"]["update"];
                        let mut snapshot = c.state.borrow_mut();
                        if c.is_remote() {
                            crate::remote_state::apply_update(&mut snapshot, &v["params"]);
                        }
                        if matches!(u["sessionUpdate"].as_str(),
                            Some("_wasm_agent_route" | "tool_call" | "tool_call_update" | "agent_message_chunk"))
                            && let Some(detail) = snapshot.details.last_mut()
                            && detail.kind == "thought" && detail.status == "in_progress"
                        {
                            detail.status = "completed".into();
                        }
                        let live_message = if c.is_remote() {
                            match snapshot.transcript.last() {
                                Some((false, _)) => Some(snapshot.transcript.len() - 1),
                                _ => Some(snapshot.transcript.len()),
                            }
                        } else {
                            None
                        };
                        match u["sessionUpdate"].as_str() {
                            Some("_wasm_agent_turn_start") if !c.is_remote() => {
                                snapshot.turn_details_start = snapshot.details.len();
                                snapshot.live_design_plan = u["designPlan"].as_str().map(str::to_owned);
                            }
                            Some("_wasm_agent_route") if !c.is_remote() => {
                                if let Some(detail) = agent_wire::Detail::route(&u["step"]) {
                                    if !snapshot.details.iter().any(|existing| existing.id == detail.id) {
                                        snapshot.details.push(detail);
                                    }
                                }
                            }
                            Some("_wasm_agent_task_plan") if !c.is_remote() => {
                                snapshot.task_plan = u["plan"].clone();
                            }
                            Some("agent_thought_chunk") => {
                                if snapshot.details.last().is_none_or(|d| d.kind != "thought" || d.status != "in_progress") {
                                    let id = format!("live-thought-{}", snapshot.details.len());
                                    snapshot.details.push(agent_wire::Detail {
                                        id,
                                        title: "ui.reasoning_summary.c71d5942".into(),
                                        kind: "thought".into(),
                                        status: "in_progress".into(),
                                        message: live_message,
                                        ..Default::default()
                                    });
                                }
                                if let Some(d) = snapshot.details.last_mut() {
                                    d.body.push_str(u["content"]["text"].as_str().unwrap_or(""));
                                }
                            }
                            Some("tool_call") | Some("tool_call_update") => {
                                let id = u["toolCallId"].as_str().unwrap_or("");
                                if !snapshot.details.iter().any(|d| d.id == id) {
                                    snapshot.details.push(agent_wire::Detail {
                                        id: id.into(),
                                        kind: "tool".into(),
                                        message: live_message,
                                        ..Default::default()
                                    });
                                }
                                if let Some(d) = snapshot.details.iter_mut().find(|d| d.id == id) {
                                    if let Some(t) = u["title"].as_str() {
                                        d.title = t.into();
                                    }
                                    if let Some(s) = u["status"].as_str() {
                                        d.status = s.into();
                                    }
                                    if !u["rawInput"].is_null() {
                                        d.input = Some(
                                            serde_json::to_string_pretty(&u["rawInput"])
                                                .unwrap_or_default(),
                                        );
                                        d.body = format!(
                                            "參數\n{}",
                                            serde_json::to_string_pretty(&u["rawInput"])
                                                .unwrap_or_default()
                                        );
                                    }
                                    if !u["rawOutput"].is_null() {
                                        d.output = Some(
                                            u["rawOutput"]
                                                .as_str()
                                                .map(str::to_owned)
                                                .unwrap_or_else(|| u["rawOutput"].to_string()),
                                        );
                                        d.body.push_str(&format!("\n\n結果\n{}", u["rawOutput"]));
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                    Some("_wasm_agent/fatal") => c.close(),
                    _ => {}
                }
                if v["method"] == "session/update"
                    && v["params"]["update"]["sessionUpdate"] == "session_info_update"
                {
                    c.emit(
                        json!({"jsonrpc":"2.0","method":"_wasm_agent/state","params":c.snapshot()}),
                    );
                }
                c.emit(v);
            }
        }));
        let remote_host = client.is_remote();
        let weak = Rc::downgrade(&host);
        peer.handler(Rc::new(move |id, m, p| {
            if remote_host && m != "session/request_permission" {
                return Box::pin(async { Err(RpcError::method()) });
            }
            let host = weak.upgrade();
            Box::pin(async move {
                host.ok_or_else(|| error("host closed"))?
                    .handle(id, m, p)
                    .await
            })
        }));
        let weak = Rc::downgrade(&client);
        *host.emit.borrow_mut() = Some(Rc::new(move |v| {
            if let Some(c) = weak.upgrade() {
                c.emit(v);
            }
        }));
        let params = if client.is_remote() {
            json!({"protocolVersion":1,"clientInfo":{"name":"wasm-agent-client","version":"0.1.0"},"clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false}})
        } else {
            json!({"protocolVersion":1,"clientInfo":{"name":"wasm-agent-client","version":"0.1.0"},"clientCapabilities":{"fs":{"readTextFile":true,"writeTextFile":true},"terminal":false,"_meta":{"wasm-agent/browser-host":1}}})
        };
        let init = if client.is_remote() {
            client.remote_rpc("initialize", params).await?
        } else {
            client
                .peer
                .request("initialize", params)
                .await
                .map_err(|e| BrokerError::Agent(e.to_string()))?
        };
        if client.is_remote() {
            if init["protocolVersion"] != 1 {
                client.close();
                return Err(BrokerError::Agent(
                    "Remote agent must support ACP v1".into(),
                ));
            }
            *client.remote_capabilities.borrow_mut() = init["agentCapabilities"].clone();
            client.remote_is_goose.set(
                init["agentInfo"]["name"]
                    .as_str()
                    .is_some_and(|name| name.eq_ignore_ascii_case("goose")),
            );
            client.refresh_remote_sessions().await?;
            let cursor_key = json!([client.remote_endpoint, client.remote_cwd]).to_string();
            let saved = client
                .host
                .broker()
                .map_err(|e| BrokerError::Agent(e.to_string()))?
                .remote_registry()?["active"][cursor_key]
                .as_str()
                .map(str::to_owned);
            let saved = saved.filter(|id| client.snapshot().sessions.iter().any(|s| s.id == *id));
            let first = saved.or_else(|| client.snapshot().sessions.first().map(|s| s.id.clone()));
            if open_session {
                match first.filter(|_| init["agentCapabilities"]["loadSession"] == true) {
                    Some(id) => {
                        client
                            .request("session/load", json!({"sessionId":id}))
                            .await?;
                    }
                    None => {
                        client.request("session/new", json!({})).await?;
                    }
                }
            }
        } else {
            client.request("_wasm_agent/start", json!({})).await?;
        }
        Ok(client)
    }
    pub async fn request(&self, method: &str, params: Value) -> Result<Value, BrokerError> {
        if self.shutdown_started.get() {
            return Err(BrokerError::Agent("agent is shutting down".into()));
        }
        if !self.is_remote() && self.remote_busy.get() {
            return Err(BrokerError::Agent("Handoff in progress".into()));
        }
        if self.is_remote() {
            return self.request_remote(method, params).await;
        }
        let mut params=params;
        if method == "session/prompt" && params.is_object() {
            params["javascriptEnabled"] = json!(javascript_enabled().unwrap_or(false));
        }
        if matches!(method,"session/prompt"|"_wasm_agent/settings/memory") && params.is_object(){
            // Folder handles have no persistent, trustworthy identity.
            params["preferenceScope"]=Value::Null;
            if matches!(*self.host.workspace.borrow(),WorkspaceHandle::Sandbox)
                && let Ok(b)=self.host.broker() && let Ok(profiles)=b.profiles(){
                let cfg=b.current_config();
                params["preferenceScope"]=json!(json!([profiles.active,cfg.kind,cfg.base_url,cfg.model,"sandbox"]).to_string());
            }
        }
        self.peer
            .request(method, params)
            .await
            .map_err(|e| BrokerError::Agent(e.to_string()))
    }
    pub fn notify(&self, method: &str, params: Value) {
        if self.is_remote() && method.starts_with("_wasm_agent/") {
            return;
        }
        self.peer.notify(method, params);
    }
    pub fn snapshot(&self) -> Snapshot {
        let mut s = self.state.borrow().clone();
        s.sessions_has_more = self.remote_cursor.borrow().is_some();
        s.sessions_loading = self.remote_catalog_loading.get();
        s
    }
    pub fn view_snapshot(&self) -> Snapshot {
        let s = self.state.borrow();
        Snapshot {
            remote_connected: false,
            remote_can_delete: false,
            sessions_has_more: self.remote_cursor.borrow().is_some(),
            sessions_loading: self.remote_catalog_loading.get(),
            history_has_more: s.history_has_more,
            history_limit: s.history_limit,
            backend: s.backend.clone(),
            cwd: s.cwd.clone(),
            running: s.running,
            modes: s.modes.clone(),
            models: s.models.clone(),
            commands: s.commands.clone(),
            active: s.active.clone(),
            sessions: Vec::new(),
            transcript: s.transcript.clone(),
            transcript_systems: s.transcript_systems.clone(),
            transcript_design_plans: s.transcript_design_plans.clone(),
            live_design_plan: s.live_design_plan.clone(),
            details: s.details.clone(),
            turn_details_start: s.turn_details_start,
            task_plan: s.task_plan.clone(),
            context_usage: s.context_usage.clone(),
            mode: s.mode.clone(),
            read_only: s.read_only,
            local_read_only: s.local_read_only,
            warning: s.warning.clone(),
        }
    }
    pub fn subscribe(&self, callback: EventListener) {
        self.listeners.borrow_mut().push(callback);
    }
    fn emit(&self, v: Value) {
        let callbacks = self.listeners.borrow().clone();
        for f in callbacks {
            f(v.clone());
        }
    }
    pub fn answer(&self, id: Id, result: Value) {
        if let Some(tx) = self.host.permissions.borrow_mut().remove(&id.key()) {
            let _ = tx.send(result);
        }
    }
    pub fn set_workspace(&self, workspace: WorkspaceHandle) {
        if self.is_remote() {
            return;
        }
        *self.host.workspace.borrow_mut() = workspace;
        let generation = self.host.generation.get() + 1;
        self.host.generation.set(generation);
        self.notify(
            "_wasm_agent/workspace_changed",
            json!({"generation":generation}),
        );
    }
    pub async fn list_workspace(&self, path: &str) -> Result<Vec<(String, bool)>, BrokerError> {
        if self.is_remote() {
            return Err(BrokerError::Agent(
                "The active workspace is on the Goose server".into(),
            ));
        }
        self.host
            .list(path)
            .await
            .map_err(|e| BrokerError::Agent(e.to_string()))
    }
    pub async fn write_upload(&self, path: &str, bytes: &[u8]) -> Result<(), BrokerError> {
        if self.is_remote() {
            return Err(BrokerError::Agent(
                "Upload to the server workspace is not configured".into(),
            ));
        }
        if self.snapshot().read_only {
            return Err(BrokerError::Agent("工作區為唯讀，不能上傳".into()));
        }
        let path = agent_wire::workspace_path(&format!("/workspace/{path}"))
            .map_err(|e| BrokerError::Agent(e.to_string()))?;
        self.host
            .write_bytes(&path, bytes)
            .await
            .map_err(|e| BrokerError::Agent(e.to_string()))
    }
    pub fn update_config(&self, config: &broker::ProviderConfig) {
        self.notify("_wasm_agent/provider_config", json!({"config":config}));
    }
    pub fn shutdown(self: &Rc<Self>) {
        if self.closed.get() || self.shutdown_started.replace(true) {
            return;
        }
        if self.is_remote() {
            self.close();
            return;
        }
        self.host.closing.set(true);
        if let (Some(window), Ok(event)) = (
            web_sys::window(),
            web_sys::Event::new("wasm-agent-browser-lock-v1"),
        ) {
            let _ = window.dispatch_event(&event);
        }
        self.host.streams.borrow_mut().clear();
        for (_, handle) in self.host.reads.borrow_mut().drain() {
            handle.abort();
        }
        let client = self.clone();
        wasm_bindgen_futures::spawn_local(async move {
            let request = std::pin::pin!(client.peer.request("_wasm_agent/shutdown", json!({})));
            let deadline = std::pin::pin!(gloo_timers::future::TimeoutFuture::new(2000));
            let _ = futures::future::select(request, deadline).await;
            client.close();
        });
    }
    pub async fn shutdown_and_wait(self: &Rc<Self>) {
        if self.closed.get() {
            return;
        }
        let (tx, rx) = oneshot::channel();
        self.shutdown_waiters.borrow_mut().push(tx);
        self.shutdown();
        let _ = rx.await;
    }
    pub fn close(&self) {
        if self.closed.replace(true) {
            return;
        }
        self.peer.close();
        self.host.close();
        for tx in self.shutdown_waiters.borrow_mut().drain(..) {
            let _ = tx.send(());
        }
        self.listeners.borrow_mut().clear();
        self.worker.close();
    }
}
impl Drop for RuntimeClient {
    fn drop(&mut self) {
        self.close();
        if let Some(target) = self.worker.target() {
            let _ = target.remove_event_listener_with_callback(
                "message",
                self._message.as_ref().unchecked_ref(),
            );
            let _ = target
                .remove_event_listener_with_callback("error", self._error.as_ref().unchecked_ref());
        }
    }
}
include!("remote_client.rs");
include!("session_client.rs");
include!("acp_settings.rs");
include!("voice.rs");
#[wasm_bindgen]
pub struct AcpClient {
    inner: Rc<SessionClient>,
}
pub async fn storage_estimate() -> Result<(Option<f64>, Option<f64>), JsValue> {
    let window = web_sys::window().ok_or_else(|| JsValue::from_str("Window unavailable"))?;
    let navigator = js_sys::Reflect::get(&window, &"navigator".into())?;
    let storage = js_sys::Reflect::get(&navigator, &"storage".into())?;
    if storage.is_null() || storage.is_undefined() {
        return Err(JsValue::from_str("Storage estimate unavailable"));
    }
    let estimate: js_sys::Function = js_sys::Reflect::get(&storage, &"estimate".into())?
        .dyn_into()
        .map_err(|_| JsValue::from_str("Storage estimate unavailable"))?;
    let result =
        wasm_bindgen_futures::JsFuture::from(js_sys::Promise::resolve(&estimate.call0(&storage)?))
            .await?;
    let number = |key: &str| {
        js_sys::Reflect::get(&result, &key.into())
            .ok()
            .and_then(|v| v.as_f64())
            .filter(|n| n.is_finite() && *n >= 0.0)
    };
    Ok((number("usage"), number("quota")))
}
#[wasm_bindgen]
impl AcpClient {
    /// Browser-wide estimates for this origin; unavailable fields remain null.
    #[wasm_bindgen(js_name = storageEstimate)]
    pub async fn storage_estimate(&self) -> Result<String, JsValue> {
        let (usage, quota) = storage_estimate().await?;
        Ok(json!({"usage":usage,"quota":quota}).to_string())
    }
    #[wasm_bindgen(js_name=unlockRecovery)]
    pub async fn unlock_recovery(key: String) -> Result<AcpClient, JsValue> {
        let broker =
            broker::unlock_with_recovery(&key).map_err(|e| JsValue::from_str(&e.to_string()))?;
        let inner = SessionClient::connect(Arc::new(broker))
            .await
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        Ok(Self { inner })
    }
    #[wasm_bindgen(js_name=unlockPasskey)]
    pub async fn unlock_passkey() -> Result<AcpClient, JsValue> {
        let broker = broker::unlock_with_passkey()
            .await
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        let inner = SessionClient::connect(Arc::new(broker))
            .await
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        Ok(Self { inner })
    }
    #[wasm_bindgen(js_name=unlockRecoveryLocal)]
    pub async fn unlock_recovery_local(key: String) -> Result<AcpClient, JsValue> {
        let broker = broker::unlock_with_recovery(&key).map_err(js_error)?;
        Ok(Self {
            inner: SessionClient::connect(Arc::new(broker))
                .await
                .map_err(js_error)?,
        })
    }
    #[wasm_bindgen(js_name=unlockPasskeyLocal)]
    pub async fn unlock_passkey_local() -> Result<AcpClient, JsValue> {
        let broker = broker::unlock_with_passkey().await.map_err(js_error)?;
        Ok(Self {
            inner: SessionClient::connect(Arc::new(broker))
                .await
                .map_err(js_error)?,
        })
    }
    #[wasm_bindgen(js_name=markdownEvents)]
    pub fn markdown_events(input: String) -> String {
        use pulldown_cmark::{Event, Options, Parser, Tag};
        let events: Vec<_> = Parser::new_ext(
            &input,
            Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH,
        )
        .filter_map(|event| {
            Some(match event {
                Event::Start(tag) => match tag {
                    Tag::Paragraph => json!(["open", "p"]),
                    Tag::Heading { level, .. } => json!(["open", format!("h{}", level as u8)]),
                    Tag::BlockQuote(_) => json!(["open", "blockquote"]),
                    Tag::CodeBlock(_) => json!(["open", "pre"]),
                    Tag::List(number) => {
                        json!(["open", if number.is_some() { "ol" } else { "ul" }])
                    }
                    Tag::Item => json!(["open", "li"]),
                    Tag::Table(_) => json!(["open", "table"]),
                    Tag::TableHead => json!(["open", "thead"]),
                    Tag::TableRow => json!(["open", "tr"]),
                    Tag::TableCell => json!(["open", "td"]),
                    Tag::Emphasis => json!(["open", "em"]),
                    Tag::Strong => json!(["open", "strong"]),
                    Tag::Strikethrough => json!(["open", "del"]),
                    Tag::Link { dest_url, .. } => json!(["link", dest_url.as_ref()]),
                    _ => json!(["open", "span"]),
                },
                Event::End(_) => json!(["close"]),
                Event::Text(text) | Event::Html(text) | Event::InlineHtml(text) => {
                    json!(["text", text.as_ref()])
                }
                Event::Code(text) => json!(["code", text.as_ref()]),
                Event::SoftBreak => json!(["text", "\n"]),
                Event::HardBreak => json!(["break"]),
                Event::Rule => json!(["rule"]),
                _ => return None,
            })
        })
        .collect();
        json!(events).to_string()
    }
    #[wasm_bindgen(js_name=providerCatalog)]
    pub fn provider_catalog() -> String {
        json!(
            broker::catalog::providers()
                .into_iter()
                .map(|p| json!({"id":p.id,"name":p.name,"config":p.config,"models":p.models}))
                .collect::<Vec<_>>()
        )
        .to_string()
    }
    #[wasm_bindgen(js_name=setupVault)]
    pub async fn setup_vault(
        config: String,
        secret: String,
        name: String,
        key_only: Option<bool>,
    ) -> Result<String, JsValue> {
        let cfg: broker::ProviderConfig = serde_json::from_str(&config).map_err(js_error)?;
        let setup = broker::setup_with_unlock(cfg, secret, name, !key_only.unwrap_or(false))
            .await
            .map_err(js_error)?;
        Ok(
            json!({"recovery":setup.recovery_key.as_str(), "passkeyEnabled":setup.passkey_enabled})
                .to_string(),
        )
    }
    #[wasm_bindgen(js_name=backupVault)]
    pub fn backup_vault(&self, include_settings: bool) -> Result<String, JsValue> {
        self.ui_broker()?
            .backup_vault(include_settings)
            .map_err(js_error)
    }
    /// Payload vault for a backup plus the backup code sealing it. With
    /// settings included the vault carries a one-time slot under that code
    /// so the importing device can rebind its own passkey.
    #[wasm_bindgen(js_name=prepareBackupVault)]
    pub fn prepare_backup_vault(&self, include_settings: bool) -> Result<String, JsValue> {
        let (vault, recovery) = self
            .ui_broker()?
            .prepare_backup_vault(include_settings)
            .map_err(js_error)?;
        Ok(json!({"vault":vault,"recovery":recovery.as_str()}).to_string())
    }
    #[wasm_bindgen(js_name=sealBackup)]
    pub fn seal_backup(payload: &[u8], recovery: String) -> Result<String, JsValue> {
        let recovery = zeroize::Zeroizing::new(recovery);
        let key = vault::RecoveryKey::parse(&recovery).map_err(js_error)?;
        let archive = vault::backup::seal_with_key(payload, &key).map_err(js_error)?;
        Ok(json!({"archive":archive}).to_string())
    }
    /// Does this payload vault carry a backup slot (i.e. can the backup
    /// code rebind a passkey on this device)?
    #[wasm_bindgen(js_name=backupCanBind)]
    pub fn backup_can_bind(vault_json: String) -> bool {
        vault::VaultFile::from_json(&vault_json)
            .map(|file| file.backup_slot().is_some())
            .unwrap_or(false)
    }
    /// Verify the backup code against the payload vault and bind this
    /// device's passkey, replacing the old device's slots. Binding
    /// failure errors out; the caller must abort the import and write
    /// nothing. Returns the vault JSON to persist plus a fresh recovery
    /// key.
    #[wasm_bindgen(js_name=rebindBackupVault)]
    pub async fn rebind_backup_vault(
        vault_json: String,
        backup_code: String,
        key_only: Option<bool>,
    ) -> Result<String, JsValue> {
        let backup_code = zeroize::Zeroizing::new(backup_code);
        let outcome = broker::rebind_backup_vault(&vault_json, &backup_code, key_only.unwrap_or(false))
            .await
            .map_err(js_error)?;
        Ok(json!({
            "vault": outcome.vault_json,
            "recovery": outcome.recovery.as_ref().map(|key| key.as_str()),
            "passkeyBound": outcome.passkey_bound,
            "legacy": outcome.legacy,
        })
        .to_string())
    }
    #[wasm_bindgen(js_name=openBackup)]
    pub fn open_backup(archive: String, recovery: String) -> Result<Vec<u8>, JsValue> {
        let recovery = zeroize::Zeroizing::new(recovery);
        Ok(vault::backup::open(&archive, &recovery)
            .map_err(js_error)?
            .to_vec())
    }
    pub fn profiles(&self) -> Result<String, JsValue> {
        Ok(json!(self.ui_broker()?.profiles().map_err(js_error)?).to_string())
    }
    #[wasm_bindgen(js_name=saveProvider)]
    pub fn save_provider(
        &self,
        name: String,
        config: String,
        secret: String,
        create: bool,
        profile_id: Option<String>,
    ) -> Result<(), JsValue> {
        let cfg: broker::ProviderConfig = serde_json::from_str(&config).map_err(js_error)?;
        let b = self.ui_broker()?;
        if create {
            b.add_profile(&name, cfg, secret)
        } else if let Some(id) = profile_id {
            b.update_provider(&id, &name, cfg, secret)
        } else {
            b.save_named_provider(&name, cfg, secret)
        }
        .map_err(js_error)
    }
    #[wasm_bindgen(js_name=selectProfile)]
    pub fn select_profile(&self, id: String, default: bool) -> Result<(), JsValue> {
        self.ui_broker()?
            .select_profile(&id, default)
            .map_err(js_error)
    }
    #[wasm_bindgen(js_name=deleteProfile)]
    pub async fn delete_profile(&self, id: String) -> Result<(), JsValue> {
        self.ui_broker()?
            .delete_profile(&id)
            .await
            .map_err(js_error)
    }
    #[wasm_bindgen(js_name=forgetPlanLogin)]
    pub async fn forget_plan_login(&self) -> Result<(), JsValue> {
        self.ui_broker()?
            .forget_plan_login()
            .await
            .map_err(js_error)
    }
    #[wasm_bindgen(js_name=documentBases)]
    pub fn document_bases() -> String {
        json!(broker::document_bases()).to_string()
    }
    #[wasm_bindgen(js_name=documentTarget)]
    pub fn document_target(&self) -> Result<String, JsValue> {
        Ok(json!(self.ui_broker()?.document_target()).to_string())
    }
    #[wasm_bindgen(js_name=modelCatalog)]
    pub async fn model_catalog(&self) -> Result<String, JsValue> {
        Ok(json!(self.ui_broker()?.model_catalog().await.map_err(js_error)?).to_string())
    }
    // Current local workspace, not a handle cached by a previous Vault/session.
    // Host bootstrap only; the isolated plugin receives a read-only File, never this handle.
    #[wasm_bindgen(js_name=localWorkspaceFolder)]
    pub fn local_workspace_folder(&self) -> Result<JsValue, JsValue> {
        if self.inner.closed.get() {
            return Err(JsValue::from_str("ui.tools.unavailable"));
        }
        Ok(match &*self.inner.local.host.workspace.borrow() {
            WorkspaceHandle::Sandbox => JsValue::NULL,
            WorkspaceHandle::Folder(handle) => handle.as_js().clone(),
        })
    }
    #[wasm_bindgen(js_name=pickWorkspace)]
    pub async fn pick_workspace(&self) -> Result<String, JsValue> {
        let picker = broker::fsa::pick().map_err(js_error)?;
        if let Some(handle) = picker.await.map_err(js_error)? {
            broker::idb::put("workspace", handle.as_js())
                .await
                .map_err(js_error)?;
            let name = handle.name();
            self.inner.set_workspace(WorkspaceHandle::Folder(handle));
            Ok(name)
        } else {
            Ok(String::new())
        }
    }
    #[wasm_bindgen(js_name=restoreWorkspace)]
    pub async fn restore_workspace(&self, authorize: bool) -> Result<String, JsValue> {
        let saved = broker::idb::get("workspace")
            .await
            .map_err(js_error)?
            .and_then(broker::fsa::DirHandle::from_js);
        let Some(handle) = saved else {
            return Ok("sandbox".into());
        };
        let allowed = if authorize {
            handle
                .request_permission()
                .map_err(js_error)?
                .await
                .map_err(js_error)?
        } else {
            handle.has_permission().await
        };
        if !allowed {
            return Ok("needs-permission".into());
        }
        let name = handle.name();
        self.inner.set_workspace(WorkspaceHandle::Folder(handle));
        Ok(name)
    }
    #[wasm_bindgen(js_name=uploadDirectory)]
    pub async fn upload_directory(&self, path: String, bytes: Vec<u8>) -> Result<(), JsValue> {
        if path.is_empty()
            || path.contains('\\')
            || path
                .split('/')
                .any(|p| p.is_empty() || p == "." || p == "..")
        {
            return Err(JsValue::from_str("ui.invalid_file_path.e27214fc"));
        }
        self.inner
            .write_upload(&format!("uploads/{path}"), &bytes)
            .await
            .map_err(js_error)
    }
    #[wasm_bindgen(js_name=uploadRoot)]
    pub async fn upload_root(&self, name: String) -> Result<String, JsValue> {
        if name.is_empty()
            || name == "."
            || name == ".."
            || name.contains('/')
            || name.contains('\\')
        {
            return Err(JsValue::from_str("無效的檔名"));
        }
        let entries = self
            .inner
            .list_workspace("uploads")
            .await
            .map_err(js_error)?;
        if !entries.iter().any(|(existing, _)| existing == &name) {
            return Ok(name);
        }
        for n in 1.. {
            let candidate = format!("{name} ({n})");
            if !entries.iter().any(|(existing, _)| existing == &candidate) {
                return Ok(candidate);
            }
        }
        unreachable!()
    }
    #[wasm_bindgen(js_name=uploadFile)]
    pub async fn upload_file(&self, name: String, bytes: Vec<u8>) -> Result<String, JsValue> {
        if self.inner.is_remote() {
            return Err(JsValue::from_str("Remote 上傳尚未支援"));
        }
        if name.is_empty()
            || name == "."
            || name == ".."
            || name.contains('/')
            || name.contains('\\')
        {
            return Err(JsValue::from_str("無效的檔名"));
        }
        let entries = self
            .inner
            .list_workspace("uploads")
            .await
            .map_err(js_error)?;
        let mut path = format!("uploads/{name}");
        if entries.iter().any(|(existing, _)| existing == &name) {
            let (stem, ext) = name
                .rfind('.')
                .filter(|i| *i > 0)
                .map(|i| name.split_at(i))
                .unwrap_or((&name, ""));
            for index in 1.. {
                let candidate = format!("{stem} ({index}){ext}");
                if !entries.iter().any(|(existing, _)| existing == &candidate) {
                    path = format!("uploads/{candidate}");
                    break;
                }
            }
        }
        self.inner
            .write_upload(&path, &bytes)
            .await
            .map_err(js_error)?;
        Ok(path)
    }
    #[wasm_bindgen(js_name=uploadRemote)]
    pub async fn upload_remote(
        &self,
        session_id: String,
        path: String,
        bytes: Vec<u8>,
    ) -> Result<String, JsValue> {
        self.inner
            .upload_remote(&session_id, &path, &bytes)
            .await
            .map_err(js_error)
    }
    #[wasm_bindgen(js_name=remoteAttachment)]
    pub fn remote_attachment(
        &self,
        session_id: String,
        name: String,
        mime: String,
        bytes: Vec<u8>,
    ) -> Result<String, JsValue> {
        self.inner
            .remote_attachment(&session_id, &name, &mime, &bytes)
            .map(|v| v.to_string())
            .map_err(js_error)
    }
    #[wasm_bindgen(js_name=useSandbox)]
    pub async fn use_sandbox(&self) -> Result<(), JsValue> {
        broker::idb::delete("workspace").await.map_err(js_error)?;
        self.inner.set_workspace(WorkspaceHandle::Sandbox);
        Ok(())
    }
    pub async fn request(&self, method: String, params: String) -> Result<String, JsValue> {
        let params =
            serde_json::from_str(&params).map_err(|e| JsValue::from_str(&e.to_string()))?;
        self.inner
            .request(&method, params)
            .await
            .map(|v| v.to_string())
            .map_err(|e| JsValue::from_str(&e.to_string()))
    }
    #[wasm_bindgen(js_name=lastKeyBudget)]
    pub fn last_key_budget(&self) -> Result<Option<String>, JsValue> {
        Ok(self.ui_broker()?.last_key_budget())
    }
    #[wasm_bindgen(js_name=budgetProvider)]
    pub fn budget_provider(&self) -> Result<Option<String>, JsValue> {
        Ok(self.ui_broker()?.budget_provider().map(str::to_owned))
    }
    #[wasm_bindgen(js_name=providerBudget)]
    pub async fn provider_budget(&self) -> Result<String, JsValue> {
        Ok(self.ui_broker()?.provider_budget().await.to_string())
    }
    #[wasm_bindgen(js_name=publicConfig)]
    pub fn public_config(&self, profile_id: Option<String>) -> Result<String, JsValue> {
        let broker = self.ui_broker()?;
        let cfg = match profile_id {
            Some(id) => broker.provider_config(&id).map_err(js_error)?,
            None => broker.current_config(),
        };
        Ok(json!(cfg).to_string())
    }
    pub fn preferences(&self) -> Result<String, JsValue> {
        let prefs = self.ui_broker()?.ui_preferences().map_err(js_error)?;
        Ok(json!(prefs).to_string())
    }
    #[wasm_bindgen(js_name=savePreferences)]
    pub fn save_preferences(&self, value: String) -> Result<(), JsValue> {
        let prefs: broker::UiPreferences = serde_json::from_str(&value).map_err(js_error)?;
        if ![0, 1, 5, 15, 30, 60].contains(&prefs.idle_minutes) {
            return Err(JsValue::from_str("unsupported idle interval"));
        }
        self.ui_broker()?
            .save_ui_preferences(&prefs)
            .map_err(js_error)?;
        self.inner
            .local
            .notify("_wasm_agent/locale", json!({"locale": prefs.locale.code()}));
        Ok(())
    }
    pub fn passkeys(&self) -> Result<String, JsValue> {
        Ok(json!(self.ui_broker()?.passkey_slots().map_err(js_error)?).to_string())
    }
    #[wasm_bindgen(js_name=addPasskey)]
    pub async fn add_passkey(&self) -> Result<(), JsValue> {
        let broker = self.ui_broker()?;
        let key = "ui-passkey";
        if self.inner.local.host.reads.borrow().contains_key(key) {
            return Err(JsValue::from_str("enrollment is in progress"));
        }
        let (handle, reg) = futures::future::AbortHandle::new_pair();
        self.inner
            .local
            .host
            .reads
            .borrow_mut()
            .insert(key.into(), handle);
        let result = futures::future::Abortable::new(broker.add_passkey(), reg).await;
        self.inner.local.host.reads.borrow_mut().remove(key);
        result
            .map_err(|_| JsValue::from_str("enrollment cancelled"))?
            .map_err(js_error)
    }
    /// True when the stored vault still carries its one-time backup slot
    /// (imported without decoupling); settings offers one-click decoupling.
    #[wasm_bindgen(js_name=backupPending)]
    pub fn backup_pending(&self) -> Result<bool, JsValue> {
        self.ui_broker()?
            .backup_decoupling_pending()
            .map_err(js_error)
    }
    /// Bind this device's passkey and drop every old slot (original
    /// passkeys, old recovery, backup slot); returns the fresh recovery
    /// key. A failed ceremony writes nothing.
    #[wasm_bindgen(js_name=decoupleBackup)]
    pub async fn decouple_backup(&self) -> Result<String, JsValue> {
        let broker = self.ui_broker()?;
        let key = "ui-passkey";
        if self.inner.local.host.reads.borrow().contains_key(key) {
            return Err(JsValue::from_str("enrollment is in progress"));
        }
        let (handle, reg) = futures::future::AbortHandle::new_pair();
        self.inner
            .local
            .host
            .reads
            .borrow_mut()
            .insert(key.into(), handle);
        let result = futures::future::Abortable::new(broker.decouple_backup(), reg).await;
        self.inner.local.host.reads.borrow_mut().remove(key);
        Ok(result
            .map_err(|_| JsValue::from_str("enrollment cancelled"))?
            .map_err(js_error)?
            .to_string())
    }
    #[wasm_bindgen(js_name=removePasskey)]
    pub fn remove_passkey(&self, credential: String) -> Result<(), JsValue> {
        self.ui_broker()?
            .remove_passkey(&credential)
            .map_err(js_error)
    }
    #[wasm_bindgen(js_name=regenerateRecovery)]
    pub fn regenerate_recovery(&self) -> Result<String, JsValue> {
        Ok(self
            .ui_broker()?
            .regenerate_recovery()
            .map_err(js_error)?
            .to_string())
    }
    pub fn state(&self) -> String {
        json!(self.inner.snapshot()).to_string()
    }
    pub fn subscribe(&self, f: js_sys::Function) {
        self.inner.subscribe(Rc::new(move |v| {
            let _ = f.call1(&JsValue::NULL, &v.to_string().into());
        }));
    }
    pub fn respond(&self, id: String, result: String) -> Result<(), JsValue> {
        let id: Id = serde_json::from_str(&id).map_err(|e| JsValue::from_str(&e.to_string()))?;
        let result =
            serde_json::from_str(&result).map_err(|e| JsValue::from_str(&e.to_string()))?;
        self.inner.answer(id, result);
        Ok(())
    }
    pub fn cancel(&self) {
        self.inner.notify(
            "session/cancel",
            json!({"sessionId":self.inner.snapshot().active}),
        );
    }
    pub async fn close(&self) {
        self.inner.shutdown_and_wait().await;
    }
}

fn js_error(error: impl std::fmt::Display) -> JsValue {
    JsValue::from_str(&error.to_string())
}
impl AcpClient {
    fn ui_broker(&self) -> Result<Arc<Broker>, JsValue> {
        if self.inner.closed.get() || self.inner.local.shutdown_started.get() {
            return Err(JsValue::from_str("locked"));
        }
        self.inner.local.host.broker().map_err(js_error)
    }
}

include!("remote_files.rs");
include!("remote_extensions.rs");

include!("local_mcp.rs");

fn mcp_settings(broker: &Broker, params: &Value, compare: bool) -> Result<Value, BrokerError> {
    if params["action"] == "save" {
        if compare && params["previous"] != json!(broker.local_mcp()?) {
            return Err(BrokerError::Agent(
                "MCP servers changed. Read settings and retry.".into(),
            ));
        }
        let servers: Vec<broker::RemoteMcp> = serde_json::from_value(params["servers"].clone())?;
        if compare {
            let previous = broker.local_mcp()?;
            check_authenticated_mcp(&previous, &servers)?;
        }
        broker.save_local_mcp(servers)?;
    }
    Ok(json!(broker.local_mcp()?))
}

fn background_context(session: &Snapshot) -> String {
    let mut context = Vec::new();
    let mut bytes = 0;
    for (user, text) in session.transcript.iter().rev().take(16) {
        let addition = format!("{}: {}", if *user { "User" } else { "Assistant" }, text);
        if bytes + addition.len() > 24 * 1024 - 16 {
            break;
        }
        bytes += addition.len();
        context.push(addition);
    }
    context.reverse();
    context.join("\n")
}

const BACKGROUND_TOOLS: &[&str] = &[
    "read_file",
    "write_file",
    "str_replace",
    "list_dir",
    "delete_file",
    "grep",
    "export_document",
    "todo_write",
    "todo_read",
    "glob",
    "file_info",
    "delegate",
    "propose_memory",
    "manage_schedule",
    "browser_capabilities",
    "browser_open",
    "browser_snapshot",
    "browser_action",
    "remember",
    "retrieve",
    "forget",
    "knowledge_search",
    "knowledge_write",
    "list_skills",
    "load_skill",
];

/// Build a signed background ticket + custodian provision payload.
/// The credential bundle goes only to the custodian (extension-sealed in
/// tier A, memory-only in tier B/C); the job row carries the ticket and
/// an encrypted payload, never a provider snapshot.
async fn background_ticket(
    broker: &Broker,
    provider_id: Option<&str>,
    scope_override: &Value,
    due: u64,
    recurring: bool,
    reminder: bool,
) -> Result<(Value, Value), RpcError> {
    let bundle = if reminder {
        None
    } else {
        Some(
            broker
                .background_credential_bundle(provider_id)
                .await
                .map_err(error)?,
        )
    };
    let (mac_key, revoke_epoch) = broker.ticket_key_export().map_err(error)?;
    let now = js_sys::Date::now() as u64;
    let expires_at = if recurring {
        now + 90 * 86_400_000
    } else {
        due + 7 * 86_400_000
    };
    let mut origins: Vec<String> = Vec::new();
    if let Some(bundle) = &bundle {
        if let Ok(tuple) =
            serde_json::from_str::<Value>(bundle["provider"].as_str().unwrap_or_default())
        {
            if let Some(base) = tuple[0]["base_url"].as_str() {
                // A connection-proxy scheme needs the plugin frame mounted
                // in the app tab; the background custodian cannot carry it.
                // Refuse at schedule time with the reason instead of
                // signing a ticket that can only fail later.
                if broker::is_proxy_scheme_url(base) {
                    return Err(error(
                        "BG_NEEDS_ATTENTION: provider endpoint uses a connection-proxy scheme, which is foreground-only (app tab open); background schedules cannot use it",
                    ));
                }
                if let Some((scheme, rest)) = base.split_once("://") {
                    let authority = rest.split('/').next().unwrap_or_default();
                    if !authority.is_empty() && !authority.contains('@') {
                        origins.push(format!("{scheme}://{authority}"));
                    }
                }
            }
        }
        if bundle["kind"] == "ChatGptPlan" {
            origins.push("https://auth.openai.com".into());
            origins.push("https://chatgpt.com".into());
            origins.push("https://api.openai.com".into());
        }
    }
    let pick = |key: &str, default: Value| -> Value {
        if scope_override[key].is_null() {
            default
        } else {
            scope_override[key].clone()
        }
    };
    // Normalize scope origins before the ticket is signed, so the
    // ticket, the grant lists and the custodian intersection all name
    // the identical origin serialization. Anything that is not a bare
    // http(s) origin (path/query/fragment/credentials/other scheme)
    // is refused here instead of being signed into a ticket that can
    // never match a grant — or worse, matches the wrong one.
    let normalize_origins = |value: Value| -> Result<Value, RpcError> {
        let Some(items) = value.as_array() else {
            return Err(error("BG_INVALID: scope origins must be an array"));
        };
        let mut normalized: Vec<Value> = Vec::new();
        for item in items {
            let parsed = item
                .as_str()
                .and_then(|o| url::Url::parse(o).ok())
                .filter(|u| {
                    matches!(u.scheme(), "http" | "https")
                        && u.username().is_empty()
                        && u.password().is_none()
                        && matches!(u.path(), "" | "/")
                        && u.query().is_none()
                        && u.fragment().is_none()
                });
            let Some(parsed) = parsed else {
                return Err(error(format!(
                    "BG_INVALID: invalid schedule scope origin: {item}"
                )));
            };
            let origin = json!(parsed.origin().ascii_serialization());
            if !normalized.contains(&origin) {
                normalized.push(origin);
            }
        }
        Ok(Value::Array(normalized))
    };
    let scope = if reminder {
        json!({"tools": [], "writePaths": [], "readPaths": [], "origins": [],
               "browserOrigins": [], "browserActions": [], "plugins": [],
               "memory": "none"})
    } else {
        json!({
            "tools": pick("tools", json!(BACKGROUND_TOOLS)),
            "writePaths": pick("writePaths", json!([""])),
            "readPaths": pick("readPaths", json!([""])),
            "origins": normalize_origins(pick("origins", json!(origins)))?,
            "browserOrigins": normalize_origins(pick("browserOrigins", json!([])))?,
            "browserActions": pick("browserActions", json!([])),
            "plugins": pick("plugins", json!([])),
            "memory": pick("memory", json!("readwrite")),
        })
    };
    let delegated_tools = ["browserOrigins", "browserActions", "plugins"]
        .iter()
        .any(|key| {
            scope[*key]
                .as_array()
                .is_some_and(|items| !items.is_empty())
        });
    let tier = if delegated_tools
        || bundle
            .as_ref()
            .is_some_and(|bundle| bundle["extensionProxy"] == true)
    {
        "A"
    } else {
        "B"
    };
    let mut ticket = json!({
        "v": 2,
        "ticketId": Broker::new_ticket_id().map_err(error)?,
        "issuedBy": "app",
        "parentTicketId": null,
        "providerRef": bundle.as_ref().map(|b| b["providerRef"].clone()),
        "secret": bundle.as_ref().map(|b| b["secret"].clone()).unwrap_or(json!(false)),
        "tier": tier,
        "scope": scope,
        "budget": {"maxTurns": 64, "maxWallMs": 1800000, "maxRuns": 32,
                   "perRunDeadlineMs": 60000},
        "expiresAt": expires_at,
        "revokeEpoch": revoke_epoch,
    });
    if !reminder && let Some(plugins)=ticket["scope"]["plugins"].as_array().filter(|v|!v.is_empty()){
        if !scope_override["pluginRevisions"].as_array().is_some_and(|revisions| revisions.len()==plugins.len() && revisions.iter().all(Value::is_string)){
            return Err(RpcError::invalid("BG_PLUGIN_UNAVAILABLE: missing revision"));
        }
        ticket["pluginRevisions"]=scope_override["pluginRevisions"].clone();
    }
    let mac = broker.sign_ticket(&ticket).map_err(error)?;
    ticket["mac"] = json!(mac);
    let provision = json!({
        "macKey": mac_key,
        "revokeEpoch": revoke_epoch,
        "credentials": bundle.map(|b| vec![b]).unwrap_or_default(),
    });
    Ok((ticket, provision))
}

async fn background_job(broker: &Broker, p: Value) -> Result<Value, RpcError> {
    if background_command(json!({"action":"policy"})).await?["enabled"] != true {
        return Err(error("BG_DISABLED"));
    }
    let task = field(&p, "task")?;
    if task.trim().is_empty() || task.len() > 32 * 1024 {
        return Err(RpcError::invalid(
            "BG_INVALID_TASK: task must be non-empty text up to 8192 bytes",
        ));
    }
    let due = p["due"]
        .as_u64()
        .unwrap_or_else(|| js_sys::Date::now() as u64);
    let (ticket, provision) = background_ticket(
        broker,
        p["providerId"].as_str(),
        &Value::Null,
        due,
        false,
        false,
    )
    .await?;
    background_command(
        json!({"action":p["action"],"ticket":ticket,"provision":provision,
        "due":due,
        "payload":{"task":task,"context":p["context"],"source":p["source"],
                   "sessionId":p["sessionId"],"readWorkspace":p["readWorkspace"] == true}}),
    )
    .await
}

async fn background_command(p: Value) -> Result<Value, RpcError> {
    let source = zeroize::Zeroizing::new(p.to_string());
    drop(p);
    let promise = background_request(&source).map_err(|e| error(format!("{e:?}")))?;
    drop(source);
    let response = wasm_bindgen_futures::JsFuture::from(promise)
        .await
        .map_err(|e| error(format!("{e:?}")))?;
    serde_json::from_str(
        &response
            .as_string()
            .ok_or_else(|| error("Invalid background response"))?,
    )
    .map_err(error)
}

async fn run_acp(
    profile: broker::RemoteGoose,
    task: &str,
    timeout_ms: u32,
) -> Result<Value, RpcError> {
    // The raw task is checked before summarization. Allow space for the
    // summary, pinned messages, JSON escaping and checkpoint here.
    if task.trim().is_empty() || task.len() > 32 * 1024 {
        return Err(RpcError::invalid("ACP handoff must contain 1–32768 bytes"));
    }
    profile.validate().map_err(error)?;
    let transport = RemoteHttp::new(&profile.endpoint, &profile.secret, profile.connection).map_err(error)?;
    let outbound = transport.clone();
    let peer = Peer::new("delegate", move |frame| outbound.post(&frame));
    transport.attach(&peer);

    let session = Rc::new(RefCell::new(String::new()));
    struct Connection {
        transport: Rc<RemoteHttp>,
        session: Rc<RefCell<String>>,
        finished: bool,
    }
    impl Drop for Connection {
        fn drop(&mut self) {
            let id = self.session.borrow().clone();
            if self.finished || id.is_empty() {
                self.transport.terminate();
            } else {
                self.transport.cancel_before_close(id);
            }
        }
    }
    let mut connection = Connection {
        transport,
        session: session.clone(),
        finished: false,
    };
    peer.handler(Rc::new(|_, method, _| {
        Box::pin(async move {
            if method == "session/request_permission" {
                Ok(json!({"outcome":{"outcome":"cancelled"}}))
            } else {
                Err(RpcError::method())
            }
        })
    }));
    let text = Rc::new(RefCell::new(String::new()));
    let (incoming_session, incoming_text) = (session.clone(), text.clone());
    peer.notifications(Rc::new(move |frame| {
        let params = &frame["params"];
        let update = &params["update"];
        if frame["method"] == "session/update"
            && params["sessionId"].as_str() == Some(incoming_session.borrow().as_str())
            && update["sessionUpdate"] == "agent_message_chunk"
        {
            if let Some(chunk) = update["content"]["text"].as_str() {
                let mut text = incoming_text.borrow_mut();
                let max = 32 * 1024 - text.len();
                let end = (0..=max.min(chunk.len()))
                    .rev()
                    .find(|&i| chunk.is_char_boundary(i))
                    .unwrap_or(0);
                text.push_str(&chunk[..end]);
            }
        }
    }));
    let run = async {
        let init = peer
            .request(
                "initialize",
                json!({
                    "protocolVersion":1,
                    "clientInfo":{"name":"wasm-agent-delegate","version":"0.1.0"},
                    "clientCapabilities":{}
                }),
            )
            .await?;
        if init["protocolVersion"] != 1 {
            return Err(error("Remote agent must support ACP v1"));
        }
        let mut cwd = profile.cwd;
        if cwd.is_empty() && init["agentCapabilities"]["sessionCapabilities"]["list"].is_object() {
            let sessions = peer.request("session/list", json!({})).await?;
            if let Some(path) = sessions["sessions"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|session| session["cwd"].as_str())
                .find(|path| path.starts_with('/') && !path.contains('\0'))
            {
                cwd = path.to_owned();
            }
        }
        if cwd.is_empty() {
            return Err(error(
                "Set the absolute workspace path for this ACP server in Settings",
            ));
        }
        let created = peer
            .request("session/new", json!({"cwd":cwd,"mcpServers":[]}))
            .await?;
        let id = field(&created, "sessionId")?;
        *session.borrow_mut() = id.clone();
        let result = peer
            .request(
                "session/prompt",
                json!({"sessionId":id,"prompt":[{"type":"text","text":task}]}),
            )
            .await?;
        Ok(json!({"sessionId":id,"text":text.borrow().as_str(),"stopReason":result["stopReason"]}))
    };
    let timer = gloo_timers::future::TimeoutFuture::new(timeout_ms);
    match futures::future::select(Box::pin(run), timer).await {
        futures::future::Either::Left((result, _)) => {
            connection.finished = result.is_ok();
            result
        }
        futures::future::Either::Right(_) => Err(error("Remote delegation timed out")),
    }
}

include!("editor.rs");

fn check_authenticated_mcp(
    previous: &[broker::RemoteMcp],
    next: &[broker::RemoteMcp],
) -> Result<(), BrokerError> {
    if previous
        .iter()
        .filter(|row| !row.headers.is_empty())
        .ne(next.iter().filter(|row| !row.headers.is_empty()))
    {
        return Err(BrokerError::Agent(
            "ui.secrets.configure_in_settings".into(),
        ));
    }
    Ok(())
}

#[wasm_bindgen]
impl AcpClient {
    #[wasm_bindgen(js_name = pluginState)]
    pub fn plugin_state(&self, id: String) -> Result<String, JsValue> {
        self.ui_broker()?.plugin_state(&id).map_err(js_error)
    }

    #[wasm_bindgen(js_name = pluginLaunch)]
    pub fn plugin_launch(&self, id: String, resolve: bool) -> Result<String, JsValue> {
        self.ui_broker()?
            .plugin_launch(&id, resolve)
            .map_err(js_error)
    }

    #[wasm_bindgen(js_name = savePluginLaunch)]
    pub fn save_plugin_launch(&self, id: String, settings: String) -> Result<(), JsValue> {
        self.ui_broker()?
            .save_plugin_launch(&id, &settings)
            .map_err(js_error)
    }

    #[wasm_bindgen(js_name = resolvePluginLaunch)]
    pub fn resolve_plugin_launch(&self, id: String, settings: String) -> Result<String, JsValue> {
        self.ui_broker()?
            .resolve_plugin_launch(&id, &settings)
            .map_err(js_error)
    }

    #[wasm_bindgen(js_name = savePluginState)]
    pub fn save_plugin_state(&self, id: String, state: String) -> Result<(), JsValue> {
        self.ui_broker()?
            .save_plugin_state(&id, &state)
            .map_err(js_error)
    }

    #[wasm_bindgen(js_name = importPluginState)]
    pub fn import_plugin_state(&self, id: String, state: String) -> Result<(), JsValue> {
        self.ui_broker()?
            .import_plugin_state(&id, &state)
            .map_err(js_error)
    }

    #[wasm_bindgen(js_name = pluginSecretGrants)]
    pub fn plugin_secret_grants(&self, id: String) -> Result<String, JsValue> {
        let names = self
            .ui_broker()?
            .plugin_secret_grants(&id)
            .map_err(js_error)?;
        Ok(json!(names).to_string())
    }

    #[wasm_bindgen(js_name = grantPluginSecrets)]
    pub fn grant_plugin_secrets(&self, id: String, names: String) -> Result<(), JsValue> {
        self.ui_broker()?
            .grant_plugin_secrets(&id, &names)
            .map_err(js_error)
    }

    #[wasm_bindgen(js_name = revokePluginSecrets)]
    pub fn revoke_plugin_secrets(&self, id: String) -> Result<(), JsValue> {
        self.ui_broker()?
            .revoke_plugin_secrets(&id)
            .map_err(js_error)
    }

    #[wasm_bindgen(js_name = removePluginData)]
    pub fn remove_plugin_data(&self, id: String) -> Result<(), JsValue> {
        self.ui_broker()?.remove_plugin_data(&id).map_err(js_error)
    }

    #[wasm_bindgen(js_name = providerArchive)]
    pub fn provider_archive(&self) -> Result<String, JsValue> {
        let (archive, code) = self.ui_broker()?.provider_archive().map_err(js_error)?;
        Ok(json!({"archive":archive,"code":code.as_str()}).to_string())
    }

    #[wasm_bindgen(js_name = importProviderArchive)]
    pub fn import_provider_archive(&self, archive: String, code: String) -> Result<(), JsValue> {
        let code = zeroize::Zeroizing::new(code);
        self.ui_broker()?.import_provider_archive(&archive, &code).map_err(js_error)
    }

    #[wasm_bindgen(js_name = syncLog)]
    pub fn sync_log(&self, label: String, text: String, seal: bool) -> Result<String, JsValue> {
        if !agent_wire::storage_key(&label) || !(label == "index" || label.starts_with("sessions/")) {
            return Err(JsValue::from_str("invalid sync log label"));
        }
        let broker = self.ui_broker()?;
        if seal {
            broker.seal_blob(&label, text.as_bytes()).map_err(js_error)
        } else {
            String::from_utf8(broker.open_blob(&label, &text).map_err(js_error)?).map_err(js_error)
        }
    }

    // Bind each record and part to a UI-only purpose. A metadata entry
    // cannot substitute for app code or a connection credential.
    #[wasm_bindgen(js_name = appSnapshot)]
    pub fn app_snapshot(&self, id: String, metadata: bool, text: String, seal: bool) -> Result<String, JsValue> {
        if id.len() != 32 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(JsValue::from_str("ui.shelf.failed"));
        }
        let part = if metadata { "meta" } else { "body" };
        let label = format!("app-shelf/v1/{id}/{part}");
        let broker = self.ui_broker()?;
        if seal {
            broker.seal_blob(&label, text.as_bytes()).map_err(js_error)
        } else {
            String::from_utf8(broker.open_blob(&label, &text).map_err(js_error)?).map_err(js_error)
        }
    }

    // UI-only namespace outside the worker's storage_key capability.
    #[wasm_bindgen(js_name = sealConnection)]
    pub fn seal_connection(&self, value: String) -> Result<String, JsValue> {
        let value = zeroize::Zeroizing::new(value);
        self.ui_broker()?.seal_blob("connections/v1", value.as_bytes()).map_err(js_error)
    }

    #[wasm_bindgen(js_name = openConnection)]
    pub fn open_connection(&self, sealed: String) -> Result<String, JsValue> {
        let bytes = self.ui_broker()?.open_blob("connections/v1", &sealed).map_err(js_error)?;
        String::from_utf8(bytes).map_err(js_error)
    }

    #[wasm_bindgen(js_name = secretNames)]
    pub fn secret_names(&self) -> Result<String, JsValue> {
        let names = self.ui_broker()?.secret_names().map_err(js_error)?;
        Ok(json!(names).to_string())
    }

    #[wasm_bindgen(js_name = changeSecret)]
    pub fn change_secret(&self, name: String, value: Option<String>) -> Result<(), JsValue> {
        self.ui_broker()?
            .change_secret(name, value.map(zeroize::Zeroizing::new))
            .map_err(js_error)
    }
}
