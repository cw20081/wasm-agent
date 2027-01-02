use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use futures::StreamExt;
use goose_provider_types::{
    base::{MessageStream, Provider},
    conversation::message::Message,
    errors::ProviderError,
    formats::{
        anthropic::{self},
        google,
        openai::{self},
        openai_responses,
    },
    model::ModelConfig,
};
use llm::ProviderKind;
use rmcp::model::Tool;
use serde_json::Value;

use crate::ModelBackend;

/// Safe identifier shared with the ACP worker and localized Designer UI. Never include
/// model reasoning, raw tool arguments, or credentials in this diagnostic.
pub const MODEL_OUTPUT_LIMIT: &str =
    "WASM_AGENT_MODEL_OUTPUT_LIMIT: Model output limit reached before completion.";

/// goose `Provider` that talks to the model through a [`ModelBackend`].
///
/// Request bodies and stream parsing are goose's own `formats` code, so tool definitions, tool
/// calls, thinking blocks, prompt caching and usage accounting behave as in goose. Only the
/// transport (and therefore the API key) is ours.
pub struct BrokerProvider {
    name: &'static str,
    backend: Arc<dyn ModelBackend>,
    last_error: Arc<Mutex<Option<String>>>,
    input_sample: Arc<Mutex<Option<InputSample>>>,
}

struct InputSample {
    model: String,
    system_bytes: usize,
    tool_bytes: usize,
    input_bytes: usize,
    input_tokens: usize,
}

impl BrokerProvider {
    pub fn new(backend: Arc<dyn ModelBackend>) -> Self {
        let name = match backend.kind() {
            ProviderKind::Anthropic => "anthropic",
            ProviderKind::OpenAi => "openai",
            ProviderKind::ChatGptPlan => "chatgpt-plan",
            ProviderKind::Google => "google",
            ProviderKind::Responses => "openai-responses",
            ProviderKind::OpenRouter => "openrouter",
        };
        Self {
            name,
            backend,
            last_error: Arc::new(Mutex::new(None)),
            input_sample: Arc::new(Mutex::new(None)),
        }
    }

    pub(crate) fn backend(&self) -> Arc<dyn ModelBackend> {
        self.backend.clone()
    }

    /// The GDK turns provider failures into an in-conversation error message and carries on, so
    /// the original error text is kept here for the host to show.
    pub fn take_last_error(&self) -> Option<String> {
        self.last_error.lock().unwrap().take()
    }

    pub(crate) fn effective_model_config(&self, fallback: &ModelConfig) -> ModelConfig {
        if let Some(mut cfg) = self.backend.settings() {
            if let Some(model) = self.backend.model_override() {
                cfg.model = model;
            }
            llm::wire::model_config(&cfg)
        } else {
            let mut model = fallback.clone();
            if let Some(name) = self.backend.model_override() {
                model.model_name = name;
            }
            model
        }
    }

    fn fail(&self, why: String) -> ProviderError {
        *self.last_error.lock().unwrap() = Some(why.clone());
        ProviderError::ExecutionError(why)
    }

    pub(crate) fn payload(
        &self,
        model_config: &ModelConfig,
        system: &str,
        messages: &[Message],
        tools: &[Tool],
    ) -> anyhow::Result<Value> {
        let mut cfg = self.backend.settings().unwrap_or_else(|| {
            let mut cfg = llm::ProviderConfig::new(self.backend.kind(), &model_config.model_name);
            if let Some(max) = model_config.max_tokens {
                cfg.max_tokens = max.max(1) as u32;
            }
            cfg
        });
        if let Some(model) = self.backend.model_override() {
            cfg.model = model;
        }
        llm::wire::request(&cfg, system, messages, tools)
    }

    pub(crate) fn estimated_input(&self, model: &str, conversation_bytes: usize, chat: bool) -> Option<usize> {
        let sample = self.input_sample.lock().unwrap();
        let sample = sample.as_ref().filter(|sample| sample.model == model)?;
        // Some endpoints report a placeholder or only uncached usage. A
        // near-zero reading must not disable automatic compaction.
        if sample.input_tokens.saturating_mul(32) < sample.input_bytes {
            return None;
        }
        let bytes = conversation_bytes.saturating_add(sample.system_bytes)
            .saturating_add(if chat { 0 } else { sample.tool_bytes });
        // A margin reduces surprise when the language or content changes.
        // Exact usage stays separate from this estimate.
        Some(bytes.saturating_mul(sample.input_tokens).saturating_mul(5)
            .div_ceil(sample.input_bytes.saturating_mul(4)))
    }

