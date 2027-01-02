//! Headless Goose runtime. All host capabilities are asynchronous RPC; no Window or UI.
use agent::{Agent, BlobStore, Cipher, Fs, GooseMode, LineStream, ModelBackend};
use agent_wire::{Id, RpcError, SessionRow, Snapshot, acp, peer::Peer};
use async_trait::async_trait;
use serde_json::{Value, json};
use std::{
    cell::{Cell, RefCell},
    rc::Rc,
    sync::Arc,
};
use wasm_bindgen::{JsCast, prelude::*};
fn err(e: impl std::fmt::Display) -> RpcError {
    RpcError::internal(e.to_string())
}
fn text(v: &Value, key: &str) -> Result<String, RpcError> {
    v[key]
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| RpcError::invalid(format!("missing {key}")))
}
#[derive(Clone)]
struct Remote {
    peer: Rc<Peer>,
    browser_turn: Rc<RefCell<Option<BrowserTurnState>>>,
    mcp_names: Rc<RefCell<Vec<String>>>,
    /// Live `run_javascript` runs whose sandbox may call back into
    /// tool dispatch (`_wasm_agent/js_tool`), keyed by run id.
    js_runs: Rc<RefCell<std::collections::HashMap<String, JsRun>>>,
    js_seq: Rc<Cell<u64>>,
}
#[derive(Clone)]
struct JsRun { caller: Arc<dyn agent::JsToolCaller>, stopped: agent::CancellationToken }
impl Remote {
    async fn call(&self, method: &str, p: Value) -> Result<Value, String> {
        // Separate transport metadata from every provider-controlled field.
        let p = if matches!(method, "_wasm_agent/model/open" | "_wasm_agent/model/route" | "_wasm_agent/model/system-one" | "_wasm_agent/ui_tools" | "_wasm_agent/browser") {
            let turns = self.browser_turn.borrow();
            json!({"trace": turns.as_ref().map(|t| &t.trace), "params": p})
        } else { p };
        self.peer
            .request(method, p)
            .await
            .map_err(|e| e.to_string())
    }
}
#[async_trait(?Send)]
impl agent::RemoteDelegate for Remote {
    async fn schedule(&self, mut params: Value) -> Result<Value, String> {
        if let Some(turn)=self.browser_turn.borrow().as_ref(){
            params["sessionId"]=json!(turn.session);
            params["sourceTurn"]=json!(turn.id);
        }
        self.call("_wasm_agent/background/schedule", params).await
    }
    async fn settings(&self, params: Value) -> Result<Value, String> {
        self.call("_wasm_agent/remote/settings", params).await
    }
}
#[async_trait(?Send)]
impl agent::JavaScript for Remote {
    async fn run(
        &self,
        code: &str,
        input: &Value,
        tools: Option<Arc<dyn agent::JsToolCaller>>,
    ) -> Result<String, String> {
        let seq = self.js_seq.get() + 1;
        self.js_seq.set(seq);
        let run_id = format!("js-run-{seq}");
        if let Some(tools) = tools {
            self.js_runs.borrow_mut().insert(run_id.clone(), JsRun {
                caller: tools, stopped: agent::CancellationToken::new()
            });
        }
        struct RunGuard<'a>(&'a Remote, String);
        impl Drop for RunGuard<'_> {
            fn drop(&mut self) {
                if let Some(run) = self.0.js_runs.borrow_mut().remove(&self.1) { run.stopped.cancel(); }
            }
        }
        let _run = RunGuard(self, run_id.clone());
        let result = self
            .call(
                "_wasm_agent/javascript",
                json!({"code":code,"input":input,"runId":run_id}),
            )
            .await;
        result?
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| "Invalid JavaScript response".into())
    }
}
#[async_trait(?Send)]
impl agent::UiTools for Remote {
    async fn background_revisions(&self,specs:&[Value])->Result<Value,String>{
        self.call("_wasm_agent/ui_tools",json!({"action":"preflight","specs":specs})).await
    }
    async fn call_child(&self, id: &str, tool: &agent::UiTool, args: &serde_json::Map<String, Value>) -> Result<Value, String> {
        self.call("_wasm_agent/ui_tools", json!({"action":"call","childSession":id,"name":tool.name,"revision":tool.revision,"arguments":args})).await
    }
    fn abandon_child(&self, id: &str) {
        let remote = self.clone();
        let id = id.to_owned();
        wasm_bindgen_futures::spawn_local(async move {
            let _ = remote.call("_wasm_agent/ui_tools", json!({"action":"release","childSession":id})).await;
        });
    }
    async fn end_child(&self, id: &str) -> Result<(), String> {
        self.call("_wasm_agent/ui_tools", json!({"action":"release","childSession":id})).await.map(|_| ())
    }
    async fn list(&self) -> Result<Vec<agent::UiTool>, String> {
        let value = self
            .call("_wasm_agent/ui_tools", json!({"action":"list"}))
            .await?;
        serde_json::from_value(value).map_err(|error| error.to_string())
    }
    async fn call(
        &self,
        tool: &agent::UiTool,
        args: &serde_json::Map<String, Value>,
    ) -> Result<Value, String> {
        self.call(
            "_wasm_agent/ui_tools",
            json!({"action":"call","name":tool.name,"revision":tool.revision,"arguments":args}),
        )
        .await
    }
}
#[async_trait(?Send)]
impl agent::BrowserOriginGrants for Remote {
    async fn list(&self, purpose: agent::OriginPurpose) -> Result<Vec<String>, String> {
        let value = self
            .call(
                "_wasm_agent/browser_origins",
                json!({"action":"list","purpose":purpose.as_str()}),
            )
            .await?;
        serde_json::from_value(value).map_err(|e| e.to_string())
    }
    async fn add(&self, origin: &str, purpose: agent::OriginPurpose) -> Result<(), String> {
        self.call(
            "_wasm_agent/browser_origins",
            json!({"action":"add","origin":origin,"purpose":purpose.as_str()}),
        )
        .await?;
        Ok(())
    }
    async fn remove(&self, origin: &str, purpose: agent::OriginPurpose) -> Result<(), String> {
        self.call(
            "_wasm_agent/browser_origins",
            json!({"action":"remove","origin":origin,"purpose":purpose.as_str()}),
        )
        .await?;
        Ok(())
    }
}
struct BrowserTurnState {
    trace: broker::RequestTrace,
    id: String,
    session: String,
    extension_used: bool,
    userscript_used: bool,
    selected_transport: Option<String>,
}
struct BrowserTurn(Remote);
impl Drop for BrowserTurn {
    fn drop(&mut self) {
        if let Some(turn) = self.0.browser_turn.borrow_mut().take() {
            for (transport, used) in [
                ("extension", turn.extension_used),
                ("userscript", turn.userscript_used),
            ] {
                if used {
                    self.0.peer.notify(
                        "_wasm_agent/browser/end",
                        json!({"turn":turn.id,"session":turn.session,"transport":transport}),
                    );
                }
            }
        }
    }
}
#[async_trait(?Send)]
impl agent::browser::Browser for Remote {
    async fn selected_transport(&self) -> Result<Option<String>, String> {
        if let Some(selected) = self
            .browser_turn
            .borrow()
            .as_ref()
            .and_then(|s| s.selected_transport.clone())
        {
            return Ok(Some(selected));
        }
        let settings = self.call("_wasm_agent/browser/settings", json!({})).await?;
        let selected = match settings["transport"].as_str() {
            Some("extension") => "extension",
            Some("userscript") => "userscript",
            _ => return Err("Invalid browser controller setting".into()),
        };
        if let Some(state) = self.browser_turn.borrow_mut().as_mut() {
            state.selected_transport = Some(selected.to_owned());
        }
        Ok(Some(selected.to_owned()))
    }
    async fn call(
        &self,
        transport: &str,
        operation: &str,
        request: Value,
    ) -> Result<Value, String> {
        let (turn, session) = {
            let mut state = self.browser_turn.borrow_mut();
            let turn = state.as_mut().ok_or("No active browser turn")?;
            turn.extension_used |= transport == "extension";
            turn.userscript_used |= transport == "userscript";
            (turn.id.clone(), turn.session.clone())
        };
        self.call(
            "_wasm_agent/browser",
            json!({"transport":transport,"op":operation,"request":request,"turn":turn,"session":session}),
        )
        .await
    }
}
#[async_trait(?Send)]
impl agent::mcp::Mcp for Remote {
    async fn settings(&self, params: Value) -> Result<Value, String> {
        let result = self.call("_wasm_agent/mcp/settings", params).await?;
        if let Some(rows) = result.as_array() {
            *self.mcp_names.borrow_mut() = rows
                .iter()
                .filter_map(|row| row["name"].as_str().map(str::to_owned))
                .collect();
        }
        Ok(result)
    }
    fn configured(&self) -> Vec<String> {
        self.mcp_names.borrow().clone()
    }
    async fn request(&self, server: &str, method: &str, params: Value) -> Result<Value, String> {
        self.call(
            "_wasm_agent/mcp",
            json!({"server":server,"method":method,"params":params}),
        )
        .await
    }
}
#[async_trait(?Send)]
impl Cipher for Remote {
    async fn seal(&self, label: &str, bytes: &[u8]) -> Result<String, String> {
        self.call(
            "_wasm_agent/crypto/seal",
            json!({"label":label,"bytes":bytes}),
        )
        .await?
        .as_str()
        .map(str::to_owned)
        .ok_or("invalid ciphertext response".into())
    }
    async fn open(&self, label: &str, sealed: &str) -> Result<Vec<u8>, String> {
        serde_json::from_value(
            self.call(
                "_wasm_agent/crypto/open",
                json!({"label":label,"sealed":sealed}),
            )
            .await?,
        )
        .map_err(|e| e.to_string())
    }
}
#[async_trait(?Send)]
impl BlobStore for Remote {
    async fn list(&self, prefix: &str) -> Result<Vec<String>, String> {
        serde_json::from_value(
            self.call("_wasm_agent/storage/list", json!({"prefix":prefix}))
                .await?,
        )
        .map_err(|e| e.to_string())
    }
    async fn get(&self, key: &str) -> Result<Option<String>, String> {
        serde_json::from_value(
            self.call("_wasm_agent/storage/get", json!({"key":key}))
                .await?,
        )
        .map_err(|e| e.to_string())
    }
    async fn put(&self, key: &str, value: &str) -> Result<(), String> {
        self.call("_wasm_agent/storage/put", json!({"key":key,"value":value}))
            .await?;
        Ok(())
    }
    async fn delete(&self, key: &str) -> Result<(), String> {
        self.call("_wasm_agent/storage/delete", json!({"key":key}))
            .await?;
        Ok(())
    }
}
struct RemoteFs {
    remote: Remote,
    generation: u64,
    session: String,
}
impl RemoteFs {
    fn params(&self, path: &str) -> Value {
        json!({"sessionId":self.session,"path":format!("/workspace/{path}"),"_meta":{"wasm_agent":{"generation":self.generation}}})
    }
}
#[async_trait(?Send)]
impl Fs for RemoteFs {
    async fn read_for_search(&self, path: &str, limit: usize) -> Result<Option<String>, String> {
        let mut params = self.params(path);
        params["maxBytes"] = limit.into();
        let result = self.remote.call("_wasm_agent/fs/read_for_search", params).await?;
        Ok(result["content"].as_str().map(str::to_owned))
    }
    async fn read(&self, p: &str) -> Result<Option<String>, String> {
        match self
            .remote
            .peer
            .request("fs/read_text_file", self.params(p))
            .await
        {
            Ok(v) => Ok(v["content"].as_str().map(str::to_owned)),
            Err(e) if e.code == agent_wire::RESOURCE_NOT_FOUND => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }
    async fn write(&self, p: &str, c: &str) -> Result<(), String> {
        let mut v = self.params(p);
        v["content"] = c.into();
        self.remote.call("fs/write_text_file", v).await?;
        Ok(())
    }
    async fn write_bytes(&self, p: &str, c: &[u8]) -> Result<(), String> {
        let mut v = self.params(p);
        v["bytes"] = json!(c);
        self.remote.call("_wasm_agent/fs/write_bytes", v).await?;
        Ok(())
    }
    async fn list(&self, p: &str) -> Result<Vec<agent::Entry>, String> {
        let v = self
            .remote
            .call("_wasm_agent/fs/list", self.params(p))
            .await?;
        let a = v.as_array().ok_or("invalid directory response")?;
        a.iter()
            .map(|e| {
                Ok(agent::Entry {
                    name: e["name"].as_str().ok_or("invalid entry")?.into(),
                    is_dir: e["is_dir"].as_bool().ok_or("invalid entry")?,
                })
            })
            .collect()
    }
    async fn delete(&self, p: &str) -> Result<(), String> {
        self.remote
            .call("_wasm_agent/fs/delete", self.params(p))
            .await?;
        Ok(())
    }
}
struct Backend {
    remote: Remote,
    config: Rc<RefCell<llm::ProviderConfig>>,
    /// Saved profile chosen for this turn by task/recipe routing.
    /// `None` means the active profile; the broker opens the stream
    /// with that profile's own endpoint and credentials.
    profile: Rc<RefCell<Option<String>>>,
}
struct StreamGuard {
    remote: Remote,
    id: String,
}
impl Drop for StreamGuard {
    fn drop(&mut self) {
        self.remote
            .peer
            .notify("_wasm_agent/model/cancel", json!({"streamId":self.id}));
    }
}
#[async_trait(?Send)]
impl ModelBackend for Backend {
    fn kind(&self) -> llm::ProviderKind {
        self.config.borrow().kind
    }
    fn settings(&self) -> Option<llm::ProviderConfig> {
        Some(self.config.borrow().clone())
    }
    fn model_override(&self) -> Option<String> {
        Some(self.config.borrow().model.clone())
    }
    async fn system_one(&self, body: &Value) -> Result<Option<Value>, String> {
        let response = self.remote.call("_wasm_agent/model/system-one", body.clone()).await?;
        Ok((!response.is_null()).then_some(response))
    }
    async fn open(&self, b: &Value) -> Result<LineStream, String> {
        self.open_for_model(b, None).await
    }
    async fn open_for_model(&self, b: &Value, model: Option<&str>) -> Result<LineStream, String> {
        let profile = self.profile.borrow().clone();
        let v = self
            .remote
            .call(
                "_wasm_agent/model/open",
                json!({"body":b,"model":model,"profileId":profile}),
            )
            .await?;
        let id = v["streamId"]
            .as_str()
            .ok_or("invalid stream id")?
            .to_owned();
        let guard = StreamGuard {
            remote: self.remote.clone(),
            id,
        };
        let state = (
            guard,
            llm::sse::LineSplitter::new(),
            std::collections::VecDeque::<String>::new(),
            false,
        );
        Ok(Box::pin(futures::stream::unfold(
            state,
            |(guard, mut split, mut pending, mut done)| async move {
                loop {
                    if let Some(line) = pending.pop_front() {
                        return Some((Ok(line), (guard, split, pending, done)));
                    }
                    if done {
                        return None;
                    }
                    match guard
                        .remote
                        .call("_wasm_agent/model/read", json!({"streamId":guard.id}))
                        .await
                    {
                        Ok(v) => {
                            if v["done"] == true {
                                done = true;
                                pending.extend(split.finish());
                            } else {
                                let bytes: Vec<u8> =
                                    match serde_json::from_value(v["bytes"].clone()) {
                                        Ok(b) => b,
                                        Err(e) => {
                                            return Some((
                                                Err(err(e).into()),
                                                (guard, split, pending, true),
                                            ));
                                        }
                                    };
                                match split.push(&bytes) {
                                    Ok(lines) => pending.extend(lines),
                                    Err(e) => {
                                        return Some((
                                            Err(err(e).into()),
                                            (guard, split, pending, true),
                                        ));
                                    }
                                }
                            }
                        }
                        Err(e) => return Some((Err(err(e).into()), (guard, split, pending, true))),
                    }
                }
            },
        )))
    }
}
struct Approval {
    peer: Rc<Peer>,
    session: String,
    counter: Cell<u64>,
}
#[async_trait(?Send)]
impl agent::Approver for Approval {
    async fn approve(&self, r: agent::ApprovalRequest) -> agent::Decision {
        let n = self.counter.get() + 1;
        self.counter.set(n);
        let mut params = json!({"sessionId":self.session,"toolCall":{"toolCallId":r.request_id,"title":r.summary,"status":"pending","rawInput":{"tool":r.tool}},"options":[{"optionId":"once","name":"ui.allow_once.14c936b6","kind":"allow_once"},{"optionId":"always","name":"ui.always_allow_in_this_chat.34712163","kind":"allow_always"},{"optionId":"deny","name":"ui.deny.0f7e826a","kind":"reject_once"}]});
        params["presentation"] = r.presentation;
        // Only offer "allow always in this chat" when the policy will
        // actually remember it (`rememberable` is the policy's single
        // source of truth; a hand-maintained tool list here once missed
        // plugin tools and instruction-path writes, so the card
        // promised a memory that was silently discarded). When the
        // grant covers a whole installed plugin, pass its id so the
        // card labels the real scope instead of implying one tool.
        if r.remember_domain {
            // Stranger-domain card: "allow once" means only this time
            // (nothing persistent is written); the always option is
            // the explicit remember choice and is labelled as such.
            params["rememberDomain"] = json!(true);
            params["options"][0]["name"] = json!("ui.allow_once_only");
            params["options"][1]["name"] = json!("ui.allow_and_remember_domain");
        } else if !r.rememberable {
            params["options"].as_array_mut().unwrap().remove(1);
        } else if let Some(plugin) = &r.remember_plugin {
            params["rememberPlugin"] = json!(plugin);
            params["rememberPluginTools"] = json!(r.remember_plugin_tools);
        }
        match self
            .peer
            .request("session/request_permission", params)
            .await
            .ok()
            .and_then(|v| v["outcome"]["optionId"].as_str().map(str::to_owned))
            .as_deref()
        {
            Some("once") => agent::Decision::AllowOnce,
            Some("always") => agent::Decision::AllowAlways,
            _ => agent::Decision::Deny,
        }
    }
}
// This covers preparation and routing before Agent::send creates its own
// active-turn token. It is intentionally sticky for the entire prompt.
struct PromptCancellation<'a> {
    slot: &'a RefCell<Option<agent::CancellationToken>>,
    token: agent::CancellationToken,
}
impl<'a> PromptCancellation<'a> {
    fn new(slot: &'a RefCell<Option<agent::CancellationToken>>) -> Self {
        let token = agent::CancellationToken::new();
        *slot.borrow_mut() = Some(token.clone());
        Self { slot, token }
    }
    fn check(&self) -> Result<(), RpcError> {
        if self.token.is_cancelled() { Err(RpcError::cancelled()) } else { Ok(()) }
    }
    async fn wait<F: std::future::Future>(&self, work: F) -> Result<F::Output, RpcError> {
        self.check()?;
        let stop = std::pin::pin!(self.token.cancelled());
        let work = std::pin::pin!(work);
        match futures::future::select(stop, work).await {
            futures::future::Either::Left(_) => Err(RpcError::cancelled()),
            futures::future::Either::Right((result, _)) => { self.check()?; Ok(result) }
        }
    }
}
impl Drop for PromptCancellation<'_> {
    fn drop(&mut self) { self.slot.borrow_mut().take(); }
}
struct Runtime {
    peer: Rc<Peer>,
    remote: Remote,
    config: Rc<RefCell<llm::ProviderConfig>>,
    profile: Rc<RefCell<Option<String>>>,
    index: RefCell<agent::SessionIndex>,
    index_error: RefCell<Option<String>>,
    warning: RefCell<Option<String>>,
    agent: RefCell<Option<Rc<Agent>>>,
    generation: Cell<u64>,
    initialized: Cell<bool>,
    busy: Cell<bool>,
    prompt_cancel: RefCell<Option<agent::CancellationToken>>,
    closing: Cell<bool>,
    gate: futures::lock::Mutex<()>,
}
impl Runtime {
    fn sessions(&self) -> agent::SessionStore {
        agent::SessionStore::new(Arc::new(self.remote.clone()), Arc::new(self.remote.clone()))
    }
    fn fs(&self) -> Arc<dyn Fs> {
        Arc::new(RemoteFs {
            remote: self.remote.clone(),
            generation: self.generation.get(),
            session: self
                .agent
                .borrow()
                .as_ref()
                .map(|a| a.id().to_owned())
                .unwrap_or_default(),
        })
    }
    fn current(&self) -> Result<Rc<Agent>, RpcError> {
        self.agent
            .borrow()
            .clone()
            .ok_or_else(|| RpcError::invalid("No session; call session/new or session/load"))
    }
    fn snapshot(&self) -> Snapshot {
        let agent = self.agent.borrow().clone();
        let active = agent
            .as_ref()
            .map(|a| a.id().to_owned())
            .unwrap_or_default();
        let mut details: Vec<agent_wire::Detail> = Vec::new();
        let mut turn_details_start = 0;
        let mut transcript_design_plans = Vec::new();
        let mut live_design_plan = None;
        if let Some(agent) = &agent {
            let messages = agent.display_messages();
            let targets = Agent::detail_targets(&messages);
            for (i, message) in messages.iter().enumerate() {
                if !message.as_concat_text().is_empty() {
                    transcript_design_plans.push(Agent::design_plan(message).map(str::to_owned));
                }
                if Agent::starts_display_turn(message) {
                    live_design_plan = Agent::design_plan(message).map(str::to_owned);
                    turn_details_start = details.len();
                }
                details.extend(Agent::routing_steps(message).iter().filter_map(|step| {
                    agent_wire::Detail::route(step).map(|mut detail| {
                        detail.message = targets[i];
                        detail
                    })
                }));
                for (j, block) in message.content.iter().enumerate() {
                    if let Some(t) = block.as_thinking() {
                        details.push(agent_wire::Detail {
                            id: format!("thought-{i}-{j}"),
                            title: "ui.reasoning_summary.c71d5942".into(),
                            body: t.thinking.clone(),
                            status: "completed".into(),
                            kind: "thought".into(),
                            input: None,
                            output: None,
                            message: targets[i],
                        });
                    }
                    if let Some(req) = block.as_tool_request() {
                        if let Ok(call) = &req.tool_call {
                            details.push(agent_wire::Detail {
                                id: req.id.clone(),
                                title: call.name.to_string(),
                                body: format!(
                                    "{}\n{}",
                                    ui_i18n::t("ui.arguments.247f0687"),
                                    serde_json::to_string_pretty(&call.arguments)
                                        .unwrap_or_default()
                                ),
                                status: "in_progress".into(),
                                kind: "tool".into(),
                                message: targets[i],
                                input: Some(
                                    serde_json::to_string_pretty(&call.arguments)
                                        .unwrap_or_default(),
                                ),
                                output: None,
                            });
                        }
                    }
                    if let Some(res) = block.as_tool_response() {
                        if let Some(detail) = details.iter_mut().find(|d| d.id == res.id) {
                            detail.output = block.as_tool_response_text();
                            detail.status = if res
                                .tool_result
                                .as_ref()
                                .map_or(true, |r| r.is_error == Some(true))
                            {
                                "failed"
                            } else {
                                "completed"
                            }
                            .into();
                            detail.body.push_str(&format!(
                                "\n\n{}\n{}",
                                ui_i18n::t("ui.result.e3bf3a62"),
                                block.as_tool_response_text().unwrap_or_default()
                            ));
                        }
                    }
                }
            }
        }
        Snapshot {
            commands: Vec::new(),
            remote_can_delete: false,
            remote_connected: false,
            sessions_has_more: false,
            sessions_loading: false,
            history_has_more: false,
            history_limit: 0,
            backend: "local".into(),
            cwd: "/workspace".into(),
            running: self.busy.get(),
            modes: vec![],
            models: Value::Null,
            details,
            turn_details_start,
            transcript_design_plans,
            live_design_plan,
            task_plan: json!(agent.as_ref().and_then(|agent| agent.task_plan())),
            context_usage: agent.as_ref().map(|agent| {
                let (estimate, threshold, limit, percent) = agent.context_budget();
                let last = agent.last_token_usage();
                agent_wire::ContextUsage {
                    estimate, threshold, limit, percent,
                    estimated_input_tokens: agent.estimated_input_tokens(estimate),
                    last_model: last.as_ref().map(|usage| usage.model.clone()),
                    last_input: last.as_ref().and_then(|usage| usage.usage.input_tokens).map(i64::from),
                    last_output: last.as_ref().and_then(|usage| usage.usage.output_tokens).map(i64::from),
                }
            }),
            sessions: self
                .index
                .borrow()
                .sessions
                .iter()
                .map(|m| SessionRow {
                    backend: "local".into(),
                    cwd: "/workspace".into(),
                    id: m.id.clone(),
                    title: m.display_title().into(),
                    active: m.id == active,
                    untitled: m.title.is_empty(),
                })
                .collect(),
            active,
            transcript: agent.as_ref().map(|a| a.transcript()).unwrap_or_default(),
            transcript_systems: agent.as_ref().map(|a| a.transcript_systems()).unwrap_or_default(),
            mode: agent
                .as_ref()
                .map(|a| session_mode(a).into())
                .unwrap_or("smart".into()),
            read_only: agent.as_ref().is_some_and(|a| a.read_only()),
            local_read_only: agent.as_ref().is_some_and(|a| a.read_only()),
            warning: self
                .warning
                .borrow()
                .clone()
                .or_else(|| self.index_error.borrow().clone()),
        }
    }
    fn state(&self) {
        let snapshot = self.snapshot();
        self.peer.notify("_wasm_agent/state", json!(snapshot));
        if !snapshot.active.is_empty() {
            self.peer.notify("session/update",json!({"sessionId":snapshot.active,"update":{"sessionUpdate":"current_mode_update","currentModeId":snapshot.mode}}));
        }
    }
    fn verify_session(&self, p: &Value) -> Result<Rc<Agent>, RpcError> {
        let a = self.current()?;
        if p["sessionId"].as_str() != Some(a.id()) {
            return Err(RpcError::invalid("sessionId is not the loaded session"));
        }
        Ok(a)
    }
    async fn load_index(&self) {
        match self.sessions().load().await {
            Ok(i) => *self.index.borrow_mut() = i,
            Err(e) => *self.index_error.borrow_mut() = Some(e),
        }
    }
    fn index_ok(&self) -> Result<(), RpcError> {
        if let Some(e) = self.index_error.borrow().clone() {
            Err(err(e))
        } else {
            Ok(())
        }
    }
    async fn open(&self, id: &str) -> Result<(), RpcError> {
        let model = self.config.borrow().model.clone();
        let backend = Arc::new(Backend {
            remote: self.remote.clone(),
            config: self.config.clone(),
            profile: self.profile.clone(),
        });
        let (a, warn) = Agent::open(
            backend,
            Arc::new(self.remote.clone()),
            Arc::new(self.remote.clone()),
            Arc::new(RemoteFs {
                remote: self.remote.clone(),
                generation: self.generation.get(),
                session: id.into(),
            }),
            &model,
            id,
        )
        .await;
        a.set_browser(Arc::new(self.remote.clone()));
        a.set_browser_origin_grants(Arc::new(self.remote.clone()));
        a.set_mcp(Arc::new(self.remote.clone()));
        a.set_ui_tools(Arc::new(self.remote.clone()));
        a.set_remote_delegate(Arc::new(self.remote.clone()));
        a.set_approver(Arc::new(Approval {
            peer: self.peer.clone(),
            session: id.into(),
            counter: Cell::new(0),
        }));
        *self.agent.borrow_mut() = Some(Rc::new(a));
        *self.warning.borrow_mut() = warn;
        Ok(())
    }
    async fn start(&self) -> Result<Value, RpcError> {
        let host = self
            .remote
            .call("_wasm_agent/config", json!({}))
            .await
            .map_err(err)?;
        *self.config.borrow_mut() = serde_json::from_value(host["config"].clone()).map_err(err)?;
        set_locale(host["locale"].as_str());
        self.generation
            .set(host["generation"].as_u64().unwrap_or(0));
        self.load_index().await;
        let mut idx = self.index.borrow().clone();
        let id = if self.index_error.borrow().is_some() {
            agent::LEGACY_SESSION_ID.into()
        } else if let Some(id) = idx
            .active
            .clone()
            .filter(|id| idx.get(id).is_some())
            .or_else(|| idx.sessions.first().map(|s| s.id.clone()))
        {
            id
        } else {
            let id = self.sessions().create(&mut idx).await.map_err(err)?;
            *self.index.borrow_mut() = idx;
            id
        };
        self.open(&id).await?;
        self.state();
        Ok(json!(self.snapshot()))
    }
    fn notification(&self, v: Value) {
        match v["method"].as_str() {
            Some("session/cancel") => {
                if let Ok(a) = self.verify_session(&v["params"]) {
                    if let Some(token) = self.prompt_cancel.borrow().as_ref() { token.cancel(); }
                    a.cancel();
                }
            }
            Some("_wasm_agent/mcp_names") => {
                *self.remote.mcp_names.borrow_mut() =
                    serde_json::from_value(v["params"]["names"].clone()).unwrap_or_default();
                if let Ok(agent) = self.current() { agent.invalidate_mcp_catalogue(); }
            }
            Some("_wasm_agent/provider_config") => {
                if let Ok(c) = serde_json::from_value(v["params"]["config"].clone()) {
                    *self.config.borrow_mut() = c;
                    *self.profile.borrow_mut() = None;
                }
            }
            Some("_wasm_agent/locale") => set_locale(v["params"]["locale"].as_str()),
            Some("_wasm_agent/workspace_changed") => {
                if let Some(g) = v["params"]["generation"].as_u64() {
                    self.generation.set(g);
                    if let Ok(a) = self.current() {
                        a.set_workspace(self.fs());
                    }
                }
            }
            _ => {}
        }
    }
    async fn handle(self: Rc<Self>, method: String, p: Value) -> Result<Value, RpcError> {
        if method == "_wasm_agent/shutdown" {
            self.closing.set(true);
            if let Some(token) = self.prompt_cancel.borrow().as_ref() { token.cancel(); }
            if let Ok(agent) = self.current() {
                agent.cancel();
            }
            let _gate = self.gate.lock().await;
            return Ok(json!({}));
        }
        if self.closing.get() {
            return Err(err("agent is shutting down"));
        }
        let settings_read = self.initialized.get()
            && match method.as_str() {
                "_wasm_agent/settings/workspace" => {
                    matches!(p["action"].as_str(), Some("list" | "read"))
                }
                "_wasm_agent/settings/memory" => matches!(
                    p["action"].as_str(),
                    Some("retrieve" | "candidates" | "undo-list" | "overview")
                ),
                _ => false,
            };
        // A JS sandbox tool callback arrives while the prompt that
        // started the run still holds the gate; it must not queue
        // behind itself.
        let js_tool = method == "_wasm_agent/js_tool";
        let _gate = if settings_read || js_tool {
            None
        } else {
            Some(
                self.gate
                    .try_lock()
                    .ok_or_else(|| err("another session operation is in progress"))?,
            )
        };
        if method == "initialize" {
            if p["clientCapabilities"]["_meta"]["wasm-agent/browser-host"] != 1 {
                return Err(RpcError::invalid(
                    "browser-host capability version 1 is required",
                ));
            }
            let req: acp::InitializeRequest =
                serde_json::from_value(p).map_err(|e| RpcError::invalid(e.to_string()))?;
            let _ = req;
            let host = self
                .remote
                .call("_wasm_agent/config", json!({}))
                .await
                .map_err(err)?;
            *self.config.borrow_mut() =
                serde_json::from_value(host["config"].clone()).map_err(err)?;
            *self.remote.mcp_names.borrow_mut() =
                serde_json::from_value(host["mcpNames"].clone()).unwrap_or_default();
            self.generation
                .set(host["generation"].as_u64().unwrap_or(0));
            self.load_index().await;
            self.initialized.set(true);
            return Ok(agent_wire::initialize_response());
        }
        if !self.initialized.get() {
            return Err(RpcError::invalid("initialize required"));
        }
        if method == "session/prompt" {
            return self.prompt(p).await;
        }
        if js_tool {
            let run_id = text(&p, "runId")?;
            let name = text(&p, "name")?;
            let caller = self
                .remote
                .js_runs
                .borrow()
                .get(&run_id)
                .cloned()
                .ok_or_else(|| err("JavaScript run is no longer active"))?;
            let stop = std::pin::pin!(caller.stopped.cancelled());
            let work = std::pin::pin!(caller.caller.call_tool(&name, p["arguments"].clone()));
            let value = match futures::future::select(stop, work).await {
                futures::future::Either::Left(_) => return Err(RpcError::cancelled()),
                futures::future::Either::Right((result, _)) => result.map_err(err)?,
            };
            return Ok(json!({"result": value}));
        }
        if self.busy.get() && !settings_read {
            return Err(err("session is busy"));
        }
        let result: Result<Value, RpcError> = match method.as_str() {
            "_wasm_agent/start" => self.start().await,
            "_wasm_agent/session/acp-handoff" => {
                let agent = self.verify_session(&p)?;
                let task = text(&p, "task")?;
                agent.acp_handoff(&task).await.map_err(err)
            }
            "_wasm_agent/session/acp-result" => {
                let agent = self.verify_session(&p)?;
                agent.record_acp_handoff(&text(&p, "prompt")?, &text(&p, "reply")?).await.map_err(err)?;
                Ok(json!({}))
            }
            "_wasm_agent/session/background-reply" => {
                let agent = self.verify_session(&p)?;
                let applied = agent
                    .integrate_background_reply(&text(&p, "job")?, &text(&p, "text")?)
                    .await
                    .map_err(err)?;
                if applied {
                    self.state();
                }
                Ok(json!({"applied":applied}))
            }
            "_wasm_agent/session/save_background_run" => {
                let id = text(&p, "sessionId")?;
                if !id.starts_with("background-")
                    || id.len() > 60
                    || !id
                        .bytes()
                        .all(|b| b.is_ascii_hexdigit() || b == b'-' || b.is_ascii_lowercase())
                {
                    return Err(RpcError::invalid("Invalid background session ID"));
                }
                self.load_index().await;
                self.index_ok()?;
                let mut index = self.index.borrow().clone();
                self.sessions()
                    .save_background_run(
                        &mut index,
                        &id,
                        &text(&p, "title")?,
                        &text(&p, "task")?,
                        &text(&p, "result")?,
                        serde_json::from_value(p["messages"].clone()).unwrap_or_default(),
                    )
                    .await
                    .map_err(err)?;
                *self.index.borrow_mut() = index;
                self.state();
                Ok(json!({"sessionId":id}))
            }
            "session/new" => {
                if p["cwd"] != "/workspace"
                    || p["mcpServers"].as_array().is_some_and(|a| !a.is_empty())
                {
                    return Err(RpcError::invalid(
                        "only /workspace without MCP servers is supported",
                    ));
                }
                self.index_ok()?;
                self.load_index().await;
                let mut idx = self.index.borrow().clone();
                let id = self.sessions().create(&mut idx).await.map_err(err)?;
                *self.index.borrow_mut() = idx;
                self.open(&id).await?;
                Ok(json!({"sessionId":id,"modes":mode_state(session_mode(self.current()?.as_ref()))}))
            }
            "session/load" => {
                if p["cwd"] != "/workspace"
                    || p["mcpServers"].as_array().is_some_and(|a| !a.is_empty())
                {
                    return Err(RpcError::invalid("unsupported cwd or MCP server transport"));
                }
                self.index_ok()?;
                let id = text(&p, "sessionId")?;
                if self.index.borrow().get(&id).is_none() {
                    return Err(RpcError::invalid("unknown session"));
                }
                let mut idx = self.index.borrow().clone();
                self.sessions()
                    .set_active(&mut idx, &id)
                    .await
                    .map_err(err)?;
                *self.index.borrow_mut() = idx;
                self.open(&id).await?;
                for (user, text) in self.current()?.transcript() {
                    self.peer.notify("session/update",json!({"sessionId":id,"update":{"sessionUpdate":if user{"user_message_chunk"}else{"agent_message_chunk"},"content":{"type":"text","text":text}}}));
                }
                Ok(json!({"modes":mode_state(session_mode(self.current()?.as_ref()))}))
            }
            "session/set_mode" => {
                let a = self.verify_session(&p)?;
                let m = text(&p, "modeId")?;
                agent_wire::mode(&m)?;
                a.save_policy(goose_mode(&m),m=="review").await.map_err(err)?;
                Ok(json!({}))
            }
            "_wasm_agent/settings/reviews" => Ok(json!(self.current()?.review_history().await.map_err(err)?)),
            "_wasm_agent/settings/optimize" => {
                let action = p["action"].as_str().unwrap_or("list");
                match action {
                    "review" => {
                        let report = self.optimize_review().await.map_err(err)?;
                        Ok(json!({"report": agent::optimize::report_text(&report),
                            "drafts": report.drafts}))
                    }
                    "enable" => {
                        let slug = text(&p, "slug")?;
                        for field in ["routingPhrase", "expectedSha256"] {
                            if !p[field].is_null() && !p[field].is_string() {
                                return Err(RpcError::invalid("Invalid optimization approval metadata"));
                            }
                        }
                        let path = agent::optimize::enable_with_routing_phrase(
                            self.fs().as_ref(), &slug, p["routingPhrase"].as_str(),
                            p["expectedSha256"].as_str(),
                        ).await.map_err(err)?;
                        Ok(json!({"enabled": path}))
                    }
                    "reject" => {
                        let slug = text(&p, "slug")?;
                        agent::optimize::reject(self.fs().as_ref(), &slug)
                            .await
                            .map_err(err)?;
                        Ok(json!({"rejected": slug}))
                    }
                    "disable" => {
                        let slug = text(&p, "slug")?;
                        let disabled = agent::optimize::disable(self.fs().as_ref(), &slug)
                            .await
                            .map_err(err)?;
                        Ok(json!({"disabled": disabled}))
                    }
                    _ => {
                        let fs = self.fs();
                        let drafts = agent::optimize::list_drafts(fs.as_ref())
                            .await
                            .map_err(err)?;
                        let pins = agent::optimize::enabled_pins(fs.as_ref())
                            .await
                            .map_err(err)?;
                        Ok(agent::optimize::drafts_json(&drafts, &pins))
                    }
                }
            }
            "_wasm_agent/settings/commands" => {
                let mut commands = agent::command::BUILTINS
                    .iter()
                    .map(|(name, suffix)| {
                        json!({"name":name,"suffix":suffix,"description":agent::command::description_key(name)})
                    })
                    .collect::<Vec<_>>();
                for shortcut in agent::command::workspace_shortcuts(self.fs().as_ref())
                    .await
                    .map_err(err)?
                {
                    commands.push(json!({"name":format!("/{}", shortcut.command),"suffix":" ","description":ui_i18n::f("ui.command.shortcut", &[("path", shortcut.recipe_path.clone())])}));
                }
                Ok(json!(commands))
            }
            "_wasm_agent/settings/workspace" => {
                let fs = self.current()?.workspace_fs();
                agent::workspace_config::manage(fs.as_ref(), &p)
                    .await
                    .map_err(err)
            }
            "_wasm_agent/settings/memory" => {
                let agent = self.current()?;
                let services = agent.services();
                let action = text(&p, "action")?;
                let key = p["key"].as_str().unwrap_or_default();
                if action=="allow-auto" && (p["scope"]!=p["preferenceScope"] || !p["scope"].is_string()){
                    return Err(err("Provider or workspace changed. Reload settings."));
                }
                if matches!(action.as_str(), "knowledge-verify" | "knowledge-unverify") {
                    let revision = p["revision"].as_u64().ok_or_else(|| err("Knowledge review requires a revision"))?;
                    services.attest_knowledge(key, revision, action == "knowledge-verify").await.map_err(err)?;
                    return Ok(json!({}));
                }
                let result = if matches!(action.as_str(),"allow-auto"|"deny-auto"){
                    services.memory(&action,key,Some(&json!({"revision":p["revision"],"scope":p["preferenceScope"]}).to_string())).await
                }else if action == "recall" {
                    services.recall(key).await
                } else {
                    services.memory(&action, key, p["content"].as_str()).await
                }
                .map_err(err)?;
                if matches!(
                    action.as_str(),
                    "recall" | "retrieve" | "candidates" | "undo-list" | "overview"
                ) {
                    let mut data:Value=serde_json::from_str(&result).map_err(err)?;
                    if action=="overview"{data["scope"]=p["preferenceScope"].clone();}
                    Ok(data)
                } else {
                    Ok(json!({}))
                }
            }
            "_wasm_agent/read_only" => {
                self.current()?
                    .save_read_only(
                        p["readOnly"]
                            .as_bool()
                            .ok_or_else(|| RpcError::invalid("readOnly required"))?,
                    )
                    .await
                    .map_err(err)?;
                Ok(json!({}))
            }
            "_wasm_agent/session/rename" => {
                self.index_ok()?;
                let mut idx = self.index.borrow().clone();
                self.sessions()
                    .rename(&mut idx, &text(&p, "sessionId")?, &text(&p, "title")?)
                    .await
                    .map_err(err)?;
                *self.index.borrow_mut() = idx;
                Ok(json!({}))
            }
            "_wasm_agent/session/delete" => {
                self.index_ok()?;
                let id = text(&p, "sessionId")?;
                let mut idx = self.index.borrow().clone();
                self.sessions().delete(&mut idx, &id).await.map_err(err)?;
                let next = idx
                    .active
                    .clone()
                    .or_else(|| idx.sessions.first().map(|s| s.id.clone()));
                let next = match next {
                    Some(id) => id,
                    None => self.sessions().create(&mut idx).await.map_err(err)?,
                };
                *self.index.borrow_mut() = idx;
                if self.current()?.id() == id {
                    self.open(&next).await?;
                }
                Ok(json!({}))
            }
            _ => Err(RpcError::method()),
        };
        if !settings_read {
            self.state();
        }
        result
    }
    /// Episodes from the current session plus recent past sessions
    /// (read-only opens; nothing is written to those sessions).
    async fn collect_episodes(&self) -> Vec<agent::optimize::Episode> {
        let mut episodes = Vec::new();
        let current = self.agent.borrow().clone();
        if let Some(agent) = &current {
            episodes.extend(agent.episodes());
        }
        let current_id = current.as_ref().map(|a| a.id().to_owned());
        let ids: Vec<String> = self
            .index
            .borrow()
            .sessions
            .iter()
            .take(50)
            .map(|meta| meta.id.clone())
            .filter(|id| Some(id) != current_id.as_ref())
            .collect();
        for id in ids {
            let backend = Arc::new(Backend {
                remote: self.remote.clone(),
                config: self.config.clone(),
                profile: self.profile.clone(),
            });
            let (agent, _warn) = Agent::open(
                backend,
                Arc::new(self.remote.clone()),
                Arc::new(self.remote.clone()),
                Arc::new(RemoteFs {
                    remote: self.remote.clone(),
                    generation: self.generation.get(),
                    session: id.clone(),
                }),
                &self.config.borrow().model.clone(),
                &id,
            )
            .await;
            episodes.extend(agent.episodes());
        }
        episodes
    }
    async fn optimize_review(&self) -> Result<agent::optimize::ReviewReport, String> {
        let episodes = self.collect_episodes().await;
        let report = agent::optimize::review(self.fs().as_ref(), episodes).await?;
        // Same retrospective, second product: a knowledge draft per
        // qualifying cluster, queued for human approval beside memory
        // candidates. Unapproved drafts are never searched as facts.
        if let Some(agent) = self.agent.borrow().clone() {
            let candidates = report
                .drafts
                .iter()
                .map(|evidence| {
                    let (key, content) = agent::optimize::knowledge_draft(evidence);
                    agent::services::MemoryCandidate {
                        key,
                        content,
                        kind: "knowledge".into(),
                        session: evidence.sessions.first().cloned().unwrap_or_default(),
                        turn: evidence.slug.clone(),
                    }
                })
                .collect();
            let _ = agent.services().queue(candidates).await;
        }
        Ok(report)
    }
    async fn optimize_command(&self, rest: &str) -> Result<String, String> {
        let fs = self.fs();
        let mut words = rest.split_whitespace();
        match words.next() {
            None | Some("review") => {
                let report = self.optimize_review().await?;
                Ok(agent::optimize::report_text(&report))
            }
            Some("list") => {
                let drafts = agent::optimize::list_drafts(fs.as_ref()).await?;
                let pins = agent::optimize::enabled_pins(fs.as_ref()).await?;
                if drafts.is_empty() && pins.is_empty() {
                    return Ok(ui_i18n::t("ui.optimize.list_empty").into());
                }
                let mut lines = Vec::new();
                for draft in &drafts {
                    lines.push(ui_i18n::f("ui.optimize.list_draft", &[
                        ("slug", draft.slug.clone()),
                        ("successes", draft.successes.to_string()),
                        ("episodes", draft.episodes.to_string()),
                        ("tools", draft.bound_tools.join(", ")),
                        ("intents", draft.intents.join("; ")),
                    ]));
                }
                for slug in pins.keys() {
                    lines.push(ui_i18n::f("ui.optimize.list_enabled", &[("slug", slug.clone())]));
                }
                Ok(lines.join("\n"))
            }
            Some("enable") => {
                let slug = words
                    .next()
                    .ok_or_else(|| ui_i18n::t("ui.optimize.usage_enable").to_owned())?;
                let path = agent::optimize::enable(fs.as_ref(), slug).await?;
                Ok(ui_i18n::f("ui.optimize.enabled", &[("path", path)]))
            }
            Some("disable") => {
                let slug = words
                    .next()
                    .ok_or_else(|| ui_i18n::t("ui.optimize.usage_disable").to_owned())?;
                if agent::optimize::disable(fs.as_ref(), slug).await? {
                    Ok(ui_i18n::f("ui.optimize.disabled", &[("slug", slug.into())]))
                } else {
                    Err(ui_i18n::f("ui.optimize.not_enabled", &[("slug", slug.into())]))
                }
            }
            Some(other) => Err(ui_i18n::f("ui.optimize.usage", &[("other", other.into())])),
        }
    }
    /// Post-turn hook: record a cheap observation mark for the turn that
    /// just finished; when the same tool sequence crosses the threshold,
    /// run one deterministic review (no model call) so a pending draft
    /// appears for human approval. Failures are swallowed: optimisation
    /// must never break or delay the conversation beyond file I/O.
    async fn observe_turn(&self, agent: &Rc<Agent>) {
        let Some(episode) = agent.episodes().into_iter().last() else {
            return;
        };
        if episode.steps.is_empty() {
            return;
        }
        let mark = agent::optimize::Observation {
            session: agent.id().to_owned(),
            tools: episode.steps.iter().map(|s| s.tool.clone()).collect(),
            success: episode.success,
            corrected: episode.corrected,
            at_ms: js_sys::Date::now() as u64,
        };
        if let Ok(repeats) =
            agent::optimize::record_observation(self.fs().as_ref(), mark).await
            && repeats >= agent::optimize::MIN_EPISODES
        {
            let _ = self.optimize_review().await;
        }
    }
    async fn prompt(&self, p: Value) -> Result<Value, RpcError> {
        let req: acp::PromptRequest =
            serde_json::from_value(p.clone()).map_err(|e| RpcError::invalid(e.to_string()))?;
        let _ = req;
        let agent = self.verify_session(&p)?;
        if self.busy.replace(true) {
            return Err(err("session is busy"));
        }
        let _busy = Busy(&self.busy);
        let cancellation = PromptCancellation::new(&self.prompt_cancel);
        if p["javascriptEnabled"] == true {
            agent.set_javascript(Arc::new(self.remote.clone()));
        } else {
            agent.clear_javascript();
        }
        let blocks = p["prompt"]
            .as_array()
            .ok_or_else(|| RpcError::invalid("prompt required"))?;
        let mut texts = Vec::new();
        for b in blocks {
            match b["type"].as_str() {
                Some("text") => texts.push(text(b, "text")?),
                Some("resource_link") => texts.push(format!("Resource: {}", text(b, "uri")?)),
                _ => {
                    return Err(RpcError::invalid(
                        "unsupported prompt content; image/audio not advertised",
                    ));
                }
            }
        }
        let input = texts.join("\n");
        let global: web_sys::DedicatedWorkerGlobalScope = js_sys::global().unchecked_into();
        let mut random = [0u8; 16];
        global
            .crypto()
            .and_then(|crypto| crypto.get_random_values_with_u8_array(&mut random))
            .map_err(|_| err("browser turn random generator unavailable"))?;
        let browser_turn = BrowserTurn(self.remote.clone());
        *self.remote.browser_turn.borrow_mut() = Some(BrowserTurnState {
            trace: serde_json::from_value(p["hostTrace"].clone()).unwrap_or_default(),
            id: random.iter().map(|value| format!("{value:02x}")).collect(),
            session: agent.id().to_owned(),
            extension_used: false,
            userscript_used: false,
            selected_transport: None,
        });
        let result = self
            .run_input(&agent, &input, p["_meta"]["wasm_agent"]["handoff"].as_str(),p["preferenceScope"].as_str(), p["_meta"]["wasm_agent"]["attachments"].as_bool().unwrap_or(false),
                serde_json::from_value(p["_meta"]["wasm_agent"]["design"].clone()).ok(), &cancellation)
            .await;
        let mut result = cancellation.check().and(result);
        if result.is_ok() && !input.trim_start().starts_with('/') {
            // Cheap auto-optimise mark; never blocks or fails the reply.
            if let Err(stop) = cancellation.wait(self.observe_turn(&agent)).await { result = Err(stop); }
        }
        drop(browser_turn);
        self.load_index().await;
        let mut idx = self.index.borrow().clone();
        if result.is_ok() && self.index_error.borrow().is_none() {
            let _ = self
                .sessions()
                .touch(&mut idx, agent.id(), Some(&input))
                .await;
            *self.index.borrow_mut() = idx;
        }
        self.state();
        match result {
            Ok(reply) => {
                Ok(json!({"stopReason":"end_turn","_meta":{"wasm_agent":{"reply":reply}}}))
            }
            Err(e) if e.code == -32800 => Ok(json!({"stopReason":"cancelled"})),
            Err(e) => Err(e),
        }
    }
    async fn run_input(
        &self,
        agent: &Rc<Agent>,
        input: &str,
        handoff: Option<&str>,
        scope:Option<&str>,
        attachments: bool,
        design: Option<agent_wire::DesignRequest>,
        cancellation: &PromptCancellation<'_>,
    ) -> Result<String, RpcError> {
        cancellation.check()?;
        let mut design_plan = None;
        use agent::command::{Command, parse};
        let prepared;
        let mut recipe_settings = agent::recipes::RecipeSettings::default();
        let command = parse(input);
        let (text, plan) = match command {
            Err(parse_error) => {
                let (name, value) = input
                    .trim()
                    .split_once(char::is_whitespace)
                    .unwrap_or((input.trim(), ""));
                let name = name.trim_start_matches('/');
                let shortcut = cancellation.wait(agent::command::workspace_shortcuts(self.fs().as_ref())).await?.map_err(err)?
                    .into_iter()
                    .find(|entry| entry.command.eq_ignore_ascii_case(name))
                    .ok_or_else(|| err(parse_error))?;
                let full = cancellation.wait(agent::recipes::prepare_full_shortcut(
                    self.fs().as_ref(),
                    &shortcut.recipe_path,
                    value.trim(),
                )).await?.map_err(err)?;
                recipe_settings = full.settings.clone();
                if let Some(script) = &full.script {
                    return cancellation.wait(run_recipe_script(agent, self.fs().as_ref(), input, &shortcut.recipe_path, script)).await;
                }
                prepared = full.text;
                (prepared.as_str(), false)
            }
            Ok(command) => match command {
                Command::Message(t) => (if input.starts_with("@\"") { input } else { t }, false),
                Command::Plan(t) => (t, true),
                Command::Help => return Ok(agent::command::help_text()),
                Command::Clear => {
                    agent.clear().await.map_err(err)?;
                    *self.warning.borrow_mut() = None;
                    return Ok(ui_i18n::t("ui.command.cleared").into());
                }
                Command::Context(percent) => {
                    if let Some(percent) = percent {
                        agent.set_context_percent(percent).await.map_err(err)?;
                    }
                    let (estimate, threshold, limit, percent) = agent.context_budget();
                    let mut reply = ui_i18n::f("ui.command.context_budget", &[
                        ("estimate", estimate.to_string()),
                        ("threshold", threshold.to_string()),
                        ("percent", percent.to_string()),
                        ("limit", limit.to_string()),
                    ]);
                    if let Some(tokens) = agent.estimated_input_tokens(estimate) {
                        reply.push_str(&format!("
{}", ui_i18n::f("ui.command.context_calibrated", &[("tokens", tokens.to_string())])));
                    }
                    if let Some(last) = agent.last_token_usage() {
                        let input = last.usage.input_tokens.map_or("—".into(), |n| n.to_string());
                        let output = last.usage.output_tokens.map_or("—".into(), |n| n.to_string());
                        reply.push_str(&format!("\n上一筆模型呼叫回報（{}）：輸入 {input}，輸出 {output} tokens。", last.model));
                    }
                    return Ok(reply);
                }
                Command::ContextSummary => {
                    return Ok(agent.context_summary()
                        .unwrap_or_else(|| ui_i18n::t("ui.command.no_context_summary").into()));
                }
                Command::Checkpoint => return serde_json::to_string_pretty(&agent.checkpoint()).map_err(err),
                Command::PinRequest { index, pinned } => {
                    let number = agent.pin_request(index, pinned).await.map_err(err)?;
                    return Ok(ui_i18n::f(
                        if pinned { "ui.command.pinned" } else { "ui.command.unpinned" },
                        &[("number", number.to_string())],
                    ));
                }
                Command::Compact => {
                    return agent
                        .compact()
                        .await
                        .map(|yes| {
                            if yes {
                                ui_i18n::t("ui.command.compacted").into()
                            } else {
                                ui_i18n::t("ui.command.no_compact").into()
                            }
                        })
                        .map_err(|e| {
                            if e.downcast_ref::<agent::TurnCancelled>().is_some() {
                                RpcError {
                                    code: -32800,
                                    message: "cancelled".into(),
                                }
                            } else {
                                err(e)
                            }
                        });
                }
                Command::ReviewMode => {
                    agent.save_policy(GooseMode::SmartApprove,true).await.map_err(err)?;
                    return Ok(ui_i18n::f("ui.command.mode_is", &[("mode", "review".into())]))
                }
                Command::Mode(m) => {
                    if let Some(m) = m {
                        agent.save_mode(m).await.map_err(err)?;
                    }
                    return Ok(ui_i18n::f("ui.command.mode_is", &[("mode", session_mode(agent).into())]));
                }
                Command::Worker { name, effort } => {
                    if let Some(name) = name {
                        agent
                            .save_worker_selection(agent::WorkerSelection {
                                model: if name == "inherit" {
                                    None
                                } else {
                                    Some(name.into())
                                },
                                reasoning_effort: effort.map(str::to_owned),
                            })
                            .await
                            .map_err(err)?;
                    }
                    let s = agent.worker_selection();
                    return Ok(ui_i18n::f("ui.command.worker_is", &[
                        ("model", s.model.clone().unwrap_or_else(|| ui_i18n::t("ui.command.inherit").into())),
                        ("effort", s.reasoning_effort.clone().unwrap_or_else(|| ui_i18n::t("ui.command.inherit").into())),
                    ]));
                }
                Command::Model { name, effort } => {
                    if let Some(name) = name {
                        let v = self
                            .remote
                            .call(
                                "_wasm_agent/model/select",
                                json!({"model":name,"effort":effort}),
                            )
                            .await
                            .map_err(err)?;
                        *self.config.borrow_mut() = serde_json::from_value(v).map_err(err)?;
                    }
                    let cfg = self.config.borrow();
                    return Ok(ui_i18n::f("ui.command.model_is", &[
                        ("model", cfg.model.clone()),
                        ("effort", cfg.reasoning_effort.clone().unwrap_or_else(|| ui_i18n::t("ui.command.inherit").into())),
                    ]));
                }
                Command::Skills("") => {
                    return cancellation.wait(agent::skills::catalog(self.fs().as_ref())).await?.map_err(err);
                }
                Command::Skills(names) => {
                    let fs = self.fs();
                    let mut contexts = Vec::new();
                    for name in names.split_whitespace() {
                        contexts.push(
                            cancellation.wait(agent::skills::load(fs.as_ref(), name, None)).await?.map_err(err)?,
                        );
                    }
                    prepared = contexts.join("\n\n");
                    (prepared.as_str(), false)
                }
                Command::Prompts(server) => {
                    use agent::mcp::Mcp;
                    if server.is_empty() {
                        return Ok(format!(
                            "MCP: {}. /prompts --extension <server>",
                            self.remote.configured().join(", ")
                        ));
                    }
                    let server = server.strip_prefix("--extension ").unwrap_or(server).trim();
                    let result = cancellation.wait(self.remote.request(server, "prompts/list", json!({}))).await?.map_err(err)?;
                    return Ok(result.to_string());
                }
                Command::Prompt(rest) => {
                    use agent::mcp::Mcp;
                    let (target, args) = rest.split_once(char::is_whitespace).unwrap_or((rest, ""));
                    let (server, name) = target
                        .split_once('/')
                        .ok_or_else(|| err("用法：/prompt server/name [--info | key=value ...]"))?;
                    if args.trim() == "--info" {
                        let mut cursor = None;
                        for _ in 0..10 {
                            let result = cancellation.wait(self.remote.request(
                                    server,
                                    "prompts/list",
                                    cursor.map_or_else(
                                        || json!({}),
                                        |cursor| json!({"cursor":cursor}),
                                    ),
                                )).await?.map_err(err)?;
                            if let Some(prompt) = result["prompts"].as_array().and_then(|values| {
                                values.iter().find(|prompt| prompt["name"] == name)
                            }) {
                                return Ok(prompt.to_string());
                            }
                            cursor = result["nextCursor"].as_str().map(str::to_owned);
                            if cursor.is_none() {
                                break;
                            }
                        }
                        return Err(err("MCP prompt not found"));
                    }
                    let args = args.trim();
                    let values: std::collections::BTreeMap<String, String> =
                        if args.starts_with('{') {
                            serde_json::from_str(args).map_err(err)?
                        } else {
                            args.split_whitespace()
                                .map(|word| {
                                    word.split_once('=')
                                        .map(|(k, v)| (k.to_owned(), v.to_owned()))
                                        .ok_or_else(|| {
                                            err("Use key=value or a JSON object with string values")
                                        })
                                })
                                .collect::<Result<_, _>>()?
                        };
                    let result = cancellation.wait(self.remote.request(
                            server,
                            "prompts/get",
                            json!({"name":name,"arguments":values}),
                        )).await?.map_err(err)?;
                    let messages = result["messages"]
                        .as_array()
                        .ok_or_else(|| err("Invalid MCP prompt response"))?;
                    let mut rendered = Vec::new();
                    for message in messages {
                        if message["content"]["type"] != "text" {
                            return Err(err("Only text MCP prompts are supported"));
                        }
                        rendered.push(format!(
                            "{}: {}",
                            text(message, "role")?,
                            text(&message["content"], "text")?
                        ));
                    }
                    if rendered.is_empty() {
                        return Err(err("Empty MCP prompt"));
                    }
                    prepared = rendered.join("\n\n");
                    (prepared.as_str(), false)
                }
                Command::Skill(rest) => {
                    if rest.split_whitespace().next() == Some("mini-app") && handoff.is_none() {
                        design_plan = design.as_ref().and_then(agent_wire::DesignRequest::plan);
                    }
                    prepared = cancellation.wait(agent::skills::prepare_command(self.fs().as_ref(), rest)).await?.map_err(err)?;
                    (prepared.as_str(), false)
                }
                Command::Recipe(rest) => {
                    let (path, full) = cancellation.wait(agent::recipes::prepare_command(self.fs().as_ref(), rest)).await?.map_err(err)?;
                    recipe_settings = full.settings.clone();
                    if let Some(script) = &full.script {
                        return cancellation.wait(run_recipe_script(agent, self.fs().as_ref(), input, &path, script)).await;
                    }
                    prepared = full.text;
                    (prepared.as_str(), false)
                }
                Command::Optimize(rest) => {
                    let reply = self.optimize_command(rest).await.map_err(err)?;
                    agent
                        .record_local_turn(input, &reply)
                        .await
                        .map_err(err)?;
                    return Ok(reply);
                }
                Command::Export => {
                    let data = agent.export_encrypted().await.map_err(err)?;
                    let path = agent::archive::file_name(agent.id());
                    agent
                        .workspace_fs()
                        .write(&path, &data)
                        .await
                        .map_err(err)?;
                    return Ok(ui_i18n::f("ui.command.exported", &[("path", path)]));
                }
                Command::Import(path) => {
                    self.index_ok()?;
                    let text = self
                        .fs()
                        .read(&agent::clean_path(path).map_err(err)?)
                        .await
                        .map_err(err)?
                        .ok_or_else(|| err("找不到匯入檔"))?;
                    let messages = agent::archive::import(&self.remote, &text)
                        .await
                        .map_err(err)?;
                    let mut idx = self.index.borrow().clone();
                    let id = self.sessions().create(&mut idx).await.map_err(err)?;
                    *self.index.borrow_mut() = idx;
                    self.open(&id).await?;
                    self.current()?
                        .import_messages(messages)
                        .await
                        .map_err(err)?;
                    return Ok(ui_i18n::t("ui.command.imported").into());
                }
            },
        };
        // Task-type / recipe model routing for this turn only. Recipe
        // settings win, then the user's task-type route, then the active
        // provider. The saved default is never changed.
        let saved_config = self.config.borrow().clone();
        let saved_profile = self.profile.borrow().clone();
        let apply_route = |runtime: &Self, resolved: &Value| {
            if let Ok(mut cfg) =
                serde_json::from_value::<llm::ProviderConfig>(resolved["config"].clone())
            {
                if recipe_settings.temperature.is_some() {
                    cfg.temperature = recipe_settings.temperature;
                }
                *runtime.config.borrow_mut() = cfg;
            }
            *runtime.profile.borrow_mut() =
                resolved["profileId"].as_str().map(str::to_owned);
            runtime.peer.notify(
                "_wasm_agent/model_route",
                json!({
                    "sessionId": agent.id(),
                    "profileName": resolved["profileName"],
                    "model": resolved["config"]["model"],
                    "category": resolved["category"],
                    "source": resolved["source"],
                    "demand": resolved["demand"],
                    "ratings": resolved["ratings"],
                }),
            );
        };
        let (used_context, _, _, _) = agent.context_budget();
        // Approximate current history plus new prompt and a model output/
        // tool overhead reserve. Exact tokenizer use remains provider-specific.
        let required_context = agent.estimated_input_tokens(used_context).unwrap_or(used_context)
            .saturating_add(text.len()/3).saturating_add(4096);
        let resolved = cancellation.wait(self.remote.call(
                "_wasm_agent/model/route",
                json!({
                    "task": text,
                    "plan": plan,
                    "attachments": attachments,
                    "contextTokens": required_context,
                    "provider": recipe_settings.provider,
                    "model": recipe_settings.model,
                }),
            )).await?.map_err(|e| err(localize_route_error(&e)))?;
        let auto_route_category = (resolved["source"] == "route")
            .then(|| resolved["category"].as_str().map(str::to_owned))
            .flatten();
        let route_revision = resolved["routeRevision"].as_str().map(str::to_owned);
        let route_demand = resolved["demand"].clone();
        if !resolved.is_null() {
            apply_route(self, &resolved);
        } else if recipe_settings.temperature.is_some() {
            self.config.borrow_mut().temperature = recipe_settings.temperature;
        }
        agent.set_turn_call_cap(recipe_settings.max_turns);
        let peer = self.peer.clone();
        let id = agent.id().to_owned();
        peer.notify("session/update", json!({"sessionId":id,"update":{"sessionUpdate":"_wasm_agent_turn_start","designPlan":design_plan}}));
        let mut attempt = 0;
        let result = loop {
            let output_seen = Rc::new(Cell::new(false));
            let seen = output_seen.clone();
            let peer2 = peer.clone();
            let id2 = id.clone();
            let mut calls = std::collections::HashSet::new();
            let mut event = move |ev| {
                if let Some(delta) = agent::assistant_text(&ev).filter(|delta| !delta.is_empty()) {
                    seen.set(true);
                    peer2.notify("session/update",json!({"sessionId":id2,"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":delta}}}));
                }
                if let agent::AgentEvent::Message(message) = &ev {
                    if let Some(step) = Agent::live_route_step(message) {
                        peer2.notify("session/update", json!({"sessionId":id2,"update":{"sessionUpdate":"_wasm_agent_route","step":step}}));
                        return;
                    }
                    if let Some(plan) = Agent::live_task_plan(message) {
                        peer2.notify("session/update", json!({"sessionId":id2,"update":{"sessionUpdate":"_wasm_agent_task_plan","plan":plan}}));
                        return;
                    }
                    for block in &message.content {
                        if let Some(thought) = block.as_thinking() {
                            seen.set(true);
                            peer2.notify("session/update",json!({"sessionId":id2,"update":{"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":thought.thinking}}}));
                        }
                        if let Some(request) = block.as_tool_request() {
                            if let Ok(call) = &request.tool_call {
                                seen.set(true);
                                let first = calls.insert(request.id.clone());
                                peer2.notify("session/update",json!({"sessionId":id2,"update":{"sessionUpdate":if first{"tool_call"}else{"tool_call_update"},"toolCallId":request.id,"title":call.name,"status":"in_progress","rawInput":call.arguments}}));
                            }
                        }
                        if let Some(response) = block.as_tool_response() {
                            let failed = response
                                .tool_result
                                .as_ref()
                                .map_or(true, |r| r.is_error == Some(true));
                            peer2.notify("session/update",json!({"sessionId":id2,"update":{"sessionUpdate":"tool_call_update","toolCallId":response.id,"status":if failed{"failed"}else{"completed"},"rawOutput":block.as_tool_response_text()}}));
                        }
                    }
                }
            };
            let outcome = if plan {
                agent.plan_with(text, &mut event).await
            } else if text == input && !input.trim_start().starts_with('/') {
                agent
                    .send_personal(text, &mut event, handoff, scope.unwrap_or_default())
                    .await
            } else if let Some(job) = handoff {
                agent.send_with_handoff(text, &mut event, job).await
            } else if let Some(path) = design_plan {
                agent.send_design_with(text, &mut event, path).await
            } else {
                agent.send_with(text, &mut event).await
            };
            // Retry only before publishing output or dispatching a tool. The
            // retry cannot undo visible output or tool side effects.
            let cancelled = outcome
                .as_ref()
                .err()
                .is_some_and(|e| e.downcast_ref::<agent::TurnCancelled>().is_some());
            // A confirmed output cap is not a failed delivery. Retrying another paid model
            // would silently spend more and cannot make this response complete.
            let limited = outcome.as_ref().err()
                .is_some_and(|e| e.to_string() == agent::MODEL_OUTPUT_LIMIT);
            if outcome.is_err() && attempt == 0 && !output_seen.get() && !cancelled && !limited
                && auto_route_category.is_some() && !cancellation.token.is_cancelled() {
                let failed_profile = self.profile.borrow().clone();
                let failed_model = self.config.borrow().model.clone();
                if let Ok(Ok(fallback)) = cancellation.wait(self.remote.call("_wasm_agent/model/route", json!({
                        "fallback": true,
                        "category": auto_route_category.as_deref(),
                        "routeRevision": route_revision.as_deref(),
                        "demand": route_demand,
                        "failedProfile": failed_profile,
                        "failedModel": failed_model,
                    }))).await
                {
                    if !fallback.is_null() {
                        attempt += 1;
                        apply_route(self, &fallback);
                        continue;
                    }
                }
            }
            break outcome;
        };
        agent.set_turn_call_cap(None);
        *self.config.borrow_mut() = saved_config;
        *self.profile.borrow_mut() = saved_profile;
        cancellation.check()?;
        result.map(|t| t.assistant).map_err(|e| {
            if e.downcast_ref::<agent::TurnCancelled>().is_some() {
                RpcError {
                    code: -32800,
                    message: "cancelled".into(),
                }
            } else {
                err(e)
            }
        })
    }
}
/// Execute a recipe's JavaScript block directly (no model turn). Tool
/// calls inside the code go through the ordinary approval policy. The
/// command and its outcome are recorded as a real conversation turn so
/// the result stays in the transcript (and after reload) instead of a
/// transient composer popover that reads as "back to the input box".
/// First meaningful line of an error, without wasm/JS stack frames:
/// failure causes shown to the user must be plain language, not a
/// multi-screen stack trace.
fn plain_error(error: &str) -> String {
    let unknown = ui_i18n::t("ui.recipe.unknown_error").to_owned();
    let line = error
        .lines()
        .map(str::trim)
        .find(|line| {
            !line.is_empty()
                && !line.contains("wasm-function")
                && !line.contains("@http")
                && !line.starts_with("at ")
        })
        .unwrap_or(&unknown);
    let line = line
        .split(" (")
        .next()
        .unwrap_or(line)
        .trim_end_matches([':', ' ']);
    let mut out: String = line.chars().take(400).collect();
    if line.chars().count() > 400 {
        out.push('…');
    }
    out
}
/// Broker route errors are message IDs, optionally `key|arg|arg`.
fn localize_route_error(error: &str) -> String {
    let mut parts = error.split('|');
    let key = parts.next().unwrap_or_default();
    if !key.starts_with("ui.routes.") && !key.starts_with("ui.system_one.") {
        return error.to_owned();
    }
    let args: Vec<String> = parts.map(str::to_owned).collect();
    match args.len() {
        0 => ui_i18n::t(key).into(),
        1 => ui_i18n::f(key, &[("provider", args[0].clone())]),
        _ => ui_i18n::f(
            key,
            &[("provider", args[0].clone()), ("profiles", args[1].clone())],
        ),
    }
}

