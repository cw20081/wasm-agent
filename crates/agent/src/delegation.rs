//! Host adapter for Goose's foreground SubagentOperation. Credentials remain in ModelBackend.
use crate::{
    Agent, ApprovalRequest, Approver, BlobStore, Cipher, Decision, FileTools, Fs, GooseMode,
    ModelBackend, SessionLog,
};
use async_trait::async_trait;
use goose_agent::{
    machine::MachineSession,
    operation::OperationStream,
    subagent::{SubagentOutcome, SubagentRunner, SubagentUpdate},
};
use goose_provider_types::{
    conversation::message::Message,
    maybe_send::{MaybeSend, MaybeSync},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex, Weak,
        atomic::{AtomicUsize, Ordering},
    },
};
use tokio_util::sync::CancellationToken;

pub const TURN_REQUEST_BUDGET: usize = 80;
const MAX_DEPTH: usize = 2;
const MAX_JOBS: usize = 4;

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkerSelection {
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
}
impl WorkerSelection {
    pub fn validate(&self) -> Result<(), String> {
        if self
            .model
            .as_ref()
            .is_some_and(|m| m.trim().is_empty() || m.len() > 256)
        {
            return Err("worker model 必須為 1–256 bytes".into());
        }
        if self.reasoning_effort.as_ref().is_some_and(|s| {
            !["none", "minimal", "low", "medium", "high", "xhigh"].contains(&s.as_str())
        }) {
            return Err("worker reasoning effort 無效".into());
        }
        Ok(())
    }
}

pub(crate) struct Execution {
    pub backend: Arc<dyn ModelBackend>,
    pub store: Arc<dyn BlobStore>,
    pub cipher: Arc<dyn Cipher>,
    pub remaining: Arc<AtomicUsize>,
    pub services: Arc<crate::services::Services>,
    pub javascript: Mutex<Option<Arc<dyn crate::JavaScript>>>,
    pub browser_origin_grants: Mutex<Option<Arc<dyn crate::BrowserOriginGrants>>>,
    index_lock: futures::lock::Mutex<()>,
}
impl Execution {
    pub fn new(
        backend: Arc<dyn ModelBackend>,
        store: Arc<dyn BlobStore>,
        cipher: Arc<dyn Cipher>,
    ) -> Arc<Self> {
        Arc::new(Self {
            services: Arc::new(crate::services::Services::new(
                store.clone(),
                cipher.clone(),
            )),
            javascript: Mutex::new(None),
            browser_origin_grants: Mutex::new(None),
            backend,
            store,
            cipher,
            remaining: Arc::new(AtomicUsize::new(TURN_REQUEST_BUDGET)),
            index_lock: futures::lock::Mutex::new(()),
        })
    }
    pub fn reset(&self) {
        self.remaining.store(TURN_REQUEST_BUDGET, Ordering::SeqCst);
    }
    pub fn backend(self: &Arc<Self>, selection: WorkerSelection) -> Arc<dyn ModelBackend> {
        Arc::new(RoutedBackend {
            execution: self.clone(),
            selection,
        })
    }
}
struct RoutedBackend {
    execution: Arc<Execution>,
    selection: WorkerSelection,
}
#[cfg_attr(not(target_arch = "wasm32"), async_trait)]
#[cfg_attr(target_arch="wasm32",async_trait(?Send))]
impl ModelBackend for RoutedBackend {
    fn kind(&self) -> llm::ProviderKind {
        self.execution.backend.kind()
    }
    fn model_override(&self) -> Option<String> {
        self.selection
            .model
            .clone()
            .or_else(|| self.execution.backend.model_override())
    }
    fn settings(&self) -> Option<llm::ProviderConfig> {
        let mut cfg = self.execution.backend.settings().or_else(|| {
            self.selection
                .model
                .as_ref()
                .map(|m| llm::ProviderConfig::new(self.kind(), m))
        })?;
        if let Some(model) = &self.selection.model {
            if model != &cfg.model {
                cfg.context_limit = None;
            }
            cfg.model = model.clone();
        }
        if let Some(effort) = &self.selection.reasoning_effort {
            cfg.reasoning_effort = Some(effort.clone());
        }
        Some(cfg)
    }
    async fn system_one(&self, body: &serde_json::Value) -> Result<Option<serde_json::Value>, String> {
        self.execution.backend.system_one(body).await
    }
    async fn open(&self, body: &serde_json::Value) -> Result<crate::LineStream, String> {
        self.execution
            .remaining
            .try_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1))
            .map_err(|_| "本回合主代理與子代理合計已達 80 次模型請求上限".to_string())?;
        let model = self.model_override();
        self.execution
            .backend
            .open_for_model(body, model.as_deref())
            .await
    }
}

/// Explicit structured-output contract for a delegated task. This is a
/// tool argument, never inferred from prompt wording: `output_format:
/// "json"` requires one JSON object; `output_schema` additionally
/// validates that object against a bounded JSON-Schema subset.
#[derive(Clone, Debug, Default)]
pub(crate) struct StructuredOutput {
    pub json: bool,
    pub schema: Option<serde_json::Value>,
}
impl StructuredOutput {
    pub fn validate_contract(&self) -> Result<(), String> {
        if let Some(schema) = &self.schema {
            if !schema.is_object() {
                return Err("delegate output_schema must be a JSON object".into());
            }
            if schema.to_string().len() > 16 * 1024 {
                return Err("delegate output_schema exceeds 16 KiB".into());
            }
            validate_schema_shape(schema, 0)?;
        }
        Ok(())
    }
    fn active(&self) -> bool { self.json || self.schema.is_some() }
    fn check(&self, text: &str) -> Result<(), String> {
        let value = parse_json_object(text)?;
        if let Some(schema) = &self.schema {
            validate_against_schema(&value, schema, "$")?;
        }
        Ok(())
    }
}

#[derive(Clone)]
struct Job {
    id: String,
    prompt: String,
    structured: StructuredOutput,
    selection: WorkerSelection,
    fs: Arc<dyn Fs>,
    mode: GooseMode,
    approver: Option<Arc<dyn Approver>>,
    gate: Option<Arc<dyn crate::ToolGate>>,
    plugins: Option<Arc<dyn crate::UiTools>>,
    research: bool,
}
#[derive(Clone)]
pub(crate) struct PlanTracker {
    state: Arc<Mutex<Option<crate::TaskPlan>>>,
    lock: Arc<futures::lock::Mutex<()>>,
    events: Arc<Mutex<Option<tokio::sync::mpsc::UnboundedSender<crate::AgentEvent>>>>,
    log: Arc<SessionLog>,
}
impl PlanTracker {
    pub(crate) fn restore_plan(&self, plan: Option<crate::TaskPlan>) {
        *self.state.lock().unwrap() = plan;
    }

