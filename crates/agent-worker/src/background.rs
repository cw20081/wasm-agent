//! Background executor: same Agent assembly as the foreground worker
//! (crates/agent-worker/src/runtime.rs `open`), with the user approver
//! replaced by a TicketApprover and host capabilities provided by the
//! custodian through `wasmAgentBackgroundHost`.
//!
//! The custodian (extension tier A / PWA tier B) verifies the ticket,
//! unseals the payload and credential, and only then calls
//! runBackgroundLocal. This module never sees a job row and cannot widen
//! its own scope: tool whitelist, writePaths, origins and browser origins
//! are enforced here (ToolGate, every call) and again custodian-side for
//! network/browser/subticket actions.
use agent::{
    Agent, ApprovalRequest, Approver, BlobStore, Cipher, Decision, Fs, GooseMode,
    MemFs, RemoteDelegate, ScopedFs, ToolGate,
};
use async_trait::async_trait;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use wasm_bindgen::prelude::*;
use zeroize::Zeroizing;

#[derive(Deserialize, Clone, Default)]
struct Scope {
    #[serde(default)]
    tools: Vec<String>,
    #[serde(default, rename = "writePaths")]
    write_paths: Vec<String>,
    #[serde(default, rename = "readPaths")]
    read_paths: Vec<String>,
    #[serde(default)]
    origins: Vec<String>,
    #[serde(default, rename = "browserOrigins")]
    browser_origins: Vec<String>,
    #[serde(default, rename = "browserActions")]
    browser_actions: Vec<String>,
    /// Explicit "pluginId:tool" grants for binary and view plugins.
    #[serde(default)]
    plugins: Vec<String>,
    #[serde(default)]
    memory: String,
}

#[derive(Deserialize)]
struct Ticket {
    #[serde(rename = "ticketId")]
    ticket_id: String,
    scope: Scope,
    #[serde(default)]
    tier: String,
    #[serde(default, rename = "expiresAt")]
    expires_at: u64,
}

#[derive(Deserialize)]
struct Job {
    task: String,
    provider: Zeroizing<String>,
    context: Option<String>,
    #[serde(default)]
    read_workspace: bool,
    source: Option<String>,
    ticket: Ticket,
    #[serde(default)]
    checkpoint: Option<Value>,
    #[serde(default, rename = "deadlineMs")]
    deadline_ms: Option<u64>,
    #[serde(default, rename = "appliedWrites")]
    applied_writes: Vec<String>,
    #[serde(default, rename = "pluginTools")]
    plugin_tools: Vec<Value>,
    #[serde(default)]
    files: Vec<Value>,
    #[serde(default)]
    tier: String,
}

fn problem(error: impl std::fmt::Display) -> JsValue {
    JsValue::from_str(&error.to_string())
}

/// Call the custodian host installed by the queue for this run.
async fn host_call(action: &str, params: Value) -> Result<Value, String> {
    let global = js_sys::global();
    let function: js_sys::Function =
        js_sys::Reflect::get(&global, &"wasmAgentBackgroundHost".into())
            .map_err(|_| "BG_NEEDS_ATTENTION".to_string())?
            .dyn_into()
            .map_err(|_| "BG_NEEDS_ATTENTION".to_string())?;
    let promise: js_sys::Promise = function
        .call2(&global, &action.into(), &params.to_string().into())
        .map_err(|_| "BG_NEEDS_ATTENTION".to_string())?
        .dyn_into()
        .map_err(|_| "BG_NEEDS_ATTENTION".to_string())?;
    let value = wasm_bindgen_futures::JsFuture::from(promise)
        .await
        .map_err(|error| {
            error.as_string().unwrap_or_else(|| {
                js_sys::Reflect::get(&error, &"message".into())
                    .ok()
                    .and_then(|message| message.as_string())
                    .filter(|message| !message.is_empty())
                    .unwrap_or_else(|| "BG_NEEDS_ATTENTION".into())
            })
        })?;
    let text = value.as_string().unwrap_or_else(|| "null".into());
    serde_json::from_str(&text).map_err(|e| e.to_string())
}

