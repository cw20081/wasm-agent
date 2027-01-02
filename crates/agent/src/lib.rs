//! # agent
//!
//! goose's GDK state machine (`goose-agent`) driving a conversation, with the model reached
//! through a [`ModelBackend`] (in the browser: our [`broker`], so the API key never reaches the
//! agent loop). Everything here is single-threaded-friendly: on wasm32 no `Send` is required.
//!
//! Streaming, file tools, encrypted audit/preferences, hints, skills and Goose compaction run
//! through the same state machine. Goose SubagentOperation runs independent child sessions
//! with broker-backed model routing. Remote MCP and dedicated Worker transport remain pending.

pub mod archive;
mod backend;
pub mod browser;
mod capabilities;
pub mod command;
mod context;
mod delegation;
pub mod document;
pub use delegation::WorkerSelection;
mod event;
mod fs;
pub mod hints;
pub mod knowledge;
mod index;
mod log;
pub mod mcp;
pub mod optimize;
mod provider;
mod system_one;
mod task_plan;
pub use task_plan::TaskPlan;
pub mod recipes;
pub mod services;
mod reviewer;
mod session;
pub mod skills;
mod tools;
pub mod workspace_config;

pub use backend::{LineStream, ModelBackend};
pub use event::{Event, assistant_text, tool_calls};
pub use fs::{Entry, Fs, MemFs, ReadOnlyFs, ScopedFs, clean_path, directory_in_prefixes, path_in_prefixes, unique_name};
#[cfg(target_arch = "wasm32")]
pub use fs::{FsaFs, OpfsFs};
pub use goose_agent::events::AgentEvent;
pub use goose_provider_types::goose_mode::GooseMode;
pub use index::{LEGACY_SESSION_ID, SessionIndex, SessionMeta, SessionStore, title_from};
#[cfg(target_arch = "wasm32")]
pub use log::OpfsStore;
pub use log::{BlobStore, Cipher, MemoryStore, SessionLog};
pub use provider::{BrokerProvider, MODEL_OUTPUT_LIMIT};
pub use session::{Agent, Turn, TurnCancelled};
pub use tokio_util::sync::CancellationToken;
pub use tools::{
    ApprovalRequest, Approver, AuditSink, BrowserOriginGrants, Decision, FileTools, JavaScript,
    JsToolCaller,
    OriginPurpose, RemoteDelegate, ToolGate, UiTool, UiTools, annotation_needs_approval,
    needs_approval,
};
