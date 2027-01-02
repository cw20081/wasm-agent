//! ACP v1 wire types plus negotiated browser-host extensions. No agent engine or UI.
pub use agent_client_protocol_schema::v1 as acp;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
pub const RESOURCE_NOT_FOUND: i32 = -32002;
pub const EXT: &str = "_wasm_agent/";
#[cfg(any(target_arch = "wasm32", test))]
mod inflight;
#[cfg(target_arch = "wasm32")]
pub mod peer;
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(untagged)]
pub enum Id {
    String(String),
    Number(i64),
}
impl Id {
    pub fn key(&self) -> String {
        serde_json::to_string(self).unwrap()
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RpcError {
    pub code: i32,
    pub message: String,
}
impl RpcError {
    pub fn cancelled() -> Self { Self { code: -32800, message: "cancelled".into() } }
    pub fn invalid(message: impl Into<String>) -> Self {
        Self {
            code: -32602,
            message: message.into(),
        }
    }
    pub fn internal(message: impl Into<String>) -> Self {
        Self {
            code: -32603,
            message: message.into(),
        }
    }
    pub fn method() -> Self {
        Self {
            code: -32601,
            message: "Method not found".into(),
        }
    }
}
impl From<String> for RpcError {
    fn from(s: String) -> Self {
        Self::internal(s)
    }
}
impl std::fmt::Display for RpcError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}
impl std::error::Error for RpcError {}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct SessionRow {
    #[serde(default)]
    pub backend: String,
    #[serde(default)]
    pub cwd: String,
    pub id: String,
    pub title: String,
    pub active: bool,
    #[serde(default)]
    pub untitled: bool,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Detail {
    pub id: String,
    pub title: String,
    pub body: String,
    pub status: String,
    pub kind: String,
    #[serde(default)]
    pub input: Option<String>,
    #[serde(default)]
    pub output: Option<String>,
    /// Transcript index of the assistant reply this detail belongs to;
    /// `None` while that reply has not landed yet.
    #[serde(default)]
    pub message: Option<usize>,
}
impl Detail {
    pub fn route(step: &Value) -> Option<Self> {
        let phase = step["phase"].as_str()?;
        let outcome = step["outcome"].as_str()?;
        let source = step["source"].as_str().unwrap_or_default();
        let body = match step["confidence"].as_f64() {
            Some(probability) => format!("{source} · {:.0}%", probability * 100.0),
            None => source.to_owned(),
        };
        Some(Self {
            id: step["id"].as_str()?.into(),
            title: format!("ui.system_one.phase.{phase}"),
            body,
            status: format!("ui.system_one.outcome.{outcome}"),
            kind: "route".into(),
            ..Default::default()
        })
    }
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct ContextUsage {
    pub estimate: usize,
    pub estimated_input_tokens: Option<usize>,
    pub threshold: usize,
    pub limit: usize,
    pub percent: usize,
    pub last_model: Option<String>,
    pub last_input: Option<i64>,
    pub last_output: Option<i64>,
}

/// Optional metadata from the local Designer, never an access grant.
/// The unique plan filename also identifies this particular revision.
#[derive(Deserialize)]
pub struct DesignRequest {
    destination: String,
    plan: String,
}
impl DesignRequest {
    pub fn plan(&self) -> Option<&str> {
        let id = |s: &str| s.len() == 32 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
        let folder = self.destination.strip_prefix("app/")?.strip_suffix("/APP.md")?;
        let revision = self.plan.strip_prefix(&format!("app/{folder}/DESIGN-"))?.strip_suffix(".md")?;
        (id(folder) && id(revision)).then_some(&self.plan)
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Snapshot {
    #[serde(default)]
    pub remote_connected: bool,
    #[serde(default)]
    pub remote_can_delete: bool,
    #[serde(default)]
    pub sessions_has_more: bool,
    #[serde(default)]
    pub sessions_loading: bool,
    #[serde(default)]
    pub history_has_more: bool,
    #[serde(default)]
    pub history_limit: usize,
    #[serde(default)]
    pub backend: String,
    #[serde(default)]
    pub cwd: String,
    #[serde(default)]
    pub running: bool,
    #[serde(default)]
    pub modes: Vec<Value>,
    #[serde(default)]
    pub models: Value,
    #[serde(default)]
    pub commands: Vec<Value>,
    pub active: String,
    pub sessions: Vec<SessionRow>,
    pub transcript: Vec<(bool, String)>,
    #[serde(default)]
    pub transcript_systems: Vec<Option<String>>,
    #[serde(default)]
    pub transcript_design_plans: Vec<Option<String>>,
    #[serde(default)]
    pub live_design_plan: Option<String>,
    #[serde(default)]
    pub details: Vec<Detail>,
    #[serde(default)]
    pub turn_details_start: usize,
    #[serde(default)]
    pub task_plan: Value,
    #[serde(default)]
    pub context_usage: Option<ContextUsage>,
    pub mode: String,
    pub read_only: bool,
    #[serde(default)]
    pub local_read_only: bool,
    pub warning: Option<String>,
}
/// Hide a verified handoff receipt marker in UI labels; keep the raw native title in state.
pub fn remote_title(title: &str) -> &str {
    if let Some(rest) = title.strip_prefix("[wasm:") {
        if let Some((hash, name)) = rest.split_once("] ") {
            if hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()) {
                return name;
            }
        }
    }
    title
}
pub fn checked_frame(text: &str) -> Result<Value, RpcError> {
    if text.len() > 32 * 1024 * 1024 {
        return Err(RpcError::invalid("RPC frame exceeds 32 MiB"));
    }
    let v: Value = serde_json::from_str(text).map_err(|_| RpcError {
        code: -32700,
        message: "Parse error".into(),
    })?;
    if v.get("jsonrpc") != Some(&json!("2.0")) || !v.is_object() {
        return Err(RpcError::invalid("JSON-RPC 2.0 object required"));
    }
    if let Some(id) = v.get("id") {
        serde_json::from_value::<Id>(id.clone())
            .map_err(|_| RpcError::invalid("invalid request id"))?;
    }
    if v.get("method").is_some() {
        if !v["method"].is_string() || v.get("result").is_some() || v.get("error").is_some() {
            return Err(RpcError::invalid("invalid request envelope"));
        }
    } else if v.get("id").is_none() || v.get("result").is_some() == v.get("error").is_some() {
        return Err(RpcError::invalid("invalid response envelope"));
    }
    Ok(v)
}
pub fn workspace_path(path: &str) -> Result<String, RpcError> {
    let path = path
        .strip_prefix("/workspace/")
        .or_else(|| (path == "/workspace").then_some(""))
        .ok_or_else(|| RpcError::invalid("path must be under /workspace"))?;
    if path.contains(['\\', '\0']) || path.split('/').any(|s| s == "..") {
        return Err(RpcError::invalid("invalid workspace path"));
    }
    Ok(path
        .split('/')
        .filter(|s| !s.is_empty() && *s != ".")
        .collect::<Vec<_>>()
        .join("/"))
}
pub fn storage_key(key: &str) -> bool {
    if key == "index" || key == "state/memory/v1" || key == "session-export/v1" {
        return true;
    }
    let mut parts = key.split('/');
    if parts.next() != Some("sessions") {
        return false;
    }
    let Some(id) = parts.next() else { return false };
    if id.is_empty() || id.len() > 80 || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        return false;
    }
    let rest: Vec<_> = parts.collect();
    matches!(rest.as_slice(), ["manifest"] | ["objects", _] | ["seg", _])
        && rest
            .iter()
            .all(|p| !p.is_empty() && *p != ".." && !p.contains(['\\', '\0']))
}
pub fn initialize_response() -> Value {
    json!({"protocolVersion":1,"agentInfo":{"name":"wasm-agent","version":"0.1.0"},"agentCapabilities":{"loadSession":true,"promptCapabilities":{"image":false,"audio":false,"embeddedContext":false},"_meta":{"wasm-agent/browser-host":1}},"authMethods":[]})
}
pub fn mode(mode: &str) -> Result<(), RpcError> {
    if ["auto", "approve", "smart", "review", "chat"].contains(&mode) {
        Ok(())
    } else {
        Err(RpcError::invalid("invalid session mode"))
    }
}
#[cfg(test)]
mod tests {
    #[test]
    fn design_revision_must_belong_to_this_destination() {
        let folder = "a".repeat(32);
        let revision = "b".repeat(32);
        let plan = format!("app/{folder}/DESIGN-{revision}.md");
        let mut request = super::DesignRequest {
            destination: format!("app/{folder}/APP.md"), plan: plan.clone(),
        };
        assert_eq!(request.plan(), Some(plan.as_str()));
        for bad in [plan.replace(&folder, &revision), plan.replace(&revision, "../x"),
            plan.replace(&folder, "other"), format!("{plan}.old")] {
            request.plan = bad;
            assert!(request.plan().is_none());
        }
    }