    pub(crate) fn task_plan(&self) -> Option<crate::TaskPlan> {
        self.state.lock().unwrap().clone()
    }

    pub(crate) fn plan_events(&self, events: Option<tokio::sync::mpsc::UnboundedSender<crate::AgentEvent>>) {
        *self.events.lock().unwrap() = events;
    }

    async fn save_plan(&self, plan: Option<crate::TaskPlan>) -> Result<(), String> {
        self.log.append(&[crate::Event::TaskPlan { plan: plan.clone() }]).await?;
        if let Some(events) = self.events.lock().unwrap().as_ref() {
            let mut metadata = goose_provider_types::conversation::message::MessageMetadata::agent_only();
            metadata.agent_visible = false;
            metadata.set_operation_note("wasm-agent.plan", "snapshot", serde_json::json!(&plan));
            let _ = events.send(crate::AgentEvent::Message(Message::assistant().with_metadata(metadata)));
        }
        self.restore_plan(plan);
        Ok(())
    }

    pub(crate) async fn interrupt_plan(&self) -> Result<(), String> {
        let _guard = self.lock.lock().await;
        if let Some(mut plan) = self.task_plan() {
            if plan.interrupt() { self.save_plan(Some(plan)).await?; }
        }
        Ok(())
    }

    async fn record_plan_child(&self, id: &str, status: crate::task_plan::Status, output: Option<&str>) -> Result<(), String> {
        let _guard = self.lock.lock().await;
        if let Some(mut plan) = self.task_plan() {
            if plan.update_child(id, status, output) { self.save_plan(Some(plan)).await?; }
        }
        Ok(())
    }

}
pub(crate) struct Delegations {
    pub execution: Arc<Execution>,
    pub depth: usize,
    parent: String,
    log: Arc<SessionLog>,
    tools: Weak<FileTools>,
    default_model: String,
    selection: Mutex<WorkerSelection>,
    jobs: Mutex<HashMap<String, Job>>,
    pub(crate) plan: PlanTracker,
}
impl Delegations {
    pub fn new(
        execution: Arc<Execution>,
        depth: usize,
        parent: String,
        log: Arc<SessionLog>,
        tools: Weak<FileTools>,
        selection: WorkerSelection,
        default_model: String,
    ) -> Arc<Self> {
        Arc::new(Self {
            execution,
            depth,
            parent,
            log: log.clone(),
            tools,
            default_model,
            selection: Mutex::new(selection),
            jobs: Mutex::new(HashMap::new()),
            plan: PlanTracker { state: Arc::default(), lock: Arc::default(), events: Arc::default(), log },
        })
    }
    pub fn selection(&self) -> WorkerSelection {
        self.selection.lock().unwrap().clone()
    }
    pub fn set_selection(&self, selection: WorkerSelection) {
        *self.selection.lock().unwrap() = selection;
    }
    pub fn begin(&self) {
        self.jobs.lock().unwrap().clear();
        if self.depth == 0 {
            self.execution.reset();
        }
    }
    pub(crate) async fn plan_command(
        &self, args: &serde_json::Map<String, serde_json::Value>, fs: Arc<dyn Fs>, epoch: u64
    ) -> Result<String, String> {
        use serde_json::{Value, json};
        if self.depth != 0 { return Err("Only the lead agent can change a task plan.".into()); }
        let action = args.get("action").and_then(Value::as_str).ok_or("Missing plan action.")?;
        let _guard = self.plan.lock.lock().await;
        let existing = self.plan.task_plan();
        if action == "inspect" { return Ok(json!({"plan":existing}).to_string()); }
        if action == "create" || action == "replace" {
            if action == "create" && existing.as_ref().is_some_and(crate::TaskPlan::active) {
                return Err("A plan is already active. Inspect it before resuming or explicitly replacing it.".into());
            }
            if action == "replace" && !self.jobs.lock().unwrap().is_empty() {
                return Err("Finish this turn's child work before replacing its plan.".into());
            }
            let title = args.get("title").and_then(Value::as_str).ok_or("Missing plan title.")?;
            let items = serde_json::from_value(args.get("items").cloned().ok_or("Missing plan objectives.")?)
                .map_err(|e| format!("Invalid plan objectives: {e}"))?;
            let plan = crate::TaskPlan::new(title, items)?;
            self.plan.save_plan(Some(plan.clone())).await?;
            return Ok(json!({"plan":plan}).to_string());
        }
        let mut plan = existing.ok_or("Create a plan first.")?;
        if action == "dispatch" {
            let capacity = MAX_JOBS.saturating_sub(self.jobs.lock().unwrap().len());
            let ready = plan.ready_research(capacity.min(2));
            let mut ids = Vec::new();
            let mut error = None;
            for (id, prompt) in ready {
                let read_only = Arc::new(crate::fs::ReadOnlyFs(fs.clone()));
                let job = match self.enqueue_job(&prompt, None, StructuredOutput::default(), read_only, epoch, true).await {
                    Ok(job) => job,
                    Err(reason) => { error = Some(reason); break; }
                };
                plan.queue(&id, job.clone());
                ids.push(job);
            }
            if ids.is_empty() {
                return Ok(json!({"plan":plan, "status":"no_ready_research", "error":error}).to_string());
            }
            if let Err(error) = self.plan.save_plan(Some(plan.clone())).await {
                let mut jobs = self.jobs.lock().unwrap();
                for id in &ids { jobs.remove(id); }
                return Err(error);
            }
            return Ok(json!({"plan":plan,"wasm_agent_delegate_batch_v1":ids,"error":error}).to_string());
        }
        let id = args.get("id").and_then(Value::as_str).ok_or("Missing objective ID.")?;
        let evidence = args.get("evidence").and_then(Value::as_str);
        plan.edit(action, id, evidence)?;
        self.plan.save_plan(Some(plan.clone())).await?;
        Ok(json!({"plan":plan}).to_string())
    }

    pub fn available(&self) -> bool {
        self.depth < MAX_DEPTH
    }
    pub async fn enqueue(
        &self,
        prompt: &str,
        model: Option<&str>,
        structured: StructuredOutput,
        fs: Arc<dyn Fs>,
        epoch: u64,
    ) -> Result<String, String> {
        let id = self.enqueue_job(prompt, model, structured, fs, epoch, false).await?;
        Ok(serde_json::json!({"wasm_agent_delegate_v1":id,"status":"queued","delivery":"Goose delivers the child result before the next parent inference"}).to_string())
    }

