use std::pin::Pin;

use async_trait::async_trait;
use futures::Stream;
use goose_provider_types::maybe_send::{MaybeSend, MaybeSync};
use llm::ProviderKind;

/// Lines of a server-sent-event response body (what goose's stream parsers consume).
#[cfg(not(target_arch = "wasm32"))]
pub type LineStream = Pin<Box<dyn Stream<Item = anyhow::Result<String>> + Send>>;
#[cfg(target_arch = "wasm32")]
pub type LineStream = Pin<Box<dyn Stream<Item = anyhow::Result<String>>>>;

/// "POST this JSON body to the model, give me the response as lines."
///
/// The agent builds the body with goose's wire-format code (tools, thinking, caching, …). The
/// backend owns the endpoint, the credentials and the network, so the API key never reaches the
/// agent loop. On wasm32 the futures need not be `Send` (single thread); natively they must be.
#[cfg_attr(not(target_arch = "wasm32"), async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait(?Send))]
pub trait ModelBackend: MaybeSend + MaybeSync {
    /// Which wire format the endpoint speaks.
    fn kind(&self) -> ProviderKind;
    fn model_override(&self) -> Option<String> {
        None
    }
    fn settings(&self) -> Option<llm::ProviderConfig> {
        None
    }
    /// Per-request model routing, including providers whose model appears in the URL.
    async fn open_for_model(
        &self,
        body: &serde_json::Value,
        _model: Option<&str>,
    ) -> Result<LineStream, String> {
        self.open(body).await
    }
    /// Optional first-pass decision provider. None means disabled.
    async fn system_one(&self, _body: &serde_json::Value) -> Result<Option<serde_json::Value>, String> {
        Ok(None)
    }
    /// Send the request. `Err` carries the user-facing reason (HTTP status + provider message…).
    async fn open(&self, body: &serde_json::Value) -> Result<LineStream, String>;
}

/// The real backend. wasm32 only: the fetch calls await JS promises, which are not `Send`.
#[cfg(target_arch = "wasm32")]
#[async_trait(?Send)]
impl ModelBackend for broker::Broker {
    fn model_override(&self) -> Option<String> {
        Some(self.current_config().model)
    }
    fn settings(&self) -> Option<llm::ProviderConfig> {
        Some(self.current_config())
    }
    fn kind(&self) -> ProviderKind {
        self.config().kind
    }

    async fn open(&self, body: &serde_json::Value) -> Result<LineStream, String> {
        self.open_for_model(body, None).await
    }
    async fn open_for_model(
        &self,
        body: &serde_json::Value,
        model: Option<&str>,
    ) -> Result<LineStream, String> {
        let bytes = self
            .open_stream_for_model(body, model)
            .await
            .map_err(|e| e.to_string())?;
        // State: (open body, splitter, lines already decoded but not yet handed out, finished).
        let state = (
            bytes,
            llm::sse::LineSplitter::new(),
            std::collections::VecDeque::<String>::new(),
            false,
        );
        Ok(Box::pin(futures::stream::unfold(
            state,
            |(mut bytes, mut split, mut pending, mut done)| async move {
                loop {
                    if let Some(line) = pending.pop_front() {
                        return Some((Ok(line), (bytes, split, pending, done)));
                    }
                    if done {
                        return None;
                    }
                    match bytes.next_chunk().await {
                        Ok(Some(chunk)) => match split.push(&chunk) {
                            Ok(lines) => pending.extend(lines),
                            Err(e) => {
                                return Some((
                                    Err(anyhow::anyhow!(e)),
                                    (bytes, split, pending, true),
                                ));
                            }
                        },
                        Ok(None) => {
                            done = true;
                            pending.extend(split.finish());
                        }
                        Err(e) => {
                            return Some((
                                Err(anyhow::anyhow!(e.to_string())),
                                (bytes, split, pending, true),
                            ));
                        }
                    }
                }
            },
        )))
    }
}
