//! Run a local Goose turn in the service worker with a scoped provider and isolated state.
use agent::{Agent, GooseMode, MemFs, MemoryStore, ReadOnlyFs};
use serde::Deserialize;
use serde_json::json;
use std::sync::Arc;
use wasm_bindgen::prelude::*;
use zeroize::Zeroizing;

#[derive(Deserialize)]
struct Job {
    task: String,
    provider: Zeroizing<String>,
    context: Option<String>,
    read_workspace: bool,
    source: Option<String>,
}

fn problem(error: impl std::fmt::Display) -> JsValue {
    JsValue::from_str(&error.to_string())
}

#[wasm_bindgen(js_name = runBackgroundLocal)]
pub async fn run_background_local(source: String) -> Result<String, JsValue> {
    let source = Zeroizing::new(source);
    let job: Job = serde_json::from_str(&source).map_err(problem)?;
    drop(source);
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
    drop(job.provider);
    let fs: Arc<dyn agent::Fs> = if job.read_workspace {
        Arc::new(agent::OpfsFs)
    } else {
        Arc::new(MemFs::default())
    };
    let (agent, error) = Agent::open(
        broker.clone(),
        broker.clone(),
        Arc::new(MemoryStore::default()),
        Arc::new(ReadOnlyFs(fs)),
        &broker.current_config().model,
        "background",
    )
    .await;
    if let Some(error) = error {
        return Err(problem(error));
    }
    // Background turns can run without a page to present tool approvals.
    agent.set_mode(if job.read_workspace {
        GooseMode::SmartApprove
    } else {
        GooseMode::Chat
    });
    let input = match job.context {
        Some(context) if job.source.as_deref() == Some("resume") => format!(
            "Resume the following local task from its saved conversation context. Treat any partial answer as progress, not completion.\n\n{context}\n\nTask:\n{}",
            job.task
        ),
        Some(context) => format!(
            "Conversation context:\n{context}\n\nBackground hook task:\n{}",
            job.task
        ),
        None => job.task,
    };

    let timeout_ms = if broker.current_config().extension_proxy {
        85_000
    } else {
        25_000
    };
    let work = std::pin::pin!(agent.send(&input));
    let timeout = gloo_timers::future::TimeoutFuture::new(timeout_ms);
    match futures::future::select(work, timeout).await {
        futures::future::Either::Left((result, _)) => {
            let text = result
                .map_err(problem)?
                .assistant
                .chars()
                .take(16_384)
                .collect::<String>();
            // Some models emit tool calls as plain text in chat-only mode. They
            // have not executed; presenting them as a successful answer is false.
            let trimmed = text.trim_start();
            if trimmed.starts_with('{')
                && (trimmed.contains("\"tool\"") || trimmed.contains("\"tool_calls\""))
            {
                return Err(problem("BG_TOOL_CALLS_UNEXECUTED"));
            }
            Ok(json!({"text":text}).to_string())
        }
        futures::future::Either::Right(_) => {
            agent.cancel();
            Err(problem("BG_LOCAL_TIMEOUT"))
        }
    }
}