    async fn enqueue_job(
        &self,
        prompt: &str,
        model: Option<&str>,
        structured: StructuredOutput,
        fs: Arc<dyn Fs>,
        epoch: u64,
        research: bool,
    ) -> Result<String, String> {
        structured.validate_contract()?;
        if !self.available() {
            return Err("已達子代理深度上限 2".into());
        }
        if prompt.trim().is_empty() || prompt.len() > 32 * 1024 {
            return Err("子任務需為 1–32 KiB".into());
        }
        let tools = self.tools.upgrade().ok_or("parent agent closed")?;
        let mut selection = self.selection();
        if let Some(model) = model {
            selection.model = Some(model.into());
        }
        if selection.model.is_none() {
            selection.model = Some(
                self.execution
                    .backend
                    .model_override()
                    .or_else(|| self.execution.backend.settings().map(|c| c.model))
                    .unwrap_or_else(|| self.default_model.clone()),
            );
        }
        selection.validate()?;
        let id = format!("s-{}", uuid::Uuid::new_v4().simple());
        let job = Job {
            id: id.clone(),
            prompt: prompt.into(),
            structured,
            selection: selection.clone(),
            fs: Arc::new(LeaseFs {
                parent: self.tools.clone(),
                epoch,
                inner: fs,
            }),
            mode: tools.mode(),
            approver: tools.approver(),
            gate: tools.gate(),
            plugins: tools.ui_tools(),
            research,
        };
        // Reserve synchronously before I/O: parallel delegate calls share the same cap.
        {
            let mut jobs = self.jobs.lock().unwrap();
            if jobs.len() >= MAX_JOBS {
                return Err("每個代理每回合最多建立 4 個子任務".into());
            }
            jobs.insert(id.clone(), job);
        }
        if let Err(e) = self
            .log
            .append(&[crate::Event::Delegation {
                child_id: id.clone(),
                parent_id: self.parent.clone(),
                state: "queued".into(),
                prompt: Some(prompt.into()),
                worker: selection,
            }])
            .await
        {
            self.jobs.lock().unwrap().remove(&id);
            return Err(e);
        }
        Ok(id)
    }
}

/// Revocation is checked at every I/O boundary, including while a child approval is pending.
struct LeaseFs {
    parent: Weak<FileTools>,
    epoch: u64,
    inner: Arc<dyn Fs>,
}
impl LeaseFs {
    fn check(&self) -> Result<(), String> {
        if self
            .parent
            .upgrade()
            .is_some_and(|p| p.policy_epoch() == self.epoch)
        {
            Ok(())
        } else {
            Err("主代理的工作區或權限已變更，子任務的工作區授權失效".into())
        }
    }
}
#[cfg_attr(not(target_arch = "wasm32"), async_trait)]
#[cfg_attr(target_arch="wasm32",async_trait(?Send))]
impl Fs for LeaseFs {
    async fn read_for_search(&self, path: &str, limit: usize) -> Result<Option<String>, String> {
        self.check()?;
        self.inner.read_for_search(path, limit).await
    }
    fn read_only(&self) -> bool {
        self.check().is_err() || self.inner.read_only()
    }
    async fn read(&self, p: &str) -> Result<Option<String>, String> {
        self.check()?;
        self.inner.read(p).await
    }
    async fn read_bytes(&self, p: &str) -> Result<Option<Vec<u8>>, String> {
        self.check()?;
        self.inner.read_bytes(p).await
    }
    async fn write(&self, p: &str, c: &str) -> Result<(), String> {
        self.check()?;
        self.inner.write(p, c).await
    }
    async fn write_bytes(&self, p: &str, c: &[u8]) -> Result<(), String> {
        self.check()?;
        self.inner.write_bytes(p, c).await
    }
    async fn list(&self, p: &str) -> Result<Vec<crate::Entry>, String> {
        self.check()?;
        self.inner.list(p).await
    }
    async fn delete(&self, p: &str) -> Result<(), String> {
        self.check()?;
        self.inner.delete(p).await
    }
}
struct ChildApprover {
    inner: Arc<dyn Approver>,
    id: String,
}
#[cfg_attr(not(target_arch = "wasm32"), async_trait)]
#[cfg_attr(target_arch="wasm32",async_trait(?Send))]
impl Approver for ChildApprover {
    async fn approve(&self, mut request: ApprovalRequest) -> Decision {
        // Structured approval cards do not display the audit summary.
        // Keep the closest child when nested approvers forward a request.
        if let Some(view) = request.presentation.as_object_mut() {
            view.entry("childSession")
                .or_insert_with(|| serde_json::Value::String(self.id.clone()));
        }
        request.summary = format!("{}{}", ui_i18n::f("auth.subagent_prefix", &[("model", self.id.clone())]), request.summary);
        self.inner.approve(request).await
    }
}

#[cfg_attr(not(target_arch = "wasm32"), async_trait)]
#[cfg_attr(target_arch="wasm32",async_trait(?Send))]
impl<S: MachineSession + MaybeSend + MaybeSync + 'static> SubagentRunner<S> for Delegations {
    fn requested_subagent_session_ids(&self, _: &S, message: &Message) -> Vec<String> {
        message
            .content
            .iter()
            .filter_map(|c| c.as_tool_response_text())
            .filter_map(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
            .flat_map(|v| {
                if let Some(id) = v["wasm_agent_delegate_v1"].as_str() {
                    return vec![id.to_owned()];
                }
                v["wasm_agent_delegate_batch_v1"].as_array().into_iter().flatten()
                    .filter_map(|id| id.as_str().map(str::to_owned)).collect()
            })
            .filter(|id| self.jobs.lock().unwrap().contains_key(id))
            .collect()
    }
    async fn start(
        &self,
        _: &S,
        id: &str,
        cancel: CancellationToken,
    ) -> OperationStream<'static, SubagentUpdate> {
        let job = self.jobs.lock().unwrap().get(id).cloned();
        let execution = self.execution.clone();
        let depth = self.depth + 1;
        let parent = self.parent.clone();
        let parent_log = self.log.clone();
        let plan = self.plan.clone();
        Box::pin(futures::stream::once(async move {
            let Some(job) = job else {
                return SubagentUpdate::Finished(SubagentOutcome::Failed(
                    "missing delegation".into(),
                ));
            };
            use crate::task_plan::Status;
            if let Err(error) = plan.record_plan_child(&job.id, Status::Running, None).await {
                return SubagentUpdate::Finished(SubagentOutcome::Failed(error));
            }
            let mut guard = ChildScopeGuard { host: job.plugins.clone(), id: job.id.clone() };
            let result = run_child(execution, depth, &parent, &job, &cancel).await;
            // Clean up after success, failure or cancellation. Only this job's runtimes.
            if let Some(host) = &job.plugins {
                if host.end_child(&job.id).await.is_ok() { guard.host = None; }
            }
            let outcome = match result {
                Ok(text) => SubagentOutcome::Completed(text),
                Err(_) if cancel.is_cancelled() => SubagentOutcome::Cancelled,
                Err(e) => SubagentOutcome::Failed(e),
            };
            let (status, output) = match &outcome {
                SubagentOutcome::Completed(text) => (Status::Review, Some(text.as_str())),
                SubagentOutcome::Failed(error) => (Status::Failed, Some(error.as_str())),
                SubagentOutcome::Cancelled => (Status::Cancelled, None),
            };
            if let Err(error) = plan.record_plan_child(&job.id, status, output).await {
                return SubagentUpdate::Finished(SubagentOutcome::Failed(error));
            }
            let state = match &outcome {
                SubagentOutcome::Completed(_) => "completed",
                SubagentOutcome::Cancelled => "cancelled",
                _ => "failed",
            };
            if let Err(e) = parent_log
                .append(&[crate::Event::Delegation {
                    child_id: job.id,
                    parent_id: parent,
                    state: state.into(),
                    prompt: None,
                    worker: job.selection,
                }])
                .await
            {
                return SubagentUpdate::Finished(SubagentOutcome::Failed(format!(
                    "子任務結束狀態存檔失敗：{e}"
                )));
            }
            SubagentUpdate::Finished(outcome)
        }))
    }
}
// A child may use installed operations through its own approval flow.
// Never pass through the host management, connector or editor interfaces.
// LeaseFs rechecks the parent workspace epoch even after an approval wait.
struct ChildScopeGuard {
    host: Option<Arc<dyn crate::UiTools>>,
    id: String,
}
impl Drop for ChildScopeGuard {
    fn drop(&mut self) {
        if let Some(host) = &self.host { host.abandon_child(&self.id); }
    }
}