    use super::*;
    #[test]
    fn handoff_marker_is_presentation_only() {
        let title = format!("[wasm:{}] 設定", "a".repeat(64));
        assert_eq!(remote_title(&title), "設定");
        assert_eq!(
            remote_title("[wasm:user] user title"),
            "[wasm:user] user title"
        );
    }
    #[test]
    fn acp_messages_use_official_schema() {
        serde_json::from_value::<acp::InitializeResponse>(initialize_response()).unwrap();
        serde_json::from_value::<acp::PromptRequest>(
            json!({"sessionId":"s-test","prompt":[{"type":"text","text":"hello"}]}),
        )
        .unwrap();
        serde_json::from_value::<acp::SessionNotification>(json!({"sessionId":"s-test","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"delta"}}})).unwrap();
    }
    #[test]
    fn acp_permissions_and_files_use_standard_shapes() {
        serde_json::from_value::<acp::RequestPermissionRequest>(json!({"sessionId":"s-test","toolCall":{"toolCallId":"call-1","title":"write","status":"pending"},"options":[{"optionId":"once","name":"Allow","kind":"allow_once"}]})).unwrap();
        serde_json::from_value::<acp::RequestPermissionResponse>(
            json!({"outcome":{"outcome":"selected","optionId":"once"}}),
        )
        .unwrap();
        serde_json::from_value::<acp::ReadTextFileRequest>(json!({"sessionId":"s-test","path":"/workspace/AGENTS.md","_meta":{"wasm_agent":{"generation":1}}})).unwrap();
        serde_json::from_value::<acp::ReadTextFileResponse>(json!({"content":"text"})).unwrap();
        serde_json::from_value::<acp::SessionNotification>(json!({"sessionId":"s-test","update":{"sessionUpdate":"current_mode_update","currentModeId":"smart"}})).unwrap();
    }
    #[test]
    fn boundaries_reject_credential_labels_and_path_escapes() {
        for p in ["/etc/passwd", "/workspace/../key", "/workspace/a\\b"] {
            assert!(workspace_path(p).is_err());
        }
        assert_eq!(
            workspace_path("/workspace/src/main.rs").unwrap(),
            "src/main.rs"
        );
        for k in [
            "api_key",
            "remote_goose",
            "remote_registry",
            "provider/default/key",
            "../index",
            "sessions/../manifest",
            "sessions/a/objects/../key",
        ] {
            assert!(!storage_key(k));
        }
        assert!(storage_key("sessions/s-a/objects/abc"));
    }
    #[test]
    fn jsonrpc_rejects_ambiguous_or_invalid_frames() {
        for s in [
            r#"{"jsonrpc":"1.0","method":"x"}"#,
            r#"{"jsonrpc":"2.0","id":true,"result":null}"#,
            r#"{"jsonrpc":"2.0","id":1,"result":null,"error":{}}"#,
        ] {
            assert!(checked_frame(s).is_err());
        }
        assert!(checked_frame(r#"{"jsonrpc":"2.0","id":"1","result":null}"#).is_ok());
    }
}

pub mod hooks;
