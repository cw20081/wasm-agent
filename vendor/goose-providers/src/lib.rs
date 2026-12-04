#[cfg(all(
    feature = "live-websocket",
    not(any(feature = "rustls-tls", feature = "native-tls"))
))]
compile_error!("feature `live-websocket` requires either `rustls-tls` or `native-tls`");

pub mod anthropic;
pub mod api_client;
// Not built for the browser: needs native OAuth listeners / custom redirect and TLS control.
#[cfg(not(target_arch = "wasm32"))]
pub mod azure_foundry;
// Not built for the browser: needs native OAuth listeners / custom redirect and TLS control.
#[cfg(not(target_arch = "wasm32"))]
pub mod databricks;
// Not built for the browser: needs native OAuth listeners / custom redirect and TLS control.
#[cfg(not(target_arch = "wasm32"))]
pub mod databricks_auth;
// Not built for the browser: needs native OAuth listeners / custom redirect and TLS control.
#[cfg(not(target_arch = "wasm32"))]
pub mod databricks_v2;
pub mod decision;
pub mod google;
pub use goose_provider_types::{
    base, cache_semantics, canonical, context_limit, conversation, documents, errors, formats,
    goose_mode, images, json, model, permission, request_log, retry, thinking, utils,
};
// Realtime voice: needs native websockets / Send-only actors, not available in the browser build.
#[cfg(not(target_arch = "wasm32"))]
pub mod browser_live_transport;
pub mod declarative;
pub mod http_status;
pub mod time;
// Realtime voice: needs native websockets / Send-only actors, not available in the browser build.
#[cfg(not(target_arch = "wasm32"))]
pub mod live;
#[cfg(feature = "live-websocket")]
pub mod live_transport_websocket;
// Realtime voice: needs native websockets / Send-only actors, not available in the browser build.
#[cfg(not(target_arch = "wasm32"))]
pub mod live_voice_provider;
#[cfg(feature = "local-inference")]
pub mod local_inference;
pub mod ollama;
pub mod openai;
pub mod openai_compatible;
// Realtime voice: needs native websockets / Send-only actors, not available in the browser build.
#[cfg(not(target_arch = "wasm32"))]
pub mod openai_live;
#[cfg(feature = "live-websocket")]
pub mod openai_live_voice_provider;
pub mod openrouter;
pub mod openrouter_format;
pub mod typesafe;

pub use declarative::declarative_providers::*;

// Not built for the browser: needs native OAuth listeners / custom redirect and TLS control.
#[cfg(not(target_arch = "wasm32"))]
pub mod snowflake;