struct ChildPlugins {
    id: String,
    lease: Arc<dyn Fs>,
    host: Arc<dyn crate::UiTools>,
}

fn installed_operation(tool: &crate::UiTool) -> bool {
    tool.name.starts_with("wasm_ui_")
        && !tool.name.starts_with("wasm_ui_plugin__")
        && !tool.name.starts_with("wasm_ui_text_editor__")
        && uuid::Uuid::parse_str(&tool.revision).is_ok()
}

#[cfg_attr(not(target_arch = "wasm32"), async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait(?Send))]
impl crate::UiTools for ChildPlugins {
    async fn list(&self) -> Result<Vec<crate::UiTool>, String> {
        if self.lease.read_only() {
            return Ok(Vec::new());
        }
        let mut tools = self.host.list().await?;
        tools.retain(installed_operation);
        Ok(tools)
    }

    async fn call(
        &self,
        tool: &crate::UiTool,
        args: &rmcp::model::JsonObject,
    ) -> Result<serde_json::Value, String> {
        if self.lease.read_only() || !installed_operation(tool) {
            return Err("ui.tools.unavailable".into());
        }
        self.host.call_child(&self.id, tool, args).await
    }

    // Nested children retain their own host-issued identity. Recheck every
    // ancestor lease and installed-operation filter on the way to the host.
    async fn call_child(&self, id: &str, tool: &crate::UiTool, args: &rmcp::model::JsonObject) -> Result<serde_json::Value, String> {
        if self.lease.read_only() || !installed_operation(tool) {
            return Err("ui.tools.unavailable".into());
        }
        self.host.call_child(id, tool, args).await
    }

    async fn end_child(&self, id: &str) -> Result<(), String> {
        self.host.end_child(id).await
    }
    fn abandon_child(&self, id: &str) {
        self.host.abandon_child(id);
    }
}

struct ResearchGate(Option<Arc<dyn crate::ToolGate>>);
impl crate::ToolGate for ResearchGate {
    fn check(&self, tool: &str, args: &serde_json::Value) -> Result<(), String> {
        if !matches!(tool, "read_file" | "file_info" | "list_dir" | "glob" | "grep" | "todo_read" | "list_skills" | "load_skill" | "run_javascript") {
            return Err("Plan research workers can only inspect the workspace.".into());
        }
        if let Some(parent) = &self.0 { parent.check(tool, args)?; }
        Ok(())
    }
}

async fn run_child(
    execution: Arc<Execution>,
    depth: usize,
    parent: &str,
    job: &Job,
    cancel: &CancellationToken,
) -> Result<String, String> {
    if cancel.is_cancelled() {
        return Err("cancelled".into());
    }
    {
        let _guard = execution.index_lock.lock().await;
        let sessions = crate::SessionStore::new(execution.store.clone(), execution.cipher.clone());
        let mut index = sessions.load().await?;
        let now = crate::index::now_ms();
        index.sessions.push(crate::SessionMeta {
            id: job.id.clone(),
            title: format!("子代理 · {}", crate::title_from(&job.prompt)),
            created_ms: now,
            updated_ms: now,
        });
        sessions.save(&index).await?;
    }
    let model = job.selection.model.as_deref().unwrap_or("auto");
    let (child, warning) = Agent::open_execution(
        execution,
        depth,
        job.selection.clone(),
        job.fs.clone(),
        model,
        &job.id,
    )
    .await;
    if let Some(warning) = warning {
        return Err(warning);
    }
    child.save_mode(job.mode).await.map_err(|e| e.to_string())?;
    if let Some(approver) = &job.approver {
        child.set_approver(Arc::new(ChildApprover {
            inner: approver.clone(),
            id: job.id.clone(),
        }));
    }
    if job.research {
        child.set_tool_gate(Arc::new(ResearchGate(job.gate.clone())));
    } else if let Some(gate) = &job.gate {
        child.set_tool_gate(gate.clone());
    }
    if !job.research && let Some(host) = &job.plugins {
        child.set_ui_tools(Arc::new(ChildPlugins {
            id: job.id.clone(),
            lease: job.fs.clone(),
            host: host.clone(),
        }));
    }
    child.record_origin(parent).await?;
    // Structured-output contract comes from the delegate tool arguments
    // (output_format/output_schema), never from sniffing prompt wording.
    // Validate the child reply instead of trusting a small model to
    // comply: one correction retry in the same child session naming the
    // exact violation; a still-invalid reply is returned marked invalid
    // so the lead never mistakes prose for a verdict.
    let mut prompt = job.prompt.clone();
    if job.structured.active() {
        prompt.push_str("\n\nOutput contract: reply with ONLY one JSON object, no prose, no markdown fence, no placeholder values such as \"a|b\".");
        if let Some(schema) = &job.structured.schema {
            prompt.push_str(&format!(" It must match this JSON schema: {schema}"));
        }
    }
    for attempt in 0..2 {
        let result = {
            let work = std::pin::pin!(child.send(&prompt));
            let stop = std::pin::pin!(cancel.cancelled());
            match futures::future::select(work, stop).await {
                futures::future::Either::Left((result, _)) => result,
                futures::future::Either::Right((_, work)) => {
                    child.cancel();
                    work.await
                }
            }
        };
        let text = result.map(|turn| turn.assistant).map_err(|e| e.to_string())?;
        if !job.structured.active() {
            return Ok(text);
        }
        match job.structured.check(&text) {
            Ok(()) => return Ok(text),
            Err(reason) if attempt == 0 => {
                prompt = format!(
                    "Your previous reply violated the output contract: {reason}. Reply with ONLY the JSON object requested in the original task, matching its schema exactly: no prose, no markdown fence, no placeholder values."
                );
                continue;
            }
            Err(reason) => {
                return Ok(serde_json::json!({
                    "structured_output_invalid": true,
                    "attempts": 2,
                    "reason": reason,
                    "raw": text,
                }).to_string());
            }
        }
    }
    unreachable!()
}