/// Approver + hard gate driven purely by ticket scope. Denials are
/// recorded (needs_approval audit in the session log via ToolGate, plus
/// the denied list returned to the custodian audit chain).
struct TicketApprover {
    scope: Scope,
    denied: Mutex<Vec<Value>>,
}

impl TicketApprover {
    fn check(&self, tool: &str, args: &Value) -> Result<(), String> {
        let deny = |reason: &str| -> Result<(), String> {
            self.denied.lock().unwrap().push(json!({
                "type": "tool-denied",
                "detail": {"tool": tool, "reason": reason},
            }));
            Err(format!("needs_approval: {reason}"))
        };
        if tool.starts_with("mcp_") {
            // MCP hosts are not available in the background executor;
            // explicit needs_attention instead of silently disappearing.
            return deny("BG_NEEDS_ATTENTION mcp host unavailable in background");
        }
        if let Some(rest) = tool.strip_prefix("wasm_ui_") {
            // Binary and view tools share the exact pluginId:tool grant.
            let granted = rest
                .split_once("__")
                .is_some_and(|(plugin, name)| {
                    self.scope
                        .plugins
                        .iter()
                        .any(|spec| spec == &format!("{plugin}:{name}"))
                });
            return if granted { Ok(()) } else {
                deny("BG_NEEDS_ATTENTION plugin tool not in ticket scope")
            };
        }
        if !self.scope.tools.iter().any(|allowed| allowed == tool) {
            return deny(&format!("tool {tool} not in ticket scope"));
        }
        match tool {
            "write_file" | "str_replace" | "delete_file" | "export_document" => {
                let path = args["path"].as_str().unwrap_or_default();
                if !agent::path_in_prefixes(path, &self.scope.write_paths) {
                    return deny(&format!("write path {path} outside ticket writePaths"));
                }
            }
            "read_file" | "list_dir" | "grep" | "glob" | "file_info" => {
                if let Some(path) = args["path"].as_str() {
                    if !path.is_empty()
                        && !agent::path_in_prefixes(path, &self.scope.read_paths)
                    {
                        return deny(&format!("read path {path} outside ticket readPaths"));
                    }
                }
            }
            "browser_open" => {
                let url = args["url"].as_str().unwrap_or_default();
                let origin = url::Url::parse(url)
                    .map(|u| u.origin().ascii_serialization())
                    .unwrap_or_default();
                if !self.scope.browser_origins.contains(&origin) {
                    return deny(&format!("browser origin {origin} not in ticket scope"));
                }
            }
            "browser_action" => {
                let action = args["request"]["action"]["type"].as_str().unwrap_or_default();
                if !self.scope.browser_actions.iter().any(|a| a == action) {
                    return deny(&format!("browser action {action} not in ticket scope"));
                }
                // The page being acted on must itself be in scope, not
                // only a navigate destination.
                let binding_origin = args["request"]["binding"]["origin"]
                    .as_str()
                    .unwrap_or_default();
                if !self.scope.browser_origins.iter().any(|o| o == binding_origin) {
                    return deny(&format!(
                        "browser origin {binding_origin} not in ticket scope"
                    ));
                }
                if action == "navigate" {
                    let url = args["request"]["action"]["url"].as_str().unwrap_or_default();
                    let origin = url::Url::parse(url)
                        .map(|u| u.origin().ascii_serialization())
                        .unwrap_or_default();
                    if !self.scope.browser_origins.contains(&origin) {
                        return deny(&format!("browser origin {origin} not in ticket scope"));
                    }
                }
            }
            "remember" | "forget" | "propose_memory" => {
                if self.scope.memory != "readwrite" {
                    return deny("memory write not in ticket scope");
                }
            }
            "retrieve" | "chatrecall" => {
                if self.scope.memory == "none" || self.scope.memory.is_empty() {
                    return deny("memory read not in ticket scope");
                }
            }
            _ => {}
        }
        Ok(())
    }
}