async fn run_recipe_script(
    agent: &Rc<Agent>,
    fs: &dyn Fs,
    input: &str,
    path: &str,
    script: &agent::recipes::RecipeScript,
) -> String {
    let outcome = match agent::optimize::verify_pin(fs, path).await {
        Err(e) => Err(e),
        Ok(()) => agent.run_recipe_javascript(&script.code, &script.input, path).await,
    };
    let reply = match outcome {
        Ok(result) => {
            let pretty = serde_json::from_str::<Value>(&result)
                .ok()
                .and_then(|v| serde_json::to_string_pretty(&v).ok())
                .unwrap_or(result);
            format!(
                "{}\n\n{}:\n```json\n{pretty}\n```",
                ui_i18n::f("ui.recipe.done", &[("path", path.into())]),
                ui_i18n::t("ui.recipe.result")
            )
        }
        Err(e) => format!(
            "{}\n\n{}\n\n{}",
            ui_i18n::f("ui.recipe.failed", &[("path", path.into())]),
            ui_i18n::f("ui.recipe.reason", &[("reason", plain_error(&e))]),
            ui_i18n::t("ui.recipe.no_rollback")
        ),
    };
    if let Err(e) = agent.record_local_turn(input, &reply).await {
        return format!("{reply}\n\n{}", ui_i18n::f("ui.recipe.record_failed", &[("error", e.to_string())]));
    }
    reply
}
struct Busy<'a>(&'a Cell<bool>);
impl Drop for Busy<'_> {
    fn drop(&mut self) {
        self.0.set(false);
    }
}
fn mode(m: GooseMode) -> &'static str {
    match m {
        GooseMode::Auto => "auto",
        GooseMode::Approve => "approve",
        GooseMode::SmartApprove => "smart",
        GooseMode::Chat => "chat",
    }
}
fn goose_mode(m: &str) -> GooseMode {
    match m {
        "auto" => GooseMode::Auto,
        "approve" => GooseMode::Approve,
        "chat" => GooseMode::Chat,
        _ => GooseMode::SmartApprove,
    }
}
fn session_mode(agent:&Agent)->&'static str {if agent.reviews_for_user(){"review"}else{mode(agent.mode())}}
fn mode_state(m: &str) -> Value {
    json!({"currentModeId":m,"availableModes":[{"id":"review","name":"ui.review_for_me"},{"id":"auto","name":"ui.run_automatically.b1360bce"},{"id":"approve","name":"ui.ask_every_time.cf7aef73"},{"id":"smart","name":"ui.mode.smart"},{"id":"chat","name":"ui.chat_only.585bf7c5"}]})
}
fn set_locale(code: Option<&str>) {
    ui_i18n::set(match code {
        Some("zh-Hant" | "zh-TW") => ui_i18n::Locale::TraditionalChinese,
        _ => ui_i18n::Locale::English,
    });
}