    pub(crate) async fn stream_inference(
        &self,
        model: &ModelConfig,
        system: &str,
        messages: &[Message],
        tools: &[Tool],
    ) -> Result<MessageStream, ProviderError> {
        let stream = self.stream(model, system, messages, tools).await?;
        let model = model.model_name.clone();
        let system_bytes = system.len();
        let tool_bytes = if tools.is_empty() { 0 } else {
            serde_json::to_vec(tools).map_or(0, |serialized| serialized.len())
        };
        let input_bytes = crate::context::estimate(messages)
            .saturating_add(system_bytes).saturating_add(tool_bytes).max(1);
        let input_sample = self.input_sample.clone();
        Ok(Box::pin(stream.map(move |frame| {
            if let Ok((_, Some(usage))) = &frame
                && let Some(tokens) = usage.usage.input_tokens.and_then(|n| usize::try_from(n).ok())
                && tokens > 0
            {
                *input_sample.lock().unwrap() = Some(InputSample {
                    model:model.clone(), system_bytes, tool_bytes, input_bytes, input_tokens:tokens,
                });
            }
            frame
        })))
    }
}

#[cfg_attr(not(target_arch = "wasm32"), async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait(?Send))]
impl Provider for BrokerProvider {
    fn get_name(&self) -> &str {
        self.name
    }

    async fn stream(
        &self,
        model_config: &ModelConfig,
        system: &str,
        messages: &[Message],
        tools: &[Tool],
    ) -> Result<MessageStream, ProviderError> {
        *self.last_error.lock().unwrap() = None;
        let payload = self
            .payload(model_config, system, messages, tools)
            .map_err(|e| self.fail(e.to_string()))?;
        let lines = self
            .backend
            .open(&payload)
            .await
            .map_err(|e| self.fail(e))?;

        let last_error = self.last_error.clone();
        let parsed = match self.backend.kind() {
            ProviderKind::Google => {
                google::response_to_streaming_message(lines).boxed_local_or_send()
            }
            ProviderKind::Anthropic => {
                anthropic::response_to_streaming_message(lines).boxed_local_or_send()
            }
            ProviderKind::OpenAi | ProviderKind::OpenRouter => {
                openai::response_to_streaming_message(lines).boxed_local_or_send()
            }
            ProviderKind::ChatGptPlan | ProviderKind::Responses => {
                openai_responses::responses_api_to_streaming_message(lines).boxed_local_or_send()
            }
        };
        // Goose's parsers annotate a final message (sometimes an empty marker) when output
        // was cut off. GDK otherwise accepts a reasoning-only marker as a successful turn,
        // or asks the model to repair an incomplete tool call. Neither completed the request.
        // Drain any final usage frame before failing, without dispatching truncated tools.
        let mut limited = false;
        let checked = parsed
            .map(Some)
            .chain(futures::stream::iter([None]))
            .filter_map(move |item| {
                let next = match item {
                    Some(Ok((message, usage))) => {
                        limited |= message.as_ref().is_some_and(|m| m.metadata.output_token_limit_reached);
                        if limited {
                            usage.map(|u| Ok((None, Some(u))))
                        } else {
                            Some(Ok((message, usage)))
                        }
                    }
                    None if limited => {
                        *last_error.lock().unwrap() = Some(MODEL_OUTPUT_LIMIT.into());
                        Some(Err(ProviderError::ExecutionError(MODEL_OUTPUT_LIMIT.into())))
                    }
                    Some(Err(e)) if !limited => {
                        *last_error.lock().unwrap() = Some(e.to_string());
                        Some(Err(ProviderError::from_stream_error(e)))
                    }
                    _ => None,
                };
                futures::future::ready(next)
            });
        Ok(Box::pin(checked))
    }
}