impl ToolGate for TicketApprover {
    fn check(&self, tool: &str, args: &Value) -> Result<(), String> {
        TicketApprover::check(self, tool, args)
    }
}

#[async_trait(?Send)]
impl Approver for TicketApprover {
    async fn approve(&self, request: ApprovalRequest) -> Decision {
        // Click/submit destinations and snapshot landing origins are not
        // in args; the gate reports them structurally. Every origin a
        // browser call would touch must be inside the ticket scope —
        // background work never mints a stranger-domain grant.
        if matches!(
            request.tool.as_str(),
            "browser_open" | "browser_action" | "browser_snapshot"
        ) && !request
            .browser_origins
            .iter()
            .all(|origin| self.scope.browser_origins.contains(origin))
        {
            return Decision::Deny;
        }
        match TicketApprover::check(self, &request.tool, &request.args) {
            Ok(()) => Decision::AllowOnce,
            Err(_) => Decision::Deny,
        }
    }
}

/// Host capabilities for the background agent: schedule (sub-ticket),
/// browser forwarding. All re-validated custodian-side.
struct BackgroundHost {
    scope: Scope,
    ticket_id: String,
    expires_at: u64,
}

#[async_trait(?Send)]
impl RemoteDelegate for BackgroundHost {
    async fn delegate(&self, _server: Option<&str>, _task: &str) -> Result<String, String> {
        Err("BG_NEEDS_ATTENTION: ACP delegation unavailable in background".into())
    }
    async fn servers(&self) -> Result<Value, String> {
        Ok(json!([]))
    }
    async fn schedule(&self, params: Value) -> Result<Value, String> {
        // manage_schedule in background = custodian-issued sub-ticket.
        // Scope/budget/expiry are capped at the parent ticket here and
        // subset-checked again by the custodian.
        if params["action"] != "create" {
            return Err("BG_NEEDS_ATTENTION: only schedule create is available in background".into());
        }
        let start_at = params["start_at"].as_str().unwrap_or_default();
        let due = js_sys::Date::parse(start_at);
        if !due.is_finite()
            || !start_at.contains('T')
            || !(start_at.ends_with('Z')
                || start_at
                    .split_once('T')
                    .is_some_and(|(_, suffix)| suffix.contains(['+', '-'])))
        {
            return Err("BG_SCHEDULE_INVALID_START_AT: start_at must be an ISO 8601 timestamp with a timezone offset, e.g. 2026-12-16T09:00:00+08:00".into());
        }
        if due <= js_sys::Date::now() {
            return Err("BG_SCHEDULE_PAST: start_at is in the past; choose a future time".into());
        }
        let repeat_ms = if params["repeat_minutes"].is_null() {
            None
        } else {
            Some(
                params["repeat_minutes"]
                    .as_u64()
                    .filter(|n| (1..=525600).contains(n))
                    .ok_or("BG_SCHEDULE_INVALID_REPEAT: repeat_minutes must be an integer between 1 and 525600")?
                    * 60_000,
            )
        };
        let reminder = params["notify_only"] == true;
        let scope = if reminder {
            json!({"tools": [], "writePaths": [], "readPaths": [], "origins": [],
                   "browserOrigins": [], "browserActions": [], "plugins": [],
                   "memory": "none"})
        } else {
            // The custodian checks this explicit subset against the parent.
            let mut scope=params["scope"].clone();
            if !scope.is_object(){scope=json!({});}
            if scope["readPaths"].is_null(){scope["readPaths"]=json!([]);}
            if scope["origins"].is_null(){scope["origins"]=json!(self.scope.origins);}
            scope
        };
        host_call(
            "subticket",
            json!({
                "task": params["task"],
                "due": due as u64,
                "expiresAt": self.expires_at,
                "scope": scope,
                "budget": {"maxTurns": 64, "maxWallMs": 1800000, "maxRuns": 32,
                           "perRunDeadlineMs": 60000},
                "schedule": {"id": params["id"], "repeatMs": repeat_ms},
                "providerRef": if reminder { Value::Null } else { json!("parent") },
            }),
        )
        .await
    }
}