#[wasm_bindgen(start)]
pub fn start() -> Result<(), JsValue> {
    // Only the foreground dedicated worker hosts ACP. Service workers and
    // Firefox extension background documents use the exported job entry point.
    let Ok(global) = js_sys::global().dyn_into::<web_sys::DedicatedWorkerGlobalScope>() else {
        return Ok(());
    };
    let sender = global.clone();
    let peer = Peer::new("agent", move |text| {
        sender
            .post_message(&text.into())
            .map_err(|_| "worker postMessage failed".into())
    });
    let cfg = Rc::new(RefCell::new(llm::ProviderConfig::new(
        llm::ProviderKind::OpenAi,
        "auto",
    )));
    let runtime = Rc::new(Runtime {
        profile: Rc::new(RefCell::new(None)),
        remote: Remote {
            peer: peer.clone(),
            browser_turn: Default::default(),
            mcp_names: Default::default(),
            js_runs: Default::default(),
            js_seq: Default::default(),
        },
        peer: peer.clone(),
        config: cfg,
        index: RefCell::new(Default::default()),
        index_error: RefCell::new(None),
        warning: RefCell::new(None),
        agent: RefCell::new(None),
        generation: Cell::new(0),
        initialized: Cell::new(false),
        busy: Cell::new(false),
        prompt_cancel: RefCell::new(None),
        closing: Cell::new(false),
        gate: futures::lock::Mutex::new(()),
    });
    let weak = Rc::downgrade(&runtime);
    peer.handler(Rc::new(move |_: Id, m, p| {
        let rt = weak.upgrade();
        Box::pin(async move { rt.ok_or_else(|| err("runtime closed"))?.handle(m, p).await })
    }));
    let rt = runtime.clone();
    peer.notifications(Rc::new(move |v| rt.notification(v)));
    let recv = peer.clone();
    let listener =
        Closure::<dyn FnMut(web_sys::MessageEvent)>::new(move |event: web_sys::MessageEvent| {
            if let Some(s) = event.data().as_string() {
                recv.receive(&s);
            }
        });
    global.add_event_listener_with_callback("message", listener.as_ref().unchecked_ref())?;
    listener.forget();
    std::mem::forget(runtime);
    Ok(())
}
