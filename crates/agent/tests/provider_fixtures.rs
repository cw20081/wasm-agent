//! Synthetic protocol fixtures (no real credentials/accounts). Exercise the actual Goose parser
//! selected by our provider, including the tool/usage paths used by the agent loop.
use agent::{BrokerProvider, LineStream, ModelBackend};
use async_trait::async_trait;
use futures::StreamExt;
use goose_provider_types::{base::Provider, conversation::message::Message, model::ModelConfig};
use llm::{ProviderConfig, ProviderKind};
use serde_json::Value;
use std::sync::{Arc, Mutex};

struct FixtureBackend {
    cfg: ProviderConfig,
    fixture: &'static str,
    fail: bool,
    body: Mutex<Option<Value>>,
}
#[async_trait]
impl ModelBackend for FixtureBackend {
    fn kind(&self) -> ProviderKind {
        self.cfg.kind
    }
    fn settings(&self) -> Option<ProviderConfig> {
        Some(self.cfg.clone())
    }
    async fn open(&self, body: &Value) -> Result<LineStream, String> {
        *self.body.lock().unwrap() = Some(body.clone());
        let mut lines: Vec<anyhow::Result<String>> =
            self.fixture.lines().map(|s| Ok(s.to_owned())).collect();
        if self.fail {
            lines.push(Err(anyhow::anyhow!("fixture network interrupted")));
        }
        Ok(Box::pin(futures::stream::iter(lines)))
    }
}

fn fixture(kind: ProviderKind) -> &'static str {
    match kind {
        ProviderKind::OpenAi | ProviderKind::OpenRouter => include_str!("fixtures/openai.sse"),
        ProviderKind::Anthropic => include_str!("fixtures/anthropic.sse"),
        ProviderKind::Google => include_str!("fixtures/google.sse"),
        ProviderKind::Responses | ProviderKind::ChatGptPlan => {
            include_str!("fixtures/responses.sse")
        }
    }
}

#[tokio::test]
async fn all_provider_formats_deliver_text_tools_and_usage() {
    for kind in [
        ProviderKind::OpenAi,
        ProviderKind::Anthropic,
        ProviderKind::Google,
        ProviderKind::OpenRouter,
        ProviderKind::Responses,
        ProviderKind::ChatGptPlan,
    ] {
        let backend = Arc::new(FixtureBackend {
            cfg: ProviderConfig::new(kind, "fixture"),
            fixture: fixture(kind),
            fail: false,
            body: Mutex::new(None),
        });
        let provider = BrokerProvider::new(backend.clone());
        let tool: rmcp::model::Tool = serde_json::from_value(serde_json::json!({"name":"read_file","description":"read","inputSchema":{"type":"object","properties":{"path":{"type":"string"}}}})).unwrap();
        let mut stream = provider
            .stream(
                &ModelConfig::new("ignored"),
                "system",
                &[Message::user().with_text("hi")],
                &[tool],
            )
            .await
            .unwrap();
        let (mut text, mut calls, mut usage) = (String::new(), 0, false);
        while let Some(item) = stream.next().await {
            let (msg, u) = item.unwrap_or_else(|e| panic!("{kind:?}: {e}"));
            usage |= u.is_some();
            if let Some(msg) = msg {
                text.push_str(&msg.as_concat_text());
                for call in msg.content.iter().filter_map(|c| c.as_tool_request()) {
                    let call = call.tool_call.as_ref().unwrap();
                    assert_eq!(call.name, "read_file");
                    assert_eq!(call.arguments.as_ref().unwrap()["path"], "a.txt");
                    calls += 1;
                }
            }
        }
        assert!(text.contains("hello"), "{kind:?}: {text}");
        assert!(calls > 0, "{kind:?}: tool missing");
        assert!(usage, "{kind:?}: usage missing");
        let body = backend.body.lock().unwrap().clone().unwrap();
        assert!(
            body.get("tools").is_some(),
            "{kind:?}: request tools missing"
        );
    }
}

#[tokio::test]
async fn midstream_failures_are_reported_for_every_parser_and_not_reopened() {
    for kind in [
        ProviderKind::OpenAi,
        ProviderKind::Anthropic,
        ProviderKind::Google,
        ProviderKind::Responses,
    ] {
        let backend = Arc::new(FixtureBackend {
            cfg: ProviderConfig::new(kind, "fixture"),
            fixture: "",
            fail: true,
            body: Mutex::new(None),
        });
        let provider = BrokerProvider::new(backend);
        let mut stream = provider
            .stream(
                &ModelConfig::new("fixture"),
                "system",
                &[Message::user().with_text("hi")],
                &[],
            )
            .await
            .unwrap();
        let mut errors = 0;
        while let Some(item) = stream.next().await {
            if item.is_err() {
                errors += 1;
            }
        }
        assert!(errors > 0, "{kind:?}: swallowed error");
        assert!(provider.take_last_error().is_some());
    }
}