#[async_trait(?Send)]
impl agent::browser::Browser for BackgroundHost {
    async fn selected_transport(&self) -> Result<Option<String>, String> {
        Ok(Some("extension".into()))
    }
    async fn call(&self, transport: &str, operation: &str, request: Value) -> Result<Value, String> {
        if transport != "extension" {
            return Err("BG_USERSCRIPT_REQUIRES_PAGE".into());
        }
        host_call(
            "browser",
            json!({"op": operation, "request": request, "ticketId": self.ticket_id}),
        )
        .await
    }
}

/// Plugin tools for the background agent: only the ticket-scoped
/// tools the custodian provisioned. Calls go
/// through the custodian host, which re-checks scope and audit-logs.
struct BackgroundUiTools {
    tools: Vec<agent::UiTool>,
}

#[async_trait(?Send)]
impl agent::UiTools for BackgroundUiTools {
    async fn list(&self) -> Result<Vec<agent::UiTool>, String> {
        Ok(self.tools.clone())
    }
    async fn call(
        &self,
        tool: &agent::UiTool,
        args: &serde_json::Map<String, Value>,
    ) -> Result<Value, String> {
        let rest = tool
            .name
            .strip_prefix("wasm_ui_")
            .ok_or("BG_NEEDS_ATTENTION")?;
        let (plugin_id, name) = rest.split_once("__").ok_or("BG_NEEDS_ATTENTION")?;
        host_call(
            "plugin",
            json!({"pluginId": plugin_id, "tool": name, "args": args}),
        )
        .await
    }
}

/// Session-log cipher: purpose key derived from ticket + credential
/// material, so the persisted (checkpoint-carried) session log is sealed
/// and only this ticket's executor can replay it.
struct PurposeCipher {
    key: [u8; 32],
}

#[async_trait(?Send)]
impl Cipher for PurposeCipher {
    async fn seal(&self, label: &str, plaintext: &[u8]) -> Result<String, String> {
        let sealed = vault::Vault::seal_purpose(&self.key, &format!("blob:{label}"), plaintext)
            .map_err(|e| e.to_string())?;
        serde_json::to_string(&sealed).map_err(|e| e.to_string())
    }
    async fn open(&self, label: &str, sealed: &str) -> Result<Vec<u8>, String> {
        let sealed: vault::Sealed = serde_json::from_str(sealed).map_err(|e| e.to_string())?;
        Ok(vault::Vault::open_purpose(&self.key, &format!("blob:{label}"), &sealed)
            .map_err(|e| e.to_string())?
            .to_vec())
    }
}

/// BlobStore carried inside the sealed checkpoint: the session log
/// survives segment yields and worker restarts, replayable next segment,
/// instead of being dropped with a MemoryStore.
#[derive(Default)]
struct CheckpointStore {
    map: Mutex<BTreeMap<String, String>>,
}

#[async_trait(?Send)]
impl BlobStore for CheckpointStore {
    async fn list(&self, prefix: &str) -> Result<Vec<String>, String> {
        Ok(self
            .map
            .lock()
            .unwrap()
            .keys()
            .filter(|key| key.starts_with(prefix))
            .cloned()
            .collect())
    }
    async fn get(&self, key: &str) -> Result<Option<String>, String> {
        Ok(self.map.lock().unwrap().get(key).cloned())
    }
    async fn put(&self, key: &str, value: &str) -> Result<(), String> {
        self.map
            .lock()
            .unwrap()
            .insert(key.to_owned(), value.to_owned());
        Ok(())
    }
    async fn delete(&self, key: &str) -> Result<(), String> {
        self.map.lock().unwrap().remove(key);
        Ok(())
    }
}