/// Parse exactly one JSON object (optionally fenced). Placeholder enum
/// copies such as "approve|conditional" are rejected: they are template
/// echoes, not decisions.
pub(crate) fn parse_json_object(text: &str) -> Result<serde_json::Value, String> {
    let trimmed = text.trim();
    let body = trimmed
        .strip_prefix("```json").or_else(|| trimmed.strip_prefix("```"))
        .and_then(|rest| rest.strip_suffix("```"))
        .map(str::trim)
        .unwrap_or(trimmed);
    let value: serde_json::Value = serde_json::from_str(body)
        .map_err(|_| "reply is not a single JSON object".to_string())?;
    let Some(object) = value.as_object() else {
        return Err("reply is not a JSON object".into());
    };
    if object.values().any(|v| {
        v.as_str().is_some_and(|s| s.contains('|') && s.split('|').count() > 1
            && s.chars().all(|c| c.is_ascii_alphanumeric() || "_|".contains(c)))
    }) {
        return Err("reply contains a placeholder value copied from the template".into());
    }
    Ok(value)
}

const SCHEMA_TYPES: [&str; 7] = ["object", "array", "string", "number", "integer", "boolean", "null"];

fn validate_schema_shape(schema: &serde_json::Value, depth: usize) -> Result<(), String> {
    if depth > 8 {
        return Err("delegate output_schema is nested too deeply".into());
    }
    let Some(object) = schema.as_object() else {
        return Err("delegate output_schema nodes must be objects".into());
    };
    if let Some(kind) = object.get("type") {
        let valid = match kind {
            serde_json::Value::String(s) => SCHEMA_TYPES.contains(&s.as_str()),
            serde_json::Value::Array(list) => !list.is_empty()
                && list.iter().all(|v| v.as_str().is_some_and(|s| SCHEMA_TYPES.contains(&s))),
            _ => false,
        };
        if !valid {
            return Err("delegate output_schema has an unsupported type".into());
        }
    }
    for key in ["properties", "items", "additionalProperties"] {
        if let Some(child) = object.get(key) {
            if key == "properties" {
                let Some(props) = child.as_object() else {
                    return Err("delegate output_schema properties must be an object".into());
                };
                for prop in props.values() {
                    validate_schema_shape(prop, depth + 1)?;
                }
            } else if child.is_object() {
                validate_schema_shape(child, depth + 1)?;
            }
        }
    }
    Ok(())
}