/// Erase the concrete stream type to the `Send`-ness `MessageStream` wants on this target.
trait BoxStream: futures::Stream + Sized + 'static {
    #[cfg(not(target_arch = "wasm32"))]
    fn boxed_local_or_send(
        self,
    ) -> std::pin::Pin<Box<dyn futures::Stream<Item = Self::Item> + Send>>
    where
        Self: Send,
    {
        Box::pin(self)
    }
    #[cfg(target_arch = "wasm32")]
    fn boxed_local_or_send(self) -> std::pin::Pin<Box<dyn futures::Stream<Item = Self::Item>>> {
        Box::pin(self)
    }
}
impl<T: futures::Stream + Sized + 'static> BoxStream for T {}

#[cfg(test)]
mod plan_tests {
    use super::*;
    struct PlanBackend;
    #[async_trait]
    impl ModelBackend for PlanBackend {
        fn kind(&self) -> ProviderKind {
            ProviderKind::ChatGptPlan
        }
        async fn open(&self, _: &Value) -> Result<crate::LineStream, String> {
            unreachable!("request-format test must not use network")
        }
    }
    #[test]
    fn model_selection_changes_next_request_without_recreating_provider() {
        struct SwitchingBackend(Mutex<String>);
        #[async_trait]
        impl ModelBackend for SwitchingBackend {
            fn kind(&self) -> ProviderKind {
                ProviderKind::ChatGptPlan
            }
            fn model_override(&self) -> Option<String> {
                Some(self.0.lock().unwrap().clone())
            }
            async fn open(&self, _: &Value) -> Result<crate::LineStream, String> {
                unreachable!()
            }
        }
        let backend = Arc::new(SwitchingBackend(Mutex::new("first-model".into())));
        let provider = BrokerProvider::new(backend.clone());
        let config = ModelConfig::new("session-original-model");
        let history = [Message::user().with_text("hello")];
        assert_eq!(
            provider.payload(&config, "system", &history, &[]).unwrap()["model"],
            "first-model"
        );
        *backend.0.lock().unwrap() = "second-model".into();
        assert_eq!(
            provider.payload(&config, "system", &history, &[]).unwrap()["model"],
            "second-model"
        );
        assert_eq!(config.model_name, "session-original-model");
    }
    #[test]
    fn plan_requests_use_goose_responses_tools_and_never_request_server_storage() {
        let provider = BrokerProvider::new(Arc::new(PlanBackend));
        let tool: Tool = serde_json::from_value(serde_json::json!({
            "name": "read_file", "description": "read", "inputSchema": {"type": "object", "properties": {}}
        })).unwrap();
        let payload = provider
            .payload(
                &ModelConfig::new("auto"),
                "system",
                &[Message::user().with_text("hi")],
                &[tool],
            )
            .unwrap();
        assert_eq!(payload["store"], false);
        assert_eq!(payload["stream"], true);
        assert!(payload["input"].is_array());
        assert_eq!(payload["tools"][0]["type"], "function");
        assert_eq!(payload["tools"][0]["name"], "read_file");
        assert!(payload.get("messages").is_none());
        assert_eq!(payload["instructions"], "system");
        assert_eq!(payload["input"].as_array().unwrap().len(), 1);
        assert_eq!(payload["input"][0]["role"], "user");
        assert!(
            !payload["input"]
                .as_array()
                .unwrap()
                .iter()
                .any(|item| item["role"] == "system")
        );
    }

    #[test]
    fn plan_keeps_multiturn_history_and_unicode_instructions_separate() {
        let provider = BrokerProvider::new(Arc::new(PlanBackend));
        let history = [
            Message::user().with_text("你好"),
            Message::assistant().with_text("您好"),
            Message::user().with_text("繼續"),
            crate::session::current_turn_context(),
        ];
        let payload = provider
            .payload(
                &ModelConfig::new("gpt-6.1-sol"),
                "請使用繁體中文。\n修改前先詢問。",
                &history,
                &[],
            )
            .unwrap();
        assert_eq!(payload["instructions"], "請使用繁體中文。\n修改前先詢問。");
        let input = payload["input"].as_array().unwrap();
        assert_eq!(input.len(), 4);
        assert_eq!(input[0]["role"], "user");
        assert_eq!(input[1]["role"], "assistant");
        assert_eq!(input[2]["role"], "user");
        assert_eq!(input[2]["content"][0]["text"], "繼續");
        assert_eq!(input[3]["role"], "user");
        assert!(
            input[3]["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains("<current-time>")
        );
    }
}