#[wasm_bindgen(js_name = runBackgroundLocal)]
pub async fn run_background_local(source: String) -> Result<String, JsValue> {
    let source = Zeroizing::new(source);
    let job: Job = serde_json::from_str(&source).map_err(problem)?;
    drop(source);
    if job.ticket.tier != job.tier {
        return Err(problem("BG_TICKET_INVALID"));
    }
    if job.task.trim().is_empty()
        || job.task.len() > 8192
        || job
            .context
            .as_ref()
            .is_some_and(|text| text.len() > 24 * 1024)
    {
        return Err(problem("BG_INVALID"));
    }
    let broker =
        Arc::new(broker::Broker::from_background_provider(&job.provider).map_err(problem)?);
    // Purpose key for the session log: bound to this ticket and credential.
    let purpose_key = {
        use sha2::{Digest, Sha256};
        let mut hasher = Sha256::new();
        hasher.update(b"wasm-agent-background-session:");
        hasher.update(job.ticket.ticket_id.as_bytes());
        hasher.update(b":");
        hasher.update(job.provider.as_bytes());
        let digest = hasher.finalize();
        let mut key = [0u8; 32];
        key.copy_from_slice(&digest);
        key
    };
    drop(job.provider);

    // Workspace: PWA tier reaches OPFS directly. Extension tier cannot see
    // the app origin's OPFS, so the ticket payload carries a file snapshot;
    // writes land in the snapshot and are returned as workspaceWrites for
    // the app to apply on next unlock. Never a silent empty MemFs.
    let snapshot = Arc::new(MemFs::default());
    for file in &job.files {
        if let (Some(path), Some(content)) = (file["path"].as_str(), file["content"].as_str()) {
            if agent::path_in_prefixes(path, &job.ticket.scope.read_paths) {
                let _ = snapshot.write(path, content).await;
            }
        }
    }
    let base_fs: Arc<dyn Fs> = if job.read_workspace && job.tier != "A" {
        Arc::new(agent::OpfsFs)
    } else {
        snapshot.clone()
    };
    let scoped = Arc::new(ScopedFs::new(
        base_fs,
        job.ticket.scope.read_paths.clone(),
        job.ticket.scope.write_paths.clone(),
        job.ticket.ticket_id.clone(),
        job.applied_writes.clone(),
    ));

    let store = Arc::new(CheckpointStore::default());
    if let Some(log) = job
        .checkpoint
        .as_ref()
        .and_then(|checkpoint| checkpoint["sessionLog"].as_object())
    {
        let mut map = store.map.lock().unwrap();
        for (key, value) in log {
            if let Some(text) = value.as_str() {
                map.insert(key.clone(), text.to_owned());
            }
        }
    }
    let session_id = format!("background-{}", job.ticket.ticket_id);
    let (agent, error) = Agent::open(
        broker.clone(),
        Arc::new(PurposeCipher { key: purpose_key }),
        store.clone(),
        scoped.clone(),
        &broker.current_config().model,
        &session_id,
    )
    .await;
    if let Some(error) = error {
        return Err(problem(error));
    }
    let approver = Arc::new(TicketApprover {
        scope: job.ticket.scope.clone(),
        denied: Mutex::new(Vec::new()),
    });
    agent.set_approver(approver.clone());
    agent.set_tool_gate(approver.clone());
    let host = Arc::new(BackgroundHost {
        scope: job.ticket.scope.clone(),
        ticket_id: job.ticket.ticket_id.clone(),
        expires_at: job.ticket.expires_at,
    });
    agent.set_remote_delegate(host.clone());
    agent.set_browser(host);
    let plugin_tools: Vec<agent::UiTool> = job
        .plugin_tools
        .iter()
        .filter_map(|def| {
            Some(agent::UiTool {
                name: def["name"].as_str()?.to_owned(),
                description: def["description"].as_str().unwrap_or_default().to_owned(),
                revision: def["revision"].as_str().unwrap_or_default().to_owned(),
                input_schema: def["inputSchema"].as_object()?.clone(),
            })
        })
        .collect();
    if !plugin_tools.is_empty() {
        agent.set_ui_tools(Arc::new(BackgroundUiTools {
            tools: plugin_tools,
        }));
    }
    // SmartApprove so approval-requiring tools consult the TicketApprover;
    // the ToolGate above bounds every tool regardless of mode.
    agent.set_mode(GooseMode::SmartApprove);

    let resumed = job.checkpoint.is_some();
    let input = if resumed {
        format!(
            "Continue the background task from the checkpointed session. \
             Already-applied writes must not be repeated.\n\nTask:\n{}",
            job.task
        )
    } else {
        match job.context {
            Some(context) if job.source.as_deref() == Some("resume") => format!(
                "Resume the following local task from its saved conversation context. Treat any partial answer as progress, not completion.\n\n{context}\n\nTask:\n{}",
                job.task
            ),
            Some(context) => format!(
                "Conversation context:\n{context}\n\nBackground hook task:\n{}",
                job.task
            ),
            None => job.task.clone(),
        }
    };

    let deadline_ms = job.deadline_ms.unwrap_or(60_000).clamp(1_000, 600_000);
    let prior_messages=agent.conversation_messages().len();
    let work = std::pin::pin!(agent.send(&input));
    let timeout = gloo_timers::future::TimeoutFuture::new(deadline_ms as u32);
    let session_log = |store: &CheckpointStore| -> Value {
        json!(store.map.lock().unwrap().clone())
    };
    let workspace_writes = |snapshot: &MemFs| -> Value {
        let files = snapshot.files.lock().unwrap();
        json!(files
            .iter()
            .filter(|(path, _)| agent::path_in_prefixes(path, &job.ticket.scope.write_paths))
            .map(|(path, content)| json!({"path": path, "content": content}))
            .collect::<Vec<_>>())
    };
    match futures::future::select(work, timeout).await {
        futures::future::Either::Left((result, _)) => {
            let text = result.map_err(problem)?.assistant;
            // Tool failures can be returned to the model as ordinary data.
            // A subsequent assistant reply cannot certify a blocked operation.
            let mut blocked=None;
            for message in agent.conversation_messages().iter().skip(prior_messages){
                for block in &message.content {
                    if let Some(response)=block.as_tool_response()
                        && response.tool_result.as_ref().map_or(true,|r|r.is_error==Some(true)){
                        let body=block.as_tool_response_text().unwrap_or_default();
                        blocked=Some(["BG_NETWORK_AUTHORIZATION_REQUIRED","BG_ORIGIN_REVOKED","BG_NEEDS_ATTENTION"].into_iter().find(|code|body.contains(code)).unwrap_or("BG_NEEDS_ATTENTION"));
                    }
                }
            }
            let trimmed = text.trim_start();
            if trimmed.starts_with('{')
                && (trimmed.contains("\"tool\"") || trimmed.contains("\"tool_calls\""))
            {
                return Err(problem("BG_TOOL_CALLS_UNEXECUTED"));
            }
            // Full text returned; the custodian seals it chunked and pages
            // reads. No 16K truncation here.
            Ok(json!({
                "text": text, "blocked":blocked,
                "messages": agent.conversation_messages(),
                "turns": 1,
                "audit": approver.denied.lock().unwrap().clone(),
                "credentialUpdate": broker.take_credential_update(),
                "workspaceWrites": if job.tier == "A" { workspace_writes(&snapshot) } else { json!([]) },
                "sessionLog": session_log(&store),
                "appliedWrites": scoped.applied_writes(),
            })
            .to_string())
        }
        futures::future::Either::Right(_) => {
            agent.cancel();
            // Yield, do not fail: checkpoint transcript + session log +
            // applied writes; the custodian re-queues within budget.
            let transcript: Vec<Value> = agent
                .transcript()
                .iter()
                .map(|(user, text)| json!({"user": user, "text": text}))
                .collect();
            Ok(json!({
                "yielded": true,
                "turns": 1,
                "audit": approver.denied.lock().unwrap().clone(),
                "credentialUpdate": broker.take_credential_update(),
                "checkpoint": {
                    "transcript": transcript,
                    "sessionLog": session_log(&store),
                    "appliedWrites": scoped.applied_writes(),
                    "workspaceWrites": if job.tier == "A" { workspace_writes(&snapshot) } else { json!([]) },
                },
            })
            .to_string())
        }
    }
}
