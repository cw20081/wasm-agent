//! Bidirectional ACP JSON-RPC over structured-clone-safe JSON strings.
use super::{Id, RpcError, checked_frame};
use futures::{channel::oneshot, future::LocalBoxFuture};
use serde_json::{Value, json};
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    rc::Rc,
};
type Handler = Rc<dyn Fn(Id, String, Value) -> LocalBoxFuture<'static, Result<Value, RpcError>>>;
pub struct Peer {
    prefix: String,
    next: Cell<u64>,
    post: Rc<dyn Fn(String) -> Result<(), String>>,
    pending: RefCell<HashMap<String, oneshot::Sender<Result<Value, RpcError>>>>,
    inflight: RefCell<HashMap<String, futures::future::AbortHandle>>,
    handler: RefCell<Option<Handler>>,
    methods: RefCell<HashMap<String, String>>,
    notify: RefCell<Option<Rc<dyn Fn(Value)>>>,
    closed: Cell<bool>,
}
impl Peer {
    pub fn new(prefix: &str, post: impl Fn(String) -> Result<(), String> + 'static) -> Rc<Self> {
        Rc::new(Self {
            prefix: prefix.into(),
            next: Cell::new(0),
            post: Rc::new(post),
            pending: RefCell::new(HashMap::new()),
            inflight: RefCell::new(HashMap::new()),
            handler: RefCell::new(None),
            methods: RefCell::new(HashMap::new()),
            notify: RefCell::new(None),
            closed: Cell::new(false),
        })
    }
    pub fn handler(&self, f: Handler) {
        *self.handler.borrow_mut() = Some(f);
    }
    pub fn notifications(&self, f: Rc<dyn Fn(Value)>) {
        *self.notify.borrow_mut() = Some(f);
    }
    pub fn send(&self, v: Value) -> Result<(), RpcError> {
        if self.closed.get() {
            return Err(RpcError::internal("connection closed"));
        }
        let text = v.to_string();
        if text.len() > 32 * 1024 * 1024 {
            return Err(RpcError::invalid("RPC frame exceeds 32 MiB"));
        }
        (self.post)(text).map_err(RpcError::internal)
    }
    pub fn notify(&self, method: &str, params: Value) {
        let _ = self.send(json!({"jsonrpc":"2.0","method":method,"params":params}));
    }
    pub async fn request(self: &Rc<Self>, method: &str, params: Value) -> Result<Value, RpcError> {
        let n = self.next.get() + 1;
        self.next.set(n);
        let id = Id::String(format!("{}-{n}", self.prefix));
        let key = id.key();
        let (tx, rx) = oneshot::channel();
        self.pending.borrow_mut().insert(key.clone(), tx);
        let mut guard = Pending {
            peer: Rc::downgrade(self),
            id: id.clone(),
            key,
            method: method.into(),
            params: params.clone(),
            completed: false,
        };
        self.send(json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}))?;
        let result = rx
            .await
            .map_err(|_| RpcError::internal("connection closed"))?;
        guard.completed = true;
        result
    }
    pub fn receive(self: &Rc<Self>, text: &str) {
        let Ok(v) = checked_frame(text) else { return };
        if let Some(method) = v.get("method").and_then(Value::as_str) {
            let params = v.get("params").cloned().unwrap_or(json!({}));
            if method == "_wasm_agent/rpc/cancel" {
                let notify = self.notify.borrow().clone();
                if let Some(notify) = notify {
                    notify(v.clone());
                }
                if let Some(id) = params
                    .get("id")
                    .and_then(|v| serde_json::from_value::<Id>(v.clone()).ok())
                {
                    if self.methods.borrow_mut().remove(&id.key()).as_deref()
                        == Some("session/request_permission")
                    {
                        let _=self.send(json!({"jsonrpc":"2.0","id":id,"result":{"outcome":{"outcome":"cancelled"}}}));
                    }
                    if let Some(h) = self.inflight.borrow_mut().remove(&id.key()) {
                        h.abort();
                    }
                }
                return;
            }
            if let Some(id) = v
                .get("id")
                .and_then(|v| serde_json::from_value::<Id>(v.clone()).ok())
            {
                if self.inflight.borrow().contains_key(&id.key()) {
                    let _=self.send(json!({"jsonrpc":"2.0","id":id,"error":{"code":-32600,"message":"request id is already in flight"}}));
                    return;
                }
                let handler = self.handler.borrow().clone();
                let peer = self.clone();
                let method = method.to_owned();
                let (abort, reg) = futures::future::AbortHandle::new_pair();
                self.inflight.borrow_mut().insert(id.key(), abort);
                self.methods.borrow_mut().insert(id.key(), method.clone());
                wasm_bindgen_futures::spawn_local(async move {
                    let work = async {
                        match handler {
                            Some(h) => h(id.clone(), method, params).await,
                            None => Err(RpcError::method()),
                        }
                    };
                    let outcome = futures::future::Abortable::new(work, reg).await;
                    peer.inflight.borrow_mut().remove(&id.key());
                    peer.methods.borrow_mut().remove(&id.key());
                    if let Ok(result) = outcome {
                        let frame = match result {
                            Ok(result) => json!({"jsonrpc":"2.0","id":id,"result":result}),
                            Err(error) => json!({"jsonrpc":"2.0","id":id,"error":error}),
                        };
                        let _ = peer.send(frame);
                    }
                });
            } else {
                let f = self.notify.borrow().clone();
                if let Some(f) = f {
                    f(v);
                }
            }
        } else if let Some(id) = v
            .get("id")
            .and_then(|v| serde_json::from_value::<Id>(v.clone()).ok())
        {
            if let Some(tx) = self.pending.borrow_mut().remove(&id.key()) {
                let result = if let Some(error) = v.get("error") {
                    let mut detail: RpcError = serde_json::from_value(error.clone())
                        .unwrap_or_else(|_| RpcError::internal("invalid remote error"));
                    if let Some(data) = error.get("data").filter(|d| !d.is_null()) {
                        let text = data
                            .as_str()
                            .map(str::to_owned)
                            .unwrap_or_else(|| data.to_string());
                        detail.message.push_str(": ");
                        detail.message.extend(text.chars().take(2000));
                    }
                    Err(detail)
                } else {
                    Ok(v["result"].clone())
                };
                let _ = tx.send(result);
            }
        }
    }
    pub fn is_closed(&self) -> bool {
        self.closed.get()
    }
    pub fn close(&self) {
        if self.closed.replace(true) {
            return;
        }
        self.pending.borrow_mut().clear();
        for (_, h) in self.inflight.borrow_mut().drain() {
            h.abort();
        }
        self.methods.borrow_mut().clear();
        self.handler.borrow_mut().take();
        self.notify.borrow_mut().take();
    }
}
struct Pending {
    peer: std::rc::Weak<Peer>,
    id: Id,
    key: String,
    method: String,
    params: Value,
    completed: bool,
}
impl Drop for Pending {
    fn drop(&mut self) {
        if let Some(p) = self.peer.upgrade() {
            let pending = p.pending.borrow_mut().remove(&self.key).is_some();
            if pending || !self.completed {
                if self.method == "session/prompt" {
                    p.notify(
                        "session/cancel",
                        json!({"sessionId":self.params["sessionId"]}),
                    );
                } else {
                    p.notify("_wasm_agent/rpc/cancel", json!({"id":self.id}));
                }
            }
        }
    }
}