/// Bounded JSON-Schema subset: type (string or list), enum, const,
/// required, properties, additionalProperties:false, items, minItems/
/// maxItems, minLength/maxLength, minimum/maximum. Unknown keywords
/// (e.g. pattern) are ignored rather than silently enforced wrong.
fn validate_against_schema(
    value: &serde_json::Value,
    schema: &serde_json::Value,
    path: &str,
) -> Result<(), String> {
    let Some(schema) = schema.as_object() else { return Ok(()) };
    if let Some(expected) = schema.get("const") {
        if value != expected {
            return Err(format!("{path} must equal {expected}"));
        }
    }
    if let Some(options) = schema.get("enum").and_then(|v| v.as_array()) {
        if !options.contains(value) {
            return Err(format!("{path} is not one of the allowed values {options:?}"));
        }
    }
    let type_matches = |kind: &str| match kind {
        "object" => value.is_object(),
        "array" => value.is_array(),
        "string" => value.is_string(),
        "number" => value.is_number(),
        "integer" => value.as_i64().is_some() || value.as_u64().is_some(),
        "boolean" => value.is_boolean(),
        "null" => value.is_null(),
        _ => false,
    };
    match schema.get("type") {
        Some(serde_json::Value::String(kind)) if !type_matches(kind) => {
            return Err(format!("{path} must be of type {kind}"));
        }
        Some(serde_json::Value::Array(kinds))
            if !kinds.iter().filter_map(|v| v.as_str()).any(type_matches) =>
        {
            return Err(format!("{path} has the wrong type"));
        }
        _ => {}
    }
    if let Some(text) = value.as_str() {
        if let Some(min) = schema.get("minLength").and_then(|v| v.as_u64()) {
            if (text.chars().count() as u64) < min {
                return Err(format!("{path} is shorter than minLength {min}"));
            }
        }
        if let Some(max) = schema.get("maxLength").and_then(|v| v.as_u64()) {
            if (text.chars().count() as u64) > max {
                return Err(format!("{path} exceeds maxLength {max}"));
            }
        }
    }
    if let Some(number) = value.as_f64() {
        if let Some(min) = schema.get("minimum").and_then(|v| v.as_f64()) {
            if number < min {
                return Err(format!("{path} is below minimum {min}"));
            }
        }
        if let Some(max) = schema.get("maximum").and_then(|v| v.as_f64()) {
            if number > max {
                return Err(format!("{path} exceeds maximum {max}"));
            }
        }
    }
    if let Some(items) = value.as_array() {
        if let Some(min) = schema.get("minItems").and_then(|v| v.as_u64()) {
            if (items.len() as u64) < min {
                return Err(format!("{path} has fewer than minItems {min}"));
            }
        }
        if let Some(max) = schema.get("maxItems").and_then(|v| v.as_u64()) {
            if (items.len() as u64) > max {
                return Err(format!("{path} exceeds maxItems {max}"));
            }
        }
        if let Some(item_schema) = schema.get("items") {
            for (index, item) in items.iter().enumerate() {
                validate_against_schema(item, item_schema, &format!("{path}[{index}]"))?;
            }
        }
    }
    if let Some(object) = value.as_object() {
        if let Some(required) = schema.get("required").and_then(|v| v.as_array()) {
            for key in required.iter().filter_map(|v| v.as_str()) {
                if !object.contains_key(key) {
                    return Err(format!("{path} is missing required field \"{key}\""));
                }
            }
        }
        if let Some(properties) = schema.get("properties").and_then(|v| v.as_object()) {
            for (key, prop_schema) in properties {
                if let Some(prop) = object.get(key) {
                    validate_against_schema(prop, prop_schema, &format!("{path}.{key}"))?;
                }
            }
            if schema.get("additionalProperties") == Some(&serde_json::Value::Bool(false)) {
                for key in object.keys() {
                    if !properties.contains_key(key) {
                        return Err(format!("{path} has unexpected field \"{key}\""));
                    }
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Event, MemFs, MemoryStore, SessionStore, log::test_support::FakeCipher};
    use serde_json::{Value, json};
    use std::sync::atomic::AtomicBool;
    #[tokio::test]
    async fn plugin_identity_is_job_bound_and_nested_jobs_do_not_collapse_into_parent() {
        use crate::{UiTool, UiTools};
        struct IdentityHost;
        #[async_trait]
        impl UiTools for IdentityHost {
            async fn list(&self) -> Result<Vec<UiTool>, String> { Ok(vec![]) }
            async fn call(&self, _: &UiTool, _: &rmcp::model::JsonObject) -> Result<Value, String> {
                Ok(json!("foreground"))
            }
            async fn call_child(&self, id: &str, _: &UiTool, _: &rmcp::model::JsonObject) -> Result<Value, String> {
                Ok(json!(id))
            }
        }
        let tool = UiTool { name:"wasm_ui_counter__tick".into(), description:String::new(),
            revision:uuid::Uuid::new_v4().to_string(), input_schema:Default::default() };
        let lease: Arc<dyn Fs> = Arc::new(MemFs::default());
        let root: Arc<dyn UiTools> = Arc::new(IdentityHost);
        let child = Arc::new(ChildPlugins { id:"child-A".into(), host:root.clone(), lease:lease.clone() });
        let nested = ChildPlugins { id:"grandchild-B".into(), host:child.clone(), lease };
        let args = json!({"childSession":"s-ffffffffffffffffffffffffffffffff"}).as_object().unwrap().clone();
        assert_eq!(root.call(&tool,&args).await.unwrap(), json!("foreground"));
        assert_eq!(child.call(&tool,&args).await.unwrap(), json!("child-A"));
        assert_eq!(nested.call(&tool,&args).await.unwrap(), json!("grandchild-B"));
        let management=UiTool {name:"wasm_ui_plugin__send_file".into(), ..tool};
        assert!(nested.call(&management,&args).await.is_err());
    }
    struct Mock {
        seen: Mutex<Vec<Value>>,
        child_started: Arc<AtomicBool>,
        child_dropped: Arc<AtomicBool>,
        wait: bool,
    }
    struct Dropped(Arc<AtomicBool>);
    impl Drop for Dropped {
        fn drop(&mut self) {
            self.0.store(true, Ordering::SeqCst);
        }
    }
    fn stream(tool: Option<(&str, Value)>, text: &str) -> crate::LineStream {
        let mut events = vec![
            json!({"type":"message_start","message":{"id":"m","type":"message","role":"assistant","model":"m","content":[],"usage":{"input_tokens":1,"output_tokens":0}}}),
        ];
        if let Some((name, args)) = tool {
            events.push(json!({"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tool_1","name":name,"input":{}}}));
            events.push(json!({"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":args.to_string()}}));
        } else {
            events.push(json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}));
            events.push(json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":text}}));
        }
        events.extend([json!({"type":"content_block_stop","index":0}),json!({"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}),json!({"type":"message_stop"})]);
        Box::pin(futures::stream::iter(
            events
                .into_iter()
                .flat_map(|e| [Ok(format!("data: {e}")), Ok(String::new())]),
        ))
    }
    #[async_trait]
    impl ModelBackend for Mock {
        fn kind(&self) -> llm::ProviderKind {
            llm::ProviderKind::Anthropic
        }
        async fn open(&self, b: &Value) -> Result<crate::LineStream, String> {
            self.seen.lock().unwrap().push(b.clone());
            if b["model"] == "worker-test" {
                self.child_started.store(true, Ordering::SeqCst);
                if self.wait {
                    let _drop = Dropped(self.child_dropped.clone());
                    futures::future::pending::<()>().await;
                }
                let messages = b["messages"].as_array().unwrap();
                if messages.last().unwrap()["content"]
                    .as_array()
                    .is_some_and(|a| a.iter().any(|c| c["type"] == "tool_result"))
                {
                    return Ok(stream(None, "worker completed after tool"));
                }
                return Ok(stream(
                    Some((
                        "write_file",
                        json!({"path":"child.txt","content":"child content"}),
                    )),
                    "",
                ));
            }
            if b["messages"]
                .as_array()
                .and_then(|a| a.last())
                .and_then(|m| m["content"].as_array())
                .is_some_and(|a| a.iter().any(|c| c["type"] == "tool_result"))
            {
                return Ok(stream(None, "lead saw tool refused"));
            }
            let body = b["messages"].to_string();
            if body.contains("Subagent ") {
                Ok(stream(None, "lead merged worker result"))
            } else {
                Ok(stream(
                    Some(("delegate", json!({"task":"write a child file"}))),
                    "",
                ))
            }
        }
    }
    async fn setup(wait: bool) -> (Agent, Arc<Mock>, Arc<MemoryStore>, Arc<MemFs>) {
        let backend = Arc::new(Mock {
            seen: Mutex::new(vec![]),
            child_started: Arc::new(AtomicBool::new(false)),
            child_dropped: Arc::new(AtomicBool::new(false)),
            wait,
        });
        let store = Arc::new(MemoryStore::default());
        let fs = Arc::new(MemFs::default());
        let sessions = SessionStore::new(store.clone(), Arc::new(FakeCipher));
        let mut idx = sessions.load().await.unwrap();
        let id = sessions.create(&mut idx).await.unwrap();
        let (agent, warn) = Agent::open(
            backend.clone(),
            Arc::new(FakeCipher),
            store.clone(),
            fs.clone(),
            "lead-test",
            &id,
        )
        .await;
        assert!(warn.is_none());
        agent.save_mode(GooseMode::Auto).await.unwrap();
        agent
            .save_worker_selection(WorkerSelection {
                model: Some("worker-test".into()),
                reasoning_effort: None,
            })
            .await
            .unwrap();
        (agent, backend, store, fs)
    }
    #[test]
    fn structured_output_flag_and_schema_validation() {
        let plain = StructuredOutput::default();
        assert!(!plain.active());
        let verdict = StructuredOutput {
            json: true,
            schema: Some(json!({
                "type": "object",
                "required": ["role", "vote", "evidence_ids"],
                "additionalProperties": false,
                "properties": {
                    "role": {"type": "string", "minLength": 1},
                    "vote": {"type": "string",
                        "enum": ["approve", "conditional", "reject", "insufficient_data"]},
                    "evidence_ids": {"type": "array", "minItems": 1, "maxItems": 3,
                        "items": {"type": "string"}}
                }
            })),
        };
        verdict.validate_contract().unwrap();
        assert!(verdict.check(
            "{\"role\":\"procurement\",\"vote\":\"approve\",\"evidence_ids\":[\"EV-1\"]}"
        ).is_ok());
        for bad in [
            "{\"role\":\"x\",\"vote\":\"approve|conditional|reject\",\"evidence_ids\":[\"EV-1\"]}",
            "Based on the conversation history, summary follows.",
            "{\"role\":\"x\",\"vote\":\"approve\",\"evidence_ids\":[\"EV-1\"]} extra prose",
            "{\"role\":\"x\",\"vote\":\"maybe\",\"evidence_ids\":[\"EV-1\"]}",
            "{\"role\":\"x\",\"vote\":\"approve\"}",
            "{\"role\":\"x\",\"vote\":\"approve\",\"evidence_ids\":[]}",
            "{\"role\":\"x\",\"vote\":\"approve\",\"evidence_ids\":[\"EV-1\"],\"extra\":1}",
        ] {
            assert!(verdict.check(bad).is_err(), "must reject: {bad}");
        }
        assert!(StructuredOutput { json: true, schema: Some(json!("nope")) }
            .validate_contract().is_err());
        assert!(StructuredOutput { json: true, schema: Some(json!({"type": "funky"})) }
            .validate_contract().is_err());
    }
    #[tokio::test]
    async fn native_goose_subagent_returns_result_with_separate_history_and_model() {
        let (agent, backend, store, fs) = setup(false).await;
        let turn = agent.send("parent private request").await.unwrap();
        assert_eq!(turn.assistant, "lead merged worker result");
        assert_eq!(
            fs.read("child.txt").await.unwrap().unwrap(),
            "child content"
        );
        let seen = backend.seen.lock().unwrap().clone();
        assert_eq!(
            seen.iter()
                .map(|v| v["model"].as_str().unwrap())
                .collect::<Vec<_>>(),
            vec!["lead-test", "worker-test", "worker-test", "lead-test"]
        );
        assert!(
            !seen[1]["messages"]
                .to_string()
                .contains("parent private request")
        );
        let index = SessionStore::new(store.clone(), Arc::new(FakeCipher))
            .load()
            .await
            .unwrap();
        assert_eq!(index.active.as_deref(), Some(agent.id()));
        assert_eq!(index.sessions.len(), 2);
        let child = index.sessions.iter().find(|m| m.id != agent.id()).unwrap();
        let child_log = SessionLog::new(store.clone(), Arc::new(FakeCipher), &child.id)
            .load()
            .await
            .unwrap();
        assert!(
            child_log
                .iter()
                .any(|e| matches!(e,Event::DelegationOrigin {parent_id} if parent_id==agent.id()))
        );
        assert!(!crate::event::replay(&child_log).messages().is_empty());
        let parent_log = SessionLog::new(store.clone(), Arc::new(FakeCipher), agent.id())
            .load()
            .await
            .unwrap();
        assert!(
            parent_log
                .iter()
                .any(|e| matches!(e,Event::Delegation {state,..} if state=="completed"))
        );
        assert_eq!(
            agent.transcript().len(),
            2,
            "Goose hidden outcome is not shown as a fake user message"
        );
        let (reopened, warn) = Agent::open(
            backend,
            Arc::new(FakeCipher),
            store,
            fs,
            "lead-test",
            agent.id(),
        )
        .await;
        assert!(warn.is_none());
        assert_eq!(
            reopened.worker_selection().model.as_deref(),
            Some("worker-test")
        );
        reopened.clear().await.unwrap();
        assert_eq!(
            reopened.worker_selection().model.as_deref(),
            Some("worker-test")
        );
    }
    #[tokio::test]
    async fn plan_parent_cancel_marks_both_overlapping_workers_and_reopens() {
        struct Planned {
            step: AtomicUsize,
            active: AtomicUsize,
            both_started: tokio::sync::Notify,
            dropped: Arc<AtomicUsize>,
        }
        struct ChildDrop(Arc<AtomicUsize>);
        impl Drop for ChildDrop {
            fn drop(&mut self) { self.0.fetch_add(1, Ordering::SeqCst); }
        }
        #[async_trait]
        impl ModelBackend for Planned {
            fn kind(&self) -> llm::ProviderKind { llm::ProviderKind::Anthropic }
            async fn open(&self, request: &Value) -> Result<crate::LineStream, String> {
                if request.to_string().contains("Research this objective using read-only workspace tools")
                    && !request.to_string().contains("Check those two files in parallel")
                {
                    if self.active.fetch_add(1, Ordering::SeqCst) == 1 { self.both_started.notify_one(); }
                    let guard = ChildDrop(self.dropped.clone());
                    return Ok(Box::pin(futures::stream::once(async move {
                        let _guard = guard;
                        futures::future::pending().await
                    })));
                }
                let step = self.step.fetch_add(1, Ordering::SeqCst);
                let args = match step {
                    0 => json!({"action":"create","title":"Cancellation fixture","items":[
                        {"id":"one","goal":"Inspect file A","accept":"Report facts","execution":"research"},
                        {"id":"two","goal":"Inspect file B","accept":"Report facts","execution":"research"}
                    ]}),
                    1 => json!({"action":"dispatch"}),
                    _ => panic!("the lead should be waiting for children"),
                };
                use futures::StreamExt;
                Ok(Box::pin(stream(Some(("task_plan", args)), "").map(move |line|
                    line.map(|line| line.replace("tool_1", &format!("plan-step-{step}"))))))
            }
        }
        let backend = Arc::new(Planned {
            step: AtomicUsize::new(0), active: AtomicUsize::new(0),
            both_started: tokio::sync::Notify::new(), dropped: Arc::new(AtomicUsize::new(0)),
        });
        let store = Arc::new(MemoryStore::default());
        let fs = Arc::new(MemFs::default());
        let (agent, _) = Agent::open(backend.clone(), Arc::new(FakeCipher), store.clone(), fs.clone(), "m", "plan-cancel").await;
        agent.set_mode(GooseMode::Auto);
        let cancel_after_dispatch = async {
            tokio::time::timeout(std::time::Duration::from_secs(5), backend.both_started.notified()).await.unwrap();
            agent.cancel();
        };
        let (result, ()) = tokio::join!(agent.send("Check those two files in parallel."), cancel_after_dispatch);
        assert!(result.unwrap_err().downcast_ref::<crate::TurnCancelled>().is_some());
        assert_eq!(backend.dropped.load(Ordering::SeqCst), 2);
        let (reopened, warning) = Agent::open(backend, Arc::new(FakeCipher), store, fs, "m", "plan-cancel").await;
        assert!(warning.is_none());
        let plan = serde_json::to_value(reopened.task_plan()).unwrap();
        for item in plan["items"].as_array().unwrap() {
            assert_eq!(item["status"], "cancelled");
            assert!(item["child_session"].as_str().is_some());
        }
    }

    #[tokio::test]
    async fn readonly_parent_cannot_be_bypassed_by_child_auto_mode() {
        let (agent, _, _, fs) = setup(false).await;
        agent.save_read_only(true).await.unwrap();
        agent.send("delegate readonly").await.unwrap();
        assert!(fs.files.lock().unwrap().is_empty());
    }
    #[tokio::test]
    async fn cancelling_parent_drops_child_network_and_keeps_committed_child_log() {
        let (agent, backend, store, _) = setup(true).await;
        let (result, ()) = futures::join!(agent.send("cancel child"), async {
            while !backend.child_started.load(Ordering::SeqCst) {
                tokio::task::yield_now().await;
            }
            assert!(agent.cancel());
        });
        assert!(
            result
                .unwrap_err()
                .downcast_ref::<crate::TurnCancelled>()
                .is_some()
        );
        assert!(backend.child_dropped.load(Ordering::SeqCst));
        let index = SessionStore::new(store.clone(), Arc::new(FakeCipher))
            .load()
            .await
            .unwrap();
        let child = index.sessions.iter().find(|m| m.id != agent.id()).unwrap();
        let child_log = SessionLog::new(store, Arc::new(FakeCipher), &child.id)
            .load()
            .await
            .unwrap();
        assert!(!crate::event::replay(&child_log).messages().is_empty());
    }
    struct AskRecorder {
        asked: Mutex<Vec<ApprovalRequest>>,
    }
    #[async_trait]
    impl Approver for AskRecorder {
        async fn approve(&self, request: ApprovalRequest) -> Decision {
            let decision = if request.tool == "delegate" {
                Decision::AllowOnce
            } else {
                Decision::Deny
            };
            self.asked.lock().unwrap().push(request);
            decision
        }
    }
    #[tokio::test]
    async fn approval_to_delegate_does_not_grant_child_write_permission() {
        let (agent, _, _, fs) = setup(false).await;
        agent.save_mode(GooseMode::SmartApprove).await.unwrap();
        let approver = Arc::new(AskRecorder {
            asked: Mutex::new(vec![]),
        });
        agent.set_approver(approver.clone());
        agent
            .send("delegate, but ask separately for writes")
            .await
            .unwrap();
        let asked = approver.asked.lock().unwrap();
        assert_eq!(asked.len(), 2);
        assert_eq!(asked[0].tool, "delegate");
        assert_eq!(asked[1].tool, "write_file");
        assert!(asked[1].summary.contains("子代理"));
        assert!(asked[0].presentation.get("childSession").is_none());
        let owner = asked[1].presentation["childSession"].as_str().unwrap();
        assert!(owner.starts_with("s-") && asked[1].summary.contains(owner));
        assert!(fs.files.lock().unwrap().is_empty());
    }
    struct SwitchOnChild {
        agent: Weak<Agent>,
        replacement: Arc<MemFs>,
    }
    #[async_trait]
    impl Approver for SwitchOnChild {
        async fn approve(&self, request: ApprovalRequest) -> Decision {
            if request.tool != "delegate" {
                self.agent
                    .upgrade()
                    .unwrap()
                    .set_workspace(self.replacement.clone());
            }
            Decision::AllowOnce
        }
    }
    #[tokio::test]
    async fn changing_parent_workspace_revokes_pending_child_io() {
        let (agent, _, _, fs) = setup(false).await;
        let agent = Arc::new(agent);
        let other = Arc::new(MemFs::default());
        agent.save_mode(GooseMode::SmartApprove).await.unwrap();
        agent.set_approver(Arc::new(SwitchOnChild {
            agent: Arc::downgrade(&agent),
            replacement: other.clone(),
        }));
        agent
            .send("switch while child waits for approval")
            .await
            .unwrap();
        assert!(fs.files.lock().unwrap().is_empty());
        assert!(other.files.lock().unwrap().is_empty());
    }
    struct RecursiveMock;
    #[async_trait]
    impl ModelBackend for RecursiveMock {
        fn kind(&self) -> llm::ProviderKind {
            llm::ProviderKind::Anthropic
        }
        async fn open(&self, b: &Value) -> Result<crate::LineStream, String> {
            if b["messages"].to_string().contains("Subagent ") {
                return Ok(stream(None, "merged"));
            }
            if b["tools"]
                .as_array()
                .is_some_and(|a| a.iter().any(|t| t["name"] == "delegate"))
            {
                Ok(stream(
                    Some(("delegate", json!({"task":"nested task"}))),
                    "",
                ))
            } else {
                Ok(stream(None, "leaf"))
            }
        }
    }
    #[tokio::test]
    async fn nested_delegation_stops_at_depth_two() {
        let store = Arc::new(MemoryStore::default());
        let sessions = SessionStore::new(store.clone(), Arc::new(FakeCipher));
        let mut idx = sessions.load().await.unwrap();
        let id = sessions.create(&mut idx).await.unwrap();
        let (agent, _) = Agent::open(
            Arc::new(RecursiveMock),
            Arc::new(FakeCipher),
            store,
            Arc::new(MemFs::default()),
            "lead",
            &id,
        )
        .await;
        agent.save_mode(GooseMode::Auto).await.unwrap();
        assert_eq!(
            agent.send("recursive task").await.unwrap().assistant,
            "merged"
        );
        assert_eq!(sessions.load().await.unwrap().sessions.len(), 3);
    }

    #[tokio::test]
    async fn shared_budget_applies_across_distinct_worker_backends() {
        let (_, backend, store, _) = setup(false).await;
        let execution = Execution::new(backend.clone(), store, Arc::new(FakeCipher));
        execution.remaining.store(1, Ordering::SeqCst);
        let a = execution.backend(Default::default());
        let b = execution.backend(WorkerSelection {
            model: Some("other".into()),
            reasoning_effort: None,
        });
        drop(
            a.open(&json!({"model":"lead-test","messages":[]}))
                .await
                .unwrap(),
        );
        assert!(
            b.open(&json!({"model":"lead-test","messages":[]}))
                .await
                .err()
                .unwrap()
                .contains("80")
        );
        assert_eq!(backend.seen.lock().unwrap().len(), 1);
    }
}
