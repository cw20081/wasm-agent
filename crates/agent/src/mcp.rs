//! Explicitly configured MCP operations supplied by the browser host.
use async_trait::async_trait;
use goose_provider_types::maybe_send::{MaybeSend, MaybeSync};
use serde_json::Value;

#[cfg_attr(not(target_arch = "wasm32"), async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait(?Send))]
pub trait Mcp: MaybeSend + MaybeSync {
    async fn settings(&self, _params: Value) -> Result<Value, String> {
        Err("MCP settings are unavailable".into())
    }
    fn configured(&self) -> Vec<String>;
    async fn request(&self, server: &str, method: &str, params: Value) -> Result<Value, String>;
}
